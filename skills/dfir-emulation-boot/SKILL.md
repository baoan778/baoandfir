---
name: dfir-emulation-boot
description: 取证仿真启动：BootMagix 镜像转 VM/Clonezilla 转 E01、VMnet IP preflight、启动顺序与账户策略；先断言网段再建 VM，证书 IP 不改。
whenToUse: 需要把 E01/raw/VMDK 启动起来看账户/服务/运行时数据，或仿真网络不通、证书 IP 校验失败时。
---

# 仿真启动（BootMagix + VMware）

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。

## 0. 先探测后端（缺一即停）

```powershell
Get-Process BootMagix*, master, vmware-vmx -ErrorAction SilentlyContinue
sc query dokan2
# vmrun 路径随机器不同：dfir_tools find 'vmrun' 或 dfir_emulate probe
& '<vmrun 路径>' list
```

- 未装 BootMagix（`dfir_tools find 'bootmagix'` → `present:false`）时**整节跳过**，按 `skills/contracts/create-vm` 用 `vmrun` + `qemu-img` 手工建机。
- 装了的话：BootMagix master 未跑就先启动其主程序（管理员），不要直接猜 CLI 端口。
- 两个 `bootmagix-cli.exe` **不是同一个构建**（路径由 `dfir_emulate probe` / `dfir_tools find` 报）：
  - `<BootMagixV4>/skills/clonezilla-to-e01/bootmagix-cli.exe` → 只有 `convert` / `info`
  - `<BootMagixV4>/skills/create-vm/bootmagix-cli.exe` → 只有 `create` / `get-ip`
- 磁盘空间：默认 `--save-path D:\vms`；C 盘 <20 GB 时不要省略。
- 优先用 `dfir_emulate`（probe/preflight/create/get-ip/network/stop/convert）；create/stop/convert 需 `confirm=true`，不自动提权。

```powershell
# Clonezilla → E01：先 info 看盘名/大小，再 convert（多盘串行）
$CZ = '<clonezilla-to-e01/bootmagix-cli.exe 路径>'   # 由 dfir_emulate probe 报出
& $CZ info --src '<Clonezilla目录>'
& $CZ convert --src '<Clonezilla目录>' --dest 'D:\cases\e01'
```

## 1. IP preflight（建 VM 之前）

按顺序做完再 `create`，禁止背 VMware 默认值：

```powershell
# 1) 宿主 VMnet 全表（每张网卡都读，不要只看 VMnet1）
Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object InterfaceAlias -like 'VMware Network Adapter*' |
  Select-Object InterfaceAlias,IPAddress,PrefixLength
ipconfig /all
netsh interface ip show config
```

```text
# 2) 从检材提取靶机静态 IP（不要用 get-ip 猜静态机）
config/node.json / netplan /etc/netplan/*.yaml / /etc/hosts / 证书 SAN
openssl x509 -in server.crt -noout -text | grep -A1 'Subject Alternative Name'
```

```text
# 3) 断言 guest_subnet ⊆ host_adapter_subnet
# 例：guest 192.168.91.100/24 → 宿主必须有 192.168.91.0/24
```

不成立时的阶梯（从低风险到高风险）：

1. **同一 VMnet**：两台靶机必须同 hostonly 或同 NAT；跨 VMnet 是二层隔离，加路由/别名无效。
2. **宿主加次级地址**：管理员执行，例
   `netsh interface ip add address "VMware Network Adapter VMnet1" 192.168.91.1 255.255.255.0`；
   不自动提权，检测到 `requires elevation` 立刻问用户，最多重试 1 次。
3. **改 VMnet 子网**：会影响该网段其他 VM，先 `ipconfig` 全表确认没有同网段多接口。
4. **单机自环**：证书/SAN 写死原 IP 时不要改 IP；在 guest 内
   `ip addr add <原IP>/32 dev lo`，把对端服务复刻到本机，`node.json` 一个字不改。

## 2. 创建 VM

```powershell
& '<create-vm/bootmagix-cli.exe 路径>' create `
  --image 'Z:\案件\Server01.E01' --name dq-s01 --save-path 'D:\vms' `
  --cpu 2 --memory 4096 --nic hostonly --account-action prompt --timeout 60m
```

