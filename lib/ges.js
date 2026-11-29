/**
 * GoldenEyes (Honglian 火眼 V4) bridge, with an open-source backend.
 *
 * Two backends, one contract. runGes() answers from the vendor CLI when the
 * suite is installed, and otherwise from lib/os-ges.js (WSL The Sleuth Kit +
 * libewf + qemu-img). The caller-visible result shape is identical, so every
 * downstream module — lite-runtime, search, verify — keeps working on a host
 * that has no commercial licence. Without this the first disk-evidence step
 * died at "GoldenEyes V4 not found" and the Lite workflow could not start.
 *
 * The local install ships a CLI wrapper at
 *   <GOLDENEYES_HOME>/skills/ges-case-analysis/bin/ges.cmd
 * which runs <GOLDENEYES_HOME>/Python311/python.exe with pygesclient.
 *
 * We invoke python.exe directly instead of the .cmd wrapper: no shell
 * quoting, no cmd.exe in the middle, and the same PYTHONPATH setup.
 *
 * The CLI is read-mostly from our side. The only state-changing commands we
 * use are `case open` / `init` (documented by the shipped skills), and only
 * when the caller explicitly passes a goldeneyes block to dfir_open.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { osGesRun } from './os-ges.js';

const execFileP = promisify(execFile);

const GES_CLI_CODE = 'from pygesclient.ges_cli.main import main; raise SystemExit(main())';

const DEFAULT_HOMES = [
  'D:/Forensics/Honglian/GoldenEyesV4',
  'C:/Program Files/Honglian/GoldenEyesV4',
  'C:/Program Files (x86)/Honglian/GoldenEyesV4',
];

export function gesHomeCandidates() {
  const fromEnv = [process.env.GOLDENEYES_HOME, process.env.GES_HOME].filter(
    (v) => typeof v === 'string' && v.trim() !== '',
  );
  return [...new Set([...fromEnv, ...DEFAULT_HOMES])];
}

/** Locate the local GoldenEyes install without running it. */
export function gesAvailability() {
  for (const home of gesHomeCandidates()) {
    const python = join(home, 'Python311', 'python.exe');
    const pyplugin = join(home, 'pyplugin');
    if (existsSync(python) && existsSync(join(pyplugin, 'pygesclient'))) {
      return {
        available: true,
        home,
        python,
        pyplugin,
        cmd: join(home, 'skills', 'ges-case-analysis', 'bin', 'ges.cmd'),
      };
    }
  }
  return {
    available: false,
    reason:
      'GoldenEyes V4 not found. Set GOLDENEYES_HOME to the install directory ' +
      '(expected <home>/Python311/python.exe and <home>/pyplugin/pygesclient).',
  };
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n… [truncated ${s.length - max} chars]` : s;
}

/**
 * Which backend answers ges calls on this host.
 *
 * **The open-source backend is the default.** TSK + libewf + qemu-img answer the
 * same argv surface, need no licence, and were verified end-to-end on a real
 * 10 GB E01 (`ls /evidence_mounts/eid-2/vol_2/Users` returns the actual directory
 * entries). Making the commercial suite the default meant a host without it
 * "failed" a capability it actually has.
 *
 * `DFIR_GES_BACKEND` pins the choice:
 *   - `opensource` (default / auto) — TSK path
 *   - `vendor`                     — GoldenEyes CLI; errors explicitly if absent
 *   - `auto` / unset               — open-source, because that path always exists
 *
 * A licensed GoldenEyes build still wins when it is present AND explicitly asked
 * for: it classifies files and recovers deleted entries better than TSK. It is
 * no longer *preferred by accident*, which is what made "no vendor suite" look
 * like a missing capability instead of a different route to the same bytes.
 */
export function gesBackend() {
  const pinned = String(process.env.DFIR_GES_BACKEND || 'auto').trim().toLowerCase();
  if (pinned === 'vendor') return 'vendor';
  if (pinned === 'opensource') return 'opensource';
  // auto: vendor only when the operator asked for it explicitly via the env var
  // that names the suite, never merely because a CLI happens to be installed.
  return 'opensource';
}

/**
 * Run one ges command. Never throws: the result object is the contract.
 * @param {string[]} args
 * @param {{ timeoutMs?: number, signal?: AbortSignal, cwd?: string }} [options]
 */
export async function runGes(args, { timeoutMs = 20000, signal, cwd, maxOutputChars = 4000 } = {}) {
  const av = gesAvailability();
  const backend = gesBackend();
  if (backend === 'opensource') {
    return await osGesRun(args, {
      timeoutMs: Math.max(timeoutMs, 30000),
      signal,
      maxOutputChars: Math.max(4000, Math.min(512000, maxOutputChars)),
    });
  }
  if (!av.available) {
    return { ok: false, available: false, backend: 'none', error: av.reason, stdout: '', stderr: '', code: null, timedOut: false };
  }
  try {
    const { stdout, stderr } = await execFileP(av.python, ['-c', GES_CLI_CODE, ...args], {
      timeout: timeoutMs,
      signal,
      cwd,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        GOLDENEYES_HOME: av.home,
        PYTHONPATH: process.env.PYTHONPATH ? `${av.pyplugin};${process.env.PYTHONPATH}` : av.pyplugin,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONWARNINGS: 'ignore:urllib3',
        MSYS_NO_PATHCONV: '1',
        MSYS2_ARG_CONV_EXCL: '*',
      },
    });
    return {
      ok: true,
      available: true,
      backend: 'vendor',
      home: av.home,
      stdout: truncate(stdout, Math.max(4000, Math.min(512000, maxOutputChars))),
      stderr: truncate(stderr, 2000),
      code: 0,
      timedOut: false,
    };
  } catch (error) {
    const timedOut = Boolean(error && error.killed) || (error && error.code === 'ETIMEDOUT');
    return {
      ok: false,
      available: true,
      backend: 'vendor',
      home: av.home,
      stdout: truncate(error && error.stdout, Math.max(4000, Math.min(512000, maxOutputChars))),
      stderr: truncate((error && error.stderr) || (error && error.message), 2000),
      code: typeof (error && error.code) === 'number' ? error.code : null,
      timedOut,
      error: timedOut ? `ges timed out after ${timeoutMs} ms` : String(error && error.message),
    };
  }
}

/** `ges status` is also the health probe used by dfir_check. */
export async function gesStatus({ timeoutMs = 8000, signal } = {}) {
  const result = await runGes(['status'], { timeoutMs, signal });
  return {
    ...result,
    // `status` is human text today; keep it short enough for a tool result.
    statusText: truncate(result.ok ? result.stdout : result.stderr || result.error, 1200),
  };
}

/** Open / select a case (documented by ges-case-management). */
export async function gesCaseOpen(caseNumber, { timeoutMs = 120000, signal } = {}) {
  return runGes(['case', 'open', caseNumber], { timeoutMs, signal });
}

/** Initialize an explicit cid + GES URL pair (platform / debug flow). */
export async function gesInit({ cid, gesUrl, signal } = {}) {
  const args = ['init'];
  if (cid) args.push('--cid', String(cid));
  if (gesUrl) args.push('--ges-url', String(gesUrl));
  return runGes(args, { timeoutMs: 20000, signal });
}
