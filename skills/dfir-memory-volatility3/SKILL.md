---
name: dfir-memory-volatility3
description: Windows 内存镜像分析：dfir_memory 的 6 个 action、Volatility 3 2.28 与 MemProcFS 5.14 的插件顺序、符号表、进程/网络/注入/文件、.vmem/swap 交叉验证。
whenToUse: 检材是 .raw/.dmp/.mem/.vmem 内存镜像，或题目要求分析进程、网络连接、内存中的恶意代码/密码时。
---

# 内存取证（Windows）

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。

## 0. 先分清工具能力

`dfir_memory` 只有 **6 个 action**：

```
dfir_memory({ image, action: "info" })       // 系统版本 / KDBG / 时区
dfir_memory({ image, action: "pslist" })     // 进程
dfir_memory({ image, action: "netscan" })    // 网络
dfir_memory({ image, action: "cmdline" })    // 命令行
dfir_memory({ image, action: "malfind" })    // 注入候选
dfir_memory({ image, action: "dumpfiles", pid: 1234 })
```

`pstree` / `dlllist` / `handles` / `hivelist` / `hashdump` / `svcscan` **不在工具里**，
必须用原始 `vol` 命令（见 §2）。不要把卡面当工具能力。

完整输出写 `<case>/artifacts/memory/<时间>-<action>/`，工具只回行数与摘要。

## 1. 镜像、工具与符号

| 工具 | 定位方式 | 用途 |
|---|---|---|
| Volatility 3（Windows） | `dfir_check` 的 `vol` + `backend`；或 `dfir_tools find 'vol'` | 主分析 |
| Volatility 3（WSL） | 同上，`backend: wsl` 时路径是 WSL 内 `/usr/local/bin/vol` | 交叉验证 / Linux 符号 |
| MemProcFS | `dfir_tools find 'memprocfs'`；`present:false` 就**只用 vol** | `M:\` 全景视图 |

> 迁移提示：旧版本卡写死过 `C:\Users\asus\...`、`E:\Tools\...` 等路径，换机器后全部失效。
> 现在一律先探测再执行；探测不到就是缺口，不要拼一个猜测路径去 spawn。

- 类型：raw（最常见）、lime、crash dump、hiberfil；`file` 或头部魔数确认。
- Vol3 符号：先看 `vol --help` 报的默认符号目录，和 `~/.cache/volatility3/symbols`；
  有离线 `windows.zip` 就 `--symbols <目录>` 指定，不要盲目联网下载（比赛可能断网）。
  符号缺失时 `windows.info` 会报 `Unsatisfied requirement` 而不是空结果——按该提示补符号再重跑。
- 先 `windows.info` 确认系统版本、KDBG、时区偏移。

## 2. 分析顺序（先广后深）

```powershell
vol -f <mem> windows.info
vol -f <mem> windows.pslist
vol -f <mem> windows.pstree
vol -f <mem> windows.cmdline
vol -f <mem> windows.netscan
vol -f <mem> windows.dlllist --pid <pid>
vol -f <mem> windows.malfind
vol -f <mem> windows.handles --pid <pid>
vol -f <mem> windows.dumpfiles --pid <pid>
vol -f <mem> windows.hivelist
vol -f <mem> windows.hashdump
```

按需追加：`windows.svcscan`、`windows.registry.printkey`、`windows.filescan`、
`windows.mftscan`（若符号支持）、`windows.modules`、`windows.driverscan`。
WSL 交叉：`wsl -d $D -- vol -f <mem> windows.pslist`（Linux 内存用对应符号；`dfir_memory` 会自动换后端）。

## 3. MemProcFS（全景）

**只有 `dfir_tools find 'memprocfs'` 报 `present:true` 时**才走这一节；否则跳过，用 vol 的 `dumpfiles`/`filescan` 替代全景。

```powershell
& $MemProcFS -f <mem.raw> -forensic 1   # $MemProcFS 取 dfir_tools find 报的 path
```

挂载后浏览 `M:\`：

- `M:\name\` 进程名视图；`M:\pid\` 句柄/模块/内存
- `M:\forensic\` 时间线、文件系统、注册表、网络
- `M:\registry\` 注册表 hive
- `M:\sys\` 系统信息

MemProcFS 适合“快速找方向”，Volatility 适合“精确取字段 + 可复现命令”，两者交叉。
`-device` 用于 PCILeech；`-forensic 1` 开启取证视图。

## 4. 常见目标

| 目标 | 做法 |
|---|---|
| 恶意进程 | `pslist/pstree` 找无父进程、路径异常、名字伪装；`cmdline` 看启动参数 |
| 进程注入 | `malfind` 找 RWX/无文件映射；dump 后看 PE 头/字符串 |
| 网络 | `netscan` 找外联 IP/端口；与 PCAP 交叉 |
| 文件落地 | `dumpfiles` 导出内存中的文件；`filescan` 找路径 |
| 注册表 | `hivelist` + `printkey`；也可 dump hive 后用 Registry Explorer |
| 密码/票据 | `hashdump`；LSASS 相关用 `mimikatz`（若规则允许）；BitLocker/LUKS 密钥用 key search |
| 时间线 | MemProcFS forensic 视图 + `windows.timeliner`（若可用） |

## 5. 与磁盘/交换文件交叉

- 进程路径 → 回磁盘找 Prefetch/Amcache/BAM 确认执行。
- 连接 → 回 PCAP 找会话内容；DNS → 回浏览器/缓存。
- hive → 与磁盘 `SYSTEM`/`SOFTWARE` 对比，识别只在内存中的改动。
- 仿真 VM 的 `.vmem`（常见 4 GB 整）可当辅助内存镜像：在 WSL 里
  `grep -aob 'db_key_hex\|index_key_hex\|password' <guest>.vmem`；
  结果标 `derived`，不冒充原始采集。
- `swap.img`/`pagefile.sys` 只作辅助：`swapon --show` 的 `USED 0B` 不代表历史页被清零；
  可 `strings -a`/`grep -aob` 搜关键标记，命中后再与内存/磁盘交叉。

## 6. 常见坑

- **符号不匹配**：`windows.info` 失败多半是符号/KDBG 问题，先 `--symbols` 指定离线包。
- **镜像不完整**：`-f` 能读但插件报错，记录“镜像不完整”，不要当成“没有该证据”。
- **时间**：内存时间戳是系统时间，可能被篡改；与磁盘/日志交叉。
- **PID 复用**：`pslist` 的 PID 只是快照；用进程对象地址/创建时间区分。
- **不要只跑 malfind**：误报多；结合 `dlllist`、`handles`、`cmdline` 与磁盘落地。
- **大镜像**：先 `info` + `pslist`，不要一上来全插件；输出落盘，上下文只留摘要。
- **`.vmem`/swap 是辅助**：标 derived；不要把“页里搜到字符串”当“当时进程一定在用”。
