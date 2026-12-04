import assert from 'node:assert/strict';
import { it } from 'node:test';
import { safeDecodeURIComponent } from '../../../src/utils/safe-decode-uri-components';

it('decodes UTF-8 escapes and preserves literal plus signs in path parameters', () => {
  assert.equal(safeDecodeURIComponent('caf%C3%A9+a%2Fb'), 'café+a/b');
});

it('returns the entire original parameter when an escape is incomplete', () => {
  assert.equal(safeDecodeURIComponent('a%20b%E2%82'), 'a%20b%E2%82');
});
