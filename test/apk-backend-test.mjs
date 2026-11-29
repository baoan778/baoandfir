/** The open-source APK backend: parse functions, capability report, action gate.
 *
 *  The parsers are pinned here because all three of them were wrong in ways that
 *  returned empty results rather than errors — the worst failure mode for a
 *  forensic tool, since an empty list reads as "the field is absent" instead of
 *  "our regex missed".
 */
import assert from 'node:assert/strict';
import { apkToolchain, apkCapabilities, apkBackendReady, parseBadging, parseManifestTree, parseSignature, apkBackendCovers } from '../lib/apk-backend.js';

// --- badging: uses-permission lines carry the name after `name=`, not `label:` --
// aapt2 prints `uses-permission: name='android.permission.INTERNET'`; the first
// parser only matched `label:` and silently reported zero permissions.
const badging = [
  `package: name='com.example.app' versionCode='7' versionName='1.2' platformBuildVersionName='15' platformBuildVersionCode='35' compileSdkVersion='35'`,
  `minSdkVersion:'23'`,
  `targetSdkVersion:'35'`,
  `application-label:'示例应用'`,
  `application-label-en:'Demo App'`,
  `uses-permission: name='android.permission.INTERNET'`,
  `uses-permission: name='android.permission.CAMERA'`,
  `application: label='示例应用' icon='res/mipmap/ic.png'`,
  `launchable-activity: name='com.example.Main'  label='' icon=''`,
].join('\n');
const b = parseBadging(badging);
assert.equal(b.packageName, 'com.example.app');
assert.equal(b.versionCode, '7');
assert.equal(b.versionName, '1.2');
assert.equal(b.minSdk, '23');
assert.equal(b.targetSdk, '35');
// compileSdk rides on the package: line, not its own line; reading it as a
// standalone line left it empty on every real APK.
assert.equal(b.compileSdk, '35');
assert.deepEqual(b.permissions, ['android.permission.INTERNET', 'android.permission.CAMERA']);
assert.deepEqual(b.launcherActivities, ['com.example.Main']);
// Display name is asked outright and is not derivable from the package name.
assert.equal(b.applicationLabel, '示例应用', 'application-label 必须被解析：题面常直接问 App 名称');
// Only locales whose name DIFFERS from the default are kept: shipping the same
// string for 90 locales is one fact, not 90. The count preserves the total.
assert.equal(b.localizedLabels.length, 1, '与默认名相同的本地化条目必须被折叠掉，否则答案被 90 条重复淹掉');
assert.equal(b.localizedLabels[0].locale, 'en');
assert.equal(b.localizedLabels[0].label, 'Demo App');
assert.equal(b.localizedLabelCount, 1, '总数仍要保留，用于说明覆盖了多少语言');
assert.equal(b.icon, 'res/mipmap/ic.png');

// --- xmltree: the namespace URL contains `://`, which broke the attribute regex --
// A pattern like `A: [^:=]*:(\w+)=` stops at the colon inside `http://` and drops
// every attribute, which zeroed both exportedCount and `application`.
const tree = [
  'E: manifest (line=1)',
  '  A: http://schemas.android.com/apk/res/android:versionCode(0x0101021b)=7',
  '  E: application (line=20)',
  '    A: http://schemas.android.com/apk/res/android:label(0x01010001)="Demo" (Raw: "Demo")',
  '    A: http://schemas.android.com/apk/res/android:usesCleartextTraffic(0x010104ec)=true',
  '    E: activity (line=30)',
  '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="com.example.Main" (Raw: "com.example.Main")',
  '      A: http://schemas.android.com/apk/res/android:exported(0x01010010)=true',
  '    E: service (line=50)',
  '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="com.example.Sync" (Raw: "com.example.Sync")',
  '      A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false',
].join('\n');
const m = parseManifestTree(tree);
assert.equal(m.activities.length, 1, 'activity 必须被解析出来');
assert.equal(m.activities[0].name, 'com.example.Main');
assert.equal(m.activities[0].exported, true, 'exported=true 必须留在组件上');
assert.equal(m.services[0].exported, false);
// exportedCount is computed by the caller from these lists (see the `static`
// branch), so assert the filter that produces it rather than a field that
// parseManifestTree deliberately does not own.
const exported = [...m.activities, ...m.services, ...m.receivers, ...m.providers].filter((c) => c.exported === true);
assert.equal(exported.length, 1, '只有 exported=true 的组件算导出组件');
assert.equal(exported[0].name, 'com.example.Main');
assert.equal(m.application.usesCleartextTraffic, true, 'application 属性不能为空');
assert.equal(m.application.label, 'Demo');

// --- signature: build-tools 37 prints `V3.0 Signer: certificate DN: …` ---------
// (not the older `Signer #1 certificate DN:` shape — the parser follows what
// apksigner 37 actually emits, which was confirmed against a real APK.)
const sig = [
  'Verifies',
  'Verified using v3.0 scheme (APK Signature Scheme v3): true',
  'V3.0 Signer: certificate DN: CN=Test, O=Org',
  'V3.0 Signer: certificate SHA-256 digest: 37803c47397861e81ba0447b486a2bdf3e61202c01f178509f88c59b9b98237b',
  'V3.0 Signer: certificate SHA-1 digest: c7fbd347864fa8123416b2a5d9e015f197b346dd',
  'V3.0 Signer: certificate MD5 digest: afd12359955c5e9d3f8fa071eb9a4e87',
].join('\n');
const s = parseSignature(sig);
assert.equal(s.length, 1, 'parseSignature 返回 signer 数组');
assert.equal(s[0].scheme, '3.0');
assert.equal(s[0].dn, 'CN=Test, O=Org');
assert.equal(s[0].sha256.length, 64);

// --- capability report must distinguish "no vendor suite" from "nothing" -----
const tools = apkToolchain({});
const caps = apkCapabilities(tools);
for (const key of ['static', 'signature', 'source', 'unpack', 'device', 'dynamic']) {
  assert.equal(typeof caps[key], 'boolean', `capabilities.${key} 必须是布尔`);
}
// With no toolchain at all, static must be false; capability reporting must be
// a pure function of the toolchain (no hidden host probing), so two calls with
// the same input agree.
assert.deepEqual(apkCapabilities({}), apkCapabilities({}), 'capabilities 必须是纯函数');
assert.equal(apkBackendReady({}), false, '空工具链不能报 ready');
// ready is the STATIC floor, not "any capability": a host with only adb can
// talk to a device but cannot answer the metadata questions dfir_app's static
// action exists for. Asserting ready === (static || signature || …) passed only
// on hosts where every capability happened to agree.
assert.equal(apkBackendReady(tools), caps.static, 'ready 等于 static 这一档，而不是"任一能力为真"');

// Every non-vendor action must be covered, otherwise dfir_app routes to the
// vendor path and reports THUNDER_CLI_MISSING for work the open-source chain does.
for (const action of ['health', 'static', 'source', 'unpack', 'result', 'dynamic', 'capture', 'frida']) {
  assert.ok(apkBackendCovers(action), `${action} 必须由开源链覆盖`);
}

console.log(`apk backend contract passed: static=${caps.static} signature=${caps.signature} source=${caps.source} unpack=${caps.unpack} device=${caps.device}`);
