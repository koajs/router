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
import type { Key } from './utils/path-to-regexp-wrapper';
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
   * A RegExp middleware path with the `i` flag. Middleware is matched
   * whatever the case of the request path (see the constructor), and by the
   * RegExp as it was given too: `i` makes a negative lookahead or a negated
   * class match less.
   * @internal
   */
  private _insensitiveRegexp?: RegExp;

  /**
   * Middleware registered without a path (`router.use(fn)`): it runs for
   * every route of the router it was registered on
   * @internal
   */
  readonly pathless: boolean;

  /**
   * The router this layer was registered on, then every router it was
   * mounted in (`parent.use(child.routes())`)
   * @internal
   */
  routers: symbol[] = [];

  /**
   * The `host` option of every router this layer was mounted from
   * @internal
   */
  hosts: Array<string | string[] | RegExp> = [];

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
    this.methods = this._normalizeHttpMethods(methods);
    this.pathless = this.methods.length === 0 && path === '';

    // Middleware is matched whatever the case of the request path: a router
    // that is case sensitive can hold routes that are not (a nested router,
    // a RegExp route), and those must not get past its middleware.
    this.opts =
      this.methods.length === 0 ? { ...options, sensitive: false } : options;
    this.name = this.opts.name || undefined;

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

      if (
        this.path instanceof RegExp &&
        this.methods.length === 0 &&
        !this.path.ignoreCase
      ) {
        this._insensitiveRegexp = new RegExp(
          this.path.source,
          `${this.path.flags}i`
        );
      }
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
    return (
      this._test(this.regexp, path) ||
      (this._insensitiveRegexp !== undefined &&
        this._test(this._insensitiveRegexp, path))
    );
  }

  /**
   * A path is matched from its start on every request: a RegExp path with
   * the `g` or `y` flag remembers where the last request matched, and
   * missed the next one.
   * @private
   */
  private _test(regexp: RegExp, path: string): boolean {
    if (regexp.lastIndex !== 0) {
      regexp.lastIndex = 0;
    }

    return regexp.test(path);
  }

  /**
   * Returns map of URL parameters for given `path` and `paramNames`.
   *
   * @param _path - Request path (not used, kept for API compatibility)
   * @param captures - Captured values from regexp
   * @param existingParams - Existing params to merge with
   * @param isDecoded - Whether the captures are percent-decoded already
   * @returns Parameter map
   * @private
   */
  params(
    _path: string,
    captures: string[],
    existingParameters: Record<string, string> = {},
    isDecoded = false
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

        parameterValues[parameterName] = isDecoded
          ? capturedValue
          : safeDecodeURIComponent(capturedValue);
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
  captures(path: string, route?: Layer<StateT, ContextT>): string[] {
    if (this.opts.ignoreCaptures) {
      return [];
    }

    if (route) {
      const prefix = this._prefixCaptures(path, route);
      return prefix;
    }

    const regexp =
      this._insensitiveRegexp && !this._test(this.regexp, path)
        ? this._insensitiveRegexp
        : this.regexp;

    if (regexp.lastIndex !== 0) {
      regexp.lastIndex = 0;
    }

    const match = regexp.exec(path);
    return match ? match.slice(1) : [];
  }

  private _prefixCaptures(
    path: string,
    route: Layer<StateT, ContextT>
  ): string[] {
    // Optional branches reuse key objects. A repeated name has its own key.
    const captures = route.captures(path);
    const values = new Map<Key, string>();
    route.paramNames.forEach((key, index) => {
      const value = values.get(key) ?? captures[index];
      values.set(key, value);
    });
    const prefixCount = new Set(this.paramNames).size;
    const prefix = [...values.values()].slice(0, prefixCount);
    return prefix;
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

    const pathCompiler = compilePath(cleanPath, {
      encode: encodeURIComponent,
      ...options
    });

    const parameterReplacements = this._buildParamReplacements(
      params,
      cleanPath
    );

    // (`//host` is another host for a browser: an empty first parameter must
    // not turn a path into one, `/:a/:b` + `{ a: '', b: 'evil.example' }`)
    let generatedUrl = pathCompiler(parameterReplacements);
    if (
      !cleanPath.startsWith('//') &&
      Object.values(parameterReplacements).includes('')
    ) {
      generatedUrl = generatedUrl.replace(/^\/{2,}/, '/');
    }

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
   * Build parameter replacements for URL generation
   * @private
   */
  private _buildParamReplacements(
    parameters: Record<string, unknown> | unknown[],
    cleanPath: string
  ): Record<string, string> {
    const { tokens } = parsePath(cleanPath);
    const hasNamedParameters = tokens.some(
      (token) => 'name' in token && token.name
    );
    const parameterReplacements: Record<string, string> = {};

    if (Array.isArray(parameters)) {
      let parameterIndex = 0;

      for (const token of tokens) {
        if ('name' in token && token.name) {
          parameterReplacements[token.name] = String(
            parameters[parameterIndex++]
          );
        }
      }
    } else if (
      hasNamedParameters &&
      typeof parameters === 'object' &&
      !('query' in parameters)
    ) {
      for (const [parameterName, parameterValue] of Object.entries(
        parameters
      )) {
        parameterReplacements[parameterName] = String(parameterValue);
      }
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

    // (not the wildcard that pathless middleware ends with)
    const parameterNamesList = routeParameterNames
      .filter(
        ({ name, type }) =>
          type !== 'wildcard' || name !== this.opts.ignoreWildcardParameter
      )
      .map((parameterDefinition) => parameterDefinition.name);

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
      const hasParameter = Object.hasOwn(context.params, parameterName);
      if (!hasParameter) {
        const downstream = next();
        return downstream;
      }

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
    const isPathIsRawRegex =
      this.opts.pathAsRegExp === true && typeof this.path === 'string';

    // Older routers stored pathless middleware as a raw regular expression.
    const isPrefixPathSyntax = /[!$()*+:?[\\\]^{}]/.test(prefixPath);

    if (isPrefixPathSyntax && isPathIsRawRegex) {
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
      const path = this.path as string;
      let compiled;

      try {
        compiled = compilePathToRegexp(path, options);
      } catch (error) {
        // path-to-regexp limits how many optional parts a path has, and the
        // wildcard that pathless middleware ends with is one more than its
        // prefix has: without it the middleware matches the same paths.
        if (!this.opts.ignoreWildcardParameter || !path.endsWith('{/*rest}')) {
          throw error;
        }

        compiled = compilePathToRegexp(
          path.slice(0, -'{/*rest}'.length),
          options
        );
      }

      this.regexp = compiled.regexp;
      this.paramNames = compiled.keys;
    }
  }
}
