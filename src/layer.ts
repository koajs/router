import type { DefaultState, DefaultContext } from 'koa';
import type { Key } from 'path-to-regexp';
import type {
  Captures,
  Host,
  LayerMiddleware,
  LayerOptions,
  MountConstraint,
  RouteName,
  RouteParams,
  RoutePath,
  RouterMiddleware,
  RouterParameterMiddleware
} from './types';
import {
  LEADING_OPTIONAL_SLASH,
  MIDDLEWARE_BOUNDARIES,
  MIDDLEWARE_BOUNDARY_PATH,
  MIDDLEWARE_WILDCARD,
  MIDDLEWARE_WILDCARD_PATH,
  PREFIX_SYNTAX
} from './constants';
import {
  compilePathToRegexp,
  createParamMiddleware,
  generateUrl,
  normalizeHttpMethods,
  normalizeLayerOptionsToPathToRegexp,
  normalizeMiddleware,
  safeDecodeURIComponent,
  testRegExp
} from './utils';

/**
 * Layer class represents a single route or middleware layer.
 * It handles path matching, parameter extraction, and middleware execution.
 *
 * @typeParam StateT - Custom state type extending Koa's DefaultState
 * @typeParam ContextT - Custom context type extending Koa's DefaultContext
 */
export default class Layer<StateT = DefaultState, ContextT = DefaultContext> {
  opts: LayerOptions;
  name: RouteName | undefined;
  methods: string[];
  paramNames: Key[];
  stack: LayerMiddleware<StateT, ContextT>[];
  path: RoutePath;
  regexp!: RegExp;

  /** @internal */
  private _insensitiveRegexp?: RegExp;
  private _internalWildcard?: Key;

  /** @internal */
  pathless = false;

  /** @internal */
  routers: symbol[] = [];

  /** @internal */
  hosts: Host[] = [];

