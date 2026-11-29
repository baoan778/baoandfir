/**
 * Memory image analysis through Volatility 3.
 *
 * Two backends, because a migrated host rarely has `vol` on the Windows PATH:
 *
 *   windows — `vol` resolves through PATH (the original behaviour, unchanged).
 *   wsl     — `vol` lives inside the WSL distro (/usr/local/bin/vol as shipped
 *             by the Volatility 3 installer used on this host). The image path
 *             is translated to /mnt/<drive>/... and the plugin runs through the
 *             same script-file channel as every other WSL tool.
 *
 * Why not MemProcFS: it mounts a live drive and stays resident, which is wrong
 * for a synchronous tool call. `vol` gives one-shot plugin runs, capped output,
 * and a saved artifact for later reading.
 *
 * Why the backend is detected instead of configured: a wrong guess would make
 * dfir_memory report "vol not installed" on a host where it works, which is
 * exactly the migration failure mode this release fixes.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { runWslScript, toWslPath, shQuote, clip } from './wsl.js';

const execFileP = promisify(execFile);

export const VOL_ACTIONS = ['info', 'pslist', 'netscan', 'cmdline', 'malfind', 'dumpfiles'];

let volCache = null;

function parseVersion(text) {
  return /Volatility 3 Framework ([\d.]+)/.exec(String(text ?? ''))?.[1] ?? 'unknown';
}

/**
 * Detect a usable `vol`.
 *
 * Windows first (cheapest, no WSL start-up), then WSL. The returned object
 * carries `backend` so runVol knows how to invoke it, and `reason` explains a
 * negative result with the actual probes instead of a bare false.
 */
export async function probeVol({ force = false } = {}) {
  if (volCache && !force) return volCache;

  // 1) Native Windows PATH.
  try {
    const { stdout, stderr } = await execFileP('vol', ['-h'], { timeout: 10000, windowsHide: true });
    const text = `${stdout ?? ''}\n${stderr ?? ''}`;
    volCache = { available: true, backend: 'windows', command: 'vol', version: parseVersion(text) };
    return volCache;
  } catch {
    // fall through to WSL
  }

  // 2) Inside WSL (this host: /usr/local/bin/vol, Volatility 3 Framework 2.x).
  const probe = await runWslScript(
    [
      'for c in vol vol.py volatility3; do',
      '  if command -v "$c" >/dev/null 2>&1; then echo "FOUND:$c:$(command -v "$c")"; "$c" -h 2>&1 | head -20; break; fi',
      'done',
    ],
    { timeoutMs: 45000 },
  );
  if (probe.ok) {
    const found = /FOUND:([^:]+):(\S+)/.exec(probe.stdout);
    if (found) {
      const [, command, path] = found;
      volCache = {
        available: true,
        backend: 'wsl',
        distro: probe.distro,
        command,
        path,
        version: parseVersion(probe.stdout),
      };
      return volCache;
    }
    volCache = {
      available: false,
      reason:
        'vol not found on the Windows PATH and no vol/vol.py/volatility3 inside WSL. ' +
        'Install Volatility 3 in Windows, or inside the distro: python3 -m pip install volatility3',
      probed: { windows: 'vol -h', wsl: ['vol', 'vol.py', 'volatility3'], distro: probe.distro },
    };
    return volCache;
  }

  volCache = {
    available: false,
    reason: `vol not found on the Windows PATH and the WSL probe failed: ${clip(probe.stderr, 300)}`,
    probed: { windows: 'vol -h', wsl: probe.stderr ? 'wsl probe failed' : 'no distro' },
  };
  return volCache;
}

export function isVolAction(action) {
  return VOL_ACTIONS.includes(action);
}

function buildArgs(image, action, { pid, symbolsDir } = {}) {
  const args = ['-f', image];
  if (symbolsDir) args.push('--symbols', symbolsDir);
  args.push(`windows.${action}`);
  if (action === 'dumpfiles' && pid) args.push('--pid', String(pid));
  return args;
}

/**
 * Run one Windows plugin. Returns stdout/stderr, never throws.
 * @param {string} image
 * @param {string} action
 * @param {{ pid?: number, symbolsDir?: string, timeoutMs?: number, signal?: AbortSignal }} [options]
 */
