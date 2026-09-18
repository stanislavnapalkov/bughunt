import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const connectionString = (process.env.DATABASE_URL || '').trim();
const retentionDays = Math.max(1, Math.min(Number(process.env.REPORT_RETENTION_DAYS) || 30, 365));
let pool = null;
let state = connectionString ? 'connecting' : 'disabled';

const schema = [
  `CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY,
    email TEXT UNIQUE,
    display_name TEXT,
    auth_provider TEXT NOT NULL DEFAULT 'anonymous',
    auth_subject TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS projects (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    hostname TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, hostname)
  )`,
  `CREATE TABLE IF NOT EXISTS scans (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    previous_scan_id UUID REFERENCES scans(id) ON DELETE SET NULL,
    source_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    score SMALLINT CHECK (score BETWEEN 0 AND 100),
    duration_ms INTEGER,
    pages_count SMALLINT,
    environment JSONB NOT NULL DEFAULT '{}'::jsonb,
    report JSONB,
    error_message TEXT,
    queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS scanned_pages (
    id UUID PRIMARY KEY,
    scan_id UUID NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    final_url TEXT,
    title TEXT,
    http_status SMALLINT,
    metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (scan_id, url)
  )`,
  `CREATE TABLE IF NOT EXISTS issues (
    id UUID PRIMARY KEY,
    scan_id UUID NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
    scanned_page_id UUID REFERENCES scanned_pages(id) ON DELETE SET NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    evidence TEXT,
    page_url TEXT,
    fingerprint TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT,
    provider_customer_id TEXT,
    provider_subscription_id TEXT,
    plan TEXT NOT NULL DEFAULT 'free',
    status TEXT NOT NULL DEFAULT 'active',
    current_period_start TIMESTAMPTZ,
    current_period_end TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS usage_events (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    scan_id UUID REFERENCES scans(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  'ALTER TABLE scans ADD COLUMN IF NOT EXISTS share_token_hash TEXT',
  'ALTER TABLE scans ADD COLUMN IF NOT EXISTS sharing_enabled BOOLEAN NOT NULL DEFAULT FALSE',
  'ALTER TABLE scans ADD COLUMN IF NOT EXISTS shared_at TIMESTAMPTZ',
  'ALTER TABLE scans ADD COLUMN IF NOT EXISTS job_attempts INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE scans ADD COLUMN IF NOT EXISTS worker_id TEXT',
  'ALTER TABLE scans ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ',
  'ALTER TABLE users ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE projects ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE scans ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE scanned_pages ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE issues ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY',
  'CREATE INDEX IF NOT EXISTS scans_user_created_idx ON scans (user_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS scans_project_created_idx ON scans (project_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS issues_scan_idx ON issues (scan_id)',
  'CREATE INDEX IF NOT EXISTS issues_fingerprint_idx ON issues (fingerprint)',
  'CREATE INDEX IF NOT EXISTS usage_events_user_created_idx ON usage_events (user_id, created_at DESC)'
];

export async function initDatabase() {
  if (!connectionString) return false;
  pool = new Pool({
    connectionString,
    max: Math.max(1, Math.min(Number(process.env.DATABASE_POOL_SIZE) || 4, 10)),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
    allowExitOnIdle: true,
    ...(process.env.DATABASE_SSL === 'require' ? { ssl: { rejectUnauthorized: false } } : {})
  });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    for (const statement of schema) await client.query(statement);
    await client.query("DELETE FROM scans WHERE created_at < NOW() - make_interval(days => $1::int)", [retentionDays]);
    await client.query("DELETE FROM usage_events WHERE created_at < NOW() - make_interval(days => $1::int)", [retentionDays]);
    await client.query(
      `DELETE FROM users AS account
       WHERE account.auth_provider = 'anonymous'
         AND NOT EXISTS (SELECT 1 FROM scans WHERE scans.user_id = account.id)`
    );
    await client.query('COMMIT');
    state = 'connected';
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    state = 'unavailable';
    await pool.end().catch(() => {});
    pool = null;
    throw error;
  } finally {
    client?.release();
  }
}

export function databaseStatus() {
  return state;
}

export async function linkAuthenticatedUser({ authSubject, email, displayName }) {
  if (!pool) throw new Error('PostgreSQL is unavailable.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const authenticatedResult = await client.query('SELECT id FROM users WHERE auth_subject = $1 FOR UPDATE', [authSubject]);
    let userId = authenticatedResult.rows[0]?.id || null;

    if (!userId) {
      userId = randomUUID();
      await client.query(
        `INSERT INTO users (id, email, display_name, auth_provider, auth_subject)
         VALUES ($1, $2, $3, 'supabase', $4)`,
        [userId, email, displayName, authSubject]
      );
    } else {
      await client.query(
        `UPDATE users SET email = $2, display_name = COALESCE($3, display_name), updated_at = NOW() WHERE id = $1`,
        [userId, email, displayName]
      );
    }

    await client.query(
      `INSERT INTO subscriptions (id, user_id, plan, status)
       VALUES ($1, $2, 'free', 'active') ON CONFLICT (user_id) DO NOTHING`,
      [randomUUID(), userId]
    );
    await client.query('COMMIT');
    return userId;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function fingerprintIssue(item) {
  let path = item.page || '';
  try { path = new URL(path).pathname; } catch {}
  return createHash('sha256').update(`${item.category}|${item.title}|${path}`).digest('hex').slice(0, 24);
}

export async function queueScan({ scanId, userId, sourceUrl, environment }) {
  if (!pool) return null;
  const url = new URL(sourceUrl);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO users (id, auth_provider, auth_subject)
       VALUES ($1, 'anonymous', $2)
       ON CONFLICT (id) DO UPDATE SET updated_at = NOW()`,
      [userId, `anonymous:${userId}`]
    );
    await client.query(
      `INSERT INTO subscriptions (id, user_id, plan, status)
       VALUES ($1, $2, 'free', 'active') ON CONFLICT (user_id) DO NOTHING`,
      [randomUUID(), userId]
    );
    const projectResult = await client.query(
      `INSERT INTO projects (id, user_id, name, base_url, hostname)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, hostname)
       DO UPDATE SET base_url = EXCLUDED.base_url, updated_at = NOW()
       RETURNING id`,
      [randomUUID(), userId, url.hostname.replace(/^www\./, ''), url.origin, url.hostname]
    );
    const projectId = projectResult.rows[0].id;
    const previousResult = await client.query(
      `SELECT id FROM scans WHERE project_id = $1 AND status = 'completed'
       ORDER BY completed_at DESC LIMIT 1`,
      [projectId]
    );
    const previousScanId = previousResult.rows[0]?.id || null;
    await client.query(
      `INSERT INTO scans (id, user_id, project_id, previous_scan_id, source_url, status, environment)
       VALUES ($1, $2, $3, $4, $5, 'queued', $6::jsonb)`,
      [scanId, userId, projectId, previousScanId, sourceUrl, JSON.stringify(environment)]
    );
    await client.query(
      `INSERT INTO usage_events (user_id, project_id, scan_id, event_type, metadata)
       VALUES ($1, $2, $3, 'scan_queued', $4::jsonb)`,
      [userId, projectId, scanId, JSON.stringify({ sourceUrl })]
    );
    await client.query('COMMIT');
    return { userId, projectId, previousScanId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function claimScan(scanId, workerId) {
  if (!pool) return false;
  const result = await pool.query(
    `UPDATE scans SET status = 'running', started_at = COALESCE(started_at, NOW()),
       worker_id = $2, lease_expires_at = NOW() + INTERVAL '90 seconds', job_attempts = job_attempts + 1
     WHERE id = $1 AND (status = 'queued' OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < NOW())))
     RETURNING id`,
    [scanId, workerId]
  );
  return Boolean(result.rows[0]);
}

export async function heartbeatScan(scanId, workerId) {
  if (!pool) return false;
  const result = await pool.query(
    `UPDATE scans SET lease_expires_at = NOW() + INTERVAL '90 seconds'
     WHERE id = $1 AND worker_id = $2 AND status = 'running' RETURNING id`,
    [scanId, workerId]
  );
  return Boolean(result.rows[0]);
}

export async function getRecoverableScans(limit = 100) {
  if (!pool) return [];
  await pool.query(
    `UPDATE scans SET status = 'queued', worker_id = NULL, lease_expires_at = NULL
     WHERE status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < NOW())`
  );
  const result = await pool.query(
    `SELECT id, user_id, project_id, previous_scan_id, source_url, environment
     FROM scans WHERE status = 'queued' ORDER BY queued_at ASC LIMIT $1`,
    [Math.max(1, Math.min(Number(limit) || 100, 500))]
  );
  return result.rows.map((row) => ({
    scanId: row.id,
    userId: row.user_id,
    sourceUrl: row.source_url,
    environment: row.environment || {},
    scanContext: { userId: row.user_id, projectId: row.project_id, previousScanId: row.previous_scan_id }
  }));
}

export async function completeScan(report, context) {
  if (!pool || !context) return false;
  const client = await pool.connect();
  try {
    const previousResult = context.previousScanId
      ? await client.query('SELECT score, report FROM scans WHERE id = $1', [context.previousScanId])
      : { rows: [] };
    const previous = previousResult.rows[0] || null;
    const previousFingerprints = new Set((previous?.report?.issues || []).map((item) => item.fingerprint || fingerprintIssue(item)));
    const currentFingerprints = new Set();
    for (const item of report.issues) {
      item.fingerprint = fingerprintIssue(item);
      item.isRegression = previousFingerprints.size > 0 && !previousFingerprints.has(item.fingerprint);
      currentFingerprints.add(item.fingerprint);
    }
    report.regression = previous ? {
      baseline: false,
      previousScanId: context.previousScanId,
      scoreDelta: report.score - previous.score,
      newIssues: [...currentFingerprints].filter((value) => !previousFingerprints.has(value)).length,
      resolvedIssues: [...previousFingerprints].filter((value) => !currentFingerprints.has(value)).length,
      unchangedIssues: [...currentFingerprints].filter((value) => previousFingerprints.has(value)).length
    } : { baseline: true, previousScanId: null, scoreDelta: null, newIssues: 0, resolvedIssues: 0, unchangedIssues: 0 };
    report.persisted = true;

    await client.query('BEGIN');
    await client.query(
      `UPDATE scans SET status = 'completed', score = $2, duration_ms = $3, pages_count = $4,
       report = $5::jsonb, completed_at = NOW(), worker_id = NULL, lease_expires_at = NULL WHERE id = $1`,
      [report.scanId, report.score, report.durationMs, report.pagesScanned, JSON.stringify(report)]
    );
    const pageIds = new Map();
    for (const page of report.pages || []) {
      const pageId = randomUUID();
      pageIds.set(page.url, pageId);
      await client.query(
        `INSERT INTO scanned_pages (id, scan_id, url, final_url, title, http_status, metrics)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [pageId, report.scanId, page.url, page.finalUrl || page.url, page.title || '', page.httpStatus || null, JSON.stringify(page)]
      );
    }
    for (const item of report.issues) {
      await client.query(
        `INSERT INTO issues (id, scan_id, scanned_page_id, severity, category, title, detail, evidence, page_url, fingerprint)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [randomUUID(), report.scanId, pageIds.get(item.page) || null, item.severity, item.category, item.title, item.detail, item.evidence || '', item.page || '', item.fingerprint]
      );
    }
    await client.query(
      `INSERT INTO usage_events (user_id, project_id, scan_id, event_type, metadata)
       VALUES ($1, $2, $3, 'scan_completed', $4::jsonb)`,
      [context.userId, context.projectId, report.scanId, JSON.stringify({ score: report.score, pages: report.pagesScanned, durationMs: report.durationMs })]
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function failScan(scanId, context, message) {
  if (!pool || !context) return false;
  await pool.query("UPDATE scans SET status = 'failed', error_message = $2, completed_at = NOW(), worker_id = NULL, lease_expires_at = NULL WHERE id = $1", [scanId, String(message).slice(0, 500)]);
  await pool.query(
    `INSERT INTO usage_events (user_id, project_id, scan_id, event_type, metadata)
     VALUES ($1, $2, $3, 'scan_failed', $4::jsonb)`,
    [context.userId, context.projectId, scanId, JSON.stringify({ error: String(message).slice(0, 200) })]
  );
  return true;
}

function secureHashMatch(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function shareTokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export async function getReport(scanId, userId, shareToken = '') {
  if (!pool) return null;
  const result = await pool.query(
    `SELECT report, user_id, share_token_hash, sharing_enabled FROM scans WHERE id = $1 AND status = 'completed'
     AND created_at >= NOW() - make_interval(days => $2::int)`,
    [scanId, retentionDays]
  );
  const row = result.rows[0];
  if (!row) return null;
  const isOwner = Boolean(userId) && row.user_id === userId;
  const validShare = row.sharing_enabled && shareToken.length >= 32 && secureHashMatch(row.share_token_hash, shareTokenHash(shareToken));
  return isOwner || validShare ? row.report : null;
}

export async function createReportShare(scanId, userId) {
  if (!pool) return null;
  const token = randomBytes(32).toString('base64url');
  const result = await pool.query(
    `UPDATE scans SET share_token_hash = $3, sharing_enabled = TRUE, shared_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'completed' RETURNING id`,
    [scanId, userId, shareTokenHash(token)]
  );
  return result.rows[0] ? token : null;
}

export async function revokeReportShare(scanId, userId) {
  if (!pool) return false;
  const result = await pool.query(
    `UPDATE scans SET share_token_hash = NULL, sharing_enabled = FALSE, shared_at = NULL
     WHERE id = $1 AND user_id = $2 RETURNING id`,
    [scanId, userId]
  );
  return Boolean(result.rows[0]);
}

export async function deleteAccountData(userId) {
  if (!pool) throw new Error('PostgreSQL is unavailable.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM usage_events WHERE user_id = $1', [userId]);
    const result = await client.query('DELETE FROM users WHERE id = $1 RETURNING id', [userId]);
    await client.query('COMMIT');
    return Boolean(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function getHistory(userId, limit = 20) {
  if (!pool) return [];
  const result = await pool.query(
    `SELECT s.id, s.source_url, s.status, s.score, s.duration_ms, s.pages_count,
            s.created_at, s.completed_at, s.previous_scan_id, p.id AS project_id,
            p.name AS project_name, p.hostname, previous.score AS previous_score,
            COUNT(i.id)::int AS issue_count,
            (COUNT(i.id) FILTER (WHERE i.severity = 'critical'))::int AS critical_count,
            (COUNT(i.id) FILTER (WHERE i.severity IN ('high', 'medium')))::int AS major_count
     FROM scans s
     JOIN projects p ON p.id = s.project_id
     LEFT JOIN scans previous ON previous.id = s.previous_scan_id
     LEFT JOIN issues i ON i.scan_id = s.id
     WHERE s.user_id = $1
     GROUP BY s.id, p.id, previous.score
     ORDER BY s.created_at DESC LIMIT $2`,
    [userId, Math.max(1, Math.min(Number(limit) || 20, 50))]
  );
  return result.rows.map((row) => ({
    id: row.id,
    sourceUrl: row.source_url,
    status: row.status,
    score: row.score,
    scoreDelta: row.previous_score == null || row.score == null ? null : row.score - row.previous_score,
    durationMs: row.duration_ms,
    pagesCount: row.pages_count,
    issueCount: row.issue_count,
    criticalCount: row.critical_count,
    majorCount: row.major_count,
    project: { id: row.project_id, name: row.project_name, hostname: row.hostname },
    previousScanId: row.previous_scan_id,
    createdAt: row.created_at,
    completedAt: row.completed_at
  }));
}

export async function deleteScan(scanId, userId) {
  if (!pool) throw new Error('PostgreSQL is unavailable.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM usage_events WHERE scan_id = $1 AND user_id = $2', [scanId, userId]);
    const result = await client.query(
      `DELETE FROM scans WHERE id = $1 AND user_id = $2 AND status IN ('completed', 'failed') RETURNING project_id`,
      [scanId, userId]
    );
    if (result.rows[0]) {
      await client.query(
        `DELETE FROM projects WHERE id = $1 AND user_id = $2
         AND NOT EXISTS (SELECT 1 FROM scans WHERE project_id = $1)`,
        [result.rows[0].project_id, userId]
      );
    }
    await client.query('COMMIT');
    return Boolean(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDatabase() {
  if (pool) await pool.end();
  pool = null;
}
