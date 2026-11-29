/**
 * Resolve external forensic executables instead of hardcoding one install path.
 *
 * History: 0.15.0 pointed at `E:/Tools/取证工具/ForensicDesktop/bin/tools` for
 * 7-Zip and John, and at `D:/Forensics/Honglian/*` for the commercial suite.
 * Those trees only exist on the build machine, so every migrated host failed
 * with "Registered 7-Zip executable missing" or an ENOENT cwd even when the
 * tool was installed normally. A commercial bundle path must never masquerade
 * as a product requirement.
 *
 * Resolution order for every tool:
 *   1. explicit env override (A7Z / SEVEN_ZIP / JOHN_HOME / MEMPROCFS / ...)
 *   2. the legacy commercial bundle path (kept first-class for licensed hosts)
 *   3. well-known per-vendor install locations (incl. this host's layout)
 *   4. the bare command name, relying on PATH
 *
 * A bare name is a legitimate answer: `spawn('7z.exe')` works when it is on
 * PATH. It is therefore returned as a last resort rather than reported missing.
 *
 * Resolvers that model an OPTIONAL capability (memprocfs, sqlcipher, vmrun,
 * bootmagix, thunder) return `null` instead of a bare name, because those are
 * GUIs/CLIs with no PATH presence and a bare name would produce a confusing
 * ENOENT later. Their callers degrade one capability, not the whole call.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';

/** Env-overridable so a host without the bundle can point elsewhere or nowhere. */
export const LEGACY = process.env.BAOANDFIR_LEGACY_TOOLS || 'E:/Tools/取证工具/ForensicDesktop/bin/tools';

/** First candidate that exists on disk, or null. */
function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a bare command name against PATH/PATHEXT into one absolute path.
 *
 * Returning the bare name let `execFile` repeat the search later, in whatever
 * environment the child process inherited, so the path reported by
 * `dfir_tools`/`dfir_check` was not necessarily the path that ran. Resolving
 * once here keeps the decision and the execution identical.
 */
