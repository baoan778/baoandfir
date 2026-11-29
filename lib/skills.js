/**
 * Bundled skill provider for the forensics mode.
 *
 * Scans `<package>/skills/<name>/SKILL.md` (the same layout the filesystem
 * provider accepts) and registers a `forensics` provider on ctx.skills. The
 * catalog carries only name/description; the body is read on load.
 *
 * Vendor cards are NOT bundled. Commercial product skills (GoldenEyes,
 * BootMagix, Thunder APPAnalysis) are read from whatever the product installed
 * on this machine, through `lib/skill-roots.js`. That keeps the public package
 * free of third-party text (see docs/OPEN-SOURCE.md) while a licensed host
 * still gets the product cards, and the bundled card of the same name always
 * wins so a stale product copy cannot shadow it.
 */

import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { skillRoots } from './skill-roots.js';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKILLS_ROOT = fileURLToPath(new URL('../skills', import.meta.url));
const PROVIDER_NAME = 'forensics';

function parseFrontmatter(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!src.startsWith('---')) return { fm: {}, body: src };
  const end = src.indexOf('\n---', 3);
  if (end === -1) return { fm: {}, body: src };
  const fm = {};
  for (const line of src.slice(3, end).split('\n')) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (m) fm[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return { fm, body: src.slice(end + 4) };
}

const PACKAGE_PREFIX = resolve(PACKAGE_ROOT) + sep;

/** Commercial product skill roots; anything inside this package is scanned separately. */
function vendorRoots() {
  return skillRoots()
    .map((root) => resolve(root))
    .filter((root) => !(root + sep).startsWith(PACKAGE_PREFIX) && root !== resolve(SKILLS_ROOT))
    .filter((root, index, all) => all.indexOf(root) === index);
}

async function scanRoot(root, source, taken) {
  const out = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (taken.has(entry.name)) continue;
    const file = join(root, entry.name, 'SKILL.md');
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    const { fm } = parseFrontmatter(text);
    if (!fm.name || !fm.description) continue;
    if (taken.has(fm.name)) continue;
    taken.add(fm.name);
    out.push({
      name: fm.name,
      description: fm.description,
      whenToUse: fm.whenToUse,
      invocation: { modelInvocable: true, userInvocable: true },
      provider: PROVIDER_NAME,
      source,
      resourceBase: { kind: 'directory', path: dirname(file) },
      rank: 0,
      locator: pathToFileURL(file),
    });
  }
  return out;
}

async function collect() {
  const taken = new Set();
  const bundled = await scanRoot(SKILLS_ROOT, 'bundled', taken);
  const vendor = [];
  for (const root of vendorRoots()) {
    vendor.push(...(await scanRoot(root, 'vendor', taken)));
  }
  return [...bundled, ...vendor];
}

let cache = null;

export function registerSkillProvider(ctx) {
  const provider = {
    name: PROVIDER_NAME,
    list: async () => {
      if (!cache) cache = await collect();
      return cache;
    },
    async get(candidate) {
      const text = await readFile(candidate.locator, 'utf8');
      const { body } = parseFrontmatter(text);
      return {
        name: candidate.name,
        description: candidate.description,
        invocation: candidate.invocation,
        provider: PROVIDER_NAME,
        source: candidate.source ?? 'bundled',
        resourceBase: candidate.resourceBase,
        content: body,
      };
    },
  };
  ctx.skills.registerProvider(() => provider);
}
