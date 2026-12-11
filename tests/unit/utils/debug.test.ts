import assert from 'node:assert/strict';
import { it } from 'node:test';
import { debug } from '../../../src/utils/debug';

it('uses the koa-router namespace for DEBUG filtering', () => {
  assert.equal(debug.namespace, 'koa-router');
});
