import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { launchBrowser, closeBrowser } from './browser-options.mjs';

// No external target, token, or production data is used in this deployment probe.
if (process.getuid?.() === 0) throw Error('Browser preflight must run as non-root.');
const dir = await mkdtemp(join(tmpdir(), 'bughunt-preflight-'));
try {
  for (const [name, type] of Object.entries({ chromium, firefox, webkit })) {
    const browser = await launchBrowser(type, name);
    try {
      const context = await browser.newContext({
        serviceWorkers: 'block', permissions: [], acceptDownloads: false,
        viewport: { width: 800, height: 600 },
        recordVideo: { dir, size: { width: 800, height: 600 } },
      });
      await context.route('**/*', route => {
        if (route.request().url() === 'https://bughunt.invalid/') {
          return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><title>BugHunt fixture</title></head><body><main><h1>Fixture</h1><button></button></main></body></html>' });
        }
        return route.abort();
      });
      await context.tracing.start({ screenshots: true, snapshots: true });
      const page = await context.newPage();
      await page.goto('https://bughunt.invalid/');
      assert.equal(await page.title(), 'BugHunt fixture');
      const result = await new AxeBuilder({ page }).analyze();
      assert(result.violations.some(v => v.id === 'button-name'), 'axe must detect the fixture defect');
      assert((await page.screenshot()).length > 100, 'PNG capture must work');
      const video = page.video();
      const trace = join(dir, name + '.zip');
      await context.tracing.stop({ path: trace });
      await context.close();
      assert((await readFile(trace)).length > 100, 'trace must be recorded');
      assert(video && (await readFile(await video.path())).length > 100, 'video must be recorded');
      console.log(JSON.stringify({ browser: name, version: browser.version(), preflight: 'passed' }));
    } finally { await closeBrowser(browser); }
  }
} finally { await rm(dir, { recursive: true, force: true }); }
