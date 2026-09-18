import { chromium } from 'playwright';
import { assertPublicUrl } from './security.mjs';

const severityWeight = { critical: 18, high: 10, medium: 5, low: 2 };
const categories = ['PERFORMANCE', 'ACCESSIBILITY', 'MOBILE UX', 'SECURITY', 'RELIABILITY'];
let browserPromise;

function getBrowser() {
  browserPromise ||= chromium.launch({ headless: true, chromiumSandbox: false });
  return browserPromise;
}

function issue(severity, category, title, detail, evidence, page) {
  return { severity, category, title, detail, evidence: evidence || '', page };
}

function deduplicate(issues) {
  const seen = new Map();
  for (const item of issues) {
    const key = `${item.category}:${item.title}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()].sort((a, b) => severityWeight[b.severity] - severityWeight[a.severity]);
}

function scoreFor(issues, category) {
  const relevant = issues.filter((item) => item.category === category);
  return Math.max(0, 100 - relevant.reduce((sum, item) => sum + severityWeight[item.severity], 0));
}

async function inspectPage(page, target, timeout) {
  const pageIssues = [];
  const failedRequests = [];
  const consoleErrors = [];
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()} — ${request.failure()?.errorText || 'failed'}`));
  page.on('console', (entry) => { if (entry.type() === 'error') consoleErrors.push(entry.text()); });

  const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout });
  await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
  const finalUrl = new URL(page.url());
  if (finalUrl.origin !== target.origin) pageIssues.push(issue('medium', 'RELIABILITY', 'Page redirects to another origin', 'Confirm the cross-domain redirect is intentional and preserves user trust.', finalUrl.origin, target.href));
  if (!response) pageIssues.push(issue('critical', 'RELIABILITY', 'No document response received', 'The browser did not receive a main document response.', '', target.href));
  else if (response.status() >= 500) pageIssues.push(issue('critical', 'RELIABILITY', `Server returned ${response.status()}`, 'The page cannot reliably serve users.', response.statusText(), target.href));
  else if (response.status() >= 400) pageIssues.push(issue('high', 'RELIABILITY', `Page returned ${response.status()}`, 'The requested page is not available to users.', response.statusText(), target.href));

  const headers = response?.headers() || {};
  if (!headers['content-security-policy']) pageIssues.push(issue('medium', 'SECURITY', 'Content Security Policy is missing', 'Add a restrictive CSP response header to reduce script-injection impact.', 'No content-security-policy header', target.href));
  if (target.protocol === 'https:' && !headers['strict-transport-security']) pageIssues.push(issue('medium', 'SECURITY', 'HSTS is missing', 'Tell browsers to use HTTPS for future visits.', 'No strict-transport-security header', target.href));
  if (!headers['x-content-type-options']) pageIssues.push(issue('low', 'SECURITY', 'MIME sniffing protection is missing', 'Add X-Content-Type-Options: nosniff.', 'No x-content-type-options header', target.href));
  if (!headers['referrer-policy']) pageIssues.push(issue('low', 'SECURITY', 'Referrer Policy is missing', 'Set a privacy-preserving referrer policy.', 'No referrer-policy header', target.href));

  const data = await page.evaluate(() => {
    const visible = (element) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(visible).map((node) => Number(node.tagName[1]));
    let headingSkips = 0;
    for (let index = 1; index < headings.length; index += 1) if (headings[index] - headings[index - 1] > 1) headingSkips += 1;
    const controls = [...document.querySelectorAll('button,input:not([type="hidden"]),select,textarea')].filter(visible);
    const unlabeled = controls.filter((control) => {
      const idLabel = control.id && document.querySelector(`label[for="${CSS.escape(control.id)}"]`);
      return !idLabel && !control.closest('label') && !control.getAttribute('aria-label') && !control.getAttribute('aria-labelledby') && !(control.tagName === 'BUTTON' && control.textContent.trim());
    }).length;
    const smallTargets = controls.filter((control) => { const rect = control.getBoundingClientRect(); return rect.width < 44 || rect.height < 44; }).length;
    const navigation = performance.getEntriesByType('navigation')[0];
    const resources = performance.getEntriesByType('resource');
    const links = [...document.querySelectorAll('a[href]')].map((link) => link.href).filter(Boolean);
    return {
      title: document.title.trim(),
      lang: document.documentElement.lang,
      h1Count: document.querySelectorAll('h1').length,
      headingSkips,
      missingAlt: [...document.images].filter((image) => !image.hasAttribute('alt')).length,
      brokenImages: [...document.images].filter((image) => image.complete && image.naturalWidth === 0).length,
      unlabeled,
      smallTargets,
      horizontalOverflow: Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - window.innerWidth,
      domContentLoaded: navigation ? Math.round(navigation.domContentLoadedEventEnd) : null,
      loadTime: navigation ? Math.round(navigation.loadEventEnd) : null,
      transferBytes: Math.round(resources.reduce((sum, resource) => sum + (resource.transferSize || 0), 0)),
      resourceCount: resources.length,
      links
    };
  });

  if (!data.title) pageIssues.push(issue('medium', 'ACCESSIBILITY', 'Page title is missing', 'Give every page a concise, unique title.', 'document.title is empty', target.href));
  if (!data.lang) pageIssues.push(issue('medium', 'ACCESSIBILITY', 'Page language is not declared', 'Add a valid lang attribute to the html element.', '<html> has no lang attribute', target.href));
  if (data.h1Count !== 1) pageIssues.push(issue('medium', 'ACCESSIBILITY', 'Heading structure needs attention', 'Use one clear H1 for the page topic.', `${data.h1Count} H1 elements found`, target.href));
  if (data.headingSkips) pageIssues.push(issue('low', 'ACCESSIBILITY', 'Heading levels are skipped', 'Keep heading levels in a logical hierarchy.', `${data.headingSkips} skipped level${data.headingSkips === 1 ? '' : 's'}`, target.href));
  if (data.missingAlt) pageIssues.push(issue('medium', 'ACCESSIBILITY', 'Images are missing alt text', 'Add meaningful alt text or an empty alt for decorative images.', `${data.missingAlt} image${data.missingAlt === 1 ? '' : 's'}`, target.href));
  if (data.unlabeled) pageIssues.push(issue('high', 'ACCESSIBILITY', 'Form controls are not labelled', 'Give every interactive control an accessible name.', `${data.unlabeled} control${data.unlabeled === 1 ? '' : 's'}`, target.href));
  if (data.smallTargets) pageIssues.push(issue('medium', 'MOBILE UX', 'Tap targets are too small', 'Increase interactive targets to at least 44 × 44 CSS pixels.', `${data.smallTargets} target${data.smallTargets === 1 ? '' : 's'}`, target.href));
  if (data.horizontalOverflow > 2) pageIssues.push(issue('high', 'MOBILE UX', 'Content overflows the mobile viewport', 'Prevent horizontal scrolling at a 390px viewport.', `${Math.round(data.horizontalOverflow)}px overflow`, target.href));
  if (data.brokenImages) pageIssues.push(issue('medium', 'RELIABILITY', 'Images failed to render', 'Repair missing or blocked image resources.', `${data.brokenImages} broken image${data.brokenImages === 1 ? '' : 's'}`, target.href));
  if (failedRequests.length) pageIssues.push(issue('medium', 'RELIABILITY', 'Network requests failed', 'Review failed assets and API calls.', failedRequests.slice(0, 3).join(' | '), target.href));
  if (consoleErrors.length) pageIssues.push(issue('low', 'RELIABILITY', 'Console errors were detected', 'Resolve client-side errors and rejected resources.', consoleErrors.slice(0, 3).join(' | ').slice(0, 500), target.href));
  if (data.domContentLoaded && data.domContentLoaded > 3000) pageIssues.push(issue('medium', 'PERFORMANCE', 'DOM content loads slowly', 'Reduce render-blocking work and server response time.', `${data.domContentLoaded}ms to DOMContentLoaded`, target.href));
  if (data.transferBytes > 3_000_000) pageIssues.push(issue('medium', 'PERFORMANCE', 'Page transfer size is heavy', 'Compress and defer non-critical assets.', `${(data.transferBytes / 1_000_000).toFixed(1)} MB transferred`, target.href));
  if (data.resourceCount > 120) pageIssues.push(issue('low', 'PERFORMANCE', 'Page makes many network requests', 'Bundle, defer, or remove non-critical resources.', `${data.resourceCount} resources`, target.href));
  return { issues: pageIssues, links: data.links, metrics: data, finalUrl: finalUrl.href, httpStatus: response?.status() || null };
}

