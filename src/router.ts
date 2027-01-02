import compose from 'koa-compose';

import type { DefaultContext, DefaultState, Middleware, Next } from 'koa';

import Layer from './layer';
import {
  ALLOW_HEADER,
  DEBUG_MATCH,
  DEBUG_REQUEST,
  DEBUG_ROUTE,
  DEFAULT_METHODS,
  HTTP_METHODS,
  MISSING_ALL_PATH,
  MISSING_MIDDLEWARE,
  RouterEvents,
  TRAILING_SLASH
} from './constants';
import {
  applyParameterMiddleware,
  cloneMountedLayers,
  createDecodedPathMatcher,
  createMountConstraint,
  debug,
  generateUrl,
  getAllHttpMethods,
  getAllowedMethods,
  getDispatchLayers,
  getLayerOptions,
  getMethodStatus,
  getMiddlewarePath,
  getUnprefixedPath,
  hasPathParameters,
  isNestedRouter,
  isPathArray,
  matchesHost,
  matchesLayerHost,
  matchesMountConstraints,
  methodError,
  normalizeParameterMiddleware,
  prependMountPrefix,
  refreshParameterMiddleware,
  replaceMountPrefix,
  resolveEvent,
  RouterEventEmitter
} from './utils';
import type {
  AllowedMethodsOptions,
  Host,
  LayerMatch,
  LayerOptions,
  MatchResult,
  MountConstraint,
  ParameterHandlers,
  RouteArguments,
  RouteName,
  RoutePath,
  RouterComposedMiddleware,
  RouterContext,
  RouterEventHandler,
  RouterEventSelector,
  RouterMiddleware,
  RouterOptions,
  RouterParameterMiddleware,
  RouterVerbs,
  RoutingContext
} from './types';

// Node's HTTP verbs are installed on the prototype below.
export interface Router<StateT, ContextT> extends RouterVerbs<
  RouteArguments<StateT, ContextT>
> {}

export class Router<StateT = DefaultState, ContextT = DefaultContext> {
  opts: RouterOptions;
  methods: readonly string[];
  exclusive: boolean;
  params: Record<string, ParameterHandlers<StateT, ContextT>>;
  stack: Layer<StateT, ContextT>[];
  host?: Host;

  /**
   * Event emitter for router lifecycle events (experimental)
   * @internal
   */
  private _events: RouterEventEmitter<StateT, ContextT> =
    new RouterEventEmitter();

  /** @internal */
  private _id: symbol = Symbol('router');

  /** @internal */
  private _layerMatches = new WeakMap<
    MatchResult<StateT, ContextT>,
    LayerMatch<StateT, ContextT>
  >();

  /**
   * Create a new router.
   *
   * @example
   *
   * Basic usage:
   *
   * ```javascript
   * const Koa = require('koa');
   * const Router = require('@koa/router');
   *
   * const app = new Koa();
   * const router = new Router();
   *
   * router.get('/', (ctx, next) => {
   *   // ctx.router available
   * });
   *
   * app
   *   .use(router.routes())
   *   .use(router.allowedMethods());
   * ```
   *
   * @alias module:koa-router
   * @param opts - Router options
   * @constructor
   */
  constructor(options: RouterOptions = {}) {
    this.opts = { ...options };
    this.methods = this.opts.methods || [...DEFAULT_METHODS];
    this.exclusive = Boolean(this.opts.exclusive);

    this.params = {};
    this.stack = [];
    this.host = this.opts.host;
  }

  /**
   * Generate URL from url pattern and given `params`.
   *
   * @example
   *
   * ```javascript
   * const url = Router.url('/users/:id', {id: 1});
   * // => "/users/1"
   * ```
   *
   * @param path - URL pattern
   * @param args - URL parameters
   * @returns Generated URL
   */
  static url(path: string, ...arguments_: unknown[]): string {
    return generateUrl(path, arguments_);
  }

