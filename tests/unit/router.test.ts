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

type HttpError = Error & {
  status?: number;
  statusCode?: number;
  body?: unknown;
  type?: string;
};

describe('Router', () => {
  it('creates new router with koa app', () => {
    const router = new Router();
    assert.strictEqual(router instanceof Router, true);
  });

  it('should', () => {
    const router = new Router();
    console.info(router.params);
  });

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
      .get('/second-nested-route', (ctx, next) => {
        return next();
      })
      .get('/third-nested-route', (ctx, next) => {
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

  it('router can be accecced with ctx', async () => {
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

  it('does not break when nested-routes use regexp paths', async () => {
    const app = new Koa();
    const parentRouter = new Router();
    const nestedRouter = new Router();

    nestedRouter
      .get(/^\/\w$/i, (ctx, next) => {
        return next();
      })
      .get('/first-nested-route', (ctx, next) => {
        return next();
      })
      .get('/second-nested-route', (ctx, next) => {
        return next();
      });

    parentRouter.use(
      '/parent-route',
      (ctx, next) => {
        return next();
      },
      nestedRouter.routes()
    );

    app.use(parentRouter.routes());
    assert.strictEqual(Boolean(app), true);
  });

  it('exposes middleware factory', async () => {
    const router = new Router();
    assert.strictEqual('routes' in router, true);
    assert.strictEqual(typeof router.routes, 'function');
    const middleware = router.routes();
    assert.strictEqual(Boolean(middleware), true);
    assert.strictEqual(typeof middleware, 'function');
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

  it('matches first to last', async () => {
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

  it('runs multiple controllers when there are multiple matches', async () => {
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

  it("runs only the last match when the 'exclusive' option is enabled", async () => {
    const app = new Koa();
    const router = new Router({ exclusive: true });
    const routeCalls: string[] = [];

    router.use('/users', (ctx, next) => {
      assert.deepStrictEqual(
        [
          ctx.routerPath,
          ctx._matchedRoute,
          ctx.routerName,
          ctx._matchedRouteName
        ],
        ['/users/all', '/users/all', 'users_all', 'users_all']
      );
      if (ctx.get('authorization') === 'scoped') ctx.throw(401);
      return next();
    });
    router
      .use((ctx, next) => {
        const isAuthorized = Boolean(ctx.get('authorization'));
        if (!isAuthorized) ctx.throw(401);
        return next();
      })
      .get('users_single', new RegExp('/users/:id(.*)'), (ctx, next) => {
        ctx.body = { single: true };
        next();
      })
      .get('users_all', '/users/all', (ctx, next) => {
        routeCalls.push(ctx.get('authorization'));
        ctx.body = { ...(ctx.body as object), all: true };
        next();
      });

    const res = await request(
      http.createServer(app.use(router.routes()).callback())
    )
      .get('/users/all')
      .set('authorization', 'allowed')
      .expect(200);

    assert.strictEqual('single' in res.body, false);
    assert.strictEqual('all' in res.body, true);
    await request(app.callback()).get('/users/all').expect(401);
    await request(app.callback())
      .get('/users/all')
      .set('authorization', 'scoped')
      .expect(401);
    assert.deepStrictEqual(routeCalls, ['allowed']);
  });

  describe("exclusive: 'specificity' mode (OpenAPI-compliant route selection)", () => {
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

  it('nests routers with prefixes at root', async () => {
    const app = new Koa();
    const forums = new Router({
      prefix: '/forums'
    });
    const posts = new Router({
      prefix: '/:fid/posts'
    });

    posts
      .get('/', (ctx, next) => {
        ctx.status = 204;
        return next();
      })
      .get('/:pid', (ctx, next) => {
        ctx.body = ctx.params;
        return next();
      });

    forums.use(posts.routes());

    const server = http.createServer(app.use(forums.routes()).callback());

    await request(server).get('/forums/1/posts').expect(204);
    await request(server).get('/forums/1').expect(404);
    const res = await request(server).get('/forums/1/posts/2').expect(200);

    assert.strictEqual(res.body.fid, '1');
    assert.strictEqual(res.body.pid, '2');
  });
});

it('nests routers with prefixes at path', async () => {
  const app = new Koa();
  const forums = new Router({
    prefix: '/api'
  });
  const posts = new Router({
    prefix: '/posts'
  });

  posts
    .get('/', (ctx, next) => {
      ctx.status = 204;
      return next();
    })
    .get('/:pid', (ctx, next) => {
      ctx.body = ctx.params;
      return next();
    });

  forums.use('/forums/:fid', posts.routes());

  const server = http.createServer(app.use(forums.routes()).callback());

  await request(server).get('/api/forums/1/posts').expect(204);

  await request(server).get('/api/forums/1').expect(404);

  const res = await request(server).get('/api/forums/1/posts/2').expect(200);

  assert.strictEqual(res.body.fid, '1');
  assert.strictEqual(res.body.pid, '2');
});

it('runs subrouter middleware after parent', async () => {
  const app = new Koa();
  const subrouter = new Router()
    .use((ctx, next) => {
      ctx.msg = 'subrouter';
      return next();
    })
    .get('/', (ctx) => {
      ctx.body = { msg: ctx.msg };
    });
  const router = new Router()
    .use((ctx, next) => {
      ctx.msg = 'router';
      return next();
    })
    .use(subrouter.routes());
  const res = await request(
    http.createServer(app.use(router.routes()).callback())
  )
    .get('/')
    .expect(200);

  assert.strictEqual(res.body.msg, 'subrouter');
});

it('runs parent middleware for subrouter routes', async () => {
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

it('matches corresponding requests', async () => {
  const app = new Koa();
  const router = new Router();
  app.use(router.routes());
  router.get('/:category/:title', (ctx) => {
    assert.strictEqual('params' in ctx, true);
    assert.strictEqual(ctx.params.category, 'programming');
    assert.strictEqual(ctx.params.title, 'how-to-node');
    ctx.status = 204;
  });
  router.post('/:category', (ctx) => {
    assert.strictEqual('params' in ctx, true);
    assert.strictEqual(ctx.params.category, 'programming');
    ctx.status = 204;
  });
  router.put('/:category/not-a-title', (ctx) => {
    assert.strictEqual('params' in ctx, true);
    assert.strictEqual(ctx.params.category, 'programming');
    assert.strictEqual('title' in ctx.params, false);

    ctx.status = 204;
  });
  const server = http.createServer(app.callback());
  await request(server).get('/programming/how-to-node').expect(204);

  await request(server).post('/programming').expect(204);

  await request(server).put('/programming/not-a-title').expect(204);
});

it('matches corresponding requests with optional route parameter', async () => {
  const app = new Koa();
  const router = new Router();
  app.use(router.routes());
  router.get('/resources', (ctx) => {
    assert.strictEqual('params' in ctx, true);
    assert.deepStrictEqual(ctx.params, {});
    ctx.status = 204;
  });
  const id = '10';
  const ext = '.json';
  router.get('/resources/:id{.:ext}', (ctx) => {
    assert.strictEqual('params' in ctx, true);
    assert.strictEqual(ctx.params.id, id);
    if (ctx.params.ext) assert.strictEqual(ctx.params.ext, ext.slice(1));
    ctx.status = 204;
  });
  const server = http.createServer(app.callback());
  await request(server).get('/resources').expect(204);

  await request(server)
    .get('/resources/' + id)
    .expect(204);

  await request(server)
    .get('/resources/' + id + ext)
    .expect(204);
});

it('executes route middleware using `app.context`', async () => {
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

it('does not match after ctx.throw()', async () => {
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

it('supports promises for route middleware', async () => {
  const app = new Koa();
  const router = new Router();
  app.use(router.routes());
  const readVersion = () => {
    return new Promise((resolve, reject) => {
      const packagePath = path.join(__dirname, '../..', 'package.json');
      fs.readFile(packagePath, 'utf8', (err, data) => {
        if (err) return reject(err);
        resolve(JSON.parse(data).version);
      });
    });
  };

  router.get(
    '/',
    (_, next) => {
      return next();
    },
    (ctx) => {
      return readVersion().then(() => {
        ctx.status = 204;
      });
    }
  );
  await request(http.createServer(app.callback())).get('/').expect(204);
});

describe('Router#allowedMethods()', () => {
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

  it('should handle requests to non-existent routes without crashing', async () => {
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

  it('should set Allow header with correct methods for 405 responses', async () => {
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

  it('should return uppercase method names in Allow header', async () => {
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

it('responds with user-provided throwable using the "throw" and "methodNotAllowed" options', async () => {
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
        const notAllowedErr: HttpError = new Error('Custom Not Allowed Error');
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
  await request(http.createServer(app.callback())).search('/users').expect(501);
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

it('responds with user-provided throwable using the "throw" and "notImplemented" options', async () => {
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

it('allowedMethods check if flow (allowedArr.length)', async () => {
  const app = new Koa();
  const router = new Router();
  app.use(router.routes());
  app.use(router.allowedMethods());

  router.get('');

  await request(http.createServer(app.callback())).get('/users').expect(404);
});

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

it('supports custom routing detect path: ctx.routerPath', async () => {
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

it('parameter added to request in ctx', async () => {
  const app = new Koa();
  const router = new Router();
  router.get('/echo/:saying', (ctx) => {
    try {
      assert.strictEqual(ctx.params.saying, 'helloWorld');
      assert.strictEqual(ctx.request.params.saying, 'helloWorld');
      ctx.body = { echo: ctx.params.saying };
    } catch (err) {
      ctx.status = 500;
      ctx.body = (err as Error).message;
    }
  });
  app.use(router.routes());
  const res = await request(http.createServer(app.callback()))
    .get('/echo/helloWorld')
    .expect(200);

  assert.deepStrictEqual(res.body, { echo: 'helloWorld' });
});

it('two routes with the same path', async () => {
  const app = new Koa();
  const router1 = new Router();
  const router2 = new Router();
  router1.get('/echo/:saying', (ctx, next) => {
    try {
      assert.strictEqual(ctx.params.saying, 'helloWorld');
      assert.strictEqual(ctx.request.params.saying, 'helloWorld');
      next();
    } catch (err) {
      ctx.status = 500;
      ctx.body = (err as Error).message;
    }
  });
  router2.get('/echo/:saying', (ctx) => {
    try {
      assert.strictEqual(ctx.params.saying, 'helloWorld');
      assert.strictEqual(ctx.request.params.saying, 'helloWorld');
      ctx.body = { echo: ctx.params.saying };
    } catch (err) {
      ctx.status = 500;
      ctx.body = (err as Error).message;
    }
  });
  app.use(router1.routes());
  app.use(router2.routes());
  const res = await request(http.createServer(app.callback()))
    .get('/echo/helloWorld')
    .expect(200);

  assert.deepStrictEqual(res.body, { echo: 'helloWorld' });
});

it('parameter added to request in ctx with sub router', async () => {
  const app = new Koa();
  const router = new Router();
  const subrouter = new Router();

  router.use((ctx, next) => {
    ctx.foo = 'boo';
    return next();
  });

  subrouter.get('/:saying', (ctx) => {
    try {
      assert.strictEqual(ctx.params.saying, 'helloWorld');
      assert.strictEqual(ctx.request.params.saying, 'helloWorld');
      ctx.body = { echo: ctx.params.saying };
    } catch (err) {
      ctx.status = 500;
      ctx.body = (err as Error).message;
    }
  });

  router.use('/echo', subrouter.routes());
  app.use(router.routes());
  const res = await request(http.createServer(app.callback()))
    .get('/echo/helloWorld')
    .expect(200);

  assert.deepStrictEqual(res.body, { echo: 'helloWorld' });
});

describe('Router#[verb]()', () => {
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

  it('registers route with with a given name and regexp path', () => {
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
    router.get(['/one', '/two'], (ctx, next) => {
      return next();
    });
    assert.strictEqual(router.stack.length, 2);
    assert.strictEqual(router.stack[0].path, '/one');
    assert.strictEqual(router.stack[1].path, '/two');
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

  it('correctly returns an error when not passed a path for verb-specific registration (gh-147)', () => {
    const router = new Router();
    for (const el of methods) {
      try {
        (router as unknown as Record<string, Function>)[el](() => {});
      } catch (err) {
        assert.strictEqual(
          (err as Error).message,
          `You have to provide a path when adding a ${el} handler`
        );
      }
    }
  });

  it('correctly returns an error when not passed a path for "all" registration (gh-147)', () => {
    const router = new Router();
    try {
      // @ts-expect-error - testing invalid call without path
      router.all(() => {});
    } catch (err) {
      assert.strictEqual(
        (err as Error).message,
        'You have to provide a path when adding an all handler'
      );
    }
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

describe('Router#use()', () => {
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
});

it('without path, does not set params.0 to the matched path - gh-247', async () => {
  const app = new Koa();
  const router = new Router();

  router.use((ctx, next) => {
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

it('does not add an erroneous (.*) to unprefiexed nested routers - gh-369 gh-410', async () => {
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

it('assigns middleware to array of paths with function middleware and router need to nest. - gh-22', async () => {
  const app = new Koa();
  const base = new Router({ prefix: '/api' });
  const nested = new Router({ prefix: '/qux' });
  const pathList = ['/foo', '/bar'];

  nested.get('/baz', (ctx) => {
    ctx.body = {
      foo: ctx.foo,
      bar: ctx.bar,
      baz: 'baz'
    };
  });

  base.use(
    pathList,
    (ctx, next) => {
      ctx.foo = 'foo';
      ctx.bar = 'bar';

      return next();
    },
    nested.routes()
  );

  app.use(base.routes());

  await Promise.all(
    pathList.map((pathname) =>
      request(http.createServer(app.callback()))
        .get(`/api${pathname}/qux/baz`)
        .expect(200)
    )
  ).then((resList) => {
    for (const res of resList) {
      assert.deepStrictEqual(res.body, { foo: 'foo', bar: 'bar', baz: 'baz' });
    }
  });
});

it('middleware with "/" in path array does not match all routes (gh-46)', async () => {
  const app = new Koa();
  const router = new Router({ prefix: '/account' });
  let middlewareCalled = false;

  router.use(['/signout', '/', '/update'], async (ctx, next) => {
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
  await request(http.createServer(app.callback())).get('/account/').expect(200);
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
  ajaxRouter.use(async (ctx, next) => {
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

it('uses a same router middleware at given paths continuously - ZijianHe/koa-router#gh-244 gh-18', async () => {
  const app = new Koa();
  const base = new Router({ prefix: '/api' });
  const nested = new Router({ prefix: '/qux' });

  nested.get('/baz', (ctx) => {
    ctx.body = {
      foo: ctx.foo,
      bar: ctx.bar,
      baz: 'baz'
    };
  });

  base
    .use(
      '/foo',
      (ctx, next) => {
        ctx.foo = 'foo';
        ctx.bar = 'bar';

        return next();
      },
      nested.routes()
    )
    .use(
      '/bar',
      (ctx, next) => {
        ctx.foo = 'foo';
        ctx.bar = 'bar';

        return next();
      },
      nested.routes()
    );

  app.use(base.routes());

  await Promise.all(
    ['/foo', '/bar'].map((pathname) =>
      request(http.createServer(app.callback()))
        .get(`/api${pathname}/qux/baz`)
        .expect(200)
    )
  ).then((resList) => {
    for (const res of resList) {
      assert.deepStrictEqual(res.body, { foo: 'foo', bar: 'bar', baz: 'baz' });
    }
  });
});

it('should throw error when called without any middleware functions', () => {
  const router = new Router();

  assert.throws(() => {
    router.use('/path');
  }, /You must provide at least one middleware function/);
});

it('should throw error when called with only path array and no middleware', () => {
  const router = new Router();

  assert.throws(() => {
    router.use(['/path1', '/path2']);
  }, /You must provide at least one middleware function/);
});

it('should not share middleware stack between original and nested router layers', () => {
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

it('should not share methods array between original and nested router layers', () => {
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

it('should not share opts between original and nested router layers', () => {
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

it('should accept valid string arrays as multiple paths', async () => {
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

describe('Router#register()', () => {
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

describe('Router#redirect()', () => {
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
});

it('redirects using symbols as route names', async () => {
  const app = new Koa();
  const router = new Router();
  app.use(router.routes());
  const homeSymbol = Symbol('home');
  const signUpFormSymbol = Symbol('sign-up-form');
  // @ts-expect-error - testing symbol as route name
  router.get(homeSymbol, '/', () => {});
  // @ts-expect-error - testing symbol as route name
  router.get(signUpFormSymbol, '/sign-up-form', () => {});
  router.redirect(homeSymbol, signUpFormSymbol);
  const res = await request(http.createServer(app.callback()))
    .post('/')
    .expect(301);
  assert.strictEqual(res.header.location, '/sign-up-form');
});

it('throws an error if no route is found for name', () => {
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

describe('Router#route()', () => {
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
    // @ts-expect-error - testing symbol as route name
    const subrouter = new Router().get(childSymbol, '/hello', (ctx) => {
      ctx.body = { hello: 'world' };
    });
    const router = new Router().use(subrouter.routes());
    // @ts-expect-error - testing symbol as route name
    const route = router.route(childSymbol);
    assert.strictEqual(route && route.name, childSymbol);
  });

  it('returns false if no name matches', () => {
    const router = new Router();
    router.get('books', '/books', (ctx) => {
      ctx.status = 204;
    });
    // @ts-expect-error - testing symbol as route name
    router.get(Symbol('Picard'), '/enterprise', (ctx) => {
      ctx.status = 204;
    });
    assert.strictEqual(Boolean(router.route('Picard')), false);
    // @ts-expect-error - testing symbol as route name
    assert.strictEqual(Boolean(router.route(Symbol('books'))), false);
  });
});

describe('Router#url()', () => {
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

  it('generates URL for given route name with params and query params', () => {
    const router = new Router();
    const query = { page: 3, limit: 10 };

    router.get('books', '/books/:category/:id', (ctx) => {
      ctx.status = 204;
    });
    let url = router.url('books', 'programming', 4, { query });
    assert.strictEqual(url, '/books/programming/4?page=3&limit=10');
    url = router.url('books', { category: 'programming', id: 4 }, { query });
    assert.strictEqual(url, '/books/programming/4?page=3&limit=10');
    url = router.url(
      'books',
      { category: 'programming', id: 4 },
      { query: 'page=3&limit=10' }
    );
    assert.strictEqual(url, '/books/programming/4?page=3&limit=10');
  });

  it('generates URL for given route name without params and query params', () => {
    let url;
    const router = new Router();
    router.get('books', '/books', (ctx) => {
      ctx.status = 204;
    });
    url = router.url('books');
    assert.strictEqual(url, '/books');
    url = router.url('books');
    assert.strictEqual(url, '/books');
    url = router.url('books');
    assert.strictEqual(url, '/books');
    url = router.url('books', {}, { query: { page: 3, limit: 10 } });
    assert.strictEqual(url, '/books?page=3&limit=10');
    url = router.url('books', {}, { query: 'page=3&limit=10' });
    assert.strictEqual(url, '/books?page=3&limit=10');
  });

  it('generates URL for given route name without params and query params', () => {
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
    // @ts-expect-error - testing symbol as route name
    router.get(Symbol('Picard'), '/enterprise', (ctx) => {
      ctx.status = 204;
    });

    assert.strictEqual(router.url('Picard') instanceof Error, true);
    // @ts-expect-error - testing symbol as route name
    assert.strictEqual(router.url(Symbol('books')) instanceof Error, true);
  });

  it('escapes using encodeURIComponent()', () => {
    const url = Router.url('/:category/:title', {
      category: 'programming',
      title: 'how to node & js/ts'
    });
    assert.strictEqual(url, '/programming/how%20to%20node%20%26%20js%2Fts');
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

describe('Router#param()', () => {
  it('passes undefined to the handler when an optional route parameter is absent', async () => {
    const router = new Router();
    router.param('id', async (id, ctx, next) => {
      if (id === undefined) ctx.throw(404, 'User not found');
      await next();
    });
    router.get('/users{/:id}', (ctx) => {
      ctx.body = 'user';
    });

    const app = new Koa().use(router.routes());
    const agent = request(app.callback());
    await agent.get('/users').expect(404, 'User not found');
    await agent.get('/users/1').expect(200, 'user');
  });

  it('ignores inherited values whether the route or handler is registered first', async () => {
    const router = new Router();
    const capture: RouterParameterMiddleware = async (value, ctx, next) => {
      ctx.state.value = value === undefined ? 'missing' : value;
      await next();
    };
    const respond: RouterMiddleware = (ctx) => {
      ctx.body = ctx.state.value;
    };
    router.get('/users{/:toString}', respond);
    router.param('toString', capture);
    router.param('constructor', capture);
    router.get('/items{/:constructor}', respond);

    const app = new Koa().use(router.routes());
    const agent = request(app.callback());
    await agent.get('/users').expect(200, 'missing');
    await agent.get('/users/alice').expect(200, 'alice');
    await agent.get('/items').expect(200, 'missing');
    await agent.get('/items/book').expect(200, 'book');
  });

  it('handles __proto__ as an optional parameter in either registration order', async () => {
    const router = new Router();
    const respond: RouterMiddleware = (ctx) => {
      ctx.body = ctx.state.value;
    };
    router.get('/before{/:__proto__}', respond);
    router.param('__proto__', async (value, ctx, next) => {
      assert.strictEqual(Object.getPrototypeOf(ctx.params), Object.prototype);
      ctx.state.value = value ?? 'missing';
      await next();
    });
    router.get('/after{/:__proto__}', respond);

    const agent = request(new Koa().use(router.routes()).callback());
    await agent.get('/before').expect(200, 'missing');
    await agent.get('/before/a%20b').expect(200, 'a b');
    await agent.get('/after').expect(200, 'missing');
    await agent.get('/after/book').expect(200, 'book');
    assert.strictEqual(Object.getPrototypeOf(router.params), Object.prototype);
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
      .param('id', (id, ctx, next) => {
        calls.push('param1');
        ctx.state.param1 = true;
        return next();
      })
      .param('id', (id, ctx, next) => {
        calls.push('param2');
        ctx.state.param2 = true;
        return next();
      })
      .param('id', (id, ctx, next) => {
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
      .param('id', (id, ctx, next) => {
        calls.push('param1');
        return next();
      })
      .get('/:id', (ctx, next) => {
        calls.push('get1');
        return next();
      })
      .param('id', (id, ctx, next) => {
        calls.push('param2');
        return next();
      })
      .get('/:id', (ctx) => {
        calls.push('get2');
        ctx.body = { calls: [...calls] };
      });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/test')
      .expect(200);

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

  it('reloads state when a previous id returns on a later route', async () => {
    const router = new Router();
    const pass: RouterMiddleware = (_ctx, next) => next();
    router.param('id', async (id, ctx, next) => {
      ctx.state.id = id;
      await next();
    });
    router.get('/:id/b', pass);
    router.get('/a/:id', pass);
    router.get('/:id/b', (ctx) => {
      ctx.body = ctx.state.id;
    });

    const app = new Koa().use(router.routes());
    await request(app.callback()).get('/a/b').expect(200, 'a');
  });

  it('reuses the author when a reviewer is omitted', async ({ mock }) => {
    const router = new Router();
    const pass: RouterMiddleware = (_ctx, next) => next();
    const loadAuthor = mock.fn((id: string | undefined) => ({ id }));
    router.param('author', async (id, ctx, next) => {
      ctx.state.author = loadAuthor(id);
      await next();
    });
    router.param('reviewer', async (id, ctx, next) => {
      ctx.state.reviewer = id === undefined ? null : { id };
      await next();
    });
    router.use('/authors/:author', pass);
    router.get('/authors/:author{/reviewers/:reviewer}', pass);
    router.get('/authors/:author', (ctx) => {
      const { author, reviewer } = ctx.state;
      ctx.body = { author, reviewer };
    });

    const app = new Koa().use(router.routes());
    const author = { id: '42' };
    const expected = { author, reviewer: null };
    await request(app.callback()).get('/authors/42').expect(200, expected);
    assert.strictEqual(loadAuthor.mock.callCount(), 1);
  });

  it('skips only consecutive omissions of an id', async ({ mock }) => {
    const router = new Router();
    const capture = mock.fn<(id: string | undefined) => void>();
    const pass: RouterMiddleware = (_ctx, next) => next();
    router.param('id', async (id, _ctx, next) => {
      capture(id);
      await next();
    });
    router.get('/users/42{/:id}', pass);
    router.get('/users/42{/:id}', pass);
    router.get('/users/:id', pass);
    router.get('/users/42{/:id}', (ctx) => {
      ctx.status = 204;
    });

    const app = new Koa().use(router.routes());
    await request(app.callback()).get('/users/42').expect(204);
    const values = capture.mock.calls.map((call) => call.arguments[0]);
    assert.deepStrictEqual(values, [undefined, '42', undefined]);
  });

  it('does not call param handler multiple times with use middleware', async () => {
    const app = new Koa();
    const router = new Router();
    const calls: string[] = [];

    router
      .use('/:id', (ctx, next) => {
        calls.push('use1');
        return next();
      })
      .param('id', (id, ctx, next) => {
        calls.push('param1');
        return next();
      })
      .get('/:id', (ctx) => {
        calls.push('get1');
        ctx.body = { calls: [...calls] };
      });

    app.use(router.routes());

    const res = await request(http.createServer(app.callback()))
      .get('/test')
      .expect(200);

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
        .use('/:id', (ctx, next) => next())
        .get('/groups/:id', (ctx) => {
          ctx.body = ctx.state.id;
        });
      const scopedApp = new Koa().use(scopedRouter.routes());
      await request(scopedApp.callback()).get('/groups/42').expect(200, '42');
      assert.deepStrictEqual(parameterCalls, ['groups', '42']);
    }

    const sharedCalls: Array<string | undefined> = [];
    const sharedHandler: RouterParameterMiddleware = (value, ctx, next) => {
      sharedCalls.push(value);
      return next();
    };
    router
      .param('first', sharedHandler)
      .param('second', sharedHandler)
      .use('/shared/:first/:second', (ctx, next) => next())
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

    const firstParamHandler: RouterParameterMiddleware = (id, ctx, next) => {
      calls.push('param1');
      ctx.state.param1 = true;
      return next();
    };
    Object.defineProperty(router.params, 'id', {
      value: firstParamHandler,
      enumerable: true,
      writable: true,
      configurable: false
    });

    router.param('id', (id, ctx, next) => {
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

    router.param('id', (id, ctx, next) => {
      callOrder.push(`param-id:${id}`);
      return next();
    });

    router.param('subId', (subId, ctx, next) => {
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

    router.param('c', (val, ctx, next) => {
      callOrder.push(`c:${val}`);
      return next();
    });

    router.param('a', (val, ctx, next) => {
      callOrder.push(`a:${val}`);
      return next();
    });

    router.param('b', (val, ctx, next) => {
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

describe('Router#opts', () => {
  it('responds with 200', async () => {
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

  it('should allow setting a prefix', async () => {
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

  it('responds with 404 when has a trailing slash', async () => {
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
});

describe('use middleware with opts', () => {
  it('responds with 200', async () => {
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

  it('responds with 404 when has a trailing slash', async () => {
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
});

describe('router.routes()', () => {
  it('should return composed middleware', async () => {
    const app = new Koa();
    const router = new Router();
    let middlewareCount = 0;

    router.use(
      (ctx, next) => {
        middlewareCount++;
        return next();
      },
      ((ctx, next) => {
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

  it('sets correct `_matchedRouteName` with nested routers and middleware (gh-105)', async () => {
    const app = new Koa();
    const router = new Router();
    const nestedRouter = new Router();

    router.get('main#info', '/info', (ctx) => {
      assert.strictEqual(ctx._matchedRouteName, 'main#info');
      ctx.body = { route: 'main' };
    });

    nestedRouter.get('nested#updates', '/updates', (ctx) => {
      assert.strictEqual(ctx._matchedRouteName, 'nested#updates');
      ctx.body = { route: 'nested' };
    });

    router.use('/v1/api', nestedRouter.routes());
    app.use(router.routes());

    await request(http.createServer(app.callback()))
      .get('/v1/api/updates')
      .expect(200);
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

  it('places a `_matchedRoute` value on the context for current route', async () => {
    const app = new Koa();
    const router = new Router();

    router.get('/users/list', (ctx) => {
      assert(ctx._matchedRoute, '/users/list');
      ctx.status = 200;
    });
    router.get('/users/:id', (ctx) => {
      assert.strictEqual(ctx._matchedRoute, '/users/:id');
      ctx.status = 200;
    });

    await request(http.createServer(app.use(router.routes()).callback()))
      .get('/users/list')
      .expect(200);
  });
});

describe('If no HEAD method, default to GET', () => {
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

describe('Router#prefix', () => {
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

      router.use((ctx, next) => {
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

describe('Static Router#url()', () => {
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

  it('generates route URL with params and query params', async () => {
    const query = { page: 3, limit: 10 };
    let url = Router.url('/books/:category/:id', 'programming', 4, { query });
    assert.strictEqual(url, '/books/programming/4?page=3&limit=10');
    url = Router.url(
      '/books/:category/:id',
      { category: 'programming', id: 4 },
      { query }
    );
    assert.strictEqual(url, '/books/programming/4?page=3&limit=10');
    url = Router.url(
      '/books/:category/:id',
      { category: 'programming', id: 4 },
      { query: 'page=3&limit=10' }
    );
    assert.strictEqual(url, '/books/programming/4?page=3&limit=10');
  });

  it('generates router URL without params and with with query params', async () => {
    const url = Router.url('/category', {
      query: { page: 3, limit: 10 }
    });
    assert.strictEqual(url, '/category?page=3&limit=10');
  });
});

describe('Support host', () => {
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

describe('Less Common HTTP Methods', () => {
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

  it('should support CONNECT method', async () => {
    const app = new Koa();
    const router = new Router({
      methods: ['GET', 'CONNECT'] as const
    });

    router.connect('/proxy/:host', async (ctx) => {
      ctx.body = {
        host: ctx.params.host,
        message: 'Connection established',
        method: 'CONNECT'
      };
    });

    app.use(router.routes());
    app.use(router.allowedMethods());

    assert.strictEqual(typeof router.connect, 'function');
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
  it('should limit router to specified methods only', async () => {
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

    const res2 = await request(http.createServer(app.callback()))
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

describe('RouterOptions: strict (comprehensive)', () => {
  it('should require trailing slash when strict is true', async () => {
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

  it('should allow trailing slash when strict is false', async () => {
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

  describe('middleware prefix matching', () => {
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

      const accountsRes = await request(server)
        .get('/api/accounts')
        .expect(200);
      assert.strictEqual(accountsRes.body.route, 'accounts');
      assert.strictEqual(accountsRes.body.isAccount, true);

      const userAccountsRes = await request(server)
        .get('/api/users/12345/accounts')
        .expect(200);
      assert.strictEqual(userAccountsRes.body.route, 'user-accounts');
      assert.strictEqual(userAccountsRes.body.isAccount, undefined);
    });
  });

  describe('Not Found Handling', () => {
    describe('ctx.routeMatched property', () => {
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

    describe('not-found event (experimental)', () => {
      it('notfound handler runs when no route matches', async () => {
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

        router.on('not-found', async (ctx, next) => {
          order.push(1);
          await next();
          order.push(4);
        });

        router.on('not-found', async (ctx, next) => {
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

        router.on('not-found', async (ctx, next) => {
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
});

describe('guards are not skipped', () => {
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
    it('preserves mounted guards that copy parameter middleware properties', async () => {
      const calls = { count: 0 };
      const layer = new Layer('/:tenant', ['GET'], []);
      layer.param('tenant', (_id, _ctx, next) => next());
      const check = Object.assign(guard(calls), layer.stack[0]);
      const secret: RouterMiddleware = (ctx) => {
        ctx.body = 'secret';
      };
      const child = new Router();
      child.use(check);
      child.get('/secret', secret);
      child.get(/^\/raw$/, secret);
      const parent = new Router().use('/api/:tenant', child.routes());
      const agent = client(parent);

      await agent.get('/api/acme/secret').expect(denied);
      await agent.get('/raw').expect(denied);
      assert.strictEqual(calls.count, 2);
    });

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
      router.use((ctx, next) => {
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

    function mountLegacyChild(
      check: RouterMiddleware,
      validate: RouterParameterMiddleware
    ) {
      const child = new Router({ prefix: '/api/:tenant' });
      child.param('tenant', validate);
      child.use(check);
      Object.assign(child.stack[0], { isParamMiddleware: undefined });
      const respond: RouterMiddleware = (ctx) => {
        ctx.body = ctx.params;
      };
      child.get(/^\/raw$/, respond);
      child.get('/items', respond);

      const parent = new Router();
      parent.use('/:tenant', (_ctx, next) => next());
      parent.use(child.routes());
      const agent = client(parent);
      return agent;
    }

    for (const metadata of ['none', 'different', 'identical']) {
      it(`runs the legacy guard with ${metadata} metadata and skips the unmatched validator`, async () => {
        const calls = { count: 0 };
        const validate = createParameterValidationMiddleware(
          'tenant',
          /^acme$/
        );
        const check = guard(calls);
        const pass: RouterParameterMiddleware = (_id, _ctx, next) => next();
        const original = metadata === 'identical' ? validate : pass;
        if (metadata !== 'none') {
          Object.assign(check, { param: 'tenant', _originalFn: original });
        }
        const agent = mountLegacyChild(check, validate);
        await agent.get('/raw').expect(denied);
        await agent
          .get('/raw')
          .set('Authorization', 'yes')
          .expect(200, { tenant: 'raw' });
        await agent
          .get('/api/other/items')
          .set('Authorization', 'yes')
          .expect(400);
        assert.strictEqual(calls.count, 2);
      });
    }

    it('runs the same validator in a router called directly by a legacy guard', async () => {
      const inner = new Router();
      const validate: RouterParameterMiddleware = (_id, ctx) => {
        ctx.status = ctx.router === inner ? 403 : 400;
      };
      inner.param('tenant', validate);
      inner.get('/:tenant', (ctx) => {
        ctx.status = 204;
      });
      const dispatch = inner.routes();
      const check: RouterMiddleware = (ctx, next) => {
        assert.strictEqual(ctx.params.tenant, 'raw');
        const result = dispatch(ctx, next);
        return result;
      };
      Object.assign(check, { param: 'tenant', _originalFn: validate });
      await mountLegacyChild(check, validate).get('/raw').expect(403);
    });

    it('skips validators for parameters the route ignores', async () => {
      const router = new Router({ ignoreCaptures: true });
      const validate = createParameterValidationMiddleware('id', /^\d+$/);
      const respond: RouterMiddleware = (ctx) => {
        ctx.body = ctx.params;
      };
      router.param('id', validate);
      router.get('/users/:id', respond);
      router.get('/items{/:id}', respond);

      const agent = client(router);
      await agent.get('/users/42').expect(200, {});
      await agent.get('/items').expect(200, {});
    });

    it('still validates an omitted id after an ignored capture', async ({
      mock
    }) => {
      const first = new Router({ ignoreCaptures: true });
      const second = new Router();
      const validate = createParameterValidationMiddleware('id', /^\d+$/);
      const pass = mock.fn<RouterMiddleware>((_ctx, next) => next());
      first.param('id', validate).get('/users/:id', pass);
      second.param('id', validate).get('/users/42{/:id}', (ctx) => {
        ctx.status = 204;
      });

      const agent = client(first, second);
      const missing = 'Missing required parameter "id" in route params';
      await agent.get('/users/42').expect(400, missing);
      assert.strictEqual(pass.mock.callCount(), 1);
    });

    it('uses the capture settings of the mounted layer for optional parameters', async () => {
      const child = new Router({ ignoreCaptures: true });
      const path = '/items{/:id}';
      const pass: RouterMiddleware = (_ctx, next) => next();
      child.param('id', async (id, ctx, next) => {
        ctx.state.id = id ?? 'omitted';
        await next();
      });
      child.register(path, [], pass);
      child.get(path, (ctx) => {
        ctx.body = ctx.state.id ?? 'ignored';
      });

      const parent = new Router().use('/api/:tenant', child.routes());
      const mounted = client(parent);
      await mounted.get('/api/acme/items').expect(200, 'omitted');
      await mounted.get('/api/acme/items/42').expect(200, '42');

      const direct = client(child);
      await direct.get('/items').expect(200, 'ignored');
      await direct.get('/items/42').expect(200, 'ignored');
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
      const captures: string[][] = [];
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

  describe('optional prefix validation', () => {
    const validate = createParameterValidationMiddleware('version', /^v\d+$/);

    it('validates the version even when omitted', async () => {
      const router = itemsRouter('/api{/:version}').param('version', validate);
      const agent = client(router);

      const missing = 'Missing required parameter "version" in route params';
      await agent.get('/api/items/7').expect(400, missing);
      const prefix = { version: 'v1' };
      await agent.get('/api/v1/items/7').expect(200, { prefix, item: '7' });
      await agent.get('/api/wrong/items/7').expect(400);
    });

    it('allows a fallback while validating supplied versions', async () => {
      const router = new Router({ prefix: '/api{/:version}' });
      router.param('version', async (version, ctx, next) => {
        if (version === undefined) {
          await next();
          return;
        }
        await validate(version, ctx, next);
      });
      router.get('/items', (ctx) => {
        ctx.body = ctx.params.version ?? 'unversioned';
      });

      const agent = client(router);
      await agent.get('/api/items').expect(200, 'unversioned');
      await agent.get('/api/v1/items').expect(200, 'v1');
      await agent.get('/api/wrong/items').expect(400);
    });
  });

  function legacyItemsRouter() {
    const child = new Router();
    const respond: RouterMiddleware = (ctx) => {
      ctx.body = 'items';
    };
    child.get('/items', Object.assign(respond, { param: 'tenant' }));
    const [layer] = child.stack;
    Object.assign(layer, {
      isParamMiddleware: undefined,
      _createParamMiddleware(name: string, handler: RouterParameterMiddleware) {
        const check: RouterMiddleware = async (ctx, next) => {
          if (!Object.hasOwn(ctx.params, name)) {
            await next();
            return;
          }
          await handler(ctx.params[name], ctx, next);
        };
        return check;
      },
      _insertParamMiddleware(stack: RouterMiddleware[], fn: RouterMiddleware) {
        const index = stack.findIndex((item) => !('param' in item));
        const position = index === -1 ? stack.length : index;
        stack.splice(position, 0, fn);
      }
    });
    return child;
  }

  describe('parent parameters on legacy layers', () => {
    for (const order of ['before', 'after']) {
      it(`enforces parent parameters registered ${order} mounting a legacy layer`, async () => {
        const child = legacyItemsRouter();
        const parent = new Router();
        const validate = createParameterValidationMiddleware(
          'tenant',
          /^acme$/
        );
        if (order === 'before') parent.param('tenant', validate);
        parent.use('/api{/:tenant}', child.routes());
        if (order === 'after') parent.param('tenant', validate);

        const agent = client(parent);
        await agent.get('/api/items').expect(400);
        await agent.get('/api/acme/items').expect(200, 'items');
        await agent.get('/api/other/items').expect(400);
        assert.deepStrictEqual(child.params, {});
      });
    }
  });

  describe('optional prefix parameters on nested routers', () => {
    it('passes undefined once when only the parent captured a version', async () => {
      const child = itemsRouter('/api{/:version}');
      let calls = 0;
      child.param('version', async (value, _ctx, next) => {
        assert.strictEqual(value, undefined);
        calls++;
        await next();
      });
      const parent = new Router();
      parent.use('/:service/:version', async (_ctx, next) => {
        await next();
      });
      parent.use(child.routes());

      const agent = client(parent);
      const prefix = { service: 'api' };
      await agent.get('/api/items/7').expect(200, { prefix, item: '7' });
      assert.strictEqual(calls, 1);
    });

    it('separates an optional mount parameter from a route with the same name', async () => {
      const child = itemsRouter();
      const parent = new Router().use('/api{/:item}', child.routes());
      const agent = client(parent);
      const omitted = {};
      const unversioned = { prefix: omitted, item: '7' };
      const prefix = { item: 'v1' };
      await agent.get('/api/items/7').expect(200, unversioned);
      await agent.get('/api/v1/items/7').expect(200, { prefix, item: '7' });
    });
  });

  it('lets a tenant check deny an omitted prefix parameter', async () => {
    const router = new Router({ prefix: '/api{/:tenant}' });
    router.param('tenant', async (tenant, ctx, next) => {
      if (tenant !== 'acme') ctx.throw(403);
      await next();
    });
    router.get('/data', (ctx) => {
      ctx.body = 'data';
    });

    const agent = client(router);
    await agent.get('/api/data').expect(403);
    await agent.get('/api/acme/data').expect(200, 'data');
  });

  it('lets a path check deny an omitted wildcard', async () => {
    const router = new Router();
    router.param('path', async (path, ctx, next) => {
      if (path === undefined) ctx.throw(403);
      await next();
    });
    router.get('/files{/*path}', (ctx) => {
      ctx.body = 'files';
    });

    const agent = client(router);
    await agent.get('/files').expect(403);
    await agent.get('/files/a/b').expect(200, 'files');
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
