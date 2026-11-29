/**
 * Open-source APK / app analysis backend — the substitute for the commercial
 * Honglian Thunder (APPAnalysis) CLI.
 *
 * Why this file exists: `dfir_app` returned one hard answer on a host without
 * the licensed suite — `THUNDER_CLI_MISSING` — and the agent read that as "app
 * analysis is impossible here". The host actually had a complete Android
 * toolchain installed (aapt2, apksigner, jadx, apktool, adb, frida, androguard),
 * just none of it reachable through one entry point. A missing commercial
 * product is a capability GAP with a documented open-source path, not a wall.
 *
 * Scope, stated honestly:
 *   - static metadata / permissions / components / signature: FULLY covered by
 *     aapt2 + apksigner (these are the questions competitions actually ask);
 *   - source: jadx (DEX → Java) and apktool (resources / manifest / smali);
 *   - dynamic / capture / frida: need an authorized device plus the app itself
 *     running — those report what is missing instead of pretending;
 *   - case/evidence management (cid/aid): the vendor suite keeps a case DB.
 *     There is no open-source equivalent, so this backend binds to the DFIR case
 *     directory's artifacts instead and says so.
 *
 * Launch discipline (measured on this host, see the notes on each launcher):
 *   - aapt2 / adb / frida / androguard are native .exe → execFile DIRECTLY.
 *     Routing them through `cmd /c` truncated paths containing spaces.
 *   - jadx / apktool / apksigner are jar-based → `java -jar <jar> …`, which is
 *     immune to both the .bat quoting bug and a missing PATH entry.
 */

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clip, runWindows } from './wsl.js';
import {
  resolveAdb,
  resolveAndroguard,
  resolveAapt2,
  resolveApksigner,
  resolveApktool,
  resolveApktoolJar,
  resolveFrida,
  resolveJadx,
  resolveJadxJar,
  resolveJava,
} from './tool-paths.js';

/** Every executable this backend can use, resolved on THIS host. */
export function apkToolchain({ env = process.env } = {}) {
  const java = resolveJava({ env });
  return {
    java,
    aapt2: resolveAapt2({ env }),
    apksigner: resolveApksigner({ env }),
    jadx: resolveJadx({ env }),
    jadxJar: resolveJadxJar({ env }),
    apktool: resolveApktool({ env }),
    apktoolJar: resolveApktoolJar({ env }),
    adb: resolveAdb({ env }),
    frida: resolveFrida({ env }),
    androguard: resolveAndroguard({ env }),
  };
}

/** Capability groups, so callers can say WHAT is missing instead of "missing". */
export function apkCapabilities(tools = apkToolchain()) {
  const jar = Boolean(tools.java);
  return {
    // aapt2 alone answers package/version/SDK/permissions/components.
    static: Boolean(tools.aapt2 || (jar && tools.androguard)),
    signature: Boolean((jar && tools.apksigner) || tools.androguard || tools.apktoolJar),
    source: Boolean((jar && tools.jadxJar) || tools.jadx),
    unpack: Boolean((jar && tools.apktoolJar) || tools.apktool),
    device: Boolean(tools.adb),
    dynamic: Boolean(tools.adb && tools.frida),
  };
}

/** True when at least the static metadata path works: that is the floor. */
export function apkBackendReady(tools = apkToolchain()) {
  return apkCapabilities(tools).static;
}

function toolReport(tools, caps) {
  const ok = (v) => Boolean(v);
  return {
    java: ok(tools.java),
    aapt2: ok(tools.aapt2),
    apksigner: ok(tools.apksigner),
    jadx: ok(tools.jadxJar || tools.jadx),
    apktool: ok(tools.apktoolJar || tools.apktool),
    adb: ok(tools.adb),
    frida: ok(tools.frida),
    androguard: ok(tools.androguard),
    capabilities: caps,
  };
}

/** `java -jar <jar> …` — the launch path that survives spaces and missing PATH. */
async function runJar(java, jar, args, { timeoutMs = 120000 } = {}) {
  if (!java || !jar) return { ok: false, code: 127, stdout: '', stderr: 'java 或 jar 未找到' };
  return runWindows(java, ['-jar', jar, ...args], { timeoutMs, cwd: dirname(jar) });
}

