/**
 * Resolve where product Skill cards (GES / BootMagix / Thunder) are installed.
 *
 * Why this is not a hardcoded array: the shipped 0.15.0 build pointed at
 * `D:/Forensics/Honglian` only. On a host without the commercial suite every
 * Lite call failed at the first gate with "Required installed Skill missing",
 * which is indistinguishable from a broken install. This module keeps the
 * product contract but makes the roots explicit, overridable and inspectable:
 *
 *   1. BAOANDFIR_SKILL_DIRS  — explicit override, path.delimiter separated.
 *   2. The bundled contracts — `<package>/skills/contracts`, which carry the
 *      documented capability contract plus the honest "commercial suite not
 *      installed" degradation path, so the gate can still be satisfied.
 *   3. The commercial installs — GoldenEyes V4 / BootMagix V4 / APPAnalysis.
 *
 * Order matters: an explicit override wins, and the real commercial card wins
 * over the bundled contract so a licensed host always reads the product text.
 */

import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Overridable roots, highest priority first. */
export function skillRoots({ env = process.env } = {}) {
  const fromEnv = String(env.BAOANDFIR_SKILL_DIRS || '')
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const commercial = [];
  for (const home of [env.GOLDENEYES_HOME, env.GES_HOME]) {
    if (typeof home === 'string' && home.trim() !== '') commercial.push(join(home, 'skills'));
  }
  commercial.push(
    'D:/Forensics/Honglian/GoldenEyesV4/skills',
    'D:/Forensics/Honglian/BootMagixV4/skills',
    'D:/Forensics/Honglian/APPAnalysis/skills',
    'D:/Forensics/Honglian/APPAnalysis/skills/thunder-app-analysis',
    'C:/Program Files/Honglian/GoldenEyesV4/skills',
  );
  return [...new Set([
    ...fromEnv,
    ...commercial,
    join(PACKAGE_ROOT, 'skills'),
    join(PACKAGE_ROOT, 'skills', 'contracts'),
  ])];
}

/** Absolute path of `<root>/<name>/SKILL.md` for the first root that has it. */
export function resolveSkill(name, { env = process.env } = {}) {
  for (const root of skillRoots({ env })) {
    const path = join(root, name, 'SKILL.md');
    if (existsSync(path)) return path;
  }
  return null;
}

/** True when the card came from a real commercial install, not the bundled contract. */
export function isBundledContract(path) {
  return typeof path === 'string' && path.replaceAll('\\', '/').includes('/skills/contracts/');
}

/**
 * Human-readable resolution report for dfir_check / dfir_tools: which roots
 * exist, and which of the required product cards are actually installed.
 */
export function skillRootReport({ env = process.env } = {}) {
  const roots = skillRoots({ env }).map((root) => ({ root, exists: existsSync(root) }));
  const required = ['ges-case-management', 'ges-case-analysis', 'create-vm'];
  return {
    roots,
    required: Object.fromEntries(required.map((name) => {
      const path = resolveSkill(name, { env });
      return [name, path ? { path, bundled: isBundledContract(path) } : { path: null, bundled: false }];
    })),
    override: Boolean(env.BAOANDFIR_SKILL_DIRS),
  };
}