export async function scanWebsite(rawUrl, options = {}) {
  const started = Date.now();
  const firstUrl = await assertPublicUrl(rawUrl);
  const maxPages = Math.max(1, Math.min(Number(options.maxPages) || 3, 5));
  const timeout = Math.max(5000, Math.min(Number(options.timeout) || 25000, 45000));
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'BugHuntBot/0.2 (+website quality audit)' });
  await context.route('**/*', async (route) => {
    const requestUrl = route.request().url();
    if (/^(data:|blob:|about:)/.test(requestUrl)) return route.continue();
    try { await assertPublicUrl(requestUrl); return route.continue(); }
    catch { return route.abort('blockedbyclient'); }
  });

  const queue = [firstUrl];
  const visited = new Set();
  const allIssues = [];
  const pageMetrics = [];
  try {
    while (queue.length && visited.size < maxPages) {
      const current = queue.shift();
      const key = `${current.origin}${current.pathname}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const page = await context.newPage();
      try {
        const result = await inspectPage(page, current, timeout);
        allIssues.push(...result.issues);
        pageMetrics.push({ url: current.href, finalUrl: result.finalUrl, httpStatus: result.httpStatus, ...result.metrics });
        for (const href of result.links.slice(0, 40)) {
          try {
            const candidate = new URL(href, current);
            candidate.hash = '';
            if (candidate.origin === firstUrl.origin && !visited.has(`${candidate.origin}${candidate.pathname}`) && !/\.(pdf|zip|jpe?g|png|gif|svg|webp)$/i.test(candidate.pathname)) queue.push(candidate);
          } catch {}
        }
      } catch (error) {
        allIssues.push(issue('critical', 'RELIABILITY', 'Page could not be scanned', 'The automated browser could not complete navigation.', error.message.slice(0, 300), current.href));
      } finally { await page.close(); }
    }
  } finally { await context.close(); }

  const issues = deduplicate(allIssues);
  const score = Math.max(0, 100 - issues.reduce((sum, item) => sum + severityWeight[item.severity], 0));
  const counts = { critical: 0, major: 0, minor: 0, passed: Math.max(0, categories.length * 5 - issues.length) };
  for (const item of issues) {
    if (item.severity === 'critical') counts.critical += 1;
    else if (item.severity === 'high' || item.severity === 'medium') counts.major += 1;
    else counts.minor += 1;
  }
  return {
    scanId: options.scanId || crypto.randomUUID(),
    target: firstUrl.href,
    browser: 'Chromium · mobile viewport',
    environment: options.environment || { browser: 'Chromium', viewport: { width: 390, height: 844 } },
    startedAt: new Date(started).toISOString(),
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    pagesScanned: visited.size,
    score,
    counts,
    signals: categories.slice(0, 4).map((category) => ({ key: category.toLowerCase().replaceAll(' ', '_'), label: category.replace(/\b\w/g, (char) => char.toUpperCase()), score: scoreFor(issues, category) })),
    issues,
    pages: pageMetrics
  };
}

export async function closeBrowser() {
  if (browserPromise) await (await browserPromise).close();
  browserPromise = null;
}