function resolveOnPath(bareName, env = process.env) {
  if (!bareName) return null;
  if (/[\\/]/.test(bareName)) return existsSync(bareName) ? bareName : null;
  const dirs = String(env.PATH ?? env.Path ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const exts = process.platform === 'win32'
    ? String(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const hasKnownExt = exts.some((ext) => bareName.toLowerCase().endsWith(ext.toLowerCase()));
  for (const dir of dirs) {
    const names = hasKnownExt ? [bareName] : [bareName, ...exts.map((ext) => `${bareName}${ext}`)];
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Absolute candidates first; a PATH hit only if nothing resolved. */
function pick(absolute, bareName) {
  return firstExisting(absolute) || resolveOnPath(bareName) || bareName;
}

/** Optional capability: absolute only, null when absent. */
function pickOptional(absolute) {
  return firstExisting(absolute);
}

function distinct(values) {
  return [...new Set(values.filter(Boolean))];
}

/** 7-Zip. `A7Z`/`SEVEN_ZIP` may point at the exe or its install directory. */
export function resolveSevenZip({ env = process.env } = {}) {
  const direct = [env.A7Z, env.SEVEN_ZIP, env.SEVENZIP_EXE].filter(Boolean);
  const homes = [
    env.SEVEN_ZIP_HOME,
    env.ProgramFiles && join(env.ProgramFiles, '7-Zip'),
    env.ProgramW6432 && join(env.ProgramW6432, '7-Zip'),
    'C:/Program Files/7-Zip',
    'C:/Program Files (x86)/7-Zip',
  ].filter(Boolean);
  return pick([
    ...direct,
    ...homes.map((home) => join(home, '7z.exe')),
    join(LEGACY, '7-zip', '7z.exe'),
  ], '7z.exe');
}

/** John the Ripper. `JOHN_HOME` may point at the install or its `run` directory. */
export function resolveJohn({ env = process.env } = {}) {
  const homes = [env.JOHN_HOME, join(LEGACY, 'john')].filter(Boolean);
  return pick([
    env.JOHN,
    env.JOHN_EXE,
    ...homes.flatMap((home) => [join(home, 'john.exe'), join(home, 'run', 'john.exe')]),
    'C:/Users/Public/Tools/john/john-1.9.0-jumbo-1-win64/run/john.exe',
    'C:/Program Files/john/john.exe',
  ].filter(Boolean), 'john.exe');
}

/** The `<ext>2john` extractor that ships beside john.exe. */
export function resolveJohnExtractor(extension, { env = process.env } = {}) {
  const john = resolveJohn({ env });
  const besideJohn = john && /[\\/]/.test(john) ? join(john, '..', `${extension}2john.exe`) : null;
  return pick([
    env.JOHN_EXTRACTOR_DIR && join(env.JOHN_EXTRACTOR_DIR, `${extension}2john.exe`),
    besideJohn,
    join(LEGACY, 'john', `${extension}2john.exe`),
  ].filter(Boolean), `${extension}2john.exe`);
}

export function resolveHashcat({ env = process.env } = {}) {
  return pick([
    env.HASHCAT,
    env.HASHCAT_HOME && join(env.HASHCAT_HOME, 'hashcat.exe'),
    'C:/Users/Public/Tools/hashcat/dist/hashcat-7.1.2/hashcat.exe',
    'C:/Program Files/hashcat/hashcat.exe',
  ].filter(Boolean), 'hashcat.exe');
}

/**
 * Reverse-engineering / triage CLIs that ship as loose trees under a tools
 * directory rather than through an installer.
 *
 * Why these exist: this host had jadx, apktool, yara, FLOSS, UPX, Detect It
 * Easy, radare2, PE-sieve and Ghidra installed under
 * `C:/Users/Public/Tools`, and NONE of them were reachable through
 * `dfir_tools` — they were not in the catalog, so `find` returned nothing and
 * `run` rejected the toolId as unknown. The agent could only reach them by
 * hand-assembling a path, which is exactly the "guessed path" the catalog
 * exists to prevent. A capability the operator already installed must be
 * visible, or the tool report reads as "missing" for something that works.
 *
 * Layout note: jadx/apktool ship a .bat launcher that resolves the jar next to
 * itself; Ghidra ships analyzeHeadless.bat; the rest are plain .exe. All are
 * resolved as OPTIONAL (null when absent) because a partially migrated host
 * must degrade one capability, not throw at import time.
 */
function toolTreeHomes(env, name, extra = []) {
  return distinct([
    env[name + '_HOME'],
    join(LEGACY, name),
    'C:/Users/Public/Tools/' + name,
    'C:/Tools/' + name,
    'C:/Program Files/' + name,
    ...extra,
  ]);
}

/**
 * One level of `dist/` plus one level of version directories, because release
 * archives commonly unpack as `<tool>/dist/<tool>-<ver>/bin/<exe>` (jadx,
 * radare2) or `<tool>/<tool>-<ver>/bin/<exe>` (upx). A single fixed layout
 * guess misses half of them.
 */
function treeCandidates(homes, suffixes) {
  const out = [];
  for (const home of homes) {
    if (/[\\/]$/.test(home) || /\.[a-z]{2,4}$/i.test(home)) out.push(home);
    for (const suffix of suffixes) out.push(join(home, suffix));
    if (!existsSync(home)) continue;
    let entries = [];
    try {
      entries = readdirSync(home, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      continue;
    }
    for (const entry of entries) {
      // `dist` holds another layer of version directories; descend once more.
      if (/^dist$/i.test(entry.name)) {
        try {
          for (const inner of readdirSync(join(home, 'dist'), { withFileTypes: true })) {
            if (!inner.isDirectory()) continue;
            for (const suffix of suffixes) out.push(join(home, 'dist', inner.name, suffix));
          }
        } catch { /* unreadable dist/ is not an error */ }
        continue;
      }
      for (const suffix of suffixes) out.push(join(home, entry.name, suffix));
    }
  }
  return out;
}

/** jadx (DEX → Java). Launcher resolves jadx-<ver>-all.jar beside itself. */
export function resolveJadx({ env = process.env } = {}) {
  return pickOptional(treeCandidates(
    toolTreeHomes(env, 'jadx', ['C:/Program Files/jadx', 'C:/Program Files (x86)/jadx']),
    ['bin/jadx.bat', 'jadx.bat'],
  ));
}

/** apktool (APK unpack/repack). Needs JAVA_HOME or a java on PATH. */
export function resolveApktool({ env = process.env } = {}) {
  return pickOptional(toolTreeHomes(env, 'apktool')
    .flatMap((home) => [
      /.bat$/i.test(home) ? home : null,
      join(home, 'apktool.bat'),
    ]));
}

/**
 * Android SDK root candidates (build-tools + platform-tools live under it).
 *
 * The SDK installer sets no ANDROID_HOME on Windows and adds nothing to PATH,
 * so a host with a fully working `adb`/`aapt2`/`apksigner` reports them as
 * missing unless the default per-user location is walked. That is the same
 * "installed but invisible" bug the tool-tree resolvers above exist to fix.
 */
function androidSdkHomes(env) {
  return distinct([
    env.ANDROID_SDK_ROOT,
    env.ANDROID_HOME,
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Android', 'Sdk'),
    // An SDK root is whatever directory holds `build-tools` / `platform-tools`.
    // Deriving it from PATH (and from portable toolkit layouts) beats listing
    // guessed install locations: on this host `%LOCALAPPDATA%\Android\Sdk` holds
    // only `platform-tools`, while the SDK that actually has aapt2 was unpacked
    // by a portable toolkit under its own `apps/android-sdk`.
    ...sdkHomesFromPath(env),
    ...portableSdkHomes(env),
    'C:/Users/Public/AppData/Local/Android/Sdk',
    'C:/Android/Sdk',
    'C:/Users/Public/Android/Sdk',
  ]);
}

/** SDK roots implied by PATH entries like `<sdk>/platform-tools` or `<sdk>/build-tools/<ver>`. */
function sdkHomesFromPath(env) {
  const dirs = String(env.PATH ?? env.Path ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const out = [];
  for (const dir of dirs) {
    const leaf = basename(dir).toLowerCase();
    if (leaf === 'platform-tools') out.push(dirname(dir));
    // <sdk>/build-tools/<version> → the version dir's parent is build-tools.
    else if (/^\d+(?:[.\-]\d+)*$/.test(leaf) && basename(dirname(dir)).toLowerCase() === 'build-tools') {
      out.push(dirname(dirname(dir)));
    }
  }
  return out;
}

/**
 * Portable toolkits (ctftool and friends) unpack each SDK under
 * `<toolkit>/apps/<name>` and install no ANDROID_HOME. A directory is an SDK
 * root when it contains `build-tools` or `platform-tools`; at most one level of
 * `apps/*` is walked so this stays a cheap existence check, not a disk scan.
 */
function portableSdkHomes(env) {
  const toolkits = distinct([
    env.CTFTOOL_HOME,
    env.CTFTOOL_ROOT,
    'D:/ctftool',
    'C:/ctftool',
    'E:/ctftool',
  ]).filter((p) => p && existsSync(join(p, 'apps')));
  const out = [];
  for (const toolkit of toolkits) {
    let kids = [];
    try {
      kids = readdirSync(join(toolkit, 'apps'), { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      continue;
    }
    for (const kid of kids) {
      const candidate = join(toolkit, 'apps', kid.name);
      if (existsSync(join(candidate, 'build-tools')) || existsSync(join(candidate, 'platform-tools'))) {
        out.push(candidate);
      }
    }
  }
  return out;
}

/** Newest `build-tools/<ver>` directory under the first SDK that has one. */
function newestBuildTools(env) {
  for (const sdk of androidSdkHomes(env)) {
    const root = join(sdk, 'build-tools');
    if (!existsSync(root)) continue;
    let versions = [];
    try {
      versions = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }
    // Version-sort textually but numerically on each dotted field: 37.0 > 9.0.
    versions.sort((a, b) => {
      const pa = a.split(/[.-]/).map((n) => Number(n) || 0);
      const pb = b.split(/[.-]/).map((n) => Number(n) || 0);
      for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
      }
      return 0;
    });
    if (versions.length) return join(root, versions[0]);
  }
  return null;
}

/**
 * Java runtime. `java.exe` must be an ABSOLUTE path: every jar-based tool
 * (jadx, apktool, apksigner) is launched as `java -jar …`, and a bare `java`
 * would let a hijacked PATH pick a different JVM than the one reported.
 */
export function resolveJava({ env = process.env } = {}) {
  const homes = distinct([
    env.JAVA_HOME,
    'C:/Program Files/Microsoft/jdk-21.0.12.101-hotspot',
    'C:/Program Files/Java',
    'C:/Program Files/Eclipse Adoptium',
    'C:/Program Files/Android/Android Studio/jbr',
  ]);
  const direct = [env.JAVA, env.JAVA_EXE].filter(Boolean);
  const candidates = [...direct];
  for (const home of homes) {
    if (!home) continue;
    candidates.push(/\.exe$/i.test(home) ? home : join(home, 'bin', 'java.exe'));
    if (!existsSync(home)) continue;
    try {
      for (const entry of readdirSync(home, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push(join(home, entry.name, 'bin', 'java.exe'));
      }
    } catch { /* unreadable JDK root is not an error */ }
  }
  return pickOptional(candidates) || resolveOnPath('java.exe', env);
}

/** aapt2 (APK manifest / badging / resources). Ships with Android build-tools. */
export function resolveAapt2({ env = process.env } = {}) {
  const direct = [env.AAPT2].filter(Boolean);
  const buildTools = newestBuildTools(env);
  const sdkTree = androidSdkHomes(env).flatMap((sdk) => {
    const root = join(sdk, 'build-tools');
    if (!existsSync(root)) return [];
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(root, e.name, 'aapt2.exe'));
    } catch {
      return [];
    }
  });
  return pickOptional([
    ...direct,
    buildTools && join(buildTools, 'aapt2.exe'),
    ...sdkTree,
  ]) || resolveOnPath('aapt2.exe', env);
}

/**
 * apksigner as a JAR (preferred) plus the .bat launcher.
 *
 * The .bat only works when JAVA_HOME is set in the child environment, and it
 * mangles paths that contain spaces, so callers launch the jar directly via
 * `java -jar`. Both are reported so the caller can choose.
 */
export function resolveApksigner({ env = process.env } = {}) {
  const buildTools = newestBuildTools(env);
  const sdkTree = androidSdkHomes(env).flatMap((sdk) => {
    const root = join(sdk, 'build-tools');
    if (!existsSync(root)) return [];
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .flatMap((e) => [join(root, e.name, 'lib', 'apksigner.jar'), join(root, e.name, 'apksigner.bat')]);
    } catch {
      return [];
    }
  });
  const found = firstExisting([
    env.APKSIGNER_JAR,
    buildTools && join(buildTools, 'lib', 'apksigner.jar'),
    ...sdkTree,
  ]);
  return found || resolveOnPath('apksigner.bat', env);
}

/** adb (Android Debug Bridge) — required for every live-device capability. */
export function resolveAdb({ env = process.env } = {}) {
  const homes = androidSdkHomes(env);
  return pickOptional([
    env.ADB,
    ...homes.map((sdk) => join(sdk, 'platform-tools', 'adb.exe')),
    'C:/Program Files/Android/platform-tools/adb.exe',
  ]) || resolveOnPath('adb.exe', env);
}

/** frida CLI (dynamic instrumentation; needs a rooted/authorized device). */
export function resolveFrida({ env = process.env } = {}) {
  return pickOptional([
    env.FRIDA,
    env.FRIDA_HOME && join(env.FRIDA_HOME, 'frida.exe'),
    'C:/Users/Public/anaconda3/envs/ctf/Scripts/frida.exe',
  ]) || resolveOnPath('frida.exe', env);
}

/** androguard CLI (pure-python APK parsing; signature + analysis fallback). */
export function resolveAndroguard({ env = process.env } = {}) {
  return pickOptional([
    env.ANDROGUARD,
    'C:/Users/Public/anaconda3/envs/ctf/Scripts/androguard.exe',
  ]) || resolveOnPath('androguard.exe', env);
}

/** jadx jar, for direct `java -jar` launches that survive spaces in paths. */
export function resolveJadxJar({ env = process.env } = {}) {
  return pickOptional(treeCandidates(
    toolTreeHomes(env, 'jadx', ['C:/Program Files/jadx', 'C:/Program Files (x86)/jadx']),
    ['lib/jadx-1.5.6-all.jar', 'lib/jadx-all.jar', 'dist/lib/jadx-1.5.6-all.jar'],
  ));
}

/** apktool jar, for direct `java -jar` launches. */
export function resolveApktoolJar({ env = process.env } = {}) {
  return pickOptional(treeCandidates(toolTreeHomes(env, 'apktool'), ['apktool_3.0.3.jar', 'apktool.jar']));
}

/** YARA (rule matching over files and memory dumps). */
export function resolveYara({ env = process.env } = {}) {
  return pickOptional(toolTreeHomes(env, 'yara')
    .flatMap((home) => [
      /.exe$/i.test(home) ? home : null,
      join(home, 'yara64.exe'),
      join(home, 'yara.exe'),
      join(home, 'bin', 'yara64.exe'),
    ]));
}

/** FLOSS (obfuscated string extraction). EXE-only: no rule/compile modes. */
export function resolveFloss({ env = process.env } = {}) {
  return pickOptional(toolTreeHomes(env, 'floss')
    .flatMap((home) => [
      /.exe$/i.test(home) ? home : null,
      join(home, 'floss.exe'),
    ]));
}

/** UPX (packer/unpacker; `-d` is the forensic direction). */
export function resolveUpx({ env = process.env } = {}) {
  return pickOptional(treeCandidates(toolTreeHomes(env, 'upx'), ['upx.exe']));
}

/** Detect It Easy console edition (file type / packer / compiler detect). */
export function resolveDiec({ env = process.env } = {}) {
  const homes = toolTreeHomes(env, 'die');
  // The release archive nests its payload one level deeper (`die/die/`).
  return pickOptional([
    ...homes.flatMap((home) => [
      /.exe$/i.test(home) ? home : null,
      join(home, 'die', 'diec.exe'),
      join(home, 'diec.exe'),
    ]),
  ]);
}

/** radare2 (static RE shell/CLI). `radare2.exe`, not the `r2.bat` wrapper. */
export function resolveRadare2({ env = process.env } = {}) {
  return pickOptional(treeCandidates(toolTreeHomes(env, 'radare2'), ['bin/radare2.exe', 'radare2.exe']));
}

/** PE-sieve (in-memory implant / hooked-module scan of a live process). */
export function resolvePeSieve({ env = process.env } = {}) {
  return pickOptional(toolTreeHomes(env, 'pe-sieve')
    .flatMap((home) => [
      /.exe$/i.test(home) ? home : null,
      join(home, 'pe-sieve64.exe'),
      join(home, 'pe-sieve32.exe'),
    ]));
}

/** Ghidra headless analyzer (decompilation without the GUI). */
export function resolveGhidraHeadless({ env = process.env } = {}) {
  const homes = distinct([
    env.GHIDRA_HOME,
    join(LEGACY, 'ghidra'),
    'C:/Users/Public/Tools/ghidra',
    'C:/Tools/ghidra',
    'C:/Program Files/ghidra',
  ]);
  // Ghidra installs into `ghidra_<ver>_PUBLIC`, so probe one level of version
  // directories as well as a flat home.
  const versioned = homes.flatMap((home) => {
    if (!existsSync(home)) return [];
    try {
      return readdirSync(home, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^ghidra_/i.test(e.name))
        .map((e) => join(home, e.name, 'support', 'analyzeHeadless.bat'));
    } catch {
      return [];
    }
  });
  return pickOptional([
    ...homes.flatMap((home) => [
      /.bat$/i.test(home) ? home : null,
      join(home, 'support', 'analyzeHeadless.bat'),
    ]),
    ...versioned,
  ]);
}

/**
 * MemProcFS (volatile memory). Optional: no PATH presence exists on Windows,
 * so a bare name would only move the failure downstream.
 */
export function resolveMemProcFS({ env = process.env } = {}) {
  const homes = distinct([
    env.MEMPROCFS_HOME,
    env.MEMPROCFS,
    join(LEGACY, 'memprocfs'),
    'C:/Program Files/MemProcFS',
    'C:/Program Files (x86)/MemProcFS',
    'C:/Tools/memprocfs',
    'C:/Users/Public/Tools/memprocfs',
  ]);
  return pickOptional([
    ...homes.flatMap((home) => [
      /.exe$/i.test(home) ? home : null,
      join(home, 'MemProcFS.exe'),
      join(home, 'memprocfs.exe'),
    ]),
    join(LEGACY, 'memprocfs', 'MemProcFS.exe'),
  ]);
}

/**
 * SQLCipher / encrypted-SQLite capable CLI.
 *
 * `node:sqlite` cannot open SQLCipher databases, so dfir_sqlite needs an
 * external binary. On Windows the legacy bundle shipped one; on this host the
 * capable binary lives inside WSL (/usr/bin/sqlcipher) and is discovered
 * through probeWslTools instead of this resolver.
 */
export function resolveSqlcipher({ env = process.env } = {}) {
  return pickOptional([
    env.SQLCIPHER,
    env.SQLCIPHER_EXE,
    env.SQLCIPHER_HOME && join(env.SQLCIPHER_HOME, 'sqlcipher.exe'),
    join(LEGACY, 'PanelForensics', 'lib', 'sqlite3.exe'),
    join(LEGACY, 'sqlcipher', 'sqlcipher.exe'),
    'C:/Program Files/SQLCipher/sqlcipher.exe',
    'C:/Program Files/SQLiteStudio/sqlcipher.exe',
  ]);
}

/** VMware vmrun. Optional: without it the emulation preset degrades to manual. */
export function resolveVmrun({ env = process.env } = {}) {
  const homes = distinct([
    env.VMWARE_HOME,
    'D:/VMware-workstation-17',
    'C:/Program Files (x86)/VMware/VMware Workstation',
    'C:/Program Files/VMware/VMware Workstation',
    'E:/Softeware/ToolSoftware/VMWare',
  ]);
  return pickOptional([
    env.VMRUN,
    env.VMRUN_EXE,
    ...homes.map((home) => (/.exe$/i.test(home) ? home : join(home, 'vmrun.exe'))),
  ]);
}

/**
 * Honglian BootMagix skill CLI. Optional: ships with the commercial VM
 * emulation suite, never on PATH.
 *
 * Returns `{ cli, skillsDir, searched }` so callers can report the real cause
 * ("suite not installed") instead of an ENOENT from a hardcoded cwd.
 */
export function resolveBootmagix({ env = process.env, skill = '' } = {}) {
  const homes = distinct([
    env.BOOTMAGIX_HOME,
    'D:/Forensics/Honglian/BootMagixV4',
    'C:/Program Files/Honglian/BootMagixV4',
    'C:/Program Files (x86)/Honglian/BootMagixV4',
  ]);
  const searched = [];
  for (const home of homes) {
    const skillsDir = join(home, 'skills');
    const targets = skill ? [join(skillsDir, skill)] : [skillsDir];
    for (const target of targets) searched.push(target);
    const cli = join(skillsDir, skill || 'create-vm', 'bootmagix-cli.exe');
    if (existsSync(cli)) {
      return { cli, skillsDir: skill ? join(skillsDir, skill) : skillsDir, home, searched };
    }
  }
  return { cli: null, skillsDir: null, home: null, searched };
}

/**
 * Honglian Thunder / APPAnalysis CLI. Optional.
 * Returns `{ cli, home, searched }`; `cli === null` means the suite is absent.
 */
export function resolveThunderCli({ env = process.env } = {}) {
  const homes = distinct([
    env.APPANALYSIS_HOME,
    'D:/Forensics/Honglian/APPAnalysis',
    'C:/Program Files/Honglian/APPAnalysis',
    'C:/Program Files (x86)/Honglian/APPAnalysis',
  ]);
  const searched = [];
  const direct = [env.THUNDER_APP_CLI].filter(Boolean);
  searched.push(...direct);
  for (const home of homes) {
    const candidates = [
      join(home, 'skills', 'bin', 'thunder-app-cli.exe'),
      join(home, 'skills', 'thunder-app-analysis', 'thunder-app-cli.exe'),
    ];
    searched.push(...candidates);
  }
  const cli = firstExisting([...direct, ...searched.slice(direct.length)]);
  const home = cli ? homes.find((h) => cli.toLowerCase().startsWith(h.toLowerCase())) ?? null : null;
  return { cli, home, searched };
}

/** Honglian GoldenEyes home candidates (the CLI itself is python-based). */
export function gesHomeCandidates({ env = process.env } = {}) {
  return distinct([
    env.GOLDENEYES_HOME,
    env.GES_HOME,
    'D:/Forensics/Honglian/GoldenEyesV4',
    'C:/Program Files/Honglian/GoldenEyesV4',
    'C:/Program Files (x86)/Honglian/GoldenEyesV4',
  ]);
}

/**
 * Read-only tool roots that the Lite guard may exempt from the write ban.
 *
 * Why this exists: lib/lite-runtime.js used to hardcode `E:/Tools` and
 * `C:/Software/scoop` as readable-but-untouchable roots, which is exactly the
 * migration bug this module fixes. The guard now asks for the roots that
 * actually exist on THIS host.
 *
 * Only directories that exist are returned, and they are read-exemptions,
 * never write exemptions.
 */
export function toolRoots({ env = process.env } = {}) {
  const candidates = distinct([
    env.BAOANDFIR_LEGACY_TOOLS,
    LEGACY,
    env.SEVEN_ZIP_HOME,
    'C:/Program Files/7-Zip',
    'C:/Program Files (x86)/7-Zip',
    env.JOHN_HOME,
    'C:/Users/Public/Tools/john',
    'C:/Program Files/john',
    env.HASHCAT_HOME,
    'C:/Users/Public/Tools/hashcat',
    'C:/Program Files/hashcat',
    env.MEMPROCFS_HOME,
    'C:/Program Files/MemProcFS',
    'C:/Tools/memprocfs',
    env.VMWARE_HOME,
    'D:/VMware-workstation-17',
    'C:/Program Files (x86)/VMware/VMware Workstation',
    'C:/Program Files/VMware/VMware Workstation',
    env.GOLDENEYES_HOME,
    env.GES_HOME,
    'D:/Forensics/Honglian/GoldenEyesV4',
    'C:/Program Files/Honglian/GoldenEyesV4',
    env.BOOTMAGIX_HOME,
    'D:/Forensics/Honglian/BootMagixV4',
    'C:/Program Files/Honglian/BootMagixV4',
    env.APPANALYSIS_HOME,
    'D:/Forensics/Honglian/APPAnalysis',
    'C:/Program Files/Honglian/APPAnalysis',
  ]);
  const existing = candidates.filter((dir) => existsSync(dir));
  // Wireshark is also read-only tooling that callers may want to reach.
  for (const dir of ['C:/Program Files/Wireshark', 'C:/Program Files (x86)/Wireshark']) {
    if (existsSync(dir) && !existing.includes(dir)) existing.push(dir);
  }
  return existing;
}

/**
 * Skill directories that ship with the Honglian suites, restricted to the
 * ones that actually exist on THIS host.
 *
 * Why this exists: `build.mjs` used to hardcode three `D:/Forensics/Honglian/*`
 * paths and mount them into both forensics presets. On a machine without the
 * suites that produced three build warnings and a preset pointing at nothing.
 * Callers now mount discovered directories only; an empty result is a normal,
 * reportable state ("no commercial skill packs on this host"), not an error.
 */
export function commercialSkillDirs({ env = process.env } = {}) {
  const roots = distinct([
    ...gesHomeCandidates({ env }),
    env.BOOTMAGIX_HOME,
    'D:/Forensics/Honglian/BootMagixV4',
    'C:/Program Files/Honglian/BootMagixV4',
    env.APPANALYSIS_HOME,
    'D:/Forensics/Honglian/APPAnalysis',
    'C:/Program Files/Honglian/APPAnalysis',
  ]);
  const dirs = [];
  for (const root of roots) {
    const skills = join(root, 'skills');
    if (existsSync(skills) && !dirs.includes(skills)) dirs.push(skills);
  }
  return dirs;
}

/** Directory a tool lives in, for cwd-dependent CLIs (BootMagix needs its skill cwd). */
export function toolHome(executable) {
  if (!executable || !/[\\/]/.test(executable)) return null;
  return dirname(executable);
}

/**
 * Everything dfir_archive / dfir_check needs, as a report instead of a throw:
 * a missing optional tool degrades one capability, not the whole call.
 */
export function archiveToolReport({ env = process.env } = {}) {
  const seven = resolveSevenZip({ env });
  return {
    sevenZip: seven,
    sevenZipAbsolute: Boolean(seven && /[\\/]/.test(seven)),
    john: resolveJohn({ env }),
    zip2john: resolveJohnExtractor('zip', { env }),
    rar2john: resolveJohnExtractor('rar', { env }),
    hashcat: resolveHashcat({ env }),
    legacyRoot: LEGACY,
    legacyRootExists: existsSync(LEGACY),
    envOverrides: Object.fromEntries(
      ['A7Z', 'SEVEN_ZIP', 'SEVEN_ZIP_HOME', 'JOHN', 'JOHN_HOME', 'HASHCAT', 'HASHCAT_HOME']
        .filter((key) => env[key])
        .map((key) => [key, env[key]]),
    ),
  };
}

/**
 * One consolidated optional-tool report for dfir_check / dfir_tools.
 *
 * Every entry carries `searched` so a caller can explain WHY a capability is
 * missing ("commercial suite not installed at ...") instead of reporting a bare
 * false that reads like a bug in the plugin.
 */
export function optionalToolReport({ env = process.env } = {}) {
  const memprocfs = resolveMemProcFS({ env });
  const sqlcipher = resolveSqlcipher({ env });
  const vmrun = resolveVmrun({ env });
  const bootmagixCreate = resolveBootmagix({ env, skill: 'create-vm' });
  const bootmagixClonezilla = resolveBootmagix({ env, skill: 'clonezilla-to-e01' });
  const thunder = resolveThunderCli({ env });
  return {
    memprocfs: { available: Boolean(memprocfs), path: memprocfs, searched: [LEGACY, 'C:/Program Files/MemProcFS'] },
    sqlcipher: { available: Boolean(sqlcipher), path: sqlcipher, searched: [join(LEGACY, 'PanelForensics/lib')] },
    vmrun: { available: Boolean(vmrun), path: vmrun, searched: ['D:/VMware-workstation-17', 'C:/Program Files (x86)/VMware/VMware Workstation'] },
    bootmagixCreate: { available: Boolean(bootmagixCreate.cli), path: bootmagixCreate.cli, searched: bootmagixCreate.searched },
    bootmagixClonezilla: { available: Boolean(bootmagixClonezilla.cli), path: bootmagixClonezilla.cli, searched: bootmagixClonezilla.searched },
    thunder: { available: Boolean(thunder.cli), path: thunder.cli, searched: thunder.searched },
    gesHomes: gesHomeCandidates({ env }),
  };
}
