/**
 * 输出协议守卫（Defect 1）
 *
 * 事故背景：2026-11-29 session-83e10854 step 55，模型把工具调用写成了伪标签
 *   <name="write">
 *   <name="content" string="true">...
 * 且把 `</thinking>` 泄漏进正文。这种消息里没有任何 tool/call，框架按「模型答完了」
 * 处理，turn 以 reason=completed 静默收尾 —— 日志里一条 error 都没有。
 *
 * 本守卫挂在 llm/stream 中间件上：在 finish 到达前累积正文，
 * 命中「伪工具调用标签 / thinking 标记泄漏」时，把 finish 改写成
 *   { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', ... } }
 * 已有的重试策略（profile cordis.patch.yml 的 retryableCodes 含 MALFORMED_RESPONSE）
 * 会按正常退避重发这次请求，失败的那次 attempt 不进入历史。
 */

const MAX_SCAN_CHARS = 400_000;

// <name="write"> / <name='write'> —— 伪工具调用标签
const PSEUDO_TAG = /<\s*name\s*=\s*["'][A-Za-z_][\w.-]{0,63}["']\s*>/i;
// 标签被截断、连 > 都没写出来
const PSEUDO_TAG_OPEN = /<\s*name\s*=\s*["'][A-Za-z_][\w.-]{0,63}["']\s*$/m;
// 参数序列化残留：string="true" / type="object" 这类只有协议层才会出现的属性
const PARAM_ATTR = /\bstring\s*=\s*["']true["']|\btype\s*=\s*["']object["']/i;
// 推理分隔符只应出现在 reasoning 通道，出现在正文即为泄漏
const THINKING_MARK = /<\/?thinking>/i;

/**
 * 判定一次 assistant 输出是否属于协议损坏。
 * @param {string} text 正文（text-delta 累积）
 * @param {string} reasoning 推理（reasoning-delta 累积，仅用于判重）
 * @returns {{reason: string, evidence: string} | null} 命中返回原因，否则 null
 */
export function inspectAssistantOutput(text, reasoning = '') {
  const body = String(text || '');
  const think = String(reasoning || '');
  if (!body) return null;
  const sample = body.length > MAX_SCAN_CHARS ? body.slice(0, MAX_SCAN_CHARS) : body;

  const tag = sample.match(PSEUDO_TAG) || sample.match(PSEUDO_TAG_OPEN);
  const leaked = sample.match(THINKING_MARK);
  const attr = sample.match(PARAM_ATTR);

  // A. 伪工具调用标签：本身已是强信号，再叠一条旁证（参数属性 / thinking 泄漏）才判。
  //    只靠「行首」不够——模型正常引用检材里的 HTML/XML 时也会行首出现 <name="x">。
  if (tag) {
    if (attr || leaked) {
      return {
        reason: 'assistant 输出里出现了伪工具调用标签，框架解析不到任何工具调用',
        evidence: evidenceOf(sample, tag.index),
      };
    }
  }

  // B. thinking 标记进入正文（推理通道分隔符泄漏）
  if (leaked) {
    return {
      reason: 'assistant 正文里出现了 thinking 分隔符，推理内容与答复混写在同一段 text',
      evidence: evidenceOf(sample, leaked.index),
    };
  }

  // C. 标签被截断、只剩参数属性：必须有 name= 残迹才算，避免引用 JSON/XML 时误判
  if (attr && /<\s*name\s*=/i.test(sample) && !think) {
    return {
      reason: 'assistant 输出带有工具参数序列化属性，但没有形成合法工具调用',
      evidence: evidenceOf(sample, attr.index),
    };
  }

  return null;
}

function evidenceOf(text, index = 0) {
  const start = Math.max(0, (index || 0) - 80);
  const snippet = text.slice(start, Math.min(text.length, start + 200)).replace(/\s+/g, ' ');
  return snippet.slice(0, 200);
}

/**
 * llm/stream 中间件：累积正文，finish 时判定，命中则改写成可重试错误。
 */
export async function* outputGuard(options, next) {
  let text = '';
  let reasoning = '';
  for await (const chunk of next()) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
      if (text.length < MAX_SCAN_CHARS) text += chunk.text;
    } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      if (reasoning.length < MAX_SCAN_CHARS) reasoning += chunk.text;
    } else if (chunk?.type === 'finish') {
      const kind = chunk.reason?.kind;
      // 只有「模型自己认为答完了」才需要怀疑：tool-calls / error / max-tokens 都放到原路处理。
      if (kind === 'stop') {
        const hit = inspectAssistantOutput(text, reasoning);
        if (hit) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'MALFORMED_RESPONSE',
                message: `输出协议损坏（${hit.reason}）：${hit.evidence}`,
              },
            },
          };
          return;
        }
      }
      yield chunk;
      return;
    }
    yield chunk;
  }
}

export const name = 'baoandfir/output-guard';
export const inject = [];

export function apply(ctx) {
  if (typeof ctx?.on !== 'function') return;
  ctx.on('llm/stream', (options, next) => {
    // purpose 非空的调用是标题/摘要一类的旁路请求，不参与正文判定。
    if (options?.purpose) return next();
    return outputGuard(options, next);
  }, { global: true });
}
