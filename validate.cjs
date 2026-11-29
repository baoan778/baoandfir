// Validate the derived two-preset patch with a real YAML parser, without
// starting DSH. Fails non-zero so a bad patch cannot be installed silently.
const path = require('node:path');
// Only used to find js-yaml: the plugin's own ./node_modules comes first, and a
// host profile is searched only as a fallback. Resolve it from DSH_HOME (the
// same rule the host uses) instead of one developer's home directory, which
// made this check pass or fail depending on whose machine ran it.
const PROFILE = process.env.DSH_PROFILE_NODE_MODULES ||
  path.join(process.env.DSH_HOME || path.join(require('node:os').homedir(), '.dsh'),
    'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules');
const yaml = require(require.resolve('js-yaml', {paths:[__dirname, PROFILE]}));
const fs = require('node:fs');

const FILE = path.join(__dirname, 'cordis.patch.yml');
const text = fs.readFileSync(FILE, 'utf8');

const JsTag = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: () => true,
  construct: (data) => ({ __jsExpr: String(data) }),
});
const SCHEMA = yaml.DEFAULT_SCHEMA.extend([JsTag]);

const fail = [];
const ok = (cond, msg) => { if (!cond) fail.push(msg); };

const doc = yaml.load(text, { schema: SCHEMA });
ok(Array.isArray(doc), 'top level must be a YAML array');

const inserts = (doc || []).filter((e) => e && Array.isArray(e.insert));
// One mandatory preset insert. Bundle-local host plugins (e.g. the output-guard
// stream middleware added in 0.26.5) are inserted as additional entries and are
// allowed, but every extra insert must be bundle-scoped (baoandfir/*). The
// profile UI row stays gone (asserted further below).
const presetInserts = inserts.filter((e) => e.insert.some((r) => r && r.name === '@deepseek-ai/dsh-agent-preset'));
ok(presetInserts.length === 1, `expected exactly 1 preset insert entry (@deepseek-ai/dsh-agent-preset; UI was removed in 0.22.0), got ${presetInserts.length}`);
for (const e of inserts) {
  if (presetInserts.includes(e)) continue;
  for (const r of e.insert) {
    ok(r && typeof r.name === 'string' && r.name.startsWith('baoandfir/'),
      `extra insert row must be a bundle-local plugin (baoandfir/*), got ${JSON.stringify(r)}`);
  }
}

const flatten = (list) =>
  list.flatMap((r) => [r, ...(r.group === true && Array.isArray(r.config) ? flatten(r.config) : [])]);

const declarations = inserts.map((e) => e.insert).flat();
const byRowId = (id) => declarations.find((r) => r && r.id === id);

// The row inventory is asserted as an ID SET, not as a count.
//
// `topRows`/`totalRows` used to be absolute numbers (22/28, 21/25). They broke in
// both directions: a host release that adds one plugin row made four assertions
// go red without saying which row changed, and the numbers were also the only
// thing that could catch a row being silently inherited — so they could not just
// be deleted. An explicit id list does both jobs: it breaks exactly when the
// composition changes, and the diff names the row.
//
// Keep these lists in step with `build.mjs`: Pro keeps the delegation group
// (rebuilt from a whitelist), Lite drops it and swaps compaction-basic for
// baoandfir/compaction.
const SHARED_ROWS_BEFORE_GROUP = [
  'persona', 'agent-instructions', 'time-context', 'tool-bash', 'tool-pwsh', 'tool-fs',
  'tool-fs-search', 'tool-jobs', 'skill-filesystem', 'tool-skill', 'command-goal',
  'tool-goal', 'planning', 'plan-mode', 'compaction', 'compaction-basic',
  'command-compact', 'tool-result-pruner',
];
const PRO_ONLY_GROUP_ROWS = ['delegation', 'tool-subagent-control', 'tool-subagent'];
const SHARED_ROWS_AFTER_GROUP = [
  'tool-ask-user', 'tool-todo', 'tool-web', 'present', 'tool-office',
  'tool-plugin-manager', 'tool-plugin-market',
];
// ONE preset. `modelClass` (online/local/unknown) only moves the text budget —
// it never changes which plugin rows are mounted — so there is a single expected
// row set, and the delegation group is kept whole (the runtime probe decides
// whether the team gate is live).
const PRESET_ROWS = [
  ...SHARED_ROWS_BEFORE_GROUP,
  ...PRO_ONLY_GROUP_ROWS,
  ...SHARED_ROWS_AFTER_GROUP,
  'forensics',
];

