import test from 'node:test';
import assert from 'node:assert/strict';
import { scanWebsite } from '../server/crawler.mjs';

test('honors an already-cancelled scan before DNS or browser work starts', async () => {
  const controller = new AbortController();
  const reason = new Error('Scan cancelled by user.');
  reason.code = 'USER_CANCELLED';
  controller.abort(reason);
  await assert.rejects(
    scanWebsite('https://example.com', { signal: controller.signal }),
    (error) => error === reason && error.code === 'USER_CANCELLED'
  );
});
