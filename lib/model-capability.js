/**
 * Model-capability detection for the single `baoandfir` preset.
 *
 * The preset used to be split in two (`-pro` for cloud models, `-lite` for local
 * ones). That split conflated two different things: HOW to organise the work
 * (identical in both) and HOW MUCH TEXT the model can hold (genuinely different).
 * Only the second needs to vary per model, so it is the only thing this module
 * changes.
 *
 * Detection runs at BUILD time (so the emitted preset can carry the answer) and
 * falls back at RUN time (so a profile moved to another machine — or a session
 * switched models — still gets a sensible budget instead of a stale one).
 *
 * Nothing here contacts the network. It reads configuration that is already on
 * disk: API-key env vars, and the well-known local-inference ports. A wrong guess
 * only costs text budget, never correctness, which is why a cheap probe is
 * acceptable here.
 */

import { join } from 'node:path';
import { readFileSync } from 'node:fs';

/** Env vars that mean "a cloud model is configured on this machine". */
const CLOUD_ENV = [
  'DEEPSEEK_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'MOONSHOT_API_KEY',
  'ZHIPU_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'XAI_API_KEY',
];

/** Well-known local inference endpoints. */
const LOCAL_PORTS = [
  [11434, 'ollama'],
  [8000, 'vllm'],
  [1234, 'lm-studio'],
  [8080, 'llama.cpp'],
  [5000, 'text-generation-webui'],
];

/**
 * Text budget per capability class.
 *
 * `output` is the per-call clip used by the tools; `pruner` is the tool-result
 * pruner. A local model on a small context needs both much tighter, otherwise the
 * first few tool results evict the plan.
 */
export const BUDGETS = {
  // Large-context cloud model: keep full evidence snippets, loose pruning.
  online: {
    output: 4000,
    // Per-step execution-state injection budget (see lite-flow.js). Kept well
    // under `output` so the model reads LESS scaffolding than evidence.
    state: 2500,
    pruner: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
  },
  // Local model, moderate context: clip harder, prune earlier.
  local: {
    output: 1600,
    state: 1000,
    pruner: { thresholdChars: 4096, headChars: 2048, tailChars: 512 },
  },
  // Unknown: assume the weaker of the two. Guessing "online" and being wrong
  // overflows the context, which is unrecoverable; guessing "local" only means
  // slightly shorter snippets.
  unknown: {
    output: 1600,
    state: 1000,
    pruner: { thresholdChars: 4096, headChars: 2048, tailChars: 512 },
  },
};

/**
 * Is something on this port an **inference** server?
 *
 * A bare TCP connect only proves *something* listens. Port 8000 is famously
 * shared with TheHive/Cortex (`Integrations API`), MLflow, Django dev servers and
 * countless others — this machine's 8000 answers `/openapi.json` with
 * `{"info":{"title":"Integrations API"}}` and returns 404 for `/v1/models`.
 * Treating that connect() as "a local model is configured" silently halved every
 * tool-output budget (4000 → 1600 chars) on a machine whose real model is a cloud
 * API. So the probe asks the one question that identifies an OpenAI-compatible
 * or Ollama server, and anything else counts as "not inference".
 *
 * Never throws, never hangs: a wrong answer here only costs text budget.
 */
async function probeInferenceEndpoint(port, timeoutMs = 400) {
  for (const path of ['/v1/models', '/api/tags']) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const body = await res.json();
      // OpenAI-compatible: {data:[{id,...}]}. Ollama: {models:[{name,...}]}.
      if (Array.isArray(body?.data) || Array.isArray(body?.models)) return true;
    } catch {
      // connection refused, timeout, non-JSON body: try the next shape
    }
  }
  return false;
}

/** Read `~/.dsh/.../model.json`-style hints if a profile recorded one. */
function profileHint() {
  const candidates = [
    process.env.DSH_MODEL_CLASS || '',
    process.env.BAOANDFIR_MODEL_CLASS || '',
  ].filter(Boolean);
  for (const c of candidates) {
    const v = String(c).toLowerCase();
    if (v.startsWith('online') || v.startsWith('cloud') || v.startsWith('api')) return 'online';
    if (v.startsWith('local') || v.startsWith('offline')) return 'local';
  }
  return '';
}

/**
 * The model id this DSH profile will actually run.
 *
 * This is the most authoritative signal available at build time: a profile that
 * names `deepseek-v4.1-flash` is talking to a cloud API whether or not any
 * `*_API_KEY` env var is exported (this machine keeps its key in the profile
 * patch, not the environment — which is exactly why the env-only probe said
 * "no cloud" and fell through to a port scan).
 *
 * Reads the profile's patch/package config textually; never executes it. Any
 * failure is silent by design: a missing profile only costs a weaker guess.
 */