/** Parse `aapt2 dump badging` into the fields the questions actually ask. */
export function parseBadging(text) {
  const out = {
    packageName: '', versionCode: '', versionName: '', minSdk: '', targetSdk: '', compileSdk: '',
    installLocation: '', permissions: [], features: [], launcherActivities: [], activities: [], services: [],
    receivers: [], providers: [], sdkVersion: '', applicationLabel: '', localizedLabels: [], icon: '', raw: '',
  };
  const perms = new Set();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    // aapt2 prints `label: 'value'` for SDK/location fields but
    // `uses-permission: name='value'` for manifest entries, so try the bare
    // quoted form first and fall back to `name='…'`.
    const kv = (label) => {
      const direct = new RegExp(`^${label}:\\s*'([^']*)'`).exec(t);
      if (direct) return direct[1];
      return /name='([^']*)'/.exec(t)?.[1] ?? '';
    };
    if (t.startsWith('package:')) {
      out.packageName = /name='([^']*)'/.exec(t)?.[1] ?? '';
      out.versionCode = /versionCode='([^']*)'/.exec(t)?.[1] ?? '';
      out.versionName = /versionName='([^']*)'/.exec(t)?.[1] ?? '';
      // compileSdkVersion rides on the package line, NOT on its own line like
      // minSdkVersion/targetSdkVersion. Reading it per-line always yielded ''.
      out.compileSdk = /compileSdkVersion='([^']*)'/.exec(t)?.[1] ?? '';
    } else if (t.startsWith('sdkVersion:')) out.sdkVersion = kv('sdkVersion');
    else if (t.startsWith('minSdkVersion:')) out.minSdk = kv('minSdkVersion');
    else if (t.startsWith('targetSdkVersion:')) out.targetSdk = kv('targetSdkVersion');
    else if (t.startsWith('compileSdkVersion:')) out.compileSdk = kv('compileSdkVersion');
    else if (t.startsWith('install-location:')) out.installLocation = kv('install-location');
    else if (t.startsWith('uses-permission:')) {
      const p = kv('uses-permission');
      if (p) perms.add(p);
    } else if (t.startsWith('uses-feature:')) out.features.push(kv('uses-feature'));
    // The display name is a question competitions ask outright ("这个 App 叫什么"),
    // and it is NOT derivable from the package name. aapt2 prints it as
    // `application-label:'名称'` plus one `application-label-<locale>:'…'` per
    // translated resource, so keep the default and the localised variants apart.
    else if (/^application-label-[A-Za-z-]+:/.test(t)) out.localizedLabels.push({
      locale: /^application-label-([A-Za-z-]+):/.exec(t)[1],
      label: kv(t.slice(0, t.indexOf(':'))),
    });
    else if (t.startsWith('application-label:')) out.applicationLabel = kv('application-label');
    else if (t.startsWith('application:')) {
      // `application: label='…' icon='res/…png'` is the manifest's own default,
      // used when no application-label line is emitted at all.
      if (!out.applicationLabel) out.applicationLabel = /label='([^']*)'/.exec(t)?.[1] ?? '';
      out.icon = /icon='([^']*)'/.exec(t)?.[1] ?? '';
    } else if (t.startsWith('launchable-activity:')) out.launcherActivities.push(/name='([^']*)'/.exec(t)?.[1] ?? '');
    else if (t.startsWith('activity:')) out.activities.push(/name='([^']*)'/.exec(t)?.[1] ?? '');
    else if (t.startsWith('service:')) out.services.push(/name='([^']*)'/.exec(t)?.[1] ?? '');
    else if (t.startsWith('receiver:')) out.receivers.push(/name='([^']*)'/.exec(t)?.[1] ?? '');
    else if (t.startsWith('provider:')) out.providers.push(/name='([^']*)'/.exec(t)?.[1] ?? '');
  }
  out.permissions = [...perms];
  // Most APKs ship one display name for ~90 locales, so keeping every row turns
  // a one-fact answer into a wall of duplicates. Only the locales that differ
  // from the default label carry information (a renamed/retargeted build often
  // shows a different name for one market), so keep those and count the rest.
  const localized = out.localizedLabels.filter((l) => l.label && l.label !== out.applicationLabel);
  out.localizedLabelCount = out.localizedLabels.length;
  out.localizedLabels = localized;
  // The full badging text is long but is the evidence a verifier re-reads, so
  // keep it clipped-in-full rather than dropped.
  out.raw = clip(text, 20000);
  return out;
}

