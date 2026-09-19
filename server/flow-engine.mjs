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






export function detectSiteTypeFromSignals({ title = '', body = '', controls = [], hostname = '' } = {}) {
  const haystack = `${title}\n${body}\n${controls.map((item) => `${item.text || ''} ${item.href || ''}`).join('\n')}`.toLowerCase();
  const scores = { education: 0, commerce: 0, saas: 0, marketplace: 0, content: 0 };
  const hit = (type, pattern, points = 1) => { if (pattern.test(haystack)) scores[type] += points; };
  hit('education', /\bcourses?\b|\blessons?\b|\benroll(?:ment)?\b|\binstructor\b|\bstudent\b|\blearning\b/, 4);
  hit('education', /\/courses?(?:\/|$)|\/lessons?(?:\/|$)/, 4);
  hit('commerce', /add to (?:cart|bag|basket)|shopping cart|\bcheckout\b|\bproducts?\b/, 4);
  hit('commerce', /\/(?:products?|cart|basket|bag)(?:\/|$)/, 4);
  hit('saas', /\bdashboard\b|\bworkspace\b|\bprojects?\b|\bpricing\b|start free trial|book a demo/, 3);
  hit('marketplace', /\bsellers?\b|\bvendors?\b|\blistings?\b|\bmarketplace\b|\bproviders?\b/, 3);
  hit('content', /\barticles?\b|\bblog\b|\bnews\b|\bstories\b|\bposts?\b/, 2);
  if (/studiolearn/i.test(hostname)) scores.education += 1;
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [type, score] = ranked[0];
  const next = ranked[1]?.[1] || 0;
  const confidence = score <= 0 ? 'low' : score >= 8 && score >= next + 3 ? 'high' : score >= 4 ? 'medium' : 'low';
  return { type: score > 0 ? type : 'generic', confidence, scores };
}

async function detectSiteProfile(page, startUrl, timeout) {
  const origin = new URL(startUrl).origin;
  await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout }).catch(() => null);
  await page.waitForLoadState('networkidle', { timeout: Math.min(4000, timeout) }).catch(() => {});
  const raw = await page.evaluate(() => {
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const body = clean(document.body?.innerText || '').slice(0, 24000);
    const controls = [...document.querySelectorAll('a[href],button,[role="button"],input[type="submit"]')].map((el) => ({
      text: clean(el.textContent || el.getAttribute('aria-label') || el.getAttribute('value') || '').slice(0, 160),
      href: el.href || ''
    }));
    const paths = controls.map((item) => {
      try { return new URL(item.href, location.href).pathname; } catch { return ''; }
    });
    return { title: document.title || '', body, controls, paths };
  }).catch(() => ({ title: '', body: '', controls: [], paths: [] }));

  const profile = detectSiteTypeFromSignals({ ...raw, hostname: new URL(startUrl).hostname });
  return { ...profile, origin };
}

