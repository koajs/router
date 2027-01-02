/**
 * Type definitions for @koa/router
 */

import type { ParsedUrlQueryInput } from 'node:querystring';
import type {
  DefaultContext,
  DefaultState,
  Middleware,
  Next,
  ParameterizedContext
} from 'koa';
import type {
  CompileOptions,
  ParseOptions,
  PathToRegexpOptions
} from 'path-to-regexp';
import type { HTTP_METHODS, RouterEvents } from './constants';
import type Router from './router';
import type RouterLayer from './layer';

export type RouterInstance<
  StateT = DefaultState,
  ContextT = DefaultContext
> = Router<StateT, ContextT>;
export type RouteName = string | symbol;
export type RoutePath = string | RegExp;
export type Host = string | string[] | RegExp;
export type RouteParams = Record<string, string>;
export type Captures = (string | undefined)[];

export type RouterOptions = PathToRegexpOptions & {
  /** Run the last matching route, or the one with the fewest parameters. */
  exclusive?: boolean | 'specificity';
  prefix?: string;
  host?: Host;
  /** Methods recognized by allowedMethods(). */
  methods?: readonly string[];
  routerPath?: string;
  ignoreCaptures?: boolean;
  strict?: boolean;
};

export type LayerOptions = PathToRegexpOptions & {
  name?: RouteName | null;
  strict?: boolean;
  prefix?: string;
  ignoreCaptures?: boolean;
  /** @internal Generated wildcard excluded from ctx.params. */
  ignoreWildcardParameter?: string | number;
  pathAsRegExp?: boolean;
};

export type UrlQuery = ParsedUrlQueryInput | string;

export type UrlOptions = CompileOptions &
  ParseOptions & {
    query?: UrlQuery;
  };

export type ValidationArguments =
  | [context: { params?: RouteParams }, next: Next]
  | [value: string | undefined, context: unknown, next: Next];

export type ParameterValidationOptions = {
  /** Defaults to 400. */
  status?: number;
  message?: string;
  expose?: boolean;
  createError?: (parameterName: string, value: string) => Error;
};

export type Layer<
  StateT = DefaultState,
  ContextT = DefaultContext
> = RouterLayer<StateT, ContextT>;

export type DecodedPath = {
  path: string;
  isDecoded: boolean;
};

export type MountConstraint = {
  readonly pattern: RegExp;
  readonly insensitivePattern?: RegExp;
  readonly prefix: string;
  readonly prefixRegexp?: RegExp;
  readonly staticPrefix?: boolean;
  readonly delimiter?: string;
};

export type LayerMatch<StateT, ContextT> = {
  unmatchedMiddleware?: Layer<StateT, ContextT>[];
  decodedPaths?: Map<Layer<StateT, ContextT>, DecodedPath>;
};

export type MatchResult<StateT = DefaultState, ContextT = DefaultContext> = {
  path: Layer<StateT, ContextT>[];
  pathAndMethod: Layer<StateT, ContextT>[];
  /** At least one route matched both path and method. */
  route: boolean;
};

export type AllowedMethodsOptions = {
  throw?: boolean;
  notImplemented?: () => Error;
  methodNotAllowed?: () => Error;
};

/** Koa enters the router before a layer has supplied parameters. */
export type RoutingContext<StateT, ContextT> = ParameterizedContext<
  StateT,
  ContextT
> & {
  router?: Router<StateT, ContextT>;
  params?: RouteParams;
  request: { params?: RouteParams };
  routerPath?: RoutePath;
  routerName?: RouteName;
  matched?: Layer<StateT, ContextT>[];
  routeMatched?: boolean;
  captures?: Captures;
  newRouterPath?: string;
  _matchedRoute?: RoutePath;
  _matchedRouteName?: RouteName;
  _matchedParams?: WeakMap<object, Map<string, string | undefined>>;
};

/** Context passed to middleware after a route matches. */
export type RouterContext<
  StateT = DefaultState,
  ContextT = DefaultContext
> = RoutingContext<StateT, ContextT> & {
  router: Router<StateT, ContextT>;
  params: RouteParams;
  request: { params: RouteParams };
};

export type RouterMiddleware<
  StateT = DefaultState,
  ContextT = DefaultContext
> = (context: RouterContext<StateT, ContextT>, next: Next) => unknown;

export type RouterParameterMiddleware<
  StateT = DefaultState,
  ContextT = DefaultContext
> = (
  value: string | undefined,
  context: RouterContext<StateT, ContextT>,
  next: Next
) => unknown;

export type RouterComposedMiddleware<StateT, ContextT> = Middleware<
  StateT,
  ContextT
> & {
  router: Router<StateT, ContextT>;
};

export type LayerMiddleware<StateT, ContextT> = RouterMiddleware<
  StateT,
  ContextT
> & {
  param?: string;
  _originalFn?: RouterParameterMiddleware<StateT, ContextT>;
};

export type ParameterHandlers<StateT, ContextT> =
  | RouterParameterMiddleware<StateT, ContextT>
  | RouterParameterMiddleware<StateT, ContextT>[];

export type RouterEvent = (typeof RouterEvents)[keyof typeof RouterEvents];
export type RouterEventSelector =
  | RouterEvent
  | ((events: typeof RouterEvents) => RouterEvent);

export type RouterEventHandler<
  StateT = DefaultState,
  ContextT = DefaultContext
> = (context: RoutingContext<StateT, ContextT>, next: Next) => unknown;

export type RouteArguments<StateT, ContextT> =
  | [
      path: RoutePath | RoutePath[],
      ...middleware: RouterMiddleware<StateT, ContextT>[]
    ]
  | [
      name: RouteName,
      path: RoutePath,
      ...middleware: RouterMiddleware<StateT, ContextT>[]
    ];

/** Method syntax lets subclasses override verbs installed on Router.prototype. */
export interface RouterVerbs<Args extends unknown[]> {
  acl(...args: Args): this;
  bind(...args: Args): this;
  checkout(...args: Args): this;
  connect(...args: Args): this;
  copy(...args: Args): this;
  delete(...args: Args): this;
  get(...args: Args): this;
  head(...args: Args): this;
  link(...args: Args): this;
  lock(...args: Args): this;
  'm-search'(...args: Args): this;
  merge(...args: Args): this;
  mkactivity(...args: Args): this;
  mkcalendar(...args: Args): this;
  mkcol(...args: Args): this;
  move(...args: Args): this;
  notify(...args: Args): this;
  options(...args: Args): this;
  patch(...args: Args): this;
  post(...args: Args): this;
  propfind(...args: Args): this;
  proppatch(...args: Args): this;
  purge(...args: Args): this;
  put(...args: Args): this;
  query(...args: Args): this;
  rebind(...args: Args): this;
  report(...args: Args): this;
  search(...args: Args): this;
  source(...args: Args): this;
  subscribe(...args: Args): this;
  trace(...args: Args): this;
  unbind(...args: Args): this;
  unlink(...args: Args): this;
  unlock(...args: Args): this;
  unsubscribe(...args: Args): this;
}

export type RouterMethodFunction<
  StateT = DefaultState,
  ContextT = DefaultContext
> = Router<StateT, ContextT>['get'];

export type HttpMethod = (typeof HTTP_METHODS)[number] | 'del';
