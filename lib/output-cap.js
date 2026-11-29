/**
 * Output shaping for `dfir_tools run` (and anything else that dumps a raw CLI
 * stream into the conversation).
 *
 * Two measured failures on a 280-step run, both from ONE tool returning
 * everything it had:
 *
 *  1. `fls -o 1187840 -r -p PC.E01` returned 200+ lines, ~80% of it noise
 *     (`.trae-cn/builtin/skills/*`, `.ai_completion/`, `AppData/Local/Microsoft`,
 *     `node_modules`, `.vscode/extensions`) plus duplicated `$FILE_NAME` metadata
 *     rows that alone were ~40% of the output.
 *  2. `icat -o 1187840 PC.E01 109044` (a SQLite `cache.db`) dumped ~30,000 tokens
 *     of binary mojibake in a single step.
 *
 * The fix is deliberately split: RECOGNISE a container by magic bytes and hand
 * the caller the specialised parser instead of the bytes; and CAP whatever is
 * text. Nothing here decides what the evidence means, and nothing here silently
 * pretends a capped result was complete — every truncation is reported with its
 * true totals.
 *
 * Pure functions only: no fs, no child_process, so the contract can be tested
 * without a host.
 */

/** Pathology directories that were pure noise on the measured image. */
export const NOISE_PATTERNS = Object.freeze([
  /\.trae-cn\/builtin\//i,
  /\.ai_completion\//i,
  /AppData\/Local\/Microsoft\/(?:Windows|Explorer|Temporary Internet)/i,
  /\/Cache\//i,
  /node_modules\//i,
  /\.vscode\/(?:extensions|cache)\//i,
]);

/**
 * TSK `fls -r -p` prints the same entry once per attribute set:
 *
 *   r/r 4-128-1	Users
 *   r/r 4-128-1 (FILE_NAME)	Users
 *   r/r 4-128-1 ($FILE_NAME)	Users
 *
 * Both spellings occur depending on TSK version and flags. The marked row is the
 * same inode with a different name source, not new evidence. The marker is
 * matched as a parenthesised suffix so a legitimate filename containing "DATA"
 * or "FILE_NAME" is never treated as a duplicate.
 */
const ATTRIBUTE_MARKER = /\((?:\$?FILE_NAME|\$?STANDARD_INFORMATION|\$?DATA|\$?INDEX_ALLOCATION|\$?OBJECT_ID)\)/;
/** Global twin for replace(); the non-global one is used with test() so `lastIndex` cannot leak between lines. */
const ATTRIBUTE_MARKER_ALL = /\((?:\$?FILE_NAME|\$?STANDARD_INFORMATION|\$?DATA|\$?INDEX_ALLOCATION|\$?OBJECT_ID)\)/g;

