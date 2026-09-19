import { chromium } from 'playwright';
import { runSafeFlows } from './flow-engine.mjs';
import { assertPublicUrl } from './security.mjs';
import { artifactUrl, ensureScanArtifactDir, listArtifacts } from './artifacts.mjs';
import { join } from 'node:path';
import { confidenceForCheck, confidenceWeight, isCoreCheck } from './check-policy.mjs';

const severityWeight = { critical: 18, high: 10, medium: 5, low: 2 };
const categories = ['PERFORMANCE', 'ACCESSIBILITY', 'MOBILE UX', 'SECURITY', 'RELIABILITY', 'SEO', 'FORMS', 'UX'];
let browserPromise = null;
let currentBrowser = null;
let browserGeneration = 0;
let lastBrowserRestartAt = null;

async function launchBrowser() {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: false });
  currentBrowser = browser;
  browserGeneration += 1;
  lastBrowserRestartAt = new Date().toISOString();
  browser.on('disconnected', () => {
    if (currentBrowser === browser) currentBrowser = null;
    browserPromise = null;
  });
  return browser;
}

async function getBrowser() {
  if (currentBrowser?.isConnected()) return currentBrowser;
  if (!browserPromise) browserPromise = launchBrowser();
  try {
    const browser = await browserPromise;
    if (!browser.isConnected()) throw new Error('Chromium browser process disconnected.');
    return browser;
  } catch (error) {
    browserPromise = null;
    currentBrowser = null;
    throw error;
  }
}

async function resetBrowser() {
  const stale = currentBrowser;
  currentBrowser = null;
  browserPromise = null;
  if (stale) await stale.close().catch(() => {});
}

export function browserStatus() {
  return {
    connected: Boolean(currentBrowser?.isConnected()),
    generation: browserGeneration,
    lastRestartAt: lastBrowserRestartAt
  };
}

function issue(severity, category, title, detail, evidence, page, checkId, confidence = confidenceForCheck(checkId)) {
  return { severity, category, title, detail, evidence: evidence || '', page, checkId, confidence };
}

