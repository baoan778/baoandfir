#!/usr/bin/env node
/**
 * 工具面的上下文成本审计。
 *
 *   node tools/schema-cost.mjs          # 每个工具一行，按字符数排序（默认 online 档）
 *   node tools/schema-cost.mjs --local  # 按 local 档注册（只挂核心 13 个）
 *   node tools/schema-cost.mjs --json   # 机器可读
 *
 * 只统计模型真正看得到的字段：DSH 的 `projectToolSchema()` 只下发
 * `name / description / parameters`（见 @deepseek-ai/dsh-tools 的
 * projectToolSchema），`output.schema` 只用于校验与渲染，**不进 prompt**。
 * 所以不要把 output 字数当成上下文成本——早期估算就是这么虚高的。
 *
 * 另外它把 parameters 拆成「散文描述」与「结构 JSON」两半：
 * 前者可以无损压缩，后者（嵌套对象/枚举/required）压缩就要改接口。
 * 判断“值不值得瘦身”看这两个数，而不是总数。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerTools } from '../lib/tools.js';

const jsonOut = process.argv.includes('--json');
const modelClass = process.argv.includes('--local') ? 'local' : 'online';
const root = await mkdtemp(join(tmpdir(), 'dfir-schema-cost-'));
process.env.DFIR_BINDINGS_DIR = join(root, 'bindings');
process.env.DFIR_AUTO_EVOLVE = '0';

const registered = [];
const ctx = {
  tools: {
    guard() { return () => {}; },
    register(definition) { registered.push(definition); return () => {}; },
  },
  get() { return undefined; },
};

try {
  registerTools(ctx, { modelClass, budget: modelClass === 'online' ? { output: 4000, state: 2500 } : { output: 1600, state: 1000 } });

  const prose = (value, out = { chars: 0, count: 0 }) => {
    if (!value || typeof value !== 'object') return out;
    if (typeof value.description === 'string') {
      out.chars += value.description.length;
      out.count += 1;
    }
    for (const v of Object.values(value)) prose(v, out);
    return out;
  };

  const rows = registered.map((definition) => {
    const description = String(definition.description || '');
    // Match the real provider payload exactly: the model gets the projected
    // object, not just the parameter JSON string.
    const modelFacing = JSON.stringify({
      name: definition.name,
      description,
      parameters: definition.parameters || {},
    }).length;
    const p = prose(definition.parameters, { chars: 0, count: 0 });
    return {
      name: definition.name,
      description: description.length,
      modelFacing,
      paramProse: p.chars,
      paramProseCount: p.count,
      structural: modelFacing - description.length - p.chars,
    };
  });
  rows.sort((a, b) => b.modelFacing - a.modelFacing);

  const sum = rows.reduce((acc, row) => ({
    modelFacing: acc.modelFacing + row.modelFacing,
    description: acc.description + row.description,
    paramProse: acc.paramProse + row.paramProse,
    structural: acc.structural + row.structural,
  }), { modelFacing: 0, description: 0, paramProse: 0, structural: 0 });

  if (jsonOut) {
    console.log(JSON.stringify({ tools: rows.length, sum, rows }, null, 2));
  } else {
    console.log(`class=${modelClass} tools=${rows.length}  model-facing=${sum.modelFacing} chars`
      + `  (description=${sum.description}, param-prose=${sum.paramProse}, structural=${sum.structural})`);
    console.log('散文压缩上限 ≈ ' + Math.round(sum.paramProse * 0.5) + ' chars（全部砍半的极端值，结构不变）');
    console.log('');
    for (const row of rows) {
      console.log(`${String(row.modelFacing).padStart(6)}  ${row.name.padEnd(18)}`
        + ` desc=${String(row.description).padStart(5)}`
        + ` prose=${String(row.paramProse).padStart(5)}/${String(row.paramProseCount).padStart(2)}`
        + ` struct=${String(row.structural).padStart(6)}`);
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}