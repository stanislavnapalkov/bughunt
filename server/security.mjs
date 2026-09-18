import dns from 'node:dns/promises';
import net from 'node:net';

const blockedHostSuffixes = ['.local', '.internal', '.localhost', '.home', '.lan'];

export function isBlockedAddress(address) {
  const value = String(address).toLowerCase().split('%')[0];
  if (net.isIPv4(value)) {
    const [a, b] = value.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) || (a === 100 && b >= 64 && b <= 127) ||
      a >= 224;
  }
  if (net.isIPv6(value)) {
    if (value === '::' || value === '::1') return true;
    if (value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb') || value.startsWith('ff') || value.startsWith('2001:db8')) return true;
    const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isBlockedAddress(mapped[1]) : false;
  }
  return true;
}

export async function assertPublicUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); }
  catch { throw new Error('Enter a valid public URL.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS URLs are supported.');
  if (url.username || url.password) throw new Error('URLs containing credentials are not allowed.');
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname === 'localhost' || blockedHostSuffixes.some((suffix) => hostname.endsWith(suffix))) throw new Error('Private network addresses are not allowed.');
  let records;
  try { records = await dns.lookup(hostname, { all: true, verbatim: true }); }
  catch { throw new Error('The website hostname could not be resolved.'); }
  if (!records.length || records.some((record) => isBlockedAddress(record.address))) throw new Error('Private or reserved network addresses are not allowed.');
  url.hash = '';
  return url;
}

export function isAllowedOrigin(origin, allowedOrigins) {
  if (!origin) return true;
  return allowedOrigins.includes(origin);
}