  /**
   * Use given middleware.
   *
   * Middleware run in the order they are defined by `.use()`. They are invoked
   * sequentially, requests start at the first middleware and work their way
   * "down" the middleware stack.
   *
   * @example
   *
   * ```javascript
   * // session middleware will run before authorize
   * router
   *   .use(session())
   *   .use(authorize());
   *
   * // use middleware only with given path
   * router.use('/users', userAuth());
   *
   * // or with an array of paths
   * router.use(['/users', '/admin'], userAuth());
   *
   * app.use(router.routes());
   * ```
   *
   * @param middleware - Middleware functions
   * @returns This router instance
   */
  use<T extends RouterMiddleware<StateT, ContextT>[]>(
    ...middleware: T extends [] ? never : T
  ): this;
  use<T extends RouterMiddleware<StateT, ContextT>[]>(
    path: RoutePath | string[],
    ...middleware: T extends [] ? never : T
  ): this;
  use(
    first?: RoutePath | string[] | RouterMiddleware<StateT, ContextT>,
    ...middleware: RouterMiddleware<StateT, ContextT>[]
  ): this {
    if (first === undefined) throw new Error(MISSING_MIDDLEWARE);
    if (isPathArray(first)) {
      for (const path of first) this.use(path, ...middleware);
      return this;
    }

    const hasPath = typeof first === 'string' || first instanceof RegExp;
    const path = hasPath ? first : undefined;
    if (!hasPath) middleware.unshift(first);
    if (middleware.length === 0) throw new Error(MISSING_MIDDLEWARE);

    for (const handler of middleware) {
      if (isNestedRouter(handler)) {
        this._mountNestedRouter(handler.router, path);
        continue;
      }
      const target = getMiddlewarePath(path, this.opts);
      const layer = this.register(target.path, [], handler, target.options);
      if (layer instanceof Layer) layer.pathless = target.pathless;
    }
    return this;
  }

  private _mountNestedRouter(
    router: Router<StateT, ContextT>,
    mountPath?: RoutePath
  ): void {
    const layers = cloneMountedLayers(router, this._id);
    const { prefix } = this.opts;
    const mountPrefix = typeof mountPath === 'string' ? mountPath : undefined;
    const mountConstraint =
      mountPath instanceof RegExp
        ? createMountConstraint(mountPath, prefix, this.opts.delimiter)
        : undefined;
    const mountHasParams = hasPathParameters(mountPath, this.opts);
    const prefixHasParams = hasPathParameters(prefix, this.opts);
    const captureParams = mountHasParams || prefixHasParams;
    const mountPrefixCache = mountPrefix
      ? new Map<MountConstraint, MountConstraint>()
      : undefined;
    const routerPrefixCache = prefix
      ? new Map<MountConstraint, MountConstraint>()
      : undefined;

    for (const layer of layers) {
      if (mountPrefix) {
        layer.setPrefix(mountPrefix);
        layer.mountPatterns = prependMountPrefix(
          layer.mountPatterns,
          mountPrefix,
          mountPrefixCache
        );
      }
      if (prefix) {
        layer.setPrefix(prefix);
        layer.mountPatterns = prependMountPrefix(
          layer.mountPatterns,
          prefix,
          routerPrefixCache
        );
      }
      if (mountConstraint) {
        const inherited = layer.mountPatterns ?? [];
        layer.mountPatterns = [...inherited, mountConstraint];
      }
      const capturePrefix = captureParams && layer.methods.length === 0;
      if (capturePrefix) layer.opts.ignoreCaptures = false;
      applyParameterMiddleware(layer, this.params);
      this.stack.push(layer);
    }
  }

  /**
   * Set the path prefix for a Router instance that was already initialized.
   * Note: Calling this method multiple times will replace the prefix, not stack them.
   *
   * @example
   *
   * ```javascript
   * router.prefix('/things/:thing_id')
   * ```
   *
   * @param prefixPath - Prefix string
   * @returns This router instance
   */
  prefix(prefixPath: string): Router<StateT, ContextT> {
    const previous = this.opts.prefix;
    const prefix = prefixPath.replace(TRAILING_SLASH, '');
    const captureParams = hasPathParameters(prefix, this.opts);
    const refreshParams =
      captureParams || hasPathParameters(previous, this.opts);
    this.opts.prefix = prefix;
    const mountPrefixCache = new Map<MountConstraint, MountConstraint>();

    for (const layer of this.stack) {
      const isMiddleware = layer.methods.length === 0;
      layer.path = getUnprefixedPath(layer.path, previous, isMiddleware);
      layer.setPrefix(prefix);
      layer.mountPatterns = replaceMountPrefix(
        layer.mountPatterns,
        previous,
        prefix,
        mountPrefixCache
      );
      const capturePrefix = isMiddleware && captureParams;
      if (capturePrefix) layer.opts.ignoreCaptures = false;
      if (refreshParams) refreshParameterMiddleware(layer, this.params);
    }
    return this;
  }