function profileModelId() {
  const dirs = [
    process.env.DSH_PROFILE_DIR,
    process.env.DSH_HOME && process.env.DSH_PROFILE
      && join(process.env.DSH_HOME, 'profiles', process.env.DSH_PROFILE),
  ].filter(Boolean);
  for (const dir of dirs) {
    for (const rel of ['cordis.patch.yml', 'cordis.yml']) {
      try {
        const text = readFileSync(join(dir, rel), 'utf8');
        // `- id: agent-default-model` followed by `model: <id>`. Also accept the
        // `selectedDefault`/`model:` shapes used by other profile versions.
        const direct = text.match(/agent-default-model[\s\S]{0,400}?\n\s*model:\s*['"]?([A-Za-z0-9._:\/-]+)/);
        if (direct) return direct[1];
        const loose = text.match(/^\s*model:\s*['"]?([A-Za-z0-9._:\/-]+)/m);
        if (loose) return loose[1];
      } catch { /* profile absent or unreadable: try the next candidate */ }
    }
  }
  return '';
}

/**
 * Decide the capability class.
 *
 * @returns {Promise<{class:'online'|'local'|'unknown', reason:string, cloudKeys:string[], localEndpoints:string[]}>}
 */
export async function detectModelCapability() {
  const forced = profileHint();
  const cloudKeys = CLOUD_ENV.filter((k) => Boolean(process.env[k]));

  // Priority (see docs: 05-可行性评审/P0-3及余项):
  //   1. explicit env override           (profileHint)
  //   2. the model id this profile names (most authoritative at build time)
  //   3. cloud API keys in the env       (often absent: keys live in the profile)
  //   4. an endpoint that identifies itself as inference
  //   5. unknown → take the WEAK budget
  if (forced === 'online') return { class: 'online', reason: '环境变量显式指定 online', cloudKeys, localEndpoints: [] };
  if (forced === 'local') return { class: 'local', reason: '环境变量显式指定 local', cloudKeys, localEndpoints: [] };

  const profileModel = profileModelId();
  if (profileModel) {
    const byId = classifyModelId(profileModel, '');
    if (byId) {
      return { class: byId, reason: `profile 配置的模型 ${profileModel} → ${byId}`, cloudKeys, localEndpoints: [], profileModel };
    }
  }

  const localEndpoints = [];
  if (!cloudKeys.length) {
    for (const [port, name] of LOCAL_PORTS) {
      // A listening port is NOT a model. Ask the endpoint to identify itself.
      if (await probeInferenceEndpoint(port)) localEndpoints.push(`${name}:${port}`);
    }
  }

  if (cloudKeys.length) {
    return { class: 'online', reason: `检测到云端 API key：${cloudKeys.join(', ')}`, cloudKeys, localEndpoints };
  }
  if (localEndpoints.length) {
    return { class: 'local', reason: `检测到本地推理端点：${localEndpoints.join(', ')}`, cloudKeys, localEndpoints };
  }
  return {
    class: 'unknown',
    reason: '未检测到云端 key 或本地端点；按较弱能力（local 预算）处理，运行时以实际模型为准',
    cloudKeys,
    localEndpoints,
  };
}

export function budgetFor(modelClass) {
  return BUDGETS[modelClass] || BUDGETS.unknown;
}

/**
 * Runtime fallback: called by the plugin at load time, when the model identity is
 * actually known. Takes a model id string and returns the class.
 *
 * A session may override the build-time answer, so this never returns 'unknown'
 * for a recognisable id — an unrecognised id still lands on the build guess.
 */
export function classifyModelId(modelId, fallback = 'unknown') {
  const m = String(modelId || '').toLowerCase();
  if (!m) return fallback;

  // 1. Explicit local runtime markers.
  if (/(ollama|vllm|llama\.cpp|lm-?studio|text-generation-webui|local|offline|gguf|q4_[kms0]|q5_[kms0]|q8_[kms0]|awq|gptq)/.test(m)) return 'local';

  // 2. Explicit cloud markers win over a parameter count: `deepseek-chat` is a
  //    cloud model even though some cloud ids carry no size at all.
  //
  //    Version numbers may carry DOTS (`deepseek-v4.1-flash`) and vendor
  //    families may carry MINOR versions (`glm-5.3`), so a family name followed
  //    by a bare digit is not enough. `deepseek-v\d` covers v3 / v4 / v4.1.
  //
  //    But a served-locally open-weight model can share the family name
  //    (`deepseek-r1:7b`), and Ollama tags always use `name:tag`. So a trailing
  //    `:` tag disqualifies the cloud match and falls through to rule 3.
  const CLOUD_RE = /(gpt-[345]|o[134](-mini)?\b|claude|gemini|deepseek-(chat|v\d|reasoner|coder|distill)|qwen-(max|plus|turbo)|glm-[\d.]+|kimi|moonshot|ernie|hunyuan|doubao|grok|command-r)/;
  if (CLOUD_RE.test(m) && !/:[a-z0-9._-]+$/.test(m)) return 'online';

  // 3. Open-weight families: if it names one of these AND carries a size, it is
  //    almost certainly served locally. Size may be `7b`, `8b-instruct`,
  //    `14B`, `0.5b`, or a bare `3b`.
  const OPEN_WEIGHT = /(llama|mistral|mixtral|gemma|phi-?\d?|qwen\d*|deepseek-r1|yi-|internlm|baichuan|falcon|vicuna|wizardlm|tinyllama|starcoder|codegemma|codellama)/;
  const SIZE = /\b(\d{1,3}(?:\.\d)?)\s*b\b/;
  if (OPEN_WEIGHT.test(m) && SIZE.test(m)) return 'local';

  // 3b. Families that are local-only by nature and carry no size token: `phi-3-mini`
  //     and `phi-3-medium` never ship as an API, so the name alone is enough.
  if (/(phi-[234]|tinyllama|stablelm|pythia|gpt2|bloom-)/.test(m)) return 'local';

  // 4. Open-weight family without a size still leans local when it carries no
  //    server-side marketing name; leave that to the fallback instead of guessing.
  return fallback;
}

/** One-line summary for the boot log and the preset description. */
export function describeCapability(cap, modelClass = cap.class) {
  const b = budgetFor(modelClass);
  const bits = [`模型档位=${modelClass}`];
  if (cap.cloudKeys?.length) bits.push(`云端key=${cap.cloudKeys.join('/')}`);
  if (cap.localEndpoints?.length) bits.push(`本地端点=${cap.localEndpoints.join('/')}`);
  bits.push(`输出上限=${b.output}字`);
  bits.push(`依据=${cap.reason}`);
  return bits.join(' | ');
}
