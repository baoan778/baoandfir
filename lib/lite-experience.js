/** Immutable case-local raw snapshots. No automatic root-cause or success label. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readCase } from './case-store.js';
const FILES = ['case.json', 'answers.jsonl', 'claims.jsonl', 'notes.jsonl', 'triage.json', 'scope.json', 'source-attempts.jsonl', 'checkpoint-plan.json', 'checkpoints/index.jsonl', 'verifications.jsonl', 'report.md'];
export async function captureLiteExperience(caseDir) {
  const c = await readCase(caseDir), id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const dir = join(caseDir, 'experience', 'raw', id); await mkdir(dir, { recursive: true });
  const files = [];
  for (const path of FILES) {
    let content; try { content = await readFile(join(caseDir, path)); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    const snapshot = path.replaceAll('/', '__');
    await writeFile(join(dir, snapshot), content, { flag: 'wx' });
    files.push({ path, snapshot, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') });
  }
  const manifest = { version: 1, caseId: c.caseId, capturedAt: new Date().toISOString(), reviewStatus: 'unreviewed', files,
    artifactPolicy: 'Full tool results remain in case artifacts; inspect referenced files and their hashes during offline review.',
    reviewGate: 'A separate reviewer must compare the frozen task suite and baseline; accept only strict score improvement with all scope/key/checkpoint regressions passing. No automatic Skill update.' };
  const path = join(dir, 'manifest.json'); await writeFile(path, JSON.stringify(manifest, null, 2), { flag: 'wx' });
  return { ingested: true, caseId: c.caseId, path, reviewStatus: 'unreviewed', skillChanged: false, questions: c.questions.length };
}
