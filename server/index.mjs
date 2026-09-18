import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeBrowser, scanWebsite } from './crawler.mjs';
import { isAllowedOrigin } from './security.mjs';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const maxPages = Number(process.env.MAX_PAGES || 3);
const maxConcurrent = Number(process.env.MAX_CONCURRENT_SCANS || 2);
const rateLimit = Number(process.env.RATE_LIMIT_PER_MINUTE || 8);
const timeout = Number(process.env.NAVIGATION_TIMEOUT_MS || 25000);
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
const apiToken = process.env.API_TOKEN || '';
const requests = new Map();
let activeScans = 0;

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
};

function sendJson(response, status, payload, origin = '') {
  response.writeHead(status, { ...securityHeaders, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(origin ? { 'access-control-allow-origin': origin, vary: 'origin' } : {}) });
  response.end(JSON.stringify(payload));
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
    response.writeHead(200, { ...securityHeaders, 'content-type': types[extname(file)] || 'application/octet-stream', 'cache-control': file.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600' });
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
  if (request.method === 'GET' && requestUrl.pathname === '/health') return sendJson(response, 200, { status: 'ok', activeScans });

  if (request.method === 'POST' && requestUrl.pathname === '/api/scan') {
    if (!originAllowed) return sendJson(response, 403, { error: 'Origin is not allowed.' });
    if (apiToken && request.headers.authorization !== `Bearer ${apiToken}`) return sendJson(response, 401, { error: 'Authentication is required.' }, origin);
    if (rateLimited(clientIp(request))) return sendJson(response, 429, { error: 'Too many scans. Try again in a minute.' }, origin);
    if (activeScans >= maxConcurrent) return sendJson(response, 503, { error: 'All browser workers are busy. Try again shortly.' }, origin);
    try {
      const body = await readJson(request);
      if (typeof body.url !== 'string' || body.url.length > 2048) return sendJson(response, 400, { error: 'A valid URL is required.' }, origin);
      activeScans += 1;
      const report = await scanWebsite(body.url, { maxPages, timeout });
      return sendJson(response, 200, report, origin);
    } catch (error) {
      const safeMessage = error instanceof Error ? error.message : 'The scan failed.';
      return sendJson(response, 400, { error: safeMessage.slice(0, 300) }, origin);
    } finally { activeScans = Math.max(0, activeScans - 1); }
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && await serveStatic(requestUrl.pathname, response)) return;
  return sendJson(response, 404, { error: 'Not found.' });
});

server.listen(port, host, () => console.log(`BugHunt listening on http://${host}:${port}`));

async function shutdown() {
  server.close();
  await closeBrowser().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
