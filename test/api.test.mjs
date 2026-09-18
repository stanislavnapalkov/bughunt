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
    assert.deepEqual(await health.json(), { status: 'ok', activeScans: 0, database: 'disabled' });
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