const MAGIC = [
  { bytes: [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00], kind: 'sqlite', ext: 'db', hint: 'dfir_sqlite action=tables path=<落盘路径>' },
  { bytes: [0x72, 0x65, 0x67, 0x66], kind: 'regf', ext: 'dat', hint: '注册表 hive：dfir_registry / regripper 解析' },
  { bytes: [0x45, 0x6c, 0x66, 0x46, 0x69, 0x6c, 0x65, 0x00], kind: 'evtx', ext: 'evtx', hint: 'EVTX 事件日志：dfir_search 或 evtx 解析' },
  { bytes: [0x50, 0x4b, 0x03, 0x04], kind: 'zip', ext: 'zip', hint: 'dfir_archive / office 解析' },
  { bytes: [0x89, 0x50, 0x4e, 0x47], kind: 'png', ext: 'png', hint: 'read_image' },
  { bytes: [0x4d, 0x5a], kind: 'pe', ext: 'exe', hint: 'PE 分析：strings/capa/IDA' },
  { bytes: [0x25, 0x50, 0x44, 0x46], kind: 'pdf', ext: 'pdf', hint: 'PDF 解析：office/pdf 工具' },
  { bytes: [0x50, 0x4b, 0x05, 0x06], kind: 'zip', ext: 'zip', hint: 'dfir_archive / office 解析' },
  // Container types that matter for `dfir_source ls --magic`: on the measured
  // image four files with .xlsx/.jpg/.docx/.rar extensions were ALL PNG. Telling
  // the caller "jpg that is really a png" needs these rows as much as the
  // "interesting" formats above.
  { bytes: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00], kind: 'rar', ext: 'rar', hint: 'dfir_archive（7z/unrar）解包' },
  { bytes: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00], kind: 'rar5', ext: 'rar', hint: 'dfir_archive（7z/unrar）解包' },
  { bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], kind: '7z', ext: '7z', hint: 'dfir_archive 解包' },
  { bytes: [0x1f, 0x8b], kind: 'gzip', ext: 'gz', hint: 'dfir_archive 解包' },
  // OLE2 / legacy Office (.doc/.xls/.ppt): the "document" that is actually a
  // 904 KB PNG in the measured case still needs a row for the reverse mistake.
  { bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], kind: 'ole2', ext: 'doc', hint: 'Office 文档：office 解析' },
  { bytes: [0x49, 0x44, 0x33], kind: 'mp3', ext: 'mp3', hint: '音频：dfir_media' },
  { bytes: [0xff, 0xd8, 0xff], kind: 'jpeg', ext: 'jpg', hint: 'read_image' },
  { bytes: [0x47, 0x49, 0x46, 0x38], kind: 'gif', ext: 'gif', hint: 'read_image' },
  { bytes: [0x42, 0x4d], kind: 'bmp', ext: 'bmp', hint: 'read_image' },
  { bytes: [0x4f, 0x67, 0x67, 0x53], kind: 'ogg', ext: 'ogg', hint: '音频：dfir_media' },
  { bytes: [0x66, 0x4c, 0x61, 0x43], kind: 'flac', ext: 'flac', hint: '音频：dfir_media' },
  { bytes: [0x50, 0x4b, 0x03, 0x04], kind: 'docx', ext: 'docx', hint: 'Office：office 解析' },
];

/**
 * True when this run's stdout may be a binary container.
 *
 * `fls`, `mmls`, `fsstat`, `sqlite3`, `strings` and friends are line-oriented and
 * must never be sniffed: a text tool whose first bytes happen to collide with a
 * magic number would be replaced by a hex dump and lose the listing.
 */
export function shouldSniffBinary(toolId, argv = []) {
  const id = String(toolId ?? '');
  const baseName = (value) => String(value ?? '').replaceAll('\\', '/').split('/').filter(Boolean).pop() || '';
  const isIcat = (value) => {
    const name = baseName(value).toLowerCase().replace(/\.exe$/, '');
    // Three shapes reach here and all three are the same program:
    //   catalog id "wsl-icat", bare name "icat", absolute WSL path "/usr/bin/icat".
    return name === 'icat' || name.endsWith('-icat');
  };
  if (isIcat(id)) return true;
  // Generic `wsl` invocation: the program is the first non-option token.
  if (id === 'wsl' || id === '') {
    const first = (argv || []).find((a) => !String(a).startsWith('-'));
    if (!first) return false;
    return isIcat(first);
  }
  return false;
}

function asBuffer(stdout) {
  if (Buffer.isBuffer(stdout)) return stdout;
  if (stdout instanceof Uint8Array) return Buffer.from(stdout);
  return Buffer.from(String(stdout ?? ''), 'utf8');
}

/**
 * Identify a byte stream by its header.
 *
 * @param {Buffer|Uint8Array|string} stdout
 * @returns {{kind: string, ext: string, hint: string, nonPrintableRatio: number, detail?: string}}
 */
