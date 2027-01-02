import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Router, { RouterEvents } from '../../src';
import Layer from '../../src/layer';
import type { LayerOptions, RouterParameterMiddleware } from '../../src/types';
import {
  applyParameterMiddleware,
  compilePath,
  compilePathToRegexp,
  createMountConstraint,
  createParameterValidationMiddleware,
  debug,
  getAllHttpMethods,
  matchesMountConstraints,
  normalizeLayerOptionsToPathToRegexp,
  normalizeParameterMiddleware,
  parsePath,
  replaceMountPrefix,
  resolveEvent,
  RouterEventEmitter,
  safeDecodeURIComponent
} from '../../src/utils';
import {
  ADMIN_MOUNT,
  CATALOG_INSENSITIVE_MOUNT,
  CATALOG_MOUNT,
  ROOT_MOUNT
} from '../utils/constants';

describe('Path matching and URL generation', () => {
  describe('compilePathToRegexp()', () => {
    it('should compile a simple path without parameters', () => {
      const result = compilePathToRegexp('/users');

      assert.strictEqual(result.regexp instanceof RegExp, true);
      assert.strictEqual(result.keys.length, 0);
      assert.strictEqual(result.regexp.test('/users'), true);
      assert.strictEqual(result.regexp.test('/users/123'), false);
    });

    it('should compile a path with single parameter', () => {
      const result = compilePathToRegexp('/users/:id');

      assert.strictEqual(result.regexp instanceof RegExp, true);
      assert.strictEqual(result.keys.length, 1);
      assert.strictEqual(result.keys[0].name, 'id');
      assert.strictEqual(result.regexp.test('/users/123'), true);
      assert.strictEqual(result.regexp.test('/users'), false);
    });

    it('should compile a path with multiple parameters', () => {
      const result = compilePathToRegexp('/users/:userId/posts/:postId');

      assert.strictEqual(result.regexp instanceof RegExp, true);
      assert.strictEqual(result.keys.length, 2);
      assert.strictEqual(result.keys[0].name, 'userId');
      assert.strictEqual(result.keys[1].name, 'postId');
      assert.strictEqual(result.regexp.test('/users/123/posts/456'), true);
    });

    it('should handle case-sensitive option', () => {
      const result1 = compilePathToRegexp('/Users', { sensitive: false });
      const result2 = compilePathToRegexp('/Users', { sensitive: true });

      assert.strictEqual(result1.regexp.test('/users'), true);
      assert.strictEqual(result2.regexp.test('/users'), false);
      assert.strictEqual(result2.regexp.test('/Users'), true);
    });

    it('rejects an extra slash in strict mode', () => {
      const strict = compilePathToRegexp('/users', { strict: true });
      const loose = compilePathToRegexp('/users', { strict: false });

      assert.equal(strict.regexp.test('/users/'), false);
      assert.equal(loose.regexp.test('/users/'), true);
    });

    it('lets trailing override strict in either direction', () => {
      const allow = compilePathToRegexp('/users', {
        strict: true,
        trailing: true
      });
      const reject = compilePathToRegexp('/users', {
        strict: false,
        trailing: false
      });

      assert.equal(allow.regexp.test('/users/'), true);
      assert.equal(reject.regexp.test('/users/'), false);
    });

    it('should handle end option', () => {
      const result1 = compilePathToRegexp('/users', { end: true });
      assert.strictEqual(result1.regexp.test('/users'), true);
      assert.strictEqual(result1.regexp.test('/users/123'), false);

      const result2 = compilePathToRegexp('/users', { end: false });
      assert.strictEqual(result2.regexp.test('/users'), true);
      assert.strictEqual(result2.regexp.test('/users/123'), true);
    });

    it('should remove LayerOptions-specific properties', () => {
      const options: LayerOptions = {
        pathAsRegExp: true,
        ignoreCaptures: true,
        prefix: '/api',
        sensitive: true,
        end: true
      };

      const result = compilePathToRegexp('/users/:id', options);
      assert.strictEqual(result.keys.length, 1);
      assert.strictEqual(result.keys[0].name, 'id');
    });

    it('matches a directory and captures its nested path', () => {
      const { regexp } = compilePathToRegexp('/files{/*path}');

      assert.equal(regexp.test('/files/'), true);
      assert.equal(regexp.exec('/files/css/main.css')?.[1], 'css/main.css');
    });

    it('should handle root path', () => {
      const result = compilePathToRegexp('/');

      assert.strictEqual(result.regexp instanceof RegExp, true);
      assert.strictEqual(result.keys.length, 0);
      assert.strictEqual(result.regexp.test('/'), true);
    });

    it('should handle empty options object', () => {
      const result = compilePathToRegexp('/users/:id', {});

      assert.strictEqual(result.regexp instanceof RegExp, true);
      assert.strictEqual(result.keys.length, 1);
    });
  });

  describe('compilePath()', () => {
    it('should compile a path to a URL generator function', () => {
      const urlGenerator = compilePath('/users/:id');

      assert.strictEqual(typeof urlGenerator, 'function');
      const url = urlGenerator({ id: '123' });
      assert.strictEqual(url, '/users/123');
    });

    it('should handle multiple parameters', () => {
      const urlGenerator = compilePath('/users/:userId/posts/:postId');

      const url = urlGenerator({ userId: '123', postId: '456' });
      assert.strictEqual(url, '/users/123/posts/456');
    });

    it('should handle encode option', () => {
      const urlGenerator = compilePath('/users/:id', {
        encode: encodeURIComponent
      });

      const url = urlGenerator({ id: 'user name' });
      assert.strictEqual(url, '/users/user%20name');
    });

    it('should handle custom encode function', () => {
      const customEncode = (value: string) => value.toUpperCase();
      const urlGenerator = compilePath('/users/:id', { encode: customEncode });

      const url = urlGenerator({ id: 'test' });
      assert.strictEqual(url, '/users/TEST');
    });

    it('should handle paths without parameters', () => {
      const urlGenerator = compilePath('/users');

      const url = urlGenerator();
      assert.strictEqual(url, '/users');
    });

    it('should handle optional parameters', () => {
      const urlGenerator = compilePath('/users{/:id}');

      const url1 = urlGenerator({ id: '123' });
      assert.strictEqual(url1, '/users/123');

      const url2 = urlGenerator({});
      assert.strictEqual(typeof url2, 'string');
      assert.strictEqual(url2, '/users');

      const url3 = urlGenerator();
      assert.strictEqual(typeof url3, 'string');
      assert.strictEqual(url3, '/users');
    });
  });

  describe('parsePath()', () => {
    it('should parse a simple path', () => {
      const result = parsePath('/users');
      const tokens = result.tokens;
      assert.strictEqual(tokens.length > 0, true);
    });

    it('should parse a path with parameters', () => {
      const result = parsePath('/users/:id');
      const tokens = result.tokens;
      assert.strictEqual(tokens.length > 0, true);
      const hasParam = tokens.some(
        (token) => 'name' in token && token.name === 'id'
      );
      assert.strictEqual(hasParam, true);
    });

    it('should parse a path with multiple parameters', () => {
      const result = parsePath('/users/:userId/posts/:postId');
      const tokens = result.tokens;
      assert.strictEqual(tokens.length > 0, true);
      const userIdToken = tokens.find(
        (token) => 'name' in token && token.name === 'userId'
      );
      const postIdToken = tokens.find(
        (token) => 'name' in token && token.name === 'postId'
      );

      assert.strictEqual(userIdToken !== undefined, true);
      assert.strictEqual(postIdToken !== undefined, true);
    });

    it('parses a named wildcard', () => {
      const { tokens } = parsePath('/files/*path');
      assert.deepEqual(tokens[1], { type: 'wildcard', name: 'path' });
    });

    it('should parse root path', () => {
      const result = parsePath('/');
      const tokens = result.tokens;
      assert.strictEqual(tokens.length > 0, true);
    });

    it('should handle options parameter', () => {
      const result = parsePath('/users/:id', {});
      const tokens = result.tokens;
      assert.strictEqual(tokens.length > 0, true);
    });
  });

  describe('normalizeLayerOptionsToPathToRegexp()', () => {
    it('should normalize basic LayerOptions', () => {
      const options: LayerOptions = {
        sensitive: true,
        end: false,
        strict: true
      };

      const normalized = normalizeLayerOptionsToPathToRegexp(options);

      assert.strictEqual(normalized.sensitive, true);
      assert.strictEqual(normalized.end, false);
      assert.strictEqual('strict' in normalized, true);
      assert.strictEqual(normalized.strict, true);
    });

    it('should convert strict to trailing when trailing is not provided', () => {
      const options1: LayerOptions = { strict: true };
      const normalized1 = normalizeLayerOptionsToPathToRegexp(options1);
      assert.strictEqual('strict' in normalized1, true);
      assert.strictEqual(normalized1.strict, true);

      const options2: LayerOptions = { strict: false };
      const normalized2 = normalizeLayerOptionsToPathToRegexp(options2);
      assert.strictEqual('strict' in normalized2, true);
      assert.strictEqual(normalized2.strict, false);
    });

    it('should preserve trailing when both strict and trailing are provided', () => {
      const options: LayerOptions = {
        strict: true,
        trailing: true
      };

      const normalized = normalizeLayerOptionsToPathToRegexp(options);
      assert.strictEqual(normalized.trailing, true);
    });

    it('should remove undefined values', () => {
      const options: LayerOptions = {
        sensitive: undefined,
        end: true,
        strict: undefined
      };

      const normalized = normalizeLayerOptionsToPathToRegexp(options);
      assert.strictEqual('sensitive' in normalized, false);
      assert.strictEqual(normalized.end, true);
      assert.strictEqual('strict' in normalized, false);
    });

    it('should handle empty options object', () => {
      const normalized = normalizeLayerOptionsToPathToRegexp({});

      assert.strictEqual(typeof normalized, 'object');
      assert.strictEqual(Object.keys(normalized).length, 0);
    });

    it('should handle all LayerOptions properties', () => {
      const options: LayerOptions = {
        sensitive: true,
        strict: false,
        trailing: true,
        end: true,
        name: 'test-route',
        prefix: '/api',
        ignoreCaptures: true,
        pathAsRegExp: false
      };

      const normalized = normalizeLayerOptionsToPathToRegexp(options);

      assert.strictEqual(normalized.sensitive, true);
      assert.strictEqual(normalized.trailing, true);
      assert.strictEqual(normalized.end, true);
      assert.strictEqual('name' in normalized, false);
      assert.strictEqual('prefix' in normalized, false);
      assert.strictEqual('ignoreCaptures' in normalized, false);
      assert.strictEqual('pathAsRegExp' in normalized, false);
    });

    it('should handle undefined options', () => {
      const normalized = normalizeLayerOptionsToPathToRegexp(undefined);

      assert.strictEqual(typeof normalized, 'object');
      assert.strictEqual(Object.keys(normalized).length, 0);
    });
  });

  describe('integration tests', () => {
    it('should work together: compilePathToRegexp + compilePath', () => {
      const path = '/users/:id';

      const { regexp, keys } = compilePathToRegexp(path);
      assert.strictEqual(keys.length, 1);

      const urlGenerator = compilePath(path);
      const url = urlGenerator({ id: '123' });

      assert.strictEqual(regexp.test(url), true);
    });

    it('should work together: parsePath + compilePath', () => {
      const path = '/users/:userId/posts/:postId';

      const parseResult = parsePath(path);
      const tokens = parseResult.tokens;
      const paramNames = tokens
        .filter((token) => 'name' in token)
        .map((token) => token.name);

      assert.strictEqual(paramNames.includes('userId'), true);
      assert.strictEqual(paramNames.includes('postId'), true);

      const urlGenerator = compilePath(path);
      const url = urlGenerator({ userId: '123', postId: '456' });

      assert.strictEqual(url, '/users/123/posts/456');
    });

    it('should handle complex path with all options', () => {
      const options: LayerOptions = {
        sensitive: true,
        strict: false,
        end: true
      };

      const path = '/Users/:Id';
      const { regexp, keys } = compilePathToRegexp(path, options);

      assert.strictEqual(keys.length, 1);
      assert.strictEqual(regexp.test('/Users/123'), true);
      assert.strictEqual(regexp.test('/users/123'), false);
    });
  });
});

