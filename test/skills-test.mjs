// Skill provider smoke test: every bundled SKILL.md must parse and be loadable.
//   node test/skills-test.mjs
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import { registerSkillProvider } from '../lib/skills.js';
import { ROUTE_TYPES } from '../lib/route.js';

let provider;
const ctx = { skills: { registerProvider: (factory) => { provider = factory(); } } };
registerSkillProvider(ctx);
assert.ok(provider, 'provider registered');

const list = await provider.list();
// 27 个 dfir-* 原生技能（24 原始 + binary-reverse + iot-firmware + session-handoff）。
// 雷电 APPAnalysis 的 7 张产品卡**不入库**（docs/OPEN-SOURCE.md）：本机装了产品时
// 由 provider 从产品目录动态加载，公开仓库/CI 上只有这 27 张。
const CORE_SKILLS = 27;
const THUNDER_SKILLS = [
  'thunder-app-analysis',
  'thunder-app-dynamic-monitor',
  'thunder-app-frida-validation',
  'thunder-app-network-capture',
  'thunder-app-source-reverse',
  'thunder-app-static-analysis',
  'thunder-app-unpack',
];
const names = new Set(list.map((c) => c.name));
const bundled = list.filter((c) => c.source === 'bundled');
assert.ok(bundled.length >= CORE_SKILLS,
  `expected at least ${CORE_SKILLS} bundled skills, got ${bundled.length}`);
const presentThunder = THUNDER_SKILLS.filter((name) => names.has(name));
if (presentThunder.length === 0) {
  console.log('note: no vendor product skills on this host (commercial suite not installed)');
} else {
  assert.equal(presentThunder.length, THUNDER_SKILLS.length,
    `product skills must come as a set, got ${presentThunder.join(', ')}`);
}
// 产品卡正文会引用 ../shared/<file>，缺 shared/ 就等于断链，这里一次断言掉。
for (const skill of presentThunder) {
  const candidate = list.find((c) => c.name === skill);
  const definition = await provider.get(candidate);
  const linked = [...definition.content.matchAll(/\.\.\/shared\/([A-Za-z0-9_-]+\.md)/g)].map((m) => m[1]);
  const dir = candidate.resourceBase.path;
  for (const file of new Set(linked)) {
    const target = `${dir}/../shared/${file}`;
    assert.ok(existsSync(target), `${skill} 引用的共享契约缺失: ${file}`);
  }
}
for (const type of ROUTE_TYPES) {
  assert.ok(names.has(type.techSkill), `route techSkill missing: ${type.techSkill}`);
}
for (const role of ['dfir-role-worker', 'dfir-role-checker', 'dfir-role-lead', 'dfir-role-challenger', 'dfir-role-writer', 'dfir-role-wiki-maintainer', 'dfir-role-skill-proposer']) {
  assert.ok(names.has(role), `role skill missing: ${role}`);
}
for (const candidate of list) {
  assert.ok(candidate.name && candidate.description, `bad candidate: ${JSON.stringify(candidate)}`);
  assert.ok(candidate.resourceBase && candidate.resourceBase.kind === 'directory');
  const definition = await provider.get(candidate);
  assert.ok(definition.content.length > 200, `${candidate.name}: body too short`);
  assert.equal(definition.name, candidate.name);
}

const sorted = [...names].sort();
console.log(`skills (${sorted.length}): ${sorted.join(', ')}`);
console.log('skills test OK');