function deduplicate(issues) {
  const seen = new Map();
  for (const item of issues) {
    let path = item.page || '';
    try { path = new URL(path).pathname; } catch {}
    const key = `${item.checkId || item.category}:${item.title}:${path}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()].sort((a, b) => severityWeight[b.severity] - severityWeight[a.severity]);
}

function scoreFor(issues, category) {
  const relevant = issues.filter((item) => item.category === category);
  return Math.max(0, 100 - relevant.reduce((sum, item) => sum + severityWeight[item.severity] * (confidenceWeight[item.confidence] ?? 0.25), 0));
}

function optimizationBlockedUrl(url) {
  return /(?:doubleclick|googletagmanager|google-analytics|segment\.io|hotjar|clarity\.ms|facebook\.net)/i.test(url || '');
}

function templateKey(url) {
  try {
    return new URL(url.href || url).pathname
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/ig, ':uuid')
      .replace(/\b\d{2,}\b/g, ':id')
      .replace(/\/[0-9a-z_-]{24,}(?=\/|$)/ig, '/:slug');
  } catch { return String(url?.href || url || ''); }
}

async function inspectPage(page, target, timeout, scanMode = 'core', repeatedTemplate = false) {
  const pageIssues = [];
  const failedRequests = [];
  const consoleErrors = [];
  const pageErrors = [];
  const badResponses = [];
  let checksRun = 0;
  let checksPassed = 0;
  const checkResults = [];

  const check = (checkId, failed, severity, category, title, detail, evidence = '') => {
    if (scanMode === 'core' && !isCoreCheck(checkId)) return;
    const confidence = confidenceForCheck(checkId);
    checksRun += 1;
    if (failed) pageIssues.push(issue(severity, category, title, detail, evidence, target.href, checkId, confidence));
    else checksPassed += 1;
    checkResults.push({ checkId, severity, category, title, detail, confidence, passed: !failed, page: target.href });
  };

  page.on('requestfailed', (request) => {
    if (scanMode !== 'deep' && (request.resourceType() === 'media' || optimizationBlockedUrl(request.url()))) return;
    failedRequests.push(`${request.method()} ${request.url()} — ${request.failure()?.errorText || 'failed'}`);
  });
  page.on('console', (entry) => { if (entry.type() === 'error') consoleErrors.push(entry.text()); });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.request().resourceType()} ${res.url()}`);
  });

  if (scanMode === 'deep') await page.addInitScript(() => {
    window.__bughuntVitals = { lcp: 0, cls: 0 };
    try {
      new PerformanceObserver((list) => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) window.__bughuntVitals.lcp = Math.round(last.startTime || last.renderTime || last.loadTime || 0);
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__bughuntVitals.cls += entry.value || 0;
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {}
  });

  const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout });
  // Full network-idle waits are expensive and unreliable on modern sites with analytics,
  // long-polling and websocket traffic. Deep mode keeps a longer stabilization window;
  // Standard/Quick favor DOM readiness plus a short settle period.
  const settleMs = scanMode === 'deep' ? 2200 : repeatedTemplate ? 120 : 260;
  if (scanMode === 'deep') await page.waitForLoadState('networkidle', { timeout: Math.min(3500, timeout) }).catch(() => {});
  await page.waitForTimeout(settleMs);
  const finalUrl = new URL(page.url());

  check('rel-cross-origin-redirect', finalUrl.origin !== target.origin, 'medium', 'RELIABILITY', 'Page redirects to another origin', 'Confirm the cross-domain redirect is intentional and preserves user trust.', finalUrl.origin);
  check('rel-document-response', !response, 'critical', 'RELIABILITY', 'No document response received', 'The browser did not receive a main document response.', '');
  if (response) {
    check('rel-http-5xx', response.status() >= 500, 'critical', 'RELIABILITY', `Server returned ${response.status()}`, 'The page cannot reliably serve users.', response.statusText());
    check('rel-http-4xx', response.status() >= 400 && response.status() < 500, 'high', 'RELIABILITY', `Page returned ${response.status()}`, 'The requested page is not available to users.', response.statusText());
  }

  const headers = response?.headers() || {};
  check('sec-csp', !headers['content-security-policy'], 'medium', 'SECURITY', 'Content Security Policy is missing', 'Add a restrictive CSP response header to reduce script-injection impact.', 'No content-security-policy header');
  if (target.protocol === 'https:') check('sec-hsts', !headers['strict-transport-security'], 'medium', 'SECURITY', 'HSTS is missing', 'Tell browsers to use HTTPS for future visits.', 'No strict-transport-security header');
  check('sec-nosniff', !headers['x-content-type-options'], 'low', 'SECURITY', 'MIME sniffing protection is missing', 'Add X-Content-Type-Options: nosniff.', 'No x-content-type-options header');
  check('sec-referrer-policy', !headers['referrer-policy'], 'low', 'SECURITY', 'Referrer Policy is missing', 'Set a privacy-preserving referrer policy.', 'No referrer-policy header');
  check('sec-permissions-policy', !headers['permissions-policy'], 'low', 'SECURITY', 'Permissions Policy is missing', 'Restrict access to browser capabilities that the site does not need.', 'No permissions-policy header');
  const framingProtected = Boolean(headers['x-frame-options']) || /frame-ancestors\s/i.test(headers['content-security-policy'] || '');
  check('sec-framing', !framingProtected, 'medium', 'SECURITY', 'Clickjacking protection is missing', 'Use CSP frame-ancestors or X-Frame-Options to control framing.', 'No frame-ancestors directive or X-Frame-Options header');

  const data = await page.evaluate((coreMode) => {
    const visible = (element) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const text = (node) => (node.textContent || '').replace(/\s+/g, ' ').trim();
    const headings = coreMode ? [] : [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible).map((node) => Number(node.tagName[1]));
    let headingSkips = 0;
    for (let index = 1; index < headings.length; index += 1) if (headings[index] - headings[index - 1] > 1) headingSkips += 1;

    const controls = [...document.querySelectorAll('button,input:not([type="hidden"]),select,textarea')].filter(visible);
    const named = (control) => {
      const idLabel = control.id && document.querySelector(`label[for="${CSS.escape(control.id)}"]`);
      return Boolean(idLabel || control.closest('label') || control.getAttribute('aria-label') || control.getAttribute('aria-labelledby') || (control.tagName === 'BUTTON' && text(control)) || (control.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(control.type) && control.value));
    };
    const unlabeled = controls.filter((control) => !named(control)).length;
    const smallTargets = coreMode ? 0 : [...document.querySelectorAll('a[href],button,input:not([type="hidden"]),select,textarea,[role="button"]')].filter(visible).filter((control) => {
      const rect = control.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && (rect.width < 44 || rect.height < 44);
    }).length;

    const navigation = performance.getEntriesByType('navigation')[0];
    const resources = performance.getEntriesByType('resource');
    const links = [...document.querySelectorAll('a[href]')].map((link) => link.href).filter(Boolean);
    const images = [...document.images];
    const forms = [...document.forms];
    const inputs = [...document.querySelectorAll('input,select,textarea')].filter(visible);
    const ids = [...document.querySelectorAll('[id]')].map((node) => node.id).filter(Boolean);
    const duplicateIds = ids.length - new Set(ids).size;
    const emptyLinks = [...document.querySelectorAll('a[href]')].filter(visible).filter((link) => !text(link) && !link.getAttribute('aria-label') && !link.querySelector('img[alt]')).length;
    const deadLinks = [...document.querySelectorAll('a[href]')].filter(visible).filter((link) => {
      const href = (link.getAttribute('href') || '').trim().toLowerCase();
      return href === '#' || href === '' || href.startsWith('javascript:void') || href === 'javascript:;';
    }).length;
    const vagueLinks = [...document.querySelectorAll('a[href]')].filter(visible).filter((link) => /^(click here|read more|more|here|learn more)$/i.test(text(link))).length;
    const targetBlankUnsafe = [...document.querySelectorAll('a[target="_blank"]')].filter((link) => !/\bnoopener\b/i.test(link.rel || '')).length;
    const mixedContent = location.protocol === 'https:' ? [...document.querySelectorAll('[src],[href]')].filter((node) => /^http:\/\//i.test(node.src || node.href || '')).length : 0;
    const iframesMissingTitle = [...document.querySelectorAll('iframe')].filter((frame) => !frame.getAttribute('title')?.trim()).length;
    const tablesWithoutHeaders = [...document.querySelectorAll('table')].filter((table) => !table.querySelector('th')).length;
    const autofocusCount = document.querySelectorAll('[autofocus]').length;

    const metaDescription = document.querySelector('meta[name="description"]')?.content?.trim() || '';
    const canonical = document.querySelector('link[rel="canonical"]')?.href || '';
    const viewport = document.querySelector('meta[name="viewport"]')?.content || '';
    const robots = document.querySelector('meta[name="robots"]')?.content || '';
    const ogTitle = document.querySelector('meta[property="og:title"]')?.content?.trim() || '';
    const ogDescription = document.querySelector('meta[property="og:description"]')?.content?.trim() || '';

    const submitlessForms = forms.filter((form) => !form.querySelector('button:not([type]),button[type="submit"],input[type="submit"]')).length;
    const insecureForms = forms.filter((form) => {
      const action = form.getAttribute('action');
      if (!action) return false;
      try { return location.protocol === 'https:' && new URL(action, location.href).protocol === 'http:'; } catch { return false; }
    }).length;
    const passwordFormsGet = forms.filter((form) => form.querySelector('input[type="password"]') && (form.method || 'get').toLowerCase() === 'get').length;
    const emailWrongType = inputs.filter((input) => /email/i.test(`${input.name} ${input.id} ${input.autocomplete}`) && input.tagName === 'INPUT' && input.type === 'text').length;
    const passwordNoAutocomplete = inputs.filter((input) => input.tagName === 'INPUT' && input.type === 'password' && !input.autocomplete).length;
    const requiredNoAria = inputs.filter((input) => input.required && input.getAttribute('aria-required') === 'false').length;
    const tinyFormText = inputs.filter((input) => parseFloat(getComputedStyle(input).fontSize) < 16).length;

    const renderBlockingScripts = [...document.querySelectorAll('head script[src]')].filter((script) => !script.async && !script.defer && script.type !== 'module').length;
    const scriptCount = document.scripts.length;
    const domNodes = document.getElementsByTagName('*').length;
    const largeImages = resources.filter((entry) => entry.initiatorType === 'img' && (entry.transferSize || entry.encodedBodySize || 0) > 500_000).length;
    const noDimensionImages = images.filter((img) => !img.width || !img.height).filter((img) => !img.getAttribute('width') || !img.getAttribute('height')).length;
    const lazyCandidateImages = images.filter((img) => {
      const rect = img.getBoundingClientRect();
      return rect.top > innerHeight * 1.5 && img.loading !== 'lazy';
    }).length;

    const fixedObstructions = coreMode ? 0 : [...document.querySelectorAll('body *')].filter(visible).filter((node) => {
      const style = getComputedStyle(node);
      if (!['fixed', 'sticky'].includes(style.position)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width * rect.height > innerWidth * innerHeight * 0.30;
    }).length;

    const hasMain = Boolean(document.querySelector('main,[role="main"]'));
    const hasNav = Boolean(document.querySelector('nav,[role="navigation"]'));
    const skipLink = [...document.querySelectorAll('a[href^="#"]')].some((link) => /skip/i.test(text(link)));

    return {
      title: document.title.trim(),
      lang: document.documentElement.lang,
      h1Count: document.querySelectorAll('h1').length,
      headingSkips,
      missingAlt: images.filter((image) => !image.hasAttribute('alt')).length,
      brokenImages: images.filter((image) => image.complete && image.naturalWidth === 0).length,
      noDimensionImages,
      lazyCandidateImages,
      unlabeled,
      smallTargets,
      horizontalOverflow: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - window.innerWidth,
      domContentLoaded: navigation ? Math.round(navigation.domContentLoadedEventEnd) : null,
      loadTime: navigation ? Math.round(navigation.loadEventEnd) : null,
      ttfb: navigation ? Math.round(navigation.responseStart) : null,
      transferBytes: Math.round(resources.reduce((sum, resource) => sum + (resource.transferSize || 0), 0)),
      resourceCount: resources.length,
      largeImages,
      renderBlockingScripts,
      scriptCount,
      domNodes,
      links,
      duplicateIds,
      emptyLinks,
      deadLinks,
      vagueLinks,
      targetBlankUnsafe,
      mixedContent,
      iframesMissingTitle,
      tablesWithoutHeaders,
      autofocusCount,
      metaDescription,
      canonical,
      viewport,
      robots,
      ogTitle,
      ogDescription,
      submitlessForms,
      insecureForms,
      passwordFormsGet,
      emailWrongType,
      passwordNoAutocomplete,
      requiredNoAria,
      tinyFormText,
      formCount: forms.length,
      inputCount: inputs.length,
      fixedObstructions,
      hasMain,
      hasNav,
      skipLink,
      vitals: window.__bughuntVitals || { lcp: 0, cls: 0 }
    };
  }, scanMode === 'core');

  // Accessibility
  check('a11y-title', !data.title, 'medium', 'ACCESSIBILITY', 'Page title is missing', 'Give every page a concise, unique title.', 'document.title is empty');
  check('a11y-lang', !data.lang, 'medium', 'ACCESSIBILITY', 'Page language is not declared', 'Add a valid lang attribute to the html element.', '<html> has no lang attribute');
  check('a11y-h1', data.h1Count !== 1, 'medium', 'ACCESSIBILITY', 'Heading structure needs attention', 'Use one clear H1 for the page topic.', `${data.h1Count} H1 elements found`);
  check('a11y-heading-order', data.headingSkips > 0, 'low', 'ACCESSIBILITY', 'Heading levels are skipped', 'Keep heading levels in a logical hierarchy.', `${data.headingSkips} skipped level${data.headingSkips === 1 ? '' : 's'}`);
  check('a11y-image-alt', data.missingAlt > 0, 'medium', 'ACCESSIBILITY', 'Images are missing alt text', 'Add meaningful alt text or an empty alt for decorative images.', `${data.missingAlt} image${data.missingAlt === 1 ? '' : 's'}`);
  check('a11y-control-name', data.unlabeled > 0, 'high', 'ACCESSIBILITY', 'Form controls are not labelled', 'Give every interactive control an accessible name.', `${data.unlabeled} control${data.unlabeled === 1 ? '' : 's'}`);
  check('a11y-duplicate-id', data.duplicateIds > 0, 'medium', 'ACCESSIBILITY', 'Duplicate element IDs detected', 'IDs should be unique so labels, ARIA relationships, and anchors resolve predictably.', `${data.duplicateIds} duplicate ID occurrence${data.duplicateIds === 1 ? '' : 's'}`);
  check('a11y-empty-link', data.emptyLinks > 0, 'medium', 'ACCESSIBILITY', 'Links have no accessible name', 'Add visible text, aria-label, or meaningful image alt text to every link.', `${data.emptyLinks} unnamed link${data.emptyLinks === 1 ? '' : 's'}`);
  check('a11y-iframe-title', data.iframesMissingTitle > 0, 'medium', 'ACCESSIBILITY', 'Iframes are missing titles', 'Give embedded frames a concise title for assistive technology.', `${data.iframesMissingTitle} iframe${data.iframesMissingTitle === 1 ? '' : 's'}`);
  check('a11y-table-header', data.tablesWithoutHeaders > 0, 'medium', 'ACCESSIBILITY', 'Data tables have no header cells', 'Use th elements and appropriate scope relationships for data tables.', `${data.tablesWithoutHeaders} table${data.tablesWithoutHeaders === 1 ? '' : 's'}`);
  check('a11y-main-landmark', !data.hasMain, 'low', 'ACCESSIBILITY', 'Main landmark is missing', 'Wrap the primary page content in a main element or role="main".', 'No main landmark found');
  if (data.hasNav) check('a11y-skip-link', !data.skipLink, 'low', 'ACCESSIBILITY', 'Skip navigation link was not detected', 'Provide a keyboard-accessible skip link on navigation-heavy pages.', 'Navigation exists but no obvious skip link was found');
  check('a11y-autofocus', data.autofocusCount > 0, 'low', 'ACCESSIBILITY', 'Autofocus may move focus unexpectedly', 'Avoid automatic focus unless it is essential to the user flow.', `${data.autofocusCount} autofocus element${data.autofocusCount === 1 ? '' : 's'}`);

  // Mobile UX
  check('mobile-viewport-meta', !/width\s*=\s*device-width/i.test(data.viewport), 'high', 'MOBILE UX', 'Responsive viewport meta tag is missing or incomplete', 'Declare width=device-width so mobile browsers render the intended layout.', data.viewport || 'No viewport meta tag');
  check('mobile-tap-target', data.smallTargets > 0, 'medium', 'MOBILE UX', 'Tap targets are too small', 'Increase interactive targets to roughly 44 × 44 CSS pixels or provide sufficient spacing.', `${data.smallTargets} target${data.smallTargets === 1 ? '' : 's'}`);
  check('mobile-overflow', data.horizontalOverflow > 2, 'high', 'MOBILE UX', 'Content overflows the mobile viewport', 'Prevent unintended horizontal scrolling at a 390px viewport.', `${Math.round(data.horizontalOverflow)}px overflow`);
  if (data.inputCount) check('mobile-input-font', data.tinyFormText > 0, 'medium', 'MOBILE UX', 'Form text may trigger mobile zoom', 'Use at least 16px text for form controls on mobile Safari unless zoom is intentionally managed.', `${data.tinyFormText} control${data.tinyFormText === 1 ? '' : 's'} below 16px`);
  check('mobile-obstruction', data.fixedObstructions > 0, 'medium', 'MOBILE UX', 'Large fixed or sticky element may obstruct content', 'Keep overlays, banners, and sticky UI from covering a large part of the mobile viewport.', `${data.fixedObstructions} large fixed/sticky element${data.fixedObstructions === 1 ? '' : 's'}`);

  // Reliability
  check('rel-broken-images', data.brokenImages > 0, 'medium', 'RELIABILITY', 'Images failed to render', 'Repair missing or blocked image resources.', `${data.brokenImages} broken image${data.brokenImages === 1 ? '' : 's'}`);
  check('rel-failed-requests', failedRequests.length > 0, 'medium', 'RELIABILITY', 'Network requests failed', 'Review failed assets and API calls.', failedRequests.slice(0, 3).join(' | '));
  check('rel-http-assets', badResponses.length > 0, 'medium', 'RELIABILITY', 'Resources returned HTTP errors', 'Fix resources or API calls returning 4xx/5xx responses.', badResponses.slice(0, 4).join(' | ').slice(0, 700));
  check('rel-console-errors', consoleErrors.length > 0, 'low', 'RELIABILITY', 'Console errors were detected', 'Resolve client-side console errors and rejected resources.', consoleErrors.slice(0, 3).join(' | ').slice(0, 600));
  check('rel-page-errors', pageErrors.length > 0, 'high', 'RELIABILITY', 'Uncaught JavaScript errors were detected', 'Fix uncaught runtime exceptions because they can break user flows.', pageErrors.slice(0, 3).join(' | ').slice(0, 600));

  // Performance / CWV
  if (data.ttfb != null) check('perf-ttfb', data.ttfb > 800, 'medium', 'PERFORMANCE', 'Server response is slow', 'Reduce backend and network latency; a TTFB around 800ms or less is a useful target.', `${data.ttfb}ms TTFB`);
  if (data.domContentLoaded != null) check('perf-dcl', data.domContentLoaded > 3000, 'medium', 'PERFORMANCE', 'DOM content loads slowly', 'Reduce render-blocking work and server response time.', `${data.domContentLoaded}ms to DOMContentLoaded`);
  if (data.loadTime != null) check('perf-load', data.loadTime > 5000, 'low', 'PERFORMANCE', 'Window load event is slow', 'Defer non-critical resources and reduce heavy page assets.', `${data.loadTime}ms to load`);
  check('perf-transfer', data.transferBytes > 3_000_000, 'medium', 'PERFORMANCE', 'Page transfer size is heavy', 'Compress and defer non-critical assets.', `${(data.transferBytes / 1_000_000).toFixed(1)} MB transferred`);
  check('perf-resource-count', data.resourceCount > 120, 'low', 'PERFORMANCE', 'Page makes many network requests', 'Bundle, defer, or remove non-critical resources.', `${data.resourceCount} resources`);
  check('perf-dom-size', data.domNodes > 1500, 'low', 'PERFORMANCE', 'DOM is very large', 'Reduce unnecessary wrapper elements and off-screen DOM where practical.', `${data.domNodes} DOM nodes`);
  check('perf-render-blocking-js', data.renderBlockingScripts > 0, 'medium', 'PERFORMANCE', 'Render-blocking scripts detected', 'Use defer, async, modules, or move non-critical scripts out of the critical rendering path.', `${data.renderBlockingScripts} blocking script${data.renderBlockingScripts === 1 ? '' : 's'}`);
  check('perf-script-count', data.scriptCount > 35, 'low', 'PERFORMANCE', 'Page loads many script elements', 'Audit third-party and duplicated JavaScript.', `${data.scriptCount} script elements`);
  check('perf-large-images', data.largeImages > 0, 'medium', 'PERFORMANCE', 'Large image transfers detected', 'Resize, compress, and use modern responsive image formats.', `${data.largeImages} image resource${data.largeImages === 1 ? '' : 's'} above 500 KB`);
  if (data.vitals?.lcp) check('perf-lcp', data.vitals.lcp > 2500, 'high', 'PERFORMANCE', 'Largest Contentful Paint is slow', 'Improve the loading path for the largest above-the-fold content.', `${Math.round(data.vitals.lcp)}ms LCP`);
  if (Number.isFinite(data.vitals?.cls)) check('perf-cls', data.vitals.cls > 0.1, 'high', 'PERFORMANCE', 'Layout shifts exceed the good CLS threshold', 'Reserve space for dynamic content and avoid late layout changes.', `${Number(data.vitals.cls).toFixed(3)} CLS`);
  check('perf-image-dimensions', data.noDimensionImages > 0, 'low', 'PERFORMANCE', 'Images lack explicit dimensions', 'Set width and height or aspect-ratio to reduce layout shifts.', `${data.noDimensionImages} image${data.noDimensionImages === 1 ? '' : 's'}`);
  check('perf-lazy-images', data.lazyCandidateImages > 0, 'low', 'PERFORMANCE', 'Off-screen images are not lazy-loaded', 'Lazy-load non-critical images below the fold.', `${data.lazyCandidateImages} candidate image${data.lazyCandidateImages === 1 ? '' : 's'}`);

  // SEO / discoverability
  check('seo-title-length', Boolean(data.title) && (data.title.length < 15 || data.title.length > 65), 'low', 'SEO', 'Page title length may be suboptimal', 'Keep titles descriptive and concise; roughly 15–65 characters is a practical review range.', `${data.title.length} characters`);
  check('seo-description', !data.metaDescription, 'medium', 'SEO', 'Meta description is missing', 'Add a page-specific meta description for search and share previews.', 'No meta[name="description"]');
  if (data.metaDescription) check('seo-description-length', data.metaDescription.length < 50 || data.metaDescription.length > 170, 'low', 'SEO', 'Meta description length may be suboptimal', 'Review the description for useful, concise search-result copy.', `${data.metaDescription.length} characters`);
  check('seo-canonical', !data.canonical, 'low', 'SEO', 'Canonical URL is missing', 'Declare a canonical URL when duplicate or parameterized URLs are possible.', 'No rel="canonical" link');
  check('seo-noindex', /\bnoindex\b/i.test(data.robots), 'medium', 'SEO', 'Page is marked noindex', 'Confirm that excluding this page from search indexing is intentional.', data.robots || 'noindex');
  check('seo-og-title', !data.ogTitle, 'low', 'SEO', 'Open Graph title is missing', 'Add og:title for predictable social sharing previews.', 'No og:title');
  check('seo-og-description', !data.ogDescription, 'low', 'SEO', 'Open Graph description is missing', 'Add og:description for predictable social sharing previews.', 'No og:description');

  // Forms
  if (data.formCount) {
    check('form-submit-control', data.submitlessForms > 0, 'medium', 'FORMS', 'Form has no obvious submit control', 'Provide a clear submit action or verify the form intentionally submits another way.', `${data.submitlessForms} form${data.submitlessForms === 1 ? '' : 's'}`);
    check('form-insecure-action', data.insecureForms > 0, 'critical', 'FORMS', 'HTTPS page submits a form over HTTP', 'Submit sensitive and user-entered data only over HTTPS.', `${data.insecureForms} insecure form action${data.insecureForms === 1 ? '' : 's'}`);
    check('form-password-get', data.passwordFormsGet > 0, 'critical', 'FORMS', 'Password form uses GET', 'Use POST for password forms so credentials do not appear in URLs and logs.', `${data.passwordFormsGet} form${data.passwordFormsGet === 1 ? '' : 's'}`);
  }
  if (data.inputCount) {
    check('form-email-type', data.emailWrongType > 0, 'low', 'FORMS', 'Email field may use the wrong input type', 'Use type="email" for email addresses to improve validation and mobile keyboards.', `${data.emailWrongType} likely email field${data.emailWrongType === 1 ? '' : 's'}`);
    check('form-password-autocomplete', data.passwordNoAutocomplete > 0, 'low', 'FORMS', 'Password field has no autocomplete hint', 'Use current-password or new-password autocomplete tokens where appropriate.', `${data.passwordNoAutocomplete} password field${data.passwordNoAutocomplete === 1 ? '' : 's'}`);
    check('form-required-aria', data.requiredNoAria > 0, 'medium', 'FORMS', 'Required state conflicts with ARIA', 'Keep native required state and aria-required semantics consistent.', `${data.requiredNoAria} conflicting field${data.requiredNoAria === 1 ? '' : 's'}`);
  }

  // UX / interaction hygiene
  check('ux-dead-links', data.deadLinks > 0, 'medium', 'UX', 'Placeholder or dead links detected', 'Replace # and javascript:void placeholders with a real destination or a button.', `${data.deadLinks} link${data.deadLinks === 1 ? '' : 's'}`);
  check('ux-vague-links', data.vagueLinks > 0, 'low', 'UX', 'Link text is vague out of context', 'Use destination-oriented link text instead of generic phrases such as “click here”.', `${data.vagueLinks} vague link${data.vagueLinks === 1 ? '' : 's'}`);
  check('ux-blank-noopener', data.targetBlankUnsafe > 0, 'medium', 'UX', 'New-tab links omit noopener', 'Add rel="noopener" to links that open a new tab.', `${data.targetBlankUnsafe} link${data.targetBlankUnsafe === 1 ? '' : 's'}`);
  check('ux-mixed-content', data.mixedContent > 0, 'high', 'UX', 'HTTPS page references insecure HTTP content', 'Serve page resources and destinations securely over HTTPS.', `${data.mixedContent} HTTP reference${data.mixedContent === 1 ? '' : 's'}`);

  return {
    issues: pageIssues,
    links: data.links,
    metrics: data,
    finalUrl: finalUrl.href,
    httpStatus: response?.status() || null,
    checksRun,
    checksPassed,
    checks: checkResults,
    diagnostics: { consoleErrors: consoleErrors.slice(0, 50), pageErrors: pageErrors.slice(0, 50), failedRequests: failedRequests.slice(0, 50), badResponses: badResponses.slice(0, 50) }
  };
}


function crawlKey(url) {
  const normalized = new URL(url.href);
  normalized.hash = '';
  for (const key of [...normalized.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|mc_|ref$|source$)/i.test(key)) normalized.searchParams.delete(key);
  }
  normalized.searchParams.sort();
  let pathname = normalized.pathname.replace(/\/{2,}/g, '/');
  if (pathname.length > 1) pathname = pathname.replace(/\/$/, '');
  return `${normalized.origin}${pathname}${normalized.search}`;
}

