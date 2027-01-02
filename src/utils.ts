import { METHODS } from 'node:http';
import { format as formatUrl, parse as parseUrl } from 'node:url';
import debugModule from 'debug';
import createHttpError from 'http-errors';
import compose from 'koa-compose';
import {
  compile as compilePath,
  parse as parsePath,
  pathToRegexp
} from 'path-to-regexp';
import type { Key, ParamData, Token } from 'path-to-regexp';
import type { DefaultContext, DefaultState, Next } from 'koa';

import type Router from './router';
import {
  DEBUG_NAMESPACE,
  ENCODED_BYTES,
  ENCODED_EXCEPT_SLASH_AND_PERCENT,
  ENCODED_UNRESERVED,
  INVALID_PARAMETER_PATTERN,
  LEADING_SLASHES,
  LEGACY_WILDCARD,
  MIDDLEWARE_BOUNDARY_PATH,
  MIDDLEWARE_TRAILING_SLASHES,
  MIDDLEWARE_WILDCARD,
  MIDDLEWARE_WILDCARD_PATH,
  PREFIX_SYNTAX,
  REGEXP_URL_ERROR,
  RouterEvents
} from './constants';
import type {
  AllowedMethodsOptions,
  DecodedPath,
  Host,
  Layer,
  LayerMatch,
  LayerMiddleware,
  LayerOptions,
  MountConstraint,
  ParameterHandlers,
  ParameterValidationOptions,
  RouteName,
  RoutePath,
  RouterComposedMiddleware,
  RouterEvent,
  RouterEventHandler,
  RouterEventSelector,
  RouterMiddleware,
  RouterOptions,
  RouterParameterMiddleware,
  RoutingContext,
  UrlOptions,
  UrlQuery,
  ValidationArguments
} from './types';

/** Compose handlers in registration order, scoped to one router. */
export class RouterEventEmitter<
  StateT = DefaultState,
  ContextT = DefaultContext
> {
  private readonly handlers = new Map<
    RouterEvent,
    RouterEventHandler<StateT, ContextT>[]
  >();

  register(
    event: RouterEvent,
    handler: RouterEventHandler<StateT, ContextT>
  ): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  emit(
    event: RouterEvent,
    context: RoutingContext<StateT, ContextT>,
    next: Next
  ): Promise<unknown> {
    const handlers = this.handlers.get(event);
    if (!handlers?.length) return next();
    return compose(handlers)(context, next);
  }
}

export { compile as compilePath, parse as parsePath } from 'path-to-regexp';
export const debug = debugModule(DEBUG_NAMESPACE);
const parameterWrapper = Symbol.for('@koa/router/param');

export function getAllHttpMethods(): string[] {
  return METHODS.map((method) => method.toLowerCase());
}

export function getAllowedMethods(routes: { methods: string[] }[]): string[] {
  const methods = new Set<string>();
  for (const route of routes) {
    for (const method of route.methods) methods.add(method);
  }
  return [...methods];
}

export function getMethodStatus(
  method: string,
  implemented: readonly string[],
  allowed: string[]
) {
  if (!implemented.includes(method)) return 501;
  if (allowed.length === 0) return;
  if (method === 'OPTIONS') return 200;
  if (allowed.includes(method)) return;
  return 405;
}

export function methodError(status: 405 | 501, options: AllowedMethodsOptions) {
  if (status === 501) {
    if (typeof options.notImplemented === 'function')
      return options.notImplemented();
    return new createHttpError.NotImplemented();
  }
  if (typeof options.methodNotAllowed === 'function')
    return options.methodNotAllowed();
  return new createHttpError.MethodNotAllowed();
}

/** GET layers also accept HEAD requests. */
export function normalizeHttpMethods(methods: string[]): string[] {
  const normalized = new Set(methods.map((method) => method.toUpperCase()));
  const needsHead = normalized.has('GET') && !normalized.has('HEAD');
  if (needsHead) return ['HEAD', ...normalized];
  return [...normalized];
}

