/**
 * board-test.mjs — the case-level blackboard contract.
 *
 * Every assertion here is one the reference implementation learned the hard way:
 * a lock without a timeout froze a work item forever, a silent truncation read as
 * "that is everything", and a conclusion could be made to vanish by deleting it.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  activeEntries,
  BOARD_KINDS,
  boardDir,
  readBoard,
  readEntry,
  renderBoard,
  renderEntry,
  renderList,
  writeEntry,
} from '../lib/board.js';

const root = await mkdtemp(join(tmpdir(), 'board-'));
let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`  ok  ${name}`); })
    .catch((e) => { console.error(`  FAIL ${name}: ${e.message}`); throw e; });
}

try {
  // ── 1. basic write / read round trip ────────────────────────────────────
  await ok('writes an artefact and reads it back', async () => {
    const e = await writeEntry(root, {
      kind: 'artifact',
      title: '微信数据库位置',
      description: 'EnMicroMsg.db 在 /data/data/com.tencent.mm/MicroMsg/<md5>/',
      doc: '完整证据链：tar -tf 命中 1 条',
      evidenceRefs: ['ev-1'],
      by: 'worker-mobile',
    });
    assert.match(e.id, /^a\d{4}$/);
    assert.equal(e.status, 'confirmed');
    assert.deepEqual(e.evidenceRefs, ['ev-1']);
    const back = await readEntry(root, e.id);
    assert.equal(back.title, '微信数据库位置');
    assert.equal(back.doc, '完整证据链：tar -tf 命中 1 条');
  });

  // ── 2. ids are per-kind and never reused ───────────────────────────────
  await ok('allocates per-kind ids', async () => {
    const t = await writeEntry(root, { kind: 'timeline', title: '照片删除', description: '06-03 22:41' });
    assert.match(t.id, /^t\d{4}$/);
    const a2 = await writeEntry(root, { kind: 'artifact', title: '第二条', description: 'x' });
    assert.match(a2.id, /^a\d{4}$/);
    assert.notEqual(a2.id, 'a0001');
  });

  // ── 3. an unanchored conclusion is rejected ────────────────────────────
  await ok('rejects a conclusion without an anchor', async () => {
    await assert.rejects(
      () => writeEntry(root, { kind: 'conclusion', title: 'Q2 答案', description: '2026-06-04' }),
      /anchor\.artifactPath \+ anchor\.locator/,
    );
  });

  await ok('accepts a conclusion with a full anchor', async () => {
    const c = await writeEntry(root, {
      kind: 'conclusion',
      title: 'Q2 最后连接时间',
      description: '2026-06-04 08:12:03',
      anchor: { artifactPath: 'artifacts/q2.txt', locator: 'rowid=42', command: 'sqlite3 ...' },
    });
    assert.equal(c.kind, 'conclusion');
    assert.equal(c.anchor.locator, 'rowid=42');
  });

  // ── 4. supersede retires the old one and keeps it readable ─────────────
  await ok('supersede retires but never deletes', async () => {
    const v1 = await writeEntry(root, {
      kind: 'conclusion', title: 'Q7 时区', description: '按 UTC 解读',
      anchor: { artifactPath: 'a.txt', locator: 'line 1' },
    });
    const v2 = await writeEntry(root, {
      kind: 'conclusion', title: 'Q7 时区（修正）', description: '实际是 +08:00',
      anchor: { artifactPath: 'a.txt', locator: 'line 2' },
      supersedes: [v1.id],
    });
    const old = await readEntry(root, v1.id);
    assert.equal(old.status, 'retracted', 'old entry must be retracted');
    assert.equal(old.supersededBy, v2.id, 'old entry must point at its replacement');
    assert.ok(old.title, 'the retracted entry must still be readable');
    // Active set excludes it, so derived logic cannot build on a dead conclusion.
    const active = activeEntries(await readBoard(root));
    assert.ok(!active.some((e) => e.id === v1.id), 'retracted must not be active');
    assert.ok(active.some((e) => e.id === v2.id), 'replacement must be active');
  });

  // ── 5. retraction cannot be set directly ───────────────────────────────
  await ok('refuses status=retracted on a fresh write', async () => {
    await assert.rejects(
      () => writeEntry(root, { kind: 'artifact', title: 'x', description: 'y', status: 'retracted' }),
      /cannot be set directly/,
    );
  });

  // ── 6. a forked supersede chain is rejected ────────────────────────────
  await ok('rejects double-superseding the same entry', async () => {
    const base = await writeEntry(root, { kind: 'artifact', title: 'fork-base', description: 'd' });
    await writeEntry(root, { kind: 'artifact', title: 'fork-1', description: 'd', supersedes: [base.id] });
    await assert.rejects(
      () => writeEntry(root, { kind: 'artifact', title: 'fork-2', description: 'd', supersedes: [base.id] }),
      /already superseded/,
    );
  });

  // ── 7. unknown supersede target is rejected ────────────────────────────
  await ok('rejects superseding an unknown id', async () => {
    await assert.rejects(
      () => writeEntry(root, { kind: 'artifact', title: 'x', description: 'y', supersedes: ['a9999'] }),
      /unknown entry/,
    );
  });

  // ── 8. concurrency: 8 writers x 10 entries, no loss, no corruption ─────
  await ok('survives concurrent writers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-conc-'));
    try {
      const writers = [];
      for (let w = 0; w < 8; w += 1) {
        writers.push((async () => {
          for (let i = 0; i < 10; i += 1) {
            await writeEntry(dir, {
              kind: 'clue',
              title: `w${w}-${i}`,
              description: 'concurrent',
              by: `worker-${w}`,
            });
          }
        })());
      }
      await Promise.all(writers);
      const entries = await readBoard(dir);
      assert.equal(entries.length, 80, `expected 80 entries, got ${entries.length}`);
      const ids = new Set(entries.map((e) => e.id));
      assert.equal(ids.size, 80, 'ids must be unique');
      // Every file on disk must parse (no half-written JSON).
      const files = await readdir(join(boardDir(dir), 'entries'));
      assert.equal(files.filter((f) => f.endsWith('.json')).length, 80);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── 9. render is bounded AND says how much it hid ──────────────────────
  await ok('renderBoard never truncates silently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-render-'));
    try {
      for (let i = 0; i < 40; i += 1) {
        await writeEntry(dir, {
          kind: 'artifact',
          title: `条目${i}`,
          description: 'x'.repeat(60),
        });
      }
      const entries = await readBoard(dir);
      const text = renderBoard(entries, { budget: 300 });
      assert.ok(text.length <= 700, `render must stay bounded, got ${text.length}`);
      assert.match(text, /还有 \d+ 条未显示/, 'must disclose how many were hidden');
      assert.match(text, /dfir_board list/, 'must give the recovery path');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await ok('renderBoard is empty for an empty board', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-empty-'));
    try {
      assert.equal(renderBoard(await readBoard(dir)), '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── 10. a missing board is empty, not an error (backwards compatible) ──
  await ok('an absent board reads as empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-absent-'));
    try {
      assert.deepEqual(await readBoard(dir), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── 11. one corrupt record must not hide the others ────────────────────
  await ok('skips a corrupt entry instead of failing the board', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-corrupt-'));
    try {
      const good = await writeEntry(dir, { kind: 'artifact', title: 'good', description: 'd' });
      const { writeFile } = await import('node:fs/promises');
      await writeFile(join(boardDir(dir), 'entries', 'a9999.json'), '{not json', 'utf8');
      const entries = await readBoard(dir);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].id, good.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── 12. list and show render the chain ─────────────────────────────────
  await ok('renderList and renderEntry expose the supersede chain', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-chain-'));
    try {
      const v1 = await writeEntry(dir, { kind: 'artifact', title: '旧', description: 'd' });
      const v2 = await writeEntry(dir, { kind: 'artifact', title: '新', description: 'd', supersedes: [v1.id] });
      const entries = await readBoard(dir);
      const list = renderList(entries);
      assert.match(list, /另有 1 条已被取代/);
      const shown = renderEntry(entries.find((e) => e.id === v1.id), entries);
      assert.match(shown, /被 a0002 取代/);
      assert.match(shown, /后继/);
      assert.ok(v2.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── 13. all declared kinds are writable ────────────────────────────────
  await ok('every declared kind is writable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-kinds-'));
    try {
      for (const kind of BOARD_KINDS) {
        const e = await writeEntry(dir, {
          kind,
          title: kind,
          description: 'd',
          ...(kind === 'conclusion' ? { anchor: { artifactPath: 'a', locator: 'l' } } : {}),
        });
        assert.equal(e.kind, kind);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  console.log(`\nboard test OK (${passed} assertions)`);
} finally {
  await rm(root, { recursive: true, force: true });
}
