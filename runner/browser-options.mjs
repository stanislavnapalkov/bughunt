import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const homes = new WeakMap();
// Keep the deployment probe and the scan engine on identical launch settings.
export function browserOptions(name) {
  return {
    headless: true,
    timeout: 20000,
    ...(name === 'chromium' ? {
      chromiumSandbox: true,
      args: ['--disable-background-networking', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    } : {}),
  };
}

export async function launchBrowser(type, name) {
  const home = await mkdtemp(join(tmpdir(), 'bughunt-browser-home-'));
  try {
    const browser = await type.launch({...browserOptions(name), env: {...process.env, HOME: home, XDG_CACHE_HOME: join(home, '.cache')}});
    homes.set(browser, home);
    return browser;
  } catch (error) { await rm(home, {recursive: true, force: true}); throw error; }
}
export async function closeBrowser(browser) {
  try { await browser.close(); } finally {
    const home = homes.get(browser);
    if (home) await rm(home, {recursive: true, force: true});
    homes.delete(browser);
  }
}