export function normalizeMiddleware<T>(
  middleware: T | T[],
  methods: string[],
  route: RouteName | RoutePath
): T[] {
  const handlers = Array.isArray(middleware) ? [...middleware] : [middleware];
  for (const handler of handlers) {
    const type = typeof handler;
    if (type === 'function') continue;
    throw new Error(
      `${methods.toString()} \`${String(route)}\`: \`middleware\` must be a function, not \`${type}\``
    );
  }
  return handlers;
}

export function matchesLayerHost(
  hosts: Host[] | undefined,
  host?: string
): boolean {
  const unrestricted = host === undefined || !hosts?.length;
  if (unrestricted) return true;
  return hosts.every((rule) => matchesHost(rule, host));
}

export function matchesHost(host: Host | undefined, input?: string): boolean {
  if (!host) return true;
  if (!input) return false;
  if (typeof host === 'string') return input === host;
  if (Array.isArray(host)) return host.includes(input);
  return host instanceof RegExp && testRegExp(host, input);
}

export function testRegExp(regexp: RegExp, input: string): boolean {
  if (regexp.lastIndex !== 0) regexp.lastIndex = 0;
  return regexp.test(input);
}

export function createMountConstraint(
  pattern: RegExp,
  prefix?: string,
  delimiter?: string
): MountConstraint {
  const cloned = new RegExp(pattern.source, pattern.flags);
  const insensitivePattern = pattern.ignoreCase
    ? undefined
    : new RegExp(pattern.source, `${pattern.flags}i`);
  const normalized = normalizeMountPrefix(prefix);
  const prefixRegexp = compileMountPrefix(normalized, delimiter);
  const staticPrefix = Boolean(normalized) && !PREFIX_SYNTAX.test(normalized);
  const constraint: MountConstraint = {
    pattern: cloned,
    insensitivePattern,
    prefix: normalized,
    prefixRegexp,
    staticPrefix,
    delimiter
  };
  return constraint;
}

export function prependMountPrefix(
  constraints: readonly MountConstraint[] | undefined,
  prefix: string,
  cache?: Map<MountConstraint, MountConstraint>
): readonly MountConstraint[] | undefined {
  const normalized = normalizeMountPrefix(prefix);
  if (!constraints?.length || !normalized) return constraints;
  const updated = mapMountConstraints(
    constraints,
    (constraint) =>
      withMountPrefix(constraint, `${normalized}${constraint.prefix}`),
    cache
  );
  return updated;
}

export function replaceMountPrefix(
  constraints: readonly MountConstraint[] | undefined,
  previous: string | undefined,
  next: string,
  cache?: Map<MountConstraint, MountConstraint>
): readonly MountConstraint[] | undefined {
  if (!constraints?.length) return constraints;
  const nextPrefix = normalizeMountPrefix(next);
  const updated = mapMountConstraints(
    constraints,
    (constraint) => {
      const base = stripMountPrefix(constraint.prefix, previous);
      return withMountPrefix(constraint, `${nextPrefix}${base}`);
    },
    cache
  );
  return updated;
}

function matchesCachedMountConstraint(
  constraint: MountConstraint,
  path: string,
  isMiddleware: boolean,
  cache?: Map<MountConstraint, boolean>
): boolean {
  const cached = cache?.get(constraint);
  if (cached !== undefined) return cached;
  const result = matchesMountConstraint(constraint, path, isMiddleware);
  cache?.set(constraint, result);
  return result;
}

export function matchesMountConstraints(
  constraints: readonly MountConstraint[] | undefined,
  path: string,
  isMiddleware: boolean,
  cache?: Map<MountConstraint, boolean>,
  rawPath?: string,
  rawCache?: Map<MountConstraint, boolean>
): boolean {
  if (!constraints?.length) return true;
  const matched = constraints.every((constraint) => {
    const matchedRaw =
      rawPath !== undefined &&
      matchesCachedMountConstraint(constraint, rawPath, isMiddleware, rawCache);
    if (matchedRaw) return true;
    return matchesCachedMountConstraint(constraint, path, isMiddleware, cache);
  });
  return matched;
}

