import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { ensureScanArtifactDir, listArtifacts, openArtifact, safeArtifactName } from '../server/artifacts.mjs';

test('sanitizes artifact names', () => {
  assert.equal(safeArtifactName('../trace.zip'), 'trace.zip');
  assert.equal(safeArtifactName('page test.png'), 'page_test.png');
});

test('lists and opens report artifacts', async () => {
  const scanId = '00000000-0000-4000-8000-000000000901';
  const dir = await ensureScanArtifactDir(scanId);
  await writeFile(`${dir}/trace.zip`, 'trace');
  await writeFile(`${dir}/proof.png`, 'png');
  const items = await listArtifacts(scanId);
  assert.equal(items.some((item) => item.kind === 'trace' && item.name === 'trace.zip'), true);
  assert.equal(items.some((item) => item.kind === 'screenshot' && item.name === 'proof.png'), true);
  const opened = await openArtifact(scanId, 'trace.zip');
  assert.equal(opened?.name, 'trace.zip');
  assert.equal(opened?.size, 5);
});
