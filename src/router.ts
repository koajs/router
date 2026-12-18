import compose from 'koa-compose';
import HttpError from 'http-errors';

import Layer from './layer';
import { getAllHttpMethods, COMMON_HTTP_METHODS } from './utils/http-methods';
import {
  applyAllParameterMiddleware,
  applyParameterMiddlewareToRoute
} from './utils/parameter-helpers';
import { compilePathToRegexp } from './utils/path-to-regexp-wrapper';
import { debug } from './utils/debug';
import { safeDecodeURIComponent } from './utils/safe-decode-uri-components';
import {
  RouterEvents,
  RouterEventEmitter,
  resolveEvent,
  type RouterEventSelector
} from './utils/router-events';

import type {
  Middleware,
  ParameterizedContext,
  RouterOptions,
  RouterOptionsWithMethods,
  RouterMiddleware,
  RouterParameterMiddleware,
  RouterContext,
  RouterParameterContext,
  MatchResult,
  AllowedMethodsOptions,
  LayerOptions,
  RouterWithMethods
} from './types';

const httpMethods = getAllHttpMethods();
const MIDDLEWARE_BOUNDARY_PATH = String.raw`(?:\/|$)`;
const MIDDLEWARE_WILDCARD_PATH = '{/*rest}';

// Public instance type and default export type surface.
// These are intentionally declared in the type namespace (and can reference RouterImpl below).
export type RouterInstance<
  StateT = import('koa').DefaultState,
  ContextT = import('koa').DefaultContext
> = RouterImplementation<StateT, ContextT>;

export type Router<
  StateT = import('koa').DefaultState,
  ContextT = import('koa').DefaultContext
> = RouterInstance<StateT, ContextT>;

/**
 * Middleware with router property
 */
type RouterComposedMiddleware<
  StateT = import('koa').DefaultState,
  ContextT = import('koa').DefaultContext
> = Middleware<StateT, ContextT & RouterParameterContext<StateT, ContextT>> & {
  router?: Router<StateT, ContextT>;
};

type DecodedPath = {
  path: string;
  isDecoded: boolean;
};

type LayerMatch<StateT, ContextT> = {
  unmatchedMiddleware?: Layer<StateT, ContextT>[];
  decodedPaths?: Map<Layer<StateT, ContextT>, DecodedPath>;
};

/**
 * @module koa-router
 */
class RouterImplementation<
  StateT = import('koa').DefaultState,
  ContextT = import('koa').DefaultContext