/**
 * Parse `aapt2 dump xmltree --file AndroidManifest.xml` into components.
 *
 * Why badging is not enough: `aapt2 dump badging` prints NO `<activity>`,
 * `<service>`, `<receiver>` or `<provider>` lines at all on current build-tools
 * (only `launchable-activity`), so counting components from badging always
 * returned 0 and read as "the APK declares no components". The xmltree dump
 * carries every element with its `android:name` and `android:exported`, which
 * is also the attribute that decides whether a component is reachable from
 * outside the app — a question competitions ask directly.
 */
export function parseManifestTree(text) {
  const out = { activities: [], services: [], receivers: [], providers: [], application: {}, raw: '' };
  const kinds = { activity: 'activities', 'activity-alias': 'activities', service: 'services', receiver: 'receivers', provider: 'providers' };
  let current = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const el = /^\s*E:\s+([\w-]+)\b/.exec(line);
    if (el) {
      const kind = el[1];
      current = null;
      if (kinds[kind]) {
        current = { kind, name: '', exported: null, permission: '', authorities: '' };
        out[kinds[kind]].push(current);
      } else if (kind === 'application') {
        current = out.application;
      }
      continue;
    }
    if (!current) continue;
    // Attribute lines are namespaced, e.g.
    //   A: http://schemas.android.com/apk/res/android:name(0x01010003)="com.x.Y"
    // A character class like [^:=]* stops at the ':' inside `http://` and then
    // fails to reach the attribute name, which silently dropped every attribute
    // (exportedCount was always 0 and `application` stayed empty). Match the
    // non-space namespace prefix, then the attribute name.
    const attr = /^\s*A:\s+(?:[^\s]+:)?([\w-]+)(?:\(0x[0-9a-fA-F]+\))?=(.*)$/.exec(line);
    if (!attr) continue;
    const [, key, rawValue] = attr;
    const value = (() => {
      const quoted = /^"([\s\S]*?)"(?:\s|$)/.exec(rawValue);
      if (quoted) return quoted[1];
      return String(rawValue).split(/\s+\(Raw:/)[0].trim();
    })();
    if (key === 'name') current.name = value;
    // `android:label` is kept verbatim: it is a literal string on some apps but a
    // resource reference (`@0x7f0e0000`) on most, and resolving that reference is
    // apktool's job. Recording it as-is tells the analyst which of the two they
    // are looking at instead of silently showing an empty name.
    else if (key === 'label') current.label = value;
    else if (key === 'exported') current.exported = /^true$/i.test(value);
    else if (key === 'permission') current.permission = value;
    else if (key === 'authorities') current.authorities = value;
    else if (key === 'debuggable') out.application.debuggable = /^true$/i.test(value);
    else if (key === 'allowBackup') out.application.allowBackup = /^true$/i.test(value);
    else if (key === 'usesCleartextTraffic') out.application.usesCleartextTraffic = /^true$/i.test(value);
    else if (key === 'networkSecurityConfig') out.application.networkSecurityConfig = value;
  }
  out.raw = clip(text, 20000);
  return out;
}

/** Parse `apksigner verify --print-certs` into per-scheme certificate facts. */
export function parseSignature(text) {
  const signers = [];
  let current = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    const start = /^V?([\d.]+)\s+Signer:\s+certificate DN:\s*(.*)$/i.exec(t);
    if (start) {
      current = { scheme: start[1], dn: start[2], sha256: '', sha1: '', md5: '' };
      signers.push(current);
      continue;
    }
    if (!current) continue;
    const digest = /certificate (SHA-256|SHA-1|MD5) digest:\s*([0-9a-f]+)/i.exec(t);
    if (digest) current[digest[1].toLowerCase().replace('-', '')] = digest[2];
  }
  return signers;
}

function apkPathOf(input) {
  const file = String(input.file ?? input.casePath ?? '');
  if (!file) return '';
  return existsSync(file) ? file : '';
}

