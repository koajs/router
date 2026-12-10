import type { UrlObject } from 'node:url';
import { parse as parseUrl, format as formatUrl } from 'node:url';
import type {
  DefaultState,
  DefaultContext,
  LayerOptions,
  RouterMiddleware,
  RouterParameterMiddleware,
  UrlOptions
} from './types';
import type { Key, Token } from './utils/path-to-regexp-wrapper';
import {
  compilePathToRegexp,
  compilePath,
  parsePath,
  normalizeLayerOptionsToPathToRegexp
} from './utils/path-to-regexp-wrapper';
import { safeDecodeURIComponent } from './utils/safe-decode-uri-components';

/**
 * Extended middleware with param metadata
 * @internal
 */
type ParameterMiddleware<
  StateT = DefaultState,
  ContextT = DefaultContext,
  BodyT = unknown
> = RouterMiddleware<StateT, ContextT, BodyT> & {
  param?: string;
  _originalFn?: RouterParameterMiddleware<StateT, ContextT, BodyT>;
};

/**
 * Layer class represents a single route or middleware layer.
 * It handles path matching, parameter extraction, and middleware execution.
 *
 * @typeParam StateT - Custom state type extending Koa's DefaultState
 * @typeParam ContextT - Custom context type extending Koa's DefaultContext
 * @typeParam BodyT - Response body type
 */
export default class Layer<
  StateT = DefaultState,
  ContextT = DefaultContext,
  BodyT = unknown