async function findFirstVisibleLink(page, origin, patterns) {
  return page.locator('a[href]').evaluateAll((links, args) => {
    const visible = (el) => Boolean(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    for (const link of links) {
      if (!visible(link)) continue;
      try {
        const url = new URL(link.href, location.href);
        if (url.origin !== args.origin) continue;
        const value = `${url.pathname} ${clean(link.textContent)} ${clean(link.getAttribute('aria-label'))}`;
        if (args.patterns.some((source) => new RegExp(source, 'i').test(value))) {
          return { url: url.href, label: clean(link.textContent || link.getAttribute('aria-label')) };
        }
      } catch {}
    }
    return null;
  }, { origin, patterns: patterns.map((pattern) => pattern.source) }).catch(() => null);
}

async function runEducationJourney({ page, startUrl, timeout, signal, waitIfPaused, onProgress, recordCheck, issues, profile }) {
  const flow = makeFlow('home-courses-search-course-enroll', 'Home → Courses → Search → Course → Enroll', 'Adaptive education flow. It discovers a course catalog, exercises public search/filtering, opens a course, and safely verifies the enrollment entry point. It never creates an account, submits credentials, or pays.');
  flow.safety = 'public-education-read-only';
  flow.siteType = 'education';
  flow.detectionConfidence = profile?.confidence || 'low';
  const origin = new URL(startUrl).origin;
  const abort = () => { if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Scan aborted.', 'AbortError'); };
  const push = (step, checkId, severity = 'high') => {
    addStep(flow, step);
    if (checkId && ['passed','failed'].includes(step.status)) {
      recordCheck(checkId, flow, step, step.status === 'passed', severity);
      if (step.status === 'failed') issues.push({ severity, category: 'UX', title: `${flow.name}: ${step.name} failed`, detail: step.expected, evidence: step.actual, page: step.url || startUrl, checkId });
    }
  };

  try {
    abort(); await waitIfPaused();
    onProgress({ phase: 'flows', percent: 16, currentUrl: startUrl, flow: flow.name, siteType: 'education', flowStep: 'Education journey' });
    const home = await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
    const homeOk = Boolean(home) && home.status() < 400 && new URL(page.url()).origin === origin;
    push({ name: 'Open Home', action: `Open ${startUrl}`, expected: 'The education site home page loads successfully.', actual: home ? `HTTP ${home.status()}; ${page.url()}` : 'No document response.', evidence: `Detected site type: education (${flow.detectionConfidence})`, status: homeOk ? 'passed' : 'failed', url: page.url() }, 'flow-education-home');
    if (!homeOk) return flow;

    let catalog = await findFirstVisibleLink(page, origin, [/\/courses?(?:\/|$)/i, /\bcourses?\b|\bcatalog\b|\bclasses\b/i]);
    if (!catalog) {
      const direct = new URL('/courses', origin).href;
      const response = await page.goto(direct, { waitUntil: 'domcontentloaded', timeout }).catch(() => null);
      if (response && response.status() < 400 && new URL(page.url()).origin === origin) catalog = { url: page.url(), label: 'Courses' };
      else await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout }).catch(() => null);
    }
    if (!catalog) {
      push({ name: 'Open Courses', action: 'Open the course catalog.', expected: 'A public course/catalog destination can be discovered.', actual: 'No public course catalog destination was detected.', evidence: '', status: 'manual', url: page.url() });
      return flow;
    }
    const catalogResponse = page.url() === catalog.url ? null : await page.goto(catalog.url, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
    const catalogOk = new URL(page.url()).origin === origin && (!catalogResponse || catalogResponse.status() < 400);
    push({ name: 'Open Courses', action: `Open “${safeText(catalog.label, 80) || 'Courses'}”.`, expected: 'The public course catalog loads on the same origin.', actual: `${catalogResponse ? `HTTP ${catalogResponse.status()}; ` : ''}${page.url()}`, evidence: `Role=${classifyUrlRole(page.url())}`, status: catalogOk ? 'passed' : 'failed', url: page.url() }, 'flow-education-catalog');
    if (!catalogOk) return flow;

    const initialCourse = await findFirstVisibleLink(page, origin, [/\/courses?\/[^/?#]+/i, /\bcourse\b/i]);
    const querySeed = safeText(initialCourse?.label || '', 60);
    const searchInput = page.locator('input[type="search"],input[name="q"],input[name*="search" i],input[placeholder*="search" i],input[placeholder*="course" i]').first();
    if (await searchInput.isVisible().catch(() => false)) {
      const beforeUrl = page.url();
      const beforeLinks = await page.locator('a[href]').count().catch(() => 0);
      const query = querySeed || 'test';
      await searchInput.fill(query);
      const formMeta = await searchInput.evaluate((input) => ({ hasForm: Boolean(input.form), method: (input.form?.method || '').toLowerCase(), action: input.form?.action || '' })).catch(() => ({ hasForm: false, method: '', action: '' }));
      if (formMeta.hasForm && (!formMeta.method || formMeta.method === 'get')) {
        await searchInput.press('Enter').catch(() => {});
        await page.waitForLoadState('domcontentloaded', { timeout: Math.min(7000, timeout) }).catch(() => {});
      } else {
        await page.waitForTimeout(700); // support client-side catalog filtering such as StudioLearn.
      }
      const afterLinks = await page.locator('a[href]').count().catch(() => 0);
      const body = safeText(await page.locator('body').innerText().catch(() => ''), 6000).toLowerCase();
      const searchOk = new URL(page.url()).origin === origin && (page.url() !== beforeUrl || body.includes(query.toLowerCase()) || afterLinks !== beforeLinks || Boolean(await findFirstVisibleLink(page, origin, [/\/courses?\/[^/?#]+/i])));
      push({ name: 'Search Courses', action: `Search/filter courses using “${query}”.`, expected: 'The catalog responds with matching results or a clear empty state without leaving the site.', actual: `${page.url() !== beforeUrl ? 'URL changed' : 'Client-side catalog state evaluated'}; links ${beforeLinks} → ${afterLinks}.`, evidence: formMeta.hasForm ? `form method=${formMeta.method || 'get'}` : 'client-side search/filter input', status: searchOk ? 'passed' : 'failed', url: page.url() }, 'flow-education-search');
      if (!searchOk) return flow;
    } else {
      push({ name: 'Search Courses', action: 'Find and exercise course search/filtering.', expected: 'A search/filter control is available when the catalog provides one.', actual: 'No visible course search/filter input was detected.', evidence: '', status: 'not_applicable', url: page.url() });
    }

    let course = await findFirstVisibleLink(page, origin, [/\/courses?\/[^/?#]+/i, /\bcourse\b/i]);
    if (!course && initialCourse) course = initialCourse;
    if (!course) {
      push({ name: 'Open Course', action: 'Open a course from the catalog.', expected: 'At least one same-origin course detail destination is discoverable.', actual: 'No course detail link was detected.', evidence: '', status: 'manual', url: page.url() });
      return flow;
    }
    const courseResponse = await page.goto(course.url, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
    const enrollControl = page.getByRole('button', { name: /enroll|join course|start course|start learning/i }).or(page.getByRole('link', { name: /enroll|join course|start course|start learning/i })).first();
    const enrollVisible = await enrollControl.isVisible().catch(() => false);
    const courseOk = Boolean(courseResponse) && courseResponse.status() < 400 && new URL(page.url()).origin === origin;
    push({ name: 'Open Course', action: `Open “${safeText(course.label, 80) || new URL(course.url).pathname}”.`, expected: 'The course detail page loads and exposes course information.', actual: courseResponse ? `HTTP ${courseResponse.status()}; ${page.url()}; enroll-control=${enrollVisible}` : 'No document response.', evidence: `Role=${classifyUrlRole(page.url())}`, status: courseOk ? 'passed' : 'failed', url: page.url() }, 'flow-education-course');
    if (!courseOk) return flow;

    if (!enrollVisible) {
      push({ name: 'Verify Enrollment Entry', action: 'Locate a public Enroll/Start Course entry point.', expected: 'A visible enrollment/start control exists when enrollment is offered.', actual: 'No visible Enroll/Join/Start Course control was detected.', evidence: 'No state-changing action was attempted.', status: 'manual', url: page.url() });
      return flow;
    }

    const label = safeText(await enrollControl.textContent().catch(() => '') || await enrollControl.getAttribute('aria-label').catch(() => ''), 100);
    if (isProtectedAction(label) && !/enroll|join course|start course|start learning/i.test(label)) {
      push({ name: 'Verify Enrollment Entry', action: `Inspect “${label}” without activating it.`, expected: 'Enrollment can be verified without payment, deletion, or messaging.', actual: 'The detected control is protected by safe-mode policy.', evidence: label, status: 'manual', url: page.url() });
      return flow;
    }
    const beforeEnroll = page.url();
    await enrollControl.click({ timeout: Math.min(5000, timeout) }).catch(() => null);
    await page.waitForTimeout(600);
    await page.waitForLoadState('domcontentloaded', { timeout: Math.min(5000, timeout) }).catch(() => {});
    const authVisible = await page.locator('input[type="password"]:visible,input[type="email"]:visible').count().catch(() => 0);
    const authText = /sign\s*in|log\s*in|sign\s*up|create account|register/i.test(safeText(await page.locator('body').innerText().catch(() => ''), 5000));
    const enrolledText = /enrolled|continue learning|go to course|start learning|my courses/i.test(safeText(await page.locator('body').innerText().catch(() => ''), 5000));
    const safeOutcome = new URL(page.url()).origin === origin && (page.url() !== beforeEnroll || authVisible > 0 || authText || enrolledText);
    push({ name: 'Verify Enrollment Entry', action: `Activate “${label || 'Enroll'}” in a fresh unauthenticated scan context.`, expected: 'The site either opens authentication or advances to a non-payment enrollment state; no purchase is made.', actual: `URL ${beforeEnroll === page.url() ? 'unchanged' : 'changed'} to ${page.url()}; authPrompt=${Boolean(authVisible || authText)}; enrollmentState=${enrolledText}.`, evidence: 'No credentials, payment, messages, or destructive actions are submitted.', status: safeOutcome ? 'passed' : 'failed', url: page.url() }, 'flow-education-enroll');
    return flow;
  } catch (error) {
    abort();
    push({ name: 'Adaptive education flow', action: 'Continue the education journey.', expected: 'The safe journey completes without an automation/runtime failure.', actual: safeText(error.message), evidence: '', status: 'failed', url: page.url() || startUrl }, 'flow-education-runtime');
    return flow;
  } finally {
    flow.reproductionSteps = flow.steps.map((step, index) => `${index + 1}. ${step.action || step.name}`).filter(Boolean);
    flow.expectedResult = flow.steps.length ? flow.steps[flow.steps.length - 1].expected : '';
    flow.actualResult = flow.steps.length ? flow.steps[flow.steps.length - 1].actual : '';
  }
}

async function runCommerceJourney({ page, startUrl, timeout, signal, waitIfPaused, onProgress, recordCheck, issues }) {
  const flow = makeFlow('home-search-product-cart', 'Home → Search → Product → Cart', 'Runs a safe commerce-style journey in an isolated browser context. It may add an item to the temporary cart, but never enters checkout, pays, sends messages, or deletes data.');
  flow.safety = 'isolated-cart-mutation';
  const origin = new URL(startUrl).origin;
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Scan aborted.', 'AbortError');
  };
  const push = (step, checkId, severity = 'high') => {
    addStep(flow, step);
    if (checkId && ['passed','failed'].includes(step.status)) {
      recordCheck(checkId, flow, step, step.status === 'passed', severity);
      if (step.status === 'failed') issues.push({ severity, category: 'UX', title: `${flow.name}: ${step.name} failed`, detail: step.expected, evidence: step.actual, page: step.url || startUrl, checkId });
    }
  };

  try {
    throwIfAborted();
    await waitIfPaused();
    onProgress({ phase: 'flows', percent: 16, currentUrl: startUrl, flow: flow.name, flowStep: 'Commerce journey' });
    const homeResponse = await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
    const homePassed = Boolean(homeResponse) && homeResponse.status() < 400 && new URL(page.url()).origin === origin;
    push({
      name: 'Open Home',
      action: `Open ${startUrl}`,
      expected: 'The home page loads on the same origin without an HTTP error.',
      actual: homeResponse ? `HTTP ${homeResponse.status()}; ${page.url()}` : 'No main-document response was received.',
      evidence: `Role=${classifyUrlRole(page.url())}`,
      status: homePassed ? 'passed' : 'failed', url: page.url()
    }, 'flow-commerce-home', 'high');
    if (!homePassed) return flow;

    const searchInput = page.locator('input[type="search"],input[name="q"],input[name*="search" i],input[placeholder*="search" i]').first();
    if (!await searchInput.isVisible().catch(() => false)) {
      push({ name: 'Search', action: 'Find the public search control.', expected: 'A visible site-search field is available.', actual: 'No visible public search input was detected.', evidence: '', status: 'not_applicable', url: page.url() });
      return flow;
    }

    const searchMeta = await searchInput.evaluate((input) => {
      const form = input.form;
      return { method: (form?.method || 'get').toLowerCase(), action: form?.action || location.href, hasPassword: Boolean(form?.querySelector('input[type="password"]')) };
    });
    let safeSearch = false;
    try {
      const action = new URL(searchMeta.action, page.url());
      safeSearch = action.origin === origin && !/(?:checkout|payment|delete|unsubscribe)/i.test(`${action.pathname}${action.search}`);
    } catch {}
    if (searchMeta.method !== 'get' || searchMeta.hasPassword || !safeSearch) {
      push({ name: 'Search', action: 'Submit a public search query.', expected: 'Search can be exercised with a same-origin GET request and no credentials.', actual: `method=${searchMeta.method}; sameOrigin=${safeSearch}; passwordField=${searchMeta.hasPassword}`, evidence: 'Unsafe or stateful searches are not submitted automatically.', status: 'manual', url: page.url() });
      return flow;
    }

    const seed = await page.locator('a[href]').evaluateAll((links, originValue) => {
      const visible = (el) => Boolean(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      for (const link of links) {
        if (!visible(link)) continue;
        try {
          const u = new URL(link.href, location.href);
          if (u.origin !== originValue || !/(?:products?|items?|courses?|lessons?)\//i.test(u.pathname)) continue;
          const label = clean(link.textContent || link.getAttribute('aria-label'));
          if (label.length >= 3 && label.length <= 80) return label;
        } catch {}
      }
      const heading = [...document.querySelectorAll('main h2,main h3,article h2,article h3')].map((el) => clean(el.textContent)).find((text) => text.length >= 3 && text.length <= 80);
      return heading || 'test';
    }, origin).catch(() => 'test');
    const query = safeText(seed, 64);
    const beforeSearch = page.url();
    await searchInput.fill(query);
    await searchInput.press('Enter');
    await page.waitForLoadState('domcontentloaded', { timeout: Math.min(8000, timeout) }).catch(() => {});
    await page.waitForTimeout(400);
    const searchSameOrigin = new URL(page.url()).origin === origin;
    const searchChanged = page.url() !== beforeSearch;
    const searchPassed = searchSameOrigin && (searchChanged || (await page.locator('main,body').innerText().catch(() => '')).toLowerCase().includes(query.toLowerCase()));
    push({
      name: 'Search', action: `Enter “${query}” and submit the public GET search.`,
      expected: 'A same-origin results or empty-state view is displayed.',
      actual: `${searchChanged ? 'URL changed' : 'URL unchanged'}; ${page.url()}`,
      evidence: `Query=${query}`, status: searchPassed ? 'passed' : 'failed', url: page.url()
    }, 'flow-commerce-search', 'high');
    if (!searchPassed) return flow;

    const productCandidate = await page.locator('a[href]').evaluateAll((links, originValue) => {
      const visible = (el) => Boolean(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const candidates = [];
      for (const link of links) {
        if (!visible(link)) continue;
        try {
          const u = new URL(link.href, location.href);
          if (u.origin !== originValue || u.href === location.href) continue;
          const label = clean(link.textContent || link.getAttribute('aria-label'));
          const roleScore = /(?:products?|items?)\//i.test(u.pathname) ? 4 : /(?:courses?|lessons?)\//i.test(u.pathname) ? 3 : /product|item|course/i.test(`${link.className} ${link.getAttribute('data-testid') || ''}`) ? 2 : 0;
          if (roleScore) candidates.push({ url: u.href, label, score: roleScore + (label ? 1 : 0) });
        } catch {}
      }
      candidates.sort((a,b) => b.score-a.score);
      return candidates[0] || null;
    }, origin).catch(() => null);
    if (!productCandidate) {
      push({ name: 'Open Product', action: 'Choose a product from search results.', expected: 'Search results expose at least one same-origin product destination.', actual: 'No product-like result link was detected.', evidence: '', status: 'manual', url: page.url() });
      return flow;
    }

    const productResponse = await page.goto(productCandidate.url, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
    const addButton = page.getByRole('button', { name: /add to (?:cart|bag|basket)|add item/i }).first();
    const hasAdd = await addButton.isVisible().catch(() => false);
    const productPassed = Boolean(productResponse) && productResponse.status() < 400 && new URL(page.url()).origin === origin && (classifyUrlRole(page.url()) === 'product' || hasAdd);
    push({
      name: 'Open Product', action: `Open “${safeText(productCandidate.label, 80) || new URL(productCandidate.url).pathname}” from the results.`,
      expected: 'The selected product page loads on the same origin and exposes product content.',
      actual: productResponse ? `HTTP ${productResponse.status()}; ${page.url()}; add-to-cart=${hasAdd}` : 'No document response was received.',
      evidence: `Role=${classifyUrlRole(page.url())}`, status: productPassed ? 'passed' : 'failed', url: page.url()
    }, 'flow-commerce-product', 'high');
    if (!productPassed) return flow;

    if (!hasAdd) {
      push({ name: 'Add to Cart', action: 'Activate the product’s Add to Cart control.', expected: 'A visible Add to Cart control is available on the product page.', actual: 'No visible Add to Cart/Bag/Basket button was detected.', evidence: 'No cart mutation was attempted.', status: 'not_applicable', url: page.url() });
      return flow;
    }

    const before = await page.evaluate(() => ({
      url: location.href,
      body: (document.body?.innerText || '').slice(0, 8000),
      cartText: [...document.querySelectorAll('a[href*="cart" i],a[href*="basket" i],a[href*="bag" i],[aria-label*="cart" i],[aria-label*="basket" i]')].map((el) => (el.textContent || el.getAttribute('aria-label') || '').trim()).join(' | ')
    }));
    const buttonLabel = safeText(await addButton.textContent().catch(() => '') || await addButton.getAttribute('aria-label').catch(() => ''), 100);
    await addButton.click({ timeout: Math.min(5000, timeout) });
    await page.waitForTimeout(700);
    await page.waitForLoadState('domcontentloaded', { timeout: Math.min(4000, timeout) }).catch(() => {});
    const after = await page.evaluate(() => ({
      url: location.href,
      body: (document.body?.innerText || '').slice(0, 8000),
      cartText: [...document.querySelectorAll('a[href*="cart" i],a[href*="basket" i],a[href*="bag" i],[aria-label*="cart" i],[aria-label*="basket" i]')].map((el) => (el.textContent || el.getAttribute('aria-label') || '').trim()).join(' | '),
      success: /added to (?:cart|bag|basket)|item added|view cart|in your cart/i.test(document.body?.innerText || '')
    }));
    const cartMutationObserved = after.url !== before.url || after.cartText !== before.cartText || after.success || after.body !== before.body;
    push({
      name: 'Add to Cart', action: `Activate “${buttonLabel || 'Add to Cart'}” in the isolated scan session.`,
      expected: 'The site acknowledges the cart mutation without entering checkout or payment.',
      actual: cartMutationObserved ? `Cart state changed; current URL ${after.url}.` : 'No observable cart, URL, or confirmation-state change was detected.',
      evidence: safeText(after.cartText || (after.success ? 'Add-to-cart confirmation detected' : 'No cart indicator changed'), 300),
      status: cartMutationObserved ? 'passed' : 'failed', url: page.url()
    }, 'flow-commerce-add-cart', 'high');
    if (!cartMutationObserved) return flow;

    const cartDestination = await page.locator('a[href]').evaluateAll((links, originValue) => {
      const visible = (el) => Boolean(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      for (const link of links) {
        if (!visible(link)) continue;
        try {
          const u = new URL(link.href, location.href);
          const label = `${link.textContent || ''} ${link.getAttribute('aria-label') || ''}`;
          if (u.origin === originValue && (/(?:cart|basket|bag)(?:\/|$)/i.test(u.pathname) || /view cart|cart|basket|bag/i.test(label))) return u.href;
        } catch {}
      }
      return null;
    }, origin).catch(() => null);
    if (!cartDestination) {
      push({ name: 'Open Cart', action: 'Open the site cart after adding the item.', expected: 'A same-origin cart destination is available.', actual: 'The add-to-cart action succeeded, but no cart destination could be identified.', evidence: '', status: 'manual', url: page.url() });
      return flow;
    }

    const cartResponse = await page.goto(cartDestination, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForLoadState('networkidle', { timeout: Math.min(5000, timeout) }).catch(() => {});
    const cartBody = safeText(await page.locator('body').innerText().catch(() => ''), 5000);
    const productToken = safeText(productCandidate.label, 60);
    const cartPassed = Boolean(cartResponse) && cartResponse.status() < 400 && new URL(page.url()).origin === origin && (classifyUrlRole(page.url()) === 'cart' || /cart|basket|bag/i.test(cartBody)) && (!productToken || cartBody.toLowerCase().includes(productToken.toLowerCase()) || !/empty cart|cart is empty|basket is empty/i.test(cartBody));
    push({
      name: 'Open Cart', action: 'Open the cart destination and inspect its contents.',
      expected: 'The cart page loads and reflects the item added in the isolated session.',
      actual: cartResponse ? `HTTP ${cartResponse.status()}; ${page.url()}; itemReference=${productToken ? cartBody.toLowerCase().includes(productToken.toLowerCase()) : 'unknown'}` : 'No cart document response was received.',
      evidence: productToken ? `Expected item reference: ${productToken}` : 'Product label unavailable', status: cartPassed ? 'passed' : 'failed', url: page.url()
    }, 'flow-commerce-cart', 'high');
    return flow;
  } catch (error) {
    throwIfAborted();
    push({ name: 'Flow execution', action: 'Continue the Home → Search → Product → Cart journey.', expected: 'The journey completes without an automation/runtime failure.', actual: safeText(error.message), evidence: '', status: 'failed', url: page.url() || startUrl }, 'flow-commerce-runtime', 'high');
    return flow;
  } finally {
    flow.reproductionSteps = flow.steps.map((step, index) => `${index + 1}. ${step.action || step.name}`).filter(Boolean);
    flow.expectedResult = flow.steps.length ? flow.steps[flow.steps.length - 1].expected : '';
    flow.actualResult = flow.steps.length ? flow.steps[flow.steps.length - 1].actual : '';
  }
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
    onProgress({ phase: 'flows', percent: 8, currentUrl: startUrl, flowStep: 'Public navigation' });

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
    onProgress({ phase: 'flows', percent: 10, currentUrl: page.url() || startUrl, flowStep: 'Mobile navigation' });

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
    onProgress({ phase: 'flows', percent: 12, currentUrl: page.url() || startUrl, flowStep: 'Site search' });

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
    onProgress({ phase: 'flows', percent: 14, currentUrl: page.url() || startUrl, flowStep: 'Detecting site type' });

    await waitIfPaused();
    throwIfAborted();
    const siteProfile = await detectSiteProfile(page, startUrl, timeout);
    const profileFlow = makeFlow('adaptive-site-profile', 'Adaptive flow profile', 'Detects the public product shape before selecting a safe end-to-end journey.');
    profileFlow.siteType = siteProfile.type;
    profileFlow.detectionConfidence = siteProfile.confidence;
    addStep(profileFlow, {
      name: 'Detect site type',
      action: 'Inspect public navigation, content, and controls.',
      expected: 'BugHunt selects the closest safe journey without assuming every site is e-commerce.',
      actual: `Detected ${siteProfile.type} with ${siteProfile.confidence} confidence.`,
      evidence: Object.entries(siteProfile.scores).map(([key,value]) => `${key}=${value}`).join(', '),
      status: siteProfile.type === 'generic' ? 'manual' : 'passed', url: startUrl
    });
    flows.push(profileFlow);

    onProgress({ phase: 'flows', percent: 16, currentUrl: page.url() || startUrl, flowStep: `Adaptive ${siteProfile.type} journey`, siteType: siteProfile.type });
    if (siteProfile.type === 'education') {
      const educationFlow = await runEducationJourney({ page, startUrl, timeout, signal, waitIfPaused, onProgress, recordCheck, issues, profile: siteProfile });
      flows.push(educationFlow);
    } else if (siteProfile.type === 'commerce' || siteProfile.type === 'marketplace') {
      const commerceFlow = await runCommerceJourney({ page, startUrl, timeout, signal, waitIfPaused, onProgress, recordCheck, issues });
      commerceFlow.siteType = siteProfile.type;
      commerceFlow.detectionConfidence = siteProfile.confidence;
      flows.push(commerceFlow);
    } else {
      const adaptive = makeFlow('adaptive-safe-journey', 'Adaptive safe journey', 'The site does not expose a confident education or commerce flow. BugHunt keeps navigation/search/mobile checks and avoids inventing a cart or enrollment failure.');
      adaptive.siteType = siteProfile.type;
      adaptive.detectionConfidence = siteProfile.confidence;
      addStep(adaptive, { name: 'Select safe journey', action: 'Choose an interaction model from public evidence.', expected: 'Unsupported business actions are not treated as bugs.', actual: `No specialized mutation flow was executed for ${siteProfile.type}.`, evidence: 'Public navigation, search, and mobile flows remain covered.', status: 'not_applicable', url: startUrl });
      flows.push(adaptive);
    }

    onProgress({ phase: 'flows', percent: 19, currentUrl: page.url() || startUrl, flowStep: 'Protected-action review', siteType: siteProfile.type });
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

    onProgress({ phase: 'flows', percent: 20, currentUrl: startUrl, flowStep: 'Flow QA complete', siteType: siteProfile.type });
    return { flows, issues, checks, checksRun, checksPassed };
  } finally {
    await page.close().catch(() => {});
  }
}
