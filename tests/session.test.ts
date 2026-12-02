import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { seal, unseal } from '../src/backend/auth/session';

describe('refresh token seal', () => {
  test('opens what it sealed, only under the same session id', () => {
    const sealed = seal('secret', 'sid-1', 'refresh-token');
    assert.equal(unseal('secret', 'sid-1', sealed), 'refresh-token');
    assert.equal(unseal('secret', 'sid-2', sealed), null);
  });

  // GCM accepts a tag cut to 4 bytes unless the tag length is fixed: a short blob would pass with a 32-bit tag.
  test('refuses a truncated auth tag', () => {
    const raw = Buffer.from(seal('secret', 'sid-1', ''), 'base64url');
    assert.equal(raw.length, 28);
    assert.equal(unseal('secret', 'sid-1', raw.subarray(0, 16).toString('base64url')), null);
  });
});
