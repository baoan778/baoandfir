// Timeline merge test: case notes + CSV + JSONL, sorted into one timeline.
//   node test/timeline-test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bucketize, mergeTimeline, parseCsv, parseTimestamp, renderTimeline } from '../lib/timeline.js';

const dir = await mkdtemp(join(tmpdir(), 'dfir-timeline-'));
try {
  const csv = join(dir, 'events.csv');
  await writeFile(
    csv,
    '时间,事件,来源\n2026-05-28 09:00:00,登录成功,auth.log\n2026-05-28 08:00:00,上传 webshell,nginx.log\n',
    'utf8',
  );
  const jsonl = join(dir, 'more.jsonl');
  await writeFile(
    jsonl,
    '{"time":"2026-05-28T01:30:00Z","event":"内存扫描","source":"vol"}\n',
    'utf8',
  );

  const rows = parseCsv('a,b\n"x,1","y""2"\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[1][0], 'x,1');
  assert.equal(rows[1][1], 'y"2');

  assert.equal(parseTimestamp('2026-05-28T01:30:00Z').toISOString(), '2026-05-28T01:30:00.000Z');
  assert.equal(parseTimestamp('1779958800').toISOString(), new Date(1779958800 * 1000).toISOString());
  assert.equal(parseTimestamp('1779958800000').toISOString(), new Date(1779958800000).toISOString());
  assert.equal(parseTimestamp('not-a-time'), null);

  const notes = [
    { kind: 'timeline', occurredAt: '2026-05-28T10:00:00+08:00', text: '开始取证', source: 'manual' },
    { kind: 'clue', text: '这条不是时间线' },
  ];
  const merged = await mergeTimeline({ notes, sourceFiles: [csv, jsonl] });
  assert.equal(merged.entries.length, 4);
  assert.equal(merged.valid, 4);
  assert.equal(merged.unparsed, 0);
  assert.equal(merged.entries[0].text, '上传 webshell');
  assert.equal(merged.entries[1].text, '登录成功');
  assert.equal(merged.entries[2].text, '内存扫描');
  assert.equal(merged.entries[3].text, '开始取证');

  const md = renderTimeline(merged.entries);
  assert.ok(md.includes('事件时间（原值）'));
  assert.ok(md.includes('上传 webshell'));

  // one bad file must not kill the merge
  const bad = await mergeTimeline({ notes, sourceFiles: [join(dir, 'missing.csv')] });
  assert.equal(bad.entries.length, 1);
  assert.ok(bad.warnings && bad.warnings.length === 1);

  // UTC buckets: use fixed ISO values so the assertions do not depend on the
  // machine timezone (mergeTimeline parses header-less CSV as local time).
  const fixed = [
    { iso: '2026-05-28T01:00:00.000Z' },
    { iso: '2026-05-28T01:30:00.000Z' },
    { iso: '2026-05-28T02:00:00.000Z' },
    { iso: '2026-05-29T00:00:00.000Z' },
  ];

  const day = bucketize(fixed, 'day');
  assert.equal(day.unit, 'day');
  assert.deepEqual(day.buckets, [{ key: '2026-05-28', count: 3 }, { key: '2026-05-29', count: 1 }]);

  const hour = bucketize(fixed, 'hour');
  const hourMap = Object.fromEntries(hour.buckets.map((b) => [b.key, b.count]));
  assert.deepEqual(hourMap, { '2026-05-28T01': 2, '2026-05-28T02': 1, '2026-05-29T00': 1 });

  const month = bucketize(fixed, 'month');
  assert.deepEqual(month.buckets, [{ key: '2026-05', count: 4 }]);

  // unparsed entries are ignored, not counted into a fake bucket.
  const withBad = bucketize([{ iso: null }, { iso: '2026-05-28T01:00:00.000Z' }], 'day');
  assert.deepEqual(withBad.buckets, [{ key: '2026-05-28', count: 1 }]);
  assert.throws(() => bucketize([], 'week'), /unsupported bucket unit/);

  console.log(`timeline: ${merged.entries.length} entries, sorted, ${md.split('\n').length} markdown lines`);
  console.log('timeline test OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