describe('parameter-match utilities', () => {
  describe('createParameterValidationMiddleware()', () => {
    const uuidPattern =
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

    function createMockContext() {
      return {
        throw(status: number, message: string) {
          const error = new Error(message) as Error & { status?: number };
          error.status = status;
          throw error;
        }
      };
    }

    it('should allow matching values to continue', async () => {
      const middleware = createParameterValidationMiddleware('id', uuidPattern);
      let nextCalled = false;

      await middleware(
        '2f1c1cb6-1a59-4d85-8b3d-69ba09b2aa11',
        createMockContext(),
        async () => {
          nextCalled = true;
        }
      );

      assert.strictEqual(nextCalled, true);
    });

    it('should reject non-matching values with default error', async () => {
      const middleware = createParameterValidationMiddleware('id', uuidPattern);

      await assert.rejects(
        async () => {
          await middleware('not-a-uuid', createMockContext(), async () => {});
        },
        (error: Error & { status?: number }) => {
          assert.strictEqual(error.status, 400);
          assert.ok(
            error.message.includes('Invalid value for parameter "id"'),
            'message should mention parameter'
          );
          return true;
        }
      );
    });

    it('should honor custom status and message', async () => {
      const middleware = createParameterValidationMiddleware(
        'id',
        uuidPattern,
        {
          status: 422,
          message: 'id must be a uuid'
        }
      );

      await assert.rejects(
        async () => {
          await middleware('abc', createMockContext(), async () => {});
        },
        (error: Error & { status?: number }) => {
          assert.strictEqual(error.status, 422);
          assert.strictEqual(error.message, 'id must be a uuid');
          return true;
        }
      );
    });

    it('should reset lastIndex for global patterns', async () => {
      const middleware = createParameterValidationMiddleware('slug', /[a-z]+/g);
      let calls = 0;

      const ctx = createMockContext();

      await middleware('abc', ctx, async () => {
        calls += 1;
      });

      await middleware('def', ctx, async () => {
        calls += 1;
      });

      assert.strictEqual(calls, 2);
    });

    it('should work as inline route middleware (ctx, next)', async () => {
      const middleware = createParameterValidationMiddleware('id', uuidPattern);
      let nextCalled = false;

      await middleware(
        { params: { id: '2f1c1cb6-1a59-4d85-8b3d-69ba09b2aa11' } },
        async () => {
          nextCalled = true;
        }
      );

      assert.strictEqual(nextCalled, true);
    });

    it('should reject when used inline and ctx.params is missing the parameter', async () => {
      const middleware = createParameterValidationMiddleware('id', uuidPattern);

      await assert.rejects(
        async () => {
          await middleware({ params: {} }, async () => {});
        },
        (error: Error & { status?: number }) => {
          assert.strictEqual(error.status, 400);
          assert.ok(
            error.message.includes('Missing required parameter "id"'),
            'message should mention missing parameter'
          );
          return true;
        }
      );
    });

    it('should throw TypeError when pattern is not a RegExp', async () => {
      // @ts-expect-error - intentionally passing invalid pattern
      assert.throws(() => createParameterValidationMiddleware('id', 'abc'), {
        name: 'TypeError',
        message: 'pattern must be a RegExp instance'
      });
    });

    it('should use createError when provided', async () => {
      const customError = new Error('custom') as Error & { status?: number };
      customError.status = 418;

      const middleware = createParameterValidationMiddleware(
        'id',
        uuidPattern,
        {
          createError: () => customError
        }
      );

      await assert.rejects(
        async () => {
          await middleware('not-a-uuid', createMockContext(), async () => {});
        },
        (error: Error & { status?: number }) => {
          assert.strictEqual(error, customError);
          assert.strictEqual(error.status, 418);
          return true;
        }
      );
    });

    it('should set expose on default http error when provided', async () => {
      const middleware = createParameterValidationMiddleware(
        'id',
        uuidPattern,
        {
          expose: false
        }
      );

      await assert.rejects(
        async () => {
          await middleware('not-a-uuid', createMockContext(), async () => {});
        },
        (error: Error & { expose?: boolean }) => {
          assert.strictEqual(error.expose, false);
          return true;
        }
      );
    });

    it('should not mutate caller RegExp (global lastIndex stays unchanged)', async () => {
      const callerPattern = /[a-z]+/g;
      callerPattern.lastIndex = 2;

      const middleware = createParameterValidationMiddleware(
        'slug',
        callerPattern
      );

      await middleware('abc', createMockContext(), async () => {});

      assert.strictEqual(callerPattern.lastIndex, 2);
    });

    it('should reset lastIndex for sticky patterns too', async () => {
      const middleware = createParameterValidationMiddleware('slug', /[a-z]+/y);
      let calls = 0;

      await middleware('abc', createMockContext(), async () => {
        calls += 1;
      });

      await middleware('def', createMockContext(), async () => {
        calls += 1;
      });

      assert.strictEqual(calls, 2);
    });

    it('should reject inline route middleware when params is missing', async () => {
      const middleware = createParameterValidationMiddleware('id', uuidPattern);
      await assert.rejects(
        async () => {
          await middleware({}, async () => {});
        },
        (error: Error & { status?: number }) => {
          assert.strictEqual(error.status, 400);
          assert.ok(
            error.message.includes('Missing required parameter "id"'),
            'message should mention missing parameter'
          );
          return true;
        }
      );
    });

    it('should use options.message for missing param too (single message for both cases)', async () => {
      const middleware = createParameterValidationMiddleware(
        'id',
        uuidPattern,
        {
          message: 'bad id'
        }
      );
      await assert.rejects(
        async () => {
          await middleware({ params: {} }, async () => {});
        },
        (error: Error & { status?: number }) => {
          assert.strictEqual(error.status, 400);
          assert.strictEqual(error.message, 'bad id');
          return true;
        }
      );
    });
  });
});