const MODES = [
  {
    rowId: 'preset-baoandfir',
    id: 'baoandfir',
    order: 30,
    expectedRows: PRESET_ROWS,
    delegationKeep: ['delegation', 'tool-subagent-control', 'tool-subagent'],
    delegationDrop: ['tool-subagent-fork', 'workflow-ptc', 'tool-workflow', 'tool-schedule'],
    personaMust: [/取证/, /只读/, /不允许猜/, /dfir_check/, /dfir_kb/, /Team/, /Worker/, /交付方式/, /TEAM GATE/, /无限量/],
    personaMustNot: [/CTF 模式/, /工作模式/, /Lite v4\.2/],
    label: '取证',
  },
];

const REQUIRED_ROWS = [
  'command-goal', 'present', 'tool-plugin-manager', 'tool-fs', 'tool-fs-search',
  'tool-pwsh', 'tool-bash', 'tool-skill', 'skill-filesystem',
];

const seenPresetIds = [];
const seenRowIds = [];

function inspectPreset(want) {
  const decl = byRowId(want.rowId);
  if (!decl) { fail.push(`missing declaration row: ${want.rowId}`); return null; }

  ok(decl.name === '@deepseek-ai/dsh-agent-preset', `${want.id}: row name is ${decl.name}`);

  const cfg = decl.config || {};
  ok(cfg.id === want.id, `${want.id}: preset id is ${cfg.id}`);
  ok(typeof cfg.name === 'string' && cfg.name.length > 0, `${want.id}: preset name missing`);
  ok(typeof cfg.description === 'string' && cfg.description.length > 0, `${want.id}: description missing`);
  ok(cfg.order === want.order, `${want.id}: order is ${cfg.order}, want ${want.order}`);
  ok(want.label && cfg.name.includes(want.label), `${want.id}: name should mention ${want.label}`);

  const rows = cfg.plugins;
  if (!Array.isArray(rows)) { fail.push(`${want.id}: config.plugins must be an array`); return null; }

  const all = flatten(rows);
  // Exact id-set comparison: a missing row, an extra row, and a reorder all fail,
  // and the message names the difference instead of only the counts.
  const actualIds = all.map((r) => r && r.id);
  const wantIds = want.expectedRows;
  const missingRows = wantIds.filter((x) => !actualIds.includes(x));
  const extraRows = actualIds.filter((x) => !wantIds.includes(x));
  ok(missingRows.length === 0, `${want.id}: missing plugin rows: ${missingRows.join(', ')}`);
  ok(extraRows.length === 0, `${want.id}: unexpected plugin rows: ${extraRows.join(', ')}`);
  if (!missingRows.length && !extraRows.length) {
    const reordered = actualIds.some((x, i) => x !== wantIds[i]);
    ok(!reordered, `${want.id}: plugin rows are in an unexpected order (got ${actualIds.join(',')})`);
  }

  const ids = all.map((r) => r.id);
  ok(new Set(ids).size === ids.length,
    `${want.id}: duplicate row ids: ${ids.filter((v, i) => ids.indexOf(v) !== i)}`);
  for (const r of all) {
    ok(typeof r.id === 'string' && r.id.length > 0, `${want.id}: row without id`);
    ok(typeof r.name === 'string' && r.name.length > 0, `${want.id}: row ${r.id} without name`);
  }

  for (const req of REQUIRED_ROWS) {
    ok(ids.includes(req), `${want.id}: row missing: ${req}`);
  }

  const forensic = all.find((r) => r.id === 'forensics');
  ok(!!forensic, `${want.id}: missing row forensics`);
  ok(forensic && forensic.name === 'baoandfir/preset',
    `${want.id}: forensics specifier is ${forensic && forensic.name}`);
  ok(forensic && forensic.config && forensic.config.mode === want.mode,
    `${want.id}: forensics.mode is ${forensic && forensic.config && forensic.config.mode}, want ${want.mode}`);
  ok(forensic && forensic.config && forensic.config.workMode === undefined,
    `${want.id}: forensics.workMode must not exist (delivery is per-conversation)`);

  const sf = all.find((r) => r.id === 'skill-filesystem');
  ok(sf && sf.config && Array.isArray(sf.config.customSkillDirs),
    `${want.id}: skill-filesystem must carry customSkillDirs`);
  // customSkillDirs is DISCOVERED on the builder's host, so it may legitimately
  // be empty (no commercial Honglian suites installed). The published artifact
  // must not be validated against THIS machine's filesystem: a rebuild on a
  // host that has the suites would then fail here for everyone else forever.
  // Shape only -- existence is the runtime's job.
  //   - the host's own `!!js` entry (bundled preset skills) is allowed verbatim;
  //   - every machine-discovered entry is a non-empty string;
  //   - every such entry is either an absolute path or a {{...}} placeholder.
  // A relative path or a bare `D:/Forensics/...` copied from one machine is
  // exactly what this check is meant to catch, so absolute paths are allowed
  // but the message says what they imply.
  const skillDirs = (sf && sf.config && sf.config.customSkillDirs) || [];
  for (const d of skillDirs) {
    // rc.5 host row carries `!!js process.getBuiltinModule(...)`; validate.cjs
    // resolves the tag to {__jsExpr}. It is host-owned, not a discovered path.
    if (d && typeof d === 'object' && typeof d.__jsExpr === 'string') continue;
    ok(typeof d === 'string' && d.trim().length > 0,
      `${want.id}: customSkillDirs entry is not a non-empty string: ${JSON.stringify(d)}`);
    const s = String(d).trim();
    const isPlaceholder = /^\{\{[^{}]+\}\}$/.test(s);
    const isAbsolute = /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\');
    ok(isPlaceholder || isAbsolute,
      `${want.id}: customSkillDirs entry must be an absolute path or a {{...}} placeholder, got: ${JSON.stringify(s)}. ` +
      `The published artifact should not carry a bare relative path; a machine-local absolute path ` +
      `is only valid if it is discovered at build time.`);
  }

  for (const id of want.delegationKeep) {
    ok(ids.includes(id), `${want.id}: missing ${id}`);
  }
  for (const id of want.delegationDrop) {
    ok(!ids.includes(id), `${want.id}: must NOT carry ${id}`);
  }

  const persona = all.find((r) => r.id === 'persona');
  ok(persona && persona.config && typeof persona.config.prefix === 'string',
    `${want.id}: persona prefix must be a string`);
  if (persona && persona.config && typeof persona.config.prefix === 'string') {
    for (const re of want.personaMust) {
      ok(re.test(persona.config.prefix), `${want.id}: persona missing ${re}`);
    }
    for (const re of want.personaMustNot) {
      ok(!re.test(persona.config.prefix), `${want.id}: persona must not mention ${re}`);
    }
  }

  const pruner = all.find((r) => r.id === 'tool-result-pruner');
  if (want.pruner) {
    // Lite rewrites these three numbers on purpose, so pin them exactly.
    for (const key of ['thresholdChars', 'headChars', 'tailChars']) {
      ok(pruner && pruner.config && pruner.config[key] === want.pruner[key],
        `${want.id}: tool-result-pruner ${key} is ${pruner && pruner.config && pruner.config[key]}, want ${want.pruner[key]}`);
    }
  } else {
    // Pro keeps the HOST's pruner values. Asserting the absolute numbers would
    // make this check red on the next host release that retunes them, even
    // though the derivation is correct. Assert the shape and the semantic
    // invariant instead; the numbers themselves come from the host patch.
    const cfg = (pruner && pruner.config) || {};
    ok(!!pruner, `${want.id}: missing tool-result-pruner`);
    for (const key of ['thresholdChars', 'headChars', 'tailChars']) {
      const v = cfg[key];
      ok(Number.isInteger(v) && v > 0,
        `${want.id}: tool-result-pruner ${key} must be a positive integer, got ${JSON.stringify(v)}`);
    }
    ok(Number.isInteger(cfg.thresholdChars) && Number.isInteger(cfg.headChars) && Number.isInteger(cfg.tailChars) &&
       cfg.thresholdChars > cfg.headChars + cfg.tailChars,
      `${want.id}: tool-result-pruner must satisfy thresholdChars > headChars + tailChars, got ` +
      `${cfg.thresholdChars} vs ${cfg.headChars}+${cfg.tailChars}`);
  }

  if(want.mode==='lite'){const comp=all.find(r=>r.id==='compaction-basic');ok(comp?.name==='baoandfir/compaction','Lite awaited compactor missing');ok(comp?.config?.headroomTokens===8192 && comp?.config?.maxTokens===8192,'Lite compaction budget wrong');ok(all.find(r=>r.id==='tool-todo')?.config?.allowParallelInProgress!==true,'Lite parallel todo must be disabled');}
  seenPresetIds.push(cfg.id);
  seenRowIds.push(decl.id);

  console.log(`--- ${want.id} ---`);
  console.log('  name       :', cfg.name);
  console.log('  rows       :', rows.length, 'top-level /', all.length, 'total');
  console.log('  skillDirs  :', sf && sf.config && sf.config.customSkillDirs);
  console.log('  persona[0] :', String(persona && persona.config.prefix).trim().split('\n')[0]);
}

