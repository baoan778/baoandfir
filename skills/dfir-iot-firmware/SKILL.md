---
name: dfir-iot-firmware
description: 物联网/嵌入式固件取证：binwalk 布局与拆包、squashfs/ubifs 解包、固件头与机型版本、/etc 配置与硬编码密钥、XOR 异或侧车还原、.so 符号与字符串、设备日志库（sqlite）与 ARP/DHCP 运行痕迹。
whenToUse: 检材是 .bin/.img 固件、路由器/摄像头/音箱/车机/无人机镜像，题目问固件版本、配置、密钥、外传清单或设备行为记录时。
---

# 物联网与固件

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源，报 `present:false` 即为真实缺失，**不要拼猜测路径**去 spawn。
> 本机已登记：`wsl-binwalk`、`wsl-foremost`、`wsl-7z`、`wsl-sqlcipher`、`wsl-python3`。`unsquashfs`/`ubireader` 未登记，先在 WSL 里 `command -v unsquashfs` 确认；没有就按 §2 的 7z 退化路径走。

## 0. 边界

- 固件是**只读检材**；解包产物一律落 `work/iot/`，不写回 `A:\`。
- 不解包就直接 `strings` 整块固件——能出题面关键词，但会漏 squashed 里的文件名与路径结构。先 §1 看布局。

## 1. 布局：先看，不急着拆

```bash
binwalk 小爱音箱.bin                       # 只列签名与偏移，快
binwalk -e --run-as=root 小爱音箱.bin       # 拆包（落 _小爱音箱.bin.extracted/）
```

- 记下**每个段的偏移**：uImage/zImage 头、squashfs/ubifs/cramfs 起始、JFFS2、证书、尾部追加数据（有的题把配置贴在固件末尾）。
- 出题常问"固件文件系统类型/起始偏移/内核版本"，这些在第 1 步就能答。
- `binwalk` 拆不动时手工：`dd if=fw.bin of=root.sqsh bs=1 skip=<offset>` 再解。

## 2. 解开 rootfs

```bash
unsquashfs -d rootfs root.sqsh            # squashfs
unsquashfs -s root.sqsh                    # 只看超级块（版本/压缩算法/大小）
7z l root.sqsh && 7z x root.sqsh -orootfs  # 7z 兜底（版本/压缩不匹配时）
```

- squashfs 报 `unsupported compression` → 换 `unsquashfs -comp xz|lzma|zstd` 重试，或换新版工具。
- ubifs 用 `ubireader_extract_images` + `ubireader_extract_files`；没有就退回 `binwalk -e` 的分段结果。

## 3. 版本与机型（最快拿分的属性题）

```bash
cat rootfs/etc/os-release rootfs/etc/version 2>/dev/null
strings kernel.bin | grep -m5 -i "Linux version"
cat rootfs/etc/model* rootfs/etc/device* 2>/dev/null
```

## 4. 配置、密钥与侧车文件

```bash
grep -rIl --include='*.conf' --include='*.json' --include='*.ini' --include='*.cfg' . rootfs/etc 2>/dev/null | head -40
grep -rn --include='*.conf' -iE "key|token|secret|passwd|ssid|server" rootfs/etc | head -40
```

- **XOR 侧车**：题目给 `xxx.xor` / `push_dispatch_type` 这类文件时，说明固件里有段数据被单字节或短 key 异或过。
  ```bash
  python3 - <<'PY'
  d=open('push_dispatch_type','rb').read()
  for k in range(256):
      p=bytes(b^k for b in d[:64])
      if p.count(0)>8 or b'{' in p or p[:4] in (b'\x7fELF',b'PK\x03\x04'):
          print(hex(k), p[:32]); break
  PY
  ```
  判据：出现连续 `\x00`、`ELF`、`PK`、可读 JSON 或明文关键字即为 key。
- 硬编码密钥常在 `rootfs/etc/*.conf`、`rootfs/usr/share/*`、启动脚本 `rootfs/etc/init.d/*`、`rootfs/etc/rc.local`。

## 5. 应用二进制：只读符号与字符串

```bash
readelf -sW rootfs/usr/bin/xxx.so | grep -E "FUNC|OBJECT" | head -40   # 导出/导入符号
strings -a rootfs/usr/bin/xxx.so | grep -E "https?://|/api/|token|mbedtls|AES|md5" | head -40
file rootfs/usr/bin/* | grep ELF
```

- 题目问"某功能由哪个 .so 实现"→ 按字符串（URL/协议关键字）与符号名定位，答**相对路径 + 符号名**。
- ARM/MIPS 二进制不要在本机跑；需要逻辑就反编译（radare2/Ghidra 支持多架构）。

## 6. 运行痕迹（设备侧证据）

| 证据 | 位置 | 典型题 |
|---|---|---|
| 操作/语音日志 | `rootfs/data/**/*.db`、`rootfs/var/lib/**/*.db` | 最后一条指令、时间、触发用户 |
| 启动/服务日志 | `rootfs/var/log/*`、`rootfs/tmp/*.log` | 首次启动时间、异常重启 |
| 网络痕迹 | `rootfs/etc/hosts`、`rootfs/var/lib/dhcp/*.leases`、`/proc/net/arp` 快照 | ARP 缓存里的对端 MAC/IP、DHCP 租约时间 |
| 外传清单 | 应用目录下的 `.json/.txt/.csv`、上传队列 DB | 外传文件名列表、目标地址 |

```bash
# sqlite 日志库：先看表与时间列，再按时间倒序取
dfir_sqlite({ path: "rootfs/data/log.db", action: "tables" })
dfir_sqlite({ path: "rootfs/data/log.db", action: "query", sql: "select * from log order by rowid desc limit 20" })
```

- 时间戳单位要判：秒 / 毫秒 / 微秒（13 位多为毫秒），时区按题面（多为 UTC 或设备本地）。
- ARP 缓存答案要区分"IP↔MAC"方向，题目要哪个给哪个。

## 7. 必查项清单

- 固件 SHA-256、大小、拆包偏移
- 分区/文件系统类型 + 解包命令
- 配置项路径 + 键 + 值（逐字）
- XOR 密钥（十六进制）+ 还原后的明文片段
- .so 的路径 + 符号名 + 命中字符串
- 日志库表名 + rowid + 时间戳与时区
- 答案格式（十六进制大小写、MAC 分隔符、路径斜杠方向）

## 8. 卡住时

- 拆包失败 → 先只 `binwalk` 列签名，按偏移 `dd` 手取；再换 7z/unsquashfs 组合。
- 文件系统不认识 → `file` 判类型；`cramfs` 用 `cramfsck -x`，`jffs2` 用 `jefferson`。
- 找不到题目问的东西 → 回到题面确认是"固件里"还是"流量/主机里"的答案，跨检材关联比对硬拆快。