  /**
   * Returns router middleware which dispatches a route matching the request.
   *
   * @returns Router middleware
   */
  middleware(): RouterComposedMiddleware<StateT, ContextT> {
    const dispatch = (
      context: RoutingContext<StateT, ContextT>,
      next: Next
    ) => {
      debug(DEBUG_REQUEST, context.method, context.path);
      if (!this.matchHost(context.host)) return next();

      const requestPath = this._getRequestPath(context);
      const match = this.match(requestPath, context.method, context.host ?? '');
      this._setRouterContext(context, match);

      if (!match.route) {
        return this._events.emit(RouterEvents.NotFound, context, next);
      }

      const chain = this._buildMiddlewareChain(
        match.pathAndMethod,
        requestPath,
        this._layerMatches.get(match)
      );
      return compose(chain)(context as RouterContext<StateT, ContextT>, next);
    };

    return Object.assign(dispatch, { router: this });
  }

  /**
   * Get the request path to use for routing
   * @private
   */
  private _getRequestPath(context: RoutingContext<StateT, ContextT>): string {
    const routerPath =
      typeof context.routerPath === 'string' ? context.routerPath : '';
    return (
      this.opts.routerPath ||
      context.newRouterPath ||
      context.path ||
      routerPath
    );
  }

  private _setRouterContext(
    context: RoutingContext<StateT, ContextT>,
    matchResult: MatchResult<StateT, ContextT>
  ): void {
    if (context.matched) {
      context.matched.push(...matchResult.path);
    } else {
      context.matched = matchResult.path;
    }
    context.router = this;
    context.routeMatched = matchResult.route;
    if (!matchResult.route) return;

    const route = matchResult.pathAndMethod.findLast(
      (layer) => layer.methods.length > 0
    );
    if (!route) return;
    context._matchedRoute = route.path;
    if (route.name) context._matchedRouteName = route.name;
  }

  /**
   * Build middleware chain from matched layers
   * @private
   */
  private _buildMiddlewareChain(
    matchedLayers: Layer<StateT, ContextT>[],
    requestPath: string,
    layerMatch: LayerMatch<StateT, ContextT> = {}
  ): RouterMiddleware<StateT, ContextT>[] {
    const dispatch = getDispatchLayers(this, matchedLayers, layerMatch);
    const chain: RouterMiddleware<StateT, ContextT>[] = [];
    for (const layer of dispatch.layers) {
      const isForced = dispatch.forced?.has(layer);
      const handlers = isForced
        ? layer.stack.filter(
            (handler) => !('param' in handler && '_originalFn' in handler)
          )
        : layer.stack;

      const prepare: RouterMiddleware<StateT, ContextT> = (context, next) => {
        const needsPrefix =
          layer.pathless && !isForced && layer.paramNames.length > 0;
        const route = needsPrefix ? dispatch.routeFor(layer) : undefined;
        const prefix = typeof route?.path === 'string' ? route : undefined;
        const decoded = prefix
          ? undefined
          : layerMatch.decodedPaths?.get(layer);
        const path = decoded?.path ?? requestPath;
        context.captures = isForced ? [] : layer.captures(path, prefix);
        context.request.params = layer.params(
          requestPath,
          context.captures || [],
          context.params,
          decoded?.isDecoded
        );
        context.params = context.request.params;
        this._setLayerInfo(context, dispatch.chosen ?? layer);
        return next();
      };
      chain.push(prepare, ...handlers);
    }
    return chain;
  }

  private _setLayerInfo(
    context: RouterContext<StateT, ContextT>,
    layer: Layer<StateT, ContextT>
  ): void {
    context.routerPath = layer.path;
    context.routerName = layer.name || undefined;
    context._matchedRoute = layer.path;
    const updateName = this.exclusive || layer.name;
    if (updateName) context._matchedRouteName = layer.name || undefined;
  }

  routes(): RouterComposedMiddleware<StateT, ContextT> {
    return this.middleware();
  }