- 输出是 NDJSON：**不要接 `| tail` / `| head`**（缓冲会吞流、空等）；用后台 job 原生读取。
- 账户：检测到 Windows 明文密码时 `type=prompt` + **exit 10**；只回账户名与
  `keep/reset/skip` 选项，由用户选；明文密码/NThash 不落盘、不进报告。
  `--account-action prompt` 是 CLI 默认；走 `dfir_emulate` 时 `accountAction` 只收 `keep/reset/skip`。
- `--nic` 默认 `hostonly`；静态 IP 靶机不要指望 `get-ip`（它只查 VMware DHCP 租约）。
- `create` 会改 guest 账户/可能挂 `boot.iso`，不是纯只读；先确认这是分析副本。

## 3. 引导校验（不是“进程起来就算”）

```powershell
Get-Item 'D:\vms\dq-s01\*.vmem' | Select-Object Name,Length    # 4 GB 左右
Get-ChildItem 'D:\vms\dq-s01\*.vmdk' | Select-Object Name,Length
Select-String -Path 'D:\vms\dq-s01\vmware.log' -Pattern 'PowerOn'
```

```bash
wsl -d $D -- bash -lc "sshpass -p '<pw>' ssh -n -o StrictHostKeyChecking=no root@<guest> \
  'hostname; ip -4 -o addr show dev ens33; systemctl is-enabled dq-bootstrap; systemctl is-active dq-bootstrap; ls -la /opt/<业务目录>'"
```

- 判据：`hostname` 与原系统一致 + 关键目录存在；不一致可能是 `boot.iso` 修复盘，改引导顺序重来。
- `TOOLS_STATUS_UNMANAGED` = 没装 VMware Tools，`vmrun` 客户机操作不可用，只能 SSH。
- 远程执行一律 `ssh -n` + `</dev/null`；含中文/空格的路径落 ASCII 脚本再跑。

## 4. 启动顺序与验证

```text
BootMagix master → create（后台读 NDJSON）→ 等 guest 真正引导
→ 宿主有同网段地址 → 解密侧服务（9443/9000）→ 主站 bootstrap（disabled，手动 start）
→ 运行时明文 / DB key / 业务库
```

```bash
# 宿主 / WSL 连通性
ping <guest>
wsl -d $D -- bash -lc "timeout 3 bash -c '</dev/tcp/<guest>/22' && echo SSH_OK"
# mTLS 门：无客户端证书应返回 400，而不是 200/连接拒绝
curl -sk https://<guest>:9443/healthz | head -3
```

- 解密侧先起、主站后起；顺序颠倒常见“service active 但 `/run/...` 不存在”（fail-closed）。
- 证书/SAN/`node.json` 写死 IP 时：**不要改 IP**；走 §1 的单机自环或让宿主持同网段地址。
- 动态产物标 `derived`；原检材只读；截图/请求响应/DB 查询落 `artifacts/emulation/`。

## 5. 停止与清理

```powershell
& '<vmrun 路径>' stop 'D:\vms\dq-s01\dq-s01.vmx'   # vmrun 由 dfir_tools find 报出
```

- **禁止** `Stop-Process -Name vmware-vmx -Force`：会同杀其他 VM；只按 vmx 路径/ID 停。
- 清理挂载：`umount` → `vgchange -an <vg>`（若 LVM）→ `losetup -d` → `fusermount -u /mnt/ewf`。
- 代码/配置/密码材料：报告只写“已获取/已检测到”，不贴明文。

## 6. 常见坑

- VMnet1 出厂值不是 91 段（本机实测 192.168.150.1）；先读再断言。
- 静态 IP 靶机 `get-ip` 必然空；不要因此反复重建。
- 跨 VMnet 加 `/32` 别名只解决同广播域 ARP，不解决二层隔离。
- `create` 接管道会 11 分钟零输出；用 job + `job_output`。
- 预建 FIFO/socket/锁文件会让目标程序自己 `mkfifo` 失败秒退；不要预建。
- 未知镜像先 `docker image inspect --format '{{.Config.Entrypoint}}'`，不要用 `sh -c` 硬套。
