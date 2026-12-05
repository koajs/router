import path from 'node:path';
import type Koa from 'koa';
import type Router from '../../../src';
import { fixturePaths, fixtureValues } from '../constants';

export type DispatchParameters = {
  routeCount: number;
  kind: 'static' | 'parameter' | 'wildcard' | 'nested';
  middlewareDepth: number;
};

export function dispatch(
  app: Koa,
  root: string,
  parameters: DispatchParameters
) {
  const RouterClass: typeof Router = require(path.join(root, 'dist/index.js'));
  const router = new RouterClass();
  installMiddleware(router, parameters.middlewareDepth);
  const leaf = parameters.kind === 'nested' ? new RouterClass() : router;
  installRoutes(leaf, parameters);
  if (parameters.kind === 'nested') {
    const child = new RouterClass();
    child.use(fixturePaths.child, leaf.routes());
    router.use(fixturePaths.parent, child.routes());
  }
  app.use(router.routes());
  const route = requestRoute(parameters);
  const body = JSON.stringify(expectedBody(parameters));
  const request = { route, body };
  return request;
}

function installMiddleware(router: Router, depth: number) {
  Array.from({ length: depth }).forEach(() => {
    router.use(async (ctx, next) => {
      ctx.state.traversed = (ctx.state.traversed ?? 0) + 1;
      await next();
    });
  });
}

function installRoutes(router: Router, parameters: DispatchParameters) {
  const { routeCount, kind } = parameters;
  const suffix = kind === 'parameter' ? fixturePaths.parameter : '';
  const routeSuffix = kind === 'wildcard' ? fixturePaths.wildcard : suffix;
  Array.from({ length: routeCount }, (_, index) => {
    router.get(`${fixturePaths.routePrefix}${index}${routeSuffix}`, (ctx) => {
      const value = ctx.params.value ?? '';
      const middlewareDepth = ctx.state.traversed ?? 0;
      ctx.body = { kind, route: index, value, middlewareDepth };
    });
  });
}

function requestRoute({ routeCount, kind }: DispatchParameters) {
  const prefix = kind === 'nested' ? fixturePaths.nested : '';
  const captured = kind === 'parameter' ? fixturePaths.parameterRequest : '';
  const suffix = kind === 'wildcard' ? fixturePaths.wildcardRequest : captured;
  const route = `${prefix}${fixturePaths.routePrefix}${routeCount - 1}${suffix}`;
  return route;
}

function expectedBody({
  routeCount,
  kind,
  middlewareDepth
}: DispatchParameters) {
  const captured = kind === 'parameter' ? fixtureValues.parameter : '';
  const value = kind === 'wildcard' ? fixtureValues.wildcard : captured;
  const route = routeCount - 1;
  const body = { kind, route, value, middlewareDepth };
  return body;
}
