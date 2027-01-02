/**
 * Router tests
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import Koa from 'koa';
import methods from 'methods';
import request from 'supertest';

import Router, {
  createParameterValidationMiddleware,
  RouterMiddleware,
  RouterParameterMiddleware,
  RouterEvents
} from '../../src';
import Layer from '../../src/layer';
import {
  ADMIN_MOUNT,
  CATALOG_MOUNT,
  EXCLUDE_ADMIN_HEALTH_MOUNT,
  EXCLUDE_ADMIN_SECRET_MOUNT,
  EXCLUDE_PUBLIC_MOUNT,
  FOO_SUFFIX_MOUNT,
  METHODS
} from '../utils/constants';
import {
  buildPath,
  createAuthGuard,
  createRouteFixture,
  createTestClient
} from '../utils';

type HttpError = Error & {
  status?: number;
  statusCode?: number;
  body?: unknown;
  type?: string;
};

describe('new Router()', () => {
  it('creates a Router instance', () => {
    const router = new Router();
    assert.ok(router instanceof Router);
  });

  it('starts with no registered parameter handlers', () => {
    const router = new Router();
    assert.deepStrictEqual(router.params, {});
  });
});

describe('router.routes() middleware', () => {
  it('shares context between routers (gh-205)', async () => {
    const app = new Koa();
    const router1 = new Router();
    const router2 = new Router();
    router1.get('/', (ctx, next) => {
      ctx.foo = 'bar';
      return next();
    });
    router2.get('/', (ctx, next) => {
      ctx.baz = 'qux';
      ctx.body = { foo: ctx.foo };
      return next();
    });
    app.use(router1.routes()).use(router2.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/')
      .expect(200);

    assert.strictEqual(res.body.foo, 'bar');
  });

  it('does not register middleware more than once (gh-184)', async () => {
    const app = new Koa();
    const parentRouter = new Router();
    const nestedRouter = new Router();

    nestedRouter
      .get('/first-nested-route', (ctx) => {
        ctx.body = { n: ctx.n };
      })
      .get('/second-nested-route', (_ctx, next) => {
        return next();
      })
      .get('/third-nested-route', (_ctx, next) => {
        return next();
      });

    parentRouter.use(
      '/parent-route',
      (ctx, next) => {
        ctx.n = ctx.n ? ctx.n + 1 : 1;
        return next();
      },
      nestedRouter.routes()
    );

    app.use(parentRouter.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/parent-route/first-nested-route')
      .expect(200);

    assert.strictEqual(res.body.n, 1);
  });

  it('exposes the router as ctx.router for URL generation', async () => {
    const app = new Koa();
    const router = new Router();
    router.get('home', '/', (ctx) => {
      ctx.body = {
        url: ctx.router.url('home')
      };
    });
    app.use(router.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/')
      .expect(200);

    assert.strictEqual(res.body.url, '/');
  });

  it('registers multiple middleware for one route', async () => {
    const app = new Koa();
    const router = new Router();

    router.get(
      '/double',
      (ctx, next) => {
        return new Promise((resolve) => {
          setTimeout(() => {
            ctx.body = { message: 'Hello' };
            resolve(next());
          }, 1);
        });
      },
      (ctx, next) => {
        return new Promise((resolve) => {
          setTimeout(() => {
            (ctx.body as { message: string }).message += ' World';
            resolve(next());
          }, 1);
        });
      },
      (ctx) => {
        (ctx.body as { message: string }).message += '!';
      }
    );

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/double')
      .expect(200);

    assert.strictEqual(res.body.message, 'Hello World!');
  });

  it('preserves RegExp and string routes on a mounted router', async () => {
    const child = new Router();
    child.get(/^\/\w$/i, (ctx) => {
      ctx.body = 'regexp';
    });
    child.get('/items', (ctx) => {
      ctx.body = 'string';
    });

    const parent = new Router().use(
      '/api',
      (_ctx, next) => next(),
      child.routes()
    );
    const client = request(new Koa().use(parent.routes()).callback());
    await client.get('/x').expect(200, 'regexp');
    await client.get('/api/items').expect(200, 'string');
  });

  it('returns a Koa middleware function', () => {
    const router = new Router();
    assert.strictEqual(typeof router.routes(), 'function');
  });

  it('supports promises for async/await', async () => {
    const app = new Koa();
    (app as Koa & { experimental: boolean }).experimental = true;
    const router = new Router();
    router.get('/async', (ctx) => {
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          ctx.body = {
            msg: 'promises!'
          };
          resolve();
        }, 1);
      });
    });

    app.use(router.routes()).use(router.allowedMethods());
    const res = await request(http.createServer(app.callback()))
      .get('/async')
      .expect(200);

    assert.strictEqual(res.body.msg, 'promises!');
  });

  it('matches middleware only if route was matched (gh-182)', async () => {
    const app = new Koa();
    const router = new Router();
    const otherRouter = new Router();

    router.use((ctx, next) => {
      ctx.body = { bar: 'baz' };
      return next();
    });

    otherRouter.get('/bar', (ctx) => {
      ctx.body = ctx.body || { foo: 'bar' };
    });

    app.use(router.routes()).use(otherRouter.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/bar')
      .expect(200);

    assert.strictEqual(res.body.foo, 'bar');
    assert.strictEqual('bar' in res.body, false);
  });
});

describe('router.routes() match order', () => {
  it('starts with the first matching route', async () => {
    const app = new Koa();
    const router = new Router();

    router
      .get('user_page', '/user/{*any}.jsx', (ctx) => {
        ctx.body = { order: 1 };
      })
      .all('app', '/app/{*any}.jsx', (ctx) => {
        ctx.body = { order: 2 };
      })
      .all('view', '{*any}.jsx', (ctx) => {
        ctx.body = { order: 3 };
      });

    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/user/account.jsx')
      .expect(200);

    assert.strictEqual(res.body.order, 1);
  });

  it('continues to the next matching route when a handler calls next()', async () => {
    const app = new Koa();
    const router = new Router();

    router
      .get('users_single', '/users/:id{/*path}', (ctx, next) => {
        ctx.body = { single: true };
        next();
      })
      .get('users_all', '/users/all', (ctx, next) => {
        ctx.body = { ...(ctx.body as object), all: true };
        next();
      });

    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/users/all')
      .expect(200);

    assert.strictEqual('single' in res.body, true);
    assert.strictEqual('all' in res.body, true);
  });

  it('runs only the last matching route with exclusive enabled', async () => {
    const app = new Koa();
    const router = new Router({ exclusive: true });
    let calls = 0;

    router.use('/users', async (ctx, next) => {
      assert.strictEqual(ctx.routerPath, '/users/all');
      assert.strictEqual(ctx._matchedRoute, '/users/all');
      assert.strictEqual(ctx.routerName, 'users_all');
      assert.strictEqual(ctx._matchedRouteName, 'users_all');
      if (ctx.get('authorization') === 'scoped') ctx.throw(401);
      await next();
    });
    router.use(async (ctx, next) => {
      const authorized = ctx.get('authorization');
      if (!authorized) ctx.throw(401);
      await next();
    });
    router.get('users_single', '/users/:id', () => {
      assert.fail('Only the last matching route should run');
    });
    router.get('users_all', '/users/all', (ctx) => {
      calls++;
      ctx.body = ctx.get('authorization');
    });

    app.use(router.routes());
    const client = request(app.callback());
    await client
      .get('/users/all')
      .set('authorization', 'allowed')
      .expect(200, 'allowed');
    await client.get('/users/all').expect(401);
    await client.get('/users/all').set('authorization', 'scoped').expect(401);
    assert.strictEqual(calls, 1);
  });

  describe("exclusive: 'specificity'", () => {
    it('picks the route with fewest path parameters regardless of registration order', async () => {
      const app = new Koa();
      // Deliberately register the parameterised route FIRST (as OpenAPI generators do)
      // to confirm that registration order does not affect the outcome
      const router = new Router({ exclusive: 'specificity' });
      const routeCalls: string[] = [];

      router.use('/pet', (ctx, next) => {
        if (ctx.get('authorization') === 'scoped') ctx.throw(401);
        return next();
      });
      router
        .use((ctx, next) => {
          const isAuthorized = Boolean(ctx.get('authorization'));
          if (!isAuthorized) ctx.throw(401);
          return next();
        })
        .get('pet_by_id', '/pet/:petId', (ctx, next) => {
          ctx.body = { ...(ctx.body as object), byId: true };
          next();
        })
        .get('pet_find_by_status', '/pet/findByStatus', (ctx, next) => {
          routeCalls.push(ctx.get('authorization'));
          ctx.body = { ...(ctx.body as object), findByStatus: true };
          next();
        });

      const res = await request(
        http.createServer(app.use(router.routes()).callback())
      )
        .get('/pet/findByStatus')
        .set('authorization', 'allowed')
        .expect(200);

      // The static route (0 params) must win over the parameterised one (1 param)
      assert.strictEqual('findByStatus' in res.body, true);
      assert.strictEqual('byId' in res.body, false);
      await request(app.callback()).get('/pet/findByStatus').expect(401);
      await request(app.callback())
        .get('/pet/findByStatus')
        .set('authorization', 'scoped')
        .expect(401);
      assert.deepStrictEqual(routeCalls, ['allowed']);
    });

    it('picks the route with fewest params even when the static route is registered first', async () => {
      const app = new Koa();
      const router = new Router({ exclusive: 'specificity' });

      router
        .use('/pet', (ctx, next) => {
          assert.deepStrictEqual(
            [
              ctx.routerPath,
              ctx._matchedRoute,
              ctx.routerName,
              ctx._matchedRouteName
            ],
            ['/pet/findByStatus', '/pet/findByStatus', undefined, undefined]
          );
          return next();
        })
        .get('/pet/findByStatus', (ctx, next) => {
          ctx.body = { ...(ctx.body as object), findByStatus: true };
          next();
        })
        .get('pet_by_id', '/pet/:petId', (ctx, next) => {
          ctx.body = { ...(ctx.body as object), byId: true };
          next();
        });

      const res = await request(
        http.createServer(app.use(router.routes()).callback())
      )
        .get('/pet/findByStatus')
        .expect(200);

      assert.strictEqual('findByStatus' in res.body, true);
      assert.strictEqual('byId' in res.body, false);
    });

    it('falls back to first-registered when two routes have equal param counts', async () => {
      const app = new Koa();
      const router = new Router({ exclusive: 'specificity' });

      router
        .get('users_by_id', '/users/:id', (ctx, next) => {
          ctx.body = { ...(ctx.body as object), byId: true };
          next();
        })
        .get('any_all', '/:any/all', (ctx, next) => {
          ctx.body = { ...(ctx.body as object), anyAll: true };
          next();
        });

      const res = await request(
        http.createServer(app.use(router.routes()).callback())
      )
        .get('/users/all')
        .expect(200);

      // Both have 1 param — reduce keeps the first accumulated best, so the
      // first registered route ('/users/:id') wins on ties
      assert.strictEqual('byId' in res.body, true);
      assert.strictEqual('anyAll' in res.body, false);
    });

    it('still routes normally to the parameterised route when no static match exists', async () => {
      const app = new Koa();
      const router = new Router({ exclusive: 'specificity' });

      router
        .get('pet_find_by_status', '/pet/findByStatus', (ctx) => {
          ctx.body = { findByStatus: true };
        })
        .get('pet_by_id', '/pet/:petId', (ctx) => {
          ctx.body = { petId: ctx.params.petId };
        });

      const res = await request(
        http.createServer(app.use(router.routes()).callback())
      )
        .get('/pet/123')
        .expect(200);

      assert.strictEqual(res.body.petId, '123');
      assert.strictEqual('findByStatus' in res.body, false);
    });

    it('does not affect exclusive: true (legacy last-registered behaviour is unchanged)', async () => {
      const app = new Koa();
      // With exclusive: true the LAST registered matching route must win
      const router = new Router({ exclusive: true });

      router
        .get('pet_find_by_status', '/pet/findByStatus', (ctx, next) => {
          ctx.body = { ...(ctx.body as object), findByStatus: true };
          next();
        })
        .get('pet_by_id', '/pet/:petId', (ctx, next) => {
          ctx.body = { ...(ctx.body as object), byId: true };
          next();
        });

      const res = await request(
        http.createServer(app.use(router.routes()).callback())
      )
        .get('/pet/findByStatus')
        .expect(200);

      // pet_by_id was registered last so it wins under exclusive: true
      assert.strictEqual('byId' in res.body, true);
      assert.strictEqual('findByStatus' in res.body, false);
    });
  });

  it('does not run subsequent middleware without calling next', async () => {
    const app = new Koa();
    const router = new Router();

    router.get(
      'user_page',
      '/user/{*any}.jsx',
      () => {},
      (ctx) => {
        ctx.body = { order: 1 };
      }
    );

    await request(http.createServer(app.use(router.routes()).callback()))
      .get('/user/account.jsx')
      .expect(404);
  });
});

describe('router.use() with nested routers', () => {
  function createPostsRouter(prefix: string) {
    const posts = new Router({ prefix });
    posts.get('/', (ctx, next) => {
      ctx.status = 204;
      return next();
    });
    posts.get('/:pid', (ctx, next) => {
      ctx.body = ctx.params;
      return next();
    });
    return posts;
  }

  it('mounts a prefixed child router at the parent root', async () => {
    const forums = new Router({ prefix: '/forums' });
    const posts = createPostsRouter('/:fid/posts');
    forums.use(posts.routes());

    const client = request(new Koa().use(forums.routes()).callback());
    await client.get('/forums/1/posts').expect(204);
    await client.get('/forums/1').expect(404);
    await client.get('/forums/1/posts/2').expect(200, { fid: '1', pid: '2' });
  });

  it('mounts a prefixed child router at a parameterized path', async () => {
    const forums = new Router({ prefix: '/api' });
    const posts = createPostsRouter('/posts');
    forums.use('/forums/:fid', posts.routes());

    const client = request(new Koa().use(forums.routes()).callback());
    await client.get('/api/forums/1/posts').expect(204);
    await client.get('/api/forums/1').expect(404);
    await client
      .get('/api/forums/1/posts/2')
      .expect(200, { fid: '1', pid: '2' });
  });

  it('runs child middleware after parent middleware', async () => {
    const parent = new Router();
    const child = new Router();
    parent.use((ctx, next) => {
      ctx.state.message = 'parent';
      return next();
    });
    child.use((ctx, next) => {
      assert.strictEqual(ctx.state.message, 'parent');
      ctx.state.message = 'child';
      return next();
    });
    child.get('/', (ctx) => {
      ctx.body = ctx.state.message;
    });
    parent.use(child.routes());

    const app = new Koa().use(parent.routes());
    await request(app.callback()).get('/').expect(200, 'child');
  });

  it('runs parent middleware for child routes', async () => {
    const app = new Koa();
    const subrouter = new Router().get('/sub', (ctx) => {
      ctx.body = { msg: ctx.msg };
    });
    const router = new Router()
      .use((ctx, next) => {
        ctx.msg = 'router';
        return next();
      })
      .use('/parent', subrouter.routes());
    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/parent/sub')
      .expect(200);

    assert.strictEqual(res.body.msg, 'router');
  });
});

describe('router.routes() path parameters', () => {
  it('extracts only the parameters declared for the request method', async () => {
    const router = new Router();
    const echo: RouterMiddleware = (ctx) => {
      ctx.body = ctx.params;
    };
    router.get('/:category/:title', echo);
    router.post('/:category', echo);
    router.put('/:category/not-a-title', echo);

    const client = request(new Koa().use(router.routes()).callback());
    const category = 'programming';
    await client
      .get('/programming/how-to-node')
      .expect(200, { category, title: 'how-to-node' });
    await client.post('/programming').expect(200, { category });
    await client.put('/programming/not-a-title').expect(200, { category });
  });

  it('omits an optional file extension when the request has none', async () => {
    const router = new Router();
    router.get(['/resources', '/resources/:id{.:ext}'], (ctx) => {
      ctx.body = ctx.params;
    });

    const client = request(new Koa().use(router.routes()).callback());
    await client.get('/resources').expect(200, {});
    await client.get('/resources/10').expect(200, { id: '10' });
    await client
      .get('/resources/10.json')
      .expect(200, { id: '10', ext: 'json' });
  });

  it('captures a wildcard as a slash-separated string in ctx.params', async () => {
    const router = new Router();
    router.get('/files/*path', (ctx) => {
      ctx.body = ctx.params;
    });

    const client = request(new Koa().use(router.routes()).callback());
    await client.get('/files/a/b/c.txt').expect(200, { path: 'a/b/c.txt' });
    await client.get('/files').expect(404);
  });

  it('exposes RegExp groups in ctx.captures', async () => {
    const router = new Router();
    router.get(/^\/users\/(\d+)$/, (ctx) => {
      const [id] = ctx.captures ?? [];
      ctx.body = { id };
    });

    const client = request(new Koa().use(router.routes()).callback());
    await client.get('/users/42').expect(200, { id: '42' });
    await client.get('/users/alice').expect(404);
  });
});

describe('router.routes() handler composition', () => {
  it('shares app.context across route middleware', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router.use((ctx, next) => {
      ctx.bar = 'baz';
      return next();
    });
    router.get(
      '/:category/:title',
      (ctx, next) => {
        ctx.foo = 'bar';
        return next();
      },
      (ctx) => {
        assert.strictEqual(ctx.bar, 'baz');
        assert.strictEqual(ctx.foo, 'bar');
        assert.strictEqual('app' in ctx, true);
        assert.strictEqual('req' in ctx, true);
        assert.strictEqual('res' in ctx, true);
        ctx.status = 204;
      }
    );
    await request(http.createServer(app.callback()))
      .get('/match/this')
      .expect(204);
  });

  it('stops dispatch after ctx.throw()', async () => {
    const app = new Koa();
    let counter = 0;
    const router = new Router();
    app.use(router.routes());
    router.get('/', (ctx) => {
      counter++;
      ctx.throw(403);
    });
    router.get('/', () => {
      counter++;
    });
    const server = http.createServer(app.callback());
    await request(server).get('/').expect(403);

    assert.strictEqual(counter, 1);
  });

  it('waits for a promise returned by the next route handler', async () => {
    const router = new Router();
    const packagePath = path.join(__dirname, '../..', 'package.json');
    router.get(
      '/',
      (_ctx, next) => next(),
      (ctx) =>
        fs.promises.readFile(packagePath, 'utf8').then(() => {
          ctx.status = 204;
        })
    );

    const app = new Koa().use(router.routes());
    await request(app.callback()).get('/').expect(204);
  });
});

describe('router.allowedMethods()', () => {
  it('responds to OPTIONS requests', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use(router.allowedMethods());
    router.get('/users', () => {});
    router.put('/users', () => {});
    const res = await request(http.createServer(app.callback()))
      .options('/users')
      .expect(200);
    assert.strictEqual(res.header['content-length'], '0');
    assert.strictEqual(res.header.allow, 'HEAD, GET, PUT');
  });

  it('keeps 404 for an unknown path', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/exists', (ctx) => {
      ctx.body = 'exists';
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    await request(http.createServer(app.callback()))
      .get('/does-not-exist')
      .expect(404);
  });

  it('lists the methods for the requested path on a 405 response', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/resource', (ctx) => {
      ctx.body = 'get';
    });

    router.post('/resource', (ctx) => {
      ctx.body = 'post';
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res = await request(http.createServer(app.callback()))
      .delete('/resource')
      .expect(405);

    assert.ok(res.headers.allow);
    assert.ok(res.headers.allow.includes('GET'));
    assert.ok(res.headers.allow.includes('POST'));
  });

  it('uses uppercase names in the Allow header', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/test', (ctx) => {
      ctx.body = 'get';
    });
    router.post('/test', (ctx) => {
      ctx.body = 'post';
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res = await request(http.createServer(app.callback()))
      .options('/test')
      .expect(200);

    assert.ok(res.headers.allow.includes('GET'));
    assert.ok(res.headers.allow.includes('POST'));
    assert.ok(res.headers.allow.includes('HEAD'));
  });

  it('responds with 405 Method Not Allowed', async () => {
    const app = new Koa();
    const router = new Router();
    router.get('/users', () => {});
    router.put('/users', () => {});
    router.post('/events', () => {});
    app.use(router.routes());
    app.use(router.allowedMethods());
    const res = await request(http.createServer(app.callback()))
      .post('/users')
      .expect(405);
    assert.strictEqual(res.header.allow, 'HEAD, GET, PUT');
  });

  it('responds with 405 Method Not Allowed using the "throw" option', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use((ctx, next) => {
      return next().catch((err: HttpError) => {
        assert.strictEqual(err.name, 'MethodNotAllowedError');
        assert.strictEqual(err.statusCode, 405);

        ctx.body = err.name;
        ctx.status = err.statusCode;
      });
    });
    app.use(router.allowedMethods({ throw: true }));
    router.get('/users', () => {});
    router.put('/users', () => {});
    router.post('/events', () => {});
    const res = await request(http.createServer(app.callback()))
      .post('/users')
      .expect(405);
    assert.strictEqual('allow' in res.header, false);
  });

  it('throws the custom methodNotAllowed error for 405', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use((ctx, next) => {
      return next().catch((err: HttpError) => {
        assert.strictEqual(err.message, 'Custom Not Allowed Error');
        assert.strictEqual(err.statusCode, 405);

        ctx.body = err.body;
        ctx.status = err.statusCode;
      });
    });
    app.use(
      router.allowedMethods({
        throw: true,
        methodNotAllowed() {
          const notAllowedErr: HttpError = new Error(
            'Custom Not Allowed Error'
          );
          notAllowedErr.type = 'custom';
          notAllowedErr.statusCode = 405;
          notAllowedErr.body = {
            error: 'Custom Not Allowed Error',
            statusCode: 405,
            otherStuff: true
          };
          return notAllowedErr;
        }
      })
    );
    router.get('/users', () => {});
    router.put('/users', () => {});
    router.post('/events', () => {});
    const res = await request(http.createServer(app.callback()))
      .post('/users')
      .expect(405);
    assert.strictEqual('allow' in res.header, false);
    assert.deepStrictEqual(res.body, {
      error: 'Custom Not Allowed Error',
      statusCode: 405,
      otherStuff: true
    });
  });

  it('responds with 501 Not Implemented', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use(router.allowedMethods());
    router.get('/users', () => {});
    router.put('/users', () => {});
    await request(http.createServer(app.callback()))
      .search('/users')
      .expect(501);
  });

  it('responds with 501 Not Implemented using the "throw" option', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use((ctx, next) => {
      return next().catch((err: HttpError) => {
        assert.strictEqual(err.name, 'NotImplementedError');
        assert.strictEqual(err.statusCode, 501);

        ctx.body = err.name;
        ctx.status = err.statusCode;
      });
    });
    app.use(router.allowedMethods({ throw: true }));
    router.get('/users', () => {});
    router.put('/users', () => {});
    const res = await request(http.createServer(app.callback()))
      .search('/users')
      .expect(501);
    assert.strictEqual('allow' in res.header, false);
  });

  it('throws the custom notImplemented error for 501', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use((ctx, next) => {
      return next().catch((err: HttpError) => {
        assert.strictEqual(err.message, 'Custom Not Implemented Error');
        assert.strictEqual(err.type, 'custom');
        assert.strictEqual(err.statusCode, 501);

        ctx.body = err.body;
        ctx.status = err.statusCode;
      });
    });
    app.use(
      router.allowedMethods({
        throw: true,
        notImplemented() {
          const notImplementedErr: HttpError = new Error(
            'Custom Not Implemented Error'
          );
          notImplementedErr.type = 'custom';
          notImplementedErr.statusCode = 501;
          notImplementedErr.body = {
            error: 'Custom Not Implemented Error',
            statusCode: 501,
            otherStuff: true
          };
          return notImplementedErr;
        }
      })
    );
    router.get('/users', () => {});
    router.put('/users', () => {});
    const res = await request(http.createServer(app.callback()))
      .search('/users')
      .expect(501);
    assert.strictEqual('allow' in res.header, false);
    assert.deepStrictEqual(res.body, {
      error: 'Custom Not Implemented Error',
      statusCode: 501,
      otherStuff: true
    });
  });

  it('does not send 405 if route matched but status is 404', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use(router.allowedMethods());
    router.get('/users', (ctx) => {
      ctx.status = 404;
    });
    await request(http.createServer(app.callback())).get('/users').expect(404);
  });

  it('sets the allowed methods to a single Allow header #273', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use(router.allowedMethods());

    router.get('/', () => {});

    const res = await request(http.createServer(app.callback()))
      .options('/')
      .expect(200);

    assert.strictEqual(res.header.allow, 'HEAD, GET');
    const allowHeaders = (
      res as unknown as { res: { rawHeaders: string[] } }
    ).res.rawHeaders.filter((item: string) => item === 'Allow');
    assert.strictEqual(allowHeaders.length, 1);
  });

  it('keeps 404 when an empty route path does not match', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    app.use(router.allowedMethods());

    router.get('');

    await request(http.createServer(app.callback())).get('/users').expect(404);
  });
});

describe('router.prefix() with an empty route path', () => {
  [
    ['set at construction', '/v1'],
    ['set after registration', undefined]
  ].forEach(([description, prefix]) => {
    it(`keeps empty-path routes and their guards under a prefix ${description}`, async () => {
      const router = new Router({ prefix });
      router.use((ctx, next) => {
        if (!ctx.get('authorization')) ctx.throw(401);
        return next();
      });
      router.get('', (ctx) => {
        ctx.body = 'allowed';
      });
      if (!prefix) router.prefix('/v1');

      const client = request(new Koa().use(router.routes()).callback());
      await client.get('/').set('Connection', 'close').expect(404);
      await client.get('/v1').set('Connection', 'close').expect(401);
      await client
        .get('/v1')
        .set('Connection', 'close')
        .set('authorization', 'allowed')
        .expect(200, 'allowed');
    });
  });
});

describe('router.routes() request context', () => {
  it('matches ctx.newRouterPath without changing the request URL', async () => {
    const app = new Koa();
    const router = new Router();
    app.use((ctx, next) => {
      const appname = ctx.request.hostname.split('.', 1)[0];
      ctx.newRouterPath = '/' + appname + ctx.path;
      return next();
    });
    app.use(router.routes());
    router.get('/helloworld/users', (ctx) => {
      ctx.body = ctx.method + ' ' + ctx.url;
    });

    await request(http.createServer(app.callback()))
      .get('/users')
      .set('Host', 'helloworld.example.com')
      .expect(200)
      .expect('GET /users');
  });

  it('exposes parameters on both ctx and ctx.request', async () => {
    const router = new Router();
    router.get('/echo/:saying', (ctx) => {
      const { params, request } = ctx;
      assert.deepStrictEqual(request.params, params);
      ctx.body = params;
    });

    const app = new Koa().use(router.routes());
    await request(app.callback())
      .get('/echo/helloWorld')
      .expect(200, { saying: 'helloWorld' });
  });

  it('passes the same parameters to two routers matching the same path', async () => {
    const firstRouter = new Router();
    const secondRouter = new Router();
    firstRouter.get('/echo/:saying', (ctx, next) => {
      assert.strictEqual(ctx.params.saying, 'helloWorld');
      assert.strictEqual(ctx.request.params.saying, 'helloWorld');
      ctx.state.first = ctx.params.saying;
      return next();
    });
    secondRouter.get('/echo/:saying', (ctx) => {
      assert.strictEqual(ctx.request.params.saying, 'helloWorld');
      const { first } = ctx.state;
      const { saying: second } = ctx.params;
      ctx.body = { first, second };
    });

    const app = new Koa().use(firstRouter.routes()).use(secondRouter.routes());
    const expected = { first: 'helloWorld', second: 'helloWorld' };
    await request(app.callback()).get('/echo/helloWorld').expect(200, expected);
  });

  it('exposes parameters on ctx.request in a nested router', async () => {
    const parent = new Router();
    const child = new Router();
    parent.use((_ctx, next) => next());
    child.get('/:saying', (ctx) => {
      assert.deepStrictEqual(ctx.request.params, ctx.params);
      ctx.body = ctx.params;
    });
    parent.use('/echo', child.routes());

    const app = new Koa().use(parent.routes());
    await request(app.callback())
      .get('/echo/helloWorld')
      .expect(200, { saying: 'helloWorld' });
  });
});

describe('router.get() and other HTTP methods', () => {
  it('adds HEAD only once for routes supporting GET and HEAD', () => {
    const router = new Router().all('/all', () => {});
    router.register('/both', ['get', 'HEAD'], () => {});

    for (const layer of router.stack) {
      assert.strictEqual(
        layer.methods.filter((method) => method === 'HEAD').length,
        1
      );
    }
  });

  it('keeps parameter handlers in URL order for each path in an array', async () => {
    const router = new Router();
    const order: string[] = [];
    router.get(['/one/:a/:b', '/two/:b/:a'], (ctx) => {
      ctx.body = order.join(',');
    });
    for (const name of ['a', 'b']) {
      router.param(name, (_value, _ctx, next) => {
        order.push(name);
        return next();
      });
    }

    const client = request(new Koa().use(router.routes()).callback());
    await client.get('/one/1/2').expect(200, 'a,b');
    order.length = 0;
    await client.get('/two/1/2').expect(200, 'b,a');
    assert.notStrictEqual(router.stack[0].stack, router.stack[1].stack);
  });

  it('registers route specific to HTTP verb', () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    for (const method of methods) {
      assert.strictEqual(method in router, true);
      assert.strictEqual(
        typeof (router as unknown as Record<string, unknown>)[method],
        'function'
      );
      (router as unknown as Record<string, Function>)[method]('/', () => {});
    }

    assert.strictEqual(router.stack.length, methods.length);
  });

  it('registers route with a regexp path', () => {
    const router = new Router();
    for (const method of methods) {
      assert.strictEqual(
        (router as unknown as Record<string, Function>)[method](
          /^\/\w$/i,
          () => {}
        ),
        router
      );
    }
  });

  it('registers route with a given name', () => {
    const router = new Router();
    for (const method of methods) {
      assert.strictEqual(
        (router as unknown as Record<string, Function>)[method](
          method,
          '/',
          () => {}
        ),
        router
      );
    }
  });

  it('registers a named route with a RegExp path', () => {
    const router = new Router();
    for (const method of methods) {
      assert.strictEqual(
        (router as unknown as Record<string, Function>)[method](
          method,
          /^\/$/i,
          () => {}
        ),
        router
      );
    }
  });

  it('enables route chaining', () => {
    const router = new Router();
    for (const method of methods) {
      assert.strictEqual(
        (router as unknown as Record<string, Function>)[method]('/', () => {}),
        router
      );
    }
  });

  it('registers array of paths (gh-203)', () => {
    const router = new Router();
    router.get(['/one', '/two'], (_ctx, next) => {
      return next();
    });
    assert.strictEqual(router.stack.length, 2);
    assert.strictEqual(router.stack[0].path, '/one');
    assert.strictEqual(router.stack[1].path, '/two');
  });

  it('registers string and RegExp paths together', () => {
    const router = new Router().get(['/plain', /^\/legacy$/], () => {});
    assert.strictEqual(router.match('/plain', 'GET').route, true);
    assert.strictEqual(router.match('/legacy', 'GET').route, true);
  });

  it('resolves non-parameterized routes without attached parameters', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/notparameter', (ctx) => {
      ctx.body = {
        param: ctx.params.parameter
      };
    });

    router.get('/:parameter', (ctx) => {
      ctx.body = {
        param: ctx.params.parameter
      };
    });

    app.use(router.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/notparameter')
      .expect(200);
    assert.strictEqual('param' in res.body, false);
  });

  it('requires a path for each HTTP method (gh-147)', () => {
    const router = new Router() as unknown as Record<string, Function>;
    for (const method of methods) {
      const message = `You have to provide a path when adding a ${method} handler`;
      assert.throws(() => router[method](() => {}), { message });
    }
  });

  it('requires a path for router.all() (gh-147)', () => {
    const router = new Router();
    assert.throws(
      // @ts-expect-error - testing invalid call without path
      () => router.all(() => {}),
      { message: 'You have to provide a path when adding an all handler' }
    );
  });

  it('validates parameters in route handlers (v14 approach for custom regex)', async () => {
    const app = new Koa();
    const router = new Router();

    const uuidRegex =
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

    router.get('/user/:id', (ctx) => {
      if (!uuidRegex.test(ctx.params.id)) {
        ctx.status = 400;
        ctx.body = { error: 'Invalid UUID format' };
        return;
      }
      ctx.body = { id: ctx.params.id, valid: true };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/user/123e4567-e89b-12d3-a456-426614174000')
      .expect(200);
    assert.strictEqual(res1.body.valid, true);
    assert.strictEqual(res1.body.id, '123e4567-e89b-12d3-a456-426614174000');

    const res2 = await request(http.createServer(app.callback()))
      .get('/user/invalid-uuid')
      .expect(400);
    assert.strictEqual(res2.body.error, 'Invalid UUID format');
  });

  it('validates parameters with middleware (v14 approach for custom regex)', async () => {
    const app = new Koa();
    const router = new Router();

    function validateUUID(paramName: string): RouterMiddleware {
      const uuidRegex =
        /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
      return async (ctx, next) => {
        if (!uuidRegex.test(ctx.params[paramName])) {
          ctx.status = 400;
          ctx.body = { error: `Invalid ${paramName} format` };
          return;
        }
        await next();
      };
    }

    router.get('/role/:id', validateUUID('id'), (ctx) => {
      ctx.body = { id: ctx.params.id, valid: true };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/role/550e8400-e29b-41d4-a716-446655440000')
      .expect(200);
    assert.strictEqual(res1.body.valid, true);

    const res2 = await request(http.createServer(app.callback()))
      .get('/role/not-a-uuid')
      .expect(400);
    assert.strictEqual(res2.body.error, 'Invalid id format');
  });

  it('should support del() method as alias for delete()', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router.del('/users/:id', (ctx) => {
      ctx.body = { deleted: ctx.params.id };
    });
    await request(http.createServer(app.callback()))
      .delete('/users/123')
      .expect(200, { deleted: '123' });
  });
});

describe('router.use()', () => {
  it('uses router middleware without path', async () => {
    const app = new Koa();
    const router = new Router();

    router.use((ctx, next) => {
      ctx.foo = 'baz';
      return next();
    });

    router.use((ctx, next) => {
      ctx.foo = 'foo';
      return next();
    });

    router.get('/foo/bar', (ctx) => {
      ctx.body = {
        foobar: ctx.foo + 'bar'
      };
    });

    app.use(router.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/foo/bar')
      .expect(200);

    assert.strictEqual(res.body.foobar, 'foobar');
  });

  it('runs pathless middleware case-insensitively on a prefixed router', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/api' });

    router.use((ctx) => {
      ctx.status = 401;
      ctx.body = 'blocked';
    });
    router.get('/secret', (ctx) => {
      ctx.body = 'secret';
    });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/API/secret')
      .expect(401, 'blocked');
  });

  it('uses router middleware at given path', async () => {
    const app = new Koa();
    const router = new Router();

    router.use('/foo/bar', (ctx, next) => {
      ctx.foo = 'foo';
      return next();
    });

    router.get('/foo/bar', (ctx) => {
      ctx.body = {
        foobar: ctx.foo + 'bar'
      };
    });

    app.use(router.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/foo/bar')
      .expect(200);

    assert.strictEqual(res.body.foobar, 'foobar');
  });

  it('runs router middleware before subrouter middleware', async () => {
    const app = new Koa();
    const router = new Router();
    const subrouter = new Router();

    router.use((ctx, next) => {
      ctx.foo = 'boo';
      return next();
    });

    subrouter
      .use((ctx, next) => {
        ctx.foo = 'foo';
        return next();
      })
      .get('/bar', (ctx) => {
        ctx.body = {
          foobar: ctx.foo + 'bar'
        };
      });

    router.use('/foo', subrouter.routes());
    app.use(router.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/foo/bar')
      .expect(200);

    assert.strictEqual(res.body.foobar, 'foobar');
  });

  it('assigns middleware to array of paths', async () => {
    const app = new Koa();
    const router = new Router();

    router.use(['/foo', '/bar'], (ctx, next) => {
      ctx.foo = 'foo';
      ctx.bar = 'bar';
      return next();
    });

    router.get('/foo', (ctx) => {
      ctx.body = {
        foobar: ctx.foo + 'bar'
      };
    });

    router.get('/bar', (ctx) => {
      ctx.body = {
        foobar: 'foo' + ctx.bar
      };
    });

    app.use(router.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/foo')
      .expect(200);
    assert.strictEqual(res.body.foobar, 'foobar');

    const secondRes = await request(http.createServer(app.callback()))
      .get('/bar')
      .expect(200);

    assert.strictEqual(secondRes.body.foobar, 'foobar');
  });

  it('uses router middleware with RegExp path', async () => {
    const app = new Koa();
    const router = new Router();

    router.use(/^\/api\//, (ctx, next) => {
      ctx.apiFlag = 'matched';
      return next();
    });

    router.get('/api/users', (ctx) => {
      ctx.body = {
        flag: ctx.apiFlag || 'none'
      };
    });

    router.get('/public/users', (ctx) => {
      ctx.body = {
        flag: ctx.apiFlag || 'none'
      };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/api/users')
      .expect(200);
    assert.strictEqual(res1.body.flag, 'matched');

    const res2 = await request(http.createServer(app.callback()))
      .get('/public/users')
      .expect(200);
    assert.strictEqual(res2.body.flag, 'none');
  });

  it('uses router middleware with RegExp matching multiple routes', async () => {
    const app = new Koa();
    const router = new Router();

    router.use(/^\/a/, (ctx, next) => {
      ctx.regexpMatched = true;
      return next();
    });

    router.post('/a1', (ctx) => {
      ctx.body = { route: 'a1', matched: ctx.regexpMatched || false };
    });

    router.post('/a2', (ctx) => {
      ctx.body = { route: 'a2', matched: ctx.regexpMatched || false };
    });

    router.post('/b1', (ctx) => {
      ctx.body = { route: 'b1', matched: ctx.regexpMatched || false };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .post('/a1')
      .expect(200);
    assert.strictEqual(res1.body.matched, true);
    assert.strictEqual(res1.body.route, 'a1');

    const res2 = await request(http.createServer(app.callback()))
      .post('/a2')
      .expect(200);
    assert.strictEqual(res2.body.matched, true);
    assert.strictEqual(res2.body.route, 'a2');

    const res3 = await request(http.createServer(app.callback()))
      .post('/b1')
      .expect(200);
    assert.strictEqual(res3.body.matched, false);
    assert.strictEqual(res3.body.route, 'b1');
  });

  it('uses router middleware with RegExp and multiple middleware functions', async () => {
    const app = new Koa();
    const router = new Router();

    router.use(
      /^\/admin/,
      (ctx, next) => {
        ctx.step1 = 'done';
        return next();
      },
      ((ctx, next) => {
        ctx.step2 = 'done';
        return next();
      }) as RouterMiddleware
    );

    router.get('/admin/dashboard', (ctx) => {
      ctx.body = {
        step1: ctx.step1 || 'none',
        step2: ctx.step2 || 'none'
      };
    });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/admin/dashboard')
      .expect(200);

    assert.strictEqual(res.body.step1, 'done');
    assert.strictEqual(res.body.step2, 'done');
  });

  it('uses nested router with RegExp path', async () => {
    const app = new Koa();
    const router = new Router();
    const subrouter = new Router();

    subrouter.get('/dashboard', (ctx) => {
      ctx.body = {
        auth: ctx.isAuthenticated || false
      };
    });

    router.use(/^\/admin/, (ctx, next) => {
      ctx.isAuthenticated = true;
      return next();
    });

    router.use('/admin', subrouter.routes());

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/admin/dashboard')
      .expect(200);

    assert.strictEqual(res.body.auth, true);
  });

  it('limits a nested router to its RegExp mount path', async () => {
    const app = new Koa();
    const parent = new Router();
    const child = new Router();
    child.use((ctx, next) => {
      ctx.set('X-Child', 'matched');
      return next();
    });
    child.get('/catalog/:item', (ctx) => {
      ctx.body = ctx.params.item;
    });
    const mount = /^\/catalog\/books$/g;
    parent.use(mount, child.routes());
    parent.get('/catalog/games', (ctx) => {
      ctx.body = 'games';
    });
    app.use(parent.routes()).use(parent.allowedMethods());

    const agent = request(app.callback());
    for (let index = 0; index < 2; index++) {
      await agent
        .get('/catalog/books')
        .expect('X-Child', 'matched')
        .expect(200, 'books');
    }
    assert.strictEqual(mount.lastIndex, 0);

    const games = await agent.get('/catalog/games').expect(200, 'games');
    assert.strictEqual(games.headers['x-child'], undefined);
    await agent.get('/catalog/music').expect(404);
    await agent.options('/catalog/music').expect(404);
  });

  it('keeps each enclosing RegExp mount when a router is mounted again', () => {
    const child = new Router();
    child.get('/:collection/:format', () => {});
    const catalog = new Router();
    catalog.use(/\/print$/, child.routes());
    const parent = new Router();
    parent.use(/^\/books\//, catalog.routes());
    parent.use(/^\/maps\//, catalog.routes());
    const root = new Router();
    root.use(parent.routes());

    assert.strictEqual(root.match('/books/print', 'GET').route, true);
    assert.strictEqual(root.match('/maps/print', 'GET').route, true);
    assert.strictEqual(root.match('/books/digital', 'GET').route, false);
    assert.strictEqual(root.match('/music/print', 'GET').route, false);
  });

  it('matches RegExp mounts relative to a constructor prefix and keeps mounted guards active', async () => {
    const catalogRoute = '/catalog/:item';
    const catalogRouter = createRouteFixture({
      routes: [
        {
          path: catalogRoute,
          handler: (ctx) => {
            ctx.body = ctx.params.item;
          }
        }
      ]
    }).router;
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const fixture = createRouteFixture({
      options: { prefix: '/api' },
      mounts: [
        { path: CATALOG_MOUNT, router: catalogRouter },
        { path: ADMIN_MOUNT, router: guardRouter }
      ],
      routes: [
        {
          path: '/admin/secret',
          handler: (ctx) => {
            ctx.body = 'secret';
          }
        }
      ]
    });
    const client = createTestClient(fixture.router);

    await client
      .get(fixture.url(catalogRoute, { item: 'books' }))
      .expect(200, 'books');
    await client.get(fixture.url('/games')).expect(404);
    await client.get(buildPath(catalogRoute, { item: 'books' })).expect(404);
    await client.get(fixture.url('/admin/secret')).expect(401);
    await client
      .get(fixture.url('/admin/secret'))
      .set('Authorization', 'yes')
      .expect(200, 'secret');
  });

  it('updates RegExp mount scope when prefix() sets or replaces a prefix', () => {
    const catalogRoute = '/catalog/:item';
    const catalogRouter = createRouteFixture({
      routes: [{ path: catalogRoute }]
    }).router;
    const fixture = createRouteFixture({
      mounts: [{ path: CATALOG_MOUNT, router: catalogRouter }]
    });
    const rootPath = buildPath(catalogRoute, { item: 'books' });

    fixture.router.prefix('/api');
    const apiPath = fixture.url(catalogRoute, { item: 'books' });
    assert.strictEqual(fixture.router.match(apiPath, METHODS.GET).route, true);
    assert.strictEqual(
      fixture.router.match(rootPath, METHODS.GET).route,
      false
    );

    fixture.router.prefix('/v2');
    const v2Path = fixture.url(catalogRoute, { item: 'books' });
    assert.strictEqual(fixture.router.match(v2Path, METHODS.GET).route, true);
    assert.strictEqual(fixture.router.match(apiPath, METHODS.GET).route, false);
  });

  it('matches RegExp mounts under an outer string mount without mutating the inner router', () => {
    const catalogRoute = '/catalog/:item';
    const catalogRouter = createRouteFixture({
      routes: [{ path: catalogRoute }]
    }).router;
    const inner = createRouteFixture({
      mounts: [{ path: CATALOG_MOUNT, router: catalogRouter }]
    }).router;
    const root = createRouteFixture({
      mounts: [{ path: '/api', router: inner }]
    }).router;
    const apiPath = buildPath(catalogRoute, { item: 'books' }, '/api');
    const gamesPath = buildPath('/games', undefined, '/api');
    const rootPath = buildPath(catalogRoute, { item: 'books' });

    assert.strictEqual(root.match(apiPath, METHODS.GET).route, true);
    assert.strictEqual(root.match(gamesPath, METHODS.GET).route, false);
    assert.strictEqual(inner.match(rootPath, METHODS.GET).route, true);
  });

  it('keeps RegExp-mounted guards active across prefix() replacement and outer mounts', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const secretHandler: RouterMiddleware = (ctx) => {
      ctx.body = 'secret';
    };
    const secretRoute = {
      path: '/admin/secret',
      handler: secretHandler
    };

    const lateFixture = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [secretRoute]
    });
    lateFixture.router.prefix('/api');
    const lateClient = createTestClient(lateFixture.router);
    await lateClient.get(lateFixture.url('/admin/secret')).expect(401);
    lateFixture.router.prefix('/v2');
    await lateClient.get(lateFixture.url('/admin/secret')).expect(401);
    await lateClient
      .get(lateFixture.url('/admin/secret'))
      .set('Authorization', 'yes')
      .expect(200, 'secret');

    const inner = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [secretRoute]
    }).router;
    const outer = createRouteFixture({
      mounts: [{ path: '/api', router: inner }]
    }).router;
    const outerClient = createTestClient(outer);
    const outerSecret = buildPath('/admin/secret', undefined, '/api');
    await outerClient.get(outerSecret).expect(401);
    await outerClient
      .get(outerSecret)
      .set('Authorization', 'yes')
      .expect(200, 'secret');
  });

  it('applies case-insensitive and decoded-path matching to RegExp-mounted middleware', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const fixture = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [
        {
          path: '/admin/secret',
          handler: (ctx) => {
            ctx.body = 'secret';
          }
        },
        {
          path: '/:section/secret',
          handler: (ctx) => {
            ctx.body = ctx.params.section;
          }
        }
      ]
    });
    const client = createTestClient(fixture.router);
    const guardedPaths = [
      fixture.url('/admin/secret'),
      fixture.url('/ADMIN/secret'),
      '/%61dmin/secret',
      '/%41DMIN/secret'
    ];

    for (const guardedPath of guardedPaths) {
      await client.get(guardedPath).expect(401);
    }
    await client
      .get(fixture.url('/:section/secret', { section: 'public' }))
      .expect(200, 'public');
    await client.get('/%70ublic/secret').expect(200, 'public');
    await client.get('/%2561dmin/secret').expect(200, '%61dmin');
  });

  it('preserves negative lookahead and route case sensitivity on RegExp mounts', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const excludeFixture = createRouteFixture({
      options: { sensitive: true },
      mounts: [{ path: EXCLUDE_PUBLIC_MOUNT, router: guardRouter }],
      routes: [
        {
          path: '/public/:file',
          handler: (ctx) => {
            ctx.body = 'public';
          }
        },
        {
          path: '/:tenant/:file',
          handler: (ctx) => {
            ctx.body = 'secret';
          }
        }
      ]
    });
    const excludeClient = createTestClient(excludeFixture.router);
    await excludeClient
      .get(
        excludeFixture.url('/:tenant/:file', { tenant: 'PUBLIC', file: '1' })
      )
      .expect(401);
    await excludeClient
      .get(excludeFixture.url('/public/:file', { file: '1' }))
      .expect(200, 'public');

    const routeChild = createRouteFixture({
      routes: [{ path: '/catalog/:item' }]
    }).router;
    const routeParent = createRouteFixture({
      mounts: [{ path: CATALOG_MOUNT, router: routeChild }]
    }).router;
    const lowerCatalog = buildPath('/catalog/:item', { item: 'books' });
    const upperCatalog = buildPath('/CATALOG/:item', { item: 'books' });
    assert.strictEqual(
      routeParent.match(lowerCatalog, METHODS.GET).route,
      true
    );
    assert.strictEqual(
      routeParent.match(upperCatalog, METHODS.GET).route,
      false
    );
  });

  it('keeps middleware when raw path passes an exclusion mount that rejects the decoded path', async () => {
    const child = new Router();
    child.use('/admin', createAuthGuard());
    child.get('/:section/health', (ctx) => {
      ctx.body = ctx.params.section;
    });
    const parent = createRouteFixture({
      mounts: [{ path: EXCLUDE_ADMIN_HEALTH_MOUNT, router: child }]
    }).router;
    const client = createTestClient(parent);

    await client.get('/%61dmin/health').expect(401);
    await client
      .get('/%61dmin/health')
      .set('Authorization', 'yes')
      .expect(200, 'admin');
    await client.get('/admin/health').expect(404);
  });

  it('matches slashless child routes under a prefixed RegExp mount', () => {
    const child = createRouteFixture({
      routes: [{ path: 'foo' }]
    }).router;
    const fixture = createRouteFixture({
      options: { prefix: '/api' },
      mounts: [{ path: FOO_SUFFIX_MOUNT, router: child }]
    });

    assert.strictEqual(
      fixture.router.match('/apifoo', METHODS.GET).route,
      true
    );
    assert.strictEqual(
      fixture.router.match('/apibar', METHODS.GET).route,
      false
    );
  });

  it('honors the declaring router delimiter for parameterized RegExp mount prefixes', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const fixture = createRouteFixture({
      options: { prefix: '/api/:tenant', delimiter: '.' },
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [
        {
          path: '/admin/secret',
          handler: (ctx) => {
            ctx.body = ctx.params.tenant;
          }
        }
      ]
    });
    const client = createTestClient(fixture.router);

    await client.get('/api/a/b/admin/secret').expect(401);
    await client
      .get('/api/a/b/admin/secret')
      .set('Authorization', 'yes')
      .expect(200, 'a/b');
  });

  it('keeps RegExp-mounted guards aligned with optional-group routes after prefix() replacement', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const inner = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }]
    }).router;
    const fixture = createRouteFixture({
      options: { prefix: '/api' },
      mounts: [{ path: '{/v1}', router: inner }],
      routes: [
        {
          path: '{/v1}/admin/secret',
          handler: (ctx) => {
            ctx.body = 'secret';
          }
        }
      ]
    });

    fixture.router.prefix('/v2');
    const client = createTestClient(fixture.router);
    await client.get('/v2/v1/admin/secret').expect(401);
    await client
      .get('/v2/v1/admin/secret')
      .set('Authorization', 'yes')
      .expect(200, 'secret');
    await client.get('/v2/admin/secret').expect(401);
    await client.get('/v2/api/v1/admin/secret').expect(404);
  });

  it('keeps RegExp-mounted guards aligned under an outer root mount and root prefix', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const secretHandler: RouterMiddleware = (ctx) => {
      ctx.body = 'secret';
    };
    const secretRoute = {
      path: '/admin/secret',
      handler: secretHandler
    };

    const inner = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [secretRoute]
    }).router;
    const outer = createRouteFixture({
      mounts: [{ path: '/', router: inner }]
    }).router;
    const outerClient = createTestClient(outer);
    await outerClient.get('/admin/secret').expect(401);
    await outerClient
      .get('/admin/secret')
      .set('Authorization', 'yes')
      .expect(200, 'secret');
    await outerClient.get('//admin/secret').expect(404);

    const rootPrefixed = createRouteFixture({
      options: { prefix: '/' },
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [secretRoute]
    }).router;
    const prefixedClient = createTestClient(rootPrefixed);
    await prefixedClient.get('/admin/secret').expect(401);
    await prefixedClient
      .get('/admin/secret')
      .set('Authorization', 'yes')
      .expect(200, 'secret');
    await prefixedClient.get('//admin/secret').expect(404);
  });

  it('keeps RegExp-mounted guards aligned for optional string mounts under a root mount', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const mid = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [
        {
          path: '/admin/secret',
          handler: (ctx) => {
            ctx.body = 'secret';
          }
        }
      ]
    }).router;
    const outer = createRouteFixture({
      mounts: [{ path: '{/v1}', router: mid }]
    }).router;
    const root = createRouteFixture({
      mounts: [{ path: '/', router: outer }]
    }).router;
    const client = createTestClient(root);

    await client.get('/v1/admin/secret').expect(401);
    await client.get('/admin/secret').expect(401);
    await client
      .get('/v1/admin/secret')
      .set('Authorization', 'yes')
      .expect(200, 'secret');
    await client.get('//v1/admin/secret').expect(404);
    await client.get('//admin/secret').expect(404);
  });

  it('preserves a leading slash when replacing a root constructor prefix', () => {
    const router = createRouteFixture({
      options: { prefix: '/' },
      routes: [{ path: '/{:tenant}/admin/secret' }]
    }).router;
    router.prefix('/api');
    assert.strictEqual(router.stack[0].path, '/api/{:tenant}/admin/secret');
  });

  it('reuses decoded mount constraint results across mounted middleware layers', () => {
    const child = createRouteFixture({
      middleware: [(_ctx, next) => next(), (_ctx, next) => next()]
    }).router;
    const parent = createRouteFixture({
      options: { prefix: '/api/*tenant' },
      mounts: [{ path: ADMIN_MOUNT, router: child }],
      routes: [{ path: '/:section/secret' }]
    }).router;

    assert.strictEqual(
      parent.match('/api/t/%61dmin/secret', METHODS.GET).pathAndMethod.length,
      3
    );
    assert.strictEqual(
      parent.match('/api/t/%70ublic/secret', METHODS.GET).pathAndMethod.length,
      1
    );
  });

  it('keeps RegExp-mounted guards aligned for nested optional mounts under a root mount', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const mid = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }],
      routes: [
        {
          path: '/admin/secret',
          handler: (ctx) => {
            ctx.body = 'secret';
          }
        }
      ]
    }).router;
    const outer = createRouteFixture({
      mounts: [{ path: '{{/v1}}', router: mid }]
    }).router;
    const root = createRouteFixture({
      mounts: [{ path: '/', router: outer }]
    }).router;
    const client = createTestClient(root);

    await client.get('/v1/admin/secret').expect(401);
    await client.get('//admin/secret').expect(404);
  });

  it('retains per-constraint raw matches when evaluating decoded middleware mount constraints', async () => {
    const guardRouter = createRouteFixture({
      middleware: [createAuthGuard()]
    }).router;
    const inner = createRouteFixture({
      mounts: [{ path: ADMIN_MOUNT, router: guardRouter }]
    }).router;
    const parent = createRouteFixture({
      mounts: [{ path: EXCLUDE_ADMIN_SECRET_MOUNT, router: inner }],
      routes: [
        {
          path: '/:section/secret',
          handler: (ctx) => {
            ctx.body = ctx.params.section;
          }
        }
      ]
    }).router;
    const client = createTestClient(parent);

    await client.get('/%61dmin/secret').expect(401);
    await client.get('/%70ublic/secret').expect(200, 'public');
  });

  it('keeps the matched path out of ctx.params[0] (gh-247)', async () => {
    const app = new Koa();
    const router = new Router();

    router.use((_ctx, next) => {
      return next();
    });

    router.get('/foo/:id', (ctx) => {
      ctx.body = ctx.params;
    });

    app.use(router.routes());
    const res = await request(http.createServer(app.callback()))
      .get('/foo/815')
      .expect(200);

    assert.strictEqual(res.body.id, '815');
    assert.strictEqual('0' in res.body, false);
  });
});

describe('router.use() mount paths', () => {
  it('matches only the requested route on an unprefixed child (gh-369, gh-410)', async () => {
    const app = new Koa();
    const router = new Router();
    const nested = new Router();
    let called = 0;

    nested
      .get('/', (ctx, next) => {
        ctx.body = 'root';
        called += 1;
        return next();
      })
      .get('/test', (ctx, next) => {
        ctx.body = 'test';
        called += 1;
        return next();
      });

    router.use(nested.routes());
    app.use(router.routes());

    await request(app.callback()).get('/test').expect(200).expect('test');

    assert.strictEqual(called, 1, 'too many routes matched');
  });

  it('mounts middleware and a child router at each path in an array (gh-22)', async () => {
    const base = new Router({ prefix: '/api' });
    const nested = new Router({ prefix: '/qux' });
    nested.get('/baz', (ctx) => {
      const { foo, bar } = ctx;
      ctx.body = { foo, bar, baz: 'baz' };
    });

    base.use(
      ['/foo', '/bar'],
      (ctx, next) => {
        ctx.foo = 'foo';
        ctx.bar = 'bar';
        return next();
      },
      nested.routes()
    );

    const client = request(new Koa().use(base.routes()).callback());
    const expected = { foo: 'foo', bar: 'bar', baz: 'baz' };
    await client.get('/api/foo/qux/baz').expect(200, expected);
    await client.get('/api/bar/qux/baz').expect(200, expected);
  });

  it('middleware with "/" in path array does not match all routes (gh-46)', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/account' });
    let middlewareCalled = false;

    router.use(['/signout', '/', '/update'], async (_ctx, next) => {
      middlewareCalled = true;
      await next();
    });

    router.post('/signin', (ctx) => {
      ctx.body = 'signin';
    });

    router.delete('/signout', (ctx) => {
      ctx.body = 'signout';
    });

    router.get('/', (ctx) => {
      ctx.body = 'profile';
    });

    app.use(router.routes());

    middlewareCalled = false;
    await request(http.createServer(app.callback()))
      .delete('/account/signout')
      .expect(200);
    assert.strictEqual(
      middlewareCalled,
      true,
      'Middleware should run on /account/signout'
    );

    middlewareCalled = false;
    await request(http.createServer(app.callback()))
      .get('/account/')
      .expect(200);
    assert.strictEqual(
      middlewareCalled,
      true,
      'Middleware should run on /account/'
    );

    middlewareCalled = false;
    await request(http.createServer(app.callback()))
      .post('/account/signin')
      .expect(200);
    assert.strictEqual(
      middlewareCalled,
      false,
      'Middleware should NOT run on /account/signin'
    );
  });

  it('nested router middleware does not affect unrelated routes (gh-90)', async () => {
    const app = new Koa();
    let checkAuthCalled = false;

    const ajaxRouter = new Router({ prefix: '/a' });
    ajaxRouter.use(async (_ctx, next) => {
      checkAuthCalled = true;
      await next();
    });
    ajaxRouter.get('/1', (ctx) => {
      ctx.body = 'route-1';
    });

    const indexRouter = new Router();
    indexRouter.get('/', (ctx) => {
      ctx.body = 'index';
    });
    indexRouter.get('/about', (ctx) => {
      ctx.body = 'about';
    });

    const mainRouter = new Router();
    mainRouter.use(ajaxRouter.routes());
    mainRouter.use(indexRouter.routes());

    app.use(mainRouter.routes());

    checkAuthCalled = false;
    await request(http.createServer(app.callback())).get('/a/1').expect(200);
    assert.strictEqual(checkAuthCalled, true, 'Middleware should run on /a/1');

    checkAuthCalled = false;
    await request(http.createServer(app.callback())).get('/about').expect(200);
    assert.strictEqual(
      checkAuthCalled,
      false,
      'Middleware should NOT run on /about'
    );
  });

  it('nested router middleware has access to parent path parameters', async () => {
    const app = new Koa();
    let capturedUserId = null;

    const usersRouter = new Router();
    usersRouter.use(async (ctx, next) => {
      capturedUserId = ctx.params.userId;
      await next();
    });
    usersRouter.get('/', async (ctx) => {
      ctx.body = {
        id: ctx.params.userId,
        name: 'John Doe'
      };
    });

    const mainRouter = new Router();
    mainRouter.use('/users/:userId', usersRouter.routes());

    app.use(mainRouter.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/users/123')
      .expect(200);

    assert.strictEqual(
      capturedUserId,
      '123',
      'Nested router middleware should have access to parent params'
    );
    assert.strictEqual(res.body.id, '123');
  });

  it('mounts prefixed child middleware under a parameterized router prefix', async () => {
    for (const prefix of ['/:rest', undefined]) {
      const itemRouter = new Router({ prefix });
      const childRouter = new Router({ prefix: '/child' });
      const middlewareParameters: Record<string, string>[] = [];
      childRouter
        .use((ctx, next) => {
          middlewareParameters.push({ ...ctx.params });
          return next();
        })
        .get('/detail', (ctx) => {
          ctx.body = ctx.params;
        });
      const originalPath = childRouter.stack[0].path;
      const originalOptions = { ...childRouter.stack[0].opts };

      itemRouter.use(childRouter.routes());
      if (!prefix) itemRouter.prefix('/:rest');
      const app = new Koa().use(itemRouter.routes());
      await request(app.callback())
        .get('/123/child/detail')
        .set('Connection', 'close')
        .expect(200, { rest: '123' });

      assert.deepStrictEqual(middlewareParameters, [{ rest: '123' }]);
      assert.strictEqual(
        itemRouter.stack[0].match('/123/childish/detail'),
        false
      );
      assert.strictEqual(childRouter.stack[0].path, originalPath);
      assert.deepStrictEqual(childRouter.stack[0].opts, originalOptions);
    }
  });

  it('mounts the same child router on two paths (ZijianHe/koa-router#244, gh-18)', async () => {
    const base = new Router({ prefix: '/api' });
    const nested = new Router({ prefix: '/qux' });
    nested.get('/baz', (ctx) => {
      const { foo, bar } = ctx;
      ctx.body = { foo, bar, baz: 'baz' };
    });
    const middleware: RouterMiddleware = (ctx, next) => {
      ctx.foo = 'foo';
      ctx.bar = 'bar';
      return next();
    };
    base.use('/foo', middleware, nested.routes());
    base.use('/bar', middleware, nested.routes());

    const client = request(new Koa().use(base.routes()).callback());
    const expected = { foo: 'foo', bar: 'bar', baz: 'baz' };
    await client.get('/api/foo/qux/baz').expect(200, expected);
    await client.get('/api/bar/qux/baz').expect(200, expected);
  });

  it('requires middleware after a path', () => {
    const router = new Router();

    assert.throws(() => {
      // @ts-expect-error A path alone is invalid at runtime.
      router.use('/path');
    }, /You must provide at least one middleware function/);
  });

  it('requires middleware after an array of paths', () => {
    const router = new Router();

    assert.throws(() => {
      // @ts-expect-error A path array also requires middleware.
      router.use(['/path1', '/path2']);
    }, /You must provide at least one middleware function/);
  });

  it('keeps parent param handlers on the mounted layers only', async () => {
    const calls: string[] = [];
    const handler: RouterMiddleware = (ctx) => {
      ctx.status = 204;
    };
    const child = new Router().get('/first/:id', handler);
    child.param('id', (value, _ctx, next) => {
      calls.push('child ' + value);
      return next();
    });
    const parent = new Router().param('id', (value, _ctx, next) => {
      calls.push('parent ' + value);
      return next();
    });
    parent.use('/api', child.routes());
    child.get('/later/:id', handler);

    const app = new Koa().use(parent.routes()).use(child.routes());
    const client = request(app.callback());
    await client.get('/api/first/1').expect(204);
    assert.deepStrictEqual(calls, ['child 1', 'parent 1']);

    calls.length = 0;
    await client.get('/first/1').expect(204);
    await client.get('/later/2').expect(204);
    assert.deepStrictEqual(calls, ['child 1', 'child 2']);
  });

  it('preserves shared parameter handler order when changing a parent prefix', async () => {
    const shared: RouterParameterMiddleware = async (_id, ctx, next) => {
      ctx.state.shared = true;
      await next();
    };
    const child = new Router().param('id', shared);
    child.param('id', async (_id, ctx, next) => {
      ctx.state.sharedRanFirst = ctx.state.shared;
      await next();
    });
    child.get('/items/:id', (ctx) => {
      ctx.body = ctx.state;
    });
    const parent = new Router().param('id', shared).use(child.routes());
    parent.prefix('/:tenant');
    const app = new Koa().use(parent.routes());
    await request(app.callback())
      .get('/acme/items/1')
      .expect(200, { shared: true, sharedRanFirst: true });
  });

  it('copies the middleware stack when mounting a child', () => {
    const router1 = new Router();
    router1.get('/test', (ctx) => {
      ctx.body = 'original';
    });

    const router2 = new Router();
    router2.use(router1.routes());

    const originalLayer = router1.stack[0];
    const clonedLayer = router2.stack[0];

    const testMiddleware: RouterMiddleware = (ctx) => {
      ctx.body = 'modified';
    };
    clonedLayer.stack.push(testMiddleware);

    assert.notStrictEqual(
      originalLayer.stack.length,
      clonedLayer.stack.length,
      'Cloned layer stack should be independent of original'
    );
  });

  it('copies the methods array when mounting a child', () => {
    const router1 = new Router();
    router1.get('/test', (ctx) => {
      ctx.body = 'test';
    });

    const router2 = new Router();
    router2.use(router1.routes());

    const originalLayer = router1.stack[0];
    const clonedLayer = router2.stack[0];

    clonedLayer.methods.push('POST');

    assert.ok(
      !originalLayer.methods.includes('POST'),
      'Original layer methods should not include POST'
    );
  });

  it('copies layer options when mounting a child', () => {
    const router1 = new Router();
    router1.get('/test', (ctx) => {
      ctx.body = 'test';
    });

    const router2 = new Router();
    router2.use(router1.routes());

    const originalLayer = router1.stack[0];
    const clonedLayer = router2.stack[0];

    clonedLayer.opts.sensitive = true;

    assert.strictEqual(
      originalLayer.opts.sensitive,
      false,
      'Original layer opts should not be modified'
    );
  });

  it('runs the same middleware on each path in an array', async () => {
    const app = new Koa();
    const router = new Router();
    const visited: string[] = [];

    router.use(['/path1', '/path2'], (ctx, next) => {
      visited.push(ctx.path);
      return next();
    });

    router.get('/path1', (ctx) => {
      ctx.body = 'path1';
    });
    router.get('/path2', (ctx) => {
      ctx.body = 'path2';
    });

    app.use(router.routes());

    await request(http.createServer(app.callback())).get('/path1').expect(200);
    await request(http.createServer(app.callback())).get('/path2').expect(200);

    assert.deepStrictEqual(visited, ['/path1', '/path2']);
  });
});

describe('router.register()', () => {
  it('passes explicit trailing and delimiter options to path-to-regexp', () => {
    const router = new Router();
    router.register('/items', ['GET'], () => {}, { trailing: false });
    router.register('/file/:name', ['GET'], () => {}, { delimiter: '.' });

    assert.strictEqual(router.match('/items/', 'GET').route, false);
    assert.strictEqual(router.match('/file/abc.txt', 'GET').route, false);
    assert.strictEqual(router.match('/file/abc', 'GET').route, true);
  });

  it('registers new routes', async () => {
    const app = new Koa();
    const router = new Router();
    assert.strictEqual('register' in router, true);
    assert.strictEqual(typeof router.register, 'function');
    router.register('/', ['GET', 'POST'], () => {});
    app.use(router.routes());
    assert.strictEqual(Array.isArray(router.stack), true);
    assert.strictEqual(router.stack.length, 1);
    assert.strictEqual(router.stack[0].path, '/');
  });
});

describe('router.redirect()', () => {
  it('keeps reserved characters encoded in a generated redirect target', async () => {
    const router = new Router();
    router.get('old', '/old', () => {});
    router.get('user', '/users/:id', () => {});
    const target = router.url('user', { id: 'a/b?c#d' });
    const expected = '/users/a%2Fb%3Fc%23d';
    assert.strictEqual(target, expected);
    router.redirect('old', target);

    const client = request(new Koa().use(router.routes()).callback());
    await client.post('/old').expect(301).expect('Location', expected);
  });

  it('registers redirect routes', async () => {
    const app = new Koa();
    const router = new Router();
    assert.strictEqual('redirect' in router, true);
    assert.strictEqual(typeof router.redirect, 'function');
    router.redirect('/source', '/destination', 302);
    app.use(router.routes());
    assert.strictEqual(router.stack.length, 1);
    assert.strictEqual(router.stack[0] instanceof Layer, true);
    assert.strictEqual(router.stack[0].path, '/source');
  });

  it('redirects using route names', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router.get('home', '/', () => {});
    router.get('sign-up-form', '/sign-up-form', () => {});
    router.redirect('home', 'sign-up-form');
    const res = await request(http.createServer(app.callback()))
      .post('/')
      .expect(301);
    assert.strictEqual(res.header.location, '/sign-up-form');
  });

  it('should redirect correctly when source path starts with /', async () => {
    const app = new Koa();
    const router = new Router();

    router.redirect('/old', '/new');
    router.get('/new', (ctx) => {
      ctx.body = 'new page';
    });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/old')
      .expect(301);

    assert.strictEqual(res.headers.location, '/new');
  });

  it('should redirect to named route destination', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('newPage', '/new', (ctx) => {
      ctx.body = 'new page';
    });

    router.redirect('/old', 'newPage');

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/old')
      .expect(301);

    assert.strictEqual(res.headers.location, '/new');
  });

  it('redirects using symbols as route names', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    const homeSymbol = Symbol('home');
    const signUpFormSymbol = Symbol('sign-up-form');
    router.get(homeSymbol, '/', () => {});
    router.get(signUpFormSymbol, '/sign-up-form', () => {});
    router.redirect(homeSymbol, signUpFormSymbol);
    const res = await request(http.createServer(app.callback()))
      .post('/')
      .expect(301);
    assert.strictEqual(res.header.location, '/sign-up-form');
  });

  it('rejects unknown source and destination names', () => {
    const router = new Router();
    assert.throws(() => router.redirect('missing', '/destination'));
    assert.throws(() => router.redirect('/source', 'missing'));
    assert.throws(() => router.redirect(Symbol('missing'), '/destination'));
    assert.throws(() => router.redirect('/source', Symbol('missing')));
  });

  it('redirects to external sites', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router.redirect('/', 'https://www.example.com');
    const res = await request(http.createServer(app.callback()))
      .post('/')
      .expect(301);
    assert.strictEqual(res.header.location, 'https://www.example.com/');
  });

  it('redirects to any external protocol', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router.redirect('/', 'my-custom-app-protocol://www.example.com/foo');
    const res = await request(http.createServer(app.callback()))
      .post('/')
      .expect(301);

    assert.strictEqual(
      res.header.location,
      'my-custom-app-protocol://www.example.com/foo'
    );
  });
});

describe('router.route()', () => {
  it('inherits routes from nested router', () => {
    const subrouter = new Router().get('child', '/hello', (ctx) => {
      ctx.body = { hello: 'world' };
    });
    const router = new Router().use(subrouter.routes());
    const route = router.route('child');
    assert.strictEqual(route && route.name, 'child');
  });

  it('supports symbols as names', () => {
    const childSymbol = Symbol('child');
    const subrouter = new Router().get(childSymbol, '/hello', (ctx) => {
      ctx.body = { hello: 'world' };
    });
    const router = new Router().use(subrouter.routes());
    const route = router.route(childSymbol);
    assert.strictEqual(route && route.name, childSymbol);
  });

  it('returns false if no name matches', () => {
    const router = new Router();
    router.get('books', '/books', (ctx) => {
      ctx.status = 204;
    });
    router.get(Symbol('Picard'), '/enterprise', (ctx) => {
      ctx.status = 204;
    });
    assert.strictEqual(Boolean(router.route('Picard')), false);
    assert.strictEqual(Boolean(router.route(Symbol('books'))), false);
  });
});

describe('router.url()', () => {
  it('requires own parameter values even for names on Object.prototype', () => {
    const router = new Router().get('user', '/users/:id', () => {});
    const inherited = Object.create({ id: 'default' });
    assert.throws(
      () => router.url('user', inherited),
      /Missing parameters: id/
    );
    assert.throws(
      () => Router.url('/:toString', {}),
      /Missing parameters: toString/
    );
    assert.strictEqual(
      Router.url('/:toString', { toString: 'custom' }),
      '/custom'
    );
    assert.strictEqual(Router.url('/users{/:id}', inherited), '/users');
  });

  it('applies encodePath to literal text and encodes parameter values separately', () => {
    const path = '/a b/:id';
    const options = { encodePath: encodeURI };
    const router = new Router().get('page', path, () => {});
    assert.strictEqual(
      router.url('page', { id: 'a/b' }, options),
      '/a%20b/a%2Fb'
    );
    assert.strictEqual(Router.url(path, 'a/b', options), '/a%20b/a%2Fb');
  });

  it('generates URL for given route name', () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router.get('books', '/:category/:title', (ctx) => {
      ctx.status = 204;
    });
    let url = router.url(
      'books',
      { category: 'programming', title: 'how to node' },
      { encode: encodeURIComponent }
    );
    assert.strictEqual(url, '/programming/how%20to%20node');
    url = router.url('books', 'programming', 'how to node', {
      encode: encodeURIComponent
    });
    assert.strictEqual(url, '/programming/how%20to%20node');
  });

  it('generates URL for given route name within embedded routers', () => {
    const app = new Koa();
    const router = new Router({
      prefix: '/books'
    });

    const embeddedRouter = new Router({
      prefix: '/chapters'
    });
    embeddedRouter.get('chapters', '/:chapterName/:pageNumber', (ctx) => {
      ctx.status = 204;
    });
    router.use(embeddedRouter.routes());
    app.use(router.routes());
    let url = router.url(
      'chapters',
      { chapterName: 'Learning ECMA6', pageNumber: 123 },
      { encode: encodeURIComponent }
    );
    assert.strictEqual(url, '/books/chapters/Learning%20ECMA6/123');
    url = router.url('chapters', 'Learning ECMA6', 123, {
      encode: encodeURIComponent
    });
    assert.strictEqual(url, '/books/chapters/Learning%20ECMA6/123');
  });

  it('generates URL for given route name within two embedded routers', () => {
    const app = new Koa();
    const router = new Router({
      prefix: '/books'
    });
    const embeddedRouter = new Router({
      prefix: '/chapters'
    });
    const embeddedRouter2 = new Router({
      prefix: '/:chapterName/pages'
    });
    embeddedRouter2.get('chapters', '/:pageNumber', (ctx) => {
      ctx.status = 204;
    });
    embeddedRouter.use(embeddedRouter2.routes());
    router.use(embeddedRouter.routes());
    app.use(router.routes());
    const url = router.url(
      'chapters',
      { chapterName: 'Learning ECMA6', pageNumber: 123 },
      { encode: encodeURIComponent }
    );
    assert.strictEqual(url, '/books/chapters/Learning%20ECMA6/pages/123');
  });

  it('accepts query strings and query objects with named or positional parameters', () => {
    const router = new Router().get('books', '/books/:category/:id', () => {});
    const params = { category: 'programming', id: 4 };
    const query = { page: 3, limit: 10 };
    const expected = '/books/programming/4?page=3&limit=10';

    assert.strictEqual(
      router.url('books', 'programming', 4, { query }),
      expected
    );
    assert.strictEqual(router.url('books', params, { query }), expected);
    assert.strictEqual(
      router.url('books', params, { query: 'page=3&limit=10' }),
      expected
    );
  });

  it('accepts separate query options on a route without parameters', () => {
    const router = new Router().get('books', '/books', () => {});
    const query = { page: 3, limit: 10 };
    const expected = '/books?page=3&limit=10';

    assert.strictEqual(router.url('books'), '/books');
    assert.strictEqual(router.url('books', {}, { query }), expected);
    assert.strictEqual(
      router.url('books', {}, { query: 'page=3&limit=10' }),
      expected
    );
  });

  it('accepts inline query options on a route without parameters', () => {
    const router = new Router();
    router.get('category', '/category', (ctx) => {
      ctx.status = 204;
    });
    const url = router.url('category', {
      query: { page: 3, limit: 10 }
    });
    assert.strictEqual(url, '/category?page=3&limit=10');
  });

  it('returns an Error if no route is found for name', () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router.get('books', '/books', (ctx) => {
      ctx.status = 204;
    });
    router.get(Symbol('Picard'), '/enterprise', (ctx) => {
      ctx.status = 204;
    });

    assert.strictEqual(router.url('Picard') instanceof Error, true);
    assert.strictEqual(router.url(Symbol('books')) instanceof Error, true);
  });

  it('should preserve route params when query option is also provided', () => {
    const router = new Router();
    router.get('user', '/users/:id', (ctx) => {
      ctx.body = 'user';
    });

    const url = router.url('user', { id: 123, query: { page: 1 } });

    assert.ok(typeof url === 'string');
    assert.ok(url.includes('/users/123'));
    assert.ok(url.includes('page=1'));
  });

  it('should handle query-only options object without route params', () => {
    const router = new Router();
    router.get('home', '/', (ctx) => {
      ctx.body = 'home';
    });

    const url = router.url('home', { query: { sort: 'asc' } });

    assert.ok(typeof url === 'string');
    assert.strictEqual(url, '/?sort=asc');
  });

  it('should handle separate params object and options object with query', () => {
    const router = new Router();
    router.get('user', '/users/:id', (ctx) => {
      ctx.body = 'user';
    });

    const url = router.url('user', { id: 456 }, { query: { detail: 'full' } });

    assert.ok(typeof url === 'string');
    assert.ok(url.includes('/users/456'));
    assert.ok(url.includes('detail=full'));
  });

  it('should handle positional params with query options', () => {
    const router = new Router();
    router.get('user', '/users/:id/:action', (ctx) => {
      ctx.body = 'user';
    });

    const url = router.url('user', 789, 'edit', { query: { confirm: 'yes' } });

    assert.ok(typeof url === 'string');
    assert.ok(url.includes('/users/789/edit'));
    assert.ok(url.includes('confirm=yes'));
  });

  it('should throw error when generating URL for RegExp routes via router.url()', () => {
    const router = new Router();
    router.get('regexpRoute', /\/test\/\d+/, (ctx) => {
      ctx.body = 'test';
    });

    assert.throws(
      () => router.url('regexpRoute', { id: 1 }),
      /Cannot generate URL for routes defined with RegExp paths/
    );
  });
});

describe('Router.url()', () => {
  it('generates route URL', () => {
    const url = Router.url('/:category/:title', {
      category: 'programming',
      title: 'how-to-node'
    });
    assert.strictEqual(url, '/programming/how-to-node');
  });

  it('escapes using encodeURIComponent()', () => {
    const url = Router.url(
      '/:category/:title',
      { category: 'programming', title: 'how to node' },
      { encode: encodeURIComponent }
    );
    assert.strictEqual(url, '/programming/how%20to%20node');
  });

  it('accepts query strings and query objects with route parameters', () => {
    const path = '/books/:category/:id';
    const params = { category: 'programming', id: 4 };
    const query = { page: 3, limit: 10 };
    const expected = '/books/programming/4?page=3&limit=10';

    assert.strictEqual(Router.url(path, 'programming', 4, { query }), expected);
    assert.strictEqual(Router.url(path, params, { query }), expected);
    assert.strictEqual(
      Router.url(path, params, { query: 'page=3&limit=10' }),
      expected
    );
  });

  it('adds a query to a path without parameters', () => {
    const url = Router.url('/category', {
      query: { page: 3, limit: 10 }
    });
    assert.strictEqual(url, '/category?page=3&limit=10');
  });

  it('encodes reserved characters in a path parameter by default', () => {
    const url = Router.url('/:category/:title', {
      category: 'programming',
      title: 'how to node & js/ts'
    });
    assert.strictEqual(url, '/programming/how%20to%20node%20%26%20js%2Fts');
  });
});

describe('URL parameters in router.url() and Router.url()', () => {
  it('keeps positional values for required parameters after optional groups', () => {
    const path = '/api{/:version}/items/:id';
    const router = new Router({ prefix: '/api{/:version}' });
    router.get('item', '/items/:id', () => {});

    assert.strictEqual(Router.url(path, 7), '/api/items/7');
    assert.strictEqual(router.url('item', 7), '/api/items/7');
    assert.strictEqual(Router.url(path, 'v1', 7), '/api/v1/items/7');
    assert.strictEqual(Router.url(path, undefined, 7), '/api/items/7');
    assert.strictEqual(router.url('item', { id: 7 }), '/api/items/7');
  });

  it('skips optional groups between positional values with query options', () => {
    const path = '/users/:user{/:section}/items/:id';
    const options = { query: { page: 2 } };
    const url = Router.url(path, [3, 7], options);
    assert.strictEqual(url, '/users/3/items/7?page=2');
  });

  it('binds positional values in required parameter order when an optional name repeats', () => {
    const path = '/api{/:id}/:kind/:id';
    const router = new Router().get('item', path, () => {});
    const expected = '/api/7/book/7';
    assert.strictEqual(Router.url(path, 'book', '7'), expected);
    assert.strictEqual(router.url('item', 'book', '7'), expected);
    assert.strictEqual(router.url('item', ['book', '7']), expected);
    assert.strictEqual(Router.url(path, '7', 'book'), '/api/book/7/book');
    assert.strictEqual(Router.url(path, '7', 'book', '8'), '/api/8/book/8');
    assert.strictEqual(router.url('item', { id: '7', kind: 'book' }), expected);
  });

  it('expands positional wildcard values when encoding is disabled', () => {
    const path = '/api{/:version}/files/*parts';
    const router = new Router().get('file', path, () => {});
    const options = { encode: false } as const;
    assert.strictEqual(
      Router.url(path, ['v1', 'a'], options),
      '/api/v1/files/a'
    );
    assert.strictEqual(router.url('file', ['a/b'], options), '/api/files/a/b');
  });

  it('coerces named wildcard arrays to strings when encoding is disabled', () => {
    const path = '/files/*parts';
    const router = new Router().get('file', path, () => {});
    const params = { parts: ['a', 'b'] };
    const options = { encode: false } as const;

    assert.strictEqual(Router.url(path, params, options), '/files/a,b');
    assert.strictEqual(router.url('file', params, options), '/files/a,b');
  });

  it('rejects empty wildcard arrays when encoding is disabled', () => {
    const options = { encode: false } as const;

    assert.throws(
      () => Router.url('/files/*parts', { parts: [] }, options),
      TypeError
    );
    assert.throws(
      () => Router.url('/users/:id/files/*parts', 42, [], options),
      TypeError
    );
  });

  it('keeps wildcard segments together after an optional prefix', () => {
    const path = '/api{/:version}/files/*parts';
    const parts = ['a', 'b'];
    assert.strictEqual(Router.url(path, parts), '/api/files/a/b');
    assert.strictEqual(Router.url(path, ['v1', parts]), '/api/v1/files/a/b');
  });

  it('uses named and positional parameters inside optional groups', () => {
    const path = '/user{/:id{/:section}}';
    assert.strictEqual(Router.url(path, { id: 42 }), '/user/42');
    assert.strictEqual(
      Router.url(path, 42, 'some info'),
      '/user/42/some%20info'
    );
    assert.strictEqual(Router.url(path), '/user');
  });

  it('accepts explicit undefined options after a positional array', () => {
    const path = '/:a/:b';
    const router = new Router().get('pair', path, () => {});
    assert.strictEqual(Router.url(path, [1, 2], undefined), '/1/2');
    assert.strictEqual(router.url('pair', [1, 2], undefined), '/1/2');
    assert.strictEqual(Router.url('/*parts', ['a', 'b'], undefined), '/a/b');
  });

  it('preserves wildcard arrays and query options', () => {
    const parts = ['a b', 'c.txt'];
    const router = new Router().get('file', '/files/*parts', () => {});
    assert.strictEqual(router.url('file', { parts }), '/files/a%20b/c.txt');
    assert.strictEqual(
      Router.url('/files{/*parts}', { parts, query: 'v=1' }),
      '/files/a%20b/c.txt?v=1'
    );
    assert.strictEqual(Router.url('/files{/*parts}', {}), '/files');
    assert.strictEqual(
      Router.url('/user/:id/*parts', 42, parts),
      '/user/42/a%20b/c.txt'
    );
  });

  it('rejects missing positional values instead of generating undefined segments', () => {
    assert.throws(() => Router.url('/a/:x/b/:y', 3), /Missing parameters: y/);
  });
});

describe('router.param()', () => {
  it('handles names inherited from Object.prototype in either registration order', async () => {
    const router = new Router();
    const capture: RouterParameterMiddleware = async (value, ctx, next) => {
      ctx.state.value = value ?? 'missing';
      await next();
    };
    const respond: RouterMiddleware = (ctx) => {
      ctx.body = ctx.state.value;
    };
    router.get('/before{/:constructor}', respond);
    router.param('constructor', capture);
    router.get('/after{/:constructor}', respond);

    const app = new Koa().use(router.routes());
    const client = request(app.callback());
    for (const path of ['/before', '/after']) {
      await client.get(path).expect(200, 'missing');
      await client.get(path + '/book').expect(200, 'book');
    }
  });

  it('lets the handler reject an omitted optional parameter', async () => {
    const router = new Router();
    router.param('id', async (id, ctx, next) => {
      if (id === undefined) ctx.throw(404, 'Missing ID');
      await next();
    });
    router.get('/users{/:id}', (ctx) => {
      ctx.body = ctx.params.id ?? 'all users';
    });

    const app = new Koa().use(router.routes());
    const client = request(app.callback());
    await client.get('/users').expect(404, 'Missing ID');
    await client.get('/users/42').expect(200, '42');
  });

  it('passes an omitted wildcard to the handler once across matching routes', async ({
    mock
  }) => {
    const router = new Router();
    const record = mock.fn();
    router.param('path', async (value, _ctx, next) => {
      record(value);
      await next();
    });
    router.get('/files{/*path}', async (_ctx, next) => {
      await next();
    });
    router.get('/files{/*path}', (ctx) => {
      ctx.body = ctx.params;
    });

    const app = new Koa().use(router.routes());
    await request(app.callback()).get('/files').expect(200, {});
    assert.strictEqual(record.mock.callCount(), 1);
    assert.deepStrictEqual(record.mock.calls[0].arguments, [undefined]);
  });

  it('runs parameter middleware', async () => {
    const app = new Koa();
    const router = new Router();
    app.use(router.routes());
    router
      .param('user', (id, ctx, next) => {
        ctx.user = { name: 'alex' };
        if (!id) {
          ctx.status = 404;
          return;
        }

        return next();
      })
      .get('/users/:user', (ctx) => {
        ctx.body = ctx.user;
      });
    const res = await request(http.createServer(app.callback()))
      .get('/users/3')
      .expect(200);
    assert.strictEqual('body' in res, true);
    assert.strictEqual(res.body.name, 'alex');
  });

  it('runs parameter middleware in order of URL appearance', async () => {
    const app = new Koa();
    const router = new Router();
    router
      .param('user', (id, ctx, next) => {
        ctx.user = { name: 'alex' };
        if (ctx.ranFirst) {
          ctx.user.ordered = 'parameters';
        }

        if (!id) {
          ctx.status = 404;
          return;
        }

        return next();
      })
      .param('first', (id, ctx, next) => {
        ctx.ranFirst = true;
        if (ctx.user) {
          ctx.ranFirst = false;
        }

        if (!id) {
          ctx.status = 404;
          return;
        }

        return next();
      })
      .get('/:first/users/:user', (ctx) => {
        ctx.body = ctx.user;
      });

    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/first/users/3')
      .expect(200);
    assert.deepStrictEqual(res.body, {
      name: 'alex',
      ordered: 'parameters'
    });
  });

  it('runs parameter middleware in order of URL appearance even when added in random order', async () => {
    const app = new Koa();
    const router = new Router();
    router
      .param('a', (id, ctx, next) => {
        ctx.state.loaded = [id];
        return next();
      })
      .param('d', (id, ctx, next) => {
        ctx.state.loaded.push(id);
        return next();
      })
      .param('c', (id, ctx, next) => {
        ctx.state.loaded.push(id);
        return next();
      })
      .param('b', (id, ctx, next) => {
        ctx.state.loaded.push(id);
        return next();
      })
      .get('/:a/:b/:c/:d', (ctx) => {
        ctx.body = ctx.state.loaded;
      });

    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/1/2/3/4')
      .expect(200);
    assert.strictEqual('body' in res, true);
    assert.deepStrictEqual(res.body, ['1', '2', '3', '4']);
  });

  it('runs parent parameter middleware for subrouter', async () => {
    const app = new Koa();
    const router = new Router();
    const subrouter = new Router();
    subrouter.get('/:cid', (ctx) => {
      ctx.body = {
        id: ctx.params.id,
        cid: ctx.params.cid
      };
    });
    router
      .param('id', (id, ctx, next) => {
        ctx.params.id = 'ran';
        if (!id) {
          ctx.status = 404;
          return;
        }

        return next();
      })
      .use('/:id/children', subrouter.routes());

    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/did-not-run/children/2')
      .expect(200);
    assert.deepStrictEqual(res.body, {
      id: 'ran',
      cid: '2'
    });
  });

  it('supports multiple param handlers for the same parameter', async () => {
    const app = new Koa();
    const router = new Router();
    const calls: string[] = [];

    router
      .param('id', (_id, ctx, next) => {
        calls.push('param1');
        ctx.state.param1 = true;
        return next();
      })
      .param('id', (_id, ctx, next) => {
        calls.push('param2');
        ctx.state.param2 = true;
        return next();
      })
      .param('id', (_id, ctx, next) => {
        calls.push('param3');
        ctx.state.param3 = true;
        return next();
      })
      .get('/:id', (ctx) => {
        calls.push('get');
        ctx.body = {
          param1: ctx.state.param1,
          param2: ctx.state.param2,
          param3: ctx.state.param3
        };
      });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/test')
      .expect(200);

    assert.deepStrictEqual(calls, ['param1', 'param2', 'param3', 'get']);
    assert.strictEqual(res.body.param1, true);
    assert.strictEqual(res.body.param2, true);
    assert.strictEqual(res.body.param3, true);
  });

  it('does not call param handlers multiple times with multiple matching routes', async () => {
    const app = new Koa();
    const router = new Router();
    const calls: string[] = [];

    router
      .param('id', (_id, _ctx, next) => {
        calls.push('param1');
        return next();
      })
      .get('/:id', (_ctx, next) => {
        calls.push('get1');
        return next();
      })
      .param('id', (_id, _ctx, next) => {
        calls.push('param2');
        return next();
      })
      .get('/:id', (ctx) => {
        calls.push('get2');
        ctx.body = { calls: [...calls] };
      });

    app.use(router.routes());

    await request(http.createServer(app.callback())).get('/test').expect(200);

    assert.deepStrictEqual(calls, ['param1', 'param2', 'get1', 'get2']);
    assert.strictEqual(
      calls.filter((c) => c === 'param1').length,
      1,
      'param1 should only be called once'
    );
    assert.strictEqual(
      calls.filter((c) => c === 'param2').length,
      1,
      'param2 should only be called once'
    );
  });

  it('does not call param handler multiple times with use middleware', async () => {
    const app = new Koa();
    const router = new Router();
    const calls: string[] = [];

    router
      .use('/:id', (_ctx, next) => {
        calls.push('use1');
        return next();
      })
      .param('id', (_id, _ctx, next) => {
        calls.push('param1');
        return next();
      })
      .get('/:id', (ctx) => {
        calls.push('get1');
        ctx.body = { calls: [...calls] };
      });

    app.use(router.routes());

    await request(http.createServer(app.callback())).get('/test').expect(200);

    assert.strictEqual(
      calls.filter((c) => c === 'param1').length,
      1,
      'param1 should only be called once'
    );
    assert.strictEqual(
      calls.filter((c) => c === 'use1').length,
      1,
      'use1 should only be called once'
    );
    assert.strictEqual(
      calls.filter((c) => c === 'get1').length,
      1,
      'get1 should only be called once'
    );
    assert.strictEqual(calls.length, 3, 'Should have exactly 3 calls total');

    for (const exclusive of [true, 'specificity', false] as const) {
      const scopedRouter = new Router({ exclusive });
      const parameterCalls: Array<string | undefined> = [];
      scopedRouter
        .param('id', (id, ctx, next) => {
          parameterCalls.push(id);
          ctx.state.id = id;
          return next();
        })
        .use('/:id', (_ctx, next) => next())
        .get('/groups/:id', (ctx) => {
          ctx.body = ctx.state.id;
        });
      const scopedApp = new Koa().use(scopedRouter.routes());
      await request(scopedApp.callback()).get('/groups/42').expect(200, '42');
      assert.deepStrictEqual(parameterCalls, ['groups', '42']);
    }

    const sharedCalls: Array<string | undefined> = [];
    const sharedHandler: RouterParameterMiddleware = (value, _ctx, next) => {
      sharedCalls.push(value);
      return next();
    };
    router
      .param('first', sharedHandler)
      .param('second', sharedHandler)
      .use('/shared/:first/:second', (_ctx, next) => next())
      .get('/shared/:first/:second', (ctx) => {
        ctx.status = 200;
      });
    await request(app.callback()).get('/shared/42/42').expect(200);
    assert.deepStrictEqual(sharedCalls, ['42', '42']);
  });

  it('calls param handlers for routes added after param() is called', async () => {
    const app = new Koa();
    const router = new Router();
    const calls: string[] = [];

    router
      .param('id', (id, ctx, next) => {
        calls.push('param1');
        ctx.state.id = id;
        return next();
      })
      .get('/:id/first', (ctx) => {
        calls.push('get1');
        ctx.body = { route: 'first', id: ctx.state.id };
      });

    router.get('/:id/second', (ctx) => {
      calls.push('get2');
      ctx.body = { route: 'second', id: ctx.state.id };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/123/first')
      .expect(200);
    assert.deepStrictEqual(calls, ['param1', 'get1']);
    assert.strictEqual(res1.body.id, '123');

    calls.length = 0;
    const res2 = await request(http.createServer(app.callback()))
      .get('/456/second')
      .expect(200);
    assert.deepStrictEqual(calls, ['param1', 'get2']);
    assert.strictEqual(res2.body.id, '456');
  });

  it('should convert single middleware to array when adding second param handler', async () => {
    const app = new Koa();
    const router = new Router();
    const calls: string[] = [];

    const firstParamHandler: RouterParameterMiddleware = (_id, ctx, next) => {
      calls.push('param1');
      ctx.state.param1 = true;
      return next();
    };
    router.params['id'] = firstParamHandler;

    router.param('id', (_id, ctx, next) => {
      calls.push('param2');
      ctx.state.param2 = true;
      return next();
    });

    router.get('/:id', (ctx) => {
      calls.push('get');
      ctx.body = {
        param1: ctx.state.param1,
        param2: ctx.state.param2
      };
    });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/test')
      .expect(200);

    assert.deepStrictEqual(calls, ['param1', 'param2', 'get']);
    assert.strictEqual(res.body.param1, true);
    assert.strictEqual(res.body.param2, true);
  });

  it('should insert param middleware when all existing middleware have .param property', async () => {
    const app = new Koa();
    const router = new Router();
    const callOrder: string[] = [];

    router.param('id', (id, _ctx, next) => {
      callOrder.push(`param-id:${id}`);
      return next();
    });

    router.param('subId', (subId, _ctx, next) => {
      callOrder.push(`param-subId:${subId}`);
      return next();
    });

    router.get('/:id/:subId', (ctx) => {
      callOrder.push('handler');
      ctx.body = 'ok';
    });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/123/456')
      .expect(200);

    assert.deepStrictEqual(callOrder, [
      'param-id:123',
      'param-subId:456',
      'handler'
    ]);
  });

  it('should call param middleware in URL parameter order regardless of registration order', async () => {
    const app = new Koa();
    const router = new Router();
    const callOrder: string[] = [];

    router.param('c', (val, _ctx, next) => {
      callOrder.push(`c:${val}`);
      return next();
    });

    router.param('a', (val, _ctx, next) => {
      callOrder.push(`a:${val}`);
      return next();
    });

    router.param('b', (val, _ctx, next) => {
      callOrder.push(`b:${val}`);
      return next();
    });

    router.get('/:a/:b/:c', (ctx) => {
      callOrder.push('handler');
      ctx.body = 'ok';
    });

    app.use(router.routes());

    await request(http.createServer(app.callback())).get('/1/2/3').expect(200);

    assert.deepStrictEqual(callOrder, ['a:1', 'b:2', 'c:3', 'handler']);
  });
});

describe('Router options', () => {
  it('applies router-level trailing and delimiter options', () => {
    const router = new Router({ trailing: false, delimiter: '.' });
    router.get('/file/:name', () => {});
    assert.strictEqual(router.match('/file/abc', 'GET').route, true);
    assert.strictEqual(router.match('/file/abc.txt', 'GET').route, false);
    assert.strictEqual(router.match('/file/abc.', 'GET').route, false);
  });

  it('keeps prefixes independent when routers reuse options', () => {
    const options = { prefix: '/a' };
    const first = new Router(options);
    const second = new Router(options).get('/first', () => {});
    first.prefix('/b');
    second.get('/second', () => {});
    assert.strictEqual(options.prefix, '/a');
    assert.deepStrictEqual(
      second.stack.map((layer) => layer.path),
      ['/a/first', '/a/second']
    );
  });

  it('extracts a parameter from the router prefix', async () => {
    const app = new Koa();
    const routes = new Router({ prefix: '/things/:thing_id' });

    routes.get('/list', (ctx) => {
      ctx.body = ctx.params;
    });

    app.use(routes.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/things/1/list')
      .expect(200);
    assert.strictEqual(res.body.thing_id, '1');
  });
});

describe('router.routes() matched route metadata', () => {
  it('should return composed middleware', async () => {
    const app = new Koa();
    const router = new Router();
    let middlewareCount = 0;

    router.use(
      (_ctx, next) => {
        middlewareCount++;
        return next();
      },
      ((_ctx, next) => {
        middlewareCount++;
        return next();
      }) as RouterMiddleware
    );
    router.get('/users/:id', (ctx) => {
      assert.strictEqual(Boolean(ctx.params.id), true);
      ctx.body = { hello: 'world' };
    });

    const routerMiddleware = router.routes();

    assert.strictEqual(typeof routerMiddleware, 'function');

    const res = await request(
      http.createServer(app.use(routerMiddleware).callback())
    )
      .get('/users/1')
      .expect(200);
    assert.strictEqual(typeof res.body, 'object');
    assert.strictEqual(res.body.hello, 'world');
    assert.strictEqual(middlewareCount, 2);
  });

  it('places a `_matchedRoute` value on context', async () => {
    const app = new Koa();
    const router = new Router();
    const middleware: RouterMiddleware = (ctx, next) => {
      next();
      assert.strictEqual(ctx._matchedRoute, '/users/:id');
    };

    router.use(middleware);
    router.get('/users/:id', (ctx) => {
      assert.strictEqual(ctx._matchedRoute, '/users/:id');
      assert.strictEqual(Boolean(ctx.params.id), true);
      ctx.body = { hello: 'world' };
    });

    const routerMiddleware = router.routes();

    await request(http.createServer(app.use(routerMiddleware).callback()))
      .get('/users/1')
      .expect(200);
  });

  it('places a `_matchedRouteName` value on the context for a named route', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('users#show', '/users/:id', (ctx, next) => {
      assert.strictEqual(ctx._matchedRouteName, 'users#show');
      ctx.status = 200;
      return next();
    });
    router.use('/users', (ctx) => {
      assert.strictEqual(ctx._matchedRouteName, 'users#show');
    });

    await request(http.createServer(app.use(router.routes()).callback()))
      .get('/users/1')
      .expect(200);
  });

  it('does not place a `_matchedRouteName` value on the context for unnamed routes', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/users/:id', (ctx) => {
      assert.strictEqual(ctx._matchedRouteName, undefined);
      ctx.status = 200;
    });

    await request(http.createServer(app.use(router.routes()).callback()))
      .get('/users/1')
      .expect(200);
  });

  it('sets _matchedRouteName for parent and nested routes (gh-105)', async () => {
    const app = new Koa();
    const router = new Router();
    const nested = new Router();
    const showName: RouterMiddleware = (ctx) => {
      ctx.body = ctx._matchedRouteName;
    };

    router.get('main#info', '/info', showName);
    nested.get('nested#updates', '/updates', showName);
    router.use('/v1/api', nested.routes());
    app.use(router.routes());

    const client = request(app.callback());
    await client.get('/info').expect(200, 'main#info');
    await client.get('/v1/api/updates').expect(200, 'nested#updates');
  });

  it('places a `routerPath` value on the context for current route', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/users/:id', (ctx) => {
      assert.strictEqual(ctx.routerPath, '/users/:id');
      ctx.status = 200;
    });

    await request(http.createServer(app.use(router.routes()).callback()))
      .get('/users/1')
      .expect(200);
  });

  it('updates _matchedRoute as each matching route runs', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/users/list', async (ctx, next) => {
      ctx.state.first = ctx._matchedRoute;
      await next();
    });
    router.get('/users/:id', (ctx) => {
      ctx.body = [ctx.state.first, ctx._matchedRoute];
    });

    app.use(router.routes());
    await request(app.callback())
      .get('/users/list')
      .expect(200, ['/users/list', '/users/:id']);
  });
});

describe('router.head() and GET fallback', () => {
  it('should default to GET', async () => {
    const app = new Koa();
    const router = new Router();
    router.get('/users/:id', (ctx) => {
      assert.strictEqual(Boolean(ctx.params.id), true);
      ctx.body = 'hello';
    });
    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .head('/users/1')
      .expect(200);
    assert.deepStrictEqual(res.body, {});
  });

  it('should work with middleware', async () => {
    const app = new Koa();
    const router = new Router();
    router.get('/users/:id', (ctx) => {
      assert.strictEqual(Boolean(ctx.params.id), true);
      ctx.body = 'hello';
    });
    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .head('/users/1')
      .expect(200);
    assert.deepStrictEqual(res.body, {});
  });

  it('should return empty body for HEAD requests on GET routes', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/api/data', (ctx) => {
      ctx.body = { message: 'This is a large response', data: [1, 2, 3, 4, 5] };
    });

    app.use(router.routes());

    const getRes = await request(http.createServer(app.callback()))
      .get('/api/data')
      .expect(200);
    assert.strictEqual(typeof getRes.body, 'object');
    assert.strictEqual(getRes.body.message, 'This is a large response');

    const headRes = await request(http.createServer(app.callback()))
      .head('/api/data')
      .expect(200);
    assert.deepStrictEqual(headRes.body, {});
    assert.strictEqual(
      headRes.headers['content-type'],
      'application/json; charset=utf-8'
    );
  });

  it('should preserve headers for HEAD requests', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/api/resource', (ctx) => {
      ctx.set('X-Custom-Header', 'custom-value');
      ctx.set('X-Resource-Count', '42');
      ctx.body = 'Response body';
    });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .head('/api/resource')
      .expect(200);

    assert.strictEqual(res.headers['x-custom-header'], 'custom-value');
    assert.strictEqual(res.headers['x-resource-count'], '42');
    assert.deepStrictEqual(res.body, {});
  });

  it('should work with allowedMethods middleware', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/resource', (ctx) => {
      ctx.body = 'success';
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    await request(http.createServer(app.callback()))
      .head('/resource')
      .expect(200);
  });

  it('should not automatically support HEAD for POST routes', async () => {
    const app = new Koa();
    const router = new Router();

    router.post('/users', (ctx) => {
      ctx.body = { created: true };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    await request(http.createServer(app.callback())).head('/users').expect(405);
  });

  it('should not automatically support HEAD for PUT routes', async () => {
    const app = new Koa();
    const router = new Router();

    router.put('/users/:id', (ctx) => {
      ctx.body = { updated: true };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    await request(http.createServer(app.callback()))
      .head('/users/123')
      .expect(405);
  });

  it('should support explicit HEAD routes', async () => {
    const app = new Koa();
    const router = new Router();

    let headCalled = false;

    router.head('/check', (ctx) => {
      headCalled = true;
      ctx.status = 200;
    });

    router.get('/check', (ctx) => {
      ctx.body = { message: 'GET handler' };
    });

    app.use(router.routes());

    await request(http.createServer(app.callback())).head('/check').expect(200);

    assert.strictEqual(headCalled, true);
  });

  it('should handle HEAD requests with route parameters', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/users/:id/posts/:postId', (ctx) => {
      ctx.body = {
        userId: ctx.params.id,
        postId: ctx.params.postId
      };
    });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .head('/users/123/posts/456')
      .expect(200);
  });

  it('should handle HEAD requests with query parameters', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/search', (ctx) => {
      ctx.body = {
        query: ctx.query.q,
        results: []
      };
    });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .head('/search?q=test')
      .expect(200);
  });
});

describe('router.prefix()', () => {
  it('should set opts.prefix', () => {
    const router = new Router();
    assert.strictEqual('prefix' in router.opts, false);
    router.prefix('/things/:thing_id');
    assert.strictEqual(router.opts.prefix, '/things/:thing_id');
  });

  it('should prefix existing routes', () => {
    const router = new Router();
    router.get('/users/:id', (ctx) => {
      ctx.body = 'test';
    });
    router.prefix('/things/:thing_id');
    const route = router.stack[0];
    assert.strictEqual(route.path, '/things/:thing_id/users/:id');
    assert.strictEqual(route.paramNames.length, 2);
    assert.strictEqual(route.paramNames[0].name, 'thing_id');
    assert.strictEqual(route.paramNames[1].name, 'id');
  });

  it('populates ctx.params correctly for router prefix (including use)', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:category' });
    app.use(router.routes());
    router
      .use((ctx, next) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.strictEqual(ctx.params.category, 'cats');
        return next();
      })
      .get('/suffixHere', (ctx) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.strictEqual(ctx.params.category, 'cats');
        ctx.status = 204;
      });
    await request(http.createServer(app.callback()))
      .get('/cats/suffixHere')
      .expect(204);
  });

  it('does not expose internal rest param for prefixed router middleware', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:id' });
    const middlewareParams: Record<string, string>[] = [];
    const routeParams: Record<string, string>[] = [];

    router
      .use(async (ctx, next) => {
        middlewareParams.push({ ...ctx.params });
        await next();
      })
      .get('/some-thing', (ctx) => {
        routeParams.push({ ...ctx.params });
        ctx.body = ctx.params;
      });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/1243/some-thing')
      .expect(200, { id: '1243' });

    assert.deepStrictEqual(middlewareParams, [{ id: '1243' }]);
    assert.deepStrictEqual(routeParams, [{ id: '1243' }]);
  });

  it('does not expose internal rest param with multi-segment dynamic prefix', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:org/:project' });
    const middlewareParams: Record<string, string>[] = [];
    const routeParams: Record<string, string>[] = [];

    router
      .use(async (ctx, next) => {
        middlewareParams.push({ ...ctx.params });
        await next();
      })
      .get('/settings', (ctx) => {
        routeParams.push({ ...ctx.params });
        ctx.body = ctx.params;
      });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/acme/api/settings')
      .expect(200, { org: 'acme', project: 'api' });

    assert.deepStrictEqual(middlewareParams, [{ org: 'acme', project: 'api' }]);
    assert.deepStrictEqual(routeParams, [{ org: 'acme', project: 'api' }]);
  });

  it('does not expose internal rest param with multiple chained router.use() calls', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:id' });
    const first: Record<string, string>[] = [];
    const second: Record<string, string>[] = [];
    const route: Record<string, string>[] = [];

    router
      .use(async (ctx, next) => {
        first.push({ ...ctx.params });
        await next();
      })
      .use(async (ctx, next) => {
        second.push({ ...ctx.params });
        await next();
      })
      .get('/item', (ctx) => {
        route.push({ ...ctx.params });
        ctx.body = ctx.params;
      });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/42/item')
      .expect(200, { id: '42' });

    assert.deepStrictEqual(first, [{ id: '42' }]);
    assert.deepStrictEqual(second, [{ id: '42' }]);
    assert.deepStrictEqual(route, [{ id: '42' }]);
  });

  it('does not filter a user-defined route param named rest', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:id' });
    const middlewareParams: Record<string, string>[] = [];
    const routeParams: Record<string, string>[] = [];

    router
      .use(async (ctx, next) => {
        middlewareParams.push({ ...ctx.params });
        await next();
      })
      .get('/:rest', (ctx) => {
        routeParams.push({ ...ctx.params });
        ctx.body = ctx.params;
      });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/123/hello')
      .expect(200, { id: '123', rest: 'hello' });

    assert.deepStrictEqual(middlewareParams, [{ id: '123' }]);
    assert.deepStrictEqual(routeParams, [{ id: '123', rest: 'hello' }]);
  });

  it('does not expose internal rest param with mixed static+dynamic prefix', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/api/:version' });
    const middlewareParams: Record<string, string>[] = [];
    const routeParams: Record<string, string>[] = [];

    router
      .use(async (ctx, next) => {
        middlewareParams.push({ ...ctx.params });
        await next();
      })
      .get('/users', (ctx) => {
        routeParams.push({ ...ctx.params });
        ctx.body = ctx.params;
      });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/api/v2/users')
      .expect(200, { version: 'v2' });

    assert.deepStrictEqual(middlewareParams, [{ version: 'v2' }]);
    assert.deepStrictEqual(routeParams, [{ version: 'v2' }]);
  });

  it('does not expose internal rest param across multiple different routes', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:tenantId' });
    const middlewareSnapshots: Record<string, string>[] = [];

    router
      .use(async (ctx, next) => {
        middlewareSnapshots.push({ ...ctx.params });
        await next();
      })
      .get('/orders', (ctx) => {
        ctx.body = ctx.params;
      })
      .get('/invoices', (ctx) => {
        ctx.body = ctx.params;
      })
      .post('/orders', (ctx) => {
        ctx.body = ctx.params;
      });

    app.use(router.routes());

    const server = http.createServer(app.callback());
    await request(server).get('/t1/orders').expect(200, { tenantId: 't1' });
    await request(server).get('/t2/invoices').expect(200, { tenantId: 't2' });
    await request(server).post('/t3/orders').expect(200, { tenantId: 't3' });

    for (const params of middlewareSnapshots) {
      assert.strictEqual(
        'rest' in params,
        false,
        `Expected no rest key but got: ${JSON.stringify(params)}`
      );
    }
    assert.deepStrictEqual(middlewareSnapshots, [
      { tenantId: 't1' },
      { tenantId: 't2' },
      { tenantId: 't3' }
    ]);
  });

  it('does not expose internal rest param with path-scoped router.use()', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:id' });
    const middlewareParams: Record<string, string>[] = [];
    const routeParams: Record<string, string>[] = [];

    router
      .use('/resource', async (ctx, next) => {
        middlewareParams.push({ ...ctx.params });
        await next();
      })
      .get('/resource/detail', (ctx) => {
        routeParams.push({ ...ctx.params });
        ctx.body = ctx.params;
      });

    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/99/resource/detail')
      .expect(200, { id: '99' });

    assert.deepStrictEqual(middlewareParams, [{ id: '99' }]);
    assert.deepStrictEqual(routeParams, [{ id: '99' }]);
  });

  it('populates ctx.params correctly for more complex router prefix (including use)', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:category/:color' });
    app.use(router.routes());
    router
      .use((ctx, next) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.strictEqual(ctx.params.category, 'cats');
        assert.strictEqual(ctx.params.color, 'gray');
        return next();
      })
      .get('/:active/suffixHere', (ctx) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.strictEqual(ctx.params.category, 'cats');
        assert.strictEqual(ctx.params.color, 'gray');
        assert.strictEqual(ctx.params.active, 'true');
        ctx.status = 204;
      });
    await request(http.createServer(app.callback()))
      .get('/cats/gray/true/suffixHere')
      .expect(204);
  });

  it('populates ctx.params correctly for dynamic and static prefix (including async use)', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:ping/pong' });
    app.use(router.routes());
    router
      .use(async (ctx, next) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.strictEqual(ctx.params.ping, 'pingKey');
        await next();
      })
      .get('/', (ctx) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.strictEqual(ctx.params.ping, 'pingKey');
        ctx.body = ctx.params;
      });
    await request(http.createServer(app.callback()))
      .get('/pingKey/pong')
      .expect(200, /{"ping":"pingKey"}/);
  });

  it('executes middleware for routes when prefix contains path parameters (complex)', async () => {
    const app = new Koa();

    const appSettingsRouter = new Router({
      prefix: '/api/apps/:appId/settings'
    });

    let middlewareExecuted = false;

    appSettingsRouter
      .use((ctx, next) => {
        middlewareExecuted = true;
        ctx.state.authorized = 'AUTHORIZED';
        return next();
      })
      .get('/', (ctx) => {
        ctx.body = {
          authorized: ctx.state.authorized,
          middlewareRan: middlewareExecuted,
          appId: ctx.params.appId
        };
      })
      .get('/:settingId', (ctx) => {
        ctx.body = {
          authorized: ctx.state.authorized,
          middlewareRan: middlewareExecuted,
          appId: ctx.params.appId,
          settingId: ctx.params.settingId
        };
      });

    app.use(appSettingsRouter.routes());

    middlewareExecuted = false;
    const res1 = await request(http.createServer(app.callback()))
      .get('/api/apps/123/settings')
      .expect(200);

    assert.strictEqual(
      res1.body.authorized,
      'AUTHORIZED',
      'Middleware should set authorized state'
    );
    assert.strictEqual(
      res1.body.middlewareRan,
      true,
      'Middleware should have executed'
    );
    assert.strictEqual(res1.body.appId, '123', 'Should capture appId param');

    middlewareExecuted = false;
    const res2 = await request(http.createServer(app.callback()))
      .get('/api/apps/456/settings/theme')
      .expect(200);

    assert.strictEqual(
      res2.body.authorized,
      'AUTHORIZED',
      'Middleware should set authorized state'
    );
    assert.strictEqual(
      res2.body.middlewareRan,
      true,
      'Middleware should have executed'
    );
    assert.strictEqual(res2.body.appId, '456', 'Should capture appId param');
    assert.strictEqual(
      res2.body.settingId,
      'theme',
      'Should capture settingId param'
    );
  });

  it('populates ctx.params correctly for static prefix', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/all' });
    app.use(router.routes());
    router
      .use((ctx, next) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.deepStrictEqual(ctx.params, {});
        return next();
      })
      .get('/:active/suffixHere', (ctx) => {
        assert.strictEqual('params' in ctx, true);
        assert.strictEqual(typeof ctx.params, 'object');
        assert.strictEqual(ctx.params.active, 'true');
        ctx.status = 204;
      });
    await request(http.createServer(app.callback()))
      .get('/all/true/suffixHere')
      .expect(204);
  });

  describe('when used with .use(fn) - gh-247', () => {
    it('does not set params.0 to the matched path', async () => {
      const app = new Koa();
      const router = new Router();

      router.use((_ctx, next) => {
        return next();
      });

      router.get('/foo/:id', (ctx) => {
        ctx.body = ctx.params;
      });

      router.prefix('/things');

      app.use(router.routes());
      const res = await request(http.createServer(app.callback()))
        .get('/things/foo/108')
        .expect(200);

      assert.strictEqual(res.body.id, '108');
      assert.strictEqual('0' in res.body, false);
    });
  });

  it('should replace prefix instead of stacking when called multiple times', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/test', (ctx) => {
      ctx.body = { path: ctx.path };
    });

    router.prefix('/api/v1');
    router.prefix('/api/v2');

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/api/v2/test')
      .expect(200);

    assert.strictEqual(res.body.path, '/api/v2/test');

    await request(http.createServer(app.callback()))
      .get('/api/v1/test')
      .expect(404);

    await request(http.createServer(app.callback()))
      .get('/api/v2/api/v1/test')
      .expect(404);
  });

  (
    [
      ['/v1', '/v2', false],
      ['/v1', '/v1', false],
      ['/v1', '/v2', true],
      ['/v1', '/v1', true],
      ['/:tenant/api', '/v2', false],
      ['/:tenant/api', '/:tenant/api', true],
      ['/v1', '/:tenant/api', false]
    ] as const
  ).forEach(([prefix, replacement, explicit]) => {
    const registration = explicit ? "use('', guard)" : 'use(guard)';
    it(`preserves guards with ${registration} when replacing ${prefix} with ${replacement}`, async () => {
      const guardedRouter = new Router({ prefix });
      const expectedParameters = replacement.includes(':tenant')
        ? { tenant: 'acme' }
        : {};
      const guard: RouterMiddleware = (ctx, next) => {
        assert.deepStrictEqual(ctx.params, expectedParameters);
        if (!ctx.get('authorization')) ctx.throw(401);
        return next();
      };
      if (explicit) guardedRouter.use('', guard);
      else guardedRouter.use(guard);
      guardedRouter.get('/secret', (ctx) => {
        ctx.body = 'allowed';
      });
      guardedRouter.prefix(replacement);
      const guardedApp = new Koa().use(guardedRouter.routes());
      const client = request(guardedApp.callback());
      const path = replacement.replace(':tenant', 'acme') + '/secret';
      await client.get(path).set('Connection', 'close').expect(401);
      await client
        .get(path)
        .set('Connection', 'close')
        .set('authorization', 'allowed')
        .expect(200, 'allowed');
    });
  });

  it('preserves nested router guards when replacing the parent prefix', async () => {
    const childRouter = new Router();
    childRouter.use((ctx, next) => {
      if (!ctx.get('authorization')) ctx.throw(401);
      return next();
    });
    childRouter.get('/secret', (ctx) => {
      ctx.body = 'allowed';
    });
    const parentRouter = new Router({ prefix: '/v1' });
    parentRouter.use(childRouter.routes()).prefix('/v2');
    const client = request(new Koa().use(parentRouter.routes()).callback());
    await client.get('/v2/secret').set('Connection', 'close').expect(401);
    await client
      .get('/v2/secret')
      .set('Connection', 'close')
      .set('authorization', 'allowed')
      .expect(200, 'allowed');
    await client.get('/v1/secret').set('Connection', 'close').expect(404);
  });

  it('should handle raw regex middleware patterns with parameterized prefix', async () => {
    const app = new Koa();
    const router = new Router({ prefix: '/:version' });

    router.use((ctx, next) => {
      ctx.state.middlewareRan = true;
      return next();
    });

    router.get('/test', (ctx) => {
      ctx.body = { middlewareRan: ctx.state.middlewareRan };
    });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/v1/test')
      .expect(200);

    assert.strictEqual(res.body.middlewareRan, true);
  });

  describe('pathless middleware runs for every route under the prefix, whatever its syntax', () => {
    type Guarded = Router & { guardCalls: () => number };

    function guarded(
      prefix: string,
      mount: (router: Router, prefix: string) => Router,
      routerOptions = {}
    ): Guarded {
      let calls = 0;
      const router = new Router(routerOptions);
      router.use((ctx, next) => {
        calls++;
        if (!ctx.get('authorization')) ctx.throw(401);
        ctx.state.guardParams = { ...ctx.params };
        return next();
      });
      router.get('/secret', (ctx) => {
        ctx.body = { guard: ctx.state.guardParams, route: ctx.params };
      });
      router.post('/items/:item', (ctx) => {
        ctx.body = { guard: ctx.state.guardParams, route: ctx.params };
      });
      return Object.assign(mount(router, prefix), { guardCalls: () => calls });
    }

    const mounts: Record<string, (router: Router, prefix: string) => Router> = {
      'router.prefix()': (router, prefix) => router.prefix(prefix),
      'router.prefix() replacing another prefix': (router, prefix) =>
        router.prefix('/old/*gone').prefix(prefix),
      'parent.use(prefix, child.routes())': (router, prefix) =>
        new Router().use(prefix, router.routes()),
      'parent.use([prefix], child.routes())': (router, prefix) =>
        new Router().use([prefix], router.routes()),
      'new Router({ prefix }).use(child.routes())': (router, prefix) =>
        new Router({ prefix }).use(router.routes()),
      'parent.use(child.routes()).prefix()': (router, prefix) =>
        new Router().use(router.routes()).prefix(prefix),
      'grandparent.use(prefix, parent.routes())': (router, prefix) =>
        new Router().use(prefix, new Router().use(router.routes()).routes())
    };

    const unversioned = {};
    const versioned = { version: 'v1' };
    const versions = { '/api': unversioned, '/api/v1': versioned };
    const rest = { rest: 'a/b' };
    const wildcard = { '/api/a/b': rest };
    const missingRest = ['/api'];
    const prefixes: Array<{
      prefix: string;
      inside: Record<string, Record<string, string>>;
      outside: string[];
    }> = [
      {
        prefix: '/api{/v1}',
        inside: { '/api': {}, '/api/v1': {} },
        outside: ['/apiv1', '/api/v2', '/v1']
      },
      {
        prefix: '/api{/:version}',
        inside: versions,
        outside: ['/apiv1', '/api/v1/v2']
      },
      {
        prefix: '{/:locale}/docs',
        inside: { '/docs': {}, '/en/docs': { locale: 'en' } },
        outside: ['/en/fr/docs', '/en']
      },
      {
        prefix: '/api/*tenant',
        inside: {
          '/api/acme': { tenant: 'acme' },
          '/api/a/b': { tenant: 'a/b' }
        },
        outside: ['/api', '/apiacme']
      },
      {
        prefix: '/api/*rest',
        inside: wildcard,
        outside: missingRest
      },
      {
        prefix: '/$api',
        inside: { '/$api': {} },
        outside: ['/api', '/$apix']
      },
      {
        prefix: '/api/v1',
        inside: { '/api/v1': {} },
        outside: ['/api/v1x', '/api']
      },
      {
        prefix: '/api/:version',
        inside: { '/api/v1': { version: 'v1' } },
        outside: ['/api', '/api/v1/v2']
      }
    ];

    for (const { prefix, inside, outside } of prefixes) {
      const allMounts = {
        'new Router({ prefix })': (_router: Router, _prefix: string) => _router,
        ...mounts
      };

      for (const [name, mount] of Object.entries(allMounts)) {
        it(`${name} with ${prefix}`, async () => {
          const router = guarded(
            prefix,
            mount,
            name === 'new Router({ prefix })' ? { prefix } : {}
          );
          const client = request(new Koa().use(router.routes()).callback());

          for (const [at, params] of Object.entries(inside)) {
            await client
              .get(`${at}/secret`)
              .set('Connection', 'close')
              .expect(401);
            await client
              .post(`${at}/items/7`)
              .set('Connection', 'close')
              .expect(401);

            const before = router.guardCalls();
            const allowed = await client
              .get(`${at}/secret`)
              .set('Connection', 'close')
              .set('authorization', 'allowed')
              .expect(200);
            assert.strictEqual(router.guardCalls(), before + 1);
            assert.deepStrictEqual(allowed.body, {
              guard: params,
              route: params
            });

            const posted = await client
              .post(`${at}/items/7`)
              .set('Connection', 'close')
              .set('authorization', 'allowed')
              .expect(200);
            const route = { ...params, item: '7' };
            assert.deepStrictEqual(posted.body, { guard: params, route });
          }

          for (const at of outside) {
            await client
              .get(`${at}/secret`)
              .set('Connection', 'close')
              .set('authorization', 'allowed')
              .expect(404);
          }
        });
      }
    }

    it('leaves the routes of a case sensitive router case sensitive', async () => {
      const router = guarded('/api{/v1}', (_router) => _router, {
        prefix: '/api{/v1}',
        sensitive: true
      });
      const client = request(new Koa().use(router.routes()).callback());

      await client.get('/api/v1/secret').set('Connection', 'close').expect(401);
      await client
        .get('/API/v1/secret')
        .set('Connection', 'close')
        .set('authorization', 'allowed')
        .expect(404);
    });

    it('does not run for a sibling router whose path starts the same', async () => {
      const router = guarded('/api{/v1}', (_router) => _router, {
        prefix: '/api{/v1}'
      });
      const sibling = new Router({ prefix: '/apiv1' });
      sibling.get('/open', (ctx) => {
        ctx.body = 'open';
      });
      const client = request(
        new Koa().use(router.routes()).use(sibling.routes()).callback()
      );

      await client
        .get('/apiv1/open')
        .set('Connection', 'close')
        .expect(200, 'open');
      assert.strictEqual(router.guardCalls(), 0);
    });

    describe('for the root route of a router mounted at "/"', () => {
      type GuardedChild = (options?: { prefix: string }) => Router;
      const rootMounts: Record<string, (child: GuardedChild) => Router> = {
        "new Router({ prefix }).use('/', child.routes())": (child) =>
          new Router({ prefix: '/api' }).use('/', child().routes()),
        "parent.use('/', child.routes()).prefix()": (child) =>
          new Router().use('/', child().routes()).prefix('/api'),
        "grandparent.use(prefix, parent.use('/', child.routes()))": (child) =>
          new Router().use(
            '/api',
            new Router().use('/', child().routes()).routes()
          ),
        "parent.use(prefix, new Router({ prefix: '/' }).routes())": (child) =>
          new Router().use('/api', child({ prefix: '/' }).routes()),
        "parent.use('/', child.routes()) three levels deep": (child) =>
          new Router().use(
            '/api',
            new Router()
              .use(new Router().use('/', child().routes()).routes())
              .routes()
          )
      };

      for (const [mountName, mount] of Object.entries(rootMounts)) {
        it(mountName, async () => {
          let guardCalls = 0;
          const guardedChild: GuardedChild = (options) => {
            const child = new Router(options);
            child.use(async (ctx, next) => {
              guardCalls++;
              if (!ctx.get('authorization')) {
                ctx.status = 401;
                return;
              }

              await next();
            });
            child.get('/', (ctx) => {
              ctx.body = 'secret';
            });
            return child;
          };
          const client = request(
            new Koa().use(mount(guardedChild).routes()).callback()
          );

          for (const path of ['/api', '/api/']) {
            guardCalls = 0;
            await client.get(path).set('Connection', 'close').expect(401);
            assert.strictEqual(guardCalls, 1, path);

            await client
              .get(path)
              .set('Connection', 'close')
              .set('Authorization', 'yes')
              .expect(200, 'secret');
          }

          await client
            .get('/apix')
            .set('Connection', 'close')
            .set('Authorization', 'yes')
            .expect(404);
        });
      }

      it('a strict router guards the root route of its non-strict child', async () => {
        let guardCalls = 0;
        const child = new Router();
        child.get('/', (ctx) => {
          ctx.body = 'secret';
        });
        const strict = new Router({ strict: true });
        strict.use(async (ctx, next) => {
          guardCalls++;
          if (!ctx.get('authorization')) {
            ctx.status = 401;
            return;
          }

          await next();
        });
        strict.use(child.routes());
        const router = new Router({ prefix: '/api' }).use('/', strict.routes());
        const client = request(new Koa().use(router.routes()).callback());

        for (const path of ['/api', '/api/']) {
          guardCalls = 0;
          await client.get(path).set('Connection', 'close').expect(401);
          assert.strictEqual(guardCalls, 1, path);

          await client
            .get(path)
            .set('Connection', 'close')
            .set('Authorization', 'yes')
            .expect(200, 'secret');
        }
      });
    });
  });

  describe('with trailing slash', testPrefix('/admin/'));
  describe('without trailing slash', testPrefix('/admin'));

  function testPrefix(prefix: string) {
    return () => {
      let server: http.Server;
      let middlewareCount = 0;

      before(() => {
        const app = new Koa();
        const router = new Router();

        router.use((ctx, next) => {
          middlewareCount++;
          ctx.thing = 'worked';
          return next();
        });

        router.get('/', (ctx) => {
          middlewareCount++;
          ctx.body = { name: ctx.thing };
        });

        router.prefix(prefix);
        server = http.createServer(app.use(router.routes()).callback());
      });

      after(() => {
        server.close();
      });

      beforeEach(() => {
        middlewareCount = 0;
      });

      it('should support root level router middleware', async () => {
        const res = await request(server).get(prefix).expect(200);

        assert.strictEqual(middlewareCount, 2);
        assert.strictEqual(typeof res.body, 'object');
        assert.strictEqual(res.body.name, 'worked');
      });

      it('should support requests with a trailing path slash', async () => {
        const res = await request(server).get('/admin/').expect(200);

        assert.strictEqual(middlewareCount, 2);
        assert.strictEqual(typeof res.body, 'object');
        assert.strictEqual(res.body.name, 'worked');
      });

      it('should support requests without a trailing path slash', async () => {
        const res = await request(server).get('/admin').expect(200);

        assert.strictEqual(middlewareCount, 2);
        assert.strictEqual(typeof res.body, 'object');
        assert.strictEqual(res.body.name, 'worked');
      });
    };
  }

  it(`prefix and '/' route behavior`, async () => {
    const app = new Koa();
    const router = new Router({
      strict: false,
      prefix: '/foo'
    });

    const strictRouter = new Router({
      strict: true,
      prefix: '/bar'
    });

    router.get('/', (ctx) => {
      ctx.body = '';
    });

    strictRouter.get('/', (ctx) => {
      ctx.body = '';
    });

    app.use(router.routes());
    app.use(strictRouter.routes());

    const server = http.createServer(app.callback());

    await request(server).get('/foo').expect(200);
    await request(server).get('/foo/').expect(200);
    await request(server).get('/bar').expect(404);
    await request(server).get('/bar/').expect(200);
  });

  describe('prefix() segment-boundary strip', () => {
    it('should not corrupt route.path when route was registered without a leading slash', () => {
      const router = new Router({ prefix: '/api' });
      router.get('foo', (ctx) => {
        ctx.body = 'ok';
      });
      // _applyPrefix concatenates prefix + path directly: '/api' + 'foo' = '/apifoo'
      assert.strictEqual(router.stack[0].path, '/apifoo');

      router.prefix('/v1');
      // Old bug: '/apifoo'.startsWith('/api') → true → strip 4 chars → 'foo'
      //          → setPrefix('/v1') → '/v1foo'  (corrupted)
      // Fixed:   '/apifoo' !== '/api' && !'/apifoo'.startsWith('/api/')
      //          → no strip → setPrefix('/v1') → '/v1/apifoo'
      assert.strictEqual(router.stack[0].path, '/v1/apifoo');
    });

    it('should correctly replace previous prefix when path has a proper slash separator', () => {
      const router = new Router({ prefix: '/api/v1' });
      router.get('/users', (ctx) => {
        ctx.body = 'ok';
      });
      assert.strictEqual(router.stack[0].path, '/api/v1/users');

      router.prefix('/api/v2');
      assert.strictEqual(router.stack[0].path, '/api/v2/users');
    });

    it('should handle root route whose stored path equals the previous prefix exactly', () => {
      const router = new Router({ prefix: '/api' });
      router.get('/', (ctx) => {
        ctx.body = 'ok';
      });
      // _applyPrefix with isRootPath=true and non-strict returns just the prefix
      assert.strictEqual(router.stack[0].path, '/api');

      router.prefix('/v2');
      // route.path === previousPrefix → strip → '' || '/' → setPrefix('/v2') → '/v2'
      assert.strictEqual(router.stack[0].path, '/v2');
    });

    it('should handle a second prefix() call after a slashless route without further corruption', () => {
      const router = new Router({ prefix: '/api' });
      router.get('foo', (ctx) => {
        ctx.body = 'ok';
      });

      router.prefix('/v1');
      // path is now '/v1/apifoo'
      assert.strictEqual(router.stack[0].path, '/v1/apifoo');

      router.prefix('/v2');
      // '/v1/apifoo'.startsWith('/v1/') → true → strip → '/apifoo' → setPrefix('/v2') → '/v2/apifoo'
      assert.strictEqual(router.stack[0].path, '/v2/apifoo');
    });

    it('should route to the non-corrupted path after prefix change with a slashless-registered route', async () => {
      const app = new Koa();
      const router = new Router({ prefix: '/api' });
      router.get('foo', (ctx) => {
        ctx.body = { ok: true };
      });

      router.prefix('/v1');
      app.use(router.routes());

      const server = http.createServer(app.callback());

      // Correct path produced by the fix: /v1/apifoo
      await request(server).get('/v1/apifoo').expect(200);
      // Corrupted path from the old bug: /v1foo — must NOT match
      await request(server).get('/v1foo').expect(404);
    });

    it('should not corrupt a route that starts with prefix chars but has no slash boundary', async () => {
      const app = new Koa();
      const router = new Router({ prefix: '/api' });
      // '/apidocs' starts with '/api' but has no '/' after it when seen as a raw string,
      // however _applyPrefix produces '/api/apidocs' (slash separator is present)
      // so the normal strip SHOULD fire here and the result SHOULD be '/v1/apidocs'
      router.get('/apidocs', (ctx) => {
        ctx.body = { ok: true };
      });
      assert.strictEqual(router.stack[0].path, '/api/apidocs');

      router.prefix('/v1');
      // '/api/apidocs'.startsWith('/api/') → true → strip → '/apidocs' → setPrefix('/v1') → '/v1/apidocs'
      assert.strictEqual(router.stack[0].path, '/v1/apidocs');

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/v1/apidocs').expect(200);
      await request(server).get('/api/apidocs').expect(404);
    });
  });
});

describe('RouterOptions: host', () => {
  it('should support host match', async () => {
    const app = new Koa();
    const router = new Router({
      host: 'test.domain'
    });
    router.get('/', (ctx) => {
      ctx.body = {
        url: '/'
      };
    });
    app.use(router.routes());

    const server = http.createServer(app.callback());

    await request(server).get('/').set('Host', 'test.domain').expect(200);
    await request(server).get('/').set('Host', 'a.domain').expect(404);
  });

  it('should support host match regexp', async () => {
    const app = new Koa();
    const router = new Router({
      host: /^(.*\.)?test\.domain/
    });
    router.get('/', (ctx) => {
      ctx.body = {
        url: '/'
      };
    });
    app.use(router.routes());
    const server = http.createServer(app.callback());

    await request(server).get('/').set('Host', 'test.domain').expect(200);

    await request(server).get('/').set('Host', 'www.test.domain').expect(200);

    await request(server)
      .get('/')
      .set('Host', 'any.sub.test.domain')
      .expect(200);

    await request(server)
      .get('/')
      .set('Host', 'sub.anytest.domain')
      .expect(404);
  });

  it('should support host match with array of strings', async () => {
    const app = new Koa();
    const router = new Router({
      host: ['some-domain.com', 'www.some-domain.com', 'some.other-domain.com']
    });
    router.get('/', (ctx) => {
      ctx.body = { host: ctx.host };
    });
    app.use(router.routes());
    const server = http.createServer(app.callback());

    await request(server).get('/').set('Host', 'some-domain.com').expect(200);
    await request(server)
      .get('/')
      .set('Host', 'www.some-domain.com')
      .expect(200);
    await request(server)
      .get('/')
      .set('Host', 'some.other-domain.com')
      .expect(200);
    await request(server).get('/').set('Host', 'other-domain.com').expect(404);
  });

  it('should return false for invalid host type (neither string, array, nor RegExp)', () => {
    const router = new Router();
    // @ts-expect-error - testing invalid host type
    router.host = 123;
    assert.strictEqual(router.matchHost('test.domain'), false);

    // @ts-expect-error - testing invalid host type
    router.host = {};
    assert.strictEqual(router.matchHost('test.domain'), false);
  });

  it('should return false when input is empty or falsy', () => {
    const router = new Router({
      host: 'test.domain'
    });

    assert.strictEqual(router.matchHost(''), false);
    // @ts-expect-error
    assert.strictEqual(router.matchHost(null), false);
    assert.strictEqual(router.matchHost(undefined), false);
  });

  it('should handle empty array for host', () => {
    const router = new Router({
      host: []
    });
    assert.strictEqual(router.matchHost('test.domain'), false);
  });

  it('should handle array host matching with matchHost method', () => {
    const router = new Router({
      host: ['example.com', 'www.example.com', 'api.example.com']
    });
    assert.strictEqual(router.matchHost('example.com'), true);
    assert.strictEqual(router.matchHost('www.example.com'), true);
    assert.strictEqual(router.matchHost('api.example.com'), true);
    assert.strictEqual(router.matchHost('other.com'), false);
    assert.strictEqual(router.matchHost(''), false);
  });
});

describe('Additional HTTP methods', () => {
  it('should support PATCH method', async () => {
    const app = new Koa();
    const router = new Router();

    router.patch('/users/:id', async (ctx) => {
      ctx.body = {
        id: ctx.params.id,
        message: 'User partially updated',
        method: 'PATCH'
      };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res = await request(http.createServer(app.callback()))
      .patch('/users/123')
      .expect(200);

    assert.strictEqual(res.body.id, '123');
    assert.strictEqual(res.body.method, 'PATCH');
    assert.strictEqual(res.body.message, 'User partially updated');
  });

  it('should support PURGE method', async () => {
    const app = new Koa();
    const router = new Router({
      methods: ['GET', 'PURGE'] as const
    });
    let cacheCleared = false;

    router.purge('/cache/:key', async (ctx) => {
      cacheCleared = true;
      ctx.body = {
        key: ctx.params.key,
        message: 'Cache cleared',
        method: 'PURGE'
      };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res = await request(http.createServer(app.callback()))
      .purge('/cache/mykey')
      .expect(200);

    assert.strictEqual(cacheCleared, true);
    assert.strictEqual(res.body.key, 'mykey');
    assert.strictEqual(res.body.method, 'PURGE');
  });

  it('should support COPY method', async () => {
    const app = new Koa();
    const router = new Router({
      methods: ['GET', 'COPY'] as const
    });

    router.copy('/files/:source', async (ctx) => {
      ctx.body = {
        source: ctx.params.source,
        message: 'File copied',
        method: 'COPY'
      };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res = await request(http.createServer(app.callback()))
      .copy('/files/document.pdf')
      .expect(200);

    assert.strictEqual(res.body.source, 'document.pdf');
    assert.strictEqual(res.body.method, 'COPY');
  });

  it('dispatches CONNECT requests with path parameters', async () => {
    const methods = ['GET', 'CONNECT'];
    const router = new Router({ methods });
    router.connect('/proxy/:host', (ctx) => {
      ctx.body = ctx.params.host;
    });

    const ctx = {
      method: 'CONNECT',
      path: '/proxy/example.com',
      request: {}
    } as Koa.Context;
    await router.routes()(ctx, async () => {});
    assert.strictEqual(ctx.body, 'example.com');
  });

  it('should support TRACE method', async () => {
    const app = new Koa();
    const router = new Router({
      methods: ['GET', 'TRACE'] as const
    });

    router.trace('/debug/:path', async (ctx) => {
      ctx.body = {
        path: ctx.params.path,
        message: 'Trace completed',
        method: 'TRACE'
      };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res = await request(http.createServer(app.callback()))
      .trace('/debug/test')
      .expect(200);

    assert.strictEqual(res.body.path, 'test');
    assert.strictEqual(res.body.method, 'TRACE');
  });
});

describe('RouterOptions: methods', () => {
  it('returns 501 for unanswered methods outside the configured list', async () => {
    const app = new Koa();
    const router = new Router({
      methods: ['GET', 'POST', 'PATCH']
    });

    router.get('/users', (ctx) => {
      ctx.body = { method: 'GET' };
    });

    router.post('/users', (ctx) => {
      ctx.body = { method: 'POST' };
    });

    router.patch('/users/:id', (ctx) => {
      ctx.body = { method: 'PATCH', id: ctx.params.id };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res1 = await request(http.createServer(app.callback()))
      .get('/users')
      .expect(200);
    assert.strictEqual(res1.body.method, 'GET');

    const res2 = await request(http.createServer(app.callback()))
      .post('/users')
      .expect(200);
    assert.strictEqual(res2.body.method, 'POST');

    const res3 = await request(http.createServer(app.callback()))
      .patch('/users/123')
      .expect(200);
    assert.strictEqual(res3.body.method, 'PATCH');

    await request(http.createServer(app.callback()))
      .put('/users/123')
      .expect(501);

    await request(http.createServer(app.callback()))
      .delete('/users/123')
      .expect(501);
  });

  it('should allow PURGE when included in methods array', async () => {
    const app = new Koa();
    const router = new Router({
      methods: ['GET', 'POST', 'PURGE'] as const
    });

    router.purge('/cache/:key', (ctx) => {
      ctx.body = { key: ctx.params.key, cleared: true };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res = await request(http.createServer(app.callback()))
      .purge('/cache/test')
      .expect(200);

    assert.strictEqual(res.body.key, 'test');
    assert.strictEqual(res.body.cleared, true);
  });

  it('should return 501 when method not in methods array', async () => {
    const app = new Koa();
    const router = new Router({
      methods: ['GET', 'POST', 'PUT', 'DELETE']
    });

    router.get('/cache/:key', (ctx) => {
      ctx.body = { key: ctx.params.key, method: 'GET' };
    });

    router.register(
      '/cache/:key',
      ['PURGE'],
      [
        (ctx) => {
          ctx.body = { key: ctx.params.key, method: 'PURGE' };
        }
      ]
    );

    app.use(router.routes());
    app.use(router.allowedMethods());

    const res1 = await request(http.createServer(app.callback()))
      .get('/cache/test')
      .expect(200);
    assert.strictEqual(res1.body.method, 'GET');

    await request(http.createServer(app.callback()))
      .purge('/nonexistent')
      .expect(501);
  });
});

describe('RouterOptions: sensitive', () => {
  it('should enable case-sensitive routing when sensitive is true', async () => {
    const app = new Koa();
    const router = new Router({
      sensitive: true
    });

    router.get('/Users', (ctx) => {
      ctx.body = { path: '/Users', caseSensitive: true };
    });

    router.get('/users', (ctx) => {
      ctx.body = { path: '/users', caseSensitive: true };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/Users')
      .expect(200);
    assert.strictEqual(res1.body.path, '/Users');

    const res2 = await request(http.createServer(app.callback()))
      .get('/users')
      .expect(200);
    assert.strictEqual(res2.body.path, '/users');

    await request(http.createServer(app.callback())).get('/USERS').expect(404);
  });

  it('should use case-insensitive routing by default', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/Users', (ctx) => {
      ctx.body = { path: '/Users' };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/Users')
      .expect(200);
    assert.strictEqual(res1.body.path, '/Users');

    const res2 = await request(http.createServer(app.callback()))
      .get('/users')
      .expect(200);
    assert.strictEqual(res2.body.path, '/Users');

    const res3 = await request(http.createServer(app.callback()))
      .get('/USERS')
      .expect(200);
    assert.strictEqual(res3.body.path, '/Users');
  });

  it('should apply sensitive option to nested routers', async () => {
    const app = new Koa();
    const parentRouter = new Router({
      sensitive: true
    });

    const nestedRouter = new Router({
      sensitive: true
    });

    nestedRouter.get('/Items', (ctx) => {
      ctx.body = { path: '/Items' };
    });

    parentRouter.use('/Api', nestedRouter.routes());
    app.use(parentRouter.routes());

    await request(http.createServer(app.callback()))
      .get('/Api/Items')
      .expect(200);

    await request(http.createServer(app.callback()))
      .get('/api/items')
      .expect(404);
  });
});

describe('RouterOptions: strict', () => {
  it('matches a path exactly as registered', async () => {
    const app = new Koa();
    const router = new Router({
      strict: true
    });
    router.get('/info', (ctx) => {
      ctx.body = 'hello';
    });
    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/info')
      .expect(200);
    assert.strictEqual(res.text, 'hello');
  });

  it('rejects an extra trailing slash', async () => {
    const app = new Koa();
    const router = new Router({
      strict: true
    });
    router.get('/info', (ctx) => {
      ctx.body = 'hello';
    });
    await request(http.createServer(app.use(router.routes()).callback()))
      .get('/info/')
      .expect(404);
  });

  it('distinguishes /info from /info/', async () => {
    const app = new Koa();
    const router = new Router({
      strict: true
    });

    router.get('/info', (ctx) => {
      ctx.body = { path: '/info', strict: true };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/info')
      .expect(200);
    assert.strictEqual(res1.body.path, '/info');

    await request(http.createServer(app.callback())).get('/info/').expect(404);
  });

  it('accepts either trailing slash form when strict is false', async () => {
    const app = new Koa();
    const router = new Router({ strict: false });

    router.get('/info', (ctx) => {
      ctx.body = { path: '/info', strict: false };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/info')
      .expect(200);
    assert.strictEqual(res1.body.path, '/info');

    const res2 = await request(http.createServer(app.callback()))
      .get('/info/')
      .expect(200);
    assert.strictEqual(res2.body.path, '/info');
  });

  it('should apply strict option to routes with parameters', async () => {
    const app = new Koa();
    const router = new Router({
      strict: true
    });

    router.get('/users/:id', (ctx) => {
      ctx.body = { id: ctx.params.id };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/users/123')
      .expect(200);
    assert.strictEqual(res1.body.id, '123');

    await request(http.createServer(app.callback()))
      .get('/users/123/')
      .expect(404);
  });

  it('should apply strict option to nested routers', async () => {
    const app = new Koa();
    const parentRouter = new Router({
      strict: true
    });

    const nestedRouter = new Router({
      strict: true
    });

    nestedRouter.get('/items', (ctx) => {
      ctx.body = { path: '/items' };
    });

    parentRouter.use('/api', nestedRouter.routes());
    app.use(parentRouter.routes());

    await request(http.createServer(app.callback()))
      .get('/api/items')
      .expect(200);

    await request(http.createServer(app.callback()))
      .get('/api/items/')
      .expect(404);
  });

  it('should handle strict option with prefix', async () => {
    const app = new Koa();
    const router = new Router({
      prefix: '/v1',
      strict: true
    });

    router.get('/users', (ctx) => {
      ctx.body = { path: '/v1/users' };
    });

    app.use(router.routes());

    const res1 = await request(http.createServer(app.callback()))
      .get('/v1/users')
      .expect(200);
    assert.strictEqual(res1.body.path, '/v1/users');

    await request(http.createServer(app.callback()))
      .get('/v1/users/')
      .expect(404);
  });
});

describe('router.use() prefix boundaries', () => {
  it('should not match middleware from other routers with same prefix in path', async () => {
    const app = new Koa();

    const accountsRouter = new Router({ prefix: '/accounts' });
    accountsRouter.use(async (ctx, next) => {
      ctx.state.isAccount = true;
      return next();
    });
    accountsRouter.get('/', async (ctx) => {
      ctx.body = { route: 'accounts', isAccount: ctx.state.isAccount };
    });

    const usersRouter = new Router({ prefix: '/users' });
    usersRouter.get('/', async (ctx) => {
      ctx.body = { route: 'users', isAccount: ctx.state.isAccount };
    });
    usersRouter.get('/:userId/accounts', async (ctx) => {
      ctx.body = {
        route: 'user-accounts',
        isAccount: ctx.state.isAccount,
        userId: ctx.params.userId
      };
    });

    app.use(accountsRouter.routes());
    app.use(usersRouter.routes());

    const server = http.createServer(app.callback());

    const accountsRes = await request(server).get('/accounts').expect(200);
    assert.strictEqual(accountsRes.body.route, 'accounts');
    assert.strictEqual(accountsRes.body.isAccount, true);

    const usersRes = await request(server).get('/users').expect(200);
    assert.strictEqual(usersRes.body.route, 'users');
    assert.strictEqual(usersRes.body.isAccount, undefined);

    const userAccountsRes = await request(server)
      .get('/users/12345/accounts')
      .expect(200);
    assert.strictEqual(userAccountsRes.body.route, 'user-accounts');
    assert.strictEqual(userAccountsRes.body.isAccount, undefined);
    assert.strictEqual(userAccountsRes.body.userId, '12345');
  });

  it('should match middleware with explicit empty path', async () => {
    const app = new Koa();

    const accountsRouter = new Router({ prefix: '/accounts' });
    accountsRouter.use('', async (ctx, next) => {
      ctx.state.isAccount = true;
      return next();
    });
    accountsRouter.get('/', async (ctx) => {
      ctx.body = { isAccount: ctx.state.isAccount };
    });
    accountsRouter.get('/:id', async (ctx) => {
      ctx.body = { isAccount: ctx.state.isAccount, id: ctx.params.id };
    });

    app.use(accountsRouter.routes());

    const server = http.createServer(app.callback());

    const res1 = await request(server).get('/accounts').expect(200);
    assert.strictEqual(res1.body.isAccount, true);

    const res2 = await request(server).get('/accounts/123').expect(200);
    assert.strictEqual(res2.body.isAccount, true);
    assert.strictEqual(res2.body.id, '123');
  });

  it('should match middleware with explicit "/" path only on root', async () => {
    const app = new Koa();

    const accountsRouter = new Router({ prefix: '/accounts' });
    accountsRouter.use('/', async (ctx, next) => {
      ctx.state.isAccount = true;
      return next();
    });
    accountsRouter.get('/', async (ctx) => {
      ctx.body = { isAccount: ctx.state.isAccount };
    });
    accountsRouter.get('/:id', async (ctx) => {
      ctx.body = { isAccount: ctx.state.isAccount, id: ctx.params.id };
    });

    app.use(accountsRouter.routes());

    const server = http.createServer(app.callback());

    const res1 = await request(server).get('/accounts').expect(200);
    assert.strictEqual(res1.body.isAccount, true);

    const res2 = await request(server).get('/accounts/123').expect(200);
    assert.strictEqual(res2.body.isAccount, undefined);
    assert.strictEqual(res2.body.id, '123');
  });

  it('should work correctly with nested subrouters', async () => {
    const app = new Koa();

    const accountsRouter = new Router({ prefix: '/accounts' });
    accountsRouter.use(async (ctx, next) => {
      ctx.state.isAccount = true;
      return next();
    });
    accountsRouter.get('/', async (ctx) => {
      ctx.body = { route: 'accounts', isAccount: ctx.state.isAccount };
    });

    const usersRouter = new Router({ prefix: '/users' });
    usersRouter.get('/:userId/accounts', async (ctx) => {
      ctx.body = {
        route: 'user-accounts',
        isAccount: ctx.state.isAccount,
        userId: ctx.params.userId
      };
    });

    const apiRouter = new Router({ prefix: '/api' });
    apiRouter.use(accountsRouter.routes());
    apiRouter.use(usersRouter.routes());

    app.use(apiRouter.routes());

    const server = http.createServer(app.callback());

    const accountsRes = await request(server).get('/api/accounts').expect(200);
    assert.strictEqual(accountsRes.body.route, 'accounts');
    assert.strictEqual(accountsRes.body.isAccount, true);

    const userAccountsRes = await request(server)
      .get('/api/users/12345/accounts')
      .expect(200);
    assert.strictEqual(userAccountsRes.body.route, 'user-accounts');
    assert.strictEqual(userAccountsRes.body.isAccount, undefined);
  });
});

describe('404 handling', () => {
  describe('ctx.routeMatched', () => {
    it('routeMatched is true when a named route matches', async () => {
      const app = new Koa();
      const router = new Router();
      let capturedRouteMatched: boolean | undefined;

      router.get('/users', (ctx) => {
        capturedRouteMatched = ctx.routeMatched;
        ctx.body = 'Users';
      });

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/users').expect(200).expect('Users');
      assert.strictEqual(capturedRouteMatched, true);
    });

    it('routeMatched is false in app middleware when no route matches', async () => {
      const app = new Koa();
      const router = new Router();
      let capturedRouteMatched: boolean | undefined;

      router.get('/users', (ctx) => {
        ctx.body = 'Users';
      });

      app.use(router.routes());
      app.use((ctx) => {
        capturedRouteMatched = ctx.routeMatched;
        if (!ctx.routeMatched) {
          ctx.status = 404;
          ctx.body = 'Not Found';
        }
      });

      const server = http.createServer(app.callback());

      await request(server).get('/unknown').expect(404).expect('Not Found');
      assert.strictEqual(capturedRouteMatched, false);
    });

    it('routeMatched is true in app middleware when a route matches', async () => {
      const app = new Koa();
      const router = new Router();
      let capturedRouteMatched: boolean | undefined;

      router.get('/users', async (ctx, next) => {
        ctx.body = 'Users';
        await next();
      });

      app.use(router.routes());
      app.use((ctx) => {
        capturedRouteMatched = ctx.routeMatched;
      });

      const server = http.createServer(app.callback());

      await request(server).get('/users').expect(200).expect('Users');
      assert.strictEqual(capturedRouteMatched, true);
    });
  });

  describe('catch-all routes with !ctx.body', () => {
    it('catch-all runs for unmatched routes and not for matched ones', async () => {
      const app = new Koa();
      const router = new Router();

      router.get('/users', (ctx) => {
        ctx.status = 200;
        ctx.body = 'Users';
      });
      router.get('/posts', (ctx) => {
        ctx.status = 200;
        ctx.body = 'Posts';
      });

      router.all('{/*rest}', (ctx) => {
        if (!ctx.body) {
          ctx.status = 404;
          ctx.body = 'Not Found';
        }
      });

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/users').expect(200).expect('Users');
      await request(server).get('/posts').expect(200).expect('Posts');
      await request(server).get('/unknown').expect(404).expect('Not Found');
    });
  });

  describe('router.on() with the not-found event', () => {
    it('runs the not-found handler when no route matches', async () => {
      const app = new Koa();
      const router = new Router();

      router.get('/users', (ctx) => {
        ctx.body = 'Users';
      });

      router.on('not-found', (ctx) => {
        ctx.status = 404;
        ctx.body = 'Not Found';
      });

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/users').expect(200).expect('Users');
      await request(server).get('/unknown').expect(404).expect('Not Found');
    });

    it('notfound handler does not run when a route matches', async () => {
      const app = new Koa();
      const router = new Router();
      let notFoundCalled = false;

      router.get('/users', (ctx) => {
        ctx.body = 'Users';
      });

      router.on('not-found', (ctx) => {
        notFoundCalled = true;
        ctx.status = 404;
        ctx.body = 'Not Found';
      });

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/users').expect(200).expect('Users');
      assert.strictEqual(notFoundCalled, false);
    });

    it('multiple notfound handlers compose in registration order', async () => {
      const app = new Koa();
      const router = new Router();
      const order: number[] = [];

      router.get('/users', (ctx) => {
        ctx.body = 'Users';
      });

      router.on('not-found', async (_ctx, next) => {
        order.push(1);
        await next();
        order.push(4);
      });

      router.on('not-found', async (_ctx, next) => {
        order.push(2);
        await next();
        order.push(3);
      });

      router.on('not-found', (ctx) => {
        ctx.status = 404;
        ctx.body = 'Not Found';
      });

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/unknown').expect(404).expect('Not Found');
      assert.deepStrictEqual(order, [1, 2, 3, 4]);
    });

    it('notfound handler can call next() to pass control downstream', async () => {
      const app = new Koa();
      const router = new Router();

      router.on('not-found', async (_ctx, next) => {
        await next();
      });

      app.use(router.routes());
      app.use((ctx) => {
        ctx.status = 404;
        ctx.body = 'Downstream Not Found';
      });

      const server = http.createServer(app.callback());

      await request(server)
        .get('/unknown')
        .expect(404)
        .expect('Downstream Not Found');
    });

    it('router.on() returns the router for chaining', () => {
      const router = new Router();
      const result = router.on('not-found', (ctx) => {
        ctx.status = 404;
      });
      assert.strictEqual(result, router);
    });

    it('should work with RouterEvents.NotFound constant', async () => {
      const app = new Koa();
      const router = new Router();

      router.get('/users', (ctx) => {
        ctx.body = 'Users';
      });

      router.on(RouterEvents.NotFound, (ctx) => {
        ctx.status = 404;
        ctx.body = 'Not Found via constant';
      });

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/users').expect(200).expect('Users');
      await request(server)
        .get('/unknown')
        .expect(404)
        .expect('Not Found via constant');
    });

    it('should work with selector function (events) => events.NotFound', async () => {
      const app = new Koa();
      const router = new Router();

      router.get('/users', (ctx) => {
        ctx.body = 'Users';
      });

      router.on(
        (events) => events.NotFound,
        (ctx) => {
          ctx.status = 404;
          ctx.body = 'Not Found via selector';
        }
      );

      app.use(router.routes());
      const server = http.createServer(app.callback());

      await request(server).get('/users').expect(200).expect('Users');
      await request(server)
        .get('/unknown')
        .expect(404)
        .expect('Not Found via selector');
    });
  });
});

describe('router.use() guards', () => {
  const denied = 401;

  function guard(calls: { count: number }): RouterMiddleware {
    return async (ctx, next) => {
      calls.count++;
      if (!ctx.get('authorization')) {
        ctx.status = denied;
        return;
      }

      await next();
    };
  }

  function client(...routers: Router[]) {
    const app = new Koa();
    for (const router of routers) {
      app.use(router.routes());
    }

    return request(app.callback());
  }

  describe('router.use(fn) runs for every route of its router', () => {
    it('a RegExp route, which takes no prefix', async () => {
      const calls = { count: 0 };
      const router = new Router({ prefix: '/api' });
      router.use(guard(calls));
      router.get(/^\/secret$/, (ctx) => {
        ctx.body = 'secret';
      });
      const agent = client(router);

      await agent.get('/secret').set('Connection', 'close').expect(denied);
      assert.strictEqual(calls.count, 1);
      await agent
        .get('/secret')
        .set('Connection', 'close')
        .set('Authorization', 'yes')
        .expect(200, 'secret');
    });

    it('a route path without a leading slash', async () => {
      const calls = { count: 0 };
      const router = new Router({ prefix: '/api' });
      router.use(guard(calls));
      router.get('.json', (ctx) => {
        ctx.body = 'secret';
      });
      router.get('x', (ctx) => {
        ctx.body = 'secret';
      });
      const agent = client(router);

      for (const path of ['/api.json', '/apix']) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
        await agent
          .get(path)
          .set('Connection', 'close')
          .set('Authorization', 'yes')
          .expect(200, 'secret');
      }
    });

    it('the routes of a nested router that is not case sensitive', async () => {
      const calls = { count: 0 };
      const child = new Router();
      child.get('/secret', (ctx) => {
        ctx.body = 'secret';
      });
      const parent = new Router({ prefix: '/api', sensitive: true });
      parent.use(guard(calls));
      parent.use(child.routes());
      const agent = client(parent);

      for (const path of ['/api/secret', '/API/secret', '/api/SECRET']) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }
    });

    it('once for each request when a router is mounted twice', async () => {
      const calls = { count: 0 };
      const child = new Router();
      child.use(guard(calls));
      child.get('/secret', (ctx) => {
        ctx.body = 'secret';
      });
      child.get(/^\/re$/, (ctx) => {
        ctx.body = 'secret';
      });
      const parent = new Router();
      parent.use('/a', child.routes());
      parent.use('/b', child.routes());
      const agent = client(parent, child);

      for (const path of ['/a/secret', '/b/secret', '/secret', '/re']) {
        calls.count = 0;
        await agent
          .get(path)
          .set('Connection', 'close')
          .set('Authorization', 'yes')
          .expect(200, 'secret');
        assert.strictEqual(calls.count, 1, path);
      }
    });

    it('under a prefix with more optional groups than path-to-regexp takes with one more', async () => {
      const calls = { count: 0 };
      const router = new Router({
        prefix: '/a{/o0}{/o1}{/o2}{/o3}{/o4}{/o5}{/o6}{/o7}'
      });
      router.use(guard(calls));
      router.get('/secret', (ctx) => {
        ctx.body = 'secret';
      });
      const agent = client(router);

      for (const path of ['/a/secret', '/a/o0/o3/o7/secret']) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }
    });

    it('without the router.param() handlers of a prefix the request path does not have', async () => {
      const seen: string[] = [];
      const router = new Router({ prefix: '/api/:tenant' });
      router.param('tenant', (value, _ctx, next) => {
        seen.push(String(value));
        return next();
      });
      router.use((_ctx, next) => {
        seen.push('guard');
        return next();
      });
      router.get(/^\/re$/, (ctx) => {
        ctx.body = ctx.params;
      });
      router.get('/x', (ctx) => {
        ctx.body = ctx.params;
      });
      const agent = client(router);

      await agent.get('/re').set('Connection', 'close').expect(200, {});
      assert.deepStrictEqual(seen, ['guard']);

      seen.length = 0;
      await agent
        .get('/api/acme/x')
        .set('Connection', 'close')
        .expect(200, { tenant: 'acme' });
      assert.deepStrictEqual(seen, ['acme', 'guard']);
    });

    it('keeps prefix parameters when the route ignores its captures', async () => {
      const router = new Router({
        prefix: '/api/:version',
        ignoreCaptures: true
      });
      router.param('version', async (value, ctx, next) => {
        ctx.state.validated = value;
        await next();
      });
      router.use(async (ctx, next) => {
        ctx.state.prefix = ctx.params;
        await next();
      });
      router.get('/items/:item', (ctx) => {
        const { prefix, validated } = ctx.state;
        const { captures } = ctx;
        ctx.body = { prefix, validated, captures };
      });

      const { body } = await client(router).get('/api/v1/items/7').expect(200);
      assert.deepStrictEqual(body.prefix, { version: 'v1' });
      assert.strictEqual(body.validated, 'v1');
      assert.deepStrictEqual(body.captures, []);
    });

    it('for the route that exclusive chose only', async () => {
      const calls = { count: 0 };
      const nested = new Router({ prefix: '/a' });
      nested.use(guard(calls));
      nested.get(/^\/s\/1$/, (ctx) => {
        ctx.body = 'nested';
      });
      const parent = new Router({ exclusive: true });
      parent.use(nested.routes());
      parent.get('/s/:id', (ctx) => {
        ctx.body = 'parent';
      });

      await client(parent)
        .get('/s/1')
        .set('Connection', 'close')
        .expect(200, 'parent');
      assert.strictEqual(calls.count, 0);
    });

    it('runs pathless and matched middleware once in registration order', async () => {
      const seen: string[] = [];
      const record =
        (name: string): RouterMiddleware =>
        (_ctx, next) => {
          seen.push(name);
          return next();
        };
      const router = new Router({ prefix: '/api' });
      router.use('', record('empty path'));
      router.use('/other', record('unrelated path'));
      router.use(/^\/re$/, record('matched'));
      router.use(record('first guard'), record('second guard'));
      router.post(/^\/re$/, record('wrong method'));
      router.get(/^\/re$/, record('route'), (ctx, next) => {
        ctx.body = 'secret';
        return next();
      });
      router.use(record('after the route'));

      await client(router)
        .get('/re')
        .set('Connection', 'close')
        .expect(200, 'secret');
      assert.deepStrictEqual(seen, [
        'empty path',
        'matched',
        'first guard',
        'second guard',
        'route',
        'after the route'
      ]);
    });

    it('three levels deep, and with exclusive by specificity', async () => {
      const calls = { count: 0 };
      const child = new Router();
      child.get(/^\/re$/, (ctx) => {
        ctx.body = 'secret';
      });
      const parent = new Router({ prefix: '/parent' });
      parent.use(child.routes());
      const grandparent = new Router({
        prefix: '/top',
        exclusive: 'specificity'
      });
      grandparent.use(guard(calls));
      grandparent.use(parent.routes());
      const agent = client(grandparent);

      await agent.get('/re').set('Connection', 'close').expect(denied);
      assert.strictEqual(calls.count, 1);
      await agent
        .get('/re')
        .set('Connection', 'close')
        .set('Authorization', 'yes')
        .expect(200, 'secret');
    });

    it('for the routes of a router from another copy of this package', async () => {
      const calls = { count: 0 };
      const child = new Router();
      child.use((_ctx, next) => next());
      child.get('/secret', (ctx) => {
        ctx.body = 'secret';
      });
      for (const layer of child.stack as unknown as Array<
        Record<string, unknown>
      >) {
        delete layer.routers;
        delete layer.hosts;
        delete layer.parameterHandlers;
        delete layer.pathless;
      }

      const parent = new Router({ prefix: '/api{/v1}' });
      parent.use(guard(calls));
      parent.use(child.routes());
      const agent = client(parent, child);

      await agent.get('/api/secret').set('Connection', 'close').expect(denied);
      assert.strictEqual(calls.count, 1);
      await agent
        .get('/secret')
        .set('Connection', 'close')
        .expect(200, 'secret');
    });

    it('with a layer of another copy of this package on its stack', async () => {
      const other = new Router();
      other.get('/raw', (ctx) => {
        ctx.body = 'raw';
      });
      const [layer] = other.stack;
      for (const field of [
        'routers',
        'hosts',
        'parameterHandlers',
        'pathless'
      ]) {
        delete (layer as unknown as Record<string, unknown>)[field];
      }

      const router = new Router();
      router.param('id', (_value, _ctx, next) => next());
      router.stack.push(layer);
      router.prefix('/v1');

      await client(router)
        .get('/v1/raw')
        .set('Connection', 'close')
        .expect(200, 'raw');
    });

    it('with the layers that a subclass adds in match()', async () => {
      const seen: string[] = [];
      const record =
        (name: string): RouterMiddleware =>
        (_ctx, next) => {
          seen.push(name);
          return next();
        };
      const fallback = new Router();
      fallback.use('/re', record('added'));
      class AddingRouter extends Router {
        override match(path: string, method: string, host?: string) {
          const result = super.match(path, method, host);
          result.pathAndMethod.unshift(
            ...fallback.match(path, method).pathAndMethod
          );
          return result;
        }
      }

      const router = new AddingRouter({ prefix: '/api' });
      router.use(record('guard'));
      router.get(/^\/re$/, (ctx) => {
        ctx.body = 'secret';
      });

      await client(router)
        .get('/re')
        .set('Connection', 'close')
        .expect(200, 'secret');
      assert.deepStrictEqual(seen, ['added', 'guard']);
    });

    it('runs the guard before a route a subclass moves to the front', async () => {
      class PrioritizingRouter extends Router {
        override match(path: string, method: string, host?: string) {
          const result = super.match(path, method, host);
          result.pathAndMethod = result.pathAndMethod.toReversed();
          return result;
        }
      }

      const calls = { count: 0 };
      const router = new PrioritizingRouter({ prefix: '/api' });
      router.use(guard(calls));
      router.get('.:format', (ctx) => {
        ctx.body = 'dynamic';
      });
      router.get('.json', (ctx) => {
        ctx.body = 'static';
      });

      const agent = client(router);
      await agent.get('/api.json').expect(denied);
      await agent
        .get('/api.json')
        .set('Authorization', 'yes')
        .expect(200, 'static');
      assert.strictEqual(calls.count, 2);
    });

    it('on a subclass whose register() returns nothing', async () => {
      class QuietRouter extends Router {
        override register(...parameters: Parameters<Router['register']>) {
          super.register(...parameters);
          return this;
        }
      }

      const calls = { count: 0 };
      const router = new QuietRouter({ prefix: '/api{/v1}' });
      router.use(guard(calls));
      router.get('/secret', (ctx) => {
        ctx.body = 'secret';
      });

      await client(router)
        .get('/api/secret')
        .set('Connection', 'close')
        .expect(denied);
      assert.strictEqual(calls.count, 1);
    });

    it('through a match() that a subclass overrides', async () => {
      const calls = { count: 0 };
      let matches = 0;
      class CountingRouter extends Router {
        override match(path: string, method: string) {
          matches++;
          return super.match(path, method);
        }
      }

      const router = new CountingRouter({ prefix: '/api' });
      router.use(guard(calls));
      router.get(/^\/re$/, (ctx) => {
        ctx.body = 'secret';
      });

      await client(router).get('/re').set('Connection', 'close').expect(denied);
      assert.strictEqual(matches, 1);
      assert.strictEqual(calls.count, 1);
    });

    it('not for the routes of another router', async () => {
      const calls = { count: 0 };
      const guarded = new Router({ prefix: '/api' });
      guarded.use(guard(calls));
      guarded.get(/^\/secret$/, (ctx) => {
        ctx.body = 'secret';
      });
      const open = new Router();
      open.get('/open', (ctx) => {
        ctx.body = 'open';
      });
      const parent = new Router();
      parent.use(guarded.routes(), open.routes());

      await client(parent)
        .get('/open')
        .set('Connection', 'close')
        .expect(200, 'open');
      assert.strictEqual(calls.count, 0);
    });
  });

  describe('router.use(path, fn)', () => {
    it('whatever the case of the request path', async () => {
      const calls = { count: 0 };
      const child = new Router();
      child.get('/x', (ctx) => {
        ctx.body = 'secret';
      });
      const parent = new Router({ sensitive: true });
      parent.use('/admin', guard(calls));
      parent.use('/admin', child.routes());
      parent.get(/^\/admin\/re$/i, (ctx) => {
        ctx.body = 'secret';
      });
      const agent = client(parent);

      for (const path of ['/admin/x', '/ADMIN/x', '/Admin/X', '/ADMIN/re']) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }
    });

    it('with a RegExp path, whatever the case of the request path', async () => {
      const calls = { count: 0 };
      const captures: (string | undefined)[][] = [];
      const router = new Router();
      router.use(/^\/(staff)\//, (ctx, next) => {
        captures.push(ctx.captures ?? []);
        return next();
      });
      router.use(/^\/admin/, guard(calls));
      router.get('/admin/x', (ctx) => {
        ctx.body = 'secret';
      });
      const agent = client(router);

      for (const path of ['/admin/x', '/ADMIN/x']) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }

      router.get('/staff/x', (ctx) => {
        ctx.body = 'staff';
      });
      await agent.get('/STAFF/x').set('Connection', 'close').expect(200);
      assert.deepStrictEqual(captures, [['STAFF']]);
    });

    it('with a RegExp path that excludes paths, as it is written', async () => {
      const calls = { count: 0 };
      const router = new Router({ sensitive: true });
      router.use(/^\/(?!public(?:\/|$))/, guard(calls));
      router.get('/public/:file', (ctx) => {
        ctx.body = 'public';
      });
      router.get('/:tenant/:file', (ctx) => {
        ctx.body = 'secret';
      });
      const agent = client(router);

      for (const path of ['/PUBLIC/1', '/private/1']) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }

      calls.count = 0;
      await agent
        .get('/public/1')
        .set('Connection', 'close')
        .expect(200, 'public');
      assert.strictEqual(calls.count, 0);
    });

    it('when its function has a param property of its own', async () => {
      const calls = { count: 0 };
      const guardWithProperty = Object.assign(guard(calls), { param: 'x' });
      const router = new Router({ prefix: '/api' });
      router.use(guardWithProperty);
      router.get(/^\/secret$/, (ctx) => {
        ctx.body = 'secret';
      });

      await client(router)
        .get('/secret')
        .set('Connection', 'close')
        .expect(denied);
      assert.strictEqual(calls.count, 1);
    });

    it('with a RegExp path that has the g or y flag, on every request', async () => {
      for (const path of [/^\/admin/g, /\/admin/y]) {
        const calls = { count: 0 };
        const router = new Router();
        router.use(path, guard(calls));
        router.get('/admin/x', (ctx) => {
          ctx.body = 'secret';
        });
        const agent = client(router);

        for (let index = 0; index < 3; index++) {
          await agent.post('/admin/x').set('Connection', 'close').expect(404);
          await agent.get('/admin/x').set('Connection', 'close').expect(denied);
        }

        assert.strictEqual(calls.count, 3, String(path));
      }
    });

    it('with a trailing slash, for the path and below', async () => {
      const calls = { count: 0 };
      const router = new Router({ prefix: '/api' });
      router.use('/admin/', guard(calls));
      router.use(['/b/', '/c//'], guard(calls));
      for (const path of ['/admin', '/admin/x', '/b/x', '/c/x']) {
        router.get(path, (ctx) => {
          ctx.body = 'secret';
        });
      }

      router.get('/adminx', (ctx) => {
        ctx.body = 'open';
      });
      const agent = client(router);

      for (const path of [
        '/api/admin',
        '/api/admin/',
        '/api/admin/x',
        '/api/b/x',
        '/api/c/x'
      ]) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }

      calls.count = 0;
      await agent
        .get('/api/adminx')
        .set('Connection', 'close')
        .expect(200, 'open');
      assert.strictEqual(calls.count, 0);
    });

    it('with a trailing slash after a wildcard, as it is written', async () => {
      const seen: string[] = [];
      const router = new Router();
      router.use(
        ['/f/*w/', '/g/{*w}/', '/h/*"w"/', '/a/*w/b/'],
        (ctx, next) => {
          seen.push(ctx.params.w);
          return next();
        }
      );
      router.get('/g/*w', (ctx) => {
        ctx.body = 'file';
      });
      router.get('/f/*w', (ctx) => {
        ctx.body = 'file';
      });

      const agent = client(router);

      router.get('/h/*w', (ctx) => {
        ctx.body = 'file';
      });

      router.get('/a/*w', (ctx) => {
        ctx.body = 'file';
      });

      for (const path of ['/f/a/b/', '/g/a/b/', '/h/a/b/', '/a/x/b//b']) {
        await agent.get(path).set('Connection', 'close').expect(200, 'file');
      }

      assert.deepStrictEqual(seen, ['a/b', 'a/b', 'a/b', 'x']);
    });

    it('with an escape or a space in its path', async () => {
      const calls = { count: 0 };
      const router = new Router();
      router.use('/my%20files', guard(calls));
      router.use('/your files', guard(calls));
      router.get('/:section/:id', (ctx) => {
        ctx.body = ctx.params;
      });
      const agent = client(router);

      for (const path of [
        '/my%20files/1',
        '/m%79%20files/1',
        '/MY%20FILES/1',
        '/your%20files/1',
        '/%79our%20files/1'
      ]) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }

      calls.count = 0;
      await agent
        .get('/other%20files/1')
        .set('Connection', 'close')
        .expect(200, { section: 'other files', id: '1' });
      assert.strictEqual(calls.count, 0);
    });

    it('for an encoded slash after its path', async () => {
      const calls = { count: 0 };
      const router = new Router();
      router.use('/admin', guard(calls));
      router.use('/caf%C3%A9', guard(calls));
      router.get('/:dir', (ctx) => {
        ctx.body = ctx.params;
      });
      const agent = client(router);

      for (const path of ['/admin%2Fsecret', '/admin%2fsecret', '/caf%c3%a9']) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }
    });

    it('with its own parameters for a percent-encoded path', async () => {
      const seen: Array<Record<string, string>> = [];
      const router = new Router();
      router.use('/admin/:id', (ctx, next) => {
        seen.push({ ...ctx.params });
        return next();
      });
      router.get('/:section/:id', (ctx) => {
        ctx.body = ctx.params;
      });
      const agent = client(router);

      for (const [path, id] of [
        ['/admin/5', '5'],
        ['/%61dmin/5', '5'],
        ['/%61dmin/%2541', '%41'],
        ['/admin/%2541', '%41']
      ]) {
        seen.length = 0;
        await agent
          .get(path)
          .set('Connection', 'close')
          .expect(200, { section: 'admin', id });
        assert.deepStrictEqual(seen, [{ id }], path);
      }
    });

    it('keeps decoded parameters when skipping an unrelated child router', async () => {
      const childCalls = { count: 0 };
      const child = new Router();
      child.use(guard(childCalls));

      const seen: Array<Record<string, string>> = [];
      const parent = new Router();
      parent.use('/other', child.routes());
      parent.use('/admin/:id', (ctx, next) => {
        seen.push({ ...ctx.params });
        return next();
      });
      parent.get('/:section/:id', (ctx) => {
        ctx.body = ctx.params;
      });

      await client(parent)
        .get('/%61dmin/5')
        .expect(200, { section: 'admin', id: '5' });
      assert.deepStrictEqual(seen, [{ id: '5' }]);
      assert.strictEqual(childCalls.count, 0);
    });

    it('with a parameter, for an encoded slash in the parameter', async () => {
      const calls = { count: 0 };
      const router = new Router();
      router.use('/:tenant/a@b', guard(calls));
      router.use('/café/:id/edit', guard(calls));
      router.get('/:tenant/:page', (ctx) => {
        ctx.body = ctx.params;
      });
      router.get('/:a/:b/:c', (ctx) => {
        ctx.body = ctx.params;
      });
      const agent = client(router);

      for (const path of [
        '/t/a%40b',
        '/t%2Fx/a%40b',
        '/caf%C3%A9/1%2F2/edit',
        '/caf%c3%a9/1/edit'
      ]) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }
    });

    it('for a percent-encoded path that a route decodes', async () => {
      const calls = { count: 0 };
      const router = new Router();
      router.use('/admin', guard(calls));
      router.get('/:section/:page', (ctx) => {
        ctx.body = ctx.params;
      });
      router.get('/:page', (ctx) => {
        ctx.body = ctx.params;
      });
      const agent = client(router);

      for (const path of [
        '/admin/x',
        '/%61dmin/x',
        '/%41DMIN/x',
        '/adm%69n/x%ZZ',
        '/admin%2Fx'
      ]) {
        calls.count = 0;
        await agent.get(path).set('Connection', 'close').expect(denied);
        assert.strictEqual(calls.count, 1, path);
      }

      calls.count = 0;
      await agent
        .get('/%2561dmin/x')
        .set('Connection', 'close')
        .expect(200, { section: '%61dmin', page: 'x' });
      assert.strictEqual(calls.count, 0);
    });
  });

  describe('the host of a nested router', () => {
    it('is the only host its routes are served for', async () => {
      const admin = new Router({ host: 'admin.example.com' });
      admin.get('/panel', (ctx) => {
        ctx.body = 'panel';
      });
      const inner = new Router({ host: /^admin\./g });
      inner.get('/inner', (ctx) => {
        ctx.body = 'inner';
      });
      admin.use(inner.routes());
      const parent = new Router();
      parent.use('/n', admin.routes());
      parent.get('/open', (ctx) => {
        ctx.body = 'open';
      });
      const agent = client(parent);

      for (let index = 0; index < 2; index++) {
        for (const path of ['/n/panel', '/n/inner']) {
          await agent
            .get(path)
            .set('Connection', 'close')
            .set('Host', 'admin.example.com')
            .expect(200);
          await agent
            .get(path)
            .set('Connection', 'close')
            .set('Host', 'www.example.com')
            .expect(404);
        }
      }

      await agent
        .get('/open')
        .set('Connection', 'close')
        .set('Host', 'www.example.com')
        .expect(200, 'open');
    });

    it('a RegExp host with the g flag matches every request', async () => {
      const router = new Router({ host: /^admin\./g });
      router.get('/panel', (ctx) => {
        ctx.body = 'panel';
      });
      const agent = client(router);

      for (let index = 0; index < 3; index++) {
        await agent
          .get('/panel')
          .set('Connection', 'close')
          .set('Host', 'admin.example.com')
          .expect(200, 'panel');
      }
    });
  });

  function itemsRouter(prefix?: string) {
    const router = new Router({ prefix });
    router.use(async (ctx, next) => {
      ctx.state.prefix = ctx.params;
      await next();
    });
    router.get('/items/:item', (ctx) => {
      const { prefix } = ctx.state;
      const { item } = ctx.params;
      ctx.body = { prefix, item };
    });
    return router;
  }

  it('validates only parameters still declared after replacing the prefix', async () => {
    const validate = createParameterValidationMiddleware('version', /^v\d+$/);
    const router = itemsRouter('/api{/:version}').param('version', validate);
    router.get('/posts{/:version}', (ctx) => {
      ctx.body = 'posts';
    });
    const agent = client(router);

    router.prefix('/v2');
    await agent.get('/v2/items/7').expect(200);
    await agent.get('/v2/posts').expect(400);
    await agent.get('/v2/posts/v1').expect(200, 'posts');

    router.prefix('/api{/:version}');
    await agent.get('/api/items/7').expect(400);
    await agent.get('/api/v1/items/7').expect(200);
  });

  describe('optional prefix parameters', () => {
    const omitted = {};
    const unversioned = { prefix: omitted, item: '7' };
    const version = createParameterValidationMiddleware('version', /^v\d+$/);

    it('validates the version once even when omitted', async ({ mock }) => {
      const router = itemsRouter('/api{/:version}');
      const validate = mock.fn(version);
      router.param('version', validate);
      const agent = client(router);

      await agent.get('/api/items/7').expect(400);
      const prefix = { version: 'v1' };
      await agent.get('/api/v1/items/7').expect(200, { prefix, item: '7' });
      await agent.get('/api/wrong/items/7').expect(400);
      const values = validate.mock.calls.map((call) => call.arguments[0]);
      assert.deepStrictEqual(values, [undefined, 'v1', 'wrong']);
    });

    it('ignores a version captured only by the parent', async ({ mock }) => {
      const child = itemsRouter('/api{/:version}');
      const record = mock.fn();
      child.param('version', async (value, _ctx, next) => {
        record(value);
        await next();
      });
      const parent = new Router();
      parent.use('/:service/:version', (_ctx, next) => next());
      parent.use(child.routes());

      const agent = client(parent);
      const prefix = { service: 'api' };
      await agent.get('/api/items/7').expect(200, { prefix, item: '7' });
      assert.deepStrictEqual(record.mock.calls[0].arguments, [undefined]);
    });

    it('separates an optional mount parameter from a route with the same name', async () => {
      const child = itemsRouter();
      const parent = new Router().use('/api{/:item}', child.routes());
      const agent = client(parent);
      const prefix = { item: 'v1' };
      await agent.get('/api/items/7').expect(200, unversioned);
      await agent.get('/api/v1/items/7').expect(200, { prefix, item: '7' });
    });
  });

  describe('prefix parameters', () => {
    it('keep the value of the prefix when the route uses the name again', async () => {
      const seen: Array<Record<string, string>> = [];
      const router = new Router({ prefix: '/users/:id' });
      router.use((ctx, next) => {
        seen.push({ ...ctx.params });
        return next();
      });
      router.get('/posts/:id', (ctx) => {
        ctx.body = ctx.params;
      });

      await client(router)
        .get('/users/5/posts/9')
        .set('Connection', 'close')
        .expect(200, { id: '9' });
      assert.deepStrictEqual(seen, [{ id: '5' }]);
    });

    it('are read as the route reads them from a percent-encoded path', async () => {
      const seen: Array<Record<string, string>> = [];
      const router = new Router();
      router.use('/u/:name', (ctx, next) => {
        seen.push({ ...ctx.params });
        return next();
      });
      router.get('/:kind/:name', (ctx) => {
        ctx.body = ctx.params;
      });

      await client(router)
        .get('/%75/a%2Fb')
        .set('Connection', 'close')
        .expect(200, { kind: 'u', name: 'a/b' });
      assert.deepStrictEqual(seen, [{ name: 'a/b' }]);
    });
  });

  describe('RegExp routes with the g or y flag', () => {
    it('match from the start of the path on every request', async () => {
      const router = new Router();
      router.get(/\/reports\/\d+/y, (ctx) => {
        ctx.body = 'report';
      });
      router.get(/^\/files\/(\w+)/g, (ctx) => {
        ctx.body = ctx.captures;
      });
      const agent = client(router);

      for (let index = 0; index < 3; index++) {
        await agent
          .get('/reports/1')
          .set('Connection', 'close')
          .expect(200, 'report');
        await agent.get('/x/reports/1').set('Connection', 'close').expect(404);
        await agent
          .get('/files/a')
          .set('Connection', 'close')
          .expect(200, ['a']);
      }
    });
  });

  it('a router can be mounted in itself', async () => {
    const router = new Router();
    router.get('/users', (ctx) => {
      ctx.body = 'users';
    });
    router.use('/v2', router.routes());
    const agent = client(router);

    assert.deepStrictEqual(
      router.stack.map((layer) => layer.path),
      ['/users', '/v2/users']
    );
    await agent
      .get('/v2/users')
      .set('Connection', 'close')
      .expect(200, 'users');
  });

  it('router.url() does not make a path another host', () => {
    const router = new Router();
    router.get('page', '/:a/:b', () => {});

    assert.strictEqual(
      Router.url('/:a/:b', { a: '', b: 'evil.example' }),
      '/evil.example'
    );
    assert.strictEqual(
      router.url('page', { a: '', b: 'evil.example' }),
      '/evil.example'
    );
    assert.strictEqual(Router.url('/users/:id', { id: 3 }), '/users/3');
    assert.strictEqual(
      Router.url('//cdn.example.com/:file', { file: 'x' }),
      '//cdn.example.com/x'
    );
    assert.strictEqual(Router.url('/{:lang}/docs', {}), '//docs');
    assert.strictEqual(
      Router.url('//cdn.example.com/:file', { file: 'x', unused: '' }),
      '//cdn.example.com/x'
    );
  });

  it('a frozen RegExp path or host is matched without being written to', async () => {
    const router = new Router({ host: Object.freeze(/^127\./) });
    router.use(Object.freeze(/^\/admin/), (ctx) => {
      ctx.status = 401;
    });
    router.get(Object.freeze(/^\/open$/), (ctx) => {
      ctx.body = 'open';
    });
    router.get('/admin/x', (ctx) => {
      ctx.body = 'secret';
    });
    const agent = client(router);

    await agent.get('/open').set('Connection', 'close').expect(200, 'open');
    await agent.get('/ADMIN/x').set('Connection', 'close').expect(401);
  });

  it('validates *rest before middleware', async ({ mock }) => {
    const router = new Router({ prefix: '/api/*rest' });
    const rest = createParameterValidationMiddleware('rest', /^a\/b$/);
    const validate = mock.fn(rest);
    const calls = { count: 0 };
    router.param('rest', validate);
    router.use(guard(calls));
    router.get('/items/:item', (ctx) => {
      ctx.body = ctx.params;
    });
    const agent = client(router);

    await agent.get('/api/wrong/items/7').expect(400);
    assert.strictEqual(calls.count, 0);
    await agent
      .get('/api/a/b/items/7')
      .set('Authorization', 'yes')
      .expect(200, { rest: 'a/b', item: '7' });
    assert.strictEqual(validate.mock.callCount(), 2);
  });

  it('router.param() does not run for the wildcard of pathless middleware', async () => {
    const seen: unknown[] = [];
    const router = new Router();
    router.param('rest', (value, _ctx, next) => {
      seen.push(value);
      return next();
    });
    router.use((_ctx, next) => next());
    router.get('/x', (ctx) => {
      ctx.body = 'x';
    });
    router.prefix('/api{/v1}');

    await client(router).get('/api/x').set('Connection', 'close').expect(200);
    assert.deepStrictEqual(seen, []);
  });

  it('router.stack can still be serialized', () => {
    const child = new Router({ prefix: '/a', host: 'example.com' });
    child.param('id', (_value, _ctx, next) => next());
    child.use((_ctx, next) => next());
    child.get('/:id', () => {});
    const parent = new Router().use(child.routes());

    assert.doesNotThrow(() => JSON.stringify(parent.stack));
  });
});
