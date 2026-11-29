#!/usr/bin/env node
/**
 * Regenerate resources/local-tools.catalog.json, local-tool-files.json and
 * local-environments.json from THIS host.
 *
 * Why this exists: the shipped 0.15.0 resources were captured on the build
 * machine (E:/Tools/取证工具, WSL distro "Arch", VMware at E:/Softeware). After
 * migrating the bundle those files were worse than useless — the catalog listed
 * every tool against a path that no longer exists, and local-environments.json
 * advertised an Arch distro this machine does not have.
 *
 * The catalog is capability-shaped, not "everything under a tool directory":
 * each entry names a real DFIR job, the surface it runs on (windows | wsl) and
 * how it was verified. Paths are resolved through lib/tool-paths.js, so the
 * next migration only needs a re-run, not a hand edit.
 *
 * Usage: node tools/build-resources.mjs [--check]
 *   --check  exit 1 when the generated content differs from what is on disk
 */

import { existsSync, readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { probeWslTools, probeWsl, resolveWslDistro } from '../lib/wsl.js';
import { probeTshark, probeCapinfos } from '../lib/pcap.js';
import {
  resolveSevenZip,
  resolveJohn,
  resolveJohnExtractor,
  resolveHashcat,
  resolveMemProcFS,
  resolveVmrun,
  resolveJadx,
  resolveApktool,
  resolveJadxJar,
  resolveApktoolJar,
  resolveJava,
  resolveAapt2,
  resolveApksigner,
  resolveAdb,
  resolveFrida,
  resolveAndroguard,
  resolveYara,
  resolveFloss,
  resolveUpx,
  resolveDiec,
  resolveRadare2,
  resolvePeSieve,
  resolveGhidraHeadless,
  // Still needed by environments(): a licensed host must keep reporting its
  // commercial installs even though the catalog no longer advertises them.
  resolveBootmagix,
  resolveThunderCli,
  gesHomeCandidates,
  toolRoots,
} from '../lib/tool-paths.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RES = join(ROOT, 'resources');
const CHECK = process.argv.includes('--check');

/** Hard caps so a workstation with a huge tool tree cannot bloat the bundle. */
const MAX_INVENTORY = 20000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'docs', 'symbols', '__pycache__', 'cache', 'Cache']);
const INVENTORY_DEPTH = 6;

const slash = (p) => String(p).replaceAll('\\', '/');

// ── Windows-side capabilities ───────────────────────────────────────────────

/** @returns {Array<object>} catalog rows whose path comes from a resolver */
async function windowsTools() {
  const seven = resolveSevenZip();
  const john = resolveJohn();
  const hashcat = resolveHashcat();
  const memprocfs = resolveMemProcFS();
  const vmrun = resolveVmrun();
  // Commercial suites (BootMagix / 雷电 APPAnalysis) are absent as catalog rows
  // because their own CLIs are unobtainable here -- but their *jobs* are not
  // uncovered: the open-source chain below does the same work, and the catalog
  // must advertise those substitutes so `find` returns them instead of the
  // agent hand-assembling a path. Their resolvers stay in tool-paths.js so a
  // licensed host still reaches them through lib/emulate.js and lib/app.js.
  const rows = [
    ['sevenzip', '7-Zip', seven, 'cli', ['archive', 'zip', '7z', 'rar', '解压', '密码'], ['i'], 'archive / zip / 7z / rar / 解压'],
    ['john', 'John the Ripper', john, 'cli', ['password', '哈希', '爆破', '破解'], ['--list=build-info'], '口令审计 / 哈希破解 / 2john 提取'],
    ['zip2john', 'zip2john', resolveJohnExtractor('zip'), 'cli', ['zip', 'archive', 'hash', '提取'], null, '压缩包口令哈希提取'],
    ['rar2john', 'rar2john', resolveJohnExtractor('rar'), 'cli', ['rar', 'archive', 'hash', '提取'], null, 'RAR 口令哈希提取'],
    ['hashcat', 'Hashcat', hashcat, 'cli', ['password', 'hash', 'GPU', '掩码'], ['--version'], 'GPU 掩码/字典破解'],
    ['memprocfs', 'MemProcFS', memprocfs, 'gui', ['memory', '内存', 'volatility'], null, '内存镜像内存虚拟盘 M:（GUI 能力）'],
    // Windows SQLCipher has no official CLI build, and the only community
    // binary is an unsigned 2022 mirror we would not trust on evidence work;
    // the working SQLCipher on this host is the WSL one (`wsl-sqlcipher`).
    ['vmrun', 'VMware vmrun', vmrun, 'cli', ['vmware', 'vm', '仿真', '启动'], null, 'VM 启停/快照/guest 命令'],
    // Open-source substitutes for the commercial suites, now first-class rows:
    // they were already installed on this host but invisible to the agent.
    ['jadx', 'jadx', resolveJadx(), 'cli', ['apk', 'app', '安卓', '反编译', 'dex'], ['--version'], 'APK/DEX 反编译（雷电 APPAnalysis 的静态替代）'],
    ['apktool', 'Apktool', resolveApktool(), 'cli', ['apk', '安卓', '资源', '反编译'], ['--version'], 'APK 资源与清单反编译'],
    // The rest of the open-source APK chain. These are what `dfir_app` actually
    // shells out to when the 雷电 suite is absent, so they belong in the catalog
    // for the same reason jadx/apktool do: an installed-but-invisible tool reads
    // as a missing capability and pushes the agent back to guessed paths.
    ['aapt2', 'Android aapt2', resolveAapt2(), 'cli', ['apk', '安卓', '清单', '权限', 'badging'], ['version'], 'APK 清单/权限/组件/SDK 解析'],
    ['java', 'Java runtime', resolveJava(), 'cli', ['java', 'jar', 'jdk'], ['-version'], '运行 jar 工具（jadx/apktool/apksigner）'],
    ['jadx-jar', 'jadx (jar)', resolveJadxJar(), 'cli', ['apk', '反编译', 'jadx'], ['--version'], '直接 java -jar 调 jadx（绕开 .bat 启动器）'],
    ['apktool-jar', 'Apktool (jar)', resolveApktoolJar(), 'cli', ['apk', '资源', 'apktool'], ['--version'], '直接 java -jar 调 apktool'],
    ['apksigner', 'ApkSigner', resolveApksigner(), 'cli', ['apk', '签名', '证书', '指纹'], ['verify', '--help'], 'APK 签名方案与证书指纹'],
    ['adb', 'Android Debug Bridge', resolveAdb(), 'cli', ['adb', '安卓', '设备', '手机'], ['version'], '设备连接/取证包/动态分析前置'],
    ['frida', 'Frida', resolveFrida(), 'cli', ['frida', 'hook', '动态', '注入'], ['--version'], '运行时 Hook（需已授权设备与目标进程）'],
    ['androguard', 'Androguard', resolveAndroguard(), 'cli', ['apk', '安卓', '静态', '证书'], ['--version'], 'APK 静态分析/证书/反编译（aapt2 缺位时的回退）'],
    ['yara', 'YARA', resolveYara(), 'cli', ['yara', '规则', '匹配', '恶意'], ['--version'], '规则扫描（IOC/家族匹配）'],
    ['floss', 'FLOSS', resolveFloss(), 'cli', ['字符串', '混淆', '恶意', 'floss'], ['-h'], '混淆字符串提取'],
    ['upx', 'UPX', resolveUpx(), 'cli', ['upx', '加壳', '脱壳'], ['--version'], '样本脱壳（-d）'],
    ['diec', 'Detect It Easy (diec)', resolveDiec(), 'cli', ['die', '壳', '编译器', '识别'], null, '壳/编译器/文件类型识别'],
    ['radare2', 'radare2', resolveRadare2(), 'cli', ['re', '反汇编', '静态'], ['-v'], '静态反汇编与二进制分析'],
    ['pe-sieve', 'PE-sieve', resolvePeSieve(), 'cli', ['pe', '注入', '内存', '进程'], null, '进程内注入/挂钩模块扫描'],
    ['ghidra-headless', 'Ghidra analyzeHeadless', resolveGhidraHeadless(), 'cli', ['ghidra', '反编译', 're'], null, '批量反编译（.bat 入口：run 拒跑，用 find 取路径）'],
  ];
  const mapped = rows.map(([id, name, path, mode, tags, probeArgs, useCases]) => ({
    id, name,
    path: path ? slash(path) : '',
    surface: 'windows',
    mode,
    tags,
    present: Boolean(path),
    verification: path ? (probeArgs ? 'help_or_version_executed' : 'file_exists_only') : 'not_installed',
    ...(probeArgs ? { probeArgs } : {}),
    useCases,
    // `.bat` launchers and `.jar` archives are registered on purpose: `find`
    // must return the real path so the model stops hand-guessing it, even though
    // `run` refuses scripts/interpreters by policy. Say that here instead of
    // letting the refusal read like a missing tool.
    usageNote: /\.(bat|jar)$/i.test(path || '')
      ? (/\.jar$/i.test(path || '')
        ? '入口是 .jar：用 java -jar 调用（dfir_tools run 按策略拒绝解释器/脚本，用 find 取路径后交给宿主 shell）。'
        : '入口是 .bat 启动器：dfir_tools run 按策略拒绝脚本，用 find 取此路径后交给宿主 shell 执行。')
      : '参数以实际帮助/响应为准；产出落本案 artifacts。',
  }));

  // Wireshark is the one capability whose Windows install never lands on PATH,
  // so a bare name lookup says "missing" while the tool actually works.
  // probeTshark()/probeCapinfos() already walk TSHARK / WIRESHARK_HOME /
  // Program Files, so reuse their verdict instead of re-deriving it here —
  // that duplication is how the two sides drifted apart in the first place.
  const [ts, ci] = await Promise.all([probeTshark(), probeCapinfos()]);
  const wireshark = [
    ['tshark', 'Wireshark tshark', ts, ['pcap', '流量', 'network', 'wireshark'], ['-v'], 'PCAP 解析 / 会话 / 导出对象'],
    ['capinfos', 'Wireshark capinfos', ci, ['pcap', '流量', 'wireshark'], ['-h'], 'PCAP 元信息 / 时间范围'],
  ].map(([id, name, probe, tags, probeArgs, useCases]) => ({
    id, name,
    path: probe.available ? slash(probe.command) : '',
    surface: 'windows',
    mode: 'cli',
    tags,
    present: Boolean(probe.available),
    verification: probe.available ? 'version_or_help_executed' : 'not_installed',
    probeArgs,
    useCases,
    usageNote: 'Wireshark 的安装器不改 PATH；本条目路径来自 probe 实测的命令。',
  }));

  return [...mapped, ...wireshark];
}

// ── WSL-side capabilities ──────────────────────────────────────────────────

/** WSL tools grouped by the DFIR job they serve. */
const WSL_CAPABILITIES = [
  ['ewfmount', 'E01 挂载（libewf）', ['E01', '镜像', '挂载']],
  ['ewfexport', 'E01 导出为 raw', ['E01', '导出', 'raw']],
  ['ewfinfo', 'E01 元信息', ['E01', '元信息']],
  ['ewfacquire', 'raw 转 E01（-u 免交互）', ['E01', '采集', '封装']],
  ['mmls', '分区表分析', ['分区', 'mmls']],
  ['fls', '文件/删除项列举', ['文件', '删除', 'TSK']],
  ['icat', '按 inode 提取', ['提取', 'inode', 'TSK']],
  ['fsstat', '文件系统元数据', ['文件系统', 'fsstat']],
  ['blkls', '未分配块导出', ['未分配', 'carving']],
  ['photorec', '文件 carving', ['carving', '恢复']],
  ['binwalk', '固件/嵌入数据', ['固件', 'binwalk', 'carving']],
  ['foremost', '文件 carving（备选）', ['carving', '恢复']],
  ['ntfs-3g', 'NTFS 只读挂载', ['ntfs', '挂载']],
  ['ntfsfix', 'NTFS 状态修复（离线性）', ['ntfs', '修复']],
  ['qemu-img', 'VMDK/VHDX/QCOW2 转 raw', ['qemu', '镜像转换']],
  ['sqlite3', 'SQLite 查询', ['sqlite', '数据库']],
  ['sqlcipher', '加密 SQLite 解密', ['sqlcipher', '加密', '数据库']],
  ['exiftool', '多媒体/文档元数据', ['exif', '元数据']],
  ['vol', 'Volatility 3 内存分析', ['memory', '内存', 'volatility']],
  ['adb', 'Android 设备/备份（adb backup, adb shell）', ['android', 'adb', 'mobile', '备份']],
  ['apksigner', 'APK 签名校验/逐签名信息', ['android', 'apk', '签名', 'apksigner']],
  ['aapt2', 'APK manifest/badging 解析', ['android', 'apk', 'manifest']],
  ['jadx', 'APK/DEX 反编译为 Java', ['android', 'apk', '反编译', 'jadx']],
  ['apktool', 'APK 资源/manifest 反编译', ['android', 'apk', '资源']],
  ['apkid', 'APK 加固/打包器识别（开源）', ['android', 'apk', '加固', '识别']],
  ['androguard', 'Android 应用静态分析（开源 Python）', ['android', 'apk', '静态', 'python']],
  ['frida', '动态插桩（frida-ps/-U）', ['android', 'frida', '动态', 'hook']],
  ['tshark', 'PCAP 解析', ['pcap', '流量', 'network']],
  ['capinfos', 'PCAP 元信息', ['pcap', '流量']],
  ['tcpdump', '抓包/重放', ['pcap', '抓包']],
  ['7z', 'WSL 侧压缩包', ['archive', '解压']],
  ['john', 'WSL 侧 john', ['password', '破解']],
  ['hashcat', 'WSL 侧 hashcat', ['password', '破解']],
  ['rg', '文本/日志检索', ['文本', 'grep', '检索']],
  ['ffind', '按路径查 inode（TSK）', ['tsk', 'inode', '路径']],
  ['reglookup', '注册表 hive 遍历', ['registry', '注册表', 'run']],
  ['hivexsh', '注册表 hive 交互查询', ['registry', '注册表']],
  ['sha256sum', 'SHA-256 校验', ['hash', 'sha256', '哈希', '校验']],
  ['md5sum', 'MD5 校验', ['hash', 'md5', '哈希', '校验']],
  ['sha1sum', 'SHA-1 校验', ['hash', 'sha1', '哈希', '校验']],
  ['strings', '字符串提取', ['strings', '字符串']],
  ['cryptsetup', 'LUKS/BitLocker 只读打开', ['luks', 'bitlocker', '加密']],
  ['losetup', 'loop 设备（需 root）', ['loop', '挂载']],
  ['mount', '只读挂载（需 root）', ['挂载']],
  ['vgchange', 'LVM 只读激活（需 root）', ['lvm']],
  ['python3', '脚本运行时', ['python']],
  ['pv', '管道进度/速率控制', ['管道', '进度']],
];

async function wslTools() {
  const distro = await resolveWslDistro();
  const probe = await probeWslTools(WSL_CAPABILITIES.map((c) => c[0]));
  return WSL_CAPABILITIES.map(([bin, name, tags]) => {
    const hit = probe[bin];
    return {
      id: 'wsl-' + bin.replace(/\./g, '-'),
      name: name + '（WSL ' + (distro || 'wsl') + '）',
      path: hit && hit.available ? hit.path || '/usr/bin/' + bin : '',
      surface: 'wsl',
      distro: distro || '',
      mode: 'cli',
      tags: [...tags, 'wsl'],
      present: Boolean(hit && hit.available),
      verification: hit && hit.available ? 'command_v_resolved' : 'not_installed',
      useCases: tags.join(' / '),
      usageNote: 'WSL 内直接调用；loop/mount/vgchange/cryptsetup 需要 root（wsl.exe -d <distro> -u root）。',
    };
  });
}

// ── Inventory ──────────────────────────────────────────────────────────────

function inventoryFiles() {
  const out = [];
  const seen = new Set();
  for (const root of toolRoots()) {
    if (!existsSync(root)) continue;
    if (seen.has(slash(root).toLowerCase())) continue;
    seen.add(slash(root).toLowerCase());
    walk(root, root, 0, out);
    if (out.length >= MAX_INVENTORY) break;
  }
  return out.slice(0, MAX_INVENTORY);
}

function walk(dir, root, depth, out) {
  if (depth > INVENTORY_DEPTH || out.length >= MAX_INVENTORY) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_INVENTORY) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, root, depth + 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    let size = 0;
    try {
      size = statSync(full).size;
    } catch {
      continue;
    }
    out.push({ path: slash(full), relative: relative(root, full).split(sep).join('/'), size });
  }
}

// ── Environments ───────────────────────────────────────────────────────────

async function environments() {
  const distro = await resolveWslDistro();
  const wslProbe = await probeWsl();
  const tools = wslProbe.available ? await probeWslTools() : {};
  const picked = {};
  for (const [bin] of WSL_CAPABILITIES) {
    const hit = tools[bin];
    picked[bin] = { present: Boolean(hit && hit.available), path: (hit && hit.path) || '' };
  }
  const vmrun = resolveVmrun();
  return {
    scannedAt: new Date().toISOString().slice(0, 10),
    generatedBy: 'tools/build-resources.mjs',
    wsl: {
      distribution: distro || '',
      available: Boolean(wslProbe.available),
      arch: wslProbe.arch || '',
      tools: picked,
    },
    vmware: {
      id: 'vmware',
      vmrun,
      installations: vmrun ? [{ vmrun, installPath: slash(vmrun).replace(/\/vmrun\.exe$/i, '') }] : [],
      verification: 'resolver_config_only; no VM started or guest tools verified',
    },
    commercial: {
      goldeneyesHomes: gesHomeCandidates(),
      goldeneyesAvailable: gesHomeCandidates().some((home) =>
        existsSync(join(home, 'Python311', 'python.exe')) && existsSync(join(home, 'pyplugin', 'pygesclient'))),
      bootmagix: resolveBootmagix({ skill: 'create-vm' }).cli || '',
      thunder: resolveThunderCli().cli || '',
      verification: 'resolver_config_only; suite not launched',
    },
  };
}

// ── Emit ───────────────────────────────────────────────────────────────────

const windows = await windowsTools();
const wsl = await wslTools();
const tools = [...windows, ...wsl];
const files = inventoryFiles();
const envs = await environments();

const catalog = {
  version: 2,
  scannedAt: new Date().toISOString().slice(0, 10),
  host: process.platform === 'win32' ? 'windows' : process.platform,
  note:
    '本文件由 tools/build-resources.mjs 按本机实际解析结果重新生成。文件存在不代表依赖、授权、CLI 或后端可用；' +
    'probe 才记录实际启动结果。surface=wsl 的条目路径是 WSL 内路径，present 为生成时探测值。',
  tools,
  fullInventory: 'local-tool-files.json',
  environments: 'local-environments.json',
};

function writeJson(name, value) {
  const target = join(RES, name);
  const text = JSON.stringify(value, null, 1) + '\n';
  if (CHECK) {
    const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
    if (current !== text) {
      console.error('STALE: resources/' + name);
      process.exitCode = 1;
      return;
    }
    console.log('ok: resources/' + name);
    return;
  }
  writeFileSync(target, text, 'utf8');
  console.log('wrote resources/' + name + ' (' + text.length + ' bytes)');
}

writeJson('local-tools.catalog.json', catalog);
writeJson('local-tool-files.json', files);
writeJson('local-environments.json', envs);

const present = tools.filter((t) => t.present).length;
console.log(
  'capabilities: ' + present + '/' + tools.length + ' present' +
  ' (windows ' + windows.filter((t) => t.present).length + '/' + windows.length +
  ', wsl ' + wsl.filter((t) => t.present).length + '/' + wsl.length + ')',
);
console.log('inventory files: ' + files.length + ' from ' + toolRoots().join(' ; '));
if (CHECK && process.exitCode) console.error('resources/ are stale; run node tools/build-resources.mjs');
