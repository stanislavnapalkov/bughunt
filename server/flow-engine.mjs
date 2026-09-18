const rolePatterns = [
  ['checkout', /\/(?:checkout|payment)(?:\/|$)/i],
  ['cart', /\/(?:cart|basket|bag)(?:\/|$)/i],
  ['product', /\/(?:products?|items?|courses?|lessons?)\//i],
  ['search', /\/(?:search|results?)(?:\/|$)|[?&](?:q|query|search)=/i],
  ['login', /\/(?:login|sign-in|signin|auth)(?:\/|$)/i],
  ['registration', /\/(?:register|sign-up|signup)(?:\/|$)/i]
];

export function classifyUrlRole(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return 'other'; }
  if (url.pathname === '/' || !url.pathname) return 'home';
  const value = `${url.pathname}${url.search}`;
  return rolePatterns.find(([, pattern]) => pattern.test(value))?.[0] || 'content';
}

export function isProtectedAction(value) {
  return /(?:logout|log out|signout|sign out|delete|remove|unsubscribe|checkout|payment|place order|order|purchase|buy now)/i.test(String(value || ''));
}

function makeFlow(id, name, summary) {
  return { id, name, summary, safety: 'read-only', status: 'not_applicable', steps: [] };
}

function addStep(flow, step) {
  flow.steps.push(step);
  const statuses = flow.steps.map((item) => item.status);
  flow.status = statuses.includes('failed') ? 'failed'
    : statuses.includes('passed') ? (statuses.includes('manual') ? 'partial' : 'passed')
      : statuses.includes('manual') ? 'manual' : 'not_applicable';
}

function safeText(value, limit = 500) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