> {
  opts: LayerOptions;
  name: string | undefined;
  methods: string[];
  paramNames: Key[];
  stack: Array<
    | RouterMiddleware<StateT, ContextT, BodyT>
    | ParameterMiddleware<StateT, ContextT, BodyT>
  >;
  path: string | RegExp;
  regexp!: RegExp;

  /**
   * Initialize a new routing Layer with given `method`, `path`, and `middleware`.
   *
   * @param path - Path string or regular expression
   * @param methods - Array of HTTP verbs
   * @param middleware - Layer callback/middleware or series of
   * @param opts - Layer options
   * @private
   */
  constructor(
    path: string | RegExp,
    methods: string[],
    middleware:
      | RouterMiddleware<StateT, ContextT, BodyT>
      | Array<RouterMiddleware<StateT, ContextT, BodyT>>,
    options: LayerOptions = {}
  ) {
    this.opts = options;
    this.name = this.opts.name || undefined;

    this.methods = this._normalizeHttpMethods(methods);

    this.stack = this._normalizeAndValidateMiddleware(
      middleware,
      methods,
      path
    );

    this.path = path;
    this.paramNames = [];
    this._configurePathMatching();
  }

  /**
   * Normalize HTTP methods and add automatic HEAD support for GET
   * @private
   */
  private _normalizeHttpMethods(methods: string[]): string[] {
    const normalizedMethods: string[] = [];

    for (const method of methods) {
      const upperMethod = method.toUpperCase();
      normalizedMethods.push(upperMethod);

      if (upperMethod === 'GET') {
        normalizedMethods.unshift('HEAD');
      }
    }

    return normalizedMethods;
  }

  /**
   * Normalize middleware to array and validate all are functions
   * @private
   */
  private _normalizeAndValidateMiddleware(
    middleware:
      | RouterMiddleware<StateT, ContextT, BodyT>
      | Array<RouterMiddleware<StateT, ContextT, BodyT>>,
    methods: string[],
    path: string | RegExp
  ): Array<RouterMiddleware<StateT, ContextT, BodyT>> {
    const middlewareArray = Array.isArray(middleware)
      ? middleware
      : [middleware];

    for (const middlewareFunction of middlewareArray) {
      const middlewareType = typeof middlewareFunction;

      if (middlewareType !== 'function') {
        const routeIdentifier = this.opts.name || path;
        throw new Error(
          `${methods.toString()} \`${routeIdentifier}\`: \`middleware\` must be a function, not \`${middlewareType}\``
        );
      }
    }

    return middlewareArray;
  }

  /**
   * Configure path matching regexp and parameters
   * @private
   */
  private _configurePathMatching(): void {
    if (this.opts.pathAsRegExp === true) {
      this.regexp =
        this.path instanceof RegExp
          ? this.path
          : new RegExp(this.path as string);
    } else if (this.path || this.path === '') {
      this._configurePathToRegexp();
    }
  }

  /**
   * Configure path-to-regexp for string paths
   * @private
   */
  private _configurePathToRegexp(): void {
    const options = normalizeLayerOptionsToPathToRegexp(this.opts);
    const { regexp, keys } = compilePathToRegexp(this.path as string, options);
    this.regexp = regexp;
    this.paramNames = keys;
  }

  /**
   * Returns whether request `path` matches route.
   *
   * @param path - Request path
   * @returns Whether path matches
   * @private
   */
  match(path: string): boolean {
    return this.regexp.test(path);
  }

  /**
   * Returns map of URL parameters for given `path` and `paramNames`.
   *
   * @param _path - Request path (not used, kept for API compatibility)
   * @param captures - Captured values from regexp
   * @param existingParams - Existing params to merge with
   * @returns Parameter map
   * @private
   */
  params(
    _path: string,
    captures: string[],
    existingParameters: Record<string, string> = {}
  ): Record<string, string> {
    const parameterValues = { ...existingParameters };

    for (const [captureIndex, capturedValue] of captures.entries()) {
      const parameterDefinition = this.paramNames[captureIndex];

      if (parameterDefinition && capturedValue && capturedValue.length > 0) {
        const parameterName = parameterDefinition.name;
        if (
          this.opts.ignoreWildcardParameter === parameterName &&
          parameterDefinition.type === 'wildcard'
        ) {
          continue;
        }

        parameterValues[parameterName] = safeDecodeURIComponent(capturedValue);
      }
    }

    return parameterValues;
  }

  /**
   * Returns array of regexp url path captures.
   *
   * @param path - Request path
   * @returns Array of captured values
   * @private
   */
  captures(path: string): string[] {
    if (this.opts.ignoreCaptures) {
      return [];
    }

    const match = path.match(this.regexp);
    return match ? match.slice(1) : [];
  }

  /**
   * Generate URL for route using given `params`.
   *
   * @example
   *
   * ```javascript
   * const route = new Layer('/users/:id', ['GET'], fn);
   *
   * route.url({ id: 123 }); // => "/users/123"
   * ```
   *
   * @param args - URL parameters (various formats supported)
   * @returns Generated URL
   * @throws Error if route path is a RegExp (cannot generate URL from RegExp)
   * @private
   */
  url(...arguments_: unknown[]): string {
    if (this.path instanceof RegExp) {
      throw new TypeError(
        'Cannot generate URL for routes defined with RegExp paths. Use string paths with named parameters instead.'
      );
    }

    const { params, options } = this._parseUrlArguments(arguments_);

    const cleanPath = this.path.replaceAll('(.*)', '');

    const compileOptions = { encode: encodeURIComponent, ...options };
    const parsedPath = parsePath(cleanPath, compileOptions);
    const pathCompiler = compilePath(parsedPath, compileOptions);

    const { tokens } = parsedPath;
    const parameterEntries = this._getParamEntries(params, tokens);
    const parameterReplacements = this._buildParamReplacements(
      parameterEntries,
      {
        encode: options?.encode !== false,
        wildcardNames: this._getWildcardNames(tokens)
      }
    );

    const generatedUrl = pathCompiler(parameterReplacements);

    if (options && options.query) {
      return this._addQueryString(generatedUrl, options.query);
    }

    return generatedUrl;
  }

  /**
   * Parse url() arguments into params and options
   * Supports multiple call signatures:
   * - url({ id: 1 })
   * - url(1, 2, 3)
   * - url({ query: {...} })
   * - url({ id: 1 }, { query: {...} })
   * @private
   */
  private _parseUrlArguments(allArguments: unknown[]): {
    params: Record<string, unknown> | unknown[];
    options?: UrlOptions;
  } {
    let parameters: Record<string, unknown> | unknown[] =
      (allArguments[0] as Record<string, unknown>) ?? {};
    let options: UrlOptions | undefined = allArguments[1] as
      | UrlOptions
      | undefined;

    if (typeof parameters !== 'object' || parameters === null) {
      const argumentsList = [...allArguments];
      const lastArgument = argumentsList.at(-1);

      if (typeof lastArgument === 'object' && lastArgument !== null) {
        options = lastArgument as UrlOptions;
        parameters = argumentsList.slice(0, -1);
      } else {
        parameters = argumentsList;
      }
    } else if (parameters && !options) {
      const parameterKeys = Object.keys(parameters);
      const isOnlyOptions =
        parameterKeys.length === 1 && parameterKeys[0] === 'query';

      if (isOnlyOptions) {
        options = parameters as UrlOptions;
        parameters = {};
      } else if ('query' in parameters && parameters.query) {
        const { query, ...restParameters } = parameters;
        options = { query: query as Record<string, unknown> | string };
        parameters = restParameters;
      }
    }

    return { params: parameters, options };
  }

  /**
   * Resolve named and positional URL parameters to entries
   * @private
   */
  private _getParamEntries(
    parameters: Record<string, unknown> | unknown[],
    tokens: Token[]
  ): Array<[string, unknown]> {
    const namedTokens = tokens.filter(
      (token): token is Key => 'name' in token && Boolean(token.name)
    );

    if (Array.isArray(parameters)) {
      return namedTokens.map((token, index) => [token.name, parameters[index]]);
    }

    if (
      namedTokens.length > 0 &&
      typeof parameters === 'object' &&
      !('query' in parameters)
    ) {
      return Object.entries(parameters);
    }

    return [];
  }

  /**
   * Collect wildcard names from the current path, including optional groups
   * @private
   */
  private _getWildcardNames(tokens: Token[]): Set<string> {
    const names = new Set<string>();

    for (const token of tokens) {
      if (token.type === 'wildcard') {
        names.add(token.name);
      } else if (token.type === 'group') {
        for (const name of this._getWildcardNames(token.tokens)) {
          names.add(name);
        }
      }
    }

    return names;
  }

  /**
   * Coerce URL parameter values for the path compiler
   * @private
   */
  private _buildParamReplacements(
    parameterEntries: Array<[string, unknown]>,
    { encode, wildcardNames }: { encode: boolean; wildcardNames: Set<string> }
  ): Record<string, string | string[]> {
    const parameterReplacements: Record<string, string | string[]> = {};

    for (const [name, value] of parameterEntries) {
      parameterReplacements[name] =
        encode && wildcardNames.has(name) && Array.isArray(value)
          ? value.map(String)
          : String(value);
    }

    return parameterReplacements;
  }

  /**
   * Add query string to URL
   * @private
   */
  private _addQueryString(
    baseUrl: string,
    query: Record<string, unknown> | string
  ): string {
    const parsed = parseUrl(baseUrl);
    const urlObject: UrlObject = {
      ...parsed,
      query: parsed.query ?? undefined
    };

    if (typeof query === 'string') {
      urlObject.search = query;
      urlObject.query = undefined;
    } else {
      urlObject.search = undefined;
      urlObject.query = query as Record<
        string,
        | string
        | number
        | boolean
        | readonly string[]
        | readonly number[]
        | readonly boolean[]
        | null
      >;
    }

    return formatUrl(urlObject);
  }

  /**
   * Run validations on route named parameters.
   *
   * @example
   *
   * ```javascript
   * router
   *   .param('user', function (id, ctx, next) {
   *     ctx.user = users[id];
   *     if (!ctx.user) return ctx.status = 404;
   *     next();
   *   })
   *   .get('/users/:user', function (ctx, next) {
   *     ctx.body = ctx.user;
   *   });
   * ```
   *
   * @param paramName - Parameter name
   * @param paramHandler - Middleware function
   * @returns This layer instance
   * @private
   */
  param(
    parameterName: string,
    parameterHandler: RouterParameterMiddleware<StateT, ContextT, BodyT>
  ): Layer<StateT, ContextT, BodyT> {
    const middlewareStack = this.stack;
    const routeParameterNames = this.paramNames;

    const parameterMiddleware = this._createParamMiddleware(
      parameterName,
      parameterHandler
    );

    const parameterNamesList = routeParameterNames.map(
      (parameterDefinition) => parameterDefinition.name
    );

    const parameterPosition = parameterNamesList.indexOf(parameterName);

    if (parameterPosition !== -1) {
      this._insertParamMiddleware(
        middlewareStack,
        parameterMiddleware,
        parameterNamesList,
        parameterPosition
      );
    }

    return this;
  }

  /**
   * Create param middleware with deduplication tracking
   * @private
   */
  private _createParamMiddleware(
    parameterName: string,
    parameterHandler: RouterParameterMiddleware<StateT, ContextT, BodyT>
  ): ParameterMiddleware<StateT, ContextT, BodyT> {
    // Create a wrapper middleware that handles param deduplication
    const middleware = ((
      context: Parameters<RouterMiddleware<StateT, ContextT, BodyT>>[0] & {
        params: Record<string, string>;
        _matchedParams?: WeakMap<object, Map<string, string>>;
      },
      next: Parameters<RouterMiddleware<StateT, ContextT, BodyT>>[1]
    ) => {
      if (!context._matchedParams) {
        context._matchedParams = new WeakMap();
      }

      const parameterValue = context.params[parameterName];
      const matchedParameters =
        context._matchedParams.get(parameterHandler) ??
        new Map<string, string>();
      const hasMatchedParameter = matchedParameters.has(parameterName);
      const matchedValue = matchedParameters.get(parameterName);
      const hasMatchedValue =
        hasMatchedParameter && matchedValue === parameterValue;
      if (hasMatchedValue) {
        return next();
      }

      matchedParameters.set(parameterName, parameterValue);
      context._matchedParams.set(parameterHandler, matchedParameters);

      return parameterHandler(parameterValue, context, next);
    }) as ParameterMiddleware<StateT, ContextT, BodyT>;

    middleware.param = parameterName;
    middleware._originalFn = parameterHandler;

    return middleware;
  }

  /**
   * Insert param middleware at the correct position in the stack
   * @private
   */
  private _insertParamMiddleware(
    middlewareStack: Array<
      | RouterMiddleware<StateT, ContextT, BodyT>
      | ParameterMiddleware<StateT, ContextT, BodyT>
    >,
    parameterMiddleware: ParameterMiddleware<StateT, ContextT, BodyT>,
    parameterNamesList: string[],
    currentParameterPosition: number
  ): void {
    let isInserted = false;

    for (
      let stackIndex = 0;
      stackIndex < middlewareStack.length;
      stackIndex++
    ) {
      const existingMiddleware = middlewareStack[
        stackIndex
      ] as ParameterMiddleware<StateT, ContextT, BodyT>;

      if (!existingMiddleware.param) {
        // Insert before first non-param middleware
        middlewareStack.splice(stackIndex, 0, parameterMiddleware);
        isInserted = true;
        break;
      }

      const existingParameterPosition = parameterNamesList.indexOf(
        existingMiddleware.param
      );
      if (existingParameterPosition > currentParameterPosition) {
        // Insert before param middleware that comes later in the URL
        middlewareStack.splice(stackIndex, 0, parameterMiddleware);
        isInserted = true;
        break;
      }
    }

    // If not inserted yet, append to the end of the stack
    if (!isInserted) {
      middlewareStack.push(parameterMiddleware);
    }
  }

  /**
   * Prefix route path.
   *
   * @param prefixPath - Prefix to prepend
   * @returns This layer instance
   * @private
   */
  setPrefix(prefixPath: string): Layer<StateT, ContextT, BodyT> {
    if (typeof this.path !== 'string') {
      return this;
    }

    this.path = this._applyPrefix(prefixPath);

    this._reconfigurePathMatching(prefixPath);

    return this;
  }

  /**
   * Apply prefix to the current path
   * @private
   */
  private _applyPrefix(prefixPath: string): string {
    const isRootPath = this.path === '/';
    const isStrictMode = this.opts.strict === true;
    const isPrefixHasParameters = prefixPath.includes(':');
    const isPathIsRawRegex =
      this.opts.pathAsRegExp === true && typeof this.path === 'string';

    if (isPrefixHasParameters && isPathIsRawRegex) {
      const currentPath = this.path as string;
      const middlewareBoundary = [
        String.raw`(?:\/|$)`,
        String.raw`(?:\\\/|$)`
      ].find((boundary) => currentPath.endsWith(boundary));

      if (middlewareBoundary) {
        this.path = `${currentPath.slice(0, -middlewareBoundary.length)}{/*rest}`;
        this.opts.pathAsRegExp = false;
        this.opts.ignoreWildcardParameter = 'rest';
      }
    }

    if (isRootPath && !isStrictMode) {
      return prefixPath;
    }

    return `${prefixPath}${this.path}`;
  }

  /**
   * Reconfigure path matching after prefix is applied
   * @private
   */
  private _reconfigurePathMatching(prefixPath: string): void {
    const isTreatAsRegExp = this.opts.pathAsRegExp === true;
    const prefixHasParameters = prefixPath && prefixPath.includes(':');

    if (prefixHasParameters && isTreatAsRegExp) {
      const options = normalizeLayerOptionsToPathToRegexp(this.opts);
      const { regexp, keys } = compilePathToRegexp(
        this.path as string,
        options
      );
      this.regexp = regexp;
      this.paramNames = keys;
      this.opts.pathAsRegExp = false;
    } else if (isTreatAsRegExp) {
      const pathString = this.path as string;
      const anchoredPattern = pathString.startsWith('^')
        ? pathString
        : `^${pathString}`;
      this.regexp =
        this.path instanceof RegExp
          ? this.path
          : new RegExp(anchoredPattern, this.opts.sensitive ? '' : 'i');
    } else {
      const options = normalizeLayerOptionsToPathToRegexp(this.opts);
      const { regexp, keys } = compilePathToRegexp(
        this.path as string,
        options
      );
      this.regexp = regexp;
      this.paramNames = keys;
    }
  }
}
