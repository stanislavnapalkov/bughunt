export const confidenceWeight = Object.freeze({ confirmed: 1, likely: 0.5, recommendation: 0, manual_review: 0 });

// The Core profile is deliberately small and high-signal. Deep QA keeps the broader
// heuristic catalog, flow testing, replay traces and long stabilization windows.
export const CORE_CHECK_IDS = new Set([
  'rel-document-response', 'rel-http-5xx', 'rel-http-4xx', 'rel-broken-images',
  'rel-failed-requests', 'rel-http-assets', 'rel-console-errors', 'rel-page-errors',
  'a11y-title', 'a11y-image-alt', 'a11y-control-name', 'a11y-duplicate-id', 'a11y-empty-link',
  'mobile-viewport-meta', 'mobile-overflow',
  'sec-csp', 'sec-hsts', 'sec-framing',
  'perf-ttfb', 'perf-transfer',
  'seo-description', 'seo-noindex',
  'form-insecure-action', 'form-password-get', 'form-required-aria',
  'ux-dead-links', 'ux-mixed-content'
]);

const CONFIRMED_CHECKS = new Set([
  'rel-document-response', 'rel-http-5xx', 'rel-http-4xx', 'rel-page-errors', 'rel-scan-failure',
  'form-insecure-action', 'form-password-get', 'ux-mixed-content'
]);

const LIKELY_CHECKS = new Set([
  'rel-broken-images', 'rel-failed-requests', 'rel-http-assets', 'rel-console-errors',
  'a11y-title', 'a11y-image-alt', 'a11y-control-name', 'a11y-duplicate-id', 'a11y-empty-link',
  'mobile-viewport-meta', 'mobile-overflow', 'form-required-aria', 'ux-dead-links'
]);

const RECOMMENDATION_CHECKS = new Set([
  'sec-csp', 'sec-hsts', 'sec-framing', 'perf-ttfb', 'perf-transfer', 'seo-description', 'seo-noindex'
]);

export function confidenceForCheck(checkId = '') {
  if (CONFIRMED_CHECKS.has(checkId)) return 'confirmed';
  if (LIKELY_CHECKS.has(checkId)) return 'likely';
  if (RECOMMENDATION_CHECKS.has(checkId)) return 'recommendation';
  if (String(checkId).startsWith('flow-')) return 'likely';
  return 'manual_review';
}

export function isCoreCheck(checkId = '') {
  return CORE_CHECK_IDS.has(checkId);
}