/** Resolve (and create) the per-task output directory under case artifacts/app. */
async function outputDir(input, suffix) {
  const base = String(input.auditDir ?? '');
  if (!base) return '';
  const dir = join(base, String(input.taskId || `app-${Date.now()}`), suffix);
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * One dispatch point for the open-source backend.
 *
 * Returns the SAME envelope shape as lib/app.js so callers (and the tool's
 * audit artifact) do not need to branch on which backend answered.
 */
export async function runApkBackend(input = {}, { timeoutMs = 120000, env = process.env } = {}) {
  const action = String(input.action ?? 'health');
  const tools = apkToolchain({ env });
  const caps = apkCapabilities(tools);
  const guard = (fn) => (fn ? fn() : Promise.resolve({ ok: false, code: 127, stdout: '', stderr: '未找到' }));

  if (action === 'health') {
    const report = toolReport(tools, caps);
    const ready = caps.static;
    return {
      ok: ready,
      action,
      backend: 'opensource',
      cli: '',
      commands: [],
      data: {
        backend: 'opensource',
        vendorCli: 'missing',
        ready,
        tools: report,
        note: ready
          ? 'APPAnalysis 未安装；已改用本机开源 APK 链（aapt2/apksigner/jadx/apktool/adb）。静态元数据、权限、组件与签名可用。'
          : 'APPAnalysis 未安装，且本机开源 APK 链（aapt2 / jadx / apktool）也不完整：静态分析不可用。',
        limits: [
          '无厂商案件库：cid/aid 不适用，产物写在案件 artifacts/app/ 下，用文件路径引用。',
          '动态/抓包/Frida 需要已授权设备并安装待分析的 APK；未验证不等于不存在。',
        ],
      },
      error: ready ? null : { code: 'APK_BACKEND_UNAVAILABLE', message: '本机缺少 aapt2 或 java+jadx/apktool，开源 APK 静态分析不可用。' },
      output: `开源 APK 后端：static=${caps.static ? 'OK' : '缺失'} signature=${caps.signature ? 'OK' : '缺失'} source=${caps.source ? 'OK' : '缺失'} unpack=${caps.unpack ? 'OK' : '缺失'} device=${caps.device ? 'OK' : '缺失'} dynamic=${caps.dynamic ? 'OK' : '缺失'}`,
    };
  }

  // The opensource backend has no case DB, so case/evidence management cannot
  // be faked: say which vendor verb is unavailable and what to use instead.
  if (action === 'case-list' || action === 'case-current' || action === 'case-open' || action === 'case-create'
    || action === 'evidence-list' || action === 'evidence-add' || action === 'evidence-detail') {
    return {
      ok: false,
      action,
      backend: 'opensource',
      commands: [],
      data: null,
      error: {
        code: 'CASE_DB_NOT_AVAILABLE',
        message: '开源后端没有厂商案件库（cid/aid）。案件与检材用 dfir_open / dfir_source 管理，APK 用文件路径直接分析。',
      },
      output: `开源后端不支持 ${action}：改用 dfir_open 登记检材，再以 file=<APK 路径> 调 static/source/unpack。`,
    };
  }

  const apk = apkPathOf(input);
  const needsApk = ['static', 'source', 'unpack', 'result'].includes(action);
  if (needsApk && !apk) {
    return {
      ok: false,
      action,
      backend: 'opensource',
      commands: [],
      data: null,
      error: {
        code: 'APK_PATH_REQUIRED',
        message: `开源后端按文件路径分析：${action} 需要 file=<存在的 APK 绝对路径>。厂商 cid/aid 不适用。`,
      },
      output: `缺少 APK 路径：file=${String(input.file ?? '') || '(空)'}`,
    };
  }

  if (action === 'static') {
    if (!caps.static) {
      return { ok: false, action, backend: 'opensource', commands: [], data: null, error: { code: 'APK_BACKEND_UNAVAILABLE', message: 'aapt2 与 java+androguard 都不可用。' }, output: '静态分析不可用' };
    }
    const commands = [];
    const parts = [];
    let badging = '';
    if (tools.aapt2) {
      const r = await guard(() => runWindows(tools.aapt2, ['dump', 'badging', apk], { timeoutMs }));
      commands.push([tools.aapt2, 'dump', 'badging', apk]);
      badging = `${r.stdout}\n${r.stderr}`;
      if (!r.ok) parts.push(`aapt2 退出码 ${r.code}：${clip(r.stderr, 300)}`);
    }
    const meta = parseBadging(badging);

    // Components come from the manifest tree, not badging: current aapt2 prints
    // no <activity>/<service> lines in `badging` at all (measured on 37.0), so
    // every component count read from badging was a false zero.
    let tree = { activities: [], services: [], receivers: [], providers: [], application: {}, raw: '' };
    if (tools.aapt2) {
      const r = await guard(() => runWindows(tools.aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk], { timeoutMs }));
      commands.push([tools.aapt2, 'dump', 'xmltree', '--file', 'AndroidManifest.xml', apk]);
      if (r.ok || r.stdout) tree = parseManifestTree(`${r.stdout}\n${r.stderr}`);
      else parts.push(`aapt2 xmltree 失败：${clip(r.stderr, 300)}`);
    }
    const exportedComponents = [...tree.activities, ...tree.services, ...tree.receivers, ...tree.providers]
      .filter((c) => c.exported === true)
      .map((c) => ({ kind: c.kind, name: c.name, permission: c.permission || '' }));

    let signers = [];
    let signatureText = '';
    if (tools.java && tools.apksigner) {
      const r = await runJar(tools.java, tools.apksigner, ['verify', '--print-certs', '--min-sdk-version', String(meta.minSdk || 23), apk], { timeoutMs });
      commands.push([tools.java, '-jar', tools.apksigner, 'verify', '--print-certs', apk]);
      signatureText = `${r.stdout}\n${r.stderr}`;
      signers = parseSignature(signatureText);
    } else if (tools.androguard) {
      // androguard's `sign` prints every certificate in the APK; used when no
      // apksigner jar is installed (build-tools absent).
      const r = await guard(() => runWindows(tools.androguard, ['sign', apk], { timeoutMs }));
      commands.push([tools.androguard, 'sign', apk]);
      signatureText = `${r.stdout}\n${r.stderr}`;
      signers = parseSignature(signatureText);
    }
    return {
      ok: Boolean(meta.packageName),
      action,
      backend: 'opensource',
      cli: tools.aapt2 || '',
      commands,
      data: {
        backend: 'opensource',
        file: apk,
        sha256Hint: '用 dfir_open/dfir_search 记录哈希；本后端不重复计算大文件哈希',
        package: meta.packageName,
        applicationLabel: meta.applicationLabel,
        localizedLabels: meta.localizedLabels,
        localizedLabelCount: meta.localizedLabelCount,
        icon: meta.icon,
        versionCode: meta.versionCode,
        versionName: meta.versionName,
        minSdk: meta.minSdk,
        targetSdk: meta.targetSdk,
        compileSdk: meta.compileSdk,
        installLocation: meta.installLocation,
        permissions: meta.permissions,
        permissionCount: meta.permissions.length,
        features: meta.features,
        launcherActivities: meta.launcherActivities,
        activityCount: tree.activities.length,
        serviceCount: tree.services.length,
        receiverCount: tree.receivers.length,
        providerCount: tree.providers.length,
        activities: tree.activities.slice(0, 300),
        services: tree.services.slice(0, 300),
        receivers: tree.receivers.slice(0, 300),
        providers: tree.providers.slice(0, 300),
        exportedComponents: exportedComponents.slice(0, 300),
        exportedCount: exportedComponents.length,
        application: tree.application,
        signatures: signers,
        badging: meta.raw,
        manifestTree: tree.raw,
        signatureText: clip(signatureText, 6000),
      },
      error: meta.packageName ? null : { code: 'BADGING_EMPTY', message: 'aapt2 未返回 package 行：确认文件是 APK 且未被截断。' },
      output: clip(`aapt2 badging：package=${meta.packageName} label=${meta.applicationLabel || '(未解析)'} ver=${meta.versionName}(${meta.versionCode}) minSdk=${meta.minSdk} targetSdk=${meta.targetSdk} compileSdk=${meta.compileSdk} perms=${meta.permissions.length} act=${tree.activities.length} svc=${tree.services.length} rcv=${tree.receivers.length} prv=${tree.providers.length} exported=${exportedComponents.length} signers=${signers.length}${meta.localizedLabels.length ? `\n本地化名称（与默认不同）：${meta.localizedLabels.map((l) => `${l.locale}=${l.label}`).join(', ')}` : ''}${parts.length ? `\n${parts.join('\n')}` : ''}`, 2000),
    };
  }

  if (action === 'source') {
    if (!caps.source) {
      return { ok: false, action, backend: 'opensource', commands: [], data: null, error: { code: 'APK_BACKEND_UNAVAILABLE', message: 'jadx 未安装：源码反编译不可用。' }, output: 'jadx 不可用' };
    }
    const dir = await outputDir(input, 'jadx');
    if (!dir) {
      return { ok: false, action, backend: 'opensource', commands: [], data: null, error: { code: 'OUTPUT_DIR_REQUIRED', message: '开源后端反编译必须落盘：先 dfir_open 建案件，产物写 artifacts/app/<task>/jadx。' }, output: '缺少 caseDir/artifacts' };
    }
    const args = ['-d', dir, '--no-res', '-q', apk];
    const r = tools.jadxJar
      ? await runJar(tools.java, tools.jadxJar, args, { timeoutMs })
      : await guard(() => runWindows(tools.jadx, args, { timeoutMs }));
    const command = tools.jadxJar ? [tools.java, '-jar', tools.jadxJar, ...args] : [tools.jadx, ...args];
    return {
      ok: r.ok,
      action,
      backend: 'opensource',
      cli: tools.jadxJar || tools.jadx || '',
      commands: [command],
      data: { backend: 'opensource', file: apk, sourceDir: dir, note: 'jadx -d <out> --no-res：只反编译 DEX；资源用 unpack(apktool)。' },
      error: r.ok ? null : { code: 'JADX_FAILED', message: clip(`${r.stderr || r.stdout}`, 800) },
      output: clip(`${r.stderr}\n${r.stdout}`, 2000),
    };
  }

  if (action === 'unpack') {
    if (!caps.unpack) {
      return { ok: false, action, backend: 'opensource', commands: [], data: null, error: { code: 'APK_BACKEND_UNAVAILABLE', message: 'apktool 未安装：资源解包不可用。' }, output: 'apktool 不可用' };
    }
    const dir = await outputDir(input, 'apktool');
    if (!dir) {
      return { ok: false, action, backend: 'opensource', commands: [], data: null, error: { code: 'OUTPUT_DIR_REQUIRED', message: '开源后端解包必须落盘：先 dfir_open 建案件，产物写 artifacts/app/<task>/apktool。' }, output: '缺少 caseDir/artifacts' };
    }
    const args = ['d', '-f', '-o', dir, apk];
    const r = tools.apktoolJar
      ? await runJar(tools.java, tools.apktoolJar, args, { timeoutMs })
      : await guard(() => runWindows(tools.apktool, args, { timeoutMs }));
    const command = tools.apktoolJar ? [tools.java, '-jar', tools.apktoolJar, ...args] : [tools.apktool, ...args];
    return {
      ok: r.ok,
      action,
      backend: 'opensource',
      cli: tools.apktoolJar || tools.apktool || '',
      commands: [command],
      data: { backend: 'opensource', file: apk, unpackDir: dir, manifest: join(dir, 'AndroidManifest.xml'), note: '解包产物含 AndroidManifest.xml 与 res/；smali 在 smali*/ 下。' },
      error: r.ok ? null : { code: 'APKTOOL_FAILED', message: clip(`${r.stderr || r.stdout}`, 800) },
      output: clip(`${r.stderr}\n${r.stdout}`, 2000),
    };
  }

  if (action === 'result') {
    return {
      ok: Boolean(apk),
      action,
      backend: 'opensource',
      commands: [],
      data: { backend: 'opensource', file: apk, note: '开源后端没有 analysis detail：上一轮 static/source/unpack 的返回已写 artifacts/app/<taskId>.json。' },
      output: `开源后端无 cid/aid 结果库；读取 artifacts/app/ 下的同名 JSON。`,
    };
  }

  // dynamic / capture / frida: a device with the app installed is mandatory.
  const deviceOk = caps.device;
  let devices = '';
  if (deviceOk) {
    const r = await guard(() => runWindows(tools.adb, ['devices', '-l'], { timeoutMs: Math.min(timeoutMs, 30000) }));
    devices = clip(`${r.stdout}\n${r.stderr}`, 1200);
  }
  return {
    ok: false,
    action,
    backend: 'opensource',
    commands: deviceOk ? [[tools.adb, 'devices', '-l']] : [],
    data: { backend: 'opensource', adb: Boolean(tools.adb), frida: Boolean(tools.frida), devices: devices || null },
    error: {
      code: deviceOk ? 'DEVICE_BACKEND_UNAVAILABLE' : 'ADB_MISSING',
      message: deviceOk
        ? `${action} 需要已授权设备上安装并运行该 APP，且需要 Frida/抓包通道；开源后端只验证了 adb/frida 是否存在，不会自动启动动态环境。`
        : 'adb 未安装：动态/抓包/Frida 不可用。',
      devices: devices || undefined,
    },
    output: deviceOk ? `adb 可用（设备见 data.devices）；${action} 需人工确认授权与目标进程后再做。` : 'adb 未找到。',
  };
}

/**
 * Actions the open-source chain can answer. dynamic/capture/frida are included
 * on purpose: the backend cannot run them, but it can probe adb/frida and say
 * exactly what is missing, which is a better answer than a blanket refusal.
 * Anything else returns false so the caller reports "needs the vendor suite".
 */
export function apkBackendCovers(action) {
  return [
    'health', 'static', 'source', 'unpack', 'result',
    'dynamic', 'capture', 'frida',
  ].includes(String(action ?? ''));
}
