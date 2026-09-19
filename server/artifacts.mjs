import { mkdir, readdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

const baseDir = resolve(process.env.BUGHUNT_ARTIFACT_DIR || '/tmp/bughunt-artifacts');

export async function ensureScanArtifactDir(scanId) {
  const dir = join(baseDir, scanId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function safeArtifactName(name) {
  const clean = basename(String(name || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
  return clean && clean !== '.' && clean !== '..' ? clean : '';
}

export function artifactUrl(scanId, name) {
  return `/api/reports/${encodeURIComponent(scanId)}/artifacts/${encodeURIComponent(name)}`;
}

export async function listArtifacts(scanId) {
  const dir = await ensureScanArtifactDir(scanId);
  const names = await readdir(dir).catch(() => []);
  const items = [];
  for (const name of names) {
    const safe = safeArtifactName(name);
    if (!safe || safe !== name) continue;
    const info = await stat(join(dir, safe)).catch(() => null);
    if (!info?.isFile()) continue;
    const ext = extname(safe).toLowerCase();
    const kind = ext === '.zip' ? 'trace' : ext === '.webm' ? 'video' : ['.png','.jpg','.jpeg','.webp'].includes(ext) ? 'screenshot' : 'file';
    items.push({ name: safe, kind, bytes: info.size, url: artifactUrl(scanId, safe) });
  }
  return items.sort((a,b) => a.name.localeCompare(b.name));
}

export async function openArtifact(scanId, requestedName) {
  const name = safeArtifactName(requestedName);
  if (!name) return null;
  const dir = await ensureScanArtifactDir(scanId);
  const file = join(dir, name);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return null;
  return { file, name, size: info.size, stream: () => createReadStream(file) };
}