/** Try decoded paths lazily, only for middleware that missed the original path. */
export function createDecodedPathMatcher<StateT, ContextT>(
  path: string,
  match: LayerMatch<StateT, ContextT>
) {
  let decoded: DecodedPath[] | undefined;
  let mountCaches: Map<string, Map<MountConstraint, boolean>> | undefined;
  return (
    layer: Layer<StateT, ContextT>,
    inRawMount: boolean,
    rawCache?: Map<MountConstraint, boolean>
  ) => {
    decoded ??= getDecodedPaths(path);
    const candidate = decoded.find((item) => {
      let inMount = inRawMount;
      if (!inMount) {
        mountCaches ??= new Map();
        let cache = mountCaches.get(item.path);
        if (!cache) {
          cache = new Map();
          mountCaches.set(item.path, cache);
        }
        inMount = matchesMountConstraints(
          layer.mountPatterns,
          item.path,
          true,
          cache,
          path,
          rawCache
        );
      }
      return inMount && layer.match(item.path);
    });
    if (!candidate) return false;
    match.decodedPaths ??= new Map();
    match.decodedPaths.set(layer, candidate);
    return true;
  };
}

/** Preserve malformed escapes and literal plus signs in path parameters. */
export function safeDecodeURIComponent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function getDispatchLayers<StateT, ContextT>(
  router: Router<StateT, ContextT>,
  matched: Layer<StateT, ContextT>[],
  match: LayerMatch<StateT, ContextT>
) {
  const chosen = router.exclusive
    ? selectExclusiveRoute(matched, router.opts.exclusive)
    : undefined;
  const selected = chosen
    ? matched.filter((layer) => layer.methods.length === 0 || layer === chosen)
    : matched;

  let routes: Map<symbol, Layer<StateT, ContextT>> | undefined;
  const routeFor = (middleware: Layer<StateT, ContextT>) => {
    routes ??= indexRoutes(selected);
    return routes.get(middleware.routers[0]);
  };
  const missing = match.unmatchedMiddleware?.filter((layer) => routeFor(layer));
  if (!missing?.length) return { layers: selected, chosen, routeFor };

  const forced = new Set(missing);
  const layers = mergeMiddleware(router.stack, selected, missing);
  return { layers, chosen, routeFor, forced };
}

/** Each mount needs fresh router identities shared by all its layers. */
export function cloneMountedLayers<StateT, ContextT>(
  source: Router<StateT, ContextT>,
  parent: symbol
): Layer<StateT, ContextT>[] {
  const ids = new Map<symbol, symbol>();
  const mountedId = (id: symbol) => {
    const mounted = ids.get(id) ?? Symbol('router');
    ids.set(id, mounted);
    return mounted;
  };

  return source.stack.map((layer) => {
    const clone = cloneLayer(layer);
    const routers = (layer.routers ?? []).map((id) => mountedId(id));
    clone.routers = [...routers, parent];
    clone.hosts = [...(layer.hosts ?? [])];
    if (source.host) clone.hosts.push(source.host);
    return clone;
  });
}

export function isPathArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((path) => typeof path === 'string')
  );
}

export function isNestedRouter<StateT, ContextT>(
  handler: RouterMiddleware<StateT, ContextT>
): handler is RouterComposedMiddleware<StateT, ContextT> {
  return (
    typeof handler === 'function' &&
    'router' in handler &&
    handler.router !== undefined
  );
}

export function getMiddlewarePath(
  input: RoutePath | undefined,
  options: RouterOptions
) {
  const prefixHasParams = hasPathParameters(options.prefix, options);
  const trim = typeof input === 'string' && !input.includes('*');
  const explicit = trim
    ? input.replace(MIDDLEWARE_TRAILING_SLASHES, '')
    : input;
  const pathless = !explicit;
  const ignoreCaptures = explicit === undefined && !prefixHasParams;
  const wildcard = pathless && !ignoreCaptures;
  const fallback = wildcard
    ? MIDDLEWARE_WILDCARD_PATH
    : MIDDLEWARE_BOUNDARY_PATH;
  const path = explicit || fallback;

  const end = path === '/';
  const pathAsRegExp = ignoreCaptures || path instanceof RegExp;
  const ignoreWildcardParameter = wildcard ? MIDDLEWARE_WILDCARD : undefined;
  const layerOptions = {
    end,
    ignoreCaptures,
    ignoreWildcardParameter,
    pathAsRegExp
  };
  return { path, pathless, options: layerOptions };
}