describe('router-events utilities', () => {
  // -------------------------------------------------------------------------
  // resolveEvent() helper
  // -------------------------------------------------------------------------

  describe('resolveEvent()', () => {
    it('should return a raw string event as-is', () => {
      assert.strictEqual(resolveEvent('not-found'), 'not-found');
    });

    it('should resolve a selector function to the event name', () => {
      assert.strictEqual(
        resolveEvent((events) => events.NotFound),
        'not-found'
      );
    });

    it('should work with RouterEvents constant passed directly', () => {
      assert.strictEqual(resolveEvent(RouterEvents.NotFound), 'not-found');
    });
  });

  // -------------------------------------------------------------------------
  // RouterEventEmitter class
  // -------------------------------------------------------------------------

  describe('RouterEventEmitter', () => {
    describe('register()', () => {
      it('should store a handler so emit() calls it', async () => {
        const emitter = new RouterEventEmitter();
        let called = false;

        emitter.register('not-found', async () => {
          called = true;
        });

        await emitter.emit('not-found', {} as any, () => Promise.resolve());

        assert.strictEqual(called, true);
      });

      it('should store multiple handlers for the same event in order', async () => {
        const emitter = new RouterEventEmitter();
        const order: number[] = [];

        emitter.register('not-found', async (_ctx, next) => {
          order.push(1);
          await next();
        });
        emitter.register('not-found', async () => {
          order.push(2);
        });

        await emitter.emit('not-found', {} as any, () => Promise.resolve());

        assert.deepStrictEqual(order, [1, 2]);
      });

      it('should maintain independent handler storage per emitter instance', async () => {
        const emitter1 = new RouterEventEmitter();
        const emitter2 = new RouterEventEmitter();
        let emitter1Called = false;

        emitter1.register('not-found', async () => {
          emitter1Called = true;
        });

        // Emit on emitter2 — emitter1's handler should NOT run
        await emitter2.emit('not-found', {} as any, () => Promise.resolve());

        assert.strictEqual(emitter1Called, false);

        // Emit on emitter1 — emitter1's handler SHOULD run
        await emitter1.emit('not-found', {} as any, () => Promise.resolve());

        assert.strictEqual(emitter1Called, true);
      });
    });

    describe('emit()', () => {
      it('should call next() directly when no handlers are registered', async () => {
        const emitter = new RouterEventEmitter();
        let nextCalled = false;

        await emitter.emit('not-found', {} as any, async () => {
          nextCalled = true;
        });

        assert.strictEqual(nextCalled, true);
      });

      it('should compose handlers in koa-compose onion order', async () => {
        const emitter = new RouterEventEmitter();
        const order: number[] = [];

        emitter.register('not-found', async (_ctx, next) => {
          order.push(1);
          await next();
          order.push(4);
        });
        emitter.register('not-found', async (_ctx, next) => {
          order.push(2);
          await next();
          order.push(3);
        });

        await emitter.emit('not-found', {} as any, () => Promise.resolve());

        assert.deepStrictEqual(order, [1, 2, 3, 4]);
      });

      it('should pass the context object to every handler', async () => {
        const emitter = new RouterEventEmitter();
        const capturedPaths: string[] = [];

        emitter.register('not-found', async (ctx: any, next) => {
          capturedPaths.push(ctx.path);
          await next();
        });
        emitter.register('not-found', async (ctx: any) => {
          capturedPaths.push(ctx.path);
        });

        await emitter.emit('not-found', { path: '/missing' } as any, () =>
          Promise.resolve()
        );

        assert.deepStrictEqual(capturedPaths, ['/missing', '/missing']);
      });

      it('should allow a handler to call next() to pass control downstream', async () => {
        const emitter = new RouterEventEmitter();
        const order: string[] = [];

        emitter.register('not-found', async (_ctx, next) => {
          order.push('handler');
          await next();
        });

        await emitter.emit('not-found', {} as any, async () => {
          order.push('downstream');
        });

        assert.deepStrictEqual(order, ['handler', 'downstream']);
      });

      it('should not call downstream next() when handler does not call next()', async () => {
        const emitter = new RouterEventEmitter();
        let downstreamCalled = false;

        emitter.register('not-found', async () => {
          // intentionally does NOT call next()
        });

        await emitter.emit('not-found', {} as any, async () => {
          downstreamCalled = true;
        });

        assert.strictEqual(downstreamCalled, false);
      });
    });
  });
});

