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

  function syncScanButtons() {
    $$('[data-scroll-scan]').forEach((button) => {
      button.textContent = scanIsRunning() ? 'Running' : 'Run a scan';
      button.classList.toggle('is-running', scanIsRunning());
      button.setAttribute('aria-label', scanIsRunning() ? 'Show running scan progress' : 'Run a scan');
    });
    const submit = form?.querySelector('button[type="submit"]');
    if (submit) {
      submit.innerHTML = scanIsRunning() ? 'Running <span aria-hidden="true">↗</span>' : 'Hunt bugs <span aria-hidden="true">→</span>';
      submit.setAttribute('aria-label', scanIsRunning() ? 'Show running scan progress' : 'Hunt bugs');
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
    $('#deleteAccountButton').disabled = !accountDeletionConfigured;
    $('#deleteMessage').textContent = accountDeletionConfigured ? '' : 'Account deletion requires the server-only Supabase service-role key.';
    $('#accountDialog').showModal();
  });
  $('#accountClose').addEventListener('click', () => $('#accountDialog').close());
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

  function addIssue(parent, item) {
    const row = document.createElement('div');
    row.className = 'issue';
    const severity = document.createElement('span');
    severity.className = `severity ${item.severity}`;
    severity.setAttribute('aria-label', `${item.severity} severity`);
    const body = document.createElement('div');
    const title = document.createElement('h4');
    title.textContent = item.title;
    const detail = document.createElement('p');
    detail.textContent = `${item.detail}${item.evidence ? ` Evidence: ${item.evidence}` : ''}${item.page ? ` · ${new URL(item.page).pathname || '/'}` : ''}`;
    body.append(title, detail);
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = item.category;
    row.append(severity, body, tag);
    parent.append(row);
  }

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
    $('#crawlNotice').textContent = complete
      ? `Site crawl completed: ${data.pagesScanned} internal page${data.pagesScanned === 1 ? '' : 's'} scanned. Sitemap and internal links are used for discovery.`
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

  function renderReport(data) {
    latestReport = data;
    if (data.scanId && data.persisted !== false) {
      const share = activeShareToken ? `&share=${encodeURIComponent(activeShareToken)}` : '';
      history.replaceState({}, '', `${location.pathname}?report=${encodeURIComponent(data.scanId)}${share}#scanner`);
    }
    $('#reportDomain').textContent = new URL(data.target).hostname.replace(/^www\./, '');
    const regression = data.regression && !data.regression.baseline
      ? ` · score ${data.regression.scoreDelta >= 0 ? '+' : ''}${data.regression.scoreDelta} · ${data.regression.newIssues} new / ${data.regression.resolvedIssues} resolved`
      : '';
    $('#reportMeta').textContent = `${data.pagesScanned} page${data.pagesScanned === 1 ? '' : 's'} · ${data.checksRun ?? '—'} checks · ${(data.durationMs / 1000).toFixed(1)}s · ${data.browser}${regression}`;
    $('#scoreValue').textContent = data.score;
    $('#scoreRing').style.setProperty('--score-angle', `${data.score}%`);
    $('#scoreRing').setAttribute('aria-label', `Quality score ${data.score} out of 100`);

    const metrics = $('#metrics');
    metrics.replaceChildren();
    addMetric(metrics, 'Critical', data.counts.critical, data.counts.critical ? 'bad' : 'good');
    addMetric(metrics, 'Major', data.counts.major, data.counts.major ? 'warn' : 'good');
    addMetric(metrics, 'Minor', data.counts.minor, '');
    addMetric(metrics, 'Passed', data.counts.passed, 'good');

    const issues = $('#issues');
    issues.replaceChildren();
    if (data.issues.length === 0) addIssue(issues, { severity: 'low', category: 'QA', title: 'No automated issues found', detail: 'Continue with exploratory and human accessibility testing.' });
    data.issues.forEach((item) => addIssue(issues, item));

    const breakdown = $('#breakdown');
    breakdown.replaceChildren();
    data.signals.forEach((signal) => addSignal(breakdown, signal));
    renderCoverage(data);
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

  function progressStageLabel(phase) {
    return ({ queued: 'Queued', starting: 'Starting browser for', discovering: 'Discovering pages on', scanning: 'Scanning', analyzing: 'Analyzing', saving: 'Saving report for', complete: 'Completed', failed: 'Scan failed for' })[phase] || 'Inspecting';
  }

  function applyProgress(state = {}) {
    if (scanIsRunning()) activeScan.lastState = { ...state };
    const percent = Math.max(0, Math.min(100, Number(state.percent) || 0));
    $('#scanPercent').textContent = `${percent}%`;
    $('#scanBar').style.width = `${percent}%`;
    $('#scanStage').textContent = progressStageLabel(state.phase);
    const scanned = Number(state.pagesScanned) || 0;
    const discovered = Number(state.discoveredPages) || 0;
    $('#scanPages').textContent = discovered ? `${scanned} / ${discovered}` : `${scanned} / discovering`;
    $('#scanChecks').textContent = String(Number(state.checksRun) || 0);
    $('#scanIssues').textContent = String(Number(state.issuesFound) || 0);
    $('#scanElapsed').textContent = formatDuration(Number(state.elapsedMs) || (Date.now() - progressStartedAt));
    $('#scanEta').textContent = Number.isFinite(state.estimatedRemainingMs) ? (state.estimatedRemainingMs <= 0 ? '00:00' : `~${formatDuration(state.estimatedRemainingMs)}`) : 'calculating';
    if (state.phase === 'queued') {
      const position = Number(state.queuePosition) || 1;
      const active = Number(state.activeScans) || 0;
      const capacity = Number(state.maxConcurrentScans) || 1;
      $('#scanCurrent').textContent = `Queued — position ${position}. ${active}/${capacity} scan worker${capacity === 1 ? '' : 's'} active.`;
      $('#scanEta').textContent = 'waiting';
    } else if (state.phase === 'starting') {
      $('#scanCurrent').textContent = 'Worker acquired. Starting isolated Chromium session…';
      $('#scanEta').textContent = 'calculating';
    } else if (state.currentUrl) {
      try {
        const current = new URL(state.currentUrl);
        $('#scanCurrent').textContent = `Current: ${current.pathname}${current.search}`;
      } catch { $('#scanCurrent').textContent = `Current: ${state.currentUrl}`; }
    } else if (state.phase === 'analyzing') $('#scanCurrent').textContent = 'Combining page results and calculating quality signals…';
    else if (state.phase === 'saving') $('#scanCurrent').textContent = 'Persisting report and regression baseline…';
    else if (state.phase === 'complete') $('#scanCurrent').textContent = 'Scan complete.';

    const phases = ['queued', 'discovering', 'scanning', 'analyzing', 'saving'];
    const normalizedPhase = state.phase === 'starting' ? 'discovering' : state.phase;
    const currentIndex = state.phase === 'complete' ? phases.length : Math.max(0, phases.indexOf(normalizedPhase));
    $$('.scan-steps li').forEach((item, index) => {
      item.classList.toggle('done', index < currentIndex || state.phase === 'complete');
      item.classList.toggle('active', index === currentIndex && state.phase !== 'complete');
    });
  }

  function beginProgress(url) {
    clearInterval(progressTimer);
    clearInterval(progressPollTimer);
    empty.hidden = true;
    report.hidden = true;
    progress.hidden = false;
    $('#scanHost').textContent = url.hostname;
    progressStartedAt = Date.now();
    syncScanButtons();
    applyProgress({ phase: 'queued', percent: 1, pagesScanned: 0, discoveredPages: 0, checksRun: 0, issuesFound: 0, elapsedMs: 0, estimatedRemainingMs: null });
    $('#scanCurrent').textContent = 'Preparing isolated Chromium session…';
    progressTimer = setInterval(() => {
      $('#scanElapsed').textContent = formatDuration(Date.now() - progressStartedAt);
    }, 1000);
  }

  async function pollScanProgress(scanId) {
    try {
      const response = await fetch(`/api/scan-progress/${encodeURIComponent(scanId)}`, { headers: { accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) return null;
      const state = await response.json();
      applyProgress(state);
      if (state.phase === 'complete' || state.phase === 'failed') clearInterval(progressPollTimer);
      return state;
    } catch { return null; }
  }

  async function waitForScanResult(scanId, signal) {
    while (!signal.aborted) {
      const state = await pollScanProgress(scanId);
      if (state?.phase === 'failed') throw new Error(state.error || 'The scan failed.');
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
    activeScan = { id: scanId, url: url.href, running: true, controller, lastState: null };
    beginProgress(url);
    const timeout = setTimeout(() => controller.abort(), 30 * 60_000);
    progressPollTimer = setInterval(() => pollScanProgress(scanId), 700);
    setTimeout(() => pollScanProgress(scanId), 150);
    try {
      const response = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ url: url.href, scanId }),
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
      renderReport(payload);
      loadHistory();
      message.textContent = 'Live scan complete. Results are automated and should be human-verified.';
      message.classList.remove('error');
    } catch (error) {
      clearInterval(progressPollTimer);
      if (activeScan?.id === scanId) { activeScan.running = false; syncScanButtons(); }
      progress.hidden = true;
      empty.hidden = false;
      message.textContent = error.name === 'AbortError' ? 'The scan exceeded 30 minutes. The crawler stopped waiting for the browser response.' : error.message;
      message.classList.add('error');
      input.focus();
    } finally {
      clearInterval(progressTimer);
      clearInterval(progressPollTimer);
      clearTimeout(timeout);
    }
  }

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
      row.append(copy, score, delta, button);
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
    await loadHistory();
    if (callback.imported && callback.type === 'recovery') $('#resetDialog').showModal();
    else if (callback.imported) showToast('Email confirmed and account signed in');
    else if (callback.type === 'confirmed') showToast('Email confirmed. You can now sign in.');
    if (sharedId && /^[0-9a-f-]{36}$/i.test(sharedId)) loadSavedReport(sharedId, initialShareToken);
  })();
})();