export function hasPathParameters(
  path: RoutePath | undefined,
  options: RouterOptions
): boolean {
  if (typeof path !== 'string' || !path) return false;
  const { keys } = compilePathToRegexp(path, options);
  return keys.length > 0;
}

export function getUnprefixedPath(
  path: RoutePath,
  prefix: string | undefined,
  isMiddleware: boolean
): RoutePath {
  const prefixed =
    typeof path === 'string' &&
    prefix &&
    prefix !== '/' &&
    path.startsWith(prefix);
  if (!prefixed) return path;

  const rest = path.slice(prefix.length);
  const removable =
    !rest ||
    rest.startsWith('/') ||
    rest.startsWith('{') ||
    (isMiddleware && rest === MIDDLEWARE_BOUNDARY_PATH);
  if (removable) return rest || '/';
  return path;
}

export function getLayerOptions(options: LayerOptions): LayerOptions {
  const {
    name,
    prefix = '',
    ignoreCaptures,
    ignoreWildcardParameter,
    pathAsRegExp
  } = options;
  const matching = normalizeLayerOptionsToPathToRegexp(options);
  return {
    end: true,
    sensitive: false,
    strict: false,
    ...matching,
    name,
    prefix,
    ignoreCaptures,
    ignoreWildcardParameter,
    pathAsRegExp
  };
}

export function compilePathToRegexp(path: string, options: LayerOptions = {}) {
  const { strict, trailing = strict !== true, ...rest } = options;
  return pathToRegexp(path, { ...rest, trailing });
}

export function normalizeLayerOptionsToPathToRegexp(
  options: LayerOptions = {}
): LayerOptions {
  const { sensitive, end, strict, trailing, delimiter } = options;
  const normalized: LayerOptions = {};
  if (sensitive !== undefined) normalized.sensitive = sensitive;
  if (end !== undefined) normalized.end = end;
  if (strict !== undefined) normalized.strict = strict;
  if (trailing !== undefined) normalized.trailing = trailing;
  if (delimiter !== undefined) normalized.delimiter = delimiter;
  return normalized;
}

export function generateUrl(route: RoutePath, args: unknown[]): string {
  if (route instanceof RegExp) throw new TypeError(REGEXP_URL_ERROR);

  const path = route.replaceAll(LEGACY_WILDCARD, '');
  const { pattern, keys, params, options } = parseUrlArguments(path, args);
  const values = getUrlParameters(keys, params, options?.encode);
  const compile = compilePath(pattern, options);
  let url = compile(values);

  const hasEmpty = Object.values(values).some((value) =>
    Array.isArray(value) ? value.includes('') : value === ''
  );
  const collapseSlashes = !path.startsWith('//') && hasEmpty;
  if (collapseSlashes) url = url.replace(LEADING_SLASHES, '/');
  if (!options?.query) return url;
  return addQueryString(url, options.query);
}

export function createParamMiddleware<StateT, ContextT>(
  name: string,
  handler: RouterParameterMiddleware<StateT, ContextT>
): LayerMiddleware<StateT, ContextT> {
  const middleware: LayerMiddleware<StateT, ContextT> = (context, next) => {
    const present = Object.hasOwn(context.params, name);
    const value = present ? context.params[name] : undefined;
    context._matchedParams ??= new WeakMap();
    const matched =
      context._matchedParams.get(handler) ??
      new Map<string, string | undefined>();
    const alreadyMatched = matched.has(name) && matched.get(name) === value;
    if (alreadyMatched) return next();

    matched.set(name, value);
    context._matchedParams.set(handler, matched);
    return handler(value, context, next);
  };
  Object.defineProperty(middleware, parameterWrapper, { value: true });
  return Object.assign(middleware, { param: name, _originalFn: handler });
}