it('uses the koa-router namespace for DEBUG filtering', () => {
  assert.equal(debug.namespace, 'koa-router');
});

it('decodes UTF-8 escapes and preserves literal plus signs in path parameters', () => {
  assert.equal(safeDecodeURIComponent('caf%C3%A9+a%2Fb'), 'café+a/b');
});

it('returns the entire original parameter when an escape is incomplete', () => {
  assert.equal(safeDecodeURIComponent('a%20b%E2%82'), 'a%20b%E2%82');
});

describe('http-methods utilities', () => {
  describe('getAllHttpMethods()', () => {
    it('should return all HTTP methods in lowercase', () => {
      const methods = getAllHttpMethods();

      assert.strictEqual(Array.isArray(methods), true);
      assert.strictEqual(methods.length > 0, true);

      for (const method of methods) {
        assert.strictEqual(typeof method, 'string');
        assert.strictEqual(
          method,
          method.toLowerCase(),
          `Method ${method} should be lowercase`
        );
      }
    });

    it('should return methods from Node.js http.METHODS', () => {
      const methods = getAllHttpMethods();
      const nodeMethods = http.METHODS.map((m) => m.toLowerCase());

      assert.strictEqual(methods.length, nodeMethods.length);
      assert.deepStrictEqual(methods.sort(), nodeMethods.sort());
    });

    it('should include common HTTP methods', () => {
      const methods = getAllHttpMethods();

      assert.strictEqual(methods.includes('get'), true);
      assert.strictEqual(methods.includes('post'), true);
      assert.strictEqual(methods.includes('put'), true);
      assert.strictEqual(methods.includes('patch'), true);
      assert.strictEqual(methods.includes('delete'), true);
      assert.strictEqual(methods.includes('head'), true);
      assert.strictEqual(methods.includes('options'), true);
    });

    it('should include less common HTTP methods', () => {
      const methods = getAllHttpMethods();

      assert.strictEqual(methods.includes('connect'), true);
      assert.strictEqual(methods.includes('trace'), true);
      assert.strictEqual(methods.includes('purge'), true);
      assert.strictEqual(methods.includes('copy'), true);
    });
  });
});

