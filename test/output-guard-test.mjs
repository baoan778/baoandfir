// 输出协议守卫的确定性测试：正样本（真实事故文本）必须命中，正常答复必须放行。
// 跑法：node test/output-guard-test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { inspectAssistantOutput, outputGuard } from '../lib/output-guard.js';

const here = dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) { console.log(`PASS  ${name}`); return; }
  failures += 1;
  console.log(`FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
};

// ---- 1. 真实事故文本（step 55，1833 字符，含 <name="write"> 与 </thinking>）
const broken = readFileSync(join(here, 'fixtures', 'malformed-step55.txt'), 'utf8');
const hit = inspectAssistantOutput(broken);
check('step55 事故文本被判定为协议损坏', Boolean(hit), JSON.stringify(hit));
check('命中原因指向伪工具调用标签', Boolean(hit && /伪工具调用标签|thinking/.test(hit.reason)), hit?.reason);
check('证据片段包含 <name=', Boolean(hit && /<name=/.test(hit.evidence)), hit?.evidence);

// ---- 2. 正常取证答复（含中文、含 <name> 字样但是叙述性引用）不应命中
const normal = [
  'Q1：登录的直播 APP 的 IDX 是 35248617。',
  '依据：data/com.huodong.yanyu/databases/miao.db 的 login 表，idx=35248617，login=1。',
  '附注：检材里有 HTML 片段写着 <name="nickname"> 这类自定义标签，属于应用资源，不是控制流。',
  '下一步：Q2 需要确认等级名称字段。',
].join('\n');
check('正常答复不误判', inspectAssistantOutput(normal) === null, JSON.stringify(inspectAssistantOutput(normal)));

// ---- 3. 只有 thinking 泄漏也应命中
const leak = '结论：答案是 460115143563428。\n</thinking>\n依据：siminfo 表 imsi 列。';
const leakHit = inspectAssistantOutput(leak);
check('thinking 标记泄漏命中', Boolean(leakHit && /thinking/.test(leakHit.reason)), JSON.stringify(leakHit));

// ---- 4. 空正文不命中
check('空正文不命中', inspectAssistantOutput('') === null);

// ---- 4b. 引用检材里的 XML/JSON 时不应误判（行首 <name= 但无协议旁证）
const quotedXml = [
  '检材 shared_prefs 片段如下：',
  '<name="nickname">小新82684</name>',
  '这段是应用自定义标签，不是协议输出。',
].join('\n');
check('引用检材 XML 不误判', inspectAssistantOutput(quotedXml) === null, JSON.stringify(inspectAssistantOutput(quotedXml)));

const schemaTalk = '这个接口的 schema 里 type="object"，字段 name 是字符串。';
check('讨论 schema 不误判', inspectAssistantOutput(schemaTalk) === null, JSON.stringify(inspectAssistantOutput(schemaTalk)));

// ---- 5. 中间件行为：坏文本 → finish 被改写成 MALFORMED_RESPONSE
async function runMiddleware(text) {
  const next = async function* () {
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const out = [];
  for await (const chunk of outputGuard({}, next)) out.push(chunk);
  return out;
}

const brokenOut = await runMiddleware(broken);
const last = brokenOut.at(-1);
check('坏文本的 finish 变成 error finish', last?.type === 'finish' && last.reason.kind === 'error', JSON.stringify(last));
check('错误码是可重试的 MALFORMED_RESPONSE', last?.reason?.failure?.code === 'MALFORMED_RESPONSE', last?.reason?.failure?.code);

const cleanOut = await runMiddleware(normal);
const cleanLast = cleanOut.at(-1);
check('正常文本的 finish 原样放行', cleanLast?.type === 'finish' && cleanLast.reason.kind === 'stop', JSON.stringify(cleanLast));

// ---- 6. 带工具调用的 finish 不干预
async function runToolCalls() {
  const next = async function* () {
    yield { type: 'text-delta', text: '我先跑一次索引' };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  };
  const out = [];
  for await (const chunk of outputGuard({}, next)) out.push(chunk);
  return out.at(-1);
}
const toolLast = await runToolCalls();
check('tool-calls finish 不被改写', toolLast?.reason?.kind === 'tool-calls', JSON.stringify(toolLast));

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
