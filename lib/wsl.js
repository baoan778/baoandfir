/**
 * WSL / Windows process helpers for the forensic tools.
 *
 * Why a script file instead of `wsl bash -lc "<long command>"`:
 *   - Chinese/space paths get mangled by the Windows -> WSL argument boundary;
 *   - multi-line awk/loops are impossible to quote reliably;
 *   - a script file keeps the exact commands in artifacts for audit.
 *
 * The script is written to the OS temp dir (ASCII path), then invoked as
 * `wsl.exe -d <distro> -- bash <wsl script path>`. No shell interpolation.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/**
 * WSL distribution resolution.
 *
 * Why this is dynamic: the shipped default ('Arch') is a guess. On a host with
 * only MyLinux/Ubuntu/Debian the guess produces exit 4294967295 with empty
 * stdout and empty stderr — a silent total failure of every WSL backend
 * (mount/pcap/search/emulate). A wrong distro must never look like "no hits".
 *
 * Order: DSH_WSL_DISTRO env -> default distro marked '*' by `wsl -l -v` ->
 * first registered distro -> none (explicit, explained failure).
 */
let cachedDistro = process.env.DSH_WSL_DISTRO || '';
let distroResolved = Boolean(process.env.DSH_WSL_DISTRO);

export function wslDistro() {
  return cachedDistro || process.env.DSH_WSL_DISTRO || '';
}

