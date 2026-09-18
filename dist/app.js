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
  let progressTimer = null;
  let latestReport = null;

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
    detail.textContent = item.evidence ? `${item.detail} Evidence: ${item.evidence}` : item.detail;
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

  function renderReport(data) {
    latestReport = data;
    $('#reportDomain').textContent = new URL(data.target).hostname.replace(/^www\./, '');
    $('#reportMeta').textContent = `${data.pagesScanned} page${data.pagesScanned === 1 ? '' : 's'} scanned in ${(data.durationMs / 1000).toFixed(1)}s · ${data.browser}`;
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
    data.issues.slice(0, 12).forEach((item) => addIssue(issues, item));

    const breakdown = $('#breakdown');
    breakdown.replaceChildren();
    data.signals.forEach((signal) => addSignal(breakdown, signal));
    progress.hidden = true;
    report.hidden = false;
    report.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function beginProgress(url) {
    clearInterval(progressTimer);
    empty.hidden = true;
    report.hidden = true;
    progress.hidden = false;
    $('#scanHost').textContent = url.hostname;
    let value = 4;
    progressTimer = setInterval(() => {
      value = Math.min(92, value + Math.max(1, Math.round((94 - value) / 10)));
      $('#scanPercent').textContent = `${value}%`;
      $('#scanBar').style.width = `${value}%`;
      const active = Math.min(3, Math.floor(value / 24));
      $$('.scan-steps li').forEach((item, index) => item.classList.toggle('active', index <= active));
    }, 450);
  }

  async function runScan(url) {
    beginProgress(url);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 75000);
    try {
      const response = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ url: url.href }),
        signal: controller.signal
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'The scan could not be completed.');
      clearInterval(progressTimer);
      $('#scanPercent').textContent = '100%';
      $('#scanBar').style.width = '100%';
      renderReport(payload);
      message.textContent = 'Live scan complete. Results are automated and should be human-verified.';
      message.classList.remove('error');
    } catch (error) {
      clearInterval(progressTimer);
      progress.hidden = true;
      empty.hidden = false;
      message.textContent = error.name === 'AbortError' ? 'The scan timed out. Try a simpler public page.' : error.message;
      message.classList.add('error');
      input.focus();
    } finally { clearTimeout(timeout); }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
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
    report.hidden = true;
    empty.hidden = false;
    input.value = '';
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

  $('#tryBattle').addEventListener('click', () => {
    document.querySelector('.battle-board').animate([{ transform: 'rotate(1deg)' }, { transform: 'rotate(-1deg) scale(1.015)' }, { transform: 'rotate(1deg)' }], { duration: 520, easing: 'ease-out' });
    showToast('ACME wins by 4 points');
  });
  $$('[data-scroll-scan]').forEach((button) => button.addEventListener('click', () => {
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => input.focus(), 450);
  }));
  $('#year').textContent = new Date().getFullYear();
})();