> {
  opts: RouterOptions;
  methods: string[];
  exclusive: boolean;
  params: Record<
    string,
    | RouterParameterMiddleware<StateT, ContextT>
    | RouterParameterMiddleware<StateT, ContextT>[]
  >;
  stack: Layer<StateT, ContextT>[];
  host?: string | string[] | RegExp;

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
    this.opts = options;
    this.methods = this.opts.methods || [
      'HEAD',
      'OPTIONS',
      'GET',
      'PUT',
      'PATCH',
      'POST',
      'DELETE'
    ];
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
  static url(path: string | RegExp, ...arguments_: unknown[]): string {
    const temporaryLayer = new Layer(path, [], () => {});
    return temporaryLayer.url(...arguments_);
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
  use<T = {}, U = {}, B = unknown>(
    middleware: RouterMiddleware<StateT & T, ContextT & U, B>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}>(
    middleware: RouterComposedMiddleware<StateT & T, ContextT & U>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}, B = unknown>(
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}>(
    ...middleware: Array<RouterComposedMiddleware<StateT & T, ContextT & U>>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}, B = unknown>(
    path: string | RegExp | string[],
    middleware: RouterMiddleware<StateT & T, ContextT & U, B>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}>(
    path: string | RegExp | string[],
    middleware: RouterComposedMiddleware<StateT & T, ContextT & U>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}, B = unknown>(
    path: string | RegExp | string[],
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}>(
    path: string | RegExp | string[],
    ...middleware: Array<RouterComposedMiddleware<StateT & T, ContextT & U>>
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}, B = unknown>(
    path: string | RegExp | string[],
    m1: RouterMiddleware<StateT & T, ContextT & U, B>,
    m2:
      | RouterMiddleware<StateT & T, ContextT & U, B>
      | RouterComposedMiddleware<StateT & T, ContextT & U>,
    ...middleware: Array<
      | RouterMiddleware<StateT & T, ContextT & U, B>
      | RouterComposedMiddleware<StateT & T, ContextT & U>
    >
  ): Router<StateT, ContextT>;
  use<T = {}, U = {}, B = unknown>(
    m1: RouterMiddleware<StateT & T, ContextT & U, B>,
    m2:
      | RouterMiddleware<StateT & T, ContextT & U, B>
      | RouterComposedMiddleware<StateT & T, ContextT & U>,
    ...middleware: Array<
      | RouterMiddleware<StateT & T, ContextT & U, B>
      | RouterComposedMiddleware<StateT & T, ContextT & U>
    >
  ): Router<StateT, ContextT>;
  use(
    ...middleware: (
      | string
      | RegExp
      | string[]
      | RouterMiddleware<StateT, ContextT>
      | RouterComposedMiddleware<StateT, ContextT>
    )[]
  ): Router<StateT, ContextT> {
    if (this._isPathArray(middleware[0])) {
      return this._useWithPathArray(middleware);
    }

    let explicitPath: string | RegExp | undefined;

    const hasExplicitPath = this._hasExplicitPath(middleware[0]);
    if (hasExplicitPath) {
      explicitPath = middleware.shift() as string | RegExp;
    }

    if (middleware.length === 0) {
      throw new Error(
        'You must provide at least one middleware function to router.use()'
      );
    }

    for (const currentMiddleware of middleware) {
      if (this._isNestedRouter(currentMiddleware)) {
        this._mountNestedRouter(
          currentMiddleware as RouterComposedMiddleware<StateT, ContextT>,
          explicitPath
        );
      } else {
        this._registerMiddleware(
          currentMiddleware as RouterMiddleware<StateT, ContextT>,
          explicitPath,
          hasExplicitPath
        );
      }
    }

    return this;
  }

  /**
   * Check if first argument is an array of paths (all elements must be strings)
   * @private
   */
  private _isPathArray(firstArgument: unknown): firstArgument is string[] {
    return (
      Array.isArray(firstArgument) &&
      firstArgument.length > 0 &&
      firstArgument.every((item) => typeof item === 'string')
    );
  }

  /**
   * Check if first argument is an explicit path (string or RegExp)
   * Empty string counts as explicit path to enable param capture
   * @private
   */
  private _hasExplicitPath(firstArgument: unknown): boolean {
    return typeof firstArgument === 'string' || firstArgument instanceof RegExp;
  }

  /**
   * Check if middleware contains a nested router
   * @private
   */
  private _isNestedRouter(
    middleware: unknown
  ): middleware is RouterComposedMiddleware<StateT, ContextT> {
    return (
      typeof middleware === 'function' &&
      'router' in middleware &&
      middleware.router !== undefined
    );
  }

  /**
   * Apply middleware to multiple paths
   * @private
   */
  private _useWithPathArray(middleware: unknown[]): Router<StateT, ContextT> {
    const pathArray = middleware[0] as string[];
    const remainingMiddleware = middleware.slice(1);

    for (const singlePath of pathArray) {
      Reflect.apply(this.use, this, [singlePath, ...remainingMiddleware]);
    }

    return this;
  }

  /**
   * Mount a nested router
   * @private
   */
  private _mountNestedRouter(
    middlewareWithRouter: RouterComposedMiddleware<StateT, ContextT>,
    mountPath?: string | RegExp
  ): void {
    const nestedRouter = middlewareWithRouter.router!;

    const nestedLayers = [...nestedRouter.stack];

    const isMountPathHasParameters = this._hasPathParameters(mountPath);
    const isRouterPrefixHasParameters = this._hasPathParameters(
      this.opts.prefix
    );

    const mountedRouters = new Map<symbol, symbol>();
    const getMountedRouter = (router: symbol): symbol => {
      if (!mountedRouters.has(router)) {
        mountedRouters.set(router, Symbol('router'));
      }

      return mountedRouters.get(router)!;
    };

    for (const nestedLayer of nestedLayers) {
      const clonedLayer = Layer.clone(nestedLayer, nestedRouter.params);

      if (mountPath && typeof mountPath === 'string') {
        clonedLayer.setPrefix(mountPath);
      }
      if (this.opts.prefix) {
        clonedLayer.setPrefix(this.opts.prefix);
      }

      if (
        clonedLayer.methods.length === 0 &&
        (isMountPathHasParameters || isRouterPrefixHasParameters)
      ) {
        clonedLayer.opts.ignoreCaptures = false;
      }

      clonedLayer.routers = [
        ...(nestedLayer.routers ?? []).map((router) =>
          getMountedRouter(router)
        ),
        this._id
      ];

      clonedLayer.hosts = [...(nestedLayer.hosts ?? [])];
      if (nestedRouter.host) {
        clonedLayer.hosts.push(nestedRouter.host);
      }

      applyAllParameterMiddleware<StateT, ContextT>(clonedLayer, this.params);
      this.stack.push(clonedLayer);
    }
  }

  /**
   * Register regular middleware (not nested router)
   * @private
   */
  private _registerMiddleware(
    middleware: RouterMiddleware<StateT, ContextT>,
    explicitPath?: string | RegExp,
    hasExplicitPath?: boolean
  ): void {
    const isPrefixHasParameters = this._hasPathParameters(this.opts.prefix);

    if (typeof explicitPath === 'string' && !explicitPath.includes('*')) {
      explicitPath = explicitPath.replace(/(?<=[^/\\])\/+$/, '');
    }

    const effectiveExplicitPath = (() => {
      if (explicitPath !== undefined) return explicitPath;
      if (isPrefixHasParameters) return '';
      return;
    })();

    const isEffectiveHasExplicitPath =
      hasExplicitPath || (explicitPath === undefined && isPrefixHasParameters);

    const { path: middlewarePath, pathAsRegExp } =
      this._determineMiddlewarePath(effectiveExplicitPath);

    let finalPath: string | RegExp = middlewarePath;
    let isUsePathToRegexp = pathAsRegExp;

    const isRootPath = isEffectiveHasExplicitPath && middlewarePath === '/';

    if (isEffectiveHasExplicitPath && typeof middlewarePath === 'string') {
      finalPath = middlewarePath;
      isUsePathToRegexp = false;
    }

    const ignoreWildcardParameter =
      effectiveExplicitPath === '' &&
      middlewarePath === MIDDLEWARE_WILDCARD_PATH
        ? 'rest'
        : undefined;

    const middlewareLayer = this.register(finalPath, [], middleware, {
      end: isRootPath,
      ignoreCaptures: !isEffectiveHasExplicitPath && !isPrefixHasParameters,
      ignoreWildcardParameter,
      pathAsRegExp: isUsePathToRegexp
    });

    if (middlewareLayer instanceof Layer) {
      middlewareLayer.pathless = !effectiveExplicitPath;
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
    this._updatePrefix(prefixPath);
    return this;
  }

  private _determineMiddlewarePath(explicitPath?: string | RegExp): {
    path: string | RegExp;
    pathAsRegExp: boolean;
  } {
    if (explicitPath === '') {
      return { path: MIDDLEWARE_WILDCARD_PATH, pathAsRegExp: false };
    }
    if (explicitPath === undefined) {
      return { path: MIDDLEWARE_BOUNDARY_PATH, pathAsRegExp: true };
    }

    const isPathAsRegExp = typeof explicitPath !== 'string';
    return { path: explicitPath, pathAsRegExp: isPathAsRegExp };
  }

  private _hasPathParameters(path: string | RegExp = ''): boolean {
    if (typeof path !== 'string' || !path) return false;

    const { keys } = compilePathToRegexp(path, this.opts);
    return keys.length > 0;
  }

  private _updatePrefix(currentPrefix: string): void {
    const previousPrefix = this.opts.prefix || '';
    const normalizedPrefix = currentPrefix.replace(/\/$/, '');
    const isPrefixHasParameters = this._hasPathParameters(normalizedPrefix);
    const updateParameters =
      isPrefixHasParameters || this._hasPathParameters(previousPrefix);

    this.opts.prefix = normalizedPrefix;

    for (const route of this.stack) {
      this._updateRoutePrefix(route, previousPrefix);
      this._updateRouteCaptureOptions(route, isPrefixHasParameters);
      if (updateParameters) this._refreshParameterMiddleware(route);
    }
  }

  private _getUnprefixedPath(
    route: Readonly<Layer<StateT, ContextT>>,
    previousPrefix: string
  ): string | RegExp {
    if (typeof route.path !== 'string' || !previousPrefix) return route.path;

    const prefixedMiddlewarePaths = new Set([
      previousPrefix + MIDDLEWARE_BOUNDARY_PATH,
      previousPrefix + MIDDLEWARE_WILDCARD_PATH
    ]);
    const stripBoundary = previousPrefix + '/';
    const isExactPrefix = route.path === previousPrefix;
    const hasPrefixBoundary = route.path.startsWith(stripBoundary);
    const isPathlessMiddleware =
      route.methods.length === 0 && prefixedMiddlewarePaths.has(route.path);
    const hasReplaceablePrefix =
      isExactPrefix || hasPrefixBoundary || isPathlessMiddleware;
    if (!hasReplaceablePrefix) return route.path;

    return route.path.slice(previousPrefix.length) || '/';
  }

  private _updateRoutePrefix(
    route: Layer<StateT, ContextT>,
    previousPrefix: string
  ): void {
    route.path = this._getUnprefixedPath(route, previousPrefix);
    route.setPrefix(this.opts.prefix || '');
  }

  private _refreshParameterMiddleware(route: Layer<StateT, ContextT>): void {
    const isParam =
      route.isParamMiddleware ?? Layer.prototype.isParamMiddleware;
    const pending = new Set(Object.keys(this.params));
    const handlers = route.stack.filter(isParam);
    if (handlers.length > 0) {
      route.stack = route.stack.filter((fn) => !isParam(fn));
      for (const handler of handlers) {
        route.param(handler.param, handler._originalFn);
        pending.delete(handler.param);
      }
    }
    for (const name of pending) {
      applyParameterMiddlewareToRoute<StateT, ContextT>(
        route,
        name,
        this.params[name]
      );
    }
  }

  private _updateRouteCaptureOptions(
    route: Layer<StateT, ContextT>,
    isPrefixHasParameters: boolean
  ): void {
    if (route.methods.length === 0 && isPrefixHasParameters) {
      route.opts.ignoreCaptures = false;
    }
  }

  /**
   * Returns router middleware which dispatches a route matching the request.
   *
   * @returns Router middleware
   */
  middleware(): RouterComposedMiddleware<StateT, ContextT> {
    const dispatchMiddleware = function (
      this: Router<StateT, ContextT>,
      context: ParameterizedContext<
        StateT,
        ContextT & RouterParameterContext<StateT, ContextT>
      >,
      next: () => Promise<unknown>
    ) {
      debug('%s %s', context.method, context.path);

      if (!this.matchHost(context.host)) {
        return next();
      }

      // TODO: implement 'dispatch' event — fires on every request after host check,
      // before route matching. Useful for metrics and per-router request logging.
      // When implementing: add RouterEvents.Dispatch to RouterEvents in router-events.ts,
      // then call: this._events.emit(RouterEvents.Dispatch, context, next).

      const requestPath = this._getRequestPath(context);

      const matchResult = this.match(
        requestPath,
        context.method,
        context.host ?? ''
      );

      this._storeMatchedRoutes(context, matchResult);
      context.router = this;

      (context as RouterContext<StateT, ContextT>).routeMatched =
        matchResult.route;

      if (!matchResult.route) {
        // TODO: implement 'method-not-allowed' event — fires when matchResult.path.length > 0
        // (path matched but no layer had a matching HTTP method).
        // When implementing: add RouterEvents.MethodNotAllowed to RouterEvents in router-events.ts,
        // then call: this._events.emit(RouterEvents.MethodNotAllowed, context, next).

        return this._events.emit(
          RouterEvents.NotFound,
          context as RouterContext<StateT, ContextT>,
          next
        );
      }

      // TODO: implement 'match' event — fires after a route is matched, before handlers
      // run. ctx._matchedRoute is already set at this point. Useful for tracing.
      // When implementing: add RouterEvents.Match to RouterEvents in router-events.ts,
      // then call: this._events.emit(RouterEvents.Match, context, () => Promise.resolve()).

      const matchedLayers = matchResult.pathAndMethod;
      this._setMatchedRouteInfo(context, matchedLayers);

      const middlewareChain = this._buildMiddlewareChain(
        matchedLayers,
        requestPath,
        this._layerMatches.get(matchResult)
      );
      return compose(middlewareChain)(
        context as RouterContext<StateT, ContextT>,
        next
      );
    }.bind(this);

    (dispatchMiddleware as RouterComposedMiddleware<StateT, ContextT>).router =
      this;
    return dispatchMiddleware as RouterComposedMiddleware<StateT, ContextT>;
  }

  /**
   * Get the request path to use for routing
   * @private
   */
  private _getRequestPath(
    context: ParameterizedContext<
      StateT,
      ContextT & RouterParameterContext<StateT, ContextT>
    >
  ): string {
    const context_ = context as RouterContext<StateT, ContextT>;
    return (
      this.opts.routerPath ||
      context_.newRouterPath ||
      context_.path ||
      context_.routerPath ||
      ''
    );
  }

  /**
   * Store matched routes on context
   * @private
   */
  private _storeMatchedRoutes(
    context: ParameterizedContext<
      StateT,
      ContextT & RouterParameterContext<StateT, ContextT>
    >,
    matchResult: MatchResult<StateT, ContextT>
  ): void {
    const context_ = context as RouterContext<StateT, ContextT>;
    if (context_.matched) {
      context_.matched.push(...matchResult.path);
    } else {
      context_.matched = matchResult.path;
    }
  }

  /**
   * Set matched route information on context
   * @private
   */
  private _setMatchedRouteInfo(
    context: ParameterizedContext<
      StateT,
      ContextT & RouterParameterContext<StateT, ContextT>
    >,
    matchedLayers: Layer<StateT, ContextT>[]
  ): void {
    const context_ = context as RouterContext<StateT, ContextT>;
    const routeLayer = matchedLayers.findLast(
      (layer) => layer.methods.length > 0
    );

    if (routeLayer) {
      context_._matchedRoute = routeLayer.path as string;

      if (routeLayer.name) {
        context_._matchedRouteName = routeLayer.name;
      }
    }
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
    let layersToExecute: Layer<StateT, ContextT>[];
    let chosenLayer: Layer<StateT, ContextT> | undefined;
    if (this.exclusive) {
      const routeLayers = matchedLayers.filter(
        (layer) => layer.methods.length > 0
      );
      if (this.opts.exclusive === 'specificity') {
        for (const layer of routeLayers) {
          if (
            !chosenLayer ||
            layer.paramNames.length < chosenLayer.paramNames.length
          ) {
            chosenLayer = layer;
          }
        }
      } else {
        chosenLayer = routeLayers.at(-1);
      }

      layersToExecute = matchedLayers.filter(
        (layer) => layer.methods.length === 0 || layer === chosenLayer
      );
    } else {
      layersToExecute = matchedLayers;
    }

    let routes: Layer<StateT, ContextT>[] | undefined;
    const routeFor = (middleware: Layer<StateT, ContextT>) => {
      routes ??= layersToExecute.filter((layer) => layer.methods.length > 0);
      const route = routes.find((candidate) =>
        candidate.routers?.includes(middleware.routers[0])
      );
      return route;
    };

    const missing = layerMatch.unmatchedMiddleware?.filter(routeFor);
    let forcedMiddleware: Set<Layer<StateT, ContextT>> | undefined;
    if (missing?.length) {
      forcedMiddleware = new Set(missing);
      layersToExecute = this._mergeMiddleware(layersToExecute, missing);
    }

    const middlewareChain: RouterMiddleware<StateT, ContextT>[] = [];

    for (const layer of layersToExecute) {
      const metadataLayer = chosenLayer ?? layer;
      const isForced = forcedMiddleware?.has(layer);
      middlewareChain.push(
        (
          context: ParameterizedContext<
            StateT,
            ContextT & RouterParameterContext<StateT, ContextT>
          >,
          next: () => Promise<unknown>
        ) => {
          const routerContext = context as RouterContext<StateT, ContextT>;
          const needsPrefix =
            layer.pathless && !isForced && layer.paramNames.length > 0;
          const route = needsPrefix ? routeFor(layer) : undefined;
          const prefixRoute =
            typeof route?.path === 'string' ? route : undefined;
          const decodedPath = prefixRoute
            ? undefined
            : layerMatch.decodedPaths?.get(layer);
          const matchedPath = decodedPath?.path ?? requestPath;
          routerContext.captures = isForced
            ? []
            : layer.captures(matchedPath, prefixRoute);
          routerContext.request.params = layer.params(
            requestPath,
            routerContext.captures || [],
            routerContext.params,
            decodedPath?.isDecoded
          );
          routerContext.params = routerContext.request.params;
          routerContext.routerPath = metadataLayer.path as string;
          routerContext.routerName = metadataLayer.name || undefined;
          routerContext._matchedRoute = metadataLayer.path as string;

          if (this.exclusive || metadataLayer.name) {
            routerContext._matchedRouteName = metadataLayer.name || undefined;
          }

          return next();
        },
        ...(isForced ? this._forcedMiddleware(layer) : layer.stack)
      );
    }

    return middlewareChain;
  }

  private _forcedMiddleware(layer: Layer<StateT, ContextT>) {
    if (layer.isParamMiddleware) {
      const guards = layer.stack.filter((fn) => !layer.isParamMiddleware(fn));
      return guards;
    }

    const legacy = layer.stack.map((fn) => this._legacyGuard(fn));
    return legacy;
  }

  private _legacyGuard(
    fn: RouterMiddleware<StateT, ContextT>
  ): RouterMiddleware<StateT, ContextT> {
    const name = 'param' in fn && fn.param;
    const handler = '_originalFn' in fn && fn._originalFn;
    const marked = typeof name === 'string' && typeof handler === 'function';
    if (!marked) return fn;

    return (ctx, next) => {
      const restore = this._skipLegacyParam(ctx, name, handler);
      try {
        const result = fn(ctx, () => {
          restore();
          const downstream = next();
          return downstream;
        });
        return result;
      } finally {
        restore();
      }
    };
  }

  private _skipLegacyParam(
    ctx: RouterContext<StateT, ContextT>,
    name: string,
    handler: Function
  ) {
    const { params } = ctx;
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    const previous = Object.getOwnPropertyDescriptor(ctx, '_matchedParams');
    let active = true;
    const restore = () => {
      if (!active) return;
      active = false;
      if (previous) Object.defineProperty(ctx, '_matchedParams', previous);
      else delete ctx._matchedParams;
    };
    const skipped = new WeakMap([[handler, new Map([[name, value]])]]);
    Object.defineProperty(ctx, '_matchedParams', {
      configurable: true,
      get() {
        if (ctx.params === params) return skipped;
        restore();
        const current = ctx._matchedParams;
        return current;
      }
    });
    return restore;
  }

  private _mergeMiddleware(layers: typeof this.stack, missing: typeof layers) {
    const counts = this._countPrecedingMiddleware(layers, missing);
    const merged: typeof layers = [];
    const total = layers.length + missing.length;
    let matched = 0;
    let inserted = 0;
    for (let index = 0; index < total; index++) {
      const layer = layers[matched];
      const before = counts.get(layer) ?? missing.length;
      const needsMiddleware = inserted < before;
      if (needsMiddleware) {
        merged[index] = missing[inserted];
        inserted++;
      } else {
        merged[index] = layer;
        matched++;
      }
    }
    return merged;
  }

  private _countPrecedingMiddleware(
    layers: typeof this.stack,
    missing: typeof layers
  ) {
    const counts = new Map(layers.map((layer) => [layer, 0]));
    let count = 0;
    let next = 0;
    for (const layer of this.stack) {
      const isMissing = layer === missing[count];
      if (isMissing) count++;
      const needsMiddleware = count > 0 && counts.has(layer);
      if (needsMiddleware) counts.set(layer, count);
      const isNextMatch = layer === layers[next];
      if (!isNextMatch) continue;
      next++;
      const complete = count === missing.length || next === layers.length;
      if (complete) break;
    }
    return counts;
  }

  /** @private */
  private _getDecodedPaths(path: string): DecodedPath[] {
    return [
      {
        path: path.replaceAll(
          /%(?:2[de]|3\d|[46][1-9a-f]|[57][\da]|5f|7e)/gi,
          (escape) => String.fromCodePoint(Number.parseInt(escape.slice(1), 16))
        ),
        isDecoded: false
      },
      {
        path: path.replaceAll(
          /(?:%(?!2f|25)[\da-f]{2})+/gi,
          safeDecodeURIComponent
        ),
        isDecoded: false
      },
      {
        path: path.replaceAll(/(?:%[\da-f]{2})+/gi, safeDecodeURIComponent),
        isDecoded: true
      }
    ].filter((decodedPath) => decodedPath.path !== path);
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
    handler: RouterMiddleware<StateT, ContextT>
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
  ): RouterMiddleware<StateT, ContextT> {
    const implementedMethods = this.methods;

    return (
      context: ParameterizedContext<
        StateT,
        ContextT & RouterParameterContext<StateT, ContextT>
      >,
      next: () => Promise<unknown>
    ) => {
      const routerContext = context as RouterContext<StateT, ContextT>;
      return next().then(() => {
        if (!this._shouldProcessAllowedMethods(routerContext)) {
          return;
        }

        // Safe access since _shouldProcessAllowedMethods validates matched exists
        const matchedRoutes = routerContext.matched || [];
        const allowedMethods = this._collectAllowedMethods(matchedRoutes);
        const allowedMethodsList = Object.keys(allowedMethods);

        // Normalize method to uppercase for comparison
        const requestMethod = context.method.toUpperCase();
        if (!implementedMethods.includes(requestMethod)) {
          this._handleNotImplemented(
            routerContext,
            allowedMethodsList,
            options
          );
          return;
        }

        if (requestMethod === 'OPTIONS' && allowedMethodsList.length > 0) {
          this._handleOptionsRequest(routerContext, allowedMethodsList);
          return;
        }

        if (allowedMethodsList.length > 0 && !allowedMethods[requestMethod]) {
          this._handleMethodNotAllowed(
            routerContext,
            allowedMethodsList,
            options
          );
        }
      });
    };
  }

  /**
   * Check if we should process allowed methods
   * @private
   */
  private _shouldProcessAllowedMethods(
    context: RouterContext<StateT, ContextT>
  ): boolean {
    return !!(context.matched && (!context.status || context.status === 404));
  }

  /**
   * Collect all allowed methods from matched routes
   * @private
   */
  private _collectAllowedMethods(
    matchedRoutes: Layer<StateT, ContextT>[]
  ): Record<string, string> {
    const allowedMethods: Record<string, string> = {};

    for (const route of matchedRoutes) {
      for (const method of route.methods) {
        allowedMethods[method] = method;
      }
    }

    return allowedMethods;
  }

  /**
   * Handle 501 Not Implemented response
   * @private
   */
  private _handleNotImplemented(
    context: RouterContext<StateT, ContextT>,
    allowedMethodsList: string[],
    options: AllowedMethodsOptions
  ): void {
    if (options.throw) {
      const error =
        typeof options.notImplemented === 'function'
          ? options.notImplemented()
          : new HttpError.NotImplemented();
      throw error;
    }

    context.status = 501;
    context.set('Allow', allowedMethodsList.join(', '));
  }

  /**
   * Handle OPTIONS request
   * @private
   */
  private _handleOptionsRequest(
    context: RouterContext<StateT, ContextT>,
    allowedMethodsList: string[]
  ): void {
    context.status = 200;
    context.body = '';
    context.set('Allow', allowedMethodsList.join(', '));
  }

  /**
   * Handle 405 Method Not Allowed response
   * @private
   */
  private _handleMethodNotAllowed(
    context: RouterContext<StateT, ContextT>,
    allowedMethodsList: string[],
    options: AllowedMethodsOptions
  ): void {
    if (options.throw) {
      const error =
        typeof options.methodNotAllowed === 'function'
          ? options.methodNotAllowed()
          : new HttpError.MethodNotAllowed();
      throw error;
    }

    context.status = 405;
    context.set('Allow', allowedMethodsList.join(', '));
  }

  /**
   * Register route with all methods.
   *
   * @param args - Route arguments (name, path, middleware)
   * @returns This router instance
   */
  all<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  all<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  all(...arguments_: unknown[]): Router<StateT, ContextT> {
    let name: string | undefined;
    let path: string | RegExp | string[];
    let middleware: RouterMiddleware<StateT, ContextT>[];

    if (
      arguments_.length >= 2 &&
      (typeof arguments_[1] === 'string' || arguments_[1] instanceof RegExp)
    ) {
      name = arguments_[0] as string;
      path = arguments_[1] as string | RegExp;
      middleware = arguments_.slice(2) as RouterMiddleware<StateT, ContextT>[];
    } else {
      name = undefined;
      path = arguments_[0] as string | RegExp | string[];
      middleware = arguments_.slice(1) as RouterMiddleware<StateT, ContextT>[];
    }

    if (
      typeof path !== 'string' &&
      !(path instanceof RegExp) &&
      (!Array.isArray(path) || path.length === 0)
    )
      throw new Error('You have to provide a path when adding an all handler');

    const routeOptions: LayerOptions = {
      name,
      pathAsRegExp: path instanceof RegExp
    };

    this.register(path, httpMethods, middleware, {
      ...this.opts,
      ...routeOptions
    });

    return this;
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
  redirect(
    source: string | symbol,
    destination: string | symbol,
    code?: number
  ): Router<StateT, ContextT> {
    let resolvedSource: string = source as string;
    let resolvedDestination: string = destination as string;

    if (
      typeof source === 'symbol' ||
      (typeof source === 'string' && source[0] !== '/')
    ) {
      const sourceUrl = this.url(source as string);
      if (sourceUrl instanceof Error) throw sourceUrl;
      resolvedSource = sourceUrl;
    }

    if (
      typeof destination === 'symbol' ||
      (typeof destination === 'string' &&
        destination[0] !== '/' &&
        !destination.includes('://'))
    ) {
      const destinationUrl = this.url(destination as string);
      if (destinationUrl instanceof Error) throw destinationUrl;
      resolvedDestination = destinationUrl;
    }

    const result = this.all(
      resolvedSource,
      (
        context: ParameterizedContext<
          StateT,
          ContextT & RouterParameterContext<StateT, ContextT>
        >
      ) => {
        context.redirect(resolvedDestination);
        context.status = code || 301;
      }
    );
    return result as Router<StateT, ContextT>;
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
    path: string | RegExp | string[],
    methods: string[],
    middleware:
      | RouterMiddleware<StateT, ContextT>
      | RouterMiddleware<StateT, ContextT>[],
    additionalOptions: LayerOptions = {}
  ): Layer<StateT, ContextT> | Router<StateT, ContextT> {
    const mergedOptions = { ...this.opts, ...additionalOptions };

    if (Array.isArray(path)) {
      return this._registerMultiplePaths(
        path,
        methods,
        middleware,
        mergedOptions
      );
    }

    const routeLayer = this._createRouteLayer(
      path,
      methods,
      middleware,
      mergedOptions
    );

    if (this.opts.prefix) {
      routeLayer.setPrefix(this.opts.prefix);
    }

    applyAllParameterMiddleware<StateT, ContextT>(routeLayer, this.params);

    routeLayer.routers = [this._id];
    this.stack.push(routeLayer);

    debug('defined route %s %s', routeLayer.methods, routeLayer.path);

    return routeLayer;
  }

  /**
   * Register multiple paths with the same configuration
   * @private
   */
  private _registerMultiplePaths(
    pathArray: string[],
    methods: string[],
    middleware:
      | RouterMiddleware<StateT, ContextT>
      | RouterMiddleware<StateT, ContextT>[],
    options: LayerOptions
  ): Router<StateT, ContextT> {
    for (const singlePath of pathArray) {
      this.register.call(this, singlePath, methods, middleware, options);
    }

    return this;
  }

  /**
   * Create a route layer with given configuration
   * @private
   */
  private _createRouteLayer(
    path: string | RegExp,
    methods: string[],
    middleware:
      | RouterMiddleware<StateT, ContextT>
      | RouterMiddleware<StateT, ContextT>[],
    options: LayerOptions
  ): Layer<StateT, ContextT> {
    return new Layer<StateT, ContextT>(path, methods, middleware, {
      end: options.end === false ? options.end : true,
      name: options.name,
      sensitive: options.sensitive || false,
      strict: options.strict || false,
      prefix: options.prefix || '',
      ignoreCaptures: options.ignoreCaptures,
      ignoreWildcardParameter: options.ignoreWildcardParameter,
      pathAsRegExp: options.pathAsRegExp
    });
  }

  /**
   * Lookup route with given `name`.
   *
   * @param name - Route name
   * @returns Matched layer or false
   */
  route(name: string): Layer<StateT, ContextT> | false {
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
  url(name: string, ...arguments_: unknown[]): string | Error {
    const route = this.route(name);
    if (route) return route.url(...arguments_);

    // eslint-disable-next-line unicorn/no-useless-coercion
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
    const matchResult: MatchResult<StateT, ContextT> = {
      path: [],
      pathAndMethod: [],
      route: false
    };
    const layerMatch: LayerMatch<StateT, ContextT> = {};

    // Normalize method to uppercase for consistent comparison
    const normalizedMethod = method.toUpperCase();

    const hasEscapes = path.includes('%');
    let decodedPaths: DecodedPath[] | undefined;

    for (const layer of this.stack) {
      debug('test %s %s', layer.path, layer.regexp);

      const isMiddleware = layer.methods.length === 0;

      if (
        !isMiddleware &&
        layer.hosts?.length > 0 &&
        host !== undefined &&
        !layer.hosts.every((layerHost) => this._isHostMatch(layerHost, host))
      ) {
        continue;
      }

      let isPathMatch = layer.match(path);

      if (!isPathMatch && isMiddleware && hasEscapes) {
        decodedPaths ??= this._getDecodedPaths(path);
        const decodedPath = decodedPaths.find((decoded) =>
          layer.match(decoded.path)
        );

        if (decodedPath !== undefined) {
          isPathMatch = true;
          (layerMatch.decodedPaths ??= new Map()).set(layer, decodedPath);
        }
      }

      if (isPathMatch) {
        matchResult.path.push(layer);

        const isMatchesMethod = layer.methods.includes(normalizedMethod);

        if (isMiddleware || isMatchesMethod) {
          matchResult.pathAndMethod.push(layer);

          if (layer.methods.length > 0) {
            matchResult.route = true;
          }
        }
      } else if (layer.pathless) {
        (layerMatch.unmatchedMiddleware ??= []).push(layer);
      }
    }

    const { unmatchedMiddleware } = layerMatch;
    if (unmatchedMiddleware?.length) {
      const matchedRoutes = matchResult.pathAndMethod.filter(
        (layer) => layer.methods.length > 0
      );
      layerMatch.unmatchedMiddleware = unmatchedMiddleware.filter(
        (middleware) =>
          matchedRoutes.some((route) =>
            route.routers?.includes(middleware.routers[0])
          )
      );
    }

    if (layerMatch.unmatchedMiddleware?.length || layerMatch.decodedPaths) {
      this._layerMatches.set(matchResult, layerMatch);
    }

    return matchResult;
  }

  /**
   * Match given `input` to allowed host
   * @param input - Host to check
   * @returns Whether host matches
   */
  matchHost(input?: string): boolean {
    return this._isHostMatch(this.host, input);
  }

  private _isHostMatch(
    host: string | string[] | RegExp | undefined,
    input?: string
  ): boolean {
    if (!host) {
      return true;
    }

    if (!input) {
      return false;
    }

    if (typeof host === 'string') {
      return input === host;
    }

    if (Array.isArray(host)) {
      return host.includes(input);
    }

    if (host instanceof RegExp) {
      if (host.lastIndex !== 0) {
        host.lastIndex = 0;
      }

      return host.test(input);
    }

    return false;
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
    const hasHandlers = Object.hasOwn(this.params, parameter);
    const existing = hasHandlers ? this.params[parameter] : undefined;
    if (Array.isArray(existing)) {
      existing.push(middleware);
    } else if (hasHandlers) {
      this.params[parameter] = existing ? [existing, middleware] : [middleware];
    } else {
      const handlers = [middleware];
      Object.defineProperty(this.params, parameter, {
        value: handlers,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }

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
    ...arguments_: unknown[]
  ): Router<StateT, ContextT> {
    let name: string | undefined;
    let path: string | RegExp | string[];
    let middleware: RouterMiddleware<StateT, ContextT>[];

    if (
      arguments_.length >= 2 &&
      (typeof arguments_[1] === 'string' || arguments_[1] instanceof RegExp)
    ) {
      name = arguments_[0] as string;
      path = arguments_[1] as string | RegExp;
      middleware = arguments_.slice(2) as RouterMiddleware<StateT, ContextT>[];
    } else {
      name = undefined;
      path = arguments_[0] as string | RegExp | string[];
      middleware = arguments_.slice(1) as RouterMiddleware<StateT, ContextT>[];
    }

    if (
      typeof path !== 'string' &&
      !(path instanceof RegExp) &&
      (!Array.isArray(path) || path.length === 0)
    )
      throw new Error(
        `You have to provide a path when adding a ${method} handler`
      );

    const options: LayerOptions = {
      name,
      pathAsRegExp: path instanceof RegExp
    };

    this.register(path, [method], middleware, {
      ...this.opts,
      ...options
    });
    return this;
  }

  /**
   * HTTP GET method
   */
  get<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  get<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  get(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this._registerMethod('get', ...arguments_);
  }

  /**
   * HTTP POST method
   */
  post<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  post<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  post(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this._registerMethod('post', ...arguments_);
  }

  /**
   * HTTP PUT method
   */
  put<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  put<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  put(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this._registerMethod('put', ...arguments_);
  }

  /**
   * HTTP PATCH method
   */
  patch<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  patch<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  patch(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this._registerMethod('patch', ...arguments_);
  }

  /**
   * HTTP DELETE method
   */
  delete<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  delete<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  delete(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this._registerMethod('delete', ...arguments_);
  }

  /**
   * HTTP DELETE method alias (del)
   */
  del<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  del<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  del(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this.delete.apply(
      this,
      arguments_ as Parameters<typeof this.delete>
    );
  }

  /**
   * HTTP HEAD method
   */
  head<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  head<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  head(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this._registerMethod('head', ...arguments_);
  }

  /**
   * HTTP OPTIONS method
   */
  options<T = {}, U = {}, B = unknown>(
    name: string,
    path: string | RegExp,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  options<T = {}, U = {}, B = unknown>(
    path: string | RegExp | Array<string | RegExp>,
    ...middleware: Array<RouterMiddleware<StateT & T, ContextT & U, B>>
  ): Router<StateT, ContextT>;
  options(...arguments_: unknown[]): Router<StateT, ContextT> {
    return this._registerMethod('options', ...arguments_);
  }

  /**
   * Dynamic HTTP method handler for any method from http.METHODS.
   * Use this index signature to access methods like PURGE, COPY, CONNECT, TRACE, etc.
   * These are dynamically added at runtime from Node's http.METHODS.
   *
   * @example
   * ```typescript
   * // Type-safe way to use dynamic methods
   * const router = new Router();
   * router.register('/cache/:key', ['PURGE'], middleware);
   *
   * // Or cast to access dynamic method directly
   * (router as any).purge('/cache/:key', middleware);
   * ```
   */
  [method: string]: unknown;
}

/**
 * Router constructor interface with automatic type inference for custom HTTP methods.
 *
 * @example
 * ```typescript
 * // Methods are automatically typed based on what you pass
 * const router = new Router({
 *   methods: ['GET', 'POST', 'PURGE', 'CUSTOM'] as const
 * });
 *
 * // TypeScript knows these methods exist
 * router.get('/users', handler);
 * router.purge('/cache/:key', handler);
 * router.custom('/special', handler);
 * ```
 */
interface RouterConstructor {
  new <
    M extends string,
    StateT = import('koa').DefaultState,
    ContextT = import('koa').DefaultContext
  >(
    options: RouterOptionsWithMethods<M>
  ): RouterWithMethods<M, StateT, ContextT>;

  new <
    StateT = import('koa').DefaultState,
    ContextT = import('koa').DefaultContext
  >(
    options?: RouterOptions
  ): Router<StateT, ContextT>;

  /**
   * Generate URL from url pattern and given `params`.
   */
  url(path: string, parameters?: Record<string, unknown>): string;
  url(path: string, ...parameters: unknown[]): string;

  readonly prototype: Router;
}

export const Router: RouterConstructor =
  RouterImplementation as unknown as RouterConstructor;

export default Router;

/**
 * Create `router.verb()` methods, where *verb* is one of the HTTP verbs such
 * as `router.get()` or `router.post()`.
 *
 * Match URL patterns to callback functions or controller actions using `router.verb()`,
 * where **verb** is one of the HTTP verbs such as `router.get()` or `router.post()`.
 *
 * Additionally, `router.all()` can be used to match against all methods.
 */

for (const httpMethod of httpMethods) {
  const isAlreadyDefined =
    COMMON_HTTP_METHODS.includes(httpMethod) ||
    httpMethod in RouterImplementation.prototype;

  if (!isAlreadyDefined) {
    Object.defineProperty(RouterImplementation.prototype, httpMethod, {
      value: function (this: Router, ...arguments_: unknown[]) {
        return this._registerMethod(httpMethod, ...arguments_);
      },
      writable: true,
      configurable: true,
      enumerable: false
    });
  }
}