function execFileBuffer(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    // `execFile` can throw SYNCHRONOUSLY (EPERM when the host sandbox refuses to
    // spawn children at all). The callback-only error path does not catch that,
    // so the exception escaped this Promise and turned every probe into an
    // unhandled crash instead of an honest "WSL unavailable" — which is exactly
    // what a sandboxed host needs to hear, and what makes the mount tests SKIP
    // instead of dying before they reach their own skip().
    try {
      execFile(
        exe,
        args,
        { encoding: 'buffer', windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => resolve({ error, stdout, stderr }),
      );
    } catch (error) {
      resolve({ error, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    }
  });
}

/** Decode `wsl.exe` output, which is UTF-16LE on Windows but UTF-8 on some hosts. */
function decodeWslOutput(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
  if (!buf.length) return '';
  const nulRatio = buf.filter((b) => b === 0).length / buf.length;
  return nulRatio > 0.25 ? buf.toString('utf16le') : buf.toString('utf8');
}

export async function resolveWslDistro({ force = false } = {}) {
  if (distroResolved && !force) return cachedDistro;
  if (process.env.DSH_WSL_DISTRO) {
    cachedDistro = process.env.DSH_WSL_DISTRO;
    distroResolved = true;
    return cachedDistro;
  }
  const { error, stdout } = await execFileBuffer('wsl.exe', ['-l', '-v'], 15000);
  if (error && !stdout?.length) {
    cachedDistro = '';
    distroResolved = true;
    return cachedDistro;
  }
  const lines = decodeWslOutput(stdout)
    .split(/\r?\n/)
    .map((line) => line.replace(/\0/g, '').trimEnd())
    .filter((line) => line.trim() !== '');
  const marked = lines.find((line) => line.trimStart().startsWith('*'));
  const name = (candidate) =>
    candidate
      ? candidate.trimStart().replace(/^\*/, '').trim().split(/\s+/)[0]
      : '';
  const fromMarked = name(marked);
  const fromFirstDataRow = lines
    .map((line) => name(line))
    .find((value) => value && !/^(name|名称)$/i.test(value));
  cachedDistro = fromMarked || fromFirstDataRow || '';
  distroResolved = true;
  return cachedDistro;
}

export function toWslPath(winPath) {
  const p = String(winPath ?? '');
  if (!p) return p;
  if (p.startsWith('/')) return p;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (!m) return p.replace(/\\/g, '/');
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

/**
 * Map a WSL-internal POSIX path (`/tmp/dsh-mount-*`, `/home/...`) to a Windows
 * UNC path the host tools can open. `dfir_mount` itself hands back WSL mount
 * points, so a caller that copies them into `dfir_media`/`dfir_search` must not
 * be told "outside the evidence scope" or hit a nonexistent `E:\tmp\...`.
 * Returns the input unchanged when there is no reachable distribution.
 */
export async function wslHostPath(posixPath) {
  const p = String(posixPath ?? '');
  if (!p.startsWith('/')) return p;
  const distro = await resolveWslDistro();
  if (!distro) return p;
  const rel = p.replaceAll('/', '\\');
  for (const root of [`\\\\wsl.localhost\\${distro}`, `\\\\wsl$\\${distro}`]) {
    if (existsSync(root)) return `${root}${rel}`;
  }
  return p;
}

export function shQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

/** Drop the benign WSL localhost-NAT banner and NUL-contaminated stub lines. */
export function cleanWslText(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => !line.includes('\0') && !/^\s*wsl:\s*/i.test(line))
    .join('\n');
}

/**
 * Run a bash script inside WSL.
 *
 * `asRoot` exists because loop devices need CAP_SYS_ADMIN: on WSL2 a normal
 * user gets "failed to set up loop device: Permission denied". The only
 * privilege path that needs no password is `wsl.exe -d <distro> -u root`.
 * Callers that mount images must pass asRoot:true; everything else stays
 * unprivileged on purpose.
 */
export async function runWslScript(lines, { timeoutMs = 120000, signal, distro, asRoot = false } = {}) {
  const body = Array.isArray(lines) ? lines.join('\n') : String(lines ?? '');
  const target = distro || (await resolveWslDistro());
  if (!target) {
    return {
      ok: false,
      code: 127,
      stdout: '',
      stderr:
        'no WSL distribution found; install one or set DSH_WSL_DISTRO to its name (check `wsl -l -v`)',
      script: body,
    };
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-baoandfir-wsl-'));
  const script = join(dir, 'run.sh');
  try {
    // Tools installed with `pip install --user` / `cargo install` / Android
    // platform-tools live in ~/.local/bin, which a non-login `bash script.sh`
    // does not put on PATH. The plugin must be able to run exactly what the
    // user installed, so extend PATH instead of reporting those tools missing.
    await writeFile(
      script,
      `set -u\nexport PATH="$HOME/.local/bin:$PATH"\n${body}\n`,
      'utf8',
    );
    const wslScript = toWslPath(script);
    const argv = ['-d', target];
    if (asRoot) argv.push('-u', 'root');
    argv.push('--', 'bash', wslScript);
    const { stdout, stderr } = await execFileP('wsl.exe', argv, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    return { ok: true, code: 0, distro: target, asRoot, stdout: cleanWslText(stdout), stderr: cleanWslText(stderr), script: body };
  } catch (error) {
    const raw = cleanWslText(error.stderr ?? '');
    // 4294967295 (0xFFFFFFFF) is WSL's "distribution not found / failed to start".
    const code = typeof error.code === 'number' ? error.code : 1;
    const hint =
      code === 4294967295 || code >>> 0 === 4294967295
        ? `WSL distribution "${target}" failed to start (exit 4294967295). Run "wsl -l -v" and set DSH_WSL_DISTRO to a registered name.`
        : '';
    const permissionHint =
      !asRoot && /Permission denied|failed to set up loop device/i.test(raw)
        ? 'This command needs root inside WSL (loop device / mount). Retry with asRoot:true.'
        : '';
    return {
      ok: false,
      code,
      distro: target,
      asRoot,
      stdout: cleanWslText(error.stdout ?? ''),
      stderr: raw || permissionHint || hint || error.message || String(error),
      script: body,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runWindows(exe, args = [], { timeoutMs = 120000, signal, cwd } = {}) {
  try {
    const { stdout, stderr } = await execFileP(exe, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      signal,
      cwd,
    });
    return { ok: true, code: 0, stdout, stderr };
  } catch (error) {
    return {
      ok: false,
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? String(error),
    };
  }
}

export async function probeWsl() {
  const distro = await resolveWslDistro();
  const r = await runWslScript(['echo WSL_OK', 'uname -m'], { timeoutMs: 15000, distro });
  if (!r.ok) return { available: false, distro, error: clip(r.stderr, 300) };
  return { available: true, distro, arch: r.stdout.trim().split('\n').pop() };
}

export async function probeWslTools(tools = []) {
  const list = tools.length
    ? tools
    : [
        'ewfmount', 'ewfexport', 'ewfinfo', 'ewfacquire', 'losetup', 'mount', 'vgchange', 'cryptsetup',
        'fls', 'mmls', 'icat', 'fsstat', 'blkls', 'photorec', 'binwalk', 'foremost',
        'ntfs-3g', 'ntfsfix', 'qemu-img', 'rg', 'strings', 'sqlite3', 'sqlcipher',
        'exiftool', 'pv', 'python3', 'vol', 'vol.py', 'tshark', 'capinfos', '7z', 'john', 'hashcat',
      ];
  const lines = ['for t in ' + list.map(shQuote).join(' ') + '; do', '  if command -v "$t" >/dev/null 2>&1; then echo "$t:OK:$(command -v "$t")"; else echo "$t:MISSING:"; fi', 'done'];
  const r = await runWslScript(lines, { timeoutMs: 30000 });
  const out = {};
  if (!r.ok) return out;
  for (const line of r.stdout.split('\n')) {
    const m = /^([^:]+):(OK|MISSING):(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2] === 'OK' ? { available: true, path: m[3] } : { available: false };
  }
  // The distro that answered is metadata, not a tool. It is NOT returned inside
  // this map: a non-enumerable property here made the whole result non-lossless
  // JSON (the host validator rejects objects with hidden own keys), which broke
  // dfir_check/dfir_mount output schema validation. Callers read wslDistro(),
  // which this probe has just resolved and cached.
  return out;
}

/**
 * Whether `wsl.exe -u root` works without a password.
 *
 * Migrated hosts differ wildly here: some distros run as root by default,
 * some have passwordless sudo, some have nothing. The mount backend must know
 * before it tries, so failures carry a cause instead of a bare ENOENT.
 */
export async function probeWslRoot({ distro } = {}) {
  const r = await runWslScript(['id -u'], { timeoutMs: 20000, distro, asRoot: true });
  const uid = r.ok ? r.stdout.trim().split('\n').pop() : '';
  if (r.ok && uid === '0') return { available: true, distro: r.distro, uid: 0 };
  const sudo = await runWslScript(['sudo -n true 2>/dev/null && echo SUDO_OK || echo SUDO_NO'], { timeoutMs: 15000, distro });
  const sudoOk = sudo.ok && sudo.stdout.includes('SUDO_OK');
  return {
    available: false,
    distro: r.distro || distro || '',
    sudo: sudoOk,
    error: r.ok ? `root login returned uid="${uid}"` : clip(r.stderr, 300),
  };
}

/**
 * Probe loop-device capability, which is NOT the same as "losetup exists".
 *
 * On WSL2 `losetup --partscan` fails with ENOENT even as root while plain
 * `mount -o loop` works, so this test exercises the real path: attach a tiny
 * scratch image through `mount -o loop`. `partscan` is reported separately
 * because callers must never build a fallback on it.
 */
export async function probeLoopCapability({ distro } = {}) {
  const lines = [
    'set +e',
    'T=$(mktemp -d /tmp/dsh-loop-XXXXXX)',
    'dd if=/dev/zero of="$T/t.img" bs=1M count=8 status=none 2>/dev/null',
    'mkfs.ext4 -q -F "$T/t.img" >/dev/null 2>&1',
    'mkdir -p "$T/m"',
    'if mount -o ro,loop,noload "$T/t.img" "$T/m" >/dev/null 2>&1; then',
    '  echo "MOUNT_LOOP:OK"; findmnt -no SOURCE "$T/m" 2>/dev/null; umount "$T/m" >/dev/null 2>&1',
    'else',
    '  echo "MOUNT_LOOP:NO"',
    'fi',
    'L=$(losetup -f --show --read-only "$T/t.img" 2>/dev/null)',
    'if [ -n "$L" ]; then echo "LOSETUP:OK:$L"; losetup -d "$L" >/dev/null 2>&1; else echo "LOSETUP:NO"; fi',
    'rm -rf "$T"',
    'echo PROBE_DONE',
  ];
  const r = await runWslScript(lines, { timeoutMs: 60000, distro, asRoot: true });
  const out = { distro: r.distro || distro || '', asRoot: true };
  if (!r.ok) return { ...out, available: false, error: clip(r.stderr, 400) };
  const mount = /MOUNT_LOOP:OK/.test(r.stdout);
  const loop = /LOSETUP:OK:/.test(r.stdout);
  const source = r.stdout.split('\n').find((line) => line.startsWith('/dev/loop')) || '';
  return {
    ...out,
    available: mount || loop,
    mountLoop: mount,
    losetup: loop,
    loopDevice: source.trim(),
    partscan: false, // --partscan is broken on WSL2; callers must offset-mount instead
    error: mount || loop ? undefined : clip(r.stdout + r.stderr, 400),
  };
}

export function clip(text, max = 1200) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function parseNdjson(text) {
  const events = [];
  for (const line of String(text ?? '').split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      // ignore non-JSON progress lines
    }
  }
  return events;
}