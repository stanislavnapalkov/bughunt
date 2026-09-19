import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserStatus, closeBrowser, scanWebsite } from './crawler.mjs';
import { claimScan, closeDatabase, completeScan, createReportShare, databaseStatus, deleteScan, failScan, getHistory, getRecoverableScans, getReport, heartbeatScan, initDatabase, queueScan, revokeReportShare } from './database.mjs';
import { accountDeletionStatus, authenticationStatus, changePassword, clearAuthCookies, deleteAccount, importSession, requestPasswordRecovery, resolveActor, signIn, signOutCurrent, signOutEverywhere, signUp, updateRecoveredPassword } from './auth.mjs';
import { resolveIdentity } from './identity.mjs';
import { createPauseControl } from './pause-control.mjs';
import { assertPublicUrl, isAllowedOrigin } from './security.mjs';
import { openArtifact } from './artifacts.mjs';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const configuredMaxPages = Number(process.env.BUGHUNT_MAX_PAGES || 250);
const maxPages = Number.isFinite(configuredMaxPages) && configuredMaxPages > 0 ? Math.min(Math.floor(configuredMaxPages), 1000) : 250;
const configuredMaxConcurrent = Number(process.env.BUGHUNT_MAX_CONCURRENT_SCANS || process.env.MAX_CONCURRENT_SCANS || 1);
const maxConcurrentScans = Number.isFinite(configuredMaxConcurrent) && configuredMaxConcurrent > 0 ? Math.min(Math.floor(configuredMaxConcurrent), 4) : 1;
const configuredMaxQueue = Number(process.env.BUGHUNT_MAX_SCAN_QUEUE || 20);
const maxScanQueue = Number.isFinite(configuredMaxQueue) && configuredMaxQueue > 0 ? Math.min(Math.floor(configuredMaxQueue), 100) : 20;
const rateLimit = Number(process.env.RATE_LIMIT_PER_MINUTE || 8);
const timeout = Number(process.env.NAVIGATION_TIMEOUT_MS || 25000);
const configuredScanTimeout = Number(process.env.BUGHUNT_SCAN_TIMEOUT_MS || 25 * 60_000);
const scanTimeoutMs = Number.isFinite(configuredScanTimeout) && configuredScanTimeout >= 60_000 ? Math.min(Math.floor(configuredScanTimeout), 60 * 60_000) : 25 * 60_000;
const configuredScanBudget = Number(process.env.BUGHUNT_SCAN_TIME_BUDGET_MS || Math.max(60_000, scanTimeoutMs - 120_000));
const scanTimeBudgetMs = Number.isFinite(configuredScanBudget) && configuredScanBudget >= 60_000 ? Math.min(Math.floor(configuredScanBudget), Math.max(60_000, scanTimeoutMs - 30_000)) : Math.max(60_000, scanTimeoutMs - 120_000);
const configuredPageConcurrency = Number(process.env.BUGHUNT_PAGE_CONCURRENCY || 2);
const pageConcurrency = Number.isFinite(configuredPageConcurrency) && configuredPageConcurrency > 0 ? Math.min(Math.floor(configuredPageConcurrency), 6) : 2;
const configuredCoreBudget = Number(process.env.BUGHUNT_CORE_TIME_BUDGET_MS || 10 * 60_000);
const coreTimeBudgetMs = Number.isFinite(configuredCoreBudget) && configuredCoreBudget >= 120_000 ? Math.min(Math.floor(configuredCoreBudget), scanTimeBudgetMs) : Math.min(10 * 60_000, scanTimeBudgetMs);
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
const apiToken = process.env.API_TOKEN || '';
const appBaseUrl = (process.env.APP_BASE_URL || '').trim().replace(/\/$/, '');
const appVersion = '0.9.5';
const workerId = crypto.randomUUID();
const requests = new Map();
const authRequests = new Map();
const scanProgress = new Map();
const scanResults = new Map();
const scanQueue = [];
const scanJobs = new Map();
const scanOwners = new Map();
let activeScans = 0;
let recoveryTimer = null;

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests"
};

