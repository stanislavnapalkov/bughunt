import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const configuredSecret = (process.env.SESSION_SECRET || '').trim();
const secret = configuredSecret || randomBytes(32).toString('hex');
if (!configuredSecret) console.warn('SESSION_SECRET is not configured; anonymous sessions reset after a deploy.');

function signature(userId) {
  return createHmac('sha256', secret).update(userId).digest('base64url');
}

function readCookie(header = '') {
  const pair = String(header).split(';').map((item) => item.trim()).find((item) => item.startsWith('bughunt_session='));
  return pair ? decodeURIComponent(pair.slice('bughunt_session='.length)) : '';
}

function verify(value) {
  const [userId, provided] = value.split('.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId || '') || !provided) return null;
  const expected = signature(userId);
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right) ? userId : null;
}

function createIdentity(request, userId = randomUUID()) {
  const forwardedProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = forwardedProto === 'https' || request.socket.encrypted;
  return {
    userId,
    cookie: `bughunt_session=${encodeURIComponent(`${userId}.${signature(userId)}`)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
  };
}

export function resolveIdentity(request) {
  const existing = verify(readCookie(request.headers.cookie));
  const identity = createIdentity(request, existing || randomUUID());
  return {
    ...identity,
    isNew: !existing,
  };
}

export function rotateIdentity(request) {
  return { ...createIdentity(request), isNew: true };
}
