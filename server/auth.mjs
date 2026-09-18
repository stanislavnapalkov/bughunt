import { createClient } from '@supabase/supabase-js';
import { deleteAccountData, linkAuthenticatedUser } from './database.mjs';
import { resolveIdentity, rotateIdentity } from './identity.mjs';

const supabaseUrl = (process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
const supabaseAnonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
const supabaseServiceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const appBaseUrl = (process.env.APP_BASE_URL || '').trim().replace(/\/$/, '');
const configured = Boolean(supabaseUrl && supabaseAnonKey);

function authClient() {
  if (!configured) return null;
  return createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, flowType: 'implicit' }
  });
}

function adminClient() {
  if (!configured || !supabaseServiceRoleKey) return null;
  return createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
}

function decodeCookie(value) {
  try { return decodeURIComponent(value); }
  catch { return ''; }
}

function cookies(header = '') {
  return Object.fromEntries(String(header).split(';').map((part) => {
    const index = part.indexOf('=');
    if (index < 0) return ['', ''];
    return [part.slice(0, index).trim(), decodeCookie(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}

function secureSuffix(request) {
  const proto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https' || request.socket.encrypted ? '; Secure' : '';
}

function authCookies(request, session) {
  const secure = secureSuffix(request);
  const accessAge = Math.max(60, Number(session.expires_in) || 3600);
  return [
    `bughunt_access=${encodeURIComponent(session.access_token)}; Path=/; Max-Age=${accessAge}; HttpOnly; SameSite=Lax${secure}`,
    `bughunt_refresh=${encodeURIComponent(session.refresh_token)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`
  ];
}

export function clearAuthCookies(request) {
  const secure = secureSuffix(request);
  return [
    `bughunt_access=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`,
    `bughunt_refresh=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`
  ];
}

export function authenticationStatus() {
  return configured ? 'configured' : 'disabled';
}

export function accountDeletionStatus() {
  return Boolean(adminClient());
}

function publicUser(user) {
  return user ? {
    id: user.id,
    email: user.email || '',
    displayName: user.user_metadata?.display_name || '',
    emailConfirmed: Boolean(user.email_confirmed_at)
  } : null;
}

async function linkUser(user) {
  const userId = await linkAuthenticatedUser({
    authSubject: user.id,
    email: user.email || null,
    displayName: user.user_metadata?.display_name || null
  });
  return { userId, user: publicUser(user) };
}

export async function signUp(request, { email, password, displayName }) {
  if (!configured) throw new Error('Account authentication is not configured.');
  const anonymous = resolveIdentity(request);
  const { data, error } = await authClient().auth.signUp({
    email,
    password,
    options: {
      data: { display_name: displayName || '' },
      ...(appBaseUrl ? { emailRedirectTo: `${appBaseUrl}/?auth=confirmed` } : {})
    }
  });
  if (error) throw error;
  if (!data.session) {
    return { authenticated: false, requiresConfirmation: true, user: publicUser(data.user), cookies: [anonymous.cookie] };
  }
  const account = await linkUser(data.user);
  return {
    authenticated: true,
    requiresConfirmation: false,
    ...account,
    cookies: [...authCookies(request, data.session), rotateIdentity(request).cookie]
  };
}

export async function signIn(request, { email, password }) {
  if (!configured) throw new Error('Account authentication is not configured.');
  const { data, error } = await authClient().auth.signInWithPassword({ email, password });
  if (error) throw error;
  const account = await linkUser(data.user);
  return { authenticated: true, ...account, cookies: [...authCookies(request, data.session), rotateIdentity(request).cookie] };
}

export async function requestPasswordRecovery(email) {
  if (!configured) throw new Error('Account authentication is not configured.');
  const { error } = await authClient().auth.resetPasswordForEmail(email, {
    ...(appBaseUrl ? { redirectTo: `${appBaseUrl}/?auth=recovery` } : {})
  });
  if (error) throw error;
}

export async function importSession(request, { accessToken, refreshToken }) {
  if (!configured) throw new Error('Account authentication is not configured.');
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || accessToken.length > 4096 || refreshToken.length > 1024) {
    throw new Error('Invalid authentication callback.');
  }
  const client = authClient();
  const { data, error } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
  if (error || !data.user || !data.session) throw error || new Error('Invalid authentication callback.');
  const account = await linkUser(data.user);
  return { authenticated: true, ...account, cookies: [...authCookies(request, data.session), rotateIdentity(request).cookie] };
}

async function currentSession(request) {
  const values = cookies(request.headers.cookie);
  if (!values.bughunt_access || !values.bughunt_refresh) throw new Error('Authentication is required.');
  const client = authClient();
  const { data, error } = await client.auth.setSession({ access_token: values.bughunt_access, refresh_token: values.bughunt_refresh });
  if (error || !data.session || !data.user) throw error || new Error('Authentication is required.');
  return { client, session: data.session, user: data.user };
}

export async function updateRecoveredPassword(request, password) {
  const { client } = await currentSession(request);
  const { error } = await client.auth.updateUser({ password });
  if (error) throw error;
  await client.auth.signOut({ scope: 'global' });
}

export async function changePassword(request, currentPassword, newPassword) {
  const { client, user } = await currentSession(request);
  if (!user.email) throw new Error('A verified email address is required.');
  const verification = await authClient().auth.signInWithPassword({ email: user.email, password: currentPassword });
  if (verification.error || verification.data.user?.id !== user.id) throw new Error('Current password is incorrect.');
  const { error } = await client.auth.updateUser({ password: newPassword });
  if (error) throw error;
  await client.auth.signOut({ scope: 'global' });
}

export async function signOutEverywhere(request) {
  const { client } = await currentSession(request);
  const { error } = await client.auth.signOut({ scope: 'global' });
  if (error) throw error;
}

export async function signOutCurrent(request) {
  const { client } = await currentSession(request);
  const { error } = await client.auth.signOut({ scope: 'local' });
  if (error) throw error;
}

export async function deleteAccount(request, actor, password) {
  if (!accountDeletionStatus()) throw new Error('Account deletion is not configured.');
  if (!actor?.authenticated || !actor.user?.email) throw new Error('Authentication is required.');
  const verification = await authClient().auth.signInWithPassword({ email: actor.user.email, password });
  if (verification.error || verification.data.user?.id !== actor.user.id) throw new Error('Current password is incorrect.');
  const { error } = await adminClient().auth.admin.deleteUser(actor.user.id, false);
  if (error) throw error;
  await deleteAccountData(actor.userId);
}

export async function resolveActor(request) {
  const anonymous = resolveIdentity(request);
  const values = cookies(request.headers.cookie);
  if (!configured || (!values.bughunt_access && !values.bughunt_refresh)) {
    return { userId: anonymous.userId, authenticated: false, user: null, cookies: [anonymous.cookie] };
  }

  let user = null;
  let refreshedSession = null;
  const client = authClient();
  if (values.bughunt_access) {
    const result = await client.auth.getUser(values.bughunt_access);
    if (!result.error) user = result.data.user;
  }
  if (!user && values.bughunt_refresh) {
    const result = await client.auth.refreshSession({ refresh_token: values.bughunt_refresh });
    if (!result.error && result.data.session) {
      refreshedSession = result.data.session;
      user = result.data.user;
    }
  }
  if (!user) {
    return {
      userId: anonymous.userId,
      authenticated: false,
      user: null,
      cookies: [anonymous.cookie, ...clearAuthCookies(request)]
    };
  }
  const account = await linkUser(user);
  return {
    authenticated: true,
    ...account,
    cookies: [anonymous.cookie, ...(refreshedSession ? authCookies(request, refreshedSession) : [])]
  };
}
