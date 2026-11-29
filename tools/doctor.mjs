#!/usr/bin/env node
/**
 * Environment doctor: what this machine has, what the plugin expects, and what
 * drifted.
 *
 * Written after a host upgrade silently changed the profile's model id and the
 * derived preset budget: the plugin loaded, the tools worked, and nothing said
 * the vendored host dependencies were a release behind. `run-tests` cannot see
 * the host; this can.
 *
 * Usage:
 *   node tools/doctor.mjs
 *   node tools/doctor.mjs --json
 *
 * Exit 0 when nothing is a hard error; warnings are printed but do not fail.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const JSON_OUT = process.argv.includes('--json');

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const plugin = JSON.parse(readFileSync(join(ROOT, 'dsh-plugin.json'), 'utf8'));
const lines = [];
const report = { version: pkg.version, supports: plugin.supports?.dsh, checks: [], warnings: [] };

function check(name, value, { warn = false } = {}) {
  report.checks.push({ name, value, warn });
  if (warn) report.warnings.push(`${name}: ${value}`);
  lines.push(`${warn ? 'WARN' : 'ok  '} ${name}: ${value}`);
}

// ── toolchain ──────────────────────────────────────────────────────────────
const nodeMajor = Number(process.versions.node.split('.')[0]);
check('node', process.versions.node, { warn: nodeMajor < 22 });

let python = 'missing';
try {
  python = execFileSync('python', ['--version'], { encoding: 'utf8' }).trim();
} catch { /* reported below */ }
check('python', python, { warn: python === 'missing' });

// ── vendored host deps vs the supported range ──────────────────────────────
const vendored = {};
const depsDir = join(ROOT, 'node_modules', '@deepseek-ai');
if (existsSync(depsDir)) {
  for (const name of readdirSync(depsDir)) {
    try {
      vendored[name] = JSON.parse(readFileSync(join(depsDir, name, 'package.json'), 'utf8')).version;
    } catch { /* a package without package.json is not usable */ }
  }
}
let vendoredDsh = null;
check('vendored @deepseek-ai packages', String(Object.keys(vendored).length));
check('host core @deepseek-ai/dsh', vendoredDsh ? `vendored ${vendoredDsh}` : 'not vendored (expected: the host core is not a dependency)', { warn: false });
check('supported host range (dsh-plugin.json)', plugin.supports?.dsh || 'unset', { warn: !plugin.supports?.dsh });

// ── profile wiring ─────────────────────────────────────────────────────────
const dshHome = process.env.DSH_HOME?.trim() || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
const profile = process.env.DSH_PROFILE?.trim() || 'desktop';
const profileDir = join(dshHome, 'profiles', profile);
check('DSH_HOME', dshHome);
check('profile', `${profile} (${existsSync(profileDir) ? 'exists' : 'missing'})`, { warn: !existsSync(profileDir) });
const link = join(profileDir, 'node_modules', 'baoandfir');
if (existsSync(link)) {
  let real = link;
  try {
    real = execFileSync('node', ['-e', `console.log(require('fs').realpathSync(${JSON.stringify(link)}))`], { encoding: 'utf8' }).trim();
  } catch { /* keep the symlink path */ }
  check('installed link', real);
  // A worktree checkout is a normal dev state: the link points at the main
  // checkout while this process runs in `.agents/worktrees/<id>`. Accept any
  // worktree of this repository, not just the current one.
  let repoRoots = [ROOT];
  try {
    const out = execFileSync('git', ['-C', ROOT, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
    repoRoots = out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length).trim());
  } catch { /* not a git checkout: keep ROOT */ }
  const normalize = (p) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  const matches = repoRoots.some((root) => normalize(root) === normalize(real));
  check('link points at this repository', matches ? 'yes' : `no (${real})`, { warn: !matches });
} else {
  check('installed link', 'missing：dsh plugin --profile <p> add "link:<repo>"', { warn: true });
}

// ── WSL toolchain ──────────────────────────────────────────────────────────
const WSL_TOOLS = ['mmls', 'fls', 'icat', 'vol', 'tshark', 'sqlcipher', 'jadx', 'apktool', 'adb', 'frida', 'apkid', 'androguard', 'hashcat', 'john', 'binwalk', 'photorec'];
let wslInfo = null;
try {
  wslInfo = execFileSync('wsl.exe', ['-e', 'bash', '-lc', 'echo "$WSL_DISTRO_NAME"'], { encoding: 'utf8' }).trim();
} catch { /* WSL unavailable */ }
if (!wslInfo) {
  check('WSL2', 'unavailable（磁盘/内存/流量类工具需要 WSL2）', { warn: true });
} else {
  check('WSL2 distro', wslInfo);
  const probe = `for t in ${WSL_TOOLS.join(' ')}; do command -v "$t" >/dev/null && echo "$t=yes" || echo "$t=no"; done`;
  let results = {};
  try {
    const out = execFileSync('wsl.exe', ['-e', 'bash', '-lc', probe], { encoding: 'utf8', timeout: 30000 });
    results = Object.fromEntries(out.trim().split('\n').map((line) => line.split('=')));
  } catch { /* treat as all missing */ }
  const present = WSL_TOOLS.filter((t) => results[t] === 'yes');
  const missing = WSL_TOOLS.filter((t) => results[t] !== 'yes');
  check('WSL tools present', `${present.length}/${WSL_TOOLS.length}`);
  if (missing.length) {
    check('WSL tools missing', `${missing.join(', ')}（补齐：tools/wsl-setup.sh）`, { warn: true });
  }
}

// ── runtime artifacts ──────────────────────────────────────────────────────
const bootLog = join(dshHome, 'baoandfir-boot.log');
if (existsSync(bootLog)) {
  const tail = readFileSync(bootLog, 'utf8').trim().split('\n').slice(-9).join('\n');
  const online = /preset:model-class:online/.test(tail);
  check('boot log tail', online ? 'last boot: online' : 'last boot not online（见 docs/install.md 的自检口径）', { warn: !online });
} else {
  check('boot log', 'missing（插件尚未在本机启动过）', { warn: true });
}

const dotfiles = ['FULL-MANIFEST.json', 'cordis.patch.yml'].filter((f) => !existsSync(join(ROOT, f)));
check('shipped artifacts', dotfiles.length ? `missing: ${dotfiles.join(', ')}` : 'present', { warn: dotfiles.length > 0 });

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(lines.join('\n'));
  console.log(report.warnings.length ? `\n${report.warnings.length} warning(s); see docs/install.md` : '\ndoctor OK');
}