describe('parameter-helpers utilities', () => {
  describe('normalizeParameterMiddleware()', () => {
    it('should return empty array for undefined', () => {
      const result = normalizeParameterMiddleware(undefined);
      assert.deepStrictEqual(result, []);
    });

    it('should return array for single middleware function', () => {
      const middleware: RouterParameterMiddleware = async (
        _value,
        _ctx,
        next
      ) => {
        return next();
      };

      const result = normalizeParameterMiddleware(middleware);
      assert.strictEqual(Array.isArray(result), true);
      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0], middleware);
    });

    it('should return array as-is for array input', () => {
      const middleware1: RouterParameterMiddleware = async (
        _value,
        _ctx,
        next
      ) => {
        return next();
      };
      const middleware2: RouterParameterMiddleware = async (
        _value,
        _ctx,
        next
      ) => {
        return next();
      };
      const middlewareArray = [middleware1, middleware2];

      const result = normalizeParameterMiddleware(middlewareArray);
      assert.strictEqual(Array.isArray(result), true);
      assert.strictEqual(result.length, 2);
      assert.deepStrictEqual(result, middlewareArray);
    });

    it('should handle empty array', () => {
      const result = normalizeParameterMiddleware([]);
      assert.deepStrictEqual(result, []);
    });

    it('should handle single item array', () => {
      const middleware: RouterParameterMiddleware = async (
        _value,
        _ctx,
        next
      ) => {
        return next();
      };
      const result = normalizeParameterMiddleware([middleware]);
      assert.strictEqual(result.length, 1);
      assert.strictEqual(result[0], middleware);
    });
  });

  describe('router parameter registration', () => {
    it('stores a single handler on the router', () => {
      const handler = () => {};
      const router = new Router().param('id', handler);
      assert.deepStrictEqual(router.params.id, [handler]);
    });

    it('preserves registration order for multiple handlers on the same name', () => {
      const first = () => {};
      const second = () => {};
      const router = new Router().param('id', first).param('id', second);
      assert.deepStrictEqual(router.params.id, [first, second]);
    });
  });

  describe('applyParameterMiddleware()', () => {
    it('applies one handler before the route middleware', () => {
      const handler = () => {};
      const middleware = () => {};
      const layer = new Layer('/:id', ['GET'], handler);
      applyParameterMiddleware(layer, { id: middleware });
      assert.strictEqual(layer.stack[0]._originalFn, middleware);
      assert.strictEqual(layer.stack[1], handler);
    });

    it('ignores an undefined handler at runtime', () => {
      const handler = () => {};
      const layer = new Layer('/:id', ['GET'], handler);
      // @ts-expect-error JavaScript callers can supply undefined.
      applyParameterMiddleware(layer, { id: undefined });
      assert.deepStrictEqual(layer.stack, [handler]);
    });

    it('preserves multiple handlers for one parameter', () => {
      const first = () => {};
      const second = () => {};
      const layer = new Layer('/:id', ['GET'], () => {});
      applyParameterMiddleware(layer, { id: [first, second] });
      assert.strictEqual(layer.stack[0]._originalFn, first);
      assert.strictEqual(layer.stack[1]._originalFn, second);
    });

    it('applies parameter handlers in path order', () => {
      const layer = new Layer('/:userId/:postId', ['GET'], () => {});
      applyParameterMiddleware(layer, { postId: () => {}, userId: () => {} });
      assert.deepStrictEqual(
        layer.stack.map((handler) => handler.param),
        ['userId', 'postId', undefined]
      );
    });

    it('leaves a layer alone when there are no registered handlers', () => {
      const handler = () => {};
      const layer = new Layer('/users/:id', ['GET'], handler);
      applyParameterMiddleware(layer, {});
      assert.deepStrictEqual(layer.stack, [handler]);
    });

    it('leaves a layer alone when there are no matching parameters', () => {
      const handler = () => {};
      const layer = new Layer('/users/:id', ['GET'], handler);
      applyParameterMiddleware(layer, { other: () => {} });
      assert.deepStrictEqual(layer.stack, [handler]);
    });

    it('handles single and multiple handlers in path order', () => {
      const handler = () => {};
      const first = () => {};
      const second = () => {};
      const last = () => {};
      const layer = new Layer('/users/:userId/:id', ['GET'], handler);
      applyParameterMiddleware(layer, { id: last, userId: [first, second] });
      const handlers = layer.stack.map((item) => item._originalFn ?? item);
      assert.deepStrictEqual(handlers, [first, second, last, handler]);
    });
  });

  describe('replaceMountPrefix()', () => {
    it('preserves a sibling prefix that only shares leading characters', () => {
      const constraint = createMountConstraint(ADMIN_MOUNT, '/apifoo');
      const updated = replaceMountPrefix([constraint], '/api', '/v2');
      assert.strictEqual(updated?.[0].prefix, '/v2/apifoo');
    });

    it('reuses updated constraints across layers when a cache is provided', () => {
      const constraint = createMountConstraint(ADMIN_MOUNT, '/api');
      const cache = new Map();
      const first = replaceMountPrefix([constraint], '/api', '/v2', cache);
      const second = replaceMountPrefix([constraint], '/api', '/v2', cache);
      assert.strictEqual(first?.[0], second?.[0]);
    });
  });

  describe('matchesMountConstraints()', () => {
    it('reuses a case-insensitive RegExp mount without a fallback', () => {
      const constraint = createMountConstraint(CATALOG_INSENSITIVE_MOUNT);
      assert.strictEqual(constraint.insensitivePattern, undefined);
      assert.strictEqual(
        matchesMountConstraints([constraint], '/CATALOG/books', true),
        true
      );
      assert.strictEqual(
        matchesMountConstraints([constraint], '/games', true),
        false
      );
    });

    it('matches when an optional-only prefix is omitted from the request path', () => {
      const constraint = createMountConstraint(CATALOG_MOUNT, '{/api}');
      assert.strictEqual(
        matchesMountConstraints([constraint], '/catalog/books', false),
        true
      );
      assert.strictEqual(
        matchesMountConstraints([constraint], '/api/catalog/books', false),
        true
      );
      assert.strictEqual(
        matchesMountConstraints([constraint], '/games', false),
        false
      );
    });

    it('matches the root mount when the request path equals the prefix', () => {
      const constraint = createMountConstraint(ROOT_MOUNT, '/api');
      assert.strictEqual(
        matchesMountConstraints([constraint], '/api', false),
        true
      );
      assert.strictEqual(
        matchesMountConstraints([constraint], '/api/', false),
        true
      );
      assert.strictEqual(
        matchesMountConstraints([constraint], '/api/other', false),
        false
      );
    });

    it('matches the root mount under a dynamic prefix and reuses cached results', () => {
      const constraint = createMountConstraint(ROOT_MOUNT, '/api/:version');
      const cache = new Map();
      assert.strictEqual(
        matchesMountConstraints([constraint], '/api/v1', false, cache),
        true
      );
      assert.strictEqual(
        matchesMountConstraints([constraint], '/api/v1', false, cache),
        true
      );
    });
  });
});
