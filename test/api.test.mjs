import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

test('serves health and rejects private scan targets', async () => {
  const port = 3219;
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server did not start.')), 5000);
      child.once('exit', (code) => reject(new Error(`Server exited with ${code}.`)));
      child.stdout.on('data', (chunk) => {
        if (chunk.toString().includes('BugHunt listening')) { clearTimeout(timer); resolve(); }
      });
    });
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    const healthPayload = await health.json();
    assert.equal(healthPayload.status, 'ok');
    assert.equal(healthPayload.version, '0.9.5');
    assert.equal(healthPayload.activeScans, 0);
    assert.equal(healthPayload.queuedScans, 0);
    assert.equal(healthPayload.database, 'disabled');
    assert.equal(healthPayload.queueBackend, 'memory');
    const session = await fetch(`http://127.0.0.1:${port}/api/auth/session`);
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), { configured: false, accountDeletionConfigured: false, authenticated: false, user: null });
    assert.match(session.headers.get('set-cookie') || '', /^bughunt_session=/);
    const logout = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') || '', /bughunt_access=.*Max-Age=0/);
    const crossSiteLogout = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }, body: '{}'
    });
    assert.equal(crossSiteLogout.status, 403);
    const missingScan = await fetch(`http://127.0.0.1:${port}/api/scans/123e4567-e89b-12d3-a456-426614174000`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    assert.equal(missingScan.status, 404);
    const missingPause = await fetch(`http://127.0.0.1:${port}/api/scans/123e4567-e89b-12d3-a456-426614174000`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'pause' })
    });
    assert.equal(missingPause.status, 404);
    const crossSiteCancel = await fetch(`http://127.0.0.1:${port}/api/scans/123e4567-e89b-12d3-a456-426614174000`, {
      method: 'DELETE', headers: { 'content-type': 'application/json', origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }, body: '{}'
    });
    assert.equal(crossSiteCancel.status, 403);
    const crossSitePause = await fetch(`http://127.0.0.1:${port}/api/scans/123e4567-e89b-12d3-a456-426614174000`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ action: 'pause' })
    });
    assert.equal(crossSitePause.status, 403);
    const activeScans = await fetch(`http://127.0.0.1:${port}/api/scans/active`);
    assert.equal(activeScans.status, 200);
    assert.deepEqual((await activeScans.json()).scans, []);
    const unavailableDelete = await fetch(`http://127.0.0.1:${port}/api/history/123e4567-e89b-12d3-a456-426614174000`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    assert.equal(unavailableDelete.status, 503);
    const crossSiteDelete = await fetch(`http://127.0.0.1:${port}/api/history/123e4567-e89b-12d3-a456-426614174000`, {
      method: 'DELETE', headers: { 'content-type': 'application/json', origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }, body: '{}'
    });
    assert.equal(crossSiteDelete.status, 403);
    const history = await fetch(`http://127.0.0.1:${port}/api/history`);
    assert.equal(history.status, 503);
    assert.match(history.headers.get('set-cookie') || '', /^bughunt_session=/);
    const unavailable = await fetch(`http://127.0.0.1:${port}/api/reports/123e4567-e89b-12d3-a456-426614174000`);
    assert.equal(unavailable.status, 503);
    const blocked = await fetch(`http://127.0.0.1:${port}/api/scan`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1/private' })
    });
    assert.equal(blocked.status, 400);
    assert.match((await blocked.json()).error, /private|reserved/i);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
