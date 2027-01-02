import Koa from 'koa';
import request from 'supertest';

import Router from '../../src';
import type { RouterMiddleware, RouterOptions } from '../../src';
import type { RoutePath } from '../../src/types';
import { METHODS } from './constants';
import type { TestMethod } from './constants';

export type RouteSpec = {
  method?: TestMethod;
  path: string;
  handler?: RouterMiddleware;
};

export type MountSpec = {
  path?: RoutePath;
  router: Router;
};

export type RouteFixtureOptions = {
  options?: RouterOptions;
  middleware?: RouterMiddleware[];
  mounts?: MountSpec[];
  routes?: RouteSpec[];
};

export function buildPath(
  pattern: string,
  params?: Record<string, string>,
  prefix = ''
): string {
  const fullPattern = `${prefix}${pattern}`;
  const generated = params ? Router.url(fullPattern, params) : fullPattern;
  return generated;
}

export function createRouteFixture(spec: RouteFixtureOptions = {}) {
  const router = new Router(spec.options);
  for (const middleware of spec.middleware ?? []) {
    router.use(middleware);
  }
  for (const mount of spec.mounts ?? []) {
    if (mount.path) {
      router.use(mount.path, mount.router.routes());
    } else {
      router.use(mount.router.routes());
    }
  }
  for (const route of spec.routes ?? []) {
    const method = route.method ?? METHODS.GET;
    const handler: RouterMiddleware =
      route.handler ??
      ((ctx) => {
        ctx.body = ctx.params;
      });
    router.register(route.path, [method], handler);
  }

  const url = (pattern: string, params?: Record<string, string>) => {
    const prefix = router.opts.prefix ?? '';
    const generated = buildPath(pattern, params, prefix);
    return generated;
  };

  const fixture = { router, url };
  return fixture;
}

export function createAuthGuard(): RouterMiddleware {
  const guard: RouterMiddleware = (ctx, next) => {
    const authorized = ctx.get('authorization') === 'yes';
    if (!authorized) {
      ctx.status = 401;
      return;
    }
    return next();
  };
  return guard;
}

export function createTestClient(router: Router) {
  const app = new Koa();
  app.use(router.routes());
  const client = request(app.callback());
  return client;
}
