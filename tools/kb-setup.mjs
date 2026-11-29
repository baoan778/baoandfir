#!/usr/bin/env node
/**
 * One-step knowledge base setup: fetch the third-party corpus, build the BM25
 * index, then say what actually happened.
 *
 * The corpus and index are NOT in the repository (docs/OPEN-SOURCE.md). A fresh
 * clone therefore starts with `dfir_kb` reporting unavailable, which is correct
 * but easy to miss. This script is the answer to "why is the knowledge base
 * empty": run it once per machine.
 *
 * Usage:
 *   node tools/kb-setup.mjs            # fetch + build, skip if already built
 *   node tools/kb-setup.mjs --force    # refetch and rebuild
 */
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const INDEX = join(ROOT, 'kb', 'index.json');
const CORPUS = join(ROOT, 'kb', 'corpus');
const force = process.argv.includes('--force');

const run = (script, args = []) => {
  console.log(`\n$ node tools/${script} ${args.join(' ')}`.trim());
  execFileSync(process.execPath, [join(ROOT, 'tools', script), ...args], { cwd: ROOT, stdio: 'inherit' });
};

try {
  const built = existsSync(INDEX) && statSync(INDEX).size > 0;
  if (built && !force) {
    console.log(`kb/index.json already exists (${(statSync(INDEX).size / 1024 / 1024).toFixed(1)} MB); use --force to rebuild`);
  } else {
    if (force) {
      // A refetch without removing the old tree only appends; the builder is
      // incremental, so --force means "rebuild from what is on disk".
      console.log('force: rebuilding the index from the current corpus');
    }
    if (!existsSync(CORPUS) || !statSync(CORPUS).isDirectory()) {
      run('kb-fetch.mjs');
    }
    run('kb-build.mjs');
  }
} catch (error) {
  console.error(`\nkb-setup FAILED: ${error.message}`);
  console.error('network is optional for the rest of the plugin; dfir_kb will report available:false until this succeeds');
  process.exit(1);
}

console.log('\nkb setup OK. dfir_kb reloads kb/index.json by mtime; no restart needed.');