function sendJson(response, status, payload, origin = '', extraHeaders = {}) {
  response.writeHead(status, { ...securityHeaders, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-bughunt-version': appVersion, ...(origin ? { 'access-control-allow-origin': origin, vary: 'origin' } : {}), ...extraHeaders });
  response.end(JSON.stringify(payload));
}


function updateScanProgress(scanId, patch) {
  const previous = scanProgress.get(scanId) || { scanId, phase: 'queued', percent: 1, pagesScanned: 0, discoveredPages: 0, checksRun: 0, issuesFound: 0, elapsedMs: 0, estimatedRemainingMs: null, currentUrl: '' };
  scanProgress.set(scanId, { ...previous, ...patch, updatedAt: Date.now() });
}

function scheduleProgressCleanup(scanId) {
  const timer = setTimeout(() => {
    scanProgress.delete(scanId);
    scanResults.delete(scanId);
    scanJobs.delete(scanId);
    scanOwners.delete(scanId);
  }, 10 * 60_000);
  timer.unref?.();
}

function refreshQueuePositions() {
  scanQueue.forEach((job, index) => updateScanProgress(job.scanId, {
    phase: job.pause.paused ? 'paused' : 'queued',
    percent: 1,
    queuePosition: index + 1,
    queuedScans: scanQueue.length,
    activeScans,
    maxConcurrentScans,
    currentUrl: ''
  }));
}

async function processScanJob(job) {
  activeScans += 1;
  refreshQueuePositions();
  const { scanId, target, environment, scanContext, userId, controller, pause } = job;
  const startedAt = Date.now();
  let leaseHeartbeat = null;
  try {
    if (scanContext) {
      const claimed = await claimScan(scanId, workerId);
      if (!claimed) return;
      leaseHeartbeat = setInterval(() => heartbeatScan(scanId, workerId).catch(() => {}), 30_000);
      leaseHeartbeat.unref?.();
    }
    updateScanProgress(scanId, {
      phase: 'starting', percent: 2, queuePosition: 0, queuedScans: scanQueue.length,
      activeScans, maxConcurrentScans, elapsedMs: 0, currentUrl: target.href
    });
    let watchdog;
    const scanTask = scanWebsite(target.href, {
      maxPages: job.maxPages ?? maxPages, timeout, scanId, environment, concurrency: job.pageConcurrency ?? pageConcurrency, timeBudgetMs: job.timeBudgetMs ?? scanTimeBudgetMs, scanMode: job.scanMode || 'core',
      signal: controller.signal,
      pause,
      onSnapshot: (snapshot) => { job.partialReport = snapshot; },
      onProgress: (state) => {
        job.lastProgress = state;
        if (!pause.paused) updateScanProgress(scanId, { ...state, activeScans, queuedScans: scanQueue.length, maxConcurrentScans });
      }
    });
    scanTask.catch(() => {});
    const watchdogTask = new Promise((_, reject) => {
      watchdog = setInterval(() => {
        if (Date.now() - startedAt - pause.pausedDurationMs() < scanTimeoutMs) return;
        const error = new Error(`Scan hard timeout exceeded ${Math.round(scanTimeoutMs / 60000)} active minutes. Partial results could not be finalized in time.`);
        controller.abort(error);
        clearInterval(watchdog);
        reject(error);
      }, 1000);
      watchdog.unref?.();
    });
    let report;
    try {
      report = await Promise.race([scanTask, watchdogTask]);
    } finally {
      clearInterval(watchdog);
    }
    updateScanProgress(scanId, {
      phase: 'saving', percent: 98, pagesScanned: report.pagesScanned, discoveredPages: report.discoveredPages,
      checksRun: report.checksRun, issuesFound: report.issues.length, estimatedRemainingMs: null, currentUrl: ''
    });
    report.persisted = await completeScan(report, scanContext).catch((error) => {
      console.error('Could not complete scan in PostgreSQL:', error.message);
      failScan(scanId, scanContext, error.message).catch(() => {});
      return false;
    });
    scanResults.set(scanId, { report, userId, completedAt: Date.now() });
    updateScanProgress(scanId, {
      phase: 'complete', percent: 100, pagesScanned: report.pagesScanned, discoveredPages: report.discoveredPages,
      checksRun: report.checksRun, issuesFound: report.issues.length, elapsedMs: report.durationMs, estimatedRemainingMs: 0,
      currentUrl: '', resultAvailable: true
    });
    scheduleProgressCleanup(scanId);
  } catch (error) {
    const cancelled = controller.signal.aborted && controller.signal.reason?.code === 'USER_CANCELLED';
    const safeMessage = cancelled ? 'Scan cancelled by user.' : error instanceof Error ? error.message : 'The scan failed.';
    if (!cancelled) console.error(`Scan ${scanId} failed:`, safeMessage);
    if (/watchdog|browser.*disconnect|target page.*closed|context.*closed/i.test(safeMessage)) {
      await closeBrowser().catch(() => {});
    }
    updateScanProgress(scanId, {
      phase: cancelled ? 'cancelled' : 'failed', percent: 100, error: safeMessage.slice(0, 300), estimatedRemainingMs: null,
      elapsedMs: Date.now() - startedAt, currentUrl: ''
    });
    if (scanContext) await failScan(scanId, scanContext, safeMessage).catch(() => {});
    scheduleProgressCleanup(scanId);
  } finally {
    clearInterval(leaseHeartbeat);
    scanJobs.delete(scanId);
    activeScans = Math.max(0, activeScans - 1);
    refreshQueuePositions();
    queueMicrotask(drainScanQueue);
  }
}

async function recoverPendingJobs() {
  if (databaseStatus() !== 'connected') return 0;
  const availableSlots = Math.max(0, maxScanQueue - scanJobs.size);
  if (!availableSlots) return 0;
  const pending = await getRecoverableScans(availableSlots);
  let recovered = 0;
  for (const stored of pending) {
    if (scanJobs.has(stored.scanId)) continue;
    try {
      const target = await assertPublicUrl(stored.sourceUrl);
      const recoveredMode = stored.environment?.scanMode === 'deep' ? 'deep' : 'core';
      const job = {
        ...stored, target, controller: new AbortController(), pause: createPauseControl(),
        scanMode: recoveredMode,
        maxPages: Number(stored.environment?.pageLimit) || (recoveredMode === 'core' ? Math.min(maxPages, 100) : maxPages),
        pageConcurrency: Number(stored.environment?.pageConcurrency) || (recoveredMode === 'core' ? Math.min(5, Math.max(pageConcurrency, 4)) : Math.min(pageConcurrency, 2)),
        timeBudgetMs: Number(stored.environment?.timeBudgetMs) || (recoveredMode === 'core' ? coreTimeBudgetMs : scanTimeBudgetMs),
        lastProgress: null, partialReport: null, recovered: true
      };
      scanJobs.set(job.scanId, job);
      scanOwners.set(job.scanId, job.userId);
      scanQueue.push(job);
      updateScanProgress(job.scanId, {
        phase: 'queued', percent: 1, targetHost: target.hostname, queuePosition: scanQueue.length,
        queuedScans: scanQueue.length, activeScans, maxConcurrentScans, pagesScanned: 0,
        discoveredPages: 0, checksRun: 0, issuesFound: 0, recovered: true
      });
      recovered += 1;
    } catch (error) {
      await failScan(stored.scanId, stored.scanContext, `Recovered job rejected: ${error.message}`).catch(() => {});
    }
  }
  refreshQueuePositions();
  queueMicrotask(drainScanQueue);
  return recovered;
}

function drainScanQueue() {
  while (activeScans < maxConcurrentScans && scanQueue.length) {
    const runnableIndex = scanQueue.findIndex((job) => !job.pause.paused);
    if (runnableIndex < 0) break;
    const [job] = scanQueue.splice(runnableIndex, 1);
    refreshQueuePositions();
    void processScanJob(job);
  }
}

function clientIp(request) {
  return String(request.headers['cf-connecting-ip'] || request.headers['x-forwarded-for'] || request.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

function rateLimited(ip) {
  const now = Date.now();
  const recent = (requests.get(ip) || []).filter((time) => now - time < 60000);
  recent.push(now);
  requests.set(ip, recent);
  return recent.length > rateLimit;
}

function authRateLimited(ip) {
  const now = Date.now();
  const recent = (authRequests.get(ip) || []).filter((time) => now - time < 10 * 60_000);
  recent.push(now);
  authRequests.set(ip, recent);
  return recent.length > 12;
}

function validEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function authErrorMessage(error) {
  const message = error instanceof Error ? error.message : 'Authentication failed.';
  return message.replace(/supabase/gi, 'authentication service').slice(0, 240);
}

function sameOriginJsonMutation(request, requestUrl, originAllowed) {
  if (!originAllowed) return false;
  const origin = String(request.headers.origin || '');
  const fetchSite = String(request.headers['sec-fetch-site'] || '');
  const contentType = String(request.headers['content-type'] || '').toLowerCase();
  if (origin && origin !== requestUrl.origin) return false;
  if (fetchSite === 'cross-site') return false;
  return contentType.startsWith('application/json');
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 16_384) throw new Error('Request body is too large.');
  }
  try { return JSON.parse(body || '{}'); }
  catch { throw new Error('Request body must be valid JSON.'); }
}

async function serveStatic(pathname, response) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch { return false; }
  const requested = pathname === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const safe = normalize(requested).replace(/^(\.\.(\/|\\|$))+/, '');
  const file = join(root, safe);
  if (!file.startsWith(root)) return false;
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    const revalidate = file.endsWith('index.html') || file.endsWith('app.js') || file.endsWith('styles.css');
    response.writeHead(200, { ...securityHeaders, 'content-type': types[extname(file)] || 'application/octet-stream', 'cache-control': revalidate ? 'no-cache' : 'public, max-age=3600' });
    createReadStream(file).pipe(response);
    return true;
  } catch { return false; }
}