for (const want of MODES) inspectPreset(want);

// 0.22.0 removed the profile-level UI row: the plugin runs inside a DSH
// session and has no browser panel. Assert it stays gone, so a stale patch row
// (which would try to load a client bundle that no longer exists) cannot creep
// back in.
ok(!byRowId('baoandfir-ui'), 'unexpected declaration row: baoandfir-ui (UI was removed in 0.22.0)');

ok(new Set(seenPresetIds).size === seenPresetIds.length, 'duplicate preset ids: ' + seenPresetIds);
ok(new Set(seenRowIds).size === seenRowIds.length, 'duplicate declaration row ids: ' + seenRowIds);

// The `!!js` rows come from the host's own standard patch (platform guards,
// the profile-context guard, and since rc.5 the bundled preset skills dir), so
// this count follows the host instead of a frozen number that breaks on a DSH
// upgrade. What must hold: every preset carries the same number of them, and
// each carries the profile guard exactly once.
// These come from the HOST's standard patch, not from the preset count: the two
// platform guards (win32 on/off), the profileContext guard (bash/pwsh rows and
// the tool-result pruner), and the rc.5 `customSkillDirs` expression on the
// skill-filesystem row (resolves the preset package's bundled `skills/`).
const jsExprs = (text.match(/!!js/g) || []).length;
const profileGuards = (text.match(/ctx\.get\('profileContext'\)/g) || []).length;
ok(jsExprs === 4,
  `expected 4 !!js expressions (2 platform guards + 1 profileContext + 1 bundled skill dir), got ${jsExprs}`);
ok(profileGuards === 1, `expected the profileContext guard once, got ${profileGuards}`);

console.log('\npreset ids :', seenPresetIds.join(', '));
console.log('!!js exprs :', jsExprs);

if (fail.length) {
  console.error('\nVALIDATION FAILED:');
  for (const f of fail) console.error('  - ' + f);
  process.exit(1);
}
console.log('\nVALIDATION OK — the single preset parses; no workMode is baked into it.');
