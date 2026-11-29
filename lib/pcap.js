/**
 * PCAP analysis helpers built on tshark/capinfos.
 *
 * Design goals for a local model:
 *   - one tool call returns a short, structured summary (or a saved artifact);
 *   - raw output is capped and written to artifacts/ instead of the context;
 *   - every command is a fixed argument array (no shell), with a timeout.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { runWslScript, shQuote, toWslPath } from './wsl.js';

const execFileP = promisify(execFile);

// A bare name is tried last: Wireshark's installer does not touch PATH, so the
// absolute Program Files locations are the realistic first hit on Windows.
const TS_CANDIDATES = [
  process.env.TSHARK,
  process.env.WIRESHARK_HOME && join(process.env.WIRESHARK_HOME, 'tshark.exe'),
  'C:/Program Files/Wireshark/tshark.exe',
  'C:/Program Files (x86)/Wireshark/tshark.exe',
  'tshark',
].filter(Boolean);

const CI_CANDIDATES = [
  process.env.CAPINFOS,
  process.env.WIRESHARK_HOME && join(process.env.WIRESHARK_HOME, 'capinfos.exe'),
  'C:/Program Files/Wireshark/capinfos.exe',
  'C:/Program Files (x86)/Wireshark/capinfos.exe',
  'capinfos',
].filter(Boolean);

let tsCache = null;
let ciCache = null;

function firstLine(text) {
  return String(text ?? '').split('\n').find((l) => l.trim() !== '') ?? '';
}

/**
 * Probe the same binary inside WSL.
 *
 * Measured failure this fixes: the host had no Windows Wireshark at all but a
 * full tshark/capinfos in WSL. probeTshark() only looked at Windows, so every
 * dfir_pcap call said "tshark not found" and the traffic worker bypassed the
 * tool with raw `wsl tshark` — losing the output caps, artifact path and frame
 * accounting the tool exists to provide.
 */
async function probeWslBinary(name, probeArg) {
  const script = [
    `if ! command -v ${name} >/dev/null 2>&1; then echo __MISSING__; exit 0; fi`,
    `${name} ${probeArg} 2>&1 | head -1`,
  ];
  const r = await runWslScript(script, { timeoutMs: 20000 }).catch(() => ({ ok: false, stdout: '', stderr: '' }));
  const out = String(r.stdout ?? '').trim();
  if (!out || out.includes('__MISSING__')) return { available: false };
  return { available: true, backend: 'wsl', command: name, distro: r.distro || '', version: firstLine(out) };
}

export async function probeTshark() {
  if (tsCache) return tsCache;
  for (const command of TS_CANDIDATES) {
    try {
      const { stdout } = await execFileP(command, ['-v'], { timeout: 8000, windowsHide: true });
      tsCache = { available: true, backend: 'windows', command, version: firstLine(stdout) };
      return tsCache;
    } catch {
      // try next candidate
    }
  }
  const wsl = await probeWslBinary('tshark', '-v');
  if (wsl.available) {
    tsCache = wsl;
    return tsCache;
  }
  tsCache = {
    available: false,
    reason: 'tshark not found on Windows PATH, in C:/Program Files/Wireshark, or in WSL',
  };
  return tsCache;
}

export async function probeCapinfos() {
  if (ciCache) return ciCache;
  for (const command of CI_CANDIDATES) {
    try {
      await execFileP(command, ['-h'], { timeout: 8000, windowsHide: true });
      ciCache = { available: true, backend: 'windows', command };
      return ciCache;
    } catch {
      // try next
    }
  }
  const wsl = await probeWslBinary('capinfos', '-h');
  if (wsl.available) {
    ciCache = { ...wsl, version: undefined };
    return ciCache;
  }
  ciCache = { available: false };
  return ciCache;
}

/**
 * Run one fixed argument array.
 *
 * `maxBuffer` is a memory ceiling, not a target: tshark happily dumps hundreds
 * of megabytes for an unfiltered `-T fields` pass, and Node kept all of it
 * resident (then split it again into a lines array). 16 MiB is far more than any
 * caller here returns — `dfir_pcap` caps rows at a few dozen — so hitting it is
 * a signal that the caller needs a narrower filter. Report that as an actionable
 * error instead of a bare ENOBUFS.
 */
const MAX_OUTPUT_BYTES = Number(process.env.DFIR_PCAP_MAX_OUTPUT ?? 16 * 1024 * 1024);

