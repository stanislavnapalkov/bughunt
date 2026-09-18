import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedAddress } from '../server/security.mjs';

test('blocks local and private IPv4 ranges', () => {
  for (const address of ['127.0.0.1', '10.0.0.8', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0']) assert.equal(isBlockedAddress(address), true, address);
});

test('blocks local IPv6 ranges', () => {
  for (const address of ['::1', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1']) assert.equal(isBlockedAddress(address), true, address);
});

test('allows representative public addresses', () => {
  for (const address of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isBlockedAddress(address), false, address);
});