function isCrawlableUrl(candidate, origin) {
  if (!['http:', 'https:'].includes(candidate.protocol)) return false;
  if (candidate.origin !== origin) return false;
  if (/\.(?:pdf|zip|rar|7z|jpe?g|png|gif|svg|webp|avif|mp4|mov|mp3|wav|woff2?|ttf|eot|ico|xml|json)(?:$|\?)/i.test(candidate.pathname)) return false;
  return true;
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function discoverSitemapUrls(context, firstUrl, limit) {
  const pageUrls = [];
  const sitemapQueue = [new URL('/sitemap.xml', firstUrl.origin).href];
  const seenSitemaps = new Set();
  try {
    const robots = await context.request.get(new URL('/robots.txt', firstUrl.origin).href, { timeout: 5000, failOnStatusCode: false });
    if (robots.ok()) {
      const text = await robots.text();
      for (const match of text.matchAll(/^\s*Sitemap:\s*(\S+)/gim)) sitemapQueue.push(match[1]);
    }
  } catch {}

  while (sitemapQueue.length && seenSitemaps.size < 12 && pageUrls.length < limit) {
    const sitemapUrl = sitemapQueue.shift();
    let parsed;
    try { parsed = new URL(sitemapUrl, firstUrl); } catch { continue; }
    if (parsed.origin !== firstUrl.origin || seenSitemaps.has(parsed.href)) continue;
    seenSitemaps.add(parsed.href);
    try {
      const response = await context.request.get(parsed.href, { timeout: 7000, failOnStatusCode: false });
      if (!response.ok()) continue;
      const body = await response.text();
      const locs = [...body.matchAll(/<loc(?:\s[^>]*)?>([\s\S]*?)<\/loc>/gi)].map((match) => decodeXml(match[1].trim())).filter(Boolean);
      const isIndex = /<sitemapindex\b/i.test(body);
      for (const loc of locs) {
        let candidate;
        try { candidate = new URL(loc, firstUrl); candidate.hash = ''; } catch { continue; }
        if (candidate.origin !== firstUrl.origin) continue;
        if (isIndex || /\.xml(?:$|\?)/i.test(candidate.pathname)) {
          if (!seenSitemaps.has(candidate.href)) sitemapQueue.push(candidate.href);
        } else if (isCrawlableUrl(candidate, firstUrl.origin)) {
          pageUrls.push(candidate);
          if (pageUrls.length >= limit) break;
        }
      }
    } catch {}
  }
  return pageUrls;
}

function buildTestCatalog(checks) {
  const catalog = new Map();
  for (const item of checks) {
    const current = catalog.get(item.checkId) || {
      checkId: item.checkId,
      category: item.category,
      severity: item.severity,
      title: item.title,
      detail: item.detail,
      run: 0,
      passed: 0,
      failed: 0,
      pages: new Set()
    };
    current.run += 1;
    if (item.passed) current.passed += 1;
    else current.failed += 1;
    if (item.page) current.pages.add(item.page);
    catalog.set(item.checkId, current);
  }
  return [...catalog.values()].map((item) => ({ ...item, pages: item.pages.size })).sort((a, b) => {
    const categoryOrder = categories.indexOf(a.category) - categories.indexOf(b.category);
    return categoryOrder || a.title.localeCompare(b.title);
  });
}

export async function scanWebsite(rawUrl, options = {}) {
  const started = Date.now();
  const signal = options.signal;
  const pause = options.pause;
  const throwIfAborted = () => {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Scan aborted.', 'AbortError');
  };
  const waitIfPaused = async () => {
    throwIfAborted();
    if (pause?.paused) await pause.wait(signal);
    throwIfAborted();
  };
  const activeElapsedMs = () => Date.now() - started - (pause?.pausedDurationMs?.() || 0);
  throwIfAborted();
  const firstUrl = await assertPublicUrl(rawUrl);
  const requestedMode = String(options.scanMode || '').toLowerCase();
  const scanMode = requestedMode === 'deep' ? 'deep' : 'core';
  const requestedMaxPages = Number(options.maxPages);
  const modePageDefault = scanMode === 'core' ? 100 : 250;
  const maxPages = Math.max(1, Math.min(Number.isFinite(requestedMaxPages) && requestedMaxPages > 0 ? Math.floor(requestedMaxPages) : modePageDefault, 1000));
  const timeout = Math.max(5000, Math.min(Number(options.timeout) || 25000, 45000));
  const requestedConcurrency = Number(options.concurrency);
  const modeConcurrency = scanMode === 'deep' ? 2 : 5;
  const concurrencyMax = Math.max(1, Math.min(Number.isFinite(requestedConcurrency) && requestedConcurrency > 0 ? Math.floor(requestedConcurrency) : modeConcurrency, 6));
  let concurrency = scanMode === 'deep' ? Math.min(2, concurrencyMax) : Math.min(3, concurrencyMax);
  const requestedTimeBudget = Number(options.timeBudgetMs);
  const timeBudgetMs = Number.isFinite(requestedTimeBudget) && requestedTimeBudget >= 60_000 ? Math.floor(requestedTimeBudget) : 20 * 60_000;
  const flowReserveMs = scanMode === 'deep' ? Math.min(180_000, Math.max(60_000, Math.floor(timeBudgetMs * 0.15))) : 0;
  const crawlDeadlineMs = Math.max(60_000, timeBudgetMs - flowReserveMs);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const emitProgress = (payload) => {
    try { onProgress({ elapsedMs: activeElapsedMs(), ...payload }); } catch {}
  };
  let browser = await getBrowser();
  let context;
  const scanId = options.scanId || crypto.randomUUID();
  const artifactDir = await ensureScanArtifactDir(scanId);
  const contextOptions = {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 BugHunt/0.9.5'
  };
  try {
    context = await browser.newContext(contextOptions);
  } catch (error) {
    // A Render instance may keep a stale Playwright browser handle after Chromium dies.
    // Reset it once and retry with a fresh process instead of poisoning the worker pool.
    await resetBrowser();
    browser = await getBrowser();
    context = await browser.newContext(contextOptions);
  }
  // Site-wide trace is expensive. Keep it for Deep scans; Flow QA still records its own replay trace.
  const siteTraceEnabled = scanMode === 'deep';
  if (siteTraceEnabled) await context.tracing.start({ screenshots: true, snapshots: true, sources: false }).catch(() => {});

  // Skip resources that do not contribute to our DOM/interaction assertions. This substantially
  // reduces bandwidth and render time without hiding images used by accessibility/layout checks.
  if (scanMode !== 'deep') {
    await context.route('**/*', async (route) => {
      const request = route.request();
      const type = request.resourceType();
      const url = request.url();
      if (type === 'media' || optimizationBlockedUrl(url)) {
        return route.abort().catch(() => {});
      }
      return route.continue().catch(() => {});
    }).catch(() => {});
  }
  const closeOnAbort = () => { void context?.close().catch(() => {}); };
  signal?.addEventListener('abort', closeOnAbort, { once: true });
  throwIfAborted();
  const queue = [firstUrl];
  const queued = new Set([crawlKey(firstUrl)]);
  const visited = new Set();
  const allIssues = [];
  const allChecks = [];
  const pageMetrics = [];
  let checksRun = 0;
  let checksPassed = 0;
  let pagesCompleted = 0;
  let userFlows = [];
  let stopReason = '';
  let timeBudgetReached = false;
  const buildReport = (partial = false) => {
    const issues = deduplicate(allIssues);
    const rawPenalty = issues.reduce((sum, item) => sum + severityWeight[item.severity] * (confidenceWeight[item.confidence] ?? 0.25), 0);
    const normalizedPenalty = Math.min(100, Math.round(rawPenalty / Math.max(1, pagesCompleted)));
    const score = Math.max(0, 100 - normalizedPenalty);
    const counts = { critical: 0, major: 0, minor: 0, passed: checksPassed };
    const confidenceCounts = { confirmed: 0, likely: 0, recommendation: 0, manualReview: 0, passed: checksPassed };
    for (const item of issues) {
      item.confidence ||= confidenceForCheck(item.checkId);
      if (item.severity === 'critical') counts.critical += 1;
      else if (item.severity === 'high' || item.severity === 'medium') counts.major += 1;
      else counts.minor += 1;
      if (item.confidence === 'confirmed') confidenceCounts.confirmed += 1;
      else if (item.confidence === 'likely') confidenceCounts.likely += 1;
      else if (item.confidence === 'recommendation') confidenceCounts.recommendation += 1;
      else confidenceCounts.manualReview += 1;
    }
    return {
      scanId, target: firstUrl.href,
      browser: `Chromium · 390×844 mobile viewport · adaptive ${concurrencyMax} worker max`,
      scanMode,
      environment: options.environment || { browser: 'Chromium', viewport: { width: 390, height: 844 } },
      startedAt: new Date(started).toISOString(), completedAt: partial ? null : new Date().toISOString(),
      durationMs: activeElapsedMs(), pausedDurationMs: pause?.pausedDurationMs?.() || 0,
      pagesScanned: pagesCompleted, discoveredPages: queued.size, pageLimit: maxPages,
      crawlComplete: !partial && queue.length === 0 && !stopReason, stopReason: stopReason || null, timeBudgetMs,
      checksRun, checksPassed, score, counts, confidenceCounts,
      signals: categories.map((category) => ({ key: category.toLowerCase().replaceAll(' ', '_'), label: category.replace(/\b\w/g, (char) => char.toUpperCase()), score: scoreFor(issues, category) })),
      issues, testCatalog: buildTestCatalog(allChecks), pages: [...pageMetrics], userFlows: [...userFlows],
      evidence: { capture: 'Playwright', trace: scanMode === 'deep' ? artifactUrl(scanId, 'flow-trace.zip') : null, artifacts: [] },
      partial, persisted: partial ? false : undefined
    };
  };
  const emitSnapshot = () => {
    if (!pagesCompleted || typeof options.onSnapshot !== 'function') return;
    try { options.onSnapshot(buildReport(true)); } catch {}
  };

  emitProgress({ phase: 'discovering', percent: 3, pagesScanned: 0, discoveredPages: 1, checksRun: 0, issuesFound: 0, currentUrl: firstUrl.href });
  await waitIfPaused();
  const sitemapUrls = await discoverSitemapUrls(context, firstUrl, maxPages);
  throwIfAborted();
  for (const candidate of sitemapUrls) {
    const key = crawlKey(candidate);
    if (!queued.has(key)) { queued.add(key); queue.push(candidate); }
  }
  emitProgress({ phase: 'scanning', percent: 6, pagesScanned: 0, discoveredPages: queued.size, checksRun: 0, issuesFound: 0, currentUrl: firstUrl.href });

  // Deep QA runs adaptive user journeys and captures video/trace. Core deliberately skips
  // flows so the default answer arrives quickly and only reports high-confidence signals.
  if (scanMode === 'deep') {
    // Prioritize the v0.8.x user-flow checks before a potentially large site crawl.
    // This guarantees useful Flow QA results even when a large site reaches its scan budget.
    await waitIfPaused();
    throwIfAborted();
    emitProgress({ phase: 'flows', percent: 6, pagesScanned: 0, discoveredPages: queued.size, checksRun, issuesFound: allIssues.length, currentUrl: firstUrl.href, estimatedRemainingMs: null });
    let flowContext;
    try {
      flowContext = await browser.newContext({ ...contextOptions, recordVideo: { dir: artifactDir, size: { width: 390, height: 844 } } });
      await flowContext.tracing.start({ screenshots: true, snapshots: true, sources: false }).catch(() => {});
      const flowResult = await runSafeFlows({
        context: flowContext, startUrl: firstUrl.href, timeout, signal, waitIfPaused,
        onProgress: (state) => emitProgress({
          ...state, pagesScanned: pagesCompleted, discoveredPages: queued.size,
          checksRun, issuesFound: allIssues.length
        })
      });
      userFlows = flowResult.flows;
      allIssues.push(...flowResult.issues);
      allChecks.push(...flowResult.checks);
      checksRun += flowResult.checksRun;
      checksPassed += flowResult.checksPassed;
      emitSnapshot();
    } catch (error) {
      throwIfAborted();
      allIssues.push(issue('medium', 'RELIABILITY', 'Flow QA engine could not finish', 'BugHunt could not complete the safe user-flow pass.', String(error?.message || error).slice(0, 300), firstUrl.href, 'rel-flow-engine-failure'));
    } finally {
      if (flowContext) {
        await flowContext.tracing.stop({ path: join(artifactDir, 'flow-trace.zip') }).catch(() => {});
        await flowContext.close().catch(() => {});
      }
    }

  }

  emitProgress({ phase: 'scanning', percent: scanMode === 'deep' ? 20 : 6, pagesScanned: 0, discoveredPages: queued.size, checksRun, issuesFound: allIssues.length, currentUrl: firstUrl.href, estimatedRemainingMs: null });

  // ETA must be based on crawl time only. Startup, sitemap discovery and Flow QA can
  // take minutes and made the first-page estimate wildly pessimistic. Wait for a
  // useful sample before exposing ETA, then cap it at the scan's remaining budget.
  const crawlStartedActiveMs = activeElapsedMs();
  const etaSamplePages = Math.max(4, concurrency * 2);
  const throughputSamples = [];
  let previousBatchCompletedAt = crawlStartedActiveMs;
  let previousBatchPages = 0;
  const templateCounts = new Map();

  const inspectOne = async (current) => {
    await waitIfPaused();
    throwIfAborted();
    const page = await context.newPage();
    let timer;
    try {
      const key = templateKey(current);
      const priorTemplateCount = templateCounts.get(key) || 0;
      templateCounts.set(key, priorTemplateCount + 1);
      const inspection = inspectPage(page, current, timeout, scanMode, priorTemplateCount > 0);
      inspection.catch(() => {});
      const hardTimeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Page scan exceeded ${Math.round((timeout + 7500) / 1000)} seconds`)), timeout + 7500);
      });
      const result = await Promise.race([inspection, hardTimeout]);
      const slug = Buffer.from(crawlKey(current)).toString('base64url').slice(0, 36);
      const screenshotWorthy = result.issues?.some((item) => scanMode === 'deep' || (item.confidence === 'confirmed' && ['critical', 'high'].includes(item.severity)));
      if (screenshotWorthy) {
        const screenshotName = `page-${slug}.png`;
        await page.screenshot({ path: join(artifactDir, screenshotName), fullPage: true }).catch(() => {});
        const screenshot = artifactUrl(scanId, screenshotName);
        result.issues = result.issues.map((item) => ({ ...item, screenshot }));
      }
      result.networkEvidence = {
        consoleErrors: result.diagnostics?.consoleErrors || [],
        pageErrors: result.diagnostics?.pageErrors || [],
        failedRequests: result.diagnostics?.failedRequests || [],
        badResponses: result.diagnostics?.badResponses || []
      };
      return { current, result, pageVideo: page.video() };
    } catch (error) {
      throwIfAborted();
      return { current, error };
    } finally {
      clearTimeout(timer);
      await page.close().catch(() => {});
    }
  };

  try {
    while (queue.length && visited.size < maxPages) {
      await waitIfPaused();
      throwIfAborted();
      if (activeElapsedMs() >= crawlDeadlineMs) {
        timeBudgetReached = true;
        stopReason = 'time_budget';
        break;
      }
      const batch = [];
      while (queue.length && batch.length < concurrency && visited.size < maxPages && activeElapsedMs() < crawlDeadlineMs) {
        const current = queue.shift();
        const key = crawlKey(current);
        if (visited.has(key)) continue;
        visited.add(key);
        batch.push(current);
      }
      if (!batch.length) continue;

      const results = await Promise.all(batch.map(inspectOne));
      throwIfAborted();
      const batchFinishedAt = activeElapsedMs();
      const batchDuration = Math.max(1, batchFinishedAt - previousBatchCompletedAt);
      const batchPages = Math.max(1, batch.length);
      throughputSamples.push(batchDuration / batchPages);
      while (throughputSamples.length > 8) throughputSamples.shift();
      previousBatchCompletedAt = batchFinishedAt;
      previousBatchPages += batchPages;
      const batchErrors = results.filter((entry) => entry.error).length;
      const batchPerPage = batchDuration / batchPages;
      if (scanMode !== 'deep') {
        if (batchErrors === 0 && batchPerPage < 4500 && concurrency < concurrencyMax) concurrency += 1;
        else if ((batchErrors / batchPages > 0.25 || batchPerPage > 12000) && concurrency > 1) concurrency -= 1;
      }
      for (const entry of results) {
        throwIfAborted();
        const { current, result, error } = entry;
        if (result) {
          allIssues.push(...result.issues);
          checksRun += result.checksRun;
          checksPassed += result.checksPassed;
          allChecks.push(...result.checks);
          pageMetrics.push({ url: current.href, finalUrl: result.finalUrl, httpStatus: result.httpStatus, checksRun: result.checksRun, checksPassed: result.checksPassed, diagnostics: result.networkEvidence, ...result.metrics });
          for (const href of result.links) {
            try {
              const candidate = new URL(href, current);
              candidate.hash = '';
              if (!isCrawlableUrl(candidate, firstUrl.origin)) continue;
              const candidateKey = crawlKey(candidate);
              if (!visited.has(candidateKey) && !queued.has(candidateKey) && queued.size < maxPages * 4) {
                queued.add(candidateKey);
                queue.push(candidate);
              }
            } catch {}
          }
        } else {
          const message = error instanceof Error ? error.message : 'Unknown page scan error';
          allIssues.push(issue('critical', 'RELIABILITY', 'Page could not be scanned', 'The automated browser could not complete navigation.', message.slice(0, 300), current.href, 'rel-scan-failure'));
          checksRun += 1;
          allChecks.push({ checkId: 'rel-scan-failure', severity: 'critical', category: 'RELIABILITY', title: 'Page could not be scanned', detail: 'The automated browser could not complete navigation.', confidence: 'confirmed', passed: false, page: current.href });
        }
        pagesCompleted += 1;
        const knownTotal = Math.min(maxPages, Math.max(pagesCompleted, queued.size));
        const progressRatio = knownTotal ? pagesCompleted / knownTotal : 0;
        const progressBase = scanMode === 'deep' ? 20 : 6;
        const progressSpan = scanMode === 'deep' ? 74 : 88;
        const percent = Math.max(progressBase, Math.min(94, Math.round(progressBase + progressRatio * progressSpan)));
        const elapsedMs = activeElapsedMs();
        const crawlElapsedMs = Math.max(0, elapsedMs - crawlStartedActiveMs);
        const remainingPages = Math.max(0, knownTotal - pagesCompleted);
        const recentSamples = throughputSamples.slice(-6).sort((a, b) => a - b);
        const recentPerPage = recentSamples.length
          ? recentSamples[Math.floor(recentSamples.length / 2)]
          : (pagesCompleted ? crawlElapsedMs / pagesCompleted : 0);
        const rawEtaMs = pagesCompleted >= etaSamplePages && recentPerPage
          ? Math.max(0, Math.round(recentPerPage * remainingPages))
          : null;
        const remainingBudgetMs = Math.max(0, crawlDeadlineMs - elapsedMs);
        const etaLimitedByBudget = Number.isFinite(rawEtaMs) && rawEtaMs > remainingBudgetMs;
        const estimatedRemainingMs = Number.isFinite(rawEtaMs)
          ? Math.min(rawEtaMs, remainingBudgetMs)
          : null;
        emitProgress({
          phase: 'scanning', percent, pagesScanned: pagesCompleted, discoveredPages: queued.size,
          pageLimit: maxPages, checksRun, issuesFound: allIssues.length, currentUrl: current.href,
          estimatedRemainingMs, etaLimitedByBudget, etaSamplePages, concurrency, scanMode
        });
      }
      emitSnapshot();
    }

    if (!stopReason && queue.length && visited.size >= maxPages) stopReason = 'page_limit';
  } finally {
    signal?.removeEventListener('abort', closeOnAbort);
    if (siteTraceEnabled) await context.tracing.stop({ path: join(artifactDir, 'site-trace.zip') }).catch(() => {});
    await context.close().catch(() => {});
  }

  throwIfAborted();
  await waitIfPaused();
  emitProgress({ phase: 'analyzing', percent: 96, pagesScanned: pagesCompleted, discoveredPages: queued.size, pageLimit: maxPages, checksRun, issuesFound: allIssues.length, currentUrl: '' });
  const report = buildReport(false);
  report.evidence.artifacts = await listArtifacts(scanId);
  return report;
}

export async function closeBrowser() {
  await resetBrowser();
}