export function refreshParameterMiddleware<StateT, ContextT>(
  layer: Layer<StateT, ContextT>,
  params: Record<string, ParameterHandlers<StateT, ContextT>>
): void {
  const pending = Object.assign({}, params);
  const previous = layer.stack;
  layer.stack = previous.filter((fn) => !(parameterWrapper in fn));
  for (const handler of previous) {
    if (!(parameterWrapper in handler)) continue;
    const { param, _originalFn } = handler;
    const registered = param && _originalFn;
    if (!registered) continue;
    layer.param(param, _originalFn);
    delete pending[param];
  }
  applyParameterMiddleware(layer, pending);
}

export function applyParameterMiddleware<StateT, ContextT>(
  layer: Layer<StateT, ContextT>,
  params: Record<string, ParameterHandlers<StateT, ContextT>>
): void {
  for (const [name, handlers] of Object.entries(params)) {
    for (const handler of normalizeParameterMiddleware(handlers)) {
      layer.param(name, handler);
    }
  }
}

export function normalizeParameterMiddleware<StateT, ContextT>(
  handlers: ParameterHandlers<StateT, ContextT> | undefined
): RouterParameterMiddleware<StateT, ContextT>[] {
  if (!handlers) return [];
  if (Array.isArray(handlers)) return handlers;
  return [handlers];
}

export function resolveEvent(selector: RouterEventSelector): RouterEvent {
  return typeof selector === 'function' ? selector(RouterEvents) : selector;
}

export function createParameterValidationMiddleware(
  parameterName: string,
  pattern: RegExp,
  options: ParameterValidationOptions = {}
) {
  if (!(pattern instanceof RegExp)) {
    throw new TypeError(INVALID_PARAMETER_PATTERN);
  }

  const matcher = new RegExp(pattern.source, pattern.flags);

  return async (...args: ValidationArguments): Promise<unknown> => {
    if (args.length === 3) {
      const [value, , next] = args;
      validateParameter(parameterName, value, matcher, options);
      return next();
    }

    const [context, next] = args;
    validateParameter(
      parameterName,
      context.params?.[parameterName],
      matcher,
      options
    );
    return next();
  };
}

function parseUrlArguments(path: string, args: unknown[]) {
  const first = args[0];
  const last = args.at(-1);
  const hasOptions =
    args.length > 1 && (last === undefined || isUrlObject(last));
  const options: UrlOptions | undefined = hasOptions ? last : undefined;
  const pattern = parsePath(path, options);

  if (isUrlObject(first)) {
    const keys = getUrlKeys(pattern.tokens);
    const inlineQuery =
      !options &&
      Object.hasOwn(first, 'query') &&
      !keys.some((key) => key.name === 'query');
    if (!inlineQuery) return { pattern, keys, params: first, options };
    const query = first.query as UrlQuery;
    return { pattern, keys, params: first, options: { query } };
  }

  const values = hasOptions ? args.slice(0, -1) : args;
  const bindings = getPositionalUrlParameters(pattern.tokens, values, options);
  return { pattern, ...bindings, options };
}

function getPositionalUrlParameters(
  tokens: Token[],
  values: unknown[],
  options?: UrlOptions
) {
  const required = tokens.filter((token) => 'name' in token);
  const params = getPositionalValues(required, values, options);
  const hasGroups = tokens.some((token) => token.type === 'group');
  // Preserve v15 argument order even when an optional group repeats a name.
  const matchesRequired =
    required.length > 0 && params.length === required.length;
  if (!hasGroups || matchesRequired) return { keys: required, params };

  const keys = getUrlKeys(tokens);
  const allParams = getPositionalValues(keys, values, options);
  return { keys, params: allParams };
}

function getPositionalValues(
  keys: Key[],
  values: unknown[],
  options?: UrlOptions
) {
  const [first] = values;
  if (values.length !== 1 || !Array.isArray(first)) return values;
  if (options?.encode === false || keys[0]?.type !== 'wildcard') return first;
  const hasNestedArray = first.some((value) => Array.isArray(value));
  return hasNestedArray ? first : values;
}

function isUrlObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getUrlKeys(tokens: Token[]): Key[] {
  return tokens.flatMap((token) => {
    if (token.type === 'group') return getUrlKeys(token.tokens);
    if (token.type === 'text') return [];
    return [token];
  });
}