  /**
   * Register an event handler on the router.
   *
   * @experimental This API is experimental and may change in future versions.
   *
   * **Active events:**
   * - `'not-found'` — fires when no route matched path + method. Handlers are
   *   composed and called instead of `next()`, so they are responsible for
   *   calling `next()` themselves if they want to pass control downstream.
   *
   * @example
   *
   * All three forms are equivalent:
   *
   * ```javascript
   * import { RouterEvents } from '@koa/router';
   *
   * // Named constant (recommended — autocomplete + refactor safe)
   * router.on(RouterEvents.NotFound, handler);
   *
   * // Selector function (fluent style)
   * router.on((events) => events.NotFound, handler);
   *
   * // Raw string (still accepted)
   * router.on('not-found', handler);
   * ```
   *
   * Multiple handlers compose in registration order:
   *
   * ```javascript
   * router.on(RouterEvents.NotFound, async (ctx, next) => {
   *   console.log('no route matched', ctx.path);
   *   await next();
   * });
   * router.on(RouterEvents.NotFound, (ctx) => {
   *   ctx.status = 404;
   *   ctx.body = { error: 'Not Found' };
   * });
   * ```
   *
   * @param event - Event name string, `RouterEvents` constant, or selector
   *   function `(events) => events.NotFound` (see `RouterEventSelector`)
   * @param handler - Middleware to run when the event fires
   * @returns This router instance for chaining
   */
  on(
    event: RouterEventSelector,
    handler: RouterEventHandler<StateT, ContextT>
  ): Router<StateT, ContextT> {
    this._events.register(resolveEvent(event), handler);
    return this;
  }

  /**
   * Returns separate middleware for responding to `OPTIONS` requests with
   * an `Allow` header containing the allowed methods, as well as responding
   * with `405 Method Not Allowed` and `501 Not Implemented` as appropriate.
   *
   * @example
   *
   * ```javascript
   * const Koa = require('koa');
   * const Router = require('@koa/router');
   *
   * const app = new Koa();
   * const router = new Router();
   *
   * app.use(router.routes());
   * app.use(router.allowedMethods());
   * ```
   *
   * **Example with [Boom](https://github.com/hapijs/boom)**
   *
   * ```javascript
   * const Koa = require('koa');
   * const Router = require('@koa/router');
   * const Boom = require('boom');
   *
   * const app = new Koa();
   * const router = new Router();
   *
   * app.use(router.routes());
   * app.use(router.allowedMethods({
   *   throw: true,
   *   notImplemented: () => new Boom.notImplemented(),
   *   methodNotAllowed: () => new Boom.methodNotAllowed()
   * }));
   * ```
   *
   * @param options - Options object
   * @returns Middleware function
   */
  allowedMethods(
    options: AllowedMethodsOptions = {}
  ): Middleware<StateT, ContextT> {
    const implemented = this.methods;
    return async (context: RoutingContext<StateT, ContextT>, next) => {
      await next();
      const unanswered = !context.status || context.status === 404;
      if (!context.matched || !unanswered) return;

      const allowed = getAllowedMethods(context.matched);
      const method = context.method.toUpperCase();
      const status = getMethodStatus(method, implemented, allowed);
      if (!status) return;
      if (options.throw && status !== 200) throw methodError(status, options);

      context.status = status;
      if (status === 200) context.body = '';
      context.set(ALLOW_HEADER, allowed.join(', '));
    };
  }

  /**
   * Register route with all methods.
   *
   * @param args - Route arguments (name, path, middleware)
   * @returns This router instance
   */
  all(...args: RouteArguments<StateT, ContextT>) {
    return this._registerMethod('all', ...args);
  }

  /**
   * Redirect `source` to `destination` URL with optional 30x status `code`.
   *
   * Both `source` and `destination` can be route names.
   *
   * ```javascript
   * router.redirect('/login', 'sign-in');
   * ```
   *
   * This is equivalent to:
   *
   * ```javascript
   * router.all('/login', ctx => {
   *   ctx.redirect('/sign-in');
   *   ctx.status = 301;
   * });
   * ```
   *
   * @param source - URL or route name
   * @param destination - URL or route name
   * @param code - HTTP status code (default: 301)
   * @returns This router instance
   */
  redirect(source: RouteName, destination: RouteName, code?: number): this {
    const from = this._redirectPath(source);
    const external =
      typeof destination === 'string' && destination.includes('://');
    const to = external ? destination : this._redirectPath(destination);

    return this.all(from, (context) => {
      context.redirect(to);
      context.status = code || 301;
    });
  }