export function detectMagic(stdout) {
  const buf = asBuffer(stdout);
  for (const item of MAGIC) {
    if (buf.length < item.bytes.length) continue;
    let hit = true;
    for (let i = 0; i < item.bytes.length; i++) if (buf[i] !== item.bytes[i]) { hit = false; break; }
    if (hit) return { kind: item.kind, ext: item.ext, hint: item.hint, nonPrintableRatio: 0 };
  }
  // Windows stores Task Scheduler XML and many .reg/.inf files as UTF-16 with a
  // BOM. The strict UTF-8 probe below always fails on those (0xFF is an illegal
  // lead byte), so a readable task definition used to come back as an opaque
  // binary blob. Decode by BOM first and run the same control-character test.
  const bomEncoding = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? 'utf-16le'
    : buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff ? 'utf-16be'
      : null;
  if (bomEncoding) {
    const sample = buf.subarray(0, Math.min(buf.length, 8192));
    let wide = null;
    try { wide = new TextDecoder(bomEncoding, { fatal: true }).decode(sample); } catch { wide = null; }
    if (wide !== null) {
      let bad = 0;
      for (const ch of wide) {
        const code = ch.codePointAt(0);
        if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0xfeff) continue;
        if (code < 0x20 || code === 0x7f) bad += 1;
      }
      const ratio = wide.length ? bad / wide.length : 0;
      if (ratio <= 0.3) return { kind: 'text', ext: 'txt', encoding: bomEncoding, hint: '', nonPrintableRatio: ratio };
    }
    return { kind: 'binary', ext: 'bin', hint: 'UTF-16 文本但含过多控制字符：按二进制落盘', nonPrintableRatio: 1 };
  }
  // No known container: decide text vs binary on the sample, not the whole file
  // (a 30 MB read must not be walked byte by byte to answer "is this text").
  //
  // Validity is decided by an actual UTF-8 decode with fatal=true, not by a
  // hand-rolled byte classifier: a byte-range approximation treated 0xFE (an
  // illegal lead byte) as tolerable and a 256-byte block of garbage as "text".
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let text = null;
  for (let trim = 0; trim <= 3 && text === null; trim++) {
    // The sample can end mid-sequence; trim only trailing bytes, never interior
    // ones, so a genuinely invalid stream still fails every attempt.
    const slice = trim ? sample.subarray(0, sample.length - trim) : sample;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(slice); } catch { /* keep trimming */ }
  }
  if (text === null) {
    return { kind: 'binary', ext: 'bin', hint: '未知二进制：只回 hex 摘要并落盘，用 dfir_tools run 加专用工具解析', nonPrintableRatio: 1 };
  }
  // Valid UTF-8 can still be a binary stream with no NUL-free bytes; control
  // characters (other than tab/newline/CR) are the remaining signal.
  let bad = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) bad += 1;
  }
  const ratio = text.length ? bad / text.length : 0;
  if (ratio > 0.3) return { kind: 'binary', ext: 'bin', hint: '未知二进制：只回 hex 摘要并落盘，用 dfir_tools run 加专用工具解析', nonPrintableRatio: ratio };
  return { kind: 'text', ext: 'txt', hint: '', nonPrintableRatio: ratio };
}

/**
 * Drop noise lines and TSK's duplicate attribute rows.
 *
 * Never claims completeness: the caller gets `dropped` and `patternsHit` so it can
 * say "已隐藏 N 行噪音" instead of presenting a filtered list as the whole volume.
 */
