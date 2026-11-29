// 守卫令牌抽取 + 答案 evidenceRefs 继承的确定性测试。
// 夹具是真实事故数据：test/fixtures/step26-args.json（2026-11-29 step 26 被误拦的 pwsh 调用）。
// 跑法：node test/guard-tokens-test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { looksLikeAbsolutePath, inheritAnswerRefs } from '../lib/lite-runtime.js';

const here = dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) { console.log(`PASS  ${name}`); return; }
  failures += 1;
  console.log(`FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
};

// ---- A. 绝对路径令牌抽取（与守卫里的表达式逐字一致）
const args = JSON.parse(readFileSync(join(here, 'fixtures', 'step26-args.json'), 'utf8'));
const command = JSON.stringify(args || {});
const raw = command.replaceAll('\\\\', '\\').match(/[A-Za-z]:[\\/][^\s"'<>|;]+/g) || [];
const filtered = raw.filter(looksLikeAbsolutePath);

check('旧逻辑确实抽出了转义残留 f:\\n（证明夹具覆盖了事故）', raw.includes('f:\\n'), JSON.stringify(raw));
check('修复后不再把转义残留当绝对路径', filtered.length === 0, JSON.stringify(filtered));

check('真路径 D:\\检材 仍被识别', looksLikeAbsolutePath('D:\\检材'));
check('真路径 E:\\baoandfir\\cases 仍被识别', looksLikeAbsolutePath('E:\\baoandfir\\cases'));
check('单字符残根被拒绝', !looksLikeAbsolutePath('f:\\n'));
check('盘符根 C:\\ 不误判', !looksLikeAbsolutePath('C:\\'));

// 正常命令不该被误伤：路径参数必须留下来参与范围校验
const legit = JSON.stringify({ workdir: 'E:\\baoandfir\\cases\\shizhan-20261129\\artifacts', command: 'Get-ChildItem D:\\检材' });
const legitTokens = (legit.replaceAll('\\\\', '\\').match(/[A-Za-z]:[\\/][^\s"'<>|;]+/g) || []).filter(looksLikeAbsolutePath);
check('正常命令的路径仍被抽取', legitTokens.some(t => /^E:\\baoandfir/.test(t)) && legitTokens.some(t => /^D:\\检材/.test(t)), JSON.stringify(legitTokens));

// ---- B. dfir_answer evidenceRefs 继承
check('题目已映射检材 -> 继承题目映射', JSON.stringify(inheritAnswerRefs({ evidenceRefs: ['ev-1'] }, ['ev-1', 'ev-2'])) === '["ev-1"]');
check('全案单检材 -> 直接继承', JSON.stringify(inheritAnswerRefs({}, ['ev-9'])) === '["ev-9"]');
check('题目映射指向已删除检材 -> 回落到单检材', JSON.stringify(inheritAnswerRefs({ evidenceRefs: ['ev-x'] }, ['ev-9'])) === '["ev-9"]');
check('多检材且题目无映射 -> 交回调用方报错', inheritAnswerRefs({}, ['ev-1', 'ev-2']) === null);

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
