#!/usr/bin/env node
/**
 * Gateway capability self-test (5 checks) for OpenAI-compatible endpoints.
 *
 * Why this exists: `lib/model-capability.js` decides the model *tier* from
 * environment/ports, but it does not answer the one question that actually
 * decides whether a small local model can do forensics: **does it support tool
 * calling?** A model can stream fluent Chinese and still ignore `tools`, which
 * shows up only after the agent has burned a turn. Probing the five capabilities
 * up front turns that into a 10-second check.
 *
 * Checks (in order):
 *   1. models     GET  /models                     — address/auth and model ids
 *   2. chat       POST /chat/completions           — plain completion returns text
 *   3. stream     POST /chat/completions stream    — SSE deltas arrive
 *   4. reasoning  same stream request              — reasoning_content present
 *   5. tool       POST /chat/completions + tools   — tool_calls actually returned
 *
 * Exit codes: 0 all five pass · 1 at least one fails · 2 usage error or the
 * gateway is unreachable (nothing was verified — not the same as "passed").
 *
 * This is a developer/ops CLI (`tools/`), not a model-visible `dfir_*` tool, so
 * it adds no schema cost to any preset. See docs/install.md §本地模型.
 */

import { pathToFileURL } from 'node:url';

const DEFAULT_BASE = process.env.DFIR_GATEWAY_BASE || 'http://127.0.0.1:8000/v1';
const DEFAULT_KEY = process.env.DFIR_GATEWAY_KEY || '';
const DEFAULT_MODEL = process.env.DFIR_GATEWAY_MODEL || '';
const DEFAULT_TIMEOUT = Number(process.env.DFIR_GATEWAY_TIMEOUT_MS || 8000);

export function normalizeBase(base) {
  return String(base ?? '').trim().replace(/\/+$/, '');
}

export function joinUrl(base, suffix) {
  return normalizeBase(base) + suffix;
}

/** First message object from a non-streaming completion response. */
export function firstMessage(payload) {
  return payload?.choices?.[0]?.message ?? null;
}

/** Tool calls are the only reliable signal that a gateway honours `tools`. */
export function readToolCalls(payload) {
  const message = firstMessage(payload);
  return Array.isArray(message?.tool_calls) ? message.tool_calls : [];
}

/** Reasoning may be surfaced as reasoning_content (DeepSeek) or reasoning (others). */
export function readReasoning(message) {
  if (!message) return '';
  const value = message.reasoning_content ?? message.reasoning ?? '';
  return typeof value === 'string' ? value : '';
}

/**
 * Parse an SSE body into the pieces we care about. Robust to `data:` without a
 * space, to comment/heartbeat lines, and to the trailing `[DONE]`.
 */
export function parseSse(body) {
  const out = { content: '', reasoning: '', events: 0, done: false, deltas: 0 };
  for (const rawLine of String(body ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') { out.done = true; continue; }
    let payload;
    try { payload = JSON.parse(data); } catch { continue; }
    out.events += 1;
    const delta = payload?.choices?.[0]?.delta ?? {};
    if (typeof delta.content === 'string' && delta.content) { out.content += delta.content; out.deltas += 1; }
    const reasoning = readReasoning(delta);
    if (reasoning) out.reasoning += reasoning;
  }
  return out;
}

function authHeaders(apiKey) {
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

async function withTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function ms(start) { return Math.round(Number(process.hrtime.bigint() - start) / 1e6); }

/** Build the request body shared by every chat check.
 *  Keep it minimal: vLLM / Ollama / LM Studio builds have been observed to 400
 *  on extra fields such as temperature, and a 400 here would be reported as a
 *  capability failure. Only send what the check needs. */
function chatBody(model, extra) {
  return { model, ...extra };
}

export async function diagnoseGateway({ baseURL = DEFAULT_BASE, apiKey = DEFAULT_KEY, model = DEFAULT_MODEL, timeoutMs = DEFAULT_TIMEOUT, fetchImpl = fetch } = {}) {
  const items = [];
  const base = normalizeBase(baseURL);

  // 1) models
  let pickedModel = model;
  {
    const start = process.hrtime.bigint();
    try {
      const res = await withTimeout(fetchImpl, joinUrl(base, '/models'), { headers: authHeaders(apiKey) }, timeoutMs);
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
      const payload = JSON.parse(text);
      const ids = (payload?.data ?? payload?.models ?? []).map((m) => m?.id).filter(Boolean);
      if (!pickedModel && ids.length) pickedModel = ids[0];
      items.push({ id: 'models', label: '模型列表', ok: ids.length > 0, detail: ids.length ? `${ids.length} 个模型，首选 ${pickedModel}` : '接口可达但没有模型 id', ms: ms(start) });
    } catch (error) {
      items.push({ id: 'models', label: '模型列表', ok: false, detail: `不可达或鉴权失败：${error.message}`, ms: ms(start) });
      // Nothing else can be verified without a reachable base URL.
      return { ok: false, reachable: false, baseURL: base, model: pickedModel, items };
    }
  }

  const modelId = pickedModel || 'default';

  // 2) chat
  {
    const start = process.hrtime.bigint();
    try {
      const res = await withTimeout(fetchImpl, joinUrl(base, '/chat/completions'), {
        method: 'POST', headers: authHeaders(apiKey),
        body: JSON.stringify(chatBody(modelId, { messages: [{ role: 'user', content: '只回复两个字：就绪' }], max_tokens: 16, stream: false })),
      }, timeoutMs);
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
      const payload = JSON.parse(text);
      const content = String(firstMessage(payload)?.content ?? '').trim();
      items.push({ id: 'chat', label: '普通对话', ok: content.length > 0, detail: content ? `返回 ${content.length} 字` : '有响应但正文为空', ms: ms(start) });
    } catch (error) {
      items.push({ id: 'chat', label: '普通对话', ok: false, detail: error.message, ms: ms(start) });
    }
  }

  // 3) stream + 4) reasoning share one request. Qwen-family models keep thinking
  // off unless the template kwarg is set, so a cold first probe would report
  // "no reasoning" for a model that actually supports it.
  {
    const start = process.hrtime.bigint();
    const requestStream = async (chatTemplateKwargs) => {
      const extra = {
        messages: [{ role: 'user', content: '用一句话说明什么是只读挂载。' }],
        max_tokens: 64,
        stream: true,
      };
      if (chatTemplateKwargs) extra.chat_template_kwargs = chatTemplateKwargs;
      const res = await withTimeout(fetchImpl, joinUrl(base, '/chat/completions'), {
        method: 'POST', headers: authHeaders(apiKey),
        body: JSON.stringify(chatBody(modelId, extra)),
      }, timeoutMs);
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
      return parseSse(text);
    };

    let sse = null;
    let streamError = '';
    try { sse = await requestStream(null); }
    catch (error) { streamError = error.message; }
    const streamOk = Boolean(sse) && (sse.content.length > 0 || sse.deltas > 0);
    items.push({
      id: 'stream', label: '流式输出', ok: streamOk,
      detail: streamError || (streamOk ? `${sse.events} 个事件 / ${sse.deltas} 段增量 / ${sse.content.length} 字` : '未收到任何增量（网关可能不支持 SSE）'),
      ms: ms(start),
    });

    const reasoningStart = process.hrtime.bigint();
    let reasoning = sse?.reasoning ?? '';
    let thinkingTried = false;
    if (!reasoning && /qwen/i.test(modelId)) {
      thinkingTried = true;
      try {
        const retry = await requestStream({ enable_thinking: true });
        reasoning = retry.reasoning;
      } catch { /* the optional probe must never become a hard failure */ }
    }
    items.push({
      id: 'reasoning', label: '思考流',
      // Absence is not a failure: many models simply do not emit reasoning.
      ok: true, optional: Boolean(reasoning),
      detail: reasoning
        ? `收到 ${reasoning.length} 字 reasoning`
        : (thinkingTried
          ? '已按 Qwen 打开 enable_thinking 仍无 reasoning（可能该模板/网关不支持）'
          : '未收到 reasoning（该模型可能不支持思考流；不影响工具调用）'),
      ms: ms(reasoningStart),
    });
  }

  // 5) tool calling
  {
    const start = process.hrtime.bigint();
    try {
      const res = await withTimeout(fetchImpl, joinUrl(base, '/chat/completions'), {
        method: 'POST', headers: authHeaders(apiKey),
        body: JSON.stringify(chatBody(modelId, {
          messages: [{ role: 'user', content: '请调用 ping_tool，参数 nonce="ok"。' }],
          max_tokens: 64,
          stream: false,
          tools: [{
            type: 'function',
            function: {
              name: 'ping_tool',
              description: '连通性测试工具：原样回传 nonce。',
              parameters: { type: 'object', properties: { nonce: { type: 'string' } }, required: ['nonce'] },
            },
          }],
        })),
      }, timeoutMs);
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
      const payload = JSON.parse(text);
      const calls = readToolCalls(payload);
      const named = calls.map((c) => c?.function?.name).filter(Boolean);
      items.push({
        id: 'tool', label: '工具调用', ok: calls.length > 0,
        detail: calls.length ? `返回 ${calls.length} 个 tool_call（${named.join(', ')}）` : '未返回 tool_calls：该模型不能当取证 agent 用（只能聊天）',
        ms: ms(start),
      });
    } catch (error) {
      items.push({ id: 'tool', label: '工具调用', ok: false, detail: error.message, ms: ms(start) });
    }
  }

  const ok = items.every((item) => item.ok || item.optional);
  return { ok, reachable: true, baseURL: base, model: pickedModel, items };
}

/** Internal assertions for `--self-test`; no network. */
export function selfTest() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`self-test failed: ${msg}`); };
  assert(readToolCalls({ choices: [{ message: { tool_calls: [{ function: { name: 'ping_tool' } }] } }] }).length === 1, 'tool_calls parse');
  assert(readToolCalls({ choices: [{ message: { content: 'hi' } }] }).length === 0, 'no tool_calls');
  assert(readReasoning({ reasoning_content: 'think' }) === 'think', 'reasoning_content');
  assert(readReasoning({ reasoning: 'think2' }) === 'think2', 'reasoning');
  const sse = parseSse('data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: {"choices":[{"delta":{"content":"好","reasoning_content":"想"}}]}\n\ndata: [DONE]\n');
  assert(sse.content === '你好', 'sse content');
  assert(sse.reasoning === '想', 'sse reasoning');
  assert(sse.done === true && sse.events === 2, 'sse events');
  assert(joinUrl('http://x/v1/', '/models') === 'http://x/v1/models', 'joinUrl');
  return true;
}

