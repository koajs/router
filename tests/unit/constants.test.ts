import { describe, it } from 'node:test';
import assert from 'node:assert';
import { METHODS } from 'node:http';
import Router from '../../src';
import { HTTP_METHODS, RouterEvents } from '../../src/constants';

describe('Router constants', () => {
  describe('HTTP_METHODS', () => {
    it('contains each verb once', () => {
      assert.strictEqual(new Set(HTTP_METHODS).size, HTTP_METHODS.length);
    });

    it('covers the verbs Node provides', () => {
      const methods: readonly string[] = HTTP_METHODS;
      for (const method of METHODS) {
        assert.ok(methods.includes(method.toLowerCase()), method);
      }
    });

    it('installs every typed verb on the router', () => {
      for (const method of HTTP_METHODS) {
        assert.strictEqual(typeof Router.prototype[method], 'function', method);
      }
    });

    it('keeps del as an alias for delete', () => {
      const router = new Router().del('/items', () => {});
      assert.deepStrictEqual(router.stack[0].methods, ['DELETE']);
    });

    it('keeps less common methods separate from the response defaults', () => {
      const router = new Router();
      assert.strictEqual(typeof router.purge, 'function');
      assert.strictEqual(router.methods.includes('PURGE'), false);
    });
  });

  describe('RouterEvents', () => {
    it('should have NotFound event with correct string value', () => {
      assert.strictEqual(RouterEvents.NotFound, 'not-found');
    });

    it('should only expose active events', () => {
      assert.strictEqual(Object.keys(RouterEvents).length, 1);
      assert.strictEqual('NotFound' in RouterEvents, true);
    });
  });
});