  private _redirectPath(value: RouteName): string {
    if (typeof value === 'string' && value.startsWith('/')) return value;
    const path = this.url(value);
    if (path instanceof Error) throw path;
    return path;
  }

  /**
   * Create and register a route.
   *
   * @param path - Path string
   * @param methods - Array of HTTP verbs
   * @param middleware - Middleware functions
   * @param additionalOptions - Additional options
   * @returns Created layer
   * @private
   */
  register(
    path: RoutePath | RoutePath[],
    methods: string[],
    middleware:
      | RouterMiddleware<StateT, ContextT>
      | RouterMiddleware<StateT, ContextT>[],
    additionalOptions: LayerOptions = {}
  ): Layer<StateT, ContextT> | Router<StateT, ContextT> {
    const options = { ...this.opts, ...additionalOptions };
    if (Array.isArray(path)) {
      for (const item of path)
        this.register(item, methods, middleware, options);
      return this;
    }

    const layerOptions = getLayerOptions(options);
    const layer = new Layer<StateT, ContextT>(
      path,
      methods,
      middleware,
      layerOptions
    );
    if (this.opts.prefix) layer.setPrefix(this.opts.prefix);
    applyParameterMiddleware(layer, this.params);
    layer.routers = [this._id];
    this.stack.push(layer);
    debug(DEBUG_ROUTE, layer.methods, layer.path);
    return layer;
  }

  /**
   * Lookup route with given `name`.
   *
   * @param name - Route name
   * @returns Matched layer or false
   */
  route(name: RouteName): Layer<StateT, ContextT> | false {
    const matchingRoute = this.stack.find((route) => route.name === name);
    return matchingRoute || false;
  }

  /**
   * Generate URL for route. Takes a route name and map of named `params`.
   *
   * @example
   *
   * ```javascript
   * router.get('user', '/users/:id', (ctx, next) => {
   *   // ...
   * });
   *
   * router.url('user', 3);
   * // => "/users/3"
   *
   * router.url('user', { id: 3 });
   * // => "/users/3"
   *
   * router.use((ctx, next) => {
   *   // redirect to named route
   *   ctx.redirect(ctx.router.url('sign-in'));
   * })
   *
   * router.url('user', { id: 3 }, { query: { limit: 1 } });
   * // => "/users/3?limit=1"
   *
   * router.url('user', { id: 3 }, { query: "limit=1" });
   * // => "/users/3?limit=1"
   * ```
   *
   * @param name - Route name
   * @param args - URL parameters
   * @returns Generated URL or Error
   */
  url(name: RouteName, ...arguments_: unknown[]): string | Error {
    const route = this.route(name);
    if (route) return route.url(...arguments_);

    return new Error(`No route found for name: ${String(name)}`);
  }

  /**
   * Match given `path` and return corresponding routes.
   *
   * @param path - Request path
   * @param method - HTTP method
   * @param host - Request host
   * @returns Match result with matched layers
   * @private
   */
  match(
    path: string,
    method: string,
    host?: string
  ): MatchResult<StateT, ContextT> {
    const result: MatchResult<StateT, ContextT> = {
      path: [],
      pathAndMethod: [],
      route: false
    };
    const meta: LayerMatch<StateT, ContextT> = {};
    const normalizedMethod = method.toUpperCase();
    const matchesDecoded = path.includes('%')
      ? createDecodedPathMatcher(path, meta)
      : undefined;
    let routeMountCache: Map<MountConstraint, boolean> | undefined;
    let middlewareMountCache: Map<MountConstraint, boolean> | undefined;

    for (const layer of this.stack) {
      debug(DEBUG_MATCH, layer.path, layer.regexp);
      const isMiddleware = layer.methods.length === 0;
      const rejected = !isMiddleware && !matchesLayerHost(layer.hosts, host);
      if (rejected) continue;

      if (!isMiddleware) {
        const matchesPath = layer.match(path);
        if (!matchesPath) continue;
        const mountCache = layer.mountPatterns?.length
          ? (routeMountCache ??= new Map())
          : undefined;
        const inMount = matchesMountConstraints(
          layer.mountPatterns,
          path,
          false,
          mountCache
        );
        if (!inMount) continue;
        result.path.push(layer);
        if (!layer.methods.includes(normalizedMethod)) continue;
        result.pathAndMethod.push(layer);
        result.route = true;
        continue;
      }

      const mountCache = layer.mountPatterns?.length
        ? (middlewareMountCache ??= new Map())
        : undefined;
      const inMount = matchesMountConstraints(
        layer.mountPatterns,
        path,
        true,
        mountCache
      );
      const matchesRaw = inMount && layer.match(path);
      const matches =
        matchesRaw || (matchesDecoded?.(layer, inMount, mountCache) ?? false);
      if (!matches) {
        const canForce = layer.pathless && inMount;
        if (canForce) {
          meta.unmatchedMiddleware ??= [];
          meta.unmatchedMiddleware.push(layer);
        }
        continue;
      }

      result.path.push(layer);
      result.pathAndMethod.push(layer);
    }

    const hasMetadata = meta.unmatchedMiddleware || meta.decodedPaths;
    if (hasMetadata) this._layerMatches.set(result, meta);
    return result;
  }