export function filterNoise(text, { patterns = NOISE_PATTERNS, dedupeFileName = true } = {}) {
  const lines = String(text ?? '').split('\n');
  const kept = [];
  const patternsHit = new Map();
  let dropped = 0;
  let deduped = 0;
  const seen = new Set();

  for (const line of lines) {
    if (line === '' && lines.length > 1) continue;
    let noise = false;
    for (const pattern of patterns) {
      if (pattern.test(line)) {
        noise = true;
        patternsHit.set(String(pattern), (patternsHit.get(String(pattern)) ?? 0) + 1);
        break;
      }
    }
    if (noise) { dropped += 1; continue; }
    if (dedupeFileName) {
      // TSK prints the same entry once per attribute set. The row's identity is
      // everything except the attribute marker, so `4-128-1 (FILE_NAME) Users`
      // collapses onto `4-128-1 Users`, while a different inode keeps its own key.
      // EVERY row is registered, not only the marked ones: the unmarked row often
      // comes second, and keying only the marked rows would let the pair through.
      const key = line.replace(ATTRIBUTE_MARKER_ALL, '').replace(/\s+/g, ' ').trim();
      if (seen.has(key)) { deduped += 1; dropped += 1; continue; }
      seen.add(key);
    }
    kept.push(line);
  }
  return {
    lines: kept,
    kept: kept.length,
    dropped,
    deduped,
    total: lines.length,
    patternsHit: [...patternsHit.entries()].map(([pattern, count]) => ({ pattern, count })),
  };
}

/**
 * Cap a block of text by line count and UTF-8 byte length without splitting a
 * multi-byte sequence (a cut mid-UTF-8 renders as a replacement char and looks
 * like evidence corruption).
 */
export function capText(text, { head = 50, maxBytes = 8192 } = {}) {
  const value = String(text ?? '');
  const lines = value.split('\n');
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(value, 'utf8');
  const lineLimit = Math.max(1, Math.floor(Number(head) || 50));
  const byteLimit = Math.max(256, Math.floor(Number(maxBytes) || 8192));

  const selected = lines.slice(0, lineLimit);
  let out = selected.join('\n');
  let truncated = totalLines > selected.length;

  if (Buffer.byteLength(out, 'utf8') > byteLimit) {
    // Cut on a character boundary: walk down until the encoded form fits.
    const chars = Array.from(out);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (Buffer.byteLength(chars.slice(0, mid).join(''), 'utf8') <= byteLimit - 3) lo = mid;
      else hi = mid - 1;
    }
    out = chars.slice(0, lo).join('') + '…';
    truncated = true;
  }

  return {
    text: out,
    lines: out === '' ? 0 : out.split('\n').length,
    totalLines,
    totalBytes,
    truncated,
    droppedLines: truncated ? totalLines - (out === '' ? 0 : out.split('\n').length) : 0,
  };
}

/**
 * Compare a filename's claimed extension against the bytes it actually starts
 * with. Used by `dfir_source ls --magic` and by the media path so a file named
 * `.xlsx` that is really a PNG is reported as one call, not four failed reads.
 *
 * @returns {{claimed: string, actual: string, mismatch: boolean, hint: string}}
 */