export async function runVol(image, action, { pid, symbolsDir, timeoutMs = 300000, signal } = {}) {
  const av = await probeVol();
  if (!av.available) return { ok: false, available: false, error: av.reason, stdout: '', stderr: '', elapsedMs: 0 };
  if (!VOL_ACTIONS.includes(action)) {
    return { ok: false, available: true, error: `unsupported action: ${action}`, stdout: '', stderr: '', elapsedMs: 0 };
  }

  const started = Date.now();

  if (av.backend === 'wsl') {
    // Translate both the image and the symbol dir: /mnt/e/... is how the distro
    // sees a Windows path, and passing a Windows path verbatim fails with ENOENT
    // that reads like "no such image" rather than "wrong path syntax".
    const wslImage = toWslPath(image);
    const wslSymbols = symbolsDir ? toWslPath(symbolsDir) : '';
    const argv = buildArgs(wslImage, action, { pid, symbolsDir: wslSymbols || undefined })
      .map((part) => (part === '' ? "''" : shQuote(part)))
      .join(' ');
    const r = await runWslScript([`${av.command} ${argv}`], { timeoutMs, signal });
    const timedOut = /timed out|ETIMEDOUT/i.test(r.stderr ?? '') || r.code === 'ETIMEDOUT';
    return {
      ok: r.ok,
      available: true,
      backend: 'wsl',
      version: av.version,
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
      error: r.ok ? undefined : timedOut ? `vol ${action} timed out after ${timeoutMs} ms` : clip(r.stderr, 600),
      elapsedMs: Date.now() - started,
    };
  }

  try {
    const { stdout, stderr } = await execFileP(av.command, buildArgs(image, action, { pid, symbolsDir }), {
      timeout: timeoutMs,
      signal,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      ok: true,
      available: true,
      backend: 'windows',
      version: av.version,
      stdout: stdout ?? '',
      stderr: stderr ?? '',
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    const timedOut = Boolean(error && error.killed);
    return {
      ok: false,
      available: true,
      backend: 'windows',
      timedOut,
      stdout: String((error && error.stdout) ?? ''),
      stderr: String((error && error.stderr) ?? (error && error.message) ?? ''),
      error: timedOut ? `vol ${action} timed out after ${timeoutMs} ms` : String((error && error.message) ?? error),
      elapsedMs: Date.now() - started,
    };
  }
}

function nonEmptyLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
}

/** Extract the useful fields from windows.info. */
function summarizeInfo(stdout) {
  const wanted = new Set([
    'Kernel Base', 'DTB', 'Symbols', 'Is64Bit', 'IsPAE', 'layer_name', 'memory_layer',
    'Major/Minor', 'MachineType', 'KeNumberProcessors', 'SystemTime', 'NtSystemRoot', 'NtProductType',
  ]);
  const rows = [];
  for (const line of nonEmptyLines(stdout)) {
    const [key, ...rest] = line.split('\t');
    if (wanted.has((key ?? '').trim())) rows.push(`${key.trim()}: ${rest.join('\t').trim()}`);
  }
  return rows;
}

function headLines(stdout, count) {
  return nonEmptyLines(stdout).slice(0, count);
}

/**
 * Summarize a completed plugin run for the tool result.
 * @returns {{ summary: string, lines: number, truncated: boolean }}
 */
export function summarizeVol(action, stdout, maxChars = 1400) {
  const all = nonEmptyLines(stdout);
  let summary;
  if (action === 'info') {
    summary = summarizeInfo(stdout).join('\n');
  } else {
    const head = headLines(stdout, 16).join('\n');
    summary = `rows=${all.length}\n${head}`;
  }
  return {
    summary: summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary,
    lines: all.length,
    truncated: summary.length > maxChars,
  };
}

/** Persist the full stdout next to the case's other artifacts. */
export async function saveVolArtifact(dir, action, stdout, stderr) {
  await fs.mkdir(dir, { recursive: true });
  const path = join(dir, `windows-${action}.txt`);
  const header = `# vol windows.${action}\n# saved ${new Date().toISOString()}\n\n`;
  const stderrTail = String(stderr ?? '').trim();
  await fs.writeFile(path, `${header}${stdout ?? ''}${stderrTail ? `\n# stderr\n${stderrTail}\n` : ''}`, 'utf8');
  return path;
}