export async function runSafeFlows({ context, startUrl, timeout, signal, waitIfPaused = async () => {}, onProgress = () => {} }) {
  const flows = [];
  const issues = [];
  const checks = [];
  let checksRun = 0;
  let checksPassed = 0;
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Scan aborted.', 'AbortError');
  };
  const recordCheck = (id, flow, step, passed, severity = 'medium') => {
    checksRun += 1;
    if (passed) checksPassed += 1;
    checks.push({ checkId: id, severity, category: 'UX', title: `${flow.name}: ${step.name}`, detail: step.expected, passed, page: step.url || startUrl });
  };
  const page = await context.newPage();
  const consoleErrors = [];
  const failedRequests = [];
  page.on('console', (entry) => { if (entry.type() === 'error') consoleErrors.push(entry.text()); });
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()} — ${request.failure()?.errorText || 'failed'}`));

  try {
    throwIfAborted();
    await waitIfPaused();
    onProgress({ phase: 'flows', percent: 95, currentUrl: startUrl });

    const navigation = makeFlow('public-navigation', 'Public navigation', 'Opens the home page and follows a same-origin content destination without submitting data.');
    try {
      const response = await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout });
      await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
      const status = response?.status() || 0;
      const passed = Boolean(response) && status < 400;
      const homeStep = {
        name: 'Open home page', action: `Navigate to ${startUrl}`, expected: 'The public home page loads successfully.',
        actual: response ? `HTTP ${status}; final URL ${page.url()}` : 'No main document response was received.',
        evidence: safeText([...consoleErrors, ...failedRequests].slice(0, 3).join(' | ')) || `HTTP ${status || 'unknown'}`,
        status: passed ? 'passed' : 'failed', url: page.url()
      };
      addStep(navigation, homeStep);
      recordCheck('flow-home-load', navigation, homeStep, passed, 'high');
      if (!passed) issues.push({
        severity: 'high', category: 'UX', title: 'Public navigation flow failed',
        detail: 'A real user could not reliably open the starting page.', evidence: homeStep.actual, page: startUrl, checkId: 'flow-home-load'
      });

      if (passed) {
        const candidate = await page.locator('a[href]').evaluateAll((links, origin) => {
          const visible = (element) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
          for (const link of links) {
            if (!visible(link)) continue;
            try {
              const url = new URL(link.href, location.href);
              if (url.origin !== origin || url.hash || /\.(?:pdf|zip|jpe?g|png|gif|svg|webp|mp4|mp3)$/i.test(url.pathname)) continue;
              const label = (link.textContent || link.getAttribute('aria-label') || '').trim();
              if (/(?:logout|log out|sign out|delete|remove|unsubscribe|checkout|payment|place order|purchase)/i.test(`${url.pathname}${url.search} ${label}`)) continue;
              if (url.href !== location.href) return { url: url.href, label };
            } catch {}
          }
          return null;
        }, new URL(startUrl).origin).catch(() => null);
        if (candidate) {
          await waitIfPaused();
          const nextResponse = await page.goto(candidate.url, { waitUntil: 'domcontentloaded', timeout });
          const nextPassed = Boolean(nextResponse) && nextResponse.status() < 400 && new URL(page.url()).origin === new URL(startUrl).origin;
          const step = {
            name: 'Follow internal destination', action: `Open “${safeText(candidate.label, 80) || new URL(candidate.url).pathname}”`,
            expected: 'The destination stays on the site and loads without an HTTP error.',
            actual: nextResponse ? `HTTP ${nextResponse.status()}; ${page.url()}` : 'No document response was received.',
            evidence: `${classifyUrlRole(page.url())} page`, status: nextPassed ? 'passed' : 'failed', url: page.url()
          };
          addStep(navigation, step);
          recordCheck('flow-internal-navigation', navigation, step, nextPassed, 'high');
          if (!nextPassed) issues.push({ severity: 'high', category: 'UX', title: 'Internal navigation flow failed', detail: step.expected, evidence: step.actual, page: candidate.url, checkId: 'flow-internal-navigation' });
        } else {
          addStep(navigation, { name: 'Follow internal destination', action: 'Discover a safe same-origin link', expected: 'At least one usable internal destination is available.', actual: 'No safe visible internal link was detected.', evidence: '', status: 'manual', url: startUrl });
        }
      }
    } catch (error) {
      throwIfAborted();
      const step = { name: 'Open home page', action: `Navigate to ${startUrl}`, expected: 'The public home page loads successfully.', actual: safeText(error.message), evidence: '', status: 'failed', url: startUrl };
      addStep(navigation, step);
      recordCheck('flow-home-load', navigation, step, false, 'high');
      issues.push({ severity: 'high', category: 'UX', title: 'Public navigation flow failed', detail: step.expected, evidence: step.actual, page: startUrl, checkId: 'flow-home-load' });
    }
    flows.push(navigation);

    await waitIfPaused();
    throwIfAborted();
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout }).catch(() => null);
    const mobileMenu = makeFlow('mobile-menu', 'Mobile navigation menu', 'Exercises a visible menu toggle at the configured mobile viewport.');
    const menuButton = page.getByRole('button', { name: /menu|navigation|open nav/i }).first();
    if (await menuButton.isVisible().catch(() => false)) {
      try {
        const visibleBefore = await page.locator('nav a:visible,[role="navigation"] a:visible').count();
        await menuButton.click({ timeout: 3000 });
        await page.waitForTimeout(250);
        const expanded = await menuButton.getAttribute('aria-expanded');
        const visibleLinks = await page.locator('nav a:visible,[role="navigation"] a:visible').count();
        const passed = expanded === 'true' || visibleLinks > visibleBefore;
        const step = {
          name: 'Open mobile menu', action: 'Activate the detected menu control.', expected: 'Navigation choices become visible and the control exposes its state.',
          actual: `${visibleBefore} → ${visibleLinks} visible navigation links; aria-expanded=${expanded ?? 'not provided'}.`,
          evidence: safeText(await menuButton.getAttribute('aria-label') || await menuButton.textContent()), status: passed ? 'passed' : 'failed', url: page.url()
        };
        addStep(mobileMenu, step);
        recordCheck('flow-mobile-menu', mobileMenu, step, passed, 'medium');
        if (!passed) issues.push({ severity: 'medium', category: 'MOBILE UX', title: 'Mobile menu did not expose navigation', detail: step.expected, evidence: step.actual, page: page.url(), checkId: 'flow-mobile-menu' });
      } catch (error) {
        const step = { name: 'Open mobile menu', action: 'Activate the detected menu control.', expected: 'Navigation choices become visible.', actual: safeText(error.message), evidence: '', status: 'failed', url: page.url() };
        addStep(mobileMenu, step);
        recordCheck('flow-mobile-menu', mobileMenu, step, false, 'medium');
      }
    } else {
      addStep(mobileMenu, { name: 'Detect mobile menu', action: 'Look for an accessible menu control.', expected: 'A menu control is present when navigation is collapsed.', actual: 'No visible mobile menu button was detected; the site may use always-visible navigation.', evidence: '', status: 'not_applicable', url: page.url() });
    }
    flows.push(mobileMenu);

    await waitIfPaused();
    throwIfAborted();
    const search = makeFlow('site-search', 'Site search', 'Submits only a same-origin GET search with a synthetic query. POST searches and complex forms are not submitted.');
    const searchInput = page.locator('input[type="search"],input[name="q"],input[name*="search" i],input[placeholder*="search" i]').first();
    if (await searchInput.isVisible().catch(() => false)) {
      const metadata = await searchInput.evaluate((input) => {
        const form = input.form;
        return { method: (form?.method || 'get').toLowerCase(), action: form?.action || location.href, hasPassword: Boolean(form?.querySelector('input[type="password"]')) };
      });
      let safeAction = false;
      try {
        const actionUrl = new URL(metadata.action, page.url());
        safeAction = actionUrl.origin === new URL(startUrl).origin && !isProtectedAction(`${actionUrl.pathname}${actionUrl.search}`);
      } catch {}
      if (metadata.method !== 'get' || metadata.hasPassword || !safeAction) {
        addStep(search, { name: 'Submit a search query', action: 'Detected but not executed in read-only mode.', expected: 'Search can be tested without credentials or persistent side effects.', actual: `method=${metadata.method}; same-origin=${safeAction}; password field=${metadata.hasPassword}`, evidence: '', status: 'manual', url: page.url() });
      } else {
        const query = `bughunt-${Date.now().toString(36)}`;
        try {
          const beforeUrl = page.url();
          await searchInput.fill(query);
          await searchInput.press('Enter');
          await page.waitForLoadState('domcontentloaded', { timeout: Math.min(7000, timeout) }).catch(() => {});
          await page.waitForTimeout(350);
          const bodyText = safeText(await page.locator('body').innerText().catch(() => ''), 3000);
          const urlChanged = page.url() !== beforeUrl;
          const passed = new URL(page.url()).origin === new URL(startUrl).origin && (urlChanged || bodyText.toLowerCase().includes(query.toLowerCase()));
          const step = {
            name: 'Submit a search query', action: `Enter synthetic query “${query}” and submit the GET form.`,
            expected: 'The site responds on the same origin and exposes a results or empty-state view.',
            actual: `${urlChanged ? 'URL changed' : 'URL unchanged'}; final URL ${page.url()}.`,
            evidence: safeText([...consoleErrors, ...failedRequests].slice(-3).join(' | ')) || `Query reflected=${bodyText.toLowerCase().includes(query.toLowerCase())}`,
            status: passed ? 'passed' : 'failed', url: page.url()
          };
          addStep(search, step);
          recordCheck('flow-site-search', search, step, passed, 'high');
          if (!passed) issues.push({ severity: 'high', category: 'UX', title: 'Site search flow did not produce a clear response', detail: step.expected, evidence: step.actual, page: page.url(), checkId: 'flow-site-search' });
        } catch (error) {
          throwIfAborted();
          const step = { name: 'Submit a search query', action: 'Submit a synthetic GET search.', expected: 'A results or empty-state view appears.', actual: safeText(error.message), evidence: '', status: 'failed', url: page.url() };
          addStep(search, step);
          recordCheck('flow-site-search', search, step, false, 'high');
        }
      }
    } else {
      addStep(search, { name: 'Detect search', action: 'Look for a visible search input.', expected: 'Search is detected when the product offers it.', actual: 'No visible search field was detected on the public home page.', evidence: '', status: 'not_applicable', url: page.url() });
    }
    flows.push(search);

    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout }).catch(() => null);
    const protectedActions = makeFlow('protected-actions', 'State-changing flows', 'Identifies sensitive actions but deliberately does not execute them in public read-only mode.');
    const actionSummary = await page.evaluate(() => {
      const text = (node) => `${node.textContent || ''} ${node.getAttribute?.('aria-label') || ''}`.replace(/\s+/g, ' ').trim();
      const controls = [...document.querySelectorAll('button,a[href],input[type="submit"]')];
      const labels = controls.map(text);
      const count = (pattern) => labels.filter((label) => pattern.test(label)).length;
      return {
        authentication: count(/sign\s*in|log\s*in|register|sign\s*up/i),
        cart: count(/add to (?:cart|bag)|buy now/i),
        checkout: count(/checkout|place order|pay now|purchase/i),
        destructive: count(/delete|remove account|unsubscribe/i)
      };
    }).catch(() => ({ authentication: 0, cart: 0, checkout: 0, destructive: 0 }));
    const totalProtected = Object.values(actionSummary).reduce((sum, value) => sum + value, 0);
    addStep(protectedActions, {
      name: 'Detect protected actions', action: 'Inspect controls without activating them.',
      expected: 'Potentially persistent actions are reported for an authorized future scan.',
      actual: totalProtected ? `${actionSummary.authentication} authentication, ${actionSummary.cart} cart, ${actionSummary.checkout} checkout, ${actionSummary.destructive} destructive control(s) detected.` : 'No obvious state-changing controls were detected on the home page.',
      evidence: 'Safe mode forbids account creation, messages, cart mutation, checkout, payment, deletion, and unsubscribe actions.',
      status: totalProtected ? 'manual' : 'not_applicable', url: page.url()
    });
    flows.push(protectedActions);

    return { flows, issues, checks, checksRun, checksPassed };
  } finally {
    await page.close().catch(() => {});
  }
}