const server = createServer(async (request, response) => {
  const forwardedProto = String(request.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const requestUrl = new URL(request.url, `${forwardedProto}://${request.headers.host || 'localhost'}`);
  const origin = request.headers.origin || '';
  const originAllowed = !origin || origin === requestUrl.origin || isAllowedOrigin(origin, allowedOrigins);

  if (request.method === 'OPTIONS' && requestUrl.pathname === '/api/scan') {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    response.writeHead(204, { ...securityHeaders, 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization', vary: 'origin' });
    return response.end();
  }
  if (request.method === 'GET' && requestUrl.pathname === '/health') return sendJson(response, 200, { status: 'ok', version: appVersion, activeScans, queuedScans: scanQueue.length, maxConcurrentScans, pageConcurrency, scanTimeoutMs, scanTimeBudgetMs, coreTimeBudgetMs, queueBackend: databaseStatus() === 'connected' ? 'postgresql' : 'memory', browser: browserStatus(), database: databaseStatus() });

  if (request.method === 'GET' && requestUrl.pathname === '/api/auth/session') {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    try {
      const actor = await resolveActor(request);
      return sendJson(response, 200, { configured: authenticationStatus() === 'configured', accountDeletionConfigured: accountDeletionStatus(), authenticated: actor.authenticated, user: actor.user }, origin, { 'set-cookie': actor.cookies });
    } catch (error) {
      console.error('Could not resolve account session:', error.message);
      return sendJson(response, 503, { error: 'Account session is temporarily unavailable.' }, origin);
    }
  }

  if (request.method === 'POST' && (requestUrl.pathname === '/api/auth/signup' || requestUrl.pathname === '/api/auth/login')) {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    if (authRateLimited(clientIp(request))) return sendJson(response, 429, { error: 'Too many account attempts. Try again later.' }, origin);
    if (databaseStatus() !== 'connected') return sendJson(response, 503, { error: 'Account storage is unavailable.' }, origin);
    try {
      const body = await readJson(request);
      if (!validEmail(body.email)) return sendJson(response, 400, { error: 'Enter a valid email address.' }, origin);
      if (typeof body.password !== 'string' || body.password.length < 15 || body.password.length > 128) {
        return sendJson(response, 400, { error: 'Use a password or passphrase between 15 and 128 characters.' }, origin);
      }
      const result = requestUrl.pathname.endsWith('/signup')
        ? await signUp(request, { email: body.email.trim().toLowerCase(), password: body.password, displayName: typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 80) : '' })
        : await signIn(request, { email: body.email.trim().toLowerCase(), password: body.password });
      return sendJson(response, 200, { authenticated: result.authenticated, requiresConfirmation: Boolean(result.requiresConfirmation), user: result.user }, origin, { 'set-cookie': result.cookies });
    } catch (error) {
      console.warn('Account authentication attempt failed:', authErrorMessage(error));
      const generic = requestUrl.pathname.endsWith('/login') ? 'Unable to sign in with those credentials.' : 'Unable to create the account. Check your email for an existing confirmation message.';
      return sendJson(response, 400, { error: generic }, origin);
    }
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/auth/logout') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    await signOutCurrent(request).catch(() => {});
    const identity = resolveIdentity(request);
    return sendJson(response, 200, { authenticated: false }, origin, { 'set-cookie': [...clearAuthCookies(request), identity.cookie] });
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/auth/recover') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    if (authRateLimited(clientIp(request))) return sendJson(response, 429, { error: 'Too many account attempts. Try again later.' }, origin);
    try {
      const body = await readJson(request);
      if (validEmail(body.email)) await requestPasswordRecovery(body.email.trim().toLowerCase());
    } catch (error) {
      console.warn('Password recovery request failed:', authErrorMessage(error));
    }
    return sendJson(response, 200, { message: 'If that email is registered, a password recovery message will be sent.' }, origin);
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/auth/import-session') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    try {
      const body = await readJson(request);
      const result = await importSession(request, { accessToken: body.accessToken, refreshToken: body.refreshToken });
      return sendJson(response, 200, { authenticated: true, user: result.user }, origin, { 'set-cookie': result.cookies });
    } catch {
      return sendJson(response, 400, { error: 'The email link is invalid or expired.' }, origin);
    }
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/auth/password') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    try {
      const body = await readJson(request);
      if (typeof body.password !== 'string' || body.password.length < 15 || body.password.length > 128) {
        return sendJson(response, 400, { error: 'Use a password or passphrase between 15 and 128 characters.' }, origin);
      }
      await updateRecoveredPassword(request, body.password);
      const identity = resolveIdentity(request);
      return sendJson(response, 200, { updated: true }, origin, { 'set-cookie': [...clearAuthCookies(request), identity.cookie] });
    } catch {
      return sendJson(response, 400, { error: 'Password could not be updated. Request a new recovery email.' }, origin);
    }
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/auth/change-password') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    if (authRateLimited(clientIp(request))) return sendJson(response, 429, { error: 'Too many account attempts. Try again later.' }, origin);
    try {
      const body = await readJson(request);
      if (typeof body.currentPassword !== 'string' || body.currentPassword.length > 128) {
        return sendJson(response, 400, { error: 'Enter your current password.' }, origin);
      }
      if (typeof body.newPassword !== 'string' || body.newPassword.length < 15 || body.newPassword.length > 128) {
        return sendJson(response, 400, { error: 'Use a new password or passphrase between 15 and 128 characters.' }, origin);
      }
      if (body.currentPassword === body.newPassword) return sendJson(response, 400, { error: 'Choose a password different from the current password.' }, origin);
      await changePassword(request, body.currentPassword, body.newPassword);
      const identity = resolveIdentity(request);
      return sendJson(response, 200, { updated: true }, origin, { 'set-cookie': [...clearAuthCookies(request), identity.cookie] });
    } catch {
      return sendJson(response, 400, { error: 'Password change failed. Verify your current password and try again.' }, origin);
    }
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/auth/logout-all') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    try { await signOutEverywhere(request); }
    catch { return sendJson(response, 401, { error: 'Authentication is required.' }, origin, { 'set-cookie': clearAuthCookies(request) }); }
    const identity = resolveIdentity(request);
    return sendJson(response, 200, { authenticated: false }, origin, { 'set-cookie': [...clearAuthCookies(request), identity.cookie] });
  }

  if (request.method === 'DELETE' && requestUrl.pathname === '/api/account') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    if (authRateLimited(clientIp(request))) return sendJson(response, 429, { error: 'Too many account attempts. Try again later.' }, origin);
    try {
      const actor = await resolveActor(request);
      const body = await readJson(request);
      if (typeof body.password !== 'string' || body.password.length > 128) return sendJson(response, 400, { error: 'Current password is required.' }, origin);
      await deleteAccount(request, actor, body.password);
      const identity = resolveIdentity(request);
      return sendJson(response, 200, { deleted: true }, origin, { 'set-cookie': [...clearAuthCookies(request), identity.cookie] });
    } catch {
      return sendJson(response, 400, { error: 'Account deletion failed. Verify your current password and try again.' }, origin);
    }
  }

  if (request.method === 'GET' && requestUrl.pathname === '/api/history') {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    const actor = await resolveActor(request).catch(() => null);
    const headers = actor ? { 'set-cookie': actor.cookies } : {};
    if (databaseStatus() !== 'connected' || !actor) return sendJson(response, 503, { error: 'History storage is unavailable.' }, origin, headers);
    try {
      const history = await getHistory(actor.userId, requestUrl.searchParams.get('limit'));
      return sendJson(response, 200, { scans: history }, origin, headers);
    } catch {
      return sendJson(response, 503, { error: 'History is temporarily unavailable.' }, origin, headers);
    }
  }

  const historyDeleteMatch = requestUrl.pathname.match(/^\/api\/history\/([0-9a-f-]{36})$/i);
  if (request.method === 'DELETE' && historyDeleteMatch) {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    if (databaseStatus() !== 'connected') return sendJson(response, 503, { error: 'History storage is unavailable.' }, origin);
    try {
      const actor = await resolveActor(request);
      const scanId = historyDeleteMatch[1];
      if (scanJobs.has(scanId)) return sendJson(response, 409, { error: 'Stop the active scan before deleting it.' }, origin, { 'set-cookie': actor.cookies });
      const deleted = await deleteScan(scanId, actor.userId);
      return deleted
        ? sendJson(response, 200, { deleted: true }, origin, { 'set-cookie': actor.cookies })
        : sendJson(response, 404, { error: 'Scan not found or cannot be deleted.' }, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'The scan could not be deleted.' }, origin);
    }
  }

  if (request.method === 'GET' && requestUrl.pathname === '/api/scans/active') {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    try {
      const actor = await resolveActor(request);
      const scans = [...scanJobs.values()]
        .filter((job) => job.userId === actor.userId)
        .map((job) => ({
          scanId: job.scanId, url: job.target.href, paused: job.pause.paused,
          state: scanProgress.get(job.scanId) || { phase: 'queued', percent: 1 }
        }))
        .sort((a, b) => Number(b.state.updatedAt || 0) - Number(a.state.updatedAt || 0));
      return sendJson(response, 200, { scans }, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'Active scans are temporarily unavailable.' }, origin);
    }
  }

  const progressMatch = requestUrl.pathname.match(/^\/api\/scan-progress\/([0-9a-f-]{36})$/i);
  if (request.method === 'GET' && progressMatch) {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    try {
      const actor = await resolveActor(request);
      const state = scanProgress.get(progressMatch[1]);
      if (!state || scanOwners.get(progressMatch[1]) !== actor.userId) return sendJson(response, 404, { error: 'Scan progress is not available.' }, origin, { 'set-cookie': actor.cookies });
      return sendJson(response, 200, state, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'Scan progress is temporarily unavailable.' }, origin);
    }
  }

  const previewMatch = requestUrl.pathname.match(/^\/api\/scans\/([0-9a-f-]{36})\/preview$/i);
  if (request.method === 'GET' && previewMatch) {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    try {
      const actor = await resolveActor(request);
      const job = scanJobs.get(previewMatch[1]);
      if (!job || job.userId !== actor.userId) return sendJson(response, 404, { error: 'Paused scan not found.' }, origin, { 'set-cookie': actor.cookies });
      if (!job.pause.paused) return sendJson(response, 409, { error: 'Pause the scan before opening interim results.' }, origin, { 'set-cookie': actor.cookies });
      if (!job.partialReport) return sendJson(response, 409, { error: 'The first page is still finishing. Try again in a moment.' }, origin, { 'set-cookie': actor.cookies });
      return sendJson(response, 200, job.partialReport, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'Interim results are temporarily unavailable.' }, origin);
    }
  }

  const cancelScanMatch = requestUrl.pathname.match(/^\/api\/scans\/([0-9a-f-]{36})$/i);
  if (request.method === 'PATCH' && cancelScanMatch) {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    try {
      const actor = await resolveActor(request);
      const scanId = cancelScanMatch[1];
      const job = scanJobs.get(scanId) || scanQueue.find((candidate) => candidate.scanId === scanId);
      if (!job || job.userId !== actor.userId) return sendJson(response, 404, { error: 'Running scan not found.' }, origin, { 'set-cookie': actor.cookies });
      const body = await readJson(request);
      const action = String(body.action || '').toLowerCase();
      if (!['pause', 'resume'].includes(action)) return sendJson(response, 400, { error: 'Action must be pause or resume.' }, origin, { 'set-cookie': actor.cookies });
      const queued = scanQueue.includes(job);
      if (action === 'pause') {
        job.pause.pause();
        updateScanProgress(scanId, {
          ...(job.lastProgress || {}), phase: 'paused', pausedFrom: queued ? 'queued' : (job.lastProgress?.phase || 'scanning'),
          queuePosition: queued ? scanQueue.indexOf(job) + 1 : 0, estimatedRemainingMs: null, currentUrl: ''
        });
      } else {
        job.pause.resume();
        const resumedPhase = queued ? 'queued' : (job.lastProgress?.phase || 'scanning');
        updateScanProgress(scanId, {
          ...(job.lastProgress || {}), phase: resumedPhase, pausedFrom: '',
          queuePosition: queued ? scanQueue.indexOf(job) + 1 : 0
        });
        refreshQueuePositions();
        queueMicrotask(drainScanQueue);
      }
      return sendJson(response, 200, { scanId, status: action === 'pause' ? 'paused' : 'running' }, origin, { 'set-cookie': actor.cookies });
    } catch (error) {
      if (error?.message === 'Request body is too large.') return sendJson(response, 413, { error: error.message }, origin);
      return sendJson(response, 503, { error: 'The scan state could not be changed.' }, origin);
    }
  }

  if (request.method === 'DELETE' && cancelScanMatch) {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    try {
      const actor = await resolveActor(request);
      const scanId = cancelScanMatch[1];
      const job = scanJobs.get(scanId) || scanQueue.find((candidate) => candidate.scanId === scanId);
      if (!job || job.userId !== actor.userId) return sendJson(response, 404, { error: 'Running scan not found.' }, origin, { 'set-cookie': actor.cookies });
      const queueIndex = scanQueue.findIndex((candidate) => candidate.scanId === scanId);
      if (queueIndex >= 0) {
        scanQueue.splice(queueIndex, 1);
        scanJobs.delete(scanId);
        updateScanProgress(scanId, { phase: 'cancelled', percent: 100, error: 'Scan cancelled by user.', queuePosition: 0, estimatedRemainingMs: null, currentUrl: '' });
        if (job.scanContext) await failScan(scanId, job.scanContext, 'Scan cancelled by user.').catch(() => {});
        scheduleProgressCleanup(scanId);
        refreshQueuePositions();
      } else {
        const reason = new Error('Scan cancelled by user.');
        reason.code = 'USER_CANCELLED';
        updateScanProgress(scanId, { phase: 'cancelling', error: '', estimatedRemainingMs: null, currentUrl: '' });
        job.controller.abort(reason);
      }
      return sendJson(response, 202, { scanId, status: queueIndex >= 0 ? 'cancelled' : 'cancelling' }, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'The scan could not be stopped.' }, origin);
    }
  }

  const scanResultMatch = requestUrl.pathname.match(/^\/api\/scan-result\/([0-9a-f-]{36})$/i);
  if (request.method === 'GET' && scanResultMatch) {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    const stored = scanResults.get(scanResultMatch[1]);
    if (!stored) {
      const state = scanProgress.get(scanResultMatch[1]);
      if (state?.phase === 'failed') return sendJson(response, 409, { error: state.error || 'The scan failed.' }, origin);
      return sendJson(response, 404, { error: 'Scan result is not available yet.' }, origin);
    }
    try {
      const actor = await resolveActor(request);
      if (stored.userId && actor.userId !== stored.userId) return sendJson(response, 404, { error: 'Scan result not found.' }, origin, { 'set-cookie': actor.cookies });
      return sendJson(response, 200, stored.report, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'Scan result is temporarily unavailable.' }, origin);
    }
  }

  const reportMatch = requestUrl.pathname.match(/^\/api\/reports\/([0-9a-f-]{36})$/i);
  if (request.method === 'GET' && reportMatch) {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    if (databaseStatus() !== 'connected') return sendJson(response, 503, { error: 'Report storage is unavailable.' }, origin);
    try {
      const actor = await resolveActor(request);
      const saved = await getReport(reportMatch[1], actor.userId, requestUrl.searchParams.get('share') || '');
      return saved ? sendJson(response, 200, saved, origin, { 'set-cookie': actor.cookies }) : sendJson(response, 404, { error: 'Report not found.' }, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'Report storage is temporarily unavailable.' }, origin);
    }
  }


  const artifactMatch = requestUrl.pathname.match(/^\/api\/reports\/([0-9a-f-]{36})\/artifacts\/([^/]+)$/i);
  if ((request.method === 'GET' || request.method === 'HEAD') && artifactMatch) {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    if (databaseStatus() !== 'connected') return sendJson(response, 503, { error: 'Report storage is unavailable.' }, origin);
    try {
      const actor = await resolveActor(request);
      const allowed = await getReport(artifactMatch[1], actor.userId, requestUrl.searchParams.get('share') || '');
      if (!allowed) return sendJson(response, 404, { error: 'Artifact not found.' }, origin, { 'set-cookie': actor.cookies });
      const artifact = await openArtifact(artifactMatch[1], decodeURIComponent(artifactMatch[2]));
      if (!artifact) return sendJson(response, 404, { error: 'Artifact not found.' }, origin, { 'set-cookie': actor.cookies });
      const ext = extname(artifact.name).toLowerCase();
      const artifactTypes = { '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.webm':'video/webm', '.zip':'application/zip' };
      response.writeHead(200, { ...securityHeaders, 'content-type': artifactTypes[ext] || 'application/octet-stream', 'content-length': artifact.size, 'cache-control':'private, max-age=300', 'content-disposition': `inline; filename="${artifact.name}"`, 'set-cookie': actor.cookies });
      if (request.method === 'HEAD') return response.end();
      artifact.stream().pipe(response);
      return;
    } catch {
      return sendJson(response, 503, { error: 'Artifact is temporarily unavailable.' }, origin);
    }
  }

  const shareMatch = requestUrl.pathname.match(/^\/api\/reports\/([0-9a-f-]{36})\/share$/i);
  if ((request.method === 'POST' || request.method === 'DELETE') && shareMatch) {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    if (databaseStatus() !== 'connected') return sendJson(response, 503, { error: 'Report storage is unavailable.' }, origin);
    try {
      const actor = await resolveActor(request);
      if (request.method === 'DELETE') {
        const revoked = await revokeReportShare(shareMatch[1], actor.userId);
        return revoked ? sendJson(response, 200, { revoked: true }, origin, { 'set-cookie': actor.cookies }) : sendJson(response, 404, { error: 'Report not found.' }, origin, { 'set-cookie': actor.cookies });
      }
      const token = await createReportShare(shareMatch[1], actor.userId);
      if (!token) return sendJson(response, 404, { error: 'Report not found.' }, origin, { 'set-cookie': actor.cookies });
      const baseUrl = /^https?:\/\//i.test(appBaseUrl) ? appBaseUrl : requestUrl.origin;
      return sendJson(response, 200, { url: `${baseUrl}/?report=${shareMatch[1]}&share=${encodeURIComponent(token)}#scanner` }, origin, { 'set-cookie': actor.cookies });
    } catch {
      return sendJson(response, 503, { error: 'Report sharing is temporarily unavailable.' }, origin);
    }
  }

  if (request.method === 'POST' && requestUrl.pathname === '/api/scan') {
    if (!sameOriginJsonMutation(request, requestUrl, originAllowed)) return sendJson(response, 403, { error: 'Request is not allowed.' });
    if (apiToken && request.headers.authorization !== `Bearer ${apiToken}`) return sendJson(response, 401, { error: 'Authentication is required.' }, origin);
    if (rateLimited(clientIp(request))) return sendJson(response, 429, { error: 'Too many scans. Try again in a minute.' }, origin);
    if (scanQueue.length >= maxScanQueue) return sendJson(response, 503, { error: 'The scan queue is full. Try again shortly.' }, origin);
    let scanId = null;
    let actor = null;
    try {
      const body = await readJson(request);
      if (typeof body.url !== 'string' || body.url.length > 2048) return sendJson(response, 400, { error: 'A valid URL is required.' }, origin);
      const target = await assertPublicUrl(body.url);
      const requestedMode = String(body.mode || '').toLowerCase();
      const scanMode = requestedMode === 'deep' ? 'deep' : 'core';
      const modePageLimit = scanMode === 'core' ? Math.min(maxPages, 100) : maxPages;
      const modeConcurrency = scanMode === 'deep' ? Math.min(pageConcurrency, 2) : Math.min(5, Math.max(pageConcurrency, 4));
      const modeTimeBudgetMs = scanMode === 'core' ? coreTimeBudgetMs : scanTimeBudgetMs;
      actor = await resolveActor(request);
      const requestedScanId = typeof body.scanId === 'string' && /^[0-9a-f-]{36}$/i.test(body.scanId) ? body.scanId : '';
      scanId = requestedScanId || crypto.randomUUID();
      if (scanProgress.has(scanId) || scanQueue.some((job) => job.scanId === scanId)) return sendJson(response, 409, { error: 'That scan is already running.' }, origin, { 'set-cookie': actor.cookies });
      const environment = {
        crawlerVersion: '0.9.5',
        browser: 'Chromium via Playwright 1.63.0',
        viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
        flowMode: scanMode === 'deep' ? 'public-read-only' : 'disabled-core',
        scanMode,
        pageConcurrency: modeConcurrency,
        pageLimit: modePageLimit,
        timeBudgetMs: modeTimeBudgetMs,
        maxConcurrentScans,
        node: process.version,
        platform: process.platform
      };
      let scanContext = null;
      try {
        scanContext = await queueScan({ scanId, userId: actor.userId, sourceUrl: target.href, environment });
      } catch (error) {
        console.error('Could not queue scan in PostgreSQL:', error.message);
        if (databaseStatus() === 'connected') throw new Error('The durable scan queue is temporarily unavailable. Try again shortly.');
      }
      const queuePosition = scanQueue.length + (activeScans >= maxConcurrentScans ? 1 : 0) + 1;
      updateScanProgress(scanId, {
        phase: 'queued', percent: 1, targetHost: target.hostname, queuePosition, queuedScans: scanQueue.length + 1,
        activeScans, maxConcurrentScans, pagesScanned: 0, discoveredPages: 0, checksRun: 0, issuesFound: 0
      });
      const job = { scanId, target, environment, scanContext, userId: actor.userId, controller: new AbortController(), pause: createPauseControl(), lastProgress: null, partialReport: null, scanMode, maxPages: modePageLimit, pageConcurrency: modeConcurrency, timeBudgetMs: modeTimeBudgetMs };
      scanJobs.set(scanId, job);
      scanOwners.set(scanId, actor.userId);
      scanQueue.push(job);
      refreshQueuePositions();
      queueMicrotask(drainScanQueue);
      return sendJson(response, 202, {
        scanId, status: 'queued', mode: scanMode, queuePosition: scanProgress.get(scanId)?.queuePosition || 1,
        activeScans, queuedScans: scanQueue.length, maxConcurrentScans
      }, origin, { 'set-cookie': actor.cookies });
    } catch (error) {
      const safeMessage = error instanceof Error ? error.message : 'The scan could not be queued.';
      if (scanId) {
        updateScanProgress(scanId, { phase: 'failed', percent: 100, error: safeMessage.slice(0, 300), estimatedRemainingMs: null });
        scheduleProgressCleanup(scanId);
      }
      return sendJson(response, 400, { error: safeMessage.slice(0, 300) }, origin, actor ? { 'set-cookie': actor.cookies } : {});
    }
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && await serveStatic(requestUrl.pathname, response)) return;
  return sendJson(response, 404, { error: 'Not found.' });
});

await initDatabase()
  .then(async (enabled) => {
    console.log(enabled ? 'PostgreSQL report storage connected.' : 'PostgreSQL report storage disabled.');
    if (enabled) {
      try { console.log(`Recovered ${await recoverPendingJobs()} queued scan job(s).`); }
      catch (error) { console.error('Initial queue recovery failed:', error.message); }
      recoveryTimer = setInterval(() => recoverPendingJobs().catch((error) => console.error('Queue recovery failed:', error.message)), 30_000);
      recoveryTimer.unref?.();
    }
  })
  .catch((error) => console.error('PostgreSQL connection failed:', error.message));

server.listen(port, host, () => console.log(`BugHunt listening on http://${host}:${port}`));

async function shutdown() {
  server.close();
  clearInterval(recoveryTimer);
  await closeBrowser().catch(() => {});
  await closeDatabase().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
