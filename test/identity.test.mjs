import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveIdentity, rotateIdentity } from '../server/identity.mjs';

function request(cookie = '') {
  return { headers: { cookie, 'x-forwarded-proto': 'https' }, socket: { encrypted: false } };
}

test('creates and verifies a signed anonymous session', () => {
  const first = resolveIdentity(request());
  assert.equal(first.isNew, true);
  assert.match(first.cookie, /HttpOnly; SameSite=Lax; Secure/);
  const cookiePair = first.cookie.split(';')[0];
  const second = resolveIdentity(request(cookiePair));
  assert.equal(second.isNew, false);
  assert.equal(second.userId, first.userId);
});

test('rejects a modified anonymous session signature', () => {
  const first = resolveIdentity(request());
  const cookiePair = first.cookie.split(';')[0];
  const changed = `${cookiePair.slice(0, -1)}x`;
  const second = resolveIdentity(request(changed));
  assert.equal(second.isNew, true);
  assert.notEqual(second.userId, first.userId);
});

test('rotates guest identity after authentication instead of reusing guest ownership', () => {
  const first = resolveIdentity(request());
  const rotated = rotateIdentity(request(first.cookie.split(';')[0]));
  assert.notEqual(rotated.userId, first.userId);
  assert.match(rotated.cookie, /HttpOnly; SameSite=Lax; Secure/);
});