  /**
   * Match given `input` to allowed host
   * @param input - Host to check
   * @returns Whether host matches
   */
  matchHost(input?: string): boolean {
    return matchesHost(this.host, input);
  }

  /**
   * Run middleware for named route parameters. Useful for auto-loading or
   * validation.
   *
   * @example
   *
   * ```javascript
   * router
   *   .param('user', (id, ctx, next) => {
   *     ctx.user = users[id];
   *     if (!ctx.user) return ctx.status = 404;
   *     return next();
   *   })
   *   .get('/users/:user', ctx => {
   *     ctx.body = ctx.user;
   *   })
   *   .get('/users/:user/friends', ctx => {
   *     return ctx.user.getFriends().then(function(friends) {
   *       ctx.body = friends;
   *     });
   *   })
   *   // /users/3 => {"id": 3, "name": "Alex"}
   *   // /users/3/friends => [{"id": 4, "name": "TJ"}]
   * ```
   *
   * @param param - Parameter name
   * @param middleware - Parameter middleware
   * @returns This router instance
   */
  param(
    parameter: string,
    middleware: RouterParameterMiddleware<StateT, ContextT>
  ): Router<StateT, ContextT> {
    const registered = Object.hasOwn(this.params, parameter);
    const existing = registered ? this.params[parameter] : undefined;
    const handlers = normalizeParameterMiddleware(existing);
    handlers.push(middleware);
    this.params[parameter] = handlers;

    for (const route of this.stack) {
      route.param(parameter, middleware);
    }

    return this;
  }

  /**
   * Helper method for registering HTTP verb routes
   * @internal - Used by dynamically added HTTP methods
   */
  _registerMethod(
    method: string,
    ...args: RouteArguments<StateT, ContextT>
  ): this {
    const [first, second] = args;
    const named = typeof second === 'string' || second instanceof RegExp;
    const name = named ? (first as RouteName) : undefined;
    const path = named ? second : first;
    const validPath =
      typeof path === 'string' ||
      path instanceof RegExp ||
      (Array.isArray(path) && path.length > 0);
    if (!validPath) {
      if (method === 'all') throw new Error(MISSING_ALL_PATH);
      throw new Error(
        `You have to provide a path when adding a ${method} handler`
      );
    }

    const middleware = args.slice(named ? 2 : 1) as RouterMiddleware<
      StateT,
      ContextT
    >[];
    const methods = method === 'all' ? httpMethods : [method];
    const pathAsRegExp = path instanceof RegExp;
    this.register(path, methods, middleware, {
      ...this.opts,
      name,
      pathAsRegExp
    });
    return this;
  }

  del(...args: RouteArguments<StateT, ContextT>) {
    return this.delete(...args);
  }
}

export default Router;

const httpMethods = [...new Set([...HTTP_METHODS, ...getAllHttpMethods()])];

for (const httpMethod of httpMethods) {
  if (httpMethod in Router.prototype) continue;

  Object.defineProperty(Router.prototype, httpMethod, {
    value: function (
      this: Router,
      ...args: RouteArguments<DefaultState, DefaultContext>
    ) {
      return this._registerMethod(httpMethod, ...args);
    },
    writable: true,
    configurable: true,
    enumerable: false
  });
}
