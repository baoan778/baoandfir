# Worker 九类题型片段

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。

> 用法：Lead 把对应片段拼在 `dfir-role-worker` 的通用契约后面。每类都遵循：
> 先 `dfir_kb` 查适用性 → 再 `dfir_*` 工具 → 最后 shell；大输出落 `artifacts/`；每条结论 `dfir_note`。

## 1. win-host

```text
先定系统 profile：build / install date / computer name / timezone / accounts。
注册表：SAM、SYSTEM、SOFTWARE、NTUSER.DAT；重点 Run/RunOnce、Services、Winlogon、
IFEO、USBSTOR、RecentDocs、UserAssist、ComDlg32、TimeZoneInformation。
EVTX：4624/4625/4627/4634/4647/4672/4688/4698/4720/7045/1102；给 channel + record id + 时间。
执行痕迹：Prefetch（末次运行+次数）、Amcache、Shimcache、BAM/DAM、LNK/JumpList、USN、$MFT。
每个执行结论至少两个独立来源；没查的 hive/日志/时间窗写进 coverage。
```

坑：`$SI` vs `$FN`；Shimcache ≠ 执行；LastWrite 可能是登录时间；EVTX 被清本身是发现。

## 2. memory

```text
先 dfir_memory info 确认 OS/KDBG/symbol/timezone；再 pslist/netscan/cmdline/malfind/dumpfiles。
进程：PID/PPID/start；网络：五元组+状态；注入：VAD/保护/dump 内容；文件：dumpfiles + hash。
与磁盘交叉：镜像路径回磁盘找 Prefetch/Amcache；连接回 PCAP；hive 与磁盘 SYSTEM/SOFTWARE 对比。
工具：`dfir_check` 报的 vol backend（windows PATH / WSL vol），或 `dfir_tools find 'vol'`；
MemProcFS 存在时做全景，不存在就只用 vol（`dfir_tools find 'memprocfs'` 先确认）。
```

坑：symbol 不匹配返回空；内存 smear；lsass 正常读取也可能误报；进程已退出只剩池扫描。

## 3. pcap

```text
先 dfir_pcap summary 看时间范围/协议/内外网；再 flows/http/dns/stream/extract。
HTTP：host/URI/状态码/body 长度；DNS：qname + answer；TLS：SNI/证书/JA3（若可得）；
对象导出后算 SHA-256，file 判类型；C2 给周期/包大小/方向/心跳 URI 中至少两类证据。
tshark 原生命令用于工具覆盖不到的自定义过滤。
```

坑：TCP 重组不完整；抓包截断；NAT 导致内外 IP 误判；加密流量只能给元数据。

## 4. linux-server

```text
先 WSL 只读挂载（见 dfir-wsl-mount）：ewfmount → losetup -f --show --read-only --partscan
→ mount -o ro,noload；LVM 用 vgchange -ay --readonly（激活会写元数据，能离线就离线）。
日志：/var/log/auth.log、secure、syslog、nginx/apache access；journal 用 journalctl --directory/--file。
持久化：passwd/shadow（UID=0 非 root）、sudoers、authorized_keys、cron、systemd unit、ld.so.preload。
WebShell：grep eval/assert/base64_decode/shell_exec + 上传目录按时间排序 + access.log POST。
服务仿真另开工单（emulation），不在本工单起服务。
```

坑：可写挂载；ext4 journal replay；docker overlay 掩盖宿主；日志轮转；时区。

## 5. database-app

```text
先 dfir_sqlite info 看 WAL/shm；再 tables/schema/query（只读 SELECT/WITH/PRAGMA）。
SQLite：.db + -wal + -shm 整组复制；时间字段先 select typeof(ts), ts limit 5；
删除恢复：PRAGMA freelist_count、未分配页、sqlite3 .recover；结果标“恢复值”，不冒充当前值。
SQLCipher：Windows 侧 `dfir_tools find 'sqlcipher'` 查（未装则为 null），WSL 侧 `sqlcipher`；都能执行 `PRAGMA key`。
MySQL：复制数据目录副本；ibd2sdi 提结构；mysqlbinlog 还原增删改；不要在原目录起 MySQL。
```

坑：WAL 未应用；时间单位秒/毫秒/微秒；应用层加密；大表不要 `SELECT *`。

## 6. mobile-app

```text
先确认检材类型：iOS 备份 / Android Backup / MIUI .bak / 手机镜像 / APP 数据目录。
iOS：Manifest.plist 看加密；Manifest.db 查 Files；`_DEC` 文件覆盖并改加密标志；
SMS/CallHistory/WeChat/Keychain 按路径取。
Android：`adb backup` 的 .ab（v5 带加密）先解包；/data/data/<pkg>/databases + shared_prefs；
MIUI `.bak` 用 7z/abe 解包；微信/QQ DB 可能 SQLCipher，密钥来源（IMEI+uin/内存）要写清。
APK 代码/运行时走 dfir-app-analysis（Thunder CLI / jadx / Frida）。
```

坑：备份加密；`_DEC` 是否解对；app 沙箱；Android 加密；删除数据；时区。

## 7. emulation

```text
输入：服务器镜像/Web 根目录/数据库/配置；先复制副本或 overlay，原检材只读。
网络：断网或仅内网；需要出网时先问 Lead；仿真结果标 derived。
启动：记录启动命令、服务、端口、时间；交互证据用截图 + HTTP 请求/响应 + DB 查询。
与静态证据对比：仿真看到的行为不等于“当时一定发生”；差异写进 gaps。
BootMagix/VMware 细节见 dfir-emulation-boot。
```

坑：写原检材；malware 出网；时间偏移；缺依赖；动态状态污染；证书/SAN 写死的 IP。

## 8. stego-encoding

```text
先 file / strings / exiftool / xxd 判类型，再 binwalk -Me 看嵌套，再 foremost 做 carving。
图片：pngcheck -7t；steghide info/extract；F5 用 java Extract；LSB 先看通道/调色板。
压缩/加密：7z l 看头；VeraCrypt/BitLocker/LUKS/SQLCipher 见 dfir-encryption-stego。
每层记录：输入文件 hash、命令、offset、输出 hash、层序（先解压还是先解码）。
```

坑：盲目爆破；把压缩当加密；层序错；破坏性提取；元数据时间；LSB 假阳性。

## 9. timeline

```text
先统一 UTC，保留原始时区和精度；dfir_timeline 合并 notes/CSV；外部源用 sources。
时间源：$MFT/USN（UTC）、EVTX（UTC 存储/本地显示）、Prefetch/Amcache（执行）、
auth/journal、PCAP（UTC）、内存（系统时间）。
冲突单列：SI vs FN、EVTX vs auth.log、内存 vs PCAP、日志缺口/1102、时钟漂移。
Plaso/psort 可选：先 `command -v psort`；没有就手工 CSV，不要假装跑过。
```

坑：本地时间 vs UTC；epoch 单位；FAT/NTFS 精度；日志写入时间 vs 事件时间；DST。