function getUrlParameters(
  keys: Key[],
  params: Record<string, unknown> | unknown[],
  encode: UrlOptions['encode']
): ParamData {
  const values: ParamData = Object.create(null);
  const positional = Array.isArray(params);
  for (const [index, key] of keys.entries()) {
    const name = key.name;
    const missing = !positional && !Object.hasOwn(params, name);
    if (missing) continue;
    const value = positional ? params[index] : params[name];
    if (value === undefined) continue;
    const wildcardArray = key.type === 'wildcard' && Array.isArray(value);
    // Let the path compiler reject empty wildcard arrays.
    const keepArray = wildcardArray && (encode !== false || value.length === 0);
    values[name] = keepArray ? value : String(value);
  }
  return values;
}

function addQueryString(baseUrl: string, query: UrlQuery): string {
  const parsed = parseUrl(baseUrl);
  if (typeof query === 'string') {
    return formatUrl({ ...parsed, search: query, query: undefined });
  }
  return formatUrl({ ...parsed, search: undefined, query });
}

function getDecodedPaths(path: string): DecodedPath[] {
  const unreserved = path.replaceAll(ENCODED_UNRESERVED, (escape) =>
    String.fromCodePoint(Number.parseInt(escape.slice(1), 16))
  );
  const partial = path.replaceAll(
    ENCODED_EXCEPT_SLASH_AND_PERCENT,
    safeDecodeURIComponent
  );
  const decoded = path.replaceAll(ENCODED_BYTES, safeDecodeURIComponent);
  return [
    { path: unreserved, isDecoded: false },
    { path: partial, isDecoded: false },
    { path: decoded, isDecoded: true }
  ].filter((candidate) => candidate.path !== path);
}

function selectExclusiveRoute<StateT, ContextT>(
  layers: Layer<StateT, ContextT>[],
  mode: RouterOptions['exclusive']
) {
  if (mode !== 'specificity') {
    return layers.findLast((layer) => layer.methods.length > 0);
  }

  let best: Layer<StateT, ContextT> | undefined;
  for (const layer of layers) {
    if (layer.methods.length === 0) continue;
    const moreSpecific =
      !best || layer.paramNames.length < best.paramNames.length;
    if (moreSpecific) best = layer;
  }
  return best;
}

function indexRoutes<StateT, ContextT>(layers: Layer<StateT, ContextT>[]) {
  const routes = new Map<symbol, Layer<StateT, ContextT>>();
  for (const layer of layers) {
    if (layer.methods.length === 0) continue;
    for (const id of layer.routers ?? []) {
      if (!routes.has(id)) routes.set(id, layer);
    }
  }
  return routes;
}

/** Keep subclass match order while inserting guards in registration order. */
function mergeMiddleware<T>(stack: T[], layers: T[], missing: T[]): T[] {
  const counts = countPrecedingMiddleware(stack, layers, missing);
  const merged: T[] = [];
  const total = layers.length + missing.length;
  let matched = 0;
  let inserted = 0;
  for (let index = 0; index < total; index++) {
    const layer = layers[matched];
    const before = counts.get(layer) ?? missing.length;
    if (inserted < before) {
      merged[index] = missing[inserted];
      inserted++;
    } else {
      merged[index] = layer;
      matched++;
    }
  }
  return merged;
}

function countPrecedingMiddleware<T>(stack: T[], layers: T[], missing: T[]) {
  const counts = new Map(layers.map((layer) => [layer, 0]));
  let count = 0;
  let next = 0;
  for (const layer of stack) {
    if (layer === missing[count]) count++;
    const needsMiddleware = count > 0 && counts.has(layer);
    if (needsMiddleware) counts.set(layer, count);
    if (layer !== layers[next]) continue;
    next++;
    const complete = count === missing.length || next === layers.length;
    if (complete) break;
  }
  return counts;
}

function cloneLayer<StateT, ContextT>(
  source: Layer<StateT, ContextT>
): Layer<StateT, ContextT> {
  const prototype = Object.getPrototypeOf(source);
  const stack = [...source.stack];
  const methods = [...source.methods];
  const paramNames = [...source.paramNames];
  const opts = { ...source.opts };
  return Object.assign(Object.create(prototype), source, {
    stack,
    methods,
    paramNames,
    opts
  });
}

