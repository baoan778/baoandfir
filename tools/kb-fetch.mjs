#!/usr/bin/env node
// Fetch the Xidian DFIR writeup corpus into kb/corpus/xidian/.
//
//   node tools/kb-fetch.mjs [--out <dir>] [--source xidian]
//
// The corpus is fetched once, kept locally, and never shipped in the package.
// Gitea occasionally closes connections under load, so every request retries
// with backoff and already-present files are skipped.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const API =
  'https://forensics.xidian.edu.cn/git/api/v1/repos/XD-Forensics/Wiki/contents/docs/writeups';
const OUT = arg('--out', join(HERE, '..', 'kb', 'corpus', 'xidian'));

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, attempts = 5) {
  let lastError;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      lastError = error;
      console.warn(`  list attempt ${i}/${attempts} failed: ${error.message}`);
      await sleep(1500 * i);
    }
  }
  throw lastError;
}

async function fetchFile(url, dest, attempts = 4) {
  let lastError;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('empty body');
      await writeFile(dest, buf);
      return buf.length;
    } catch (error) {
      lastError = error;
      await sleep(1500 * i);
    }
  }
  throw lastError;
}

await mkdir(OUT, { recursive: true });
console.log(`corpus: ${OUT}`);
const entries = await fetchJson(API);
const mdFiles = entries.filter((e) => e.type === 'file' && e.name.endsWith('.md'));
console.log(`remote markdown files: ${mdFiles.length}`);

let downloaded = 0;
let skipped = 0;
let failed = 0;

// Gitea throttles a single connection; a small pool finishes the corpus much
// faster. Files already on disk are skipped, so re-running is cheap.
const CONCURRENCY = Math.max(1, Math.min(6, Number(arg('--concurrency', 4))));
let cursor = 0;

async function worker() {
  while (cursor < mdFiles.length) {
    const index = cursor++;
    const file = mdFiles[index];
    const dest = join(OUT, file.name);
    try {
      const existing = await stat(dest).catch(() => null);
      if (existing && existing.size > 200) {
        skipped += 1;
        continue;
      }
      const bytes = await fetchFile(file.download_url, dest);
      downloaded += 1;
      console.log(`[${index + 1}/${mdFiles.length}] ${file.name} (${(bytes / 1024).toFixed(0)} KiB)`);
    } catch (error) {
      failed += 1;
      console.error(`[${index + 1}/${mdFiles.length}] FAIL ${file.name}: ${error.message}`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

console.log(`done: downloaded=${downloaded} skipped=${skipped} failed=${failed}`);
if (failed > 0) process.exit(1);
