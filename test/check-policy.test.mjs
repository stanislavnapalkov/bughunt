import test from 'node:test';
import assert from 'node:assert/strict';
import { CORE_CHECK_IDS, confidenceForCheck, isCoreCheck } from '../server/check-policy.mjs';

test('Core keeps a deliberately small high-signal catalog', () => {
  assert.ok(CORE_CHECK_IDS.size >= 20 && CORE_CHECK_IDS.size <= 30, `expected 20-30 core checks, got ${CORE_CHECK_IDS.size}`);
  assert.equal(isCoreCheck('rel-http-5xx'), true);
  assert.equal(isCoreCheck('mobile-tap-target'), false);
  assert.equal(isCoreCheck('a11y-skip-link'), false);
  assert.equal(isCoreCheck('perf-lcp'), false);
});

test('confidence policy separates hard failures from recommendations', () => {
  assert.equal(confidenceForCheck('rel-http-5xx'), 'confirmed');
  assert.equal(confidenceForCheck('rel-page-errors'), 'confirmed');
  assert.equal(confidenceForCheck('a11y-control-name'), 'likely');
  assert.equal(confidenceForCheck('sec-csp'), 'recommendation');
  assert.equal(confidenceForCheck('flow-site-search'), 'likely');
  assert.equal(confidenceForCheck('a11y-skip-link'), 'manual_review');
});
