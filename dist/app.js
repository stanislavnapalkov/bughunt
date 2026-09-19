(function () {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const form = $('#scanForm');
  const input = $('#urlInput');
  const message = $('#urlMessage');
  const empty = $('#scanEmpty');
  const progress = $('#scanProgress');
  const report = $('#report');
  const toast = $('#toast');
  const historyList = $('#historyList');
  const historyState = $('#historyState');
  const authDialog = $('#authDialog');
  const authForm = $('#authForm');
  const authMessage = $('#authMessage');
  const authOpen = $('#authOpen');
  const accountControls = $('#accountControls');
  let progressTimer = null;
  let progressPollTimer = null;
  let progressStartedAt = 0;
  let latestReport = null;
  let authMode = 'login';
  let authConfigured = false;
  let accountDeletionConfigured = false;
  let currentUser = null;
  let activeShareToken = '';
  let activeScan = null;


  function scanIsRunning() {
    return Boolean(activeScan?.running);
  }

  function scanButtonLabel() {
    return activeScan?.paused ? 'Paused' : 'Running';
  }

  function syncScanButtons() {
    $$('[data-scroll-scan]').forEach((button) => {
      button.textContent = scanIsRunning() ? scanButtonLabel() : 'Run a scan';
      button.classList.toggle('is-running', scanIsRunning());
      button.setAttribute('aria-label', scanIsRunning() ? 'Show running scan progress' : 'Run a scan');
    });
    const submit = form?.querySelector('button[type="submit"]');
    if (submit) {
      submit.innerHTML = scanIsRunning() ? `${scanButtonLabel()} <span aria-hidden="true">↗</span>` : 'Hunt bugs <span aria-hidden="true">→</span>';
      submit.setAttribute('aria-label', scanIsRunning() ? 'Show running scan progress' : 'Hunt bugs');
    }
    const stop = $('#stopScan');
    if (stop) {
      stop.hidden = !scanIsRunning();
      stop.disabled = Boolean(activeScan?.stopping);
      stop.textContent = activeScan?.stopping ? 'Stopping…' : 'Stop scan';
    }
    const pause = $('#pauseScan');
    if (pause) {
      pause.hidden = !scanIsRunning();
      pause.disabled = Boolean(activeScan?.changingPause || activeScan?.stopping);
      pause.textContent = activeScan?.changingPause ? 'Updating…' : activeScan?.paused ? 'Resume scan' : 'Pause scan';
      pause.setAttribute('aria-pressed', activeScan?.paused ? 'true' : 'false');
    }
    const interim = $('#viewInterimReport');
    if (interim) {
      interim.hidden = !scanIsRunning() || !activeScan?.paused;
      interim.disabled = Boolean(activeScan?.loadingPreview || activeScan?.stopping);
      interim.textContent = activeScan?.loadingPreview ? 'Loading…' : 'View interim report';
    }
  }

  function showActiveScan() {
    if (!scanIsRunning()) {
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => input.focus(), 450);
      return;
    }
    empty.hidden = true;
    progress.hidden = false;
    if (activeScan.lastState) applyProgress(activeScan.lastState);
    progress.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function safeUrl(value) {
    try {
      const candidate = /^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`;
      const url = new URL(candidate);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) return null;
      return url;
    } catch { return null; }
  }

  function showToast(text) {
    toast.textContent = text;
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 2200);
  }

  function renderAccount(user) {
    const authenticated = Boolean(user);
    currentUser = user || null;
    authOpen.hidden = authenticated;
    accountControls.hidden = !authenticated;
    $('#accountEmail').textContent = user?.email || '';
    $('#settingsEmail').textContent = user?.email || '';
  }

  function clearPrivateView() {
    latestReport = null;
    activeShareToken = '';
    report.hidden = true;
    progress.hidden = true;
    empty.hidden = false;
    history.replaceState({}, '', `${location.pathname}#top`);
  }

  function setAuthMode(mode) {
    authMode = mode;
    const signup = mode === 'signup';
    const recovery = mode === 'recover';
    $('#authTitle').textContent = recovery ? 'Recover password' : signup ? 'Create account' : 'Sign in';
    $('#authCopy').textContent = recovery ? 'We will email a time-limited recovery link if the account exists.' : signup ? 'Keep scan history connected to you on every device.' : 'Open your saved scans from any device.';
    $('#displayNameField').hidden = !signup;
    $('#passwordField').hidden = recovery;
    $('#authPassword').required = !recovery;
    $('#authPassword').autocomplete = signup ? 'new-password' : 'current-password';
    $('#authSubmit').textContent = recovery ? 'Send recovery email' : signup ? 'Create account' : 'Sign in';
    $('#authSwitch').textContent = recovery || signup ? 'Return to sign in' : 'New to BugHunt? Create an account';
    $('#forgotPassword').hidden = recovery || signup;
    authMessage.textContent = '';
    authMessage.className = 'auth-message';
  }

  async function loadSession() {
    try {
      const response = await fetch('/api/auth/session', { headers: { accept: 'application/json' } });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Account session is unavailable.');
      authConfigured = Boolean(payload.configured);
      accountDeletionConfigured = Boolean(payload.accountDeletionConfigured);
      renderAccount(payload.authenticated ? payload.user : null);
      if (!authConfigured) authOpen.title = 'Supabase Auth configuration is required';
    } catch {
      authConfigured = false;
      renderAccount(null);
    }
  }

  authOpen.addEventListener('click', () => {
    if (!authConfigured) return showToast('Account sign-in is being configured');
    setAuthMode('login');
    authDialog.showModal();
    setTimeout(() => $('#authEmail').focus(), 50);
  });
  $('#authClose').addEventListener('click', () => authDialog.close());
  $('#authSwitch').addEventListener('click', () => setAuthMode(authMode === 'login' ? 'signup' : 'login'));
  $('#forgotPassword').addEventListener('click', () => setAuthMode('recover'));
  authDialog.addEventListener('click', (event) => {
    if (event.target === authDialog) authDialog.close();
  });
  authForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = $('#authSubmit');
    submit.disabled = true;
    authMessage.textContent = authMode === 'recover' ? 'Requesting a secure recovery link…' : authMode === 'signup' ? 'Creating your account…' : 'Signing in…';
    authMessage.className = 'auth-message';
    try {
      const response = await fetch(`/api/auth/${authMode}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          email: $('#authEmail').value,
          password: $('#authPassword').value,
          displayName: $('#authDisplayName').value
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Authentication failed.');
      if (authMode === 'recover') {
        setAuthMode('login');
        authMessage.textContent = payload.message || 'If the account exists, a recovery email has been sent.';
        authMessage.className = 'auth-message success';
        return;
      }
      if (payload.requiresConfirmation) {
        authMessage.textContent = 'Check your email, confirm the account, then sign in.';
        authMessage.className = 'auth-message success';
        setAuthMode('login');
        authMessage.textContent = 'Check your email, confirm the account, then sign in.';
        authMessage.className = 'auth-message success';
        return;
      }
      renderAccount(payload.user);
      authDialog.close();
      authForm.reset();
      await loadHistory();
      showToast('Signed in — your scan history is connected');
    } catch (error) {
      authMessage.textContent = error.message;
      authMessage.className = 'auth-message error';
    } finally {
      submit.disabled = false;
    }
  });
  $('#logoutButton').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}' });
      if (!response.ok) throw new Error('Sign out failed.');
      renderAccount(null);
      clearPrivateView();
      await loadHistory();
      showToast('Signed out');
    } catch (error) { showToast(error.message); }
  });

  async function handleAuthCallback() {
    const fragment = new URLSearchParams(location.hash.replace(/^#/, ''));
    const accessToken = fragment.get('access_token');
    const refreshToken = fragment.get('refresh_token');
    const callbackType = fragment.get('type') || new URLSearchParams(location.search).get('auth') || '';
    if (!accessToken || !refreshToken) return { type: callbackType, imported: false };
    try {
      const response = await fetch('/api/auth/import-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ accessToken, refreshToken })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'The email link is invalid or expired.');
      return { type: callbackType, imported: true, user: payload.user };
    } catch (error) {
      showToast(error.message);
      return { type: callbackType, imported: false };
    } finally {
      const clean = new URL(location.href);
      clean.hash = '';
      clean.searchParams.delete('auth');
      history.replaceState({}, '', `${clean.pathname}${clean.search}`);
    }
  }

  $('#resetClose').addEventListener('click', () => $('#resetDialog').close());
  $('#resetForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = $('#resetPassword').value;
    const confirmPassword = $('#resetPasswordConfirm').value;
    const status = $('#resetMessage');
    if (password !== confirmPassword) {
      status.textContent = 'Passwords do not match.';
      status.className = 'auth-message error';
      return;
    }
    status.textContent = 'Updating password and closing all sessions…';
    status.className = 'auth-message';
    try {
      const response = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ password })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Password could not be updated.');
      $('#resetDialog').close();
      $('#resetForm').reset();
      renderAccount(null);
      clearPrivateView();
      showToast('Password updated. Sign in again.');
      setAuthMode('login');
      authDialog.showModal();
    } catch (error) {
      status.textContent = error.message;
      status.className = 'auth-message error';
    }
  });

  $('#accountSettingsOpen').addEventListener('click', () => {
    if (!currentUser) return;
    $('#changePasswordForm').reset();
    $('#changePasswordMessage').textContent = '';
    $('#changePasswordMessage').className = 'auth-message';
    $('#deletePassword').value = '';
    $('#deleteAccountButton').disabled = !accountDeletionConfigured;
    $('#deleteMessage').textContent = accountDeletionConfigured ? '' : 'Account deletion requires the server-only Supabase service-role key.';
    $('#accountDialog').showModal();
  });
  $('#accountClose').addEventListener('click', () => $('#accountDialog').close());
  $('#changePasswordForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button[type="submit"]');
    const status = $('#changePasswordMessage');
    const currentPassword = $('#currentPassword').value;
    const newPassword = $('#newPassword').value;
    const confirmation = $('#confirmNewPassword').value;
    if (newPassword !== confirmation) {
      status.textContent = 'New passwords do not match.';
      status.className = 'auth-message error';
      return;
    }
    if (currentPassword === newPassword) {
      status.textContent = 'Choose a password different from the current password.';
      status.className = 'auth-message error';
      return;
    }
    submit.disabled = true;
    status.textContent = 'Verifying and updating password…';
    status.className = 'auth-message';
    try {
      const response = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Password change failed.');
      form.reset();
      $('#accountDialog').close();
      renderAccount(null);
      clearPrivateView();
      await loadHistory();
      showToast('Password updated. Sign in again.');
      setAuthMode('login');
      authDialog.showModal();
    } catch (error) {
      status.textContent = error.message;
      status.className = 'auth-message error';
    } finally {
      submit.disabled = false;
    }
  });
  $('#logoutAllButton').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/auth/logout-all', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}' });
      if (!response.ok) throw new Error('Could not sign out all devices.');
      $('#accountDialog').close();
      renderAccount(null);
      clearPrivateView();
      await loadHistory();
      showToast('Signed out on all devices');
    } catch (error) { showToast(error.message); }
  });
  $('#deleteAccountButton').addEventListener('click', async () => {
    const password = $('#deletePassword').value;
    const status = $('#deleteMessage');
    if (!password) {
      status.textContent = 'Enter your current password.';
      status.className = 'auth-message error';
      return;
    }
    if (!confirm('Permanently delete your BugHunt account and all saved data? This cannot be undone.')) return;
    try {
      const response = await fetch('/api/account', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ password })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Account deletion failed.');
      $('#accountDialog').close();
      renderAccount(null);
      clearPrivateView();
      historyList.replaceChildren();
      historyState.textContent = 'Account deleted. No saved scans are available.';
      showToast('Account and saved data deleted');
    } catch (error) {
      status.textContent = error.message;
      status.className = 'auth-message error';
    }
  });

  function addMetric(parent, label, value, tone) {
    const node = document.createElement('div');
    node.className = 'metric';
    const name = document.createElement('span');
    name.textContent = label;
    const number = document.createElement('strong');
    number.className = tone || '';
    number.textContent = String(value);
    node.append(name, number);
    parent.append(node);
  }

  const severityRank = { critical: 4, high: 3, medium: 2, low: 1 };
  const confidenceRank = { confirmed: 4, likely: 3, recommendation: 2, manual_review: 1 };
  const verificationGuidance = {
    PERFORMANCE: 'Re-test on a stable connection, inspect the network and performance timelines, then compare before and after the fix.',
    ACCESSIBILITY: 'Confirm with keyboard-only navigation and a screen reader; automated findings require human verification.',
    'MOBILE UX': 'Reproduce on a real touch device at the reported viewport and verify target size, spacing, zoom, and orientation.',
    SECURITY: 'Review the response headers and browser console, apply the control at the server or edge, then scan again.',
    RELIABILITY: 'Repeat the flow and inspect failed requests, console errors, redirects, and server responses.',
    SEO: 'Inspect the rendered document metadata and validate the corrected page with a search-engine-friendly fetch.',
    FORMS: 'Exercise valid, invalid, empty, and boundary inputs and confirm accessible errors plus preserved user input.',
    UX: 'Reproduce with a realistic user task and verify the behavior with at least one human reviewer.'
  };

  function issueLocation(item) {
    if (!item.page) return 'Site-wide';
    try {
      const url = new URL(item.page);
      return `${url.pathname}${url.search}` || '/';
    } catch { return item.page; }
  }

  function issueBlock(label, value, code = false) {
    const block = document.createElement('div');
    block.className = 'issue-block';
    const heading = document.createElement('span');
    heading.textContent = label;
    const content = document.createElement(code ? 'code' : 'p');
    content.textContent = value || 'Not provided by this automated check.';
    block.append(heading, content);
    return block;
  }

  function addIssueFinding(parent, item) {
    const row = document.createElement('details');
    row.className = 'issue-finding';
    row.open = item.confidence === 'confirmed' && (item.severity === 'critical' || item.severity === 'high');
    const summary = document.createElement('summary');
    const severity = document.createElement('span');
    severity.className = `severity ${item.severity}`;
    severity.setAttribute('aria-label', `${item.severity} severity`);
    const body = document.createElement('div');
    body.className = 'issue-finding-title';
    const title = document.createElement('h4');
    title.textContent = item.title;
    const meta = document.createElement('p');
    meta.textContent = `${String(item.confidence || 'manual review').replace('_', ' ').toUpperCase()} · ${item.category || 'OTHER'} · ${issueLocation(item)}`;
    body.append(title, meta);
    const chevron = document.createElement('span');
    chevron.className = 'issue-chevron';
    chevron.textContent = '›';
    summary.append(severity, body, chevron);

    const detail = document.createElement('div');
    detail.className = 'issue-body';
    const grid = document.createElement('div');
    grid.className = 'issue-body-grid';
    grid.append(
      issueBlock('What this means', item.detail),
      issueBlock('Evidence', item.evidence || 'No additional raw evidence was captured.'),
      issueBlock('Affected page', item.page || 'Site-wide', true),
      issueBlock('Automated check', item.checkId || item.category, true),
      issueBlock('Recommended verification', verificationGuidance[item.category] || verificationGuidance.UX)
    );
    if (item.screenshot) {
      const proof = document.createElement('a');
      proof.className = 'evidence-link';
      proof.href = item.screenshot + (activeShareToken ? `?share=${encodeURIComponent(activeShareToken)}` : '');
      proof.target = '_blank'; proof.rel = 'noopener'; proof.textContent = 'Open screenshot evidence ↗';
      grid.append(proof);
    }
    const stepsBlock = document.createElement('div');
    stepsBlock.className = 'issue-block';
    const stepsTitle = document.createElement('span');
    stepsTitle.textContent = 'QA verification steps';
    const steps = document.createElement('ol');
    steps.className = 'issue-verify';
    [`Open ${issueLocation(item)} in the reported mobile browser environment.`, `Inspect or reproduce: ${item.title}.`, 'Confirm the evidence, apply the fix, and repeat the same check to verify the regression is gone.'].forEach((text) => {
      const step = document.createElement('li');
      step.textContent = text;
      steps.append(step);
    });
    stepsBlock.append(stepsTitle, steps);
    detail.append(grid, stepsBlock);
    row.append(summary, detail);
    parent.append(row);
  }

  function renderIssues(items = []) {
    const root = $('#issues');
    root.replaceChildren();
    const summary = $('#issueSummary');
    if (!items.length) {
      summary.textContent = 'No high-confidence failures were found by this automated pass.';
      const emptyState = document.createElement('p');
      emptyState.className = 'coverage-empty';
      emptyState.textContent = 'Core checks passed. Deep QA and human exploratory testing can still uncover additional issues.';
      root.append(emptyState);
      return;
    }
    const groupLabel = { confirmed: 'CONFIRMED', likely: 'LIKELY', recommendation: 'RECOMMENDATIONS', manual_review: 'MANUAL REVIEW' };
    const groups = new Map();
    items.forEach((item) => {
      const confidence = item.confidence || 'manual_review';
      if (!groups.has(confidence)) groups.set(confidence, []);
      groups.get(confidence).push(item);
    });
    const confirmed = items.filter((item) => item.confidence === 'confirmed').length;
    const likely = items.filter((item) => item.confidence === 'likely').length;
    const recommendations = items.filter((item) => item.confidence === 'recommendation').length;
    summary.textContent = `${confirmed} confirmed · ${likely} likely · ${recommendations} recommendation${recommendations === 1 ? '' : 's'}. Open a finding for evidence and verification steps.`;
    const ordered = [...groups.entries()].sort((a, b) => (confidenceRank[b[0]] || 0) - (confidenceRank[a[0]] || 0));
    for (const [confidence, findings] of ordered) {
      findings.sort((a, b) => (severityRank[b.severity] || 0) - (severityRank[a.severity] || 0));
      const group = document.createElement('details');
      group.className = `issue-group confidence-${confidence}`;
      group.open = confidence === 'confirmed' || confidence === 'likely';
      const groupSummary = document.createElement('summary');
      const label = document.createElement('span');
      label.textContent = groupLabel[confidence] || confidence.replace('_', ' ').toUpperCase();
      const meta = document.createElement('strong');
      meta.textContent = `${findings.length} finding${findings.length === 1 ? '' : 's'}`;
      groupSummary.append(label, meta);
      const list = document.createElement('div');
      list.className = 'issue-list';
      findings.forEach((item) => addIssueFinding(list, item));
      group.append(groupSummary, list);
      root.append(group);
    }
  }

  $('#expandIssues').addEventListener('click', () => {
    $$('#issues details').forEach((item) => { item.open = true; });
  });
  $('#collapseIssues').addEventListener('click', () => {
    $$('#issues details').forEach((item) => { item.open = false; });
  });

  function addSignal(parent, signal) {
    const wrapper = document.createElement('div');
    wrapper.className = 'signal';
    const head = document.createElement('div');
    head.className = 'signal-head';
    const label = document.createElement('span');
    label.textContent = signal.label;
    const value = document.createElement('span');
    value.textContent = `${signal.score}/100`;
    head.append(label, value);
    const track = document.createElement('div');
    track.className = 'signal-track';
    const fill = document.createElement('span');
    fill.style.width = `${Math.max(0, Math.min(100, signal.score))}%`;
    track.append(fill);
    wrapper.append(head, track);
    parent.append(wrapper);
  }


  function renderCoverage(data) {
    const stats = $('#coverageStats');
    stats.replaceChildren();
    const tests = Array.isArray(data.testCatalog) ? data.testCatalog : [];
    const uniqueTests = tests.length;
    const failedTests = tests.filter((item) => Number(item.failed) > 0).length;
    addMetric(stats, 'Test types', uniqueTests, '');
    addMetric(stats, 'Executed', data.checksRun ?? 0, '');
    addMetric(stats, 'Passed', data.checksPassed ?? data.counts?.passed ?? 0, 'good');
    addMetric(stats, 'Test types failing', failedTests, failedTests ? 'warn' : 'good');

    const complete = data.crawlComplete !== false;
    const discovered = Number(data.discoveredPages || data.pagesScanned || 0);
    const pageLimit = Number(data.pageLimit || 0);
    const stopReason = data.stopReason || '';
    $('#crawlNotice').textContent = complete
      ? `${data.scanMode === 'core' ? 'Core scan' : 'Site crawl'} completed: ${data.pagesScanned} internal page${data.pagesScanned === 1 ? '' : 's'} scanned. Sitemap and internal links are used for discovery.`
      : stopReason === 'time_budget'
        ? `Time budget reached safely: ${data.pagesScanned} of at least ${discovered} discovered internal pages were scanned. The report was saved instead of failing the whole scan; Flow QA results are preserved.`
        : `Safety limit reached: ${data.pagesScanned} of at least ${discovered} discovered internal pages were scanned${pageLimit ? ` (limit ${pageLimit})` : ''}. Raise BUGHUNT_MAX_PAGES to scan more.`;

    const catalog = $('#testCatalog');
    catalog.replaceChildren();
    const groups = new Map();
    tests.forEach((item) => {
      if (!groups.has(item.category)) groups.set(item.category, []);
      groups.get(item.category).push(item);
    });
    for (const [category, items] of groups) {
      const details = document.createElement('details');
      details.className = 'test-group';
      if (items.some((item) => item.failed > 0)) details.open = true;
      const summary = document.createElement('summary');
      const label = document.createElement('span');
      label.textContent = category;
      const groupFailures = items.reduce((sum, item) => sum + Number(item.failed || 0), 0);
      const meta = document.createElement('strong');
      meta.textContent = `${items.length} tests · ${groupFailures ? `${groupFailures} failures` : 'all passing'}`;
      summary.append(label, meta);
      details.append(summary);
      const list = document.createElement('div');
      list.className = 'test-list';
      for (const item of items) {
        const row = document.createElement('div');
        row.className = `test-row ${item.failed ? 'has-failure' : 'passed'}`;
        const body = document.createElement('div');
        const title = document.createElement('h4');
        title.textContent = item.title;
        const desc = document.createElement('p');
        desc.textContent = item.detail || item.checkId;
        body.append(title, desc);
        const result = document.createElement('div');
        result.className = 'test-result';
        const status = document.createElement('strong');
        status.textContent = item.failed ? `${item.failed} failed` : 'Passed';
        const count = document.createElement('span');
        count.textContent = `${item.run} run · ${item.passed} pass`;
        result.append(status, count);
        row.append(body, result);
        list.append(row);
      }
      details.append(list);
      catalog.append(details);
    }
    if (!tests.length) {
      const emptyCatalog = document.createElement('p');
      emptyCatalog.className = 'coverage-empty';
      emptyCatalog.textContent = 'This older report does not contain the per-test catalog. Run a new scan with the current BugHunt QA engine.';
      catalog.append(emptyCatalog);
    }

    const pageList = $('#pageList');
    pageList.replaceChildren();
    const pages = Array.isArray(data.pages) ? data.pages : [];
    $('#pageCoverageCount').textContent = `${pages.length}`;
    for (const page of pages) {
      const row = document.createElement('div');
      row.className = 'page-row';
      const path = document.createElement('code');
      try { const u = new URL(page.finalUrl || page.url); path.textContent = `${u.pathname}${u.search}` || '/'; }
      catch { path.textContent = page.url || 'Unknown page'; }
      const meta = document.createElement('span');
      meta.textContent = `${page.httpStatus || '—'} · ${page.checksRun || 0} checks · ${page.checksPassed || 0} passed`;
      row.append(path, meta);
      pageList.append(row);
    }
  }

  function renderEvidence(data) {
    const summary = $('#evidenceSummary');
    const list = $('#evidenceList');
    if (!summary || !list) return;
    summary.replaceChildren(); list.replaceChildren();
    const artifacts = Array.isArray(data.evidence?.artifacts) ? data.evidence.artifacts : [];
    const counts = artifacts.reduce((acc, item) => { acc[item.kind] = (acc[item.kind] || 0) + 1; return acc; }, {});
    ['screenshot','video','trace'].forEach((kind) => {
      if (!counts[kind]) return;
      const badge = document.createElement('span');
      badge.textContent = `${counts[kind]} ${kind}${counts[kind] === 1 ? '' : 's'}`;
      summary.append(badge);
    });
    if (!artifacts.length) {
      const p = document.createElement('p'); p.className = 'coverage-empty';
      p.textContent = 'No replay artifacts were captured for this report.'; list.append(p); return;
    }
    artifacts.forEach((artifact) => {
      const row = document.createElement('article'); row.className = 'evidence-row';
      const copy = document.createElement('div');
      const title = document.createElement('strong'); title.textContent = artifact.name;
      const meta = document.createElement('span'); meta.textContent = `${artifact.kind} · ${Math.max(1, Math.round((artifact.bytes || 0) / 1024))} KB`;
      copy.append(title, meta);
      const link = document.createElement('a'); link.className = 'button button-secondary'; link.target = '_blank'; link.rel = 'noopener';
      link.textContent = artifact.kind === 'trace' ? 'Open Replay trace' : artifact.kind === 'video' ? 'Play video' : 'Open screenshot';
      link.href = artifact.url + (activeShareToken ? `?share=${encodeURIComponent(activeShareToken)}` : '');
      row.append(copy, link); list.append(row);
    });
  }

  function renderFlows(data) {
    const flows = Array.isArray(data.userFlows) ? data.userFlows : [];
    const summary = $('#flowSummary');
    const list = $('#flowList');
    summary.replaceChildren();
    list.replaceChildren();
    const statusOrder = ['passed', 'failed', 'partial', 'manual', 'not_applicable'];
    for (const status of statusOrder) {
      const count = flows.filter((flow) => flow.status === status).length;
      if (!count) continue;
      const badge = document.createElement('span');
      badge.textContent = `${count} ${status.replace('_', ' ')}`;
      summary.append(badge);
    }
    if (!flows.length) {
      const emptyFlows = document.createElement('p');
      emptyFlows.className = 'coverage-empty';
      emptyFlows.textContent = 'This report predates Flow QA. Run a new scan to execute safe user journeys.';
      list.append(emptyFlows);
      return;
    }
    flows.forEach((flow, flowIndex) => {
      const details = document.createElement('details');
      details.className = 'flow-item';
      details.open = flow.status === 'failed' || flowIndex === 0;
      const heading = document.createElement('summary');
      const copy = document.createElement('div');
      const title = document.createElement('h4');
      title.textContent = flow.name || 'User flow';
      const description = document.createElement('p');
      const profile = flow.siteType ? ` · ${flow.siteType}${flow.detectionConfidence ? ` (${flow.detectionConfidence} confidence)` : ''}` : '';
      description.textContent = `${flow.summary || 'Automated user journey.'}${profile}`;
      copy.append(title, description);
      const status = document.createElement('span');
      status.className = `flow-status ${flow.status || 'manual'}`;
      status.textContent = String(flow.status || 'manual').replace('_', ' ');
      heading.append(copy, status);
      const steps = document.createElement('div');
      steps.className = 'flow-steps';
      if (Array.isArray(flow.reproductionSteps) && flow.reproductionSteps.length) {
        const repro = document.createElement('div');
        repro.className = 'flow-repro';
        const reproTitle = document.createElement('strong');
        reproTitle.textContent = 'Reproduction steps';
        const reproList = document.createElement('ol');
        flow.reproductionSteps.forEach((entry) => {
          const item = document.createElement('li');
          item.textContent = String(entry).replace(/^\d+\.\s*/, '');
          reproList.append(item);
        });
        repro.append(reproTitle, reproList);
        steps.append(repro);
      }
      (flow.steps || []).forEach((step, index) => {
        const row = document.createElement('article');
        row.className = 'flow-step';
        const number = document.createElement('span');
        number.className = 'flow-step-index';
        number.textContent = String(index + 1).padStart(2, '0');
        const body = document.createElement('div');
        const stepTitle = document.createElement('h5');
        stepTitle.textContent = `${step.name || 'Step'} · ${String(step.status || 'manual').replace('_', ' ')}`;
        const facts = document.createElement('dl');
        const fields = [
          ['Action', step.action], ['Expected', step.expected], ['Actual', step.actual],
          ['Evidence', step.evidence], ['URL', step.url]
        ];
        fields.filter(([, value]) => value).forEach(([label, value]) => {
          const term = document.createElement('dt');
          term.textContent = label;
          const definition = document.createElement('dd');
          definition.textContent = value;
          facts.append(term, definition);
        });
        body.append(stepTitle, facts);
        row.append(number, body);
        steps.append(row);
      });
      details.append(heading, steps);
      list.append(details);
    });
  }

  function renderReport(data) {
    latestReport = data;
    if (data.scanId && data.persisted !== false) {
      const share = activeShareToken ? `&share=${encodeURIComponent(activeShareToken)}` : '';
      history.replaceState({}, '', `${location.pathname}?report=${encodeURIComponent(data.scanId)}${share}#scanner`);
    }
    const interim = data.partial === true;
    report.classList.toggle('is-interim', interim);
    $('#reportEyebrowText').textContent = interim ? 'Interim report · scan paused' : 'Preview report';
    $('#shareReport').disabled = interim;
    $('#shareReport').title = interim ? 'Interim reports cannot be shared' : 'Copy shareable link';
    $('#reportDomain').textContent = new URL(data.target).hostname.replace(/^www\./, '');
    const regression = data.regression && !data.regression.baseline
      ? ` · score ${data.regression.scoreDelta >= 0 ? '+' : ''}${data.regression.scoreDelta} · ${data.regression.newIssues} new / ${data.regression.resolvedIssues} resolved`
      : '';
    const mode = String(data.scanMode || 'core').toLowerCase();
    const isCore = mode === 'core';
    $('#reportMeta').textContent = `${interim ? 'Interim results — not saved · ' : ''}${isCore ? 'CORE' : 'DEEP QA'} · ${data.pagesScanned} page${data.pagesScanned === 1 ? '' : 's'} · ${data.checksRun ?? '—'} checks · ${(data.durationMs / 1000).toFixed(1)}s${regression}`;
    $('#reportEyebrowText').textContent = interim ? 'Interim report · scan paused' : isCore ? 'Core report' : 'Deep QA report';
    $('#scoreRing').hidden = isCore;
    $('#scoreValue').textContent = data.score;
    $('#scoreRing').style.setProperty('--score-angle', `${data.score}%`);
    $('#scoreRing').setAttribute('aria-label', `Quality score ${data.score} out of 100`);

    const confidence = data.confidenceCounts || {};
    const issues = Array.isArray(data.issues) ? data.issues : [];
    const metrics = $('#metrics');
    metrics.replaceChildren();
    addMetric(metrics, 'Confirmed', confidence.confirmed ?? issues.filter((item) => item.confidence === 'confirmed').length, confidence.confirmed ? 'bad' : 'good');
    addMetric(metrics, 'Likely', confidence.likely ?? issues.filter((item) => item.confidence === 'likely').length, confidence.likely ? 'warn' : 'good');
    addMetric(metrics, 'Recommendations', confidence.recommendation ?? issues.filter((item) => item.confidence === 'recommendation').length, '');
    addMetric(metrics, 'Passed', data.checksPassed ?? data.counts?.passed ?? 0, 'good');

    renderIssues(issues);

    const breakdownCard = $('#breakdownCard');
    const reportGrid = $('#reportGrid');
    if (breakdownCard) breakdownCard.hidden = isCore;
    if (reportGrid) reportGrid.classList.toggle('core-report-grid', isCore);
    const breakdown = $('#breakdown');
    breakdown.replaceChildren();
    if (!isCore) (data.signals || []).forEach((signal) => addSignal(breakdown, signal));
    renderCoverage(data);
    renderEvidence(data);
    renderFlows(data);
    if ($('#flowCard')) $('#flowCard').hidden = isCore;
    if ($('#evidenceCard')) $('#evidenceCard').hidden = isCore && !(Array.isArray(data.evidence?.artifacts) && data.evidence.artifacts.length);
    progress.hidden = !scanIsRunning();
    report.hidden = false;
    if (!scanIsRunning()) report.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const total = Math.max(0, Math.round(ms / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  const metricAnimation = new Map();

  function animateInteger(selector, target) {
    const node = $(selector);
    if (!node) return;
    const next = Math.max(0, Math.round(Number(target) || 0));
    const current = Number(String(node.textContent || '').replace(/[^0-9.-]/g, '')) || 0;
    const existing = metricAnimation.get(selector);
    if (existing) cancelAnimationFrame(existing);
    if (current === next || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node.textContent = String(next);
      metricAnimation.delete(selector);
      return;
    }
    const started = performance.now();
    const duration = 320;
    const step = (now) => {
      const t = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      node.textContent = String(Math.round(current + (next - current) * eased));
      if (t < 1) metricAnimation.set(selector, requestAnimationFrame(step));
      else metricAnimation.delete(selector);
    };
    metricAnimation.set(selector, requestAnimationFrame(step));
  }

  function currentElapsedMs() {
    if (!progressStartedAt) return 0;
    const livePause = activeScan?.paused && activeScan.pauseStartedAt ? Date.now() - activeScan.pauseStartedAt : 0;
    return Math.max(0, Date.now() - progressStartedAt - (activeScan?.totalPausedMs || 0) - livePause);
  }

  function progressStageLabel(phase) {
    return ({ queued: 'Queued', starting: 'Starting browser for', discovering: 'Discovering pages on', scanning: 'Scanning', flows: 'Testing safe user flows on', paused: 'Paused', analyzing: 'Analyzing', saving: 'Saving report for', cancelling: 'Stopping scan for', cancelled: 'Scan stopped for', complete: 'Completed', failed: 'Scan failed for' })[phase] || 'Inspecting';
  }

  function applyProgress(state = {}) {
    if (scanIsRunning()) {
      activeScan.lastState = { ...state };
      if (state.phase === 'paused') activeScan.paused = true;
      else if (!['cancelling', 'cancelled'].includes(state.phase)) activeScan.paused = false;
      syncScanButtons();
    }
    const percent = Math.max(0, Math.min(100, Number(state.percent) || 0));
    $('#scanPercent').textContent = `${percent}%`;
    $('#scanBar').style.width = `${percent}%`;
    $('#scanStage').textContent = progressStageLabel(state.phase);
    const scanned = Number(state.pagesScanned) || 0;
    const discovered = Number(state.discoveredPages) || 0;
    $('#scanPages').textContent = discovered ? `${scanned} / ${discovered}` : `${scanned} / discovering`;
    animateInteger('#scanChecks', state.checksRun);
    animateInteger('#scanIssues', state.issuesFound);
    // Elapsed is a local monotonic clock. Server progress events must never reset it
    // backwards or make it jump simply because a poll arrived late.
    if (state.phase === 'complete' && Number.isFinite(Number(state.elapsedMs))) {
      $('#scanElapsed').textContent = formatDuration(Math.max(currentElapsedMs(), Number(state.elapsedMs)));
    } else {
      $('#scanElapsed').textContent = formatDuration(currentElapsedMs());
    }
    $('#scanEta').textContent = Number.isFinite(state.estimatedRemainingMs)
      ? (state.estimatedRemainingMs <= 0
        ? '00:00'
        : `${state.etaLimitedByBudget ? '≤' : '~'}${formatDuration(state.estimatedRemainingMs)}${state.etaLimitedByBudget ? ' budget' : ''}`)
      : (state.phase === 'scanning' && Number(state.pagesScanned || 0) > 0
        ? `sampling ${Math.min(Number(state.pagesScanned || 0), Number(state.etaSamplePages || 4))}/${Number(state.etaSamplePages || 4)}`
        : 'calculating');
    if (state.phase === 'queued') {
      const position = Number(state.queuePosition) || 1;
      const active = Number(state.activeScans) || 0;
      const capacity = Number(state.maxConcurrentScans) || 1;
      $('#scanCurrent').textContent = `Queued — position ${position}. ${active}/${capacity} scan worker${capacity === 1 ? '' : 's'} active.`;
      $('#scanEta').textContent = 'waiting';
    } else if (state.phase === 'starting') {
      $('#scanCurrent').textContent = 'Worker acquired. Starting isolated Chromium session…';
      $('#scanEta').textContent = 'calculating';
    } else if (state.phase === 'paused') {
      $('#scanCurrent').textContent = 'Paused at a safe checkpoint. Resume when you are ready.';
      $('#scanEta').textContent = 'paused';
    } else if (state.phase === 'flows') {
      const flowLabel = state.flowStep || state.flow || 'Safe user-flow checks';
      let path = '';
      if (state.currentUrl) {
        try { const current = new URL(state.currentUrl); path = ` · ${current.pathname}${current.search}`; } catch {}
      }
      $('#scanCurrent').textContent = `Flow QA: ${flowLabel}${path}`;
      $('#scanEta').textContent = 'flow testing';
    } else if (state.currentUrl) {
      try {
        const current = new URL(state.currentUrl);
        $('#scanCurrent').textContent = `Current: ${current.pathname}${current.search}`;
      } catch { $('#scanCurrent').textContent = `Current: ${state.currentUrl}`; }
    } else if (state.phase === 'analyzing') $('#scanCurrent').textContent = 'Combining page results and calculating quality signals…';
    else if (state.phase === 'saving') $('#scanCurrent').textContent = 'Persisting report and regression baseline…';
    else if (state.phase === 'complete') $('#scanCurrent').textContent = 'Scan complete.';
    else if (state.phase === 'cancelling') $('#scanCurrent').textContent = 'Closing pages and releasing the browser worker…';
    else if (state.phase === 'cancelled') {
      $('#scanCurrent').textContent = 'Scan stopped. Partial results were discarded.';
      $('#scanEta').textContent = 'stopped';
    }

    const coreProgress = progress.dataset.mode === 'core';
    const phases = coreProgress ? ['queued', 'discovering', 'scanning', 'analyzing', 'saving'] : ['queued', 'discovering', 'flows', 'scanning', 'analyzing', 'saving'];
    const normalizedPhase = state.phase === 'starting' ? 'discovering' : state.phase;
    const terminalFailure = state.phase === 'failed' || state.phase === 'cancelled';
    const effectivePhase = state.phase === 'paused' ? (state.pausedFrom || 'scanning') : normalizedPhase;
    const currentIndex = state.phase === 'complete' ? phases.length : terminalFailure ? -1 : Math.max(0, phases.indexOf(effectivePhase));
    $$('.scan-steps li').forEach((item) => {
      const index = phases.indexOf(item.dataset.phase);
      item.hidden = coreProgress && item.dataset.phase === 'flows';
      item.classList.toggle('done', index >= 0 && (index < currentIndex || state.phase === 'complete'));
      item.classList.toggle('active', index >= 0 && currentIndex >= 0 && index === currentIndex && state.phase !== 'complete');
    });
  }

  function beginProgress(url) {
    clearInterval(progressTimer);
    clearInterval(progressPollTimer);
    empty.hidden = true;
    report.hidden = true;
    progress.hidden = false;
    $('#scanHost').textContent = url.hostname;
    progress.dataset.mode = $('#scanMode')?.value || 'core';
    const flowStep = $('.scan-steps li[data-phase="flows"]');
    if (flowStep) flowStep.hidden = progress.dataset.mode === 'core';
    progressStartedAt = Date.now();
    syncScanButtons();
    applyProgress({ phase: 'queued', percent: 1, pagesScanned: 0, discoveredPages: 0, checksRun: 0, issuesFound: 0, elapsedMs: 0, estimatedRemainingMs: null });
    $('#scanCurrent').textContent = `Preparing isolated Chromium session · ${($('#scanMode')?.value || 'core').toUpperCase()} mode…`;
    progressTimer = setInterval(() => {
      if (activeScan?.paused) return;
      $('#scanElapsed').textContent = formatDuration(currentElapsedMs());
    }, 1000);
  }

  async function pollScanProgress(scanId) {
    try {
      const response = await fetch(`/api/scan-progress/${encodeURIComponent(scanId)}`, { headers: { accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) return null;
      const state = await response.json();
      applyProgress(state);
      if (state.phase === 'complete' || state.phase === 'failed' || state.phase === 'cancelled') clearInterval(progressPollTimer);
      return state;
    } catch { return null; }
  }

  async function waitForScanResult(scanId, signal) {
    while (!signal.aborted) {
      const state = await pollScanProgress(scanId);
      if (state?.phase === 'failed') throw new Error(state.error || 'The scan failed.');
      if (state?.phase === 'cancelled') {
        const error = new DOMException('Scan stopped by user.', 'AbortError');
        throw error;
      }
      if (state?.phase === 'complete') {
        const resultResponse = await fetch(`/api/scan-result/${encodeURIComponent(scanId)}`, { headers: { accept: 'application/json' }, cache: 'no-store', signal });
        const result = await resultResponse.json().catch(() => ({}));
        if (!resultResponse.ok) throw new Error(result.error || 'The finished scan result could not be loaded.');
        return result;
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 700);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
      });
    }
    throw new DOMException('Aborted', 'AbortError');
  }

  async function runScan(url) {
    activeShareToken = '';
    const scanId = crypto.randomUUID();
    const controller = new AbortController();
    activeScan = { id: scanId, url: url.href, running: true, stopping: false, cancelled: false, paused: false, changingPause: false, pauseStartedAt: 0, totalPausedMs: 0, controller, lastState: null };
    try { localStorage.setItem('bughuntActiveScan', JSON.stringify({ id: scanId, url: url.href })); } catch {}
    beginProgress(url);
    const timeout = setInterval(() => {
      const livePause = activeScan?.paused && activeScan.pauseStartedAt ? Date.now() - activeScan.pauseStartedAt : 0;
      if (Date.now() - progressStartedAt - (activeScan?.totalPausedMs || 0) - livePause >= 30 * 60_000) controller.abort();
    }, 1000);
    progressPollTimer = setInterval(() => pollScanProgress(scanId), 700);
    setTimeout(() => pollScanProgress(scanId), 150);
    try {
      const response = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ url: url.href, scanId, mode: ($('#scanMode')?.value || 'core') }),
        signal: controller.signal
      });
      const queued = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(queued.error || 'The scan could not be queued.');
      if (response.status !== 202) throw new Error('Unexpected scan queue response.');
      applyProgress({ phase: 'queued', percent: 1, queuePosition: queued.queuePosition, activeScans: queued.activeScans, maxConcurrentScans: queued.maxConcurrentScans, pagesScanned: 0, discoveredPages: 0, checksRun: 0, issuesFound: 0, elapsedMs: 0, estimatedRemainingMs: null });
      const payload = await waitForScanResult(scanId, controller.signal);
      clearInterval(progressPollTimer);
      applyProgress({ phase: 'complete', percent: 100, pagesScanned: payload.pagesScanned, discoveredPages: payload.discoveredPages, checksRun: payload.checksRun, issuesFound: payload.issues?.length || 0, elapsedMs: payload.durationMs, estimatedRemainingMs: 0 });
      if (activeScan?.id === scanId) { activeScan.running = false; syncScanButtons(); }
      try { localStorage.removeItem('bughuntActiveScan'); } catch {}
      renderReport(payload);
      loadHistory();
      message.textContent = `Live ${payload.scanMode || 'core'} scan complete. Confirmed findings are high-signal; likely findings and recommendations still benefit from human verification.`;
      message.classList.remove('error');
    } catch (error) {
      clearInterval(progressPollTimer);
      const cancelled = activeScan?.id === scanId && activeScan.cancelled;
      if (error.name === 'AbortError' && !cancelled) {
        fetch(`/api/scans/${encodeURIComponent(scanId)}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: '{}'
        }).catch(() => {});
      }
      if (activeScan?.id === scanId) { activeScan.running = false; syncScanButtons(); }
      try { localStorage.removeItem('bughuntActiveScan'); } catch {}
      if (cancelled) {
        progress.hidden = false;
        empty.hidden = true;
        applyProgress({ ...(activeScan.lastState || {}), phase: 'cancelled', percent: 100, estimatedRemainingMs: null });
        message.textContent = 'Scan stopped. No partial report was saved.';
        message.classList.remove('error');
      } else {
        progress.hidden = true;
        empty.hidden = false;
        message.textContent = error.name === 'AbortError' ? 'The scan exceeded 30 minutes. The browser worker is being stopped.' : error.message;
        message.classList.add('error');
        input.focus();
      }
    } finally {
      clearInterval(progressTimer);
      clearInterval(progressPollTimer);
      clearInterval(timeout);
    }
  }

  async function restoreActiveScan() {
    try {
      const response = await fetch('/api/scans/active', { headers: { accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) return false;
      const payload = await response.json().catch(() => ({}));
      const restored = Array.isArray(payload.scans) ? payload.scans[0] : null;
      if (!restored?.scanId || !restored?.url) return false;
      const url = new URL(restored.url);
      const controller = new AbortController();
      const state = restored.state || { phase: 'queued', percent: 1 };
      activeScan = {
        id: restored.scanId, url: restored.url, running: true, stopping: false, cancelled: false,
        paused: Boolean(restored.paused || state.phase === 'paused'), changingPause: false,
        pauseStartedAt: restored.paused || state.phase === 'paused' ? Date.now() : 0,
        totalPausedMs: 0, controller, lastState: state, restored: true
      };
      beginProgress(url);
      progressStartedAt = Date.now() - (Number(state.elapsedMs) || 0);
      applyProgress(state);
      progressPollTimer = setInterval(() => pollScanProgress(restored.scanId), 700);
      message.textContent = activeScan.paused ? 'Paused scan restored after refresh.' : 'Active scan restored after refresh.';
      message.classList.remove('error');
      void (async () => {
        try {
          const reportData = await waitForScanResult(restored.scanId, controller.signal);
          clearInterval(progressPollTimer);
          applyProgress({ phase: 'complete', percent: 100, pagesScanned: reportData.pagesScanned, discoveredPages: reportData.discoveredPages, checksRun: reportData.checksRun, issuesFound: reportData.issues?.length || 0, elapsedMs: reportData.durationMs, estimatedRemainingMs: 0 });
          if (activeScan?.id === restored.scanId) { activeScan.running = false; syncScanButtons(); }
          clearInterval(progressTimer);
          try { localStorage.removeItem('bughuntActiveScan'); } catch {}
          renderReport(reportData);
          await loadHistory();
          message.textContent = 'Restored scan complete.';
        } catch (error) {
          clearInterval(progressTimer);
          clearInterval(progressPollTimer);
          if (activeScan?.id === restored.scanId) { activeScan.running = false; syncScanButtons(); }
          try { localStorage.removeItem('bughuntActiveScan'); } catch {}
          if (error.name !== 'AbortError') {
            message.textContent = error.message;
            message.classList.add('error');
          }
        }
      })();
      return true;
    } catch {
      return false;
    }
  }

  $('#scanMode')?.addEventListener('change', () => {
    const mode = $('#scanMode').value;
    const help = {
      core: 'Core: fast, high-confidence checks for broken pages, runtime errors, forms, mobile failures, and essential security signals.',
      deep: 'Deep QA: broader heuristics + adaptive user flows + screenshots, video, and Playwright replay traces.'
    };
    if (!scanIsRunning()) {
      message.textContent = help[mode] || help.core;
      message.classList.remove('error');
    }
  });

  $('#pauseScan').addEventListener('click', async () => {
    if (!scanIsRunning() || activeScan.changingPause || activeScan.stopping) return;
    const scan = activeScan;
    const action = scan.paused ? 'resume' : 'pause';
    scan.changingPause = true;
    syncScanButtons();
    try {
      const response = await fetch(`/api/scans/${encodeURIComponent(scan.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ action })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `The scan could not ${action}.`);
      if (action === 'pause') {
        scan.paused = true;
        scan.pauseStartedAt = Date.now();
        applyProgress({ ...(scan.lastState || {}), phase: 'paused', pausedFrom: scan.lastState?.phase || 'scanning', estimatedRemainingMs: null, currentUrl: '' });
        message.textContent = 'Scan paused. You can resume or stop it.';
      } else {
        if (scan.pauseStartedAt) scan.totalPausedMs += Date.now() - scan.pauseStartedAt;
        scan.pauseStartedAt = 0;
        scan.paused = false;
        message.textContent = 'Scan resumed.';
        await pollScanProgress(scan.id);
      }
      message.classList.remove('error');
    } catch (error) {
      message.textContent = error.message;
      message.classList.add('error');
      showToast(error.message);
    } finally {
      scan.changingPause = false;
      syncScanButtons();
    }
  });

  $('#viewInterimReport').addEventListener('click', async () => {
    if (!scanIsRunning() || !activeScan.paused || activeScan.loadingPreview) return;
    const scan = activeScan;
    scan.loadingPreview = true;
    syncScanButtons();
    try {
      const response = await fetch(`/api/scans/${encodeURIComponent(scan.id)}/preview`, {
        headers: { accept: 'application/json' }, cache: 'no-store'
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Interim report is not ready yet.');
      activeShareToken = '';
      renderReport(payload);
      message.textContent = 'Interim results are visible below. Resume the scan to finish the report.';
      message.classList.remove('error');
      report.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      message.textContent = error.message;
      message.classList.add('error');
      showToast(error.message);
    } finally {
      scan.loadingPreview = false;
      syncScanButtons();
    }
  });

  $('#stopScan').addEventListener('click', async () => {
    if (!scanIsRunning() || activeScan.stopping) return;
    const scan = activeScan;
    scan.stopping = true;
    syncScanButtons();
    applyProgress({ ...(scan.lastState || {}), phase: 'cancelling', estimatedRemainingMs: null });
    try {
      const response = await fetch(`/api/scans/${encodeURIComponent(scan.id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}'
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'The scan could not be stopped.');
      scan.cancelled = true;
      scan.running = false;
      scan.controller.abort();
      clearInterval(progressTimer);
      clearInterval(progressPollTimer);
      applyProgress({ ...(scan.lastState || {}), phase: 'cancelled', percent: 100, estimatedRemainingMs: null });
      syncScanButtons();
      message.textContent = 'Scan stopped. No partial report was saved.';
      message.classList.remove('error');
      await loadHistory();
    } catch (error) {
      scan.stopping = false;
      syncScanButtons();
      message.textContent = error.message;
      message.classList.add('error');
      showToast(error.message);
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (scanIsRunning()) {
      message.textContent = 'A scan is already running. Showing its live progress.';
      message.classList.remove('error');
      showActiveScan();
      return;
    }
    const url = safeUrl(input.value);
    if (!url) {
      message.textContent = 'Enter a valid public website, for example https://example.com';
      message.classList.add('error');
      input.focus();
      return;
    }
    message.textContent = 'Starting an isolated Chromium session…';
    message.classList.remove('error');
    runScan(url);
  });

  $('#newScan').addEventListener('click', () => {
    if (scanIsRunning()) {
      message.textContent = 'A scan is already running. Showing its live progress.';
      message.classList.remove('error');
      showActiveScan();
      return;
    }
    report.hidden = true;
    empty.hidden = false;
    input.value = '';
    history.replaceState({}, '', `${location.pathname}#top`);
    input.focus();
    form.scrollIntoView({ behavior: 'smooth' });
  });

  $('#copyReport').addEventListener('click', async () => {
    if (!latestReport) return;
    const issueText = latestReport.issues.slice(0, 8).map((item) => `${item.severity.toUpperCase()}: ${item.title}`).join('\n');
    const text = `BugHunt report for ${latestReport.target}\nScore: ${latestReport.score}/100\n${issueText}`;
    try { await navigator.clipboard.writeText(text); showToast('Report summary copied'); }
    catch { showToast('Copy is unavailable in this browser'); }
  });
  $('#shareReport').addEventListener('click', async () => {
    if (!latestReport?.scanId || latestReport.persisted === false) return showToast('Report storage is unavailable');
    try {
      let url = activeShareToken ? location.href : '';
      if (!url) {
        const response = await fetch(`/api/reports/${encodeURIComponent(latestReport.scanId)}/share`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: '{}'
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'Only the report owner can create a share link.');
        url = payload.url;
      }
      await navigator.clipboard.writeText(url);
      showToast('Secure share link copied');
    } catch (error) { showToast(error.message || 'Copy is unavailable in this browser'); }
  });

  $('#tryBattle').addEventListener('click', () => {
    document.querySelector('.battle-board').animate([{ transform: 'rotate(1deg)' }, { transform: 'rotate(-1deg) scale(1.015)' }, { transform: 'rotate(1deg)' }], { duration: 520, easing: 'ease-out' });
    showToast('ACME wins by 4 points');
  });
  $$('[data-scroll-scan]').forEach((button) => button.addEventListener('click', () => {
    showActiveScan();
  }));
  syncScanButtons();
  $('#year').textContent = new Date().getFullYear();

  function renderHistory(scans) {
    historyList.replaceChildren();
    if (!scans.length) {
      historyState.textContent = 'No saved scans yet. Run your first scan to create a baseline.';
      return;
    }
    historyState.textContent = `${scans.length} saved scan${scans.length === 1 ? '' : 's'}`;
    scans.forEach((scan) => {
      const row = document.createElement('article');
      row.className = 'history-item';
      const copy = document.createElement('div');
      const title = document.createElement('h3');
      title.textContent = scan.project.name;
      const meta = document.createElement('p');
      meta.textContent = `${new Date(scan.createdAt).toLocaleString()} · ${scan.pagesCount || 0} pages · ${scan.issueCount} issues`;
      copy.append(title, meta);
      const score = document.createElement('strong');
      score.className = 'history-score';
      score.textContent = scan.score == null ? '—' : scan.score;
      const delta = document.createElement('span');
      delta.className = `history-delta ${scan.scoreDelta > 0 ? 'good' : scan.scoreDelta < 0 ? 'bad' : ''}`;
      delta.textContent = scan.scoreDelta == null ? 'baseline' : `${scan.scoreDelta >= 0 ? '+' : ''}${scan.scoreDelta}`;
      const button = document.createElement('button');
      button.className = 'button button-secondary';
      button.type = 'button';
      button.dataset.reportId = scan.id;
      button.textContent = scan.status === 'completed' ? 'View report' : scan.status;
      button.disabled = scan.status !== 'completed';
      const deleteButton = document.createElement('button');
      deleteButton.className = 'button button-delete';
      deleteButton.type = 'button';
      deleteButton.dataset.deleteScanId = scan.id;
      deleteButton.textContent = 'Delete';
      deleteButton.disabled = !['completed', 'failed'].includes(scan.status);
      deleteButton.setAttribute('aria-label', `Delete scan of ${scan.project.name}`);
      const actions = document.createElement('div');
      actions.className = 'history-actions';
      actions.append(button, deleteButton);
      row.append(copy, score, delta, actions);
      historyList.append(row);
    });
  }

  async function loadHistory() {
    try {
      const response = await fetch('/api/history?limit=20', { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error('History becomes available when PostgreSQL is connected.');
      const payload = await response.json();
      renderHistory(payload.scans || []);
    } catch (error) {
      historyState.textContent = error.message;
    }
  }

  async function loadSavedReport(sharedId, shareToken = '') {
    activeShareToken = shareToken;
    empty.hidden = true;
    if (!scanIsRunning()) progress.hidden = true;
    message.textContent = scanIsRunning() ? 'Loading saved report while the current scan continues…' : 'Loading saved report…';
    message.classList.remove('error');
    try {
      const share = shareToken ? `?share=${encodeURIComponent(shareToken)}` : '';
      const response = await fetch(`/api/reports/${encodeURIComponent(sharedId)}${share}`, { headers: { accept: 'application/json' } });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Saved report could not be loaded.');
      renderReport(payload);
      message.textContent = 'Saved report loaded from PostgreSQL.';
    } catch (error) {
      if (!scanIsRunning()) { progress.hidden = true; empty.hidden = false; }
      message.textContent = error.message;
      message.classList.add('error');
    }
  }

  historyList.addEventListener('click', (event) => {
    const deleteButton = event.target.closest('[data-delete-scan-id]');
    if (deleteButton) {
      const scanId = deleteButton.dataset.deleteScanId;
      if (!deleteButton.classList.contains('is-confirming')) {
        deleteButton.classList.add('is-confirming');
        deleteButton.textContent = 'Confirm delete';
        deleteButton.setAttribute('aria-label', 'Confirm permanent deletion of this scan');
        setTimeout(() => {
          if (!deleteButton.isConnected) return;
          deleteButton.classList.remove('is-confirming');
          deleteButton.textContent = 'Delete';
        }, 5000);
        return;
      }
      deleteButton.disabled = true;
      deleteButton.textContent = 'Deleting…';
      fetch(`/api/history/${encodeURIComponent(scanId)}`, {
        method: 'DELETE', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}'
      }).then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'The scan could not be deleted.');
        if (latestReport?.scanId === scanId) {
          latestReport = null;
          report.hidden = true;
          if (!scanIsRunning()) empty.hidden = false;
          history.replaceState({}, '', `${location.pathname}#history`);
        }
        showToast('Scan deleted');
        await loadHistory();
      }).catch((error) => {
        deleteButton.disabled = false;
        deleteButton.classList.remove('is-confirming');
        deleteButton.textContent = 'Delete';
        showToast(error.message);
      });
      return;
    }
    const button = event.target.closest('[data-report-id]');
    if (!button) return;
    history.replaceState({}, '', `${location.pathname}?report=${encodeURIComponent(button.dataset.reportId)}#scanner`);
    loadSavedReport(button.dataset.reportId, '');
  });

  const sharedId = new URLSearchParams(location.search).get('report');
  const initialShareToken = new URLSearchParams(location.search).get('share') || '';
  (async () => {
    const callback = await handleAuthCallback();
    await loadSession();
    await restoreActiveScan();
    await loadHistory();
    if (callback.imported && callback.type === 'recovery') $('#resetDialog').showModal();
    else if (callback.imported) showToast('Email confirmed and account signed in');
    else if (callback.type === 'confirmed') showToast('Email confirmed. You can now sign in.');
    if (sharedId && /^[0-9a-f-]{36}$/i.test(sharedId)) loadSavedReport(sharedId, initialShareToken);
  })();
})();
