import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticationStatus, clearAuthCookies } from '../server/auth.mjs';

function request(secure = true) {
  return { headers: { 'x-forwarded-proto': secure ? 'https' : 'http' }, socket: { encrypted: false } };
}

test('reports a valid authentication configuration state', () => {
  assert.match(authenticationStatus(), /^(configured|disabled)$/);
});

test('clears access and refresh cookies securely', () => {
  const cookies = clearAuthCookies(request());
  assert.equal(cookies.length, 2);
  assert.match(cookies[0], /^bughunt_access=.*Max-Age=0.*HttpOnly.*SameSite=Lax.*Secure/);
  assert.match(cookies[1], /^bughunt_refresh=.*Max-Age=0.*HttpOnly.*SameSite=Lax.*Secure/);
});