function parseArgs(argv) {
  const out = { baseURL: DEFAULT_BASE, apiKey: DEFAULT_KEY, model: DEFAULT_MODEL, timeoutMs: DEFAULT_TIMEOUT, json: false, selfTest: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => { i += 1; return argv[i]; };
    if (arg === '--base' || arg === '--base-url') out.baseURL = next();
    else if (arg === '--key' || arg === '--api-key') out.apiKey = next();
    else if (arg === '--model') out.model = next();
    else if (arg === '--timeout' || arg === '--timeout-ms') out.timeoutMs = Number(next());
    else if (arg === '--json') out.json = true;
    else if (arg === '--self-test') out.selfTest = true;
    else if (arg === '-h' || arg === '--help') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return out;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(`用法错误：${error.message}`); process.exit(2); }

  if (opts.help) {
    console.log('用法: node tools/gateway-selftest.mjs [--base URL] [--key KEY] [--model ID] [--timeout MS] [--json] [--self-test]');
    console.log('  5 项自检：models / chat / stream / reasoning / tool；reasoning 缺省不算失败。');
    console.log('  退出码：0 全部通过 · 1 有失败 · 2 用法错或网关不可达。');
    return;
  }
  if (opts.selfTest) { selfTest(); console.log('self-test OK'); return; }

  const result = await diagnoseGateway(opts);
  if (opts.json) { console.log(JSON.stringify(result, null, 2)); }
  else {
    console.log(`网关：${result.baseURL}  模型：${result.model || '(未取到)'}`);
    for (const item of result.items) {
      const mark = item.ok ? '✓' : (item.optional ? '○' : '×');
      console.log(`  ${mark} ${item.label.padEnd(6, '　')} ${item.detail} (${item.ms} ms)`);
    }
    console.log(result.ok ? '结论：五项可用，可当取证 agent 使用。' : '结论：存在失败项，见上。');
  }

  if (!result.reachable) process.exit(2);
  process.exit(result.ok ? 0 : 1);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => { console.error(error?.stack || String(error)); process.exit(2); });
}