function withMountPrefix(
  constraint: MountConstraint,
  prefix: string
): MountConstraint {
  const prefixRegexp = compileMountPrefix(prefix, constraint.delimiter);
  const staticPrefix = Boolean(prefix) && !PREFIX_SYNTAX.test(prefix);
  const updated: MountConstraint = {
    ...constraint,
    prefix,
    prefixRegexp,
    staticPrefix
  };
  return updated;
}

function mapMountConstraints(
  constraints: readonly MountConstraint[],
  transform: (constraint: MountConstraint) => MountConstraint,
  cache?: Map<MountConstraint, MountConstraint>
): readonly MountConstraint[] {
  const updated = constraints.map((constraint) => {
    const existing = cache?.get(constraint);
    if (existing) return existing;
    const next = transform(constraint);
    cache?.set(constraint, next);
    return next;
  });
  return updated;
}

function normalizeMountPrefix(prefix: string | undefined): string {
  if (!prefix || prefix === '/') return '';
  return prefix;
}

function stripMountPrefix(
  current: string,
  previous: string | undefined
): string {
  const prev = normalizeMountPrefix(previous);
  if (!prev || !current.startsWith(prev)) return current;
  const rest = current.slice(prev.length);
  const removable = !rest || rest.startsWith('/') || rest.startsWith('{');
  if (removable) return rest;
  return current;
}

function compileMountPrefix(
  prefix: string,
  delimiter?: string
): RegExp | undefined {
  if (!prefix) return;
  const compiled = compilePathToRegexp(prefix, {
    end: true,
    strict: true,
    sensitive: false,
    delimiter
  });
  return compiled.regexp;
}

function matchesMountConstraint(
  constraint: MountConstraint,
  path: string,
  isMiddleware: boolean
): boolean {
  const { prefixRegexp } = constraint;
  if (!prefixRegexp) {
    return testMountPattern(constraint, path, isMiddleware);
  }
  if (constraint.staticPrefix) {
    const head = path.slice(0, constraint.prefix.length);
    if (!testRegExp(prefixRegexp, head)) return false;
    const tail = path.slice(constraint.prefix.length) || '/';
    return testMountPattern(constraint, tail, isMiddleware);
  }
  const matchesEmpty =
    testRegExp(prefixRegexp, '') &&
    testMountPattern(constraint, path, isMiddleware);
  if (matchesEmpty) return true;

  let slash = path.indexOf('/', 1);
  while (slash !== -1) {
    const head = path.slice(0, slash);
    const tail = path.slice(slash);
    const matched =
      testRegExp(prefixRegexp, head) &&
      testMountPattern(constraint, tail, isMiddleware);
    if (matched) return true;
    slash = path.indexOf('/', slash + 1);
  }
  const matchesRoot =
    testRegExp(prefixRegexp, path) &&
    testMountPattern(constraint, '/', isMiddleware);
  return matchesRoot;
}

function testMountPattern(
  constraint: MountConstraint,
  candidate: string,
  isMiddleware: boolean
): boolean {
  if (testRegExp(constraint.pattern, candidate)) return true;
  if (!isMiddleware || !constraint.insensitivePattern) return false;
  return testRegExp(constraint.insensitivePattern, candidate);
}

function validateParameter(
  name: string,
  value: string | undefined,
  matcher: RegExp,
  options: ParameterValidationOptions
) {
  if (typeof value !== 'string') {
    throw parameterError(
      options,
      `Missing required parameter "${name}" in route params`
    );
  }

  if (testRegExp(matcher, value)) return;
  if (options.createError) throw options.createError(name, value);
  throw parameterError(
    options,
    `Invalid value for parameter "${name}": "${value}"`
  );
}

function parameterError(options: ParameterValidationOptions, message: string) {
  const error = createHttpError(
    options.status ?? 400,
    options.message ?? message
  );
  if (options.expose !== undefined) error.expose = options.expose;
  return error;
}
