/** The open-source emulation chain: VMX shape, guestOS detection, probe shape.
 *
 *  None of these assertions are stylistic. Workstation 17 on this host refuses
 *  to boot a VMX that omits `guestOS` (`[msg.guestos.noname]` then `VMX exit
 *  (0)`, which vmrun reports as the opaque "操作被取消"), crashes outright when
 *  the disk is on `ide0:0` (`Exception 0xc0000005`), and cannot attach the
 *  lsisas1068 controller without PCIe root ports (`[msg.lsilogic.badPCI]`).
 *  Each was measured, so each is pinned here: a "cleanup" that deletes one of
 *  these lines reintroduces a boot failure that no unit test would otherwise see.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { openSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeEmulation, probeOpenSourceEmulation, createVm } from '../lib/emulate.js';
import { skip } from './preconditions.mjs';

const dir = await mkdtemp(join(tmpdir(), 'dfir-emu-os-'));
try {
  // --- probe shape: a missing vendor CLI is a backend, not a hard failure ----
  const probe = await probeEmulation();
  assert.ok(['vendor', 'opensource', 'none'].includes(probe.backend), `backend 必须是三者之一，实际 ${probe.backend}`);
  assert.equal(typeof probe.ok, 'boolean');
  assert.ok('opensource' in probe, 'probe 必须报开源链，否则调用方分不清"没装 BootMagix"和"没有替代"');
  if (probe.backend === 'opensource') {
    assert.ok(probe.ok, '开源链可用时 ok 必须为 true：否则调用方会当整条仿真链不可用');
    assert.ok(probe.opensource.vmrun, '开源链必须解析出 vmrun');
  }

  // --- guestOS detection drives the VMX line that VMware refuses to omit ----
  const raw = join(dir, 'disk.raw');
  const fd = openSync(raw, 'w');
  // NTFS OEM id lives at offset 3; a zeroed image has no such signature.
  writeSync(fd, Buffer.alloc(64 * 1024 * 1024));
  closeSync(fd);

  const emu = await probeOpenSourceEmulation();
  assert.equal(typeof emu.ready, 'boolean');
  assert.ok(Array.isArray(emu.missing), 'missing 必须是数组，调用方直接拼进提示');

  // --- the generated VMX carries every measured bootstrap requirement ------
  if (emu.ready) {
    const created = await createVm({
      imagePaths: [raw],
      name: 'vmx-shape',
      cpu: 1,
      memory: 512,
      nic: ['hostonly'],
      savePath: join(dir, 'vms'),
      noStart: true,
      timeoutMs: 300000,
    });
    assert.ok(created.ok, `createVm 应成功：${created.output}`);
    assert.equal(created.backend, 'opensource', '没有厂商 CLI 时必须自报开源后端，而不是冒充 BootMagix');
    const vmx = await (await import('node:fs/promises')).readFile(created.vmx, 'utf8');
    assert.match(vmx, /^guestOS = "/m, 'VMX 必须有 guestOS：缺它会 [msg.guestos.noname] 直接退出');
    assert.match(vmx, /^pciBridge0\.present = "TRUE"/m, 'VMX 必须有 pciBridge0：SAS1068 在 virtualHW 20 上需要 PCIe 根端口');
    for (const n of ['4', '5', '6', '7']) {
      assert.match(vmx, new RegExp(`^pciBridge${n}\\.virtualDev = "pcieRootPort"`, 'm'), `pciBridge${n} 必须是 pcieRootPort`);
      assert.match(vmx, new RegExp(`^pciBridge${n}\\.functions = "8"`, 'm'), `pciBridge${n} 必须声明 8 个 function`);
    }
    assert.match(vmx, /^scsi0\.virtualDev = "lsisas1068"/m);
    assert.doesNotMatch(vmx, /^ide0:0\.present/m, '磁盘不能挂 ide0:0：vmx 会 Exception 0xc0000005 崩溃');
    assert.doesNotMatch(vmx, /^sata0:0\.present/m);
  } else {
    // Not a failure and not a pass: the host has no vmrun/qemu-img, so the VMX
    // shape cannot be observed. Must go through skip() — a bare console.log
    // plus a trailing "passed" line would count as PASS, i.e. claim a check
    // that never ran.
    skip(`开源仿真链不完整（缺 ${emu.missing.join('/')}）：无法验证 VMX 形态`);
  }

  console.log(`emulate open-source contract passed: backend=${probe.backend}, ready=${probe.ready}${emu.ready ? ', VMX 形态已校验' : ''}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