async function run(command, args, { timeoutMs = 120000, signal, maxBuffer = MAX_OUTPUT_BYTES } = {}) {
  try {
    const { stdout, stderr } = await execFileP(command, args, {
      timeout: timeoutMs,
      signal,
      windowsHide: true,
      maxBuffer,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (error) {
    const timedOut = Boolean(error && error.killed);
    const tooLarge = Boolean(error && (error.code === 'ENOBUFS' || /maxBuffer/i.test(String(error.message ?? ''))));
    return {
      ok: false,
      timedOut,
      tooLarge,
      stdout: String((error && error.stdout) ?? ''),
      stderr: String((error && error.stderr) ?? (error && error.message) ?? ''),
      error: timedOut
        ? `command timed out after ${timeoutMs} ms`
        : tooLarge
          ? `输出超过 ${Math.round(maxBuffer / 1024 / 1024)} MiB（maxBuffer）：请用 -Y 显示过滤、缩小 limit，或先 export 成文件再分析`
          : String((error && error.message) ?? error),
    };
  }
}

/**
 * Windows path -> WSL path for the arguments that carry one.
 *
 * `--export-objects http,<dir>` is a single comma-joined argument, so a naive
 * "looks like C:\" test misses the destination and tshark writes into a
 * directory literally named `C:\...` inside WSL.
 */
export function wslizeArgs(args = []) {
  return args.map((value) => {
    const s = String(value ?? '');
    if (/^[A-Za-z]:[\\/]/.test(s)) return toWslPath(s);
    if (s.startsWith('http,')) return 'http,' + toWslPath(s.slice(5));
    return s;
  });
}

async function runInWsl(binary, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120000;
  const command = `${binary} ${wslizeArgs(args).map(shQuote).join(' ')}`;
  const r = await runWslScript([command], { timeoutMs, signal: options.signal });
  if (r.ok) return { ok: true, stdout: r.stdout, stderr: r.stderr };
  const timedOut = /timed out|ETIMEDOUT/i.test(r.stderr ?? '');
  return {
    ok: false,
    timedOut,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: timedOut ? `command timed out after ${timeoutMs} ms` : (r.stderr || `wsl ${binary} failed`),
  };
}

async function runTshark(args, options) {
  const av = await probeTshark();
  if (!av.available) return { ok: false, available: false, error: av.reason, stdout: '', stderr: '' };
  if (av.backend === 'wsl') return runInWsl('tshark', args, options);
  return run(av.command, args, options);
}

async function runCapinfos(args, options) {
  const av = await probeCapinfos();
  if (!av.available) return { ok: false, available: false, error: 'capinfos unavailable', stdout: '', stderr: '' };
  if (av.backend === 'wsl') return runInWsl('capinfos', args, options);
  return run(av.command, args, options);
}

function lines(text, limit) {
  const all = String(text ?? '').split('\n').filter((l) => l.trim() !== '');
  return { total: all.length, rows: all.slice(0, limit) };
}

/** capinfos prints "74 k" / "1.2 M" for large values; normalize to a number. */
function humanNumber(text) {
  const m = /([\d.,]+)\s*([kKmMgG]?)/.exec(String(text ?? ''));
  if (!m) return null;
  const base = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(base)) return null;
  const mult = { k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()] ?? 1;
  return Math.round(base * mult);
}

/** Protocol hierarchy + capture facts. */
export async function pcapSummary(pcap, options = {}) {
  if (!existsSync(pcap)) return { ok: false, error: `pcap not found: ${pcap}`, available: false };
  const av = await probeTshark();
  if (!av.available) return { ok: false, error: av.reason, available: false };

  const info = await runCapinfos(['-c', '-u', '-a', '-e', '-S', pcap], options);
  const phs = await runTshark(['-r', pcap, '-q', '-z', 'io,phs'], options);
  const size = (await stat(pcap).catch(() => null))?.size ?? null;

  const facts = {};
  for (const line of String(info.stdout ?? '').split('\n')) {
    const m = /^(File name|Number of packets|Capture duration|First packet time|Last packet time|File size):\s*(.+)$/.exec(
      line.trim(),
    );
    if (m) facts[m[1]] = m[2].trim();
  }
  const protocols = [];
  for (const line of String(phs.stdout ?? '').split('\n')) {
    const m = /^\s{2,}([\w.-]+)\s+frames:(\d+)\s+bytes:(\d+)/.exec(line);
    if (m && protocols.length < 12) protocols.push({ name: m[1], frames: Number(m[2]), bytes: Number(m[3]) });
  }
  return {
    ok: true,
    available: true,
    tool: av.version,
    size,
    packetCount: humanNumber(facts['Number of packets']),
    facts,
    protocols,
    protocolText: lines(phs.stdout, 20).rows,
  };
}

/** HTTP requests, one line per request. */
export async function pcapHttp(pcap, options = {}) {
  const result = await runTshark(
    [
      '-r', pcap,
      '-Y', 'http.request',
      '-T', 'fields',
      '-e', 'frame.number',
      '-e', 'frame.time',
      '-e', 'ip.src',
      '-e', 'ip.dst',
      '-e', 'http.request.method',
      '-e', 'http.host',
      '-e', 'http.request.uri',
    ],
    options,
  );
  if (!result.ok) return { ok: false, error: result.error, available: result.available };
  const { total, rows } = lines(result.stdout, options.limit ?? 40);
  return { ok: true, total, rows };
}

/**
 * Two-ended salience view of HTTP traffic: HOT (what is most frequent) and COLD
 * (what is rare/suspicious), plus first-appearance order.
 *
 * Why this exists: the old `http` action returned the FIRST N requests, which on
 * a real 102,467-request capture is the opening minutes of internal browsing —
 * 0.04% coverage, and the artifact file held the same 40 rows, so there was no
 * path to the rest. Rarity is what a forensics question usually asks about, but
 * "most frequent" is the other half (35% of a real question set asks 最多/最高),
 * so both ends are required — a rarity-only ranking silently loses those.
 */
export async function pcapSalience(pcap, options = {}) {
  const mode = options.mode === 'cold' || options.mode === 'timeline' ? options.mode : 'hot';
  const limit = Math.max(1, Math.min(200, options.limit ?? 20));
  const result = await runTshark(
    [
      '-r', pcap,
      '-Y', 'http.request',
      '-T', 'fields',
      '-e', 'frame.time_epoch',
      '-e', 'ip.src',
      '-e', 'http.host',
      '-e', 'http.request.method',
      '-e', 'http.request.uri',
    ],
    options,
  );
  if (!result.ok) return { ok: false, error: result.error, available: result.available };

  const STATIC_EXT = ['.css', '.js', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.svg', '.woff', '.woff2', '.ttf', '.map'];
  const paths = new Map();
  const hosts = new Map();
  const srcs = new Map();
  const methods = new Map();
  const firstSeen = new Map();
  let total = 0;
  let tMin = Infinity;
  let tMax = -Infinity;

  for (const line of String(result.stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    const p = line.split('\t');
    if (p.length < 5) continue;
    const [ts, src, host, method, uri] = p;
    const path = (uri.split('?')[0] || '/');
    total += 1;
    paths.set(path, (paths.get(path) ?? 0) + 1);
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
    srcs.set(src, (srcs.get(src) ?? 0) + 1);
    methods.set(method, (methods.get(method) ?? 0) + 1);
    const t = Number(ts);
    if (Number.isFinite(t)) {
      if (t < tMin) tMin = t;
      if (t > tMax) tMax = t;
      const prev = firstSeen.get(path);
      if (prev === undefined || t < prev) firstSeen.set(path, t);
    }
  }

  const desc = (m) => [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  const isStatic = (p) => STATIC_EXT.some((e) => p.toLowerCase().endsWith(e));
  const rare = [...paths.entries()].filter(([p]) => !isStatic(p)).sort((a, b) => a[1] - b[1] || String(a[0]).localeCompare(String(b[0])));

  let rows = [];
  if (mode === 'hot') {
    rows = desc(paths).slice(0, limit).map(([path, count]) => ({ path, count, view: 'hot' }));
  } else if (mode === 'cold') {
    rows = rare.slice(0, limit).map(([path, count]) => ({ path, count, view: 'cold' }));
  } else {
    const base = Number.isFinite(tMin) ? tMin : 0;
    rows = rare
      .map(([path, count]) => ({ path, count, at: firstSeen.get(path) ?? base }))
      .sort((a, b) => a.at - b.at)
      .slice(0, limit)
      .map((r) => ({ path: r.path, count: r.count, firstSeenOffsetSec: Math.round((r.at - base) * 10) / 10, view: 'timeline' }));
  }

  const external = desc(hosts).filter(([h]) => h && !/\.(local|internal)$/i.test(h));
  return {
    ok: true,
    total,
    mode,
    rows,
    hosts: desc(hosts).slice(0, 10).map(([host, count]) => ({ host, count })),
    topSources: desc(srcs).slice(0, 10).map(([src, count]) => ({ src, count })),
    methods: desc(methods).map(([method, count]) => ({ method, count })),
    externalHosts: external.slice(0, 10).map(([host, count]) => ({ host, count })),
    distinctPaths: paths.size,
    windowSec: Number.isFinite(tMin) ? Math.round(tMax - tMin) : null,
    notes: [
      `view=${mode}；同一份扫描可切 hot/cold/timeline，不用重扫。`,
      mode === 'cold'
        ? 'COLD 按出现次数升序并排除静态资源：异常投递/后门通常落在这一端。'
        : mode === 'hot'
          ? 'HOT 按出现次数降序：回答“最多/最高/最常见”。'
          : 'TIMELINE 按首次出现排序：回答“首次/什么时候”。',
      '这只是摘要；要证据用 stream（跟踪单条流）或 extract（导出对象）。',
    ],
  };
}

/** DNS query names, de-duplicated. */
export async function pcapDns(pcap, options = {}) {
  const result = await runTshark(
    ['-r', pcap, '-Y', 'dns.flags.response == 0', '-T', 'fields', '-e', 'frame.time', '-e', 'ip.src', '-e', 'dns.qry.name'],
    options,
  );
  if (!result.ok) return { ok: false, error: result.error, available: result.available };
  const seen = new Set();
  const rows = [];
  for (const line of String(result.stdout ?? '').split('\n')) {
    const name = line.split('\t').pop()?.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    rows.push(line.trim());
    if (rows.length >= (options.limit ?? 40)) break;
  }
  return { ok: true, total: seen.size, rows };
}

/** TCP conversation summary. */
export async function pcapFlows(pcap, options = {}) {
  const result = await runTshark(['-r', pcap, '-q', '-z', 'conv,tcp'], options);
  if (!result.ok) return { ok: false, error: result.error, available: result.available };
  const { total, rows } = lines(result.stdout, options.limit ?? 30);
  return { ok: true, total, rows };
}

/** Follow one TCP stream. */
export async function pcapStream(pcap, index, options = {}) {
  const result = await runTshark(['-r', pcap, '-q', '-z', `follow,tcp,ascii,${index}`], options);
  if (!result.ok) return { ok: false, error: result.error, available: result.available };
  const text = String(result.stdout ?? '');
  const max = options.maxChars ?? 4000;
  return {
    ok: true,
    stream: index,
    truncated: text.length > max,
    text: text.length > max ? `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]` : text,
  };
}

/**
 * Export HTTP objects into a directory, then list them.
 *
 * `filter` is a tshark display filter. Without it a 130 MB capture exported
 * 9000+ objects (10 minutes, mostly tiny files on /mnt/e); with it the same
 * capture answered the actual question from a few hundred. Pass the host /
 * stream filter the packet summary already identified.
 */
export async function pcapExtract(pcap, destDir, options = {}) {
  await mkdir(destDir, { recursive: true });
  const filter = String(options.filter ?? '').trim();
  const args = ['-r', pcap];
  if (filter) args.push('-Y', filter);
  args.push('--export-objects', `http,${destDir}`);
  // A filtered export still has to dissect the whole capture: measured 7.1 min
  // for one host on a 133 MB pcap through /mnt/e. A 3-minute cap killed that
  // work after the scan was paid for, so the default is deliberately generous.
  const result = await runTshark(args, {
    ...options,
    timeoutMs: options.timeoutMs ?? Number(process.env.DFIR_PCAP_EXTRACT_TIMEOUT ?? 600000),
  });
  const exported = [];
  try {
    for (const entry of await readdir(destDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const p = join(destDir, entry.name);
      const st = await stat(p).catch(() => null);
      if (!st) continue;
      exported.push({ file: entry.name, bytes: st.size });
    }
  } catch {
    // empty export is still a valid result
  }
  exported.sort((a, b) => b.bytes - a.bytes);
  return {
    ok: result.ok,
    error: result.ok ? undefined : result.error,
    dir: destDir,
    filter,
    totalFiles: exported.length,
    files: exported.slice(0, 30),
  };
}

export async function sha256File(path) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, reject) => {
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolvePromise);
  });
  return hash.digest('hex');
}