export function sniffExtension(filename, header) {
  const claimed = (String(filename ?? '').toLowerCase().match(/\.([a-z0-9]{1,8})$/) || [])[1] || '';
  const detected = detectMagic(header);
  // The canonical type is `kind` (regf/pe/zip/sqlite/...), NOT `ext`: `ext` is
  // the suggested on-disk extension (a registry hive is written as `.dat`, a PE
  // as `.exe`), so comparing claims against `ext` reported an honest NTUSER.DAT
  // and an honest a.exe as mismatches. `docx` is demoted because an OOXML file
  // is a zip and .xlsx/.pptx/.apk are equally valid names for those bytes.
  const actual = detected.kind === 'text'
    ? 'text'
    : detected.kind === 'docx'
      ? 'zip'
      : detected.kind;
  // Normalise the pairs that mean the same thing, so `.jpg` vs `jpeg` is not a
  // mismatch and `.xlsx` (a zip) is not reported as "claimed xlsx, actual zip".
  const alias = new Map([
    ['jpeg', 'jpg'], ['jpe', 'jpg'], ['jfif', 'jpg'],
    ['xlsx', 'zip'], ['docx', 'zip'], ['pptx', 'zip'], ['odt', 'zip'], ['ods', 'zip'], ['odp', 'zip'],
    ['epub', 'zip'], ['apk', 'zip'], ['jar', 'zip'], ['zip', 'zip'],
    ['exe', 'pe'], ['dll', 'pe'], ['sys', 'pe'], ['scr', 'pe'], ['ocx', 'pe'], ['cpl', 'pe'],
    ['hiv', 'regf'], ['dat', 'regf'],
    ['txt', 'text'], ['csv', 'text'], ['log', 'text'], ['json', 'text'], ['xml', 'text'], ['ini', 'text'],
    ['yaml', 'text'], ['yml', 'text'], ['md', 'text'], ['html', 'text'], ['htm', 'text'], ['ps1', 'text'],
    ['7z', '7z'], ['rar', 'rar'], ['gz', 'gzip'], ['tgz', 'gzip'],
    ['doc', 'ole2'], ['xls', 'ole2'], ['ppt', 'ole2'], ['msg', 'ole2'], ['msi', 'ole2'],
    ['png', 'png'], ['gif', 'gif'], ['bmp', 'bmp'], ['pdf', 'pdf'],
    ['db', 'sqlite'], ['sqlite', 'sqlite'], ['sqlite3', 'sqlite'], ['db3', 'sqlite'],
    ['evtx', 'evtx'], ['evt', 'evtx'],
    ['mp3', 'mp3'], ['ogg', 'ogg'], ['flac', 'flac'],
  ]);
  const normalizedClaim = alias.get(claimed) || claimed;
  // Normalise the MAGIC side too, through the same table: a JPEG's kind is
  // `jpeg` while everyone writes `.jpg`, and comparing a claim against the raw
  // kind alone called an honest photo a mismatch.
  const normalizedActual = alias.get(actual) || actual;
  const mismatch = Boolean(claimed) && normalizedActual !== 'binary' && normalizedClaim !== normalizedActual;
  return { claimed, actual, mismatch, hint: detected.hint || '' };
}

/** Read at most `bytes` bytes from a file handle — enough for every magic above. */
export const MAGIC_PROBE_BYTES = 8;

/** Classic hex + ASCII dump, bounded by `limit` bytes. */export function hexPreview(buf, limit = 512) {
  const bytes = asBuffer(buf).subarray(0, Math.max(1, Math.min(limit, 4096)));
  const rows = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = bytes.subarray(i, i + 16);
    const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    const ascii = [...chunk].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    rows.push(`${i.toString(16).padStart(8, '0')}  ${hex}  |${ascii}|`);
  }
  return rows.join('\n');
}

/**
 * Turn one raw run into the object the tool returns.
 *
 * @param {object} input
 * @param {string} input.toolId
 * @param {string[]} [input.argv]
 * @param {string|Buffer} input.stdout
 * @param {string} [input.stderr]
 * @param {string} [input.artifactPath]  where the caller persisted the full record
 * @param {string} [input.savedPath]     where the caller persisted raw bytes (binary case)
 * @param {number} [input.head]
 * @param {number} [input.maxBytes]
 * @param {boolean} [input.filter]
 * @param {boolean} [input.ok]
 */
export function planOutput({
  toolId = '',
  argv = [],
  stdout = '',
  stderr = '',
  artifactPath = '',
  savedPath = '',
  head = 50,
  maxBytes = 8192,
  filter = true,
  ok = true,
} = {}) {
  const sniff = shouldSniffBinary(toolId, argv);
  const buf = asBuffer(stdout);
  const result = {
    ok,
    artifactPath,
    output: '',
    truncated: false,
    totalBytes: buf.length,
    totalLines: 0,
    shownLines: 0,
    filtered: { dropped: 0, deduped: 0, patternsHit: [] },
    detected: null,
    savedPath: '',
    hexPreview: '',
    notes: [],
  };
  if (stderr && String(stderr).trim()) result.stderr = String(stderr).slice(0, 2000);

  if (sniff) {
    const detected = detectMagic(buf);
    result.detected = detected;
    if (detected.kind === 'text') {
      // `icat` on a text file is still text: cap it, do not hex-dump it.
      const decoded = detected.encoding
        ? new TextDecoder(detected.encoding).decode(buf)
        : buf.toString('utf8');
      const capped = capText(decoded, { head, maxBytes });
      result.output = capped.text;
      result.truncated = capped.truncated;
      result.totalLines = capped.totalLines;
      result.shownLines = capped.lines;
      result.totalBytes = capped.totalBytes;
      return result;
    }
    // Any real container: NEVER hand the body to the model.
    result.hexPreview = hexPreview(buf, 512);
    result.savedPath = savedPath;
    result.output =
      `[拒绝二进制直出] 识别为 ${detected.kind}（${buf.length} 字节）。` +
      `前 512 字节见 hexPreview；完整内容已落盘：${savedPath || '(未落盘：调用方需要保存原始字节)'}。` +
      (detected.hint ? `下一步：${detected.hint}` : '');
    result.truncated = true;
    result.notes.push('二进制内容未进入上下文，避免单步 token 爆炸；请用提示里的专用工具继续。');
    return result;
  }

  let text = buf.toString('utf8');
  if (stderr && !text.trim()) text = String(stderr);
  let filtered = { lines: text.split('\n'), kept: 0, dropped: 0, deduped: 0, total: 0, patternsHit: [] };
  if (filter) {
    filtered = filterNoise(text);
    result.filtered = { dropped: filtered.dropped, deduped: filtered.deduped, patternsHit: filtered.patternsHit };
  }
  const body = filter ? filtered.lines.join('\n') : text;
  const capped = capText(body, { head, maxBytes });
  result.output = capped.text;
  result.truncated = capped.truncated || Boolean(result.filtered.dropped);
  result.totalLines = capped.totalLines;
  result.shownLines = capped.lines;
  result.totalBytes = capped.totalBytes;
  if (result.filtered.dropped) {
    result.notes.push(`已隐藏 ${result.filtered.dropped} 行噪音/重复行（TSK 属性重复 ${result.filtered.deduped} 行）；需要全量用 --no-filter。`);
  }
  if (capped.truncated) {
    result.notes.push(`输出已截断：原 ${capped.totalLines} 行 / ${capped.totalBytes} 字节，这里只显示前 ${capped.lines} 行；完整结果见 ${artifactPath || 'artifacts/exec'}。`);
  }
  return result;
}

/**
 * Strip the runner flags out of a model-supplied argv.
 *
 * Kept separate from exec-guard's safety vetting on purpose: these flags shape
 * OUTPUT ONLY and must never be able to change which program runs or which paths
 * are touched. The remaining argv is what the guard vets.
 */
export function extractOutputOptions(argv = []) {
  const args = (argv || []).map((v) => String(v ?? ''));
  const kept = [];
  const options = { head: 50, maxBytes: 8192, filter: true };
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--no-filter') { options.filter = false; continue; }
    if (token === '--head' || token.startsWith('--head=')) {
      const raw = token.includes('=') ? token.slice(7) : args[++i];
      options.head = parseBounded(raw, '--head', 1, 2000);
      continue;
    }
    if (token === '--max-bytes' || token.startsWith('--max-bytes=')) {
      const raw = token.includes('=') ? token.slice(12) : args[++i];
      options.maxBytes = parseBounded(raw, '--max-bytes', 256, 262144);
      continue;
    }
    kept.push(token);
  }
  return { argv: kept, outputOptions: options };
}

function parseBounded(raw, flag, min, max) {
  const value = Number(String(raw ?? '').trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${flag} 需要 ${min}..${max} 的整数，收到：${String(raw ?? '(空)').slice(0, 40)}`);
  }
  return value;
}
