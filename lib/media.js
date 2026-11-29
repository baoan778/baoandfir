/**
 * Bounded image/OCR queue for local Lite.
 *
 * Indexing is read-only. OCR is deliberately capped per call so a local model
 * cannot accidentally turn "one question" into hundreds of expensive calls.
 */

import { execFile } from 'node:child_process';
import { copyFile, mkdir, open, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { promisify } from 'node:util';

import { detectMagic } from './output-cap.js';
import { runWslScript, shQuote, toWslPath } from './wsl.js';

const execFileAsync = promisify(execFile);
const IMAGE_RE = /\.(png|jpe?g|bmp|gif|webp|tiff?|heic)$/i;
const OCR_MAX_PER_CALL = 20;
/** Magic-byte types that a host image reader / tesseract can actually open. */
const IMAGE_KINDS = new Set(['png', 'jpeg', 'gif', 'bmp']);
/**
 * How many non-image-named files to probe per index run.
 *
 * The measured case had four files under `Program Files` named
 * .xlsx/.jpg/.docx/.rar that were ALL PNGs. `IMAGE_RE` alone never saw three of
 * them, so `dfir_media index` reported "no images" and the session went looking
 * for a decoder — while `read_image` refused the original names. Probing is
 * capped because it is one small read per candidate and the directory can hold
 * 100k files.
 */
const MAGIC_PROBE_LIMIT = 400;
const HEADER_BYTES = 8;

/** First bytes of a file without loading it. */
async function readHeader(path) {
  let handle = null;
  try {
    handle = await open(path, 'r');
    const buf = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEADER_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function oneLine(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

async function walk(root, maxFiles) {
  const files = [];
  const queue = [root];
  let truncated = false;
  let probes = 0;
  let probeTruncated = false;
  while (queue.length && files.length < maxFiles) {
    const dir = queue.pop();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(path);
      } else if (entry.isFile()) {
        let st;
        try {
          st = await stat(path);
        } catch {
          continue;
        }
        const nameMatches = IMAGE_RE.test(entry.name);
        let actualKind = '';
        let mismatched = false;
        if (!nameMatches) {
          // Only extension-lies need a probe; an honest .png costs nothing and
          // must not be re-read on every index run.
          if (probes >= MAGIC_PROBE_LIMIT) { probeTruncated = true; continue; }
          probes += 1;
          const header = await readHeader(path);
          if (!header) continue;
          const detected = detectMagic(header);
          if (!IMAGE_KINDS.has(detected.kind)) continue;
          actualKind = detected.kind;
          // `extensionMismatch` means "the name claims something else". A file
          // with NO extension is not making a claim — it is still reported with
          // its true type so the caller can stage a correctly-named copy, but it
          // is not counted as a lie.
          mismatched = Boolean(extname(entry.name));
        }
        files.push({
          path,
          name: entry.name,
          rel: relative(root, path),
          size: st.size,
          mtime: st.mtime.toISOString(),
          // `actual` lets a caller hand the host reader a correctly-named copy
          // instead of the misleading original name it refuses.
          ...(actualKind ? { actual: actualKind, ...(mismatched ? { extensionMismatch: true } : {}) } : {}),
        });
      }
    }
  }
  if (queue.length) truncated = true;
  // A capped probe is a COVERAGE statement, not a result: "no more images" is
  // only true when every candidate was actually opened.
  return { files, truncated, probes, probeTruncated };
}

export async function indexMedia(root, { maxFiles = 5000 } = {}) {
  const started = Date.now();
  const { files, truncated, probes, probeTruncated } = await walk(root, maxFiles);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const disguised = files.filter((f) => f.extensionMismatch);
  return {
    root,
    files,
    total: files.length,
    truncated,
    // Counted so a caller can say "N of these are images wearing the wrong
    // extension" instead of discovering it one failed read at a time.
    disguised: disguised.length,
    disguiseSample: disguised.slice(0, 10).map((f) => ({ rel: f.rel, actual: f.actual })),
    probes,
    probeTruncated,
    bytes: files.reduce((a, b) => a + b.size, 0),
    ms: Date.now() - started,
  };
}

export function planMedia(index, { threshold = 20, maxPerCall = OCR_MAX_PER_CALL } = {}) {
  const total = index?.total ?? 0;
  return {
    images: total,
    bytes: index?.bytes ?? 0,
    threshold,
    maxPerCall,
    calls: total === 0 ? 0 : Math.ceil(total / maxPerCall),
    askUser: total > threshold,
    sample: (index?.files ?? []).slice(0, Math.min(10, total)).map((x) => x.rel),
    note: total > threshold
      ? `图片 ${total} 张，超过 ${threshold}；先问用户是否继续，或先做其他低成本题`
      : '可在低成本题之后批量 OCR',
  };
}

async function tesseractAvailable() {
  try {
    await execFileAsync('tesseract', ['--version'], { timeout: 10000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** WSL tesseract, the field workaround for a host without the binary. */
async function wslTesseractAvailable() {
  try {
    const r = await runWslScript(['tesseract --version 2>&1 | head -1'], { timeoutMs: 20000 });
    return r.ok !== false && /tesseract/i.test(String(r.stdout || ''));
  } catch {
    return false;
  }
}

/**
 * Install tesseract inside WSL. This is the explicit, opt-in path: it needs
 * root, network and writes to the user's distribution, so it never runs unless
 * the caller passed `autoInstall: true` (ISSUE-004 / INC-014).
 */
async function installTesseractInWsl() {
  try {
    const r = await runWslScript([
      'command -v tesseract >/dev/null 2>&1 || (apt-get update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng >/dev/null)',
    ], { timeoutMs: 600000, asRoot: true });
    return { ok: r.ok !== false, output: String(r.stdout || r.stderr || '').slice(-300) };
  } catch (error) {
    return { ok: false, output: String(error?.message || error).slice(-300) };
  }
}

/**
 * Which OCR binary to use, or a refusal that says how to get one.
 *
 * A host without tesseract is not a dead end: WSL is a supported environment
 * and the image path maps with `toWslPath`. Installing is never implicit —
 * `autoInstall` is the caller's explicit authorisation for a root apt-get.
 */
export async function pickTesseractEngine({
  probeHost = tesseractAvailable,
  probeWsl = wslTesseractAvailable,
  autoInstall = false,
  install = installTesseractInWsl,
} = {}) {
  if (await probeHost()) return { ok: true, engine: 'host' };
  if (await probeWsl()) return { ok: true, engine: 'wsl' };
  if (!autoInstall) {
    return {
      ok: false,
      error: 'tesseract 不在 PATH（WSL 内也没有）；显式传 autoInstall=true 用 WSL root 安装，或改用本机 OCR 工具',
    };
  }
  const attempt = await install();
  if (!attempt.ok) return { ok: false, error: `安装 tesseract 失败：${attempt.output || '未知错误'}` };
  if (await probeWsl()) return { ok: true, engine: 'wsl', installed: true };
  return { ok: false, error: `已执行安装但 WSL 内 tesseract 仍不可用：${attempt.output || '未知原因'}` };
}

export async function ocrMedia(root, { lang = 'chi_sim+eng', limit = 10, caseDir, autoInstall = false, ...engineOptions } = {}) {
  if (limit > OCR_MAX_PER_CALL) {
    return {
      ok: false,
      error: `单次 OCR 最多 ${OCR_MAX_PER_CALL} 张；先问用户，再分批`,
      approvalRequired: true,
    };
  }
  const engine = await pickTesseractEngine({ autoInstall, ...engineOptions });
  if (!engine.ok) {
    return { ok: false, error: engine.error, results: [], autoInstallAttempted: Boolean(autoInstall) };
  }
  const index = await indexMedia(root, { maxFiles: 5000 });
  const picked = index.files.slice(0, Math.max(0, Math.min(limit, OCR_MAX_PER_CALL)));
  const outDir = join(caseDir ?? root, 'artifacts', 'ocr');
  await mkdir(outDir, { recursive: true });
  const results = [];
  for (const file of picked) {
    try {
      // tesseract (like the host image reader) keys off the extension. A PNG
      // named .xlsx therefore fails to decode even though the bytes are fine,
      // so give it a correctly-named copy inside the case artifacts and OCR
      // that instead. The original is never rewritten (evidence is read-only).
      let input = file.path;
      let staged = '';
      if (file.extensionMismatch && file.actual) {
        staged = join(outDir, `${basename(file.name, extname(file.name))}.${file.actual}`);
        await copyFile(file.path, staged);
        input = staged;
      }
      let stdout;
      if (engine.engine === 'wsl') {
        const r = await runWslScript([`tesseract ${shQuote(toWslPath(input))} stdout -l ${shQuote(lang)}`], { timeoutMs: 60000 });
        if (r.ok === false) throw new Error(String(r.stderr || 'wsl tesseract failed').slice(0, 200));
        stdout = r.stdout;
      } else {
        ({ stdout } = await execFileAsync('tesseract', [input, 'stdout', '-l', lang], {
          timeout: 60000,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
        }));
      }
      const text = oneLine(stdout);
      const out = join(outDir, `${basename(file.name, extname(file.name))}.txt`);
      await writeFile(out, text, 'utf8');
      results.push({ rel: file.rel, ok: true, text: text.slice(0, 500), out, chars: text.length });
    } catch (error) {
      results.push({ rel: file.rel, ok: false, error: String(error?.message ?? error).slice(0, 200) });
    }
  }
  return {
    ok: results.some((x) => x.ok),
    total: index.total,
    picked: picked.length,
    remaining: Math.max(0, index.total - picked.length),
    results,
    outDir,
    truncated: index.truncated,
    engine: engine.engine,
    autoInstalled: engine.installed === true,
    autoInstallAttempted: Boolean(autoInstall),
  };
}
