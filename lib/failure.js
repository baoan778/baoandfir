/**
 * failure.js — classify a tool failure so the model knows what to DO about it.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every tool failure used to arrive as one undifferentiated Error. A real case
 * showed the cost: `dfir_mount` reported "文件损坏/分段缺失，或 libewf 不支持该
 * EWF 变体" when the actual cause was that the evidence path did not exist in
 * WSL at all. The model then spent steps inspecting EWF segments, trying libewf
 * flags and questioning whether the evidence had been swapped — every direction
 * wrong, and the real fix was a one-line mount.
 *
 * A classification that separates "the environment is wrong" from "the evidence
 * is wrong" is therefore not cosmetic: it is the difference between fixing a
 * mount and re-deriving the case.
 *
 * PRECEDENCE
 * ----------
 * The classes are mutually exclusive and ordered by how much they change the
 * model's next move:
 *
 *   quota       → escalate, do not retry (retrying cannot refill a quota)
 *   environment → stop and fix the environment; do NOT change evidence params
 *   evidence    → the file is there but unusable; change parse path or mark blocked
 *   transient   → retry once
 *   usage       → fix the arguments
 *
 * `environment` must win over `evidence`: an absent path explains every
 * downstream parse failure, so classifying it as "corrupt file" is precisely
 * the mis-attribution above.
 */

export const FAILURE_CLASSES = ['quota', 'environment', 'evidence', 'transient', 'usage'];

/**
 * Signals are matched against the message, never against the tool name alone:
 * the same tool can legitimately produce any of these.
 *
 * ⚠️ Do NOT wrap the Chinese alternatives in `\b`. JavaScript word boundaries
 * are defined on ASCII word characters, so `\b额度\b` never matches "额度不足" —
 * a bug that silently routed every Chinese quota/environment message to the
 * `usage` fallback. Latin alternatives keep `\b` (it prevents `401` matching
 * inside `1401`); the CJK ones are listed as plain substrings.
 */
const RULES = [
  {
    cls: 'quota',
    // Deliberately narrow: "rate limit" alone can also be a local throttle, but
    // the auth/quota family is the one where retrying is pure waste.
    re: /(?:\b(?:quota|insufficient_quota|rate.?limit|429|401|403|unauthori[sz]ed|invalid.?api.?key|authentication)\b|额度|余额不足|欠费|鉴权失败)/i,
    hint: '额度/鉴权问题：重试无用。换 key 或上报，不要反复调用。',
    retry: false,
  },
  {
    cls: 'environment',
    // An absent/unreadable path, a missing binary, or a permission denial. These
    // explain any downstream failure, so they outrank `evidence`.
    //
    // `ETIMEDOUT` is deliberately NOT here even though it is an errno: a timeout
    // is a transient condition (retry once), and listing it in both classes made
    // the first match win, silently turning every timeout into "fix your
    // environment". One errno belongs to exactly one class.
    re: /(?:\b(?:ENOENT|EACCES|EPERM|no such file|not found|command not found|is not recognized|cannot access|permission denied|operation not permitted|No such device|not mounted)\b|不是内部或外部命令|找不到|不存在|无法访问|权限不够|拒绝访问)/i,
    hint: '环境问题，不是检材问题：先修路径/挂载/工具，不要改检材参数、不要怀疑检材。',
    retry: false,
  },
  {
    cls: 'evidence',
    // Present but unusable: a real parse/format failure.
    re: /(?:\b(?:corrupt|invalid (?:file|header|magic)|unsupported|not a valid|bad magic)\b|无法解析|格式不支持|文件损坏|分段缺失|解密失败|密码错误)/i,
    hint: '检材解析失败（文件确实存在）：换解析路径或按 blocked 记录，不要换工具重试同一参数。',
    retry: false,
  },
  {
    cls: 'transient',
    re: /(?:\b(?:ETIMEDOUT|timeout|timed out|ECONNRESET|ECONNREFUSED|EPIPE|temporarily unavailable|resource temporarily)\b|超时|暂时不可用)/i,
    hint: '临时故障：可重试一次；再失败就换路径。',
    retry: true,
  },
];

/**
 * Classify one failure.
 *
 * @param {unknown} error - an Error, a string, or a tool result object.
 * @param {{tool?: string, path?: string}} [meta] - optional context.
 * @returns {{cls: string, hint: string, retry: boolean, message: string, tool?: string}}
 */
export function classifyFailure(error, meta = {}) {
  const message = typeof error === 'string'
    ? error
    : String(error?.message ?? error?.stderr ?? error ?? '');
  for (const rule of RULES) {
    if (rule.re.test(message)) {
      return { cls: rule.cls, hint: rule.hint, retry: rule.retry, message, tool: meta.tool };
    }
  }
  // Argument/shape mistakes and everything unrecognised land here: the model
  // can usually fix those by reading its own call, so they are not "environment".
  return {
    cls: 'usage',
    hint: '按调用参数修正（前置条件/必填项/枚举值），不要重复同一调用。',
    retry: false,
    message,
    tool: meta.tool,
  };
}

/** One-line prefix for a tool result so the class is unmissable. */
export function failureLine(classified) {
  const c = classified || {};
  const tag = { quota: '额度', environment: '环境', evidence: '检材', transient: '临时', usage: '调用' }[c.cls] || '失败';
  return `[${tag}] ${c.hint || ''}`;
}