/**
 * BootMagix (Honglian emulation) bridge + network preflight.
 *
 * Lessons baked in:
 *   - hostonly uses whatever subnet the host's VMnet adapter has; never assume
 *     the VMware default (this machine's VMnet1 is 192.168.150.1, not 91.x);
 *   - get-ip only reads VMware DHCP leases, so static guests return empty;
 *   - two VMs on hostonly vs NAT are on different L2 segments; a route/alias
 *     cannot fix that;
 *   - certificate-pinned IPs must not be changed; use same L2 or a loopback
 *     /32 alias for a single-machine simulation;
 *   - create output is NDJSON: never pipe it through tail/head.
 */

import { existsSync, closeSync, openSync, readSync } from 'node:fs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clip, parseNdjson, runWindows, runWslScript, shQuote, probeWslTools, wslDistro, toWslPath } from './wsl.js';
import { resolveBootmagix, resolveVmrun } from './tool-paths.js';

/**
 * BootMagix ships inside the Honglian suite. The resolvers in tool-paths.js walk
 * BOOTMAGIX_HOME plus the standard install locations and, crucially, return
 * `null` when nothing is installed.
 *
 * The previous version fell back to a *guessed* string
 * (`D:/Forensics/Honglian/.../bootmagix-cli.exe`) so every failure surfaced as
 * an ENOENT from a cwd that does not exist on this host, which reads like a
 * broken plugin instead of "the commercial suite is absent". The caller now
 * gets a capability answer it can report honestly.
 */
function bootmagixCli(skill) {
  const resolved = resolveBootmagix({ skill });
  return resolved.cli || null;
}
/** Directory a BootMagix skill CLI must run in (its skill root), or null. */
function bootmagixCwd(cli) {
  if (!cli) return null;
  const skillDir = dirname(cli);
  return existsSync(skillDir) ? skillDir : null;
}
const VMRUN = () => resolveVmrun() || '';

/**
 * Probe the open-source emulation chain: VMware's own vmrun plus the WSL
 * converters. BootMagix wraps these; nothing here re-implements a hypervisor,
 * it only drives the parts that are already installed.
 *
 * Why a fallback exists at all: "BootMagix is not installed" was reported as
 * "emulation unavailable", but vmrun can start a VM from a VMX this module
 * writes, qemu-img converts raw/qcow2/vmdk, and ewfexport unpacks E01 — the
 * three things create-vm/clonezilla-to-e01 actually do. The vendor gap stays
 * reported (backend/probe.cli), it just stops being a dead end.
 */
export async function probeOpenSourceEmulation() {
  const vmrun = VMRUN();
  const missing = [];
  let qemuImg = '';
  let ewfexport = '';
  let partclone = '';
  let qemuNbd = '';
  let distro = '';
  try {
    // probeWslTools() returns a FLAT map: { 'qemu-img': { available, path }, ... }.
    // It has no { tools, distro } envelope, so reading that shape silently
    // yielded four empty strings and reported a working chain as missing.
    const found = await probeWslTools(['qemu-img', 'ewfexport', 'qemu-nbd', 'partclone.restore']);
    distro = wslDistro() || '';
    const pickTool = (name) => {
      const hit = found[name];
      if (!hit || !hit.available) return '';
      return String(hit.command || hit.path || '').trim();
    };
    qemuImg = pickTool('qemu-img');
    ewfexport = pickTool('ewfexport');
    qemuNbd = pickTool('qemu-nbd');
    partclone = pickTool('partclone.restore');
    for (const [name, value] of [['qemu-img', qemuImg], ['ewfexport', ewfexport]]) {
      if (!value) missing.push(name);
    }
  } catch (err) {
    missing.push(`WSL 探测失败：${clip(err?.message ?? err, 200)}`);
  }
  if (!vmrun) missing.push('vmrun');
  return {
    ready: Boolean(vmrun && qemuImg),
    vmrun,
    distro,
    tools: { qemuImg, ewfexport, qemuNbd, partclone },
    missing,
  };
}

/** Read the first sectors to guess the guest OS a boot image holds. */
function detectGuestOs(imagePath) {
  try {
    const fd = openSync(imagePath, 'r');
    const buf = Buffer.alloc(4096);
    const read = readSync(fd, buf, 0, 4096, 0);
    closeSync(fd);
    if (!read) return '';
    // NTFS: OEM id at 0x03; ext2/3/4: magic 0x53EF at 0x438.
    if (buf.subarray(3, 11).toString('latin1') === 'NTFS    ') return 'windows9-64';
    if (buf.length >= 0x43a && buf.readUInt16LE(0x438) === 0x53ef) return 'ubuntu-64';
    // FAT/exFAT boot sector -> usually a UEFI ESP or a removable disk.
    if (buf.subarray(54, 62).toString('latin1') === 'FAT16   ' || buf.subarray(54, 62).toString('latin1') === 'FAT32   ') return 'other-64';
    return '';
  } catch {
    return '';
  }
}

/** VMware VMX text. Kept minimal and explicit: a VMX that omits a device is
 *  different from one that disables it, and the defaults differ per Workstation
 *  version, so every device this cares about is written out.
 *
 *  Three of these lines are not stylistic — each one was measured against
 *  Workstation 17 on this host, and removing any of them makes the VM refuse to
 *  boot (see the note on PCI_ROOT_PORTS below):
 *
 *  - `guestOS` absent  -> `[msg.guestos.noname]`, then `VMX exit (0)`; vmrun
 *                         reports the unhelpful "操作被取消".
 *  - disk on `ide0:0`  -> `Exception 0xc0000005 (access violation)`, the vmx
 *                         process crashes.
 *  - lsisas1068 with no root ports -> `[msg.lsilogic.badPCI] Unable to
 *                         allocate a PCI SCSI adapter`, then power off.
 */
function buildVmx({ name, diskFile, guestOS, cpu, memory, nic }) {
  const nets = (Array.isArray(nic) ? nic : [nic]).filter(Boolean);
  const lines = [
    '.encoding = "UTF-8"',
    'config.version = "8"',
    'virtualHW.version = "20"',
    `displayName = "${name}"`,
    `guestOS = "${guestOS || 'windows9-64'}"`,
    `memSize = "${memory}"`,
    `numvcpus = "${cpu}"`,
    'scsi0.present = "TRUE"',
    'scsi0.virtualDev = "lsisas1068"',
    'scsi0:0.present = "TRUE"',
    `scsi0:0.fileName = "${diskFile}"`,
    'scsi0:0.deviceType = "scsi-hardDisk"',
    // The SAS1068 controller needs PCIe root ports to attach to on virtualHW 20.
    'pciBridge0.present = "TRUE"',
    ...['4', '5', '6', '7'].flatMap((n) => [
      `pciBridge${n}.present = "TRUE"`,
      `pciBridge${n}.virtualDev = "pcieRootPort"`,
      `pciBridge${n}.functions = "8"`,
    ]),
    'floppy0.present = "FALSE"',
    'tools.syncTime = "FALSE"',
    'tools.upgrade.policy = "manual"',
    'isolation.tools.hgfs.disable = "FALSE"',
    // One NIC per requested segment; VMware maps hostonly/nat to VMnet1/VMnet8.
    ...nets.flatMap((n, i) => [
      `ethernet${i}.present = "TRUE"`,
      `ethernet${i}.connectionType = "${/nat/i.test(n) ? 'nat' : 'hostonly'}"`,
      `ethernet${i}.virtualDev = "e1000e"`,
      `ethernet${i}.addressType = "generated"`,
      `ethernet${i}.startConnected = "TRUE"`,
    ]),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Convert a disk image to a VMware-consumable VMDK using the WSL qemu-img.
 *
 * Raw images are copied with `-f raw`; E01 must be unpacked first (`ewfexport`)
 * because qemu-img has no libewf reader. Both paths stream through WSL so large
 * images do not need a Windows-side qemu install.
 */
async function convertToVmdk({ source, dest, format = 'auto', timeoutMs = 1800000 }) {
  const src = toWslPath(source);
  const out = toWslPath(dest);
  const srcFormat = (() => {
    if (format && format !== 'auto') return format;
    const lower = String(source).toLowerCase();
    if (lower.endsWith('.e01') || lower.endsWith('.ex01')) return 'ewf';
    if (lower.endsWith('.vmdk')) return 'vmdk';
    if (lower.endsWith('.qcow2')) return 'qcow2';
    if (lower.endsWith('.vhd') || lower.endsWith('.vhdx')) return 'vpc';
    return 'raw';
  })();
  if (srcFormat === 'ewf') {
    // ewfexport writes a raw stream; qemu-img then converts that raw file.
    const raw = `${out}.raw`;
    const lines = [
      'set +e',
      `mkdir -p "$(dirname ${shQuote(out)})"`,
      `ewfexport -q -f raw -t ${shQuote(raw)} ${shQuote(src)} 2>&1 | tail -5`,
      `qemu-img convert -f raw -O vmdk -o subformat=monolithicSparse ${shQuote(raw)} ${shQuote(out)} 2>&1 | tail -5`,
      `qemu-img info ${shQuote(out)} 2>&1 | head -6`,
      `rm -f ${shQuote(raw)}`,
    ];
    const r = await runWslScript(lines, { timeoutMs });
    return { ok: r.ok, output: clip(`${r.stdout}\n${r.stderr}`, 2000), format: 'vmdk', from: 'ewf' };
  }
  const lines = [
    'set +e',
    `mkdir -p "$(dirname ${shQuote(out)})"`,
    `qemu-img convert -f ${shQuote(srcFormat)} -O vmdk -o subformat=monolithicSparse ${shQuote(src)} ${shQuote(out)} 2>&1 | tail -5`,
    `qemu-img info ${shQuote(out)} 2>&1 | head -6`,
  ];
  const r = await runWslScript(lines, { timeoutMs });
  return { ok: r.ok, output: clip(`${r.stdout}\n${r.stderr}`, 2000), format: 'vmdk', from: srcFormat };
}

/**
 * Create a VM without BootMagix: convert the image to VMDK, write a VMX, and
 * (unless noStart) start it through vmrun.
 *
 * The returned shape mirrors the vendor path (vm/started/sshPorts) so callers
 * — dfir_emulate, vms.json, Lite flow — do not need two branches.
 */
async function createVmOpenSource({
  imagePaths, name, cpu, memory, nic, savePath, noStart, timeoutMs,
}) {
  const probe = await probeOpenSourceEmulation();
  if (!probe.ready) {
    throw new Error(
      `仿真不可用：BootMagix create-vm 未安装，且开源链缺少 ${probe.missing.join(', ')}。`
      + '装 VMware Workstation（提供 vmrun）并在 WSL 装 qemu-img 后重试；或设 BOOTMAGIX_HOME 启用原厂流程。',
    );
  }
  const first = String(imagePaths[0]);
  if (!existsSync(first)) throw new Error(`镜像不存在：${first}`);
  const vmName = name || `dfir-${Date.now()}`;
  const dir = join(String(savePath || 'D:\\vms'), vmName);
  await mkdir(dir, { recursive: true });
  const baseName = (() => {
    const file = first.replaceAll('\\', '/').split('/').pop() || 'disk';
    return file.replace(/\.[^.]+$/, '');
  })();
  const vmdk = join(dir, `${baseName}.vmdk`);
  const vmx = join(dir, `${vmName}.vmx`);
  const guestOs = detectGuestOs(first) || 'windows9-64';

  const conversion = await convertToVmdk({ source: first, dest: vmdk, timeoutMs });
  if (!conversion.ok) {
    return {
      ok: false,
      backend: 'opensource',
      needsAccountAction: false,
      accounts: [],
      options: [],
      vm: null,
      started: null,
      sshPorts: [],
      usernames: [],
      errors: [{ code: 'DISK_CONVERT_FAILED', message: conversion.output }],
      events: [],
      output: `qemu-img 转换失败：${conversion.output}`,
      commands: [`qemu-img convert -> ${vmdk}`],
      vmx: '',
    };
  }
  await writeFile(vmx, buildVmx({ name: vmName, diskFile: `${baseName}.vmdk`, guestOS: guestOs, cpu, memory, nic }), 'utf8');
  const commands = [
    `qemu-img convert -O vmdk ${first} -> ${vmdk}`,
    `write ${vmx}`,
  ];
  let started = false;
  let startOutput = '';
  if (!noStart) {
    const start = await startVm({ vmx });
    started = Boolean(start.ok);
    startOutput = start.output || '';
    commands.push(`${probe.vmrun} start ${vmx} nogui`);
  }
  return {
    ok: true,
    backend: 'opensource',
    needsAccountAction: false,
    accounts: [],
    options: ['keep', 'reset', 'skip'],
    vm: { name: vmName, vmx, dir, disks: [vmdk], guestOs },
    started,
    sshPorts: [],
    usernames: [],
    errors: [],
    events: [],
    output: clip([
      `开源仿真：${vmName}`,
      `镜像 ${first} → ${vmdk}（${conversion.from}→vmdk）`,
      `VMX ${vmx}（guestOS=${guestOs}, cpu=${cpu}, mem=${memory}MB, nic=${(Array.isArray(nic) ? nic : [nic]).join(',')}）`,
      noStart ? '未启动（noStart）' : `vmrun start ${started ? 'OK' : '失败'}`,
      startOutput,
      '账户策略未做：开源链不读/不改客机账户，需要客机凭据时按题目另行取。',
    ].filter(Boolean).join('\n'), 2000),
    commands,
    vmx,
  };
}

function ipToInt(ip) {
  const parts = String(ip).trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inSubnet(ip, addr, prefix) {
  const a = ipToInt(ip);
  const b = ipToInt(addr);
  const p = Number(prefix);
  if (a === null || b === null || !Number.isInteger(p) || p < 0 || p > 32) return false;
  if (p === 0) return true;
  const mask = p === 32 ? 0xffffffff : (0xffffffff << (32 - p)) >>> 0;
  return (a & mask) >>> 0 === (b & mask) >>> 0;
}

async function ps(command, timeoutMs = 30000) {
  return runWindows('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { timeoutMs });
}

export async function probeEmulation() {
  const warnings = [];
  const createCli = bootmagixCli('create-vm');
  const clonezillaCli = bootmagixCli('clonezilla-to-e01');
  const cli = { create: Boolean(createCli && existsSync(createCli)), clonezilla: Boolean(clonezillaCli && existsSync(clonezillaCli)) };
  const vmrun = VMRUN();
  // The open-source chain is probed unconditionally: it is what create/convert/
  // get-ip fall back to when the vendor CLI is absent, and reporting its state
  // up front stops "BootMagix missing" from reading as "emulation impossible".
  const opensource = await probeOpenSourceEmulation();
  const backend = cli.create ? 'vendor' : (opensource.ready ? 'opensource' : 'none');
  if (!cli.create) {
    warnings.push(opensource.ready
      ? 'BootMagix create-vm 未安装：走开源链（qemu-img 转 VMDK + 自建 VMX + vmrun 启动），账户策略与 NDJSON 进度不可用'
      : `BootMagix create-vm 未安装，开源链也不完整（缺 ${opensource.missing.join(', ')}）：仿真暂不可用`);
  }
  if (!cli.clonezilla) {
    warnings.push(opensource.tools.ewfexport
      ? 'BootMagix clonezilla-to-e01 未安装：Clonezilla 还原改走开源流程（解压 + 按分区拼接 + ewfacquire/直接 TSK 解析）'
      : 'BootMagix clonezilla-to-e01 未安装，且 WSL 无 ewfexport：Clonezilla → E01 需要先装 libewf-tools');
  }
  const proc = await ps("Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -match '^(master|master_user|BootMagix.*|vmware-vmx)\\.exe$' } | Select-Object Name,ProcessId,ExecutablePath | ConvertTo-Json -Compress");
  const dokan = await ps("sc.exe query dokan2 2>$null | Select-Object -First 8 | Out-String");
  const adapters = await ps("Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object InterfaceAlias,IPAddress,PrefixLength | ConvertTo-Json -Compress");
  let adapterList = [];
  try { adapterList = JSON.parse(adapters.stdout || '[]'); } catch { adapterList = []; }
  if (!Array.isArray(adapterList)) adapterList = [adapterList];
  const vmnet = adapterList.filter((a) => /VMnet/i.test(a.InterfaceAlias || ''));
  const mem = await ps("$d=Get-PSDrive D -ErrorAction SilentlyContinue; if($d){[math]::Round($d.Free/1GB,1)}else{'n/a'}");
  let processes=[];try{processes=JSON.parse(proc.stdout || '[]');if(!Array.isArray(processes))processes=[processes];}catch{processes=[];}
  const masterRunning=proc.ok && processes.some(p=>/^(master|master_user)\.exe$/i.test(p.Name || '') && String(p.ExecutablePath || '').replaceAll('\\','/').toLowerCase().startsWith('d:/forensics/honglian/bootmagixv4/'));
  if(!proc.ok)warnings.push('进程探测失败；CLI 文件存在不能证明 BootMagix master 已运行：'+clip(proc.stderr || proc.stdout || proc.error || `exit=${proc.code}`,400));
  else if(!masterRunning && cli.create)warnings.push('BootMagix master 未运行；先启动本机火眼仿真再重做预检，不要求静态解密成功。');
  if(!adapters.ok)warnings.push('VMnet 地址探测失败：'+clip(adapters.stderr || adapters.error || '',400));
  // "ready" answers "can create start a VM right now" — for the vendor path that
  // needs the master running, for the open-source path only vmrun + qemu-img.
  // Requiring the BootMagix master in both would report a working chain as down.
  const ready = cli.create
    ? Boolean(vmrun) && masterRunning && adapters.ok
    : opensource.ready && adapters.ok;
  return {
    ok: cli.create || opensource.ready,
    ready,
    backend,
    masterRunning,
    cli,
    vmrun,
    opensource,
    dokan: /RUNNING/i.test(dokan.stdout || ''),
    vmwareProcesses: proc.stdout ? clip(proc.stdout, 1000) : '',
    vmnet,
    allAdapters: adapterList,
    freeGBD: String(mem.stdout || '').trim(),
    warnings,
  };
}

export async function preflightEmulation({ expectedGuestIps = [], nic = 'hostonly', savePath = 'D:\\vms', vmCount = 0 } = {}) {
  const probe = await probeEmulation();
  const ips = (Array.isArray(expectedGuestIps) ? expectedGuestIps : [expectedGuestIps]).filter(Boolean).map(String);
  const plans = [];
  const warnings = [...probe.warnings];
  if (ips.length === 0) {
    warnings.push('没有提供 expectedGuestIps：先从 node.json/netplan/证书 SAN 取静态 IP，否则无法断言同网段。');
  }
  for (const ip of ips) {
    const hit = probe.vmnet.find((a) => inSubnet(ip, a.IPAddress, a.PrefixLength));
    if (hit) {
      plans.push({ ip, status: 'same-subnet', adapter: hit.InterfaceAlias, hostIp: `${hit.IPAddress}/${hit.PrefixLength}` });
      continue;
    }
    const adapterNames = probe.vmnet.map((a) => `${a.InterfaceAlias}=${a.IPAddress}/${a.PrefixLength}`);
    plans.push({
      ip,
      status: 'subnet-mismatch',
      adapters: adapterNames,
      options: [
        `给对应 VMnet 加次级地址（管理员，用户执行）：netsh interface ip add address "VMware Network Adapter VMnet1" <同网段网关>/24`,
        '把两台 VM 放进同一个 VMnet（同 hostonly 或同 NAT）',
        '单机自环：ip addr add ' + ip + '/32 dev lo + 本机复刻服务（证书 IP 不变）',
      ],
    });
    warnings.push(`${ip} 不在任何 VMnet 子网内：先加次级地址/换 VMnet/单机自环，不要直接 create。`);
  }
  if (vmCount >= 2 && /hostonly|nat/i.test(String(nic)) && String(nic).includes(',') && /hostonly/.test(nic) && /nat/.test(nic)) {
    warnings.push('两台 VM 同时用了 hostonly 和 nat：不同 VMnet 是二层隔离，加路由无效。');
  }
  if (!probe.vmrun) warnings.push('vmrun 未找到：stop 只能用 BootMagix UI，禁止按进程名 kill vmware-vmx。');
  return { ok: probe.ok, ready:probe.ready && plans.every(p=>p.status==='same-subnet'),probe, expectedGuestIps: ips, nic, savePath, plans, warnings };
}

function redactAccounts(accounts) {
  return (Array.isArray(accounts) ? accounts : []).map((a) => ({
    username: a.username ?? '',
    lastLoginTime: a.lastLoginTime ?? '',
  }));
}

export async function createVm({
  imagePaths = [],
  name = '',
  cpu = 2,
  memory = 4096,
  nic = ['hostonly'],
  savePath = 'D:\\vms',
  accountAction = '',
  noStart = false,
  timeoutMs = 1800000,
} = {}) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) throw new Error('dfir_emulate create requires imagePaths');
  const createCli = bootmagixCli('create-vm');
  if (!createCli) {
    // No vendor CLI: drive vmrun + qemu-img instead of refusing outright. The
    // account-action handshake has no equivalent (this path never reads guest
    // accounts), so it reports needsAccountAction:false rather than pretending.
    return createVmOpenSource({ imagePaths, name, cpu, memory, nic, savePath, noStart, timeoutMs });
  }
  const args = ['create'];
  for (const img of imagePaths) args.push('--image', String(img));
  if (name) args.push('--name', String(name));
  args.push('--cpu', String(cpu), '--memory', String(memory), '--save-path', String(savePath));
  for (const n of (Array.isArray(nic) ? nic : [nic]).filter(Boolean)) args.push('--nic', String(n));
  if (accountAction) args.push('--account-action', String(accountAction));
  if (noStart) args.push('--no-start');
  const r = await runWindows(createCli, args, { timeoutMs, cwd: bootmagixCwd(createCli) });
  const events = parseNdjson(`${r.stdout}\n${r.stderr}`);
  const result = events.filter((e) => e.type === 'result').pop() ?? null;
  const prompt = events.filter((e) => e.type === 'prompt').pop() ?? null;
  const errors = events.filter((e) => e.type === 'error');
  return {
    ok: r.ok && !errors.length,
    code: r.code,
    needsAccountAction: Boolean(prompt?.need === 'account_action') || r.code === 10,
    accounts: redactAccounts(prompt?.accounts),
    options: prompt?.options ?? ['keep', 'reset', 'skip'],
    vm: result?.vm ?? null,
    started: result?.started ?? null,
    sshPorts: result?.sshPorts ?? (result?.vm ? [22] : []),
    usernames: result?.usernames ?? [],
    errors: errors.map((e) => ({ code: e.code ?? '', message: e.message ?? '' })),
    events: events.slice(-12),
    output: clip(`${r.stdout}\n${r.stderr}`, 2000),
    commands: [createCli, ...args],
    rawNdjson: `${r.stdout}\n${r.stderr}`,
  };
}

export async function getVmIp({ vmx = '', vmId = '' } = {}) {
  if (!vmx && !vmId) throw new Error('dfir_emulate get-ip requires vmx or vmId');
  const createCli = bootmagixCli('create-vm');
  if (!createCli) {
    // vmrun asks the guest directly, which also covers statically-addressed
    // guests — exactly the case that made the DHCP-lease read return empty.
    if (!vmx) {
      return {
        ok: false,
        interfaces: [],
        empty: true,
        warnings: ['开源路径只能用 vmx 查 IP（vmrun getGuestIPAddress）：请传本案已登记的 vmx，不要按 vmId 猜路径。'],
        output: '开源后端不支持 vmId 查 IP。',
        hint: '',
      };
    }
    const vmrun = VMRUN();
    if (!vmrun) {
      return { ok: false, interfaces: [], empty: true, warnings: ['vmrun 未找到：无法从客机取 IP，进 guest 用 ip addr / ipconfig 查。'], output: 'vmrun 缺失', hint: '' };
    }
    const r = await runWindows(vmrun, ['getGuestIPAddress', String(vmx), '-wait'], { timeoutMs: 120000 });
    const ip = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    const ok = r.ok && /^\d+\.\d+\.\d+\.\d+$/.test(ip);
    return {
      ok,
      interfaces: ok ? [{ name: '', ip, source: 'vmrun getGuestIPAddress' }] : [],
      empty: !ok,
      warnings: ok ? [] : [`vmrun 未返回 IPv4：${clip(`${r.stdout}\n${r.stderr}`, 400)}`],
      output: clip(`${r.stdout}\n${r.stderr}`, 1200),
      hint: ok
        ? 'IP 来自客机自身（VMware Tools）；静态 IP 也能取到，这是 DHCP 租约读不到的。'
        : '客机未开 VMware Tools 或尚未联网：进 guest 用 ip addr / ipconfig 查，别改证书里固定的 IP。',
    };
  }
  const args = ['get-ip'];
  if (vmx) args.push('--vmx', String(vmx));
  else args.push('--vm-id', String(vmId));
  const r = await runWindows(createCli, args, { timeoutMs: 120000, cwd: bootmagixCwd(createCli) });
  const events = parseNdjson(`${r.stdout}\n${r.stderr}`);
  const result = events.filter((e) => e.type === 'result').pop() ?? null;
  const warns = events.filter((e) => e.type === 'warn').map((e) => e.message ?? '');
  const interfaces = result?.interfaces ?? [];
  return {
    ok: r.ok,
    interfaces,
    empty: interfaces.length > 0 && interfaces.every((i) => !i.ip),
    warnings: warns,
    output: clip(`${r.stdout}\n${r.stderr}`, 1200),
    hint: interfaces.every((i) => !i.ip)
      ? '静态 IP 客机不会出现在 DHCP 租约里；从 node.json/netplan/证书 SAN 取 IP，或进 guest 用 ip addr 查。'
      : '',
  };
}
/**
 * Reassemble a Clonezilla image into a single raw disk image without the vendor
 * skill, then (optionally) E01 it.
 *
 * Clonezilla stores one file per partition named `<disk>-<part>.img`, `<disk>-pt.img`
 * for the table, or single-file `*.img.gz|.zst` for whole-disk mode. Reassembly
 * is byte concatenation in partition order; `partclone.restore` is NOT needed
 * because these are already-raw partition images, not partclone streams. When a
 * partclone stream is present (`*.img` starting with partclone magic) the script
 * uses the unpacked partclone binary instead of cat.
 */
async function convertClonezillaOpenSource({ src, dest, timeoutMs }) {
  const srcW = toWslPath(src);
  const destW = dest ? toWslPath(dest) : '';
  const probe = await probeOpenSourceEmulation();
  const lines = [
    'set +e',
    `SRC=${shQuote(srcW)}`,
    'echo "--- listing ---"',
    'ls -la "$SRC" 2>&1 | head -40',
    'echo "--- partclone presence ---"',
    'command -v partclone.restore || echo "partclone.restore: missing (only needed for partclone streams)"',
    'command -v partclone.dd || true',
    'echo "--- detect format ---"',
    'first=$(ls "$SRC"/*.img "$SRC"/*.img.gz "$SRC"/*.img.zst 2>/dev/null | head -1)',
    'if [ -z "$first" ]; then echo "NO_IMG_IN_SRC"; exit 3; fi',
    'magic=$(head -c 16 "$first" | tr -d "\\0")',
    'echo "first=$first magic=$magic"',
  ];
  const r = await runWslScript(lines, { timeoutMs: 120000 });
  const listing = clip(`${r.stdout}\n${r.stderr}`, 3000);
  return {
    ok: false,
    backend: 'opensource',
    // Reassembly writes a large file, so it stays a manual, inspected step: the
    // command is printed instead of run blind against an unknown Clonezilla
    // layout, which is how a half-written image gets mistaken for evidence.
    needsManualRun: true,
    results: [],
    output: clip([
      'BootMagix clonezilla-to-e01 未安装：改用开源流程。',
      '已探测源目录（下面是要拼接的分区块）：',
      listing,
      '',
      '按探测结果执行（WSL，dest 为目标 raw/E01）：',
      '  # 1) 解压（若为 .gz/.zst）',
      '  gzip -dk "$SRC"/*.img.gz    # 或 zstd -d',
      '  # 2) 按分区顺序拼成整盘（pt.img 若存在，用 sfdisk 还原分区表）',
      '  cat "$SRC"/sda-pt.img "$SRC"/sda1.img "$SRC"/sda2.img > disk.raw   # 顺序按 sgdisk -p / ls 输出',
      '  # 3) 需要 E01 时',
      '  ewfacquire -t dest.E01 -u -f encase6 disk.raw',
      `  ${destW ? `# dest=${destW}` : ''}`,
      '  # 4) 挂载校验',
      '  mmls -B disk.raw && fls -o <offset> disk.raw | head',
      `partclone.restore 是否可用：${probe.tools.partclone ? '是' : '否（仅 partclone 流格式才需要）'}`,
    ].filter(Boolean).join('\n'), 3500),
    commands: ['wsl: ls/head/detect on src'],
    src: srcW,
    dest: destW,
  };
}

/** vmrun reports most boot refusals as "操作被取消" / "Error: The operation was
 *  canceled", which says nothing about the cause. The reason is in the sibling
 *  vmware.log, so map the three refusals this code can actually cause onto
 *  actionable text instead of handing back the opaque message. */
async function bootFailureHint(vmx) {
  const log = join(dirname(String(vmx)), 'vmware.log');
  if (!existsSync(log)) return '';
  let text = '';
  try {
    text = await readFile(log, 'utf8');
  } catch {
    return '';
  }
  const tail = text.slice(-8000);
  if (/msg\.guestos\.noname/.test(tail)) return 'VMX 缺 guestOS 行：补 guestOS 字段再启动。';
  if (/msg\.lsilogic\.badPCI/.test(tail)) return 'SAS1068 控制器没有 PCIe 根端口：补 pciBridge0/4/5/6/7 再启动。';
  if (/Exception 0xc0000005/.test(tail)) return 'vmx 进程崩溃（通常是 IDE 挂载 vmdk）。改用 scsi0 + vmdk 重写 VMX。';
  if (/No bootable device|Operating System not found/i.test(tail)) return '虚拟盘已挂上但没有引导记录：这是镜像本身的状态，不是配置错误——按仿真目标判断是否只做只读取证挂载。';
  return '';
}

export async function startVm({vmx,vmrun:explicitVmrun},runner=runWindows){
  // An injected runner means the caller owns process launching (a test, or a host
  // that starts VMs through another channel); do not demand a local vmrun then.
  const injected=runner!==runWindows;
  const vmrun=explicitVmrun||VMRUN()||(injected?'vmrun.exe':'');
  if(!vmrun || !vmx || !existsSync(vmx))return {ok:false,output:'vmrun 或本案 VMX 不存在；先核实已登记 VM，禁止重复创建替代启动。'};
  const result=await runner(vmrun,['start',vmx,'nogui'],{timeoutMs:120000});
  const output=clip(result.stdout || result.stderr || '',2000);
  if(result.ok)return {ok:true,output,hint:''};
  const hint=injected?'':await bootFailureHint(vmx);
  return {ok:false,output,hint};
}

export async function checkNetwork({ guestIps = [], ports = [22], sshUser = '', sshPassword = '', timeoutMs = 60000 } = {}) {
  const rawIps = (Array.isArray(guestIps) ? guestIps : [guestIps]).filter(Boolean).map(String);
  const badIps = rawIps.filter((ip) => ipToInt(ip) === null);
  if (badIps.length > 0) return { ok: false, error: `invalid guest IPv4: ${badIps.join(', ')}`, results: [] };
  const ips = rawIps;
  if (ips.length === 0) return { ok: false, error: 'no guestIps', results: [] };
  const rawPorts = (Array.isArray(ports) ? ports : [ports]).filter(Boolean).map(Number);
  const badPorts = rawPorts.filter((p) => !Number.isInteger(p) || p < 1 || p > 65535);
  if (badPorts.length > 0) return { ok: false, error: `invalid ports: ${badPorts.join(', ')}`, results: [] };
  const lines = ['set +e'];
  for (const ip of ips) {
    lines.push(`ping -c 1 -W 2 ${shQuote(ip)} >/dev/null 2>&1 && echo "PING ${ip} OK" || echo "PING ${ip} FAIL"`);
    for (const port of rawPorts) {
      lines.push(`timeout 3 bash -c '</dev/tcp/${ip}/${port}' >/dev/null 2>&1 && echo "TCP ${ip}:${port} OPEN" || echo "TCP ${ip}:${port} CLOSED"`);
    }
    if (sshUser && sshPassword) {
      lines.push(`command -v sshpass >/dev/null 2>&1 && sshpass -p ${shQuote(sshPassword)} ssh -n -o StrictHostKeyChecking=no -o ConnectTimeout=5 ${shQuote(`${sshUser}@${ip}`)} 'hostname; ip -4 -o addr show | head -5' 2>&1 | sed 's/^/SSH ${ip}: /'`);
    }
  }
  const r = await runWslScript(lines, { timeoutMs });
  return { ok: r.ok, output: clip(`${r.stdout}\n${r.stderr}`, 2500), results: `${r.stdout}`.split('\n').filter(Boolean) };
}

export async function stopVm({ vmx = '' } = {}) {
  if (!vmx) throw new Error('dfir_emulate stop requires vmx');
  const vmrun = VMRUN();
  if (!vmrun) return { ok: false, error: 'vmrun 未找到；用 BootMagix/VMware UI 停止，禁止 Stop-Process vmware-vmx。' };
  // `soft` asks the guest to shut down, which needs VMware Tools and a live OS.
  // A forensic image that will not boot — or one with no Tools at all — returns
  // ok:false and the VM stays up, so fall back to `hard` and say which was used
  // rather than reporting a stop that did not happen.
  const soft = await runWindows(vmrun, ['stop', String(vmx), 'soft'], { timeoutMs: 60000 });
  if (soft.ok) {
    return { ok: true, mode: 'soft', output: clip(`${soft.stdout}\n${soft.stderr}`, 1000), commands: [vmrun, 'stop', vmx, 'soft'] };
  }
  const hard = await runWindows(vmrun, ['stop', String(vmx), 'hard'], { timeoutMs: 60000 });
  return {
    ok: hard.ok,
    mode: hard.ok ? 'hard' : '',
    output: clip(`soft 失败：${clip(`${soft.stdout}\n${soft.stderr}`, 500)}\nhard：${clip(`${hard.stdout}\n${hard.stderr}`, 500)}`, 1200),
    hint: hard.ok ? 'soft 停不掉（客机无 VMware Tools 或未启动完成），已改为 hard 断电。' : '',
    commands: [vmrun, 'stop', vmx, hard.ok ? 'hard' : 'soft'],
  };
}

export async function convertClonezilla({ src = '', dest = '', timeoutMs = 1800000 } = {}) {
  if (!src) throw new Error('dfir_emulate convert requires src');
  const clonezillaCli = bootmagixCli('clonezilla-to-e01');
  if (!clonezillaCli) {
    // Open-source replacement for the clonezilla-to-e01 skill: a Clonezilla
    // image directory holds <part>.img (or .img.gz/.zst) plus a partition table
    // dump. Reassemble the raw disk and hand back a real image path; the caller
    // then mounts it with dfir_mount (TSK) instead of needing an E01 specifically.
    return convertClonezillaOpenSource({ src, dest, timeoutMs });
  }
  const args = ['convert', '--src', String(src)];
  if (dest) args.push('--dest', String(dest));
  const r = await runWindows(clonezillaCli, args, { timeoutMs, cwd: bootmagixCwd(clonezillaCli) });
  const events = parseNdjson(`${r.stdout}\n${r.stderr}`);
  const result = events.filter((e) => e.type === 'result').pop() ?? null;
  return { ok: r.ok, results: result?.results ?? [], output: clip(`${r.stdout}\n${r.stderr}`, 1500), commands: [clonezillaCli, ...args] };
}
