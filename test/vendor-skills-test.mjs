/**
 * Vendor skill loading: commercial product cards are NOT bundled. They are read
 * from whatever the product installed on this machine (`BAOANDFIR_SKILL_DIRS`
 * override, or the candidate roots in lib/skill-roots.js), and a bundled card
 * with the same name always wins so a stale product copy cannot shadow it.
 *
 * This test builds a synthetic product directory: no commercial suite needed,
 * and it pins the two properties that keep the public package free of vendor
 * text without losing the licensed host's cards.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerSkillProvider } from '../lib/skills.js';

const dir = await mkdtemp(join(tmpdir(), 'dfir-vendor-skills-'));
const vendor = join(dir, 'vendor');
const card = (name, description) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${'正文'.repeat(120)}\n`;

const saved = process.env.BAOANDFIR_SKILL_DIRS;
try {
  await mkdir(join(vendor, 'vendor-only-card'), { recursive: true });
  await writeFile(join(vendor, 'vendor-only-card', 'SKILL.md'), card('vendor-only-card', 'synthetic product route card'));
  // Same name as a bundled card: the bundled one must win.
  await mkdir(join(vendor, 'dfir-triage'), { recursive: true });
  await writeFile(join(vendor, 'dfir-triage', 'SKILL.md'), card('dfir-triage', 'stale product copy that must not shadow the bundle'));

  process.env.BAOANDFIR_SKILL_DIRS = vendor;

  let provider;
  registerSkillProvider({ skills: { registerProvider: (factory) => { provider = factory(); } } });
  assert.ok(provider, 'provider registered');

  const list = await provider.list();
  const product = list.find((c) => c.name === 'vendor-only-card');
  assert.ok(product, 'vendor card from BAOANDFIR_SKILL_DIRS must be registered');
  assert.equal(product.source, 'vendor', 'product cards are marked vendor, not bundled');

  const triage = list.find((c) => c.name === 'dfir-triage');
  assert.equal(triage.source, 'bundled', 'a bundled card must win over a same-named vendor card');

  const definition = await provider.get(product);
  // provider.get 返回的是 frontmatter 之后的正文，description 在 frontmatter 里。
  assert.ok(definition.content.includes('# vendor-only-card'), 'vendor body is readable through provider.get');
  assert.equal(definition.source, 'vendor');
} finally {
  if (saved === undefined) delete process.env.BAOANDFIR_SKILL_DIRS;
  else process.env.BAOANDFIR_SKILL_DIRS = saved;
  await rm(dir, { recursive: true, force: true });
}

console.log('vendor skills OK: product cards load from the install dir, bundled cards keep priority');