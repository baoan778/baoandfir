/**
 * Answer-shape checking (OPT-12).
 *
 * The question text already carries a machine-readable shape hint — every real
 * competition question ends with 【答案格式：…】 (120/120 in the fixture case), and
 * `answer-format.md` records the same thing in prose. Nothing consumed it, so an
 * answer of `12 台` where the platform expects `12`, or a full 32-char hash where
 * it expects the last 6, costs an attempt for a reason that has nothing to do
 * with forensics.
 *
 * Deliberately conservative:
 *   - it never blocks; it returns notes the caller attaches as warnings;
 *   - it only speaks when the hint is unambiguous (a literal example that maps to
 *     a recognisable shape), because a wrong rejection is worse than a missed hint;
 *   - `根据实际值填写` / free-text hints are recognised and skipped.
 *
 * It is a shape check, not a semantic check: "is this the right answer" is the
 * evidence gate's job, not this one's.
 */

const SHAPES = [
  { id: 'hex6-lower', re: /^[0-9a-f]{6}$/, desc: '6 位小写十六进制' },
  { id: 'hex6-upper', re: /^[0-9A-F]{6}$/, desc: '6 位大写十六进制' },
  { id: 'pure-int', re: /^\d+$/, desc: '纯数字（不带单位、不带千分位）' },
  { id: 'decimal', re: /^\d+\.\d+$/, desc: '小数（用点号，不带单位）' },
  { id: 'ipv4', re: /^(?:\d{1,3}\.){3}\d{1,3}$/, desc: 'IPv4 四段点分' },
  { id: 'datetime', re: /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/, desc: '日期 YYYY-MM-DD[ HH:MM:SS]' },
  { id: 'date-compact', re: /^\d{8}$/, desc: '8 位紧凑日期 yyyymmdd' },
  { id: 'url', re: /^https?:\/\/\S+$/i, desc: '完整 URL（含协议）' },
  { id: 'email', re: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, desc: '邮箱地址' },
  { id: 'hostport', re: /^[^\s:]+:\d{1,5}$/, desc: 'host:port' },
  { id: 'mac', re: /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/, desc: 'MAC 小写冒号分隔' },
  { id: 'md5-lower', re: /^[0-9a-f]{32}$/, desc: '完整 MD5（32 位小写）' },
  { id: 'sha1-lower', re: /^[0-9a-f]{40}$/, desc: '完整 SHA1（40 位小写）' },
  { id: 'sha256-lower', re: /^[0-9a-f]{64}$/, desc: '完整 SHA256（64 位小写）' },
];

/** Hints that ask for real-world prose — never guess a shape from these. */
const FREE_TEXT = /根据实际值|实际值填写|按实际|原样|不限格式|见题面/;

/**
 * Derive the expected shape from an answer-format hint.
 * @returns {{id:string, desc:string, example:string}|null}
 */
export function expectedShape(answerFormat) {
  const raw = String(answerFormat ?? '').trim();
  if (!raw) return null;
  if (FREE_TEXT.test(raw)) return null;

  // The literal example is whatever comes before a comma / the parenthetical note.
  // `012345，小写` and `abcdefghij@abcdef.com` both follow this rule.
  const literal = raw.split(/[，,（(]/)[0].trim();
  if (!literal) return null;

  // A pattern like `yyyymmdd` names a format rather than an instance.
  if (/^y{4}m{2}d{2}$/i.test(literal)) return { id: 'date-compact', desc: '8 位紧凑日期 yyyymmdd', example: literal };

  for (const s of SHAPES) {
    if (s.re.test(literal)) return { id: s.id, desc: s.desc, example: literal };
  }
  return null;
}

/**
 * Check an answer against the shape derived from its format hint.
 *
 * @param {{answer:string, answerFormat?:string, submitValue?:string}} input
 * @returns {{ok:boolean, shape:object|null, notes:string[]}}
 *   `ok:false` means "this looks like it will be rejected", never "do not submit".
 */
export function checkAnswerShape({ answer, answerFormat = '', submitValue = '' } = {}) {
  const notes = [];
  const value = String((submitValue || answer) ?? '').trim();
  const shape = expectedShape(answerFormat);

  if (!shape) {
    if (String(answerFormat ?? '').trim() && FREE_TEXT.test(answerFormat)) return { ok: true, shape: null, notes };
    if (!String(answerFormat ?? '').trim()) {
      notes.push('未提供 answerFormat：平台逐字匹配时，大小写/单位/位数任一不同都会判错，建议把题面【答案格式】原样填进 answerFormat。');
    }
    return { ok: true, shape: null, notes };
  }

  if (!value) return { ok: false, shape, notes: ['答案为空'] };

  const matched = SHAPES.find((s) => s.id === shape.id);
  if (matched && matched.re.test(value)) return { ok: true, shape, notes };

  // Not the expected shape: say exactly what was expected and what arrived.
  notes.push(
    `答案形状与题面【答案格式：${String(answerFormat).trim()}】不符：期望 ${shape.desc}` +
      `（示例 ${shape.example}），实际得到 \`${value.length > 40 ? value.slice(0, 40) + '…' : value}\`。` +
      `形状不符通常会被平台直接判错，与证据是否正确无关。`,
  );

  // The two mistakes seen most often in practice, called out by name.
  if (shape.id === 'pure-int' && /^[\d,\s]+$/.test(value) && /\D/.test(value.replace(/[\d,\s]/g, ''))) {
    notes.push('看起来是数字但带了单位或符号（如「12 台」「1,234」）：题面要纯数字就去掉单位和千分位。');
  }
  if (/^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) && ['hex6-lower', 'hex6-upper', 'pure-int'].includes(shape.id)) {
    notes.push('提交的是完整哈希，但题面只要求后 6 位：取末尾 6 个字符，并确认大小写。');
  }
  if (shape.id === 'url' && !/^https?:\/\//i.test(value)) {
    notes.push('题面要完整 URL：补上 http:// 或 https://。');
  }
  if (shape.id === 'mac' && /^[0-9A-F]{2}([:-]?[0-9A-F]{2}){5}$/.test(value)) {
    notes.push('MAC 要求小写冒号分隔：aa:bb:cc:dd:ee:ff。');
  }

  return { ok: false, shape, notes };
}
