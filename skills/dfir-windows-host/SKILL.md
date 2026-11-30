---
name: dfir-windows-host
description: Windows 主机取证：火眼案件查询与索引状态、注册表、EVTX、Prefetch/Amcache/Shimcache/BAM、LNK/JumpList、USN/MFT、浏览器与内存；WSL 可读 NTFS 但复杂 NTFS/RAID 回 Windows。
whenToUse: 检材是 Windows 主机/分区/注册表 hive/EVTX，或需要在火眼 `/case/` 中查 Windows 解析结果时。
---

# Windows 主机取证

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。

## 1. 火眼优先（如果案件已经导入）

路径取自本机探测结果，不要照抄：`dfir_check` 的 `工具：火眼` 与 `火眼不可用` 说明，或
`dfir_tools find '火眼'` 报的 `path`。未安装（`present:false`）就按 `skills/contracts/ges-case-management` 降级。

```powershell
$GES = '<dfir_check 报的 ges 路径>'
& $GES status
& $GES ls /case/
& $GES grep "关键词" --syntax keyword --path /case/
& $GES read /case/<...>/data.csv --offset 0 --limit 100
& $GES search "转账记录" --max-results 10
```

铁律：

- `/case/`、`/evidence_mounts/` 是 GES 虚拟路径，只能用 `ges` 读，不能用本地 `Read/Glob/Grep`。
- 引用 `/case/` 记录用 `ges read` 顶部完整基址 + 行号：
  `[[1]](Goldeneyes://<case_number>/<node_id>#<行号>)`，示例值不可照抄。
- 需要 pandas/sqlite3 分析：`ges copy ... --dest artifacts/`，再本地处理。
- `ges status` 失败：先 `ges case ls`，再启动火眼/`case open`；不要重复导入检材。

### 1.1 索引状态（keyword 的前置）

```powershell
& $GES index status --json
& $GES index build --wait          # 索引未建/过期时；文档内容加 --documents
& $GES grep "关键词" --syntax keyword --path /case/
```

- keyword 只在 `index_state=current` 且 `index_coverage=covered` 时能支撑否定结论；
  否则先建索引，或退到有界 regex/文件物化搜索。
- `/evidence_mounts/` **不支持 keyword**，只能显式 `--syntax regex`。
- 零命中不是“不存在”：写清索引状态、检索面、排除清单。

## 2. 注册表（离线 hive）

hive 文件在 `Windows/System32/config/`、`Users/<user>/NTUSER.DAT`：

- 系统信息：`SOFTWARE\Microsoft\Windows NT\CurrentVersion`（ProductName、CurrentBuild、InstallDate）
- 时区：`SYSTEM\CurrentControlSet\Control\TimeZoneInformation`
- 计算机名：`SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName`
- 网络：`SOFTWARE\Microsoft\Windows NT\CurrentVersion\NetworkList\Profiles`（WiFi SSID/时间）
- 用户：`SAM\Domains\Account\Users`、`SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList`
- 持久化：`Run/RunOnce`、`Services`、`Winlogon`、`Image File Execution Options`
- USB：`SYSTEM\CurrentControlSet\Enum\USBSTOR`
- 最近文件：`NTUSER.DAT\...\Explorer\RecentDocs`、`UserAssist`、`ComDlg32`

没有 Registry Explorer 时，用 Python `regipy`（若已装）或火眼注册表视图；每个键给 LastWrite。

### 2.1 四个「一句话就能问，却满盘找」的落点

比赛题高频，按下面顺序取，**一次命令打三个键**比逐题重开快得多：

| 题面 | 第一落点（先试这个） | 拿不到时 |
| --- | --- | --- |
| 网卡 MAC | `SYSTEM\ControlSet00X\Control\Class\{4d36e972-e325-11ce-bfc1-08002be10318}\<000N>\NetworkAddress`（被驱动覆盖时才有值） | ② 同一检材里的 pcap：ARP / DHCP Request 的 chaddr、EAPOL 帧源地址，一帧就够；③ `wbem\Repository`（Win32_NetworkAdapter.MACAddress，慢）；④ 火眼网卡解析视图。**不要**用 `NetworkList`（那里只有 SSID） |
| 系统内部版本号 | `SOFTWARE\Microsoft\Windows NT\CurrentVersion`：`CurrentBuild` + `UBR`（如 19045 + 3803 → 19045.3803）；`BuildLab`/`BuildLabEx` 带完整串 | `SYSTEM\...\Windows\Update\` 或 `winsxs` 目录名 |
| 开机口令 | `SAM\Domains\Account\Users\<RID>\V` 的 hash + `SYSTEM\...\bootkey`（`JD`/`Skew1`/`GBG`/`Data`）→ hashcat `-m 1000`（NT）先跑 rockyou+规则 | ① `SOFTWARE\...\Winlogon` 的 `DefaultPassword`（明文，只有自动登录时才留）；② 自动登录脚本 `AutoAdminLogon`+`DefaultUserName` 指向的凭据文件；③ 空/无密码要看 `V` 的 LM/NT 是否全 0 |
| 用户列表 / 最后登录 | `SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\<SID>\ProfileImagePath` | `SAM\...\Users\Names`；`Users/` 目录 mtime |

取 hive 时别用 `icat` 拼路径：先 `fls -o <扇区> <E01>` 拿 `Windows` 的 inode，再逐级 `fls -o <扇区> <E01> <inode>`。取出来立刻核对大小（SAM 通常 64 KB–1 MB，SYSTEM 10–30 MB），**大小明显不对就是取残了**，换 `dfir_tools extract` 或 `icat` 重取——残 hive 解析会「成功」但字段缺一半。

**读 hive 要定向，不要全量 grep。** `reglookup <hive> | grep` 在 76 MB 的 SOFTWARE 上是 2–5 分钟的分钟级动作（2026-11-30 实测：一次动作跑满 94 s 才出半截，改全量 dump 直接 900 s 超时），而且 CSV 全量进管道会把 I/O 打满：

```text
reglookup -p "/Microsoft/Windows NT/CurrentVersion" <SOFTWARE>    # 首选：只出子树，各版本通用，路径用正斜杠
reglookup -p "/ControlSet001/Control/ComputerName" <SYSTEM>
hivexget <SOFTWARE> 'Microsoft\Windows NT\CurrentVersion' CurrentBuild            # 单值最快
printf 'cd \\Microsoft\\Windows NT\\CurrentVersion\nlsval\n' | hivexsh <SOFTWARE>  # hivexsh 的路径是反斜杠
```

**`hivexsh -c "…"` 在本机不存在**（实测 `hivexsh: invalid option -- 'c'`，该版本只有 `[-dfwu]`）；`ls` 不能带参数（`ls /` 报 `'ls' command should not be given arguments`）；`cd /Microsoft/...` 用正斜杠报 `subkey not found`。三条都踩过，直接用上面的 `reglookup -p` 最省事。

先确认键名：离线 hive 里只有 `ControlSet001`，**没有 `CurrentControlSet`**（那是运行时的符号链接），写错就是空结果。

## 3. 事件日志（EVTX）

```powershell
Get-WinEvent -Path .\Security.evtx -Oldest |
  Select-Object -First 20 TimeCreated,Id,ProviderName,Message
