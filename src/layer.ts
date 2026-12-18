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
import { normalizeParameterMiddleware } from './utils/parameter-helpers';

const paramWrapper = Symbol('paramWrapper');

type ParameterRegistry<T> = Record<string, T | T[]>;

/**
 * Extended middleware with param metadata
 * @internal
 */
type ParameterMiddleware<
  StateT = DefaultState,
  ContextT = DefaultContext,
  BodyT = unknown
> = RouterMiddleware<StateT, ContextT, BodyT> & {
  param: string;
  _originalFn: RouterParameterMiddleware<StateT, ContextT, BodyT>;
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
  stack: RouterMiddleware<StateT, ContextT, BodyT>[];
  path: string | RegExp;
  regexp!: RegExp;

  /** @internal */
  private _insensitiveRegexp?: RegExp;
  private _internalWildcard?: Key;

  /** @internal */
  pathless = false;

  /** @internal */
  routers: symbol[] = [];

  /** @internal */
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

  /** @internal */
  isParamMiddleware(
    middleware: RouterMiddleware<StateT, ContextT, BodyT>
  ): middleware is ParameterMiddleware<StateT, ContextT, BodyT> {
    const registered =
      paramWrapper in middleware && middleware[paramWrapper] === middleware;
    return registered;
  }

  /** @internal */
  static clone<StateT, ContextT, BodyT>(
    source: Layer<StateT, ContextT, BodyT>,
    params: ParameterRegistry<
      RouterParameterMiddleware<StateT, ContextT, BodyT>
    > = {}
  ): Layer<StateT, ContextT, BodyT> {
    const prototype = Object.getPrototypeOf(source);
    const cloned: typeof source = Object.create(prototype);
    Object.assign(cloned, source);
    if (!source.isParamMiddleware) {
      cloned.param = Layer.prototype.param;
      cloned._createParamMiddleware = Layer.prototype._createParamMiddleware;
      const preserveOrder =
        typeof cloned._insertParamMiddleware === 'function' &&
        Layer._hasLegacyParamOrder(source, params);
      if (!preserveOrder) {
        cloned._insertParamMiddleware = Layer.prototype._insertParamMiddleware;
      }
    }
    cloned.methods = [...source.methods];
    cloned.paramNames = [...source.paramNames];
    cloned.opts = { ...source.opts };
    const isParam =
      source.isParamMiddleware ?? Layer.prototype.isParamMiddleware;
    cloned.stack = source.stack.map((middleware) => {
      if (!isParam(middleware)) return middleware;
      const wrapper = cloned._createParamMiddleware(
        middleware.param,
        middleware._originalFn
      );
      return wrapper;
    });
    return cloned;
  }

  private static _hasLegacyParamOrder<StateT, ContextT, BodyT>(
    source: Layer<StateT, ContextT, BodyT>,
    params: ParameterRegistry<
      RouterParameterMiddleware<StateT, ContextT, BodyT>
    >
  ): boolean {
    const positions = new Map<string, number>();
    const declared = new Set(
      source.paramNames
        .filter((key) => key !== source._internalWildcard)
        .map((key) => key.name)
    );
    for (const fn of source.stack) {
      if (!('param' in fn)) continue;
      const name = fn.param;
      const marked = typeof name === 'string' && '_originalFn' in fn;
      if (!marked) return false;
      const registered = declared.has(name) && Object.hasOwn(params, name);
      if (!registered) return false;
      const handlers = normalizeParameterMiddleware(params[name]);
      const index = positions.get(name) ?? 0;
      if (handlers[index] !== fn._originalFn) return false;
      positions.set(name, index + 1);
    }
    const hasRegisteredHandlers = positions.size > 0;
    return hasRegisteredHandlers;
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

    const wildcard = this.opts.ignoreWildcardParameter;
    if (wildcard === undefined) return;

    const last = [...new Set(keys)].at(-1);
    const isInternal = last?.type === 'wildcard' && last.name === wildcard;
    this._internalWildcard = isInternal ? last : undefined;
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

  /** @private */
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
   * @param isDecoded - Captures are already decoded
   * @returns Parameter map
   * @private
   */
  params(
    _path: string,
    captures: string[],
    existingParameters?: Record<string, string>,
    isDecoded = false
  ): Record<string, string> {
    const parameterValues = this._inheritedParams(captures, existingParameters);

    for (const [captureIndex, capturedValue] of captures.entries()) {
      const key = this.paramNames[captureIndex];
      const hasCapture = key && key !== this._internalWildcard && capturedValue;
      if (!hasCapture) continue;

      const value = isDecoded
        ? capturedValue
        : safeDecodeURIComponent(capturedValue);
      if (key.name === '__proto__') {
        Object.defineProperty(parameterValues, key.name, {
          value,
          enumerable: true,
          writable: true,
          configurable: true
        });
      } else {
        parameterValues[key.name] = value;
      }
    }

    return parameterValues;
  }

  private _inheritedParams(
    captures: string[],
    existingParameters?: Record<string, string>
  ): Record<string, string> {
    const inherited = { ...existingParameters };
    if (!existingParameters) return inherited;

    captures.forEach((value, index) => {
      if (value) return;
      const key = this.paramNames[index];
      const omitted = key && key !== this._internalWildcard;
      if (omitted) delete inherited[key.name];
    });
    return inherited;
  }

  /**
   * Returns array of regexp url path captures.
   *
   * @param path - Request path
   * @returns Array of captured values
   * @private
   */
  captures(path: string, route?: Layer<StateT, ContextT, BodyT>): string[] {
    if (this.opts.ignoreCaptures) {
      return [];
    }

    const source = route ?? this;
    const regexp =
      source._insensitiveRegexp && !source._test(source.regexp, path)
        ? source._insensitiveRegexp
        : source.regexp;

    if (regexp.lastIndex !== 0) {
      regexp.lastIndex = 0;
    }

    const match = regexp.exec(path);
    if (!match) return [];

    const captures = match.slice(1);
    if (!route) return captures;

    const prefix = this._prefixCaptures(captures, route.paramNames);
    return prefix;
  }

  private _prefixCaptures(captures: string[], routeKeys: Key[]) {
    const values = new Map<Key, string>();
    routeKeys.forEach((key, index) => {
      const value = values.get(key) ?? captures[index];
      values.set(key, value);
    });
    const keys = new Set(this.paramNames);
    if (this._internalWildcard) keys.delete(this._internalWildcard);
    const prefix = [...values.values()].slice(0, keys.size);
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
    const parameterNamesList = this.paramNames
      .filter((key) => key !== this._internalWildcard)
      .map((parameterDefinition) => parameterDefinition.name);

    const parameterPosition = parameterNamesList.indexOf(parameterName);
    if (parameterPosition === -1) return this;

    const parameterMiddleware = this._createParamMiddleware(
      parameterName,
      parameterHandler
    );
    this._insertParamMiddleware(
      this.stack,
      parameterMiddleware,
      parameterNamesList,
      parameterPosition
    );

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
    const middleware = (
      context: Parameters<RouterMiddleware<StateT, ContextT, BodyT>>[0],
      next: Parameters<RouterMiddleware<StateT, ContextT, BodyT>>[1]
    ) => {
      const hasParameter = Object.hasOwn(context.params, parameterName);
      const ignoredCapture = this.opts.ignoreCaptures && !hasParameter;
      if (ignoredCapture) {
        const downstream = next();
        return downstream;
      }

      context._matchedParams ??= new WeakMap();
      const parameterValue = hasParameter
        ? context.params[parameterName]
        : undefined;
      const matchedParameters =
        context._matchedParams.get(parameterHandler) ??
        new Map<string, string | undefined>();
      const hasMatchedValue =
        matchedParameters.has(parameterName) &&
        matchedParameters.get(parameterName) === parameterValue;
      if (hasMatchedValue) {
        const downstream = next();
        return downstream;
      }

      matchedParameters.set(parameterName, parameterValue);
      context._matchedParams.set(parameterHandler, matchedParameters);

      const result = parameterHandler(parameterValue, context, next);
      return result;
    };

    middleware.param = parameterName;
    middleware._originalFn = parameterHandler;
    middleware[paramWrapper] = middleware;
    return middleware;
  }

  /**
   * Insert param middleware at the correct position in the stack
   * @private
   */
  private _insertParamMiddleware(
    middlewareStack: RouterMiddleware<StateT, ContextT, BodyT>[],
    parameterMiddleware: ParameterMiddleware<StateT, ContextT, BodyT>,
    parameterNamesList: string[],
    currentParameterPosition: number
  ): void {
    let isInserted = false;
    const isParam = this.isParamMiddleware ?? Layer.prototype.isParamMiddleware;

    for (
      let stackIndex = 0;
      stackIndex < middlewareStack.length;
      stackIndex++
    ) {
      const existingMiddleware = middlewareStack[stackIndex];
      if (!isParam(existingMiddleware)) {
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
      this._configurePathToRegexp();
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
      try {
        this._configurePathToRegexp();
      } catch (error) {
        const path = this.path as string;
        if (!this.opts.ignoreWildcardParameter || !path.endsWith('{/*rest}')) {
          throw error;
        }

        const options = normalizeLayerOptionsToPathToRegexp(this.opts);
        const prefix = path.slice(0, -'{/*rest}'.length);
        const { regexp, keys } = compilePathToRegexp(prefix, options);
        this.regexp = regexp;
        this.paramNames = keys;
        this._internalWildcard = undefined;
      }
    }
  }
}