  mountPatterns?: readonly MountConstraint[];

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
    path: RoutePath,
    methods: string[],
    middleware:
      | RouterMiddleware<StateT, ContextT>
      | Array<RouterMiddleware<StateT, ContextT>>,
    options: LayerOptions = {}
  ) {
    this.methods = normalizeHttpMethods(methods);
    const isMiddleware = this.methods.length === 0;
    this.opts = { ...options };
    if (isMiddleware) this.opts.sensitive = false;
    this.name = this.opts.name || undefined;
    this.stack = normalizeMiddleware(middleware, methods, this.name || path);
    this.path = path;
    this.paramNames = [];
    this._configurePathMatching();
  }

  /**
   * Configure path matching regexp and parameters
   * @private
   */
  private _configurePathMatching(): void {
    const { path } = this;
    if (path instanceof RegExp) {
      this.regexp = path;
      const needsFallback = this.methods.length === 0 && !path.ignoreCase;
      if (needsFallback) {
        this._insensitiveRegexp = new RegExp(path.source, `${path.flags}i`);
      }
      return;
    }
    if (typeof path !== 'string') return;
    if (this.opts.pathAsRegExp) {
      this.regexp = new RegExp(path);
      return;
    }
    this._configurePathToRegexp(path);
  }

  private _configurePathToRegexp(path: string): void {
    const options = normalizeLayerOptionsToPathToRegexp(this.opts);
    const { regexp, keys } = compilePathToRegexp(path, options);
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
    if (testRegExp(this.regexp, path)) return true;
    return (
      this._insensitiveRegexp !== undefined &&
      testRegExp(this._insensitiveRegexp, path)
    );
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
    captures: Captures,
    existingParameters?: RouteParams,
    isDecoded = false
  ): RouteParams {
    const params = this._inheritedParams(captures, existingParameters);
    captures.forEach((value, index) => {
      const key = this.paramNames[index];
      const skip = !key || key === this._internalWildcard || !value;
      if (skip) return;
      params[key.name] = isDecoded ? value : safeDecodeURIComponent(value);
    });
    return params;
  }

  private _inheritedParams(
    captures: Captures,
    existingParameters?: RouteParams
  ): RouteParams {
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
  captures(path: string, route?: Layer<StateT, ContextT>): Captures {
    if (this.opts.ignoreCaptures) return [];

    const source = route ?? this;
    let regexp = source.regexp;
    const fallback = source._insensitiveRegexp;
    const useFallback = fallback && !testRegExp(regexp, path);
    if (useFallback) regexp = fallback;
    if (regexp.lastIndex !== 0) regexp.lastIndex = 0;

    const match = regexp.exec(path);
    if (!match) return [];
    const captures = match.slice(1);
    if (!route) return captures;
    return this._prefixCaptures(captures, route.paramNames);
  }

  private _prefixCaptures(captures: Captures, routeKeys: Key[]) {
    const values = new Map<Key, string | undefined>();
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
    return generateUrl(this.path, arguments_);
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
    parameterHandler: RouterParameterMiddleware<StateT, ContextT>
  ): this {
    const positions = new Map<string, number>();
    for (const key of this.paramNames) {
      const skip = key === this._internalWildcard || positions.has(key.name);
      if (!skip) positions.set(key.name, positions.size);
    }
    const position = positions.get(parameterName);
    if (position === undefined) return this;

    // Keep handlers in URL order, before regular middleware.
    const index = this.stack.findIndex((handler) => {
      if (!handler.param) return true;
      const current = positions.get(handler.param);
      return current !== undefined && current > position;
    });
    const middleware = createParamMiddleware(parameterName, parameterHandler);
    const insertAt = index === -1 ? this.stack.length : index;
    this.stack.splice(insertAt, 0, middleware);
    return this;
  }

  /**
   * Prefix route path.
   *
   * @param prefixPath - Prefix to prepend
   * @returns This layer instance
   * @private
   */
  setPrefix(prefixPath: string): this {
    if (typeof this.path !== 'string') return this;
    const isRootPrefix =
      prefixPath === '/' &&
      (LEADING_OPTIONAL_SLASH.test(this.path) ||
        this.path === MIDDLEWARE_BOUNDARY_PATH);
    if (isRootPrefix) return this;

    this.path = this._applyPrefix(this.path, prefixPath);
    this._reconfigurePathMatching(this.path, prefixPath);
    return this;
  }

  private _applyPrefix(path: string, prefix: string): string {
    const replaceRoot = path === '/' && this.opts.strict !== true;
    if (replaceRoot) return prefix;

    const needsWildcard =
      this.opts.pathAsRegExp === true && PREFIX_SYNTAX.test(prefix);
    if (!needsWildcard) return prefix + path;

    const boundary = MIDDLEWARE_BOUNDARIES.find((suffix) =>
      path.endsWith(suffix)
    );
    if (!boundary) return prefix + path;

    this.opts.pathAsRegExp = false;
    this.opts.ignoreWildcardParameter = MIDDLEWARE_WILDCARD;
    return prefix + path.slice(0, -boundary.length) + MIDDLEWARE_WILDCARD_PATH;
  }

  private _reconfigurePathMatching(path: string, prefix: string): void {
    const keepRegExp = this.opts.pathAsRegExp && !prefix.includes(':');
    if (keepRegExp) {
      const pattern = path.startsWith('^') ? path : `^${path}`;
      this.regexp = new RegExp(pattern, this.opts.sensitive ? '' : 'i');
      return;
    }

    if (this.opts.pathAsRegExp) this.opts.pathAsRegExp = false;
    try {
      this._configurePathToRegexp(path);
    } catch (error) {
      const hasWildcard =
        this.opts.ignoreWildcardParameter &&
        path.endsWith(MIDDLEWARE_WILDCARD_PATH);
      if (!hasWildcard) throw error;
      this._configurePathToRegexp(
        path.slice(0, -MIDDLEWARE_WILDCARD_PATH.length)
      );
      this._internalWildcard = undefined;
    }
  }
}