```

关键事件：

- 4624 登录（LogonType 2/3/10）、4625 失败、4634 注销
- 4672 特权登录、4688 进程创建（需审计策略）
- 7045 服务安装、4698 计划任务、4720 创建用户
- 1102 日志清除（强信号）
- PowerShell 4103/4104 脚本块

## 4. 执行痕迹

| 伪影 | 位置/用途 |
|---|---|
| Prefetch | `Windows/Prefetch/*.pf`：首次/末次执行、次数 |
| Amcache | `Windows/AppCompat/Programs/Amcache.hve`：安装/执行过的程序 |
| Shimcache | `SYSTEM\...\AppCompatCache`：曾存在的可执行文件（≠执行） |
| BAM/DAM | `SYSTEM\...\Services\bam\State`：按用户记录执行 |
| LNK/JumpList | `Users/<u>/AppData/Roaming/Microsoft/Windows/Recent`、`AutomaticDestinations` |
| USN | `$Extend\$UsnJrnl:$J`：文件增删改（需解析） |
| MFT | `$MFT`：文件名、时间戳、大小、父目录 |

每个执行结论至少两个独立来源；`$SI` 与 `$FN` 时间戳不一致是 timestomp 信号。

## 5. 磁盘镜像：WSL 与 Windows 的分工

WSL 已补 NTFS 能力（2026-10-24 实测）：

```bash
# raw NTFS：TSK 直接分析（含删除/未分配）
fls -f ntfs -r -p /mnt/ewf/ewf1
fls -f ntfs -r -d /mnt/ewf/ewf1

# 或 ntfs-3g 只读挂载
ntfs-3g -o ro /dev/loop0p2 /mnt/case
```

- 简单 NTFS raw/E01 可在 WSL 只读分析；E01 先 `ewfmount` 拿 `ewf1`，再 `fls`/`ntfs-3g`。
- **复杂/损坏 NTFS、动态磁盘、RAID、深度恢复仍回 Windows 图形工具**：FTK Imager / X-Ways / UFS Explorer。
  它们的安装路径随机器不同，**不要写死**：先 `dfir_tools find` 查 `ftk`/`xways`/`ufs`，或 `dfir_check` 报的
  `工具根（只读豁免）`；确认没装就用 WSL 侧 `fls -f ntfs` + `blkls` 顶住，并在报告里写明“图形工具缺失”这一限制。
- 挂载细节与清理见 `dfir-wsl-mount`；不要把 NTFS 挂成可写，不要跑 `chkdsk`/`ntfsfix`。

## 6. 内存（Windows）

```powershell
# vol：Windows 侧 PATH 或 WSL 后端，dfir_check 会报实际 backend
vol -f <mem.raw> windows.info
vol -f <mem.raw> windows.pslist
vol -f <mem.raw> windows.netscan
# MemProcFS：未安装时跳过，不要拼一个猜测路径去执行
dfir_tools find 'memprocfs'   # 报 present/path；present=false 就只用 vol
```

- MemProcFS 挂载 `M:\` 看进程/网络/文件系统全景；Vol3 做精确字段与可复现。
- 深挖顺序、符号与 `.vmem`/swap 交叉见 `dfir-memory-volatility3`。

## 7. 常见坑

- **火眼解析结果不是本地文件**：`/case/` 下 `data.csv` 是虚拟视图，复制才能用 pandas。
- **索引未建**：keyword 零命中先看 `index_state/index_coverage`，不要写“没有”。
- **时间戳**：`$MFT`/USN 是 UTC；Prefetch/LNK 可能带本地时区；跨源对齐前先确认。
- **Shimcache ≠ 执行**；Amcache 也要与 Prefetch/BAM 交叉。
- **EVTX 被清空**：查 1102、Security 缺口、System 里的服务安装。
- **浏览器**：Chrome/Edge 的 `History`、`Login Data`、`Web Data` 是 SQLite；复制含 `-wal`/`-shm` 的整组。
- **WSL 不是万能**：复杂 NTFS/RAID/损坏卷直接回 Windows，别在 WSL 反复试错。
