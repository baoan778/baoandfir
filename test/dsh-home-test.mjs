/**
 * One resolver for DSH state paths, exercised with the env shapes a real host
 * produces.
 *
 * The bug this pins down: four modules each built their own `homedir()` join,
 * so on a machine with `DSH_HOME=D:\deepseek` (this one) the boot log and case
 * UI followed `DSH_HOME` while the wiki and Lite session bindings kept writing
 * under `C:\Users\<user>\.dsh`. Nothing crashed — a resumed case simply could
 * not find its binding, and the wiki it had just written looked empty. Both
 * symptoms look like data loss, so assert the resolved strings directly.
 */
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { dshHome, profileDir, profileName } from '../lib/dsh-home.js';
import { wikiRoot } from '../lib/wiki.js';

const saved = {
  DSH_HOME: process.env.DSH_HOME,
  DSH_PROFILE: process.env.DSH_PROFILE,
  DFIR_WIKI_DIR: process.env.DFIR_WIKI_DIR,
  DFIR_BINDINGS_DIR: process.env.DFIR_BINDINGS_DIR,
};

const restore = () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

try {
  // 1. Configured home wins verbatim — no normalization that could disagree with
  //    what the rest of the harness uses.
  delete process.env.DFIR_WIKI_DIR;
  process.env.DSH_HOME = 'D:/deepseek';
  assert.equal(dshHome(), 'D:/deepseek');

  // 2. Unset or blank falls back to `~/.dsh`, matching the harness default.
  process.env.DSH_HOME = '';
  assert.equal(dshHome(), join(homedir(), '.dsh'));
  delete process.env.DSH_HOME;
  assert.equal(dshHome(), join(homedir(), '.dsh'));

  // 3. Profile name defaults to `desktop` but honours the env, because running
  //    the `forensics` profile must not read another profile's wiki.
  delete process.env.DSH_PROFILE;
  assert.equal(profileName(), 'desktop');
  process.env.DSH_PROFILE = '';
  assert.equal(profileName(), 'desktop');
  process.env.DSH_PROFILE = 'forensics';
  assert.equal(profileName(), 'forensics');

  // 4. The derived paths compose both, in the harness's own layout.
  process.env.DSH_HOME = 'D:/deepseek';
  assert.equal(profileDir(), join('D:/deepseek', 'profiles', 'forensics'));

  // 5. The wiki follows them, and its explicit override still wins. An override
  //    photo-copied from an old doc (`~/.dsh/...`) is exactly what produced the
  //    split state, so the default must no longer mention `profiles/desktop`
  //    unless that is really the active profile.
  assert.equal(wikiRoot(), join('D:/deepseek', 'profiles', 'forensics', 'baoandfir-wiki'));
  process.env.DFIR_WIKI_DIR = 'E:/tmp/wiki';
  assert.equal(wikiRoot(), 'E:/tmp/wiki');
  delete process.env.DFIR_WIKI_DIR;

  // The old hardcoded default is gone from every module that used to inline it.
  const { readFile } = await import('node:fs/promises');
  for (const file of ['wiki.js', 'lite-flow.js', 'boot-log.js']) {
    const source = await readFile(new URL(`../lib/${file}`, import.meta.url), 'utf8');
    assert.ok(
      !/profiles['"]?\s*,\s*['"]desktop['"]/.test(source),
      `${file} must not hardcode the desktop profile directory`,
    );
    assert.ok(
      !/homedir\(\)\s*,\s*['"]\.dsh['"]/.test(source),
      `${file} must not build the DSH home itself`,
    );
  }

  console.log('dsh home OK: DSH_HOME/DSH_PROFILE honoured, wiki and bindings follow, no hardcoded profile');
} finally {
  restore();
}
