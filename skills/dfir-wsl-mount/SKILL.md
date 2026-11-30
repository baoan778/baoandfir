---
name: dfir-wsl-mount
description: WSL2 只读挂载矩阵：E01/raw/ext4/NTFS/LVM/LUKS/BitLocker、VMDK/VHDX/QCOW2 转 raw、SleuthKit 删除/未分配分析，以及正确 losetup 语法与清理。
whenToUse: 需要在本机只读打开 Linux/Windows 镜像、E01、VHDX/VMDK，或 fireeye/GES 挂载失败要补位时。
---

# WSL 只读挂载

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。

## 0. 首选：无需挂载的 TSK 直读

**先把分区表拿到手，再决定挂不挂。** 这是实测唯一稳定走通的路：

```text
dfir_tools run toolId=wsl-mmls argv=["<E01 绝对路径>"]                          # 1. 分区表
dfir_tools run toolId=wsl-fls  argv=["-o","<起始扇区>","<E01 绝对路径>"]         # 2. 列根目录
dfir_tools run toolId=wsl-icat argv=["-o","<起始扇区>","<E01 绝对路径>","<inode>"]  # 3. 取单文件
```

`-o` 收的是 **mmls 报的起始扇区**（本卷实测 `1187840` 是 Windows 系统盘），不是字节偏移。`fls -o 1187840 -r -p <E01> 42` 这种写法可以直接展开 `Users`。

### 三种「看起来对、实测全废」的写法（2026-11-30 现场，各白丢 1–2 步）

```text
fls -f ntfs -o 673792 /mnt/d/检材/PC.E01 "Windows/System32/config"   ✗ 末位参数是 inode，不是路径
                                                                      → 报 image "Windows/..." No such file
$s=@'…'@; $s | wsl -e bash -s                                        ✗ stdin 带 BOM，首行变 ﻿set / ﻿E01=…
                                                                      → 整段落空，命令仍回 success
wsl -l -v                                                            ✗ UTF-16 输出，读回来是 NUL 乱码
```

- `fls` 只能按 **inode** 下钻：先 `fls -o <扇区> <E01>` 拿根目录 inode，再 `fls -o <扇区> <E01> <inode>`；要按**路径**定位用 `ifind -n "<路径>" -o <扇区> <E01>`，或者老老实实 `dfir_mount` 挂上。
- WSL 一切命令走 `dfir_tools run`（内部写 UTF-8 临时 `.sh`，无 BOM、无 CRLF）。不要自己拼 here-string 管道，也不要自己 `wsl -l -v` 解析编码。

为什么它排在 `dfir_mount` 前面（都是实测结论，不是偏好）：

1. **自动挂载曾经只挂第一个能挂的分区**。Windows 镜像的第一个可挂分区常年是 `System Reserved`（几百 MB、没有证据），真正要读的系统卷在 `part-1187840`。跟着 `mountPoint` 走会一直读错卷，而 `dfir_source` 报的是 `TSK could not enumerate volume 2`，看起来像文件系统损坏。
2. **即使挂载成功，`/tmp/dsh-mount-*/root` 也可能没有任何读取通道**：`dfir_source` 判范围外、`dfir_search` 拒、`wsl.exe` 直接 `E_ACCESSDENIED`、UNC 路径 `Access is denied`。挂载成功 ≠ 能读。
3. `dfir_tools run` 内部拼的就是 `wsl.exe -d <distro> -- /usr/bin/fls ...`，沙箱放行；这条链不需要 root、不需要 loop、不需要 ntfs-3g。

> 现在 `dfir_mount` 会挂载**全部**可挂分区并把每个挂载点写进范围白名单（`mounts[]` 逐个列出）。仍建议先跑 `wsl-mmls`：一步就知道有几卷、哪一卷有文件系统，省掉"挂上再猜"。

### 输出上限

`dfir_tools run` 现在默认：**滤掉** `.trae-cn/builtin/`、`.ai_completion/`、`AppData/Local/Microsoft/(Windows|Explorer|Temporary Internet)`、`/Cache/`、`node_modules/`、`.vscode/(extensions|cache)/`，并去掉 TSK 重复的 `$FILE_NAME` 行；文本默认只回 **50 行 / 8 KB**，全量落 `artifacts/exec/<id>.json`。

- 要原样看全量：`--no-filter`；要放宽行数：`--head 200`；字节上限：`--max-bytes 65536`。
- `icat` 的 stdout 会做**魔数嗅探**：SQLite / `regf` / `ElfFile`(evtx) / `PK`(zip) / PNG / PE 一律**不直出**，只回前 512 字节 hex + 落盘路径 + 下一步该用哪个工具。二进制永远不进上下文。
- 找文件优先 `dfir_search action=find`，不要裸 `fls -r` 全盘枚举。

### 扩展名靠不住：先认字节

实测 `Program Files` 下 4 个「文档」(`.xlsx`/`.jpg`/`.docx`/`.rar`) **全是 PNG**。别靠改名试错。

- `dfir_source action=query command=ls path=<目录> magic=true` → 每条给出 `claimed` / `actual` / `mismatch`，一次看清。
  只对**本机可读**的路径生效（WSL 挂载点、`/mnt/...`）；GES 虚拟路径没有字节可探测。
- `icat` 出来的图片会按**真实扩展名**落盘（`.png`），直接 `read_image` 那个路径，**不要改原文件名**。
- `read_image` 是宿主工具，扩展名与内容不符时它仍会报错；这不是本插件能改的，绕法就是上面两条。

## 0.1 执行面（取 distro、提权、路径）

先取**本机**的 distro 名，不要照抄旧机器（旧卡写死 `Arch`，本机通常是 `Ubuntu`/`MyLinux` 等）：
`dfir_check` 输出的 `wsl.distro`，或 `wsl -l -v`，或环境变量 `DSH_WSL_DISTRO`。下文用 `$D` 表示该名字。

```powershell
$D = (wsl -l -q | Select-Object -First 1).Trim()   # 或直接用 dfir_check 的 wsl.distro
wsl -d $D -u root -- bash -lc 'id; uname -r; command -v ewfmount losetup cryptsetup fls ntfs-3g qemu-img'
```

- `wsl -l -q` 第一行可能是默认发行版；有多套 WSL 时按 dfir_check 报的名字取。
- 普通用户跑 `losetup`/`mount` 必失败（Permission denied），**必须** `-u root`；本机 `sudo -n` 不可用时唯一提权路径就是 `wsl.exe -d $D -u root`。
- `appendWindowsPath=false` 的发行版里不要按名字调 Windows exe。
- 路径含中文/空格时：把命令写成 **ASCII 路径脚本**（如 `%TEMP%\mnt.sh`，WSL 侧 `/mnt/c/Users/<user>/AppData/Local/Temp/mnt.sh`），
  `wsl -d $D -u root -- bash -lc "bash /mnt/c/.../mnt.sh"`；不要把整条命令塞进 `bash -lc "..."`。
- 镜像先在 `/tmp` 或 ext4 根上操作；`/mnt/c`、`/mnt/e` 是 9p，loop 挂载慢且可能出错。原始检材只读；所有挂载加 `ro`，中间产物写 `artifacts/`。优先用 `dfir_mount`（probe/mount/umount/list），失败再走下面的原生链。

## 1. 能力矩阵（2026-10-24 实测）

| 检材 | 首选 | 回退 |
|---|---|---|
| E01 / raw ext4 | `ewfmount → losetup → mount -o ro,noload` + TSK | 火眼 `/evidence_mounts/`、`ges copy` |
| E01 / raw NTFS | `ewfmount → ewf1` + `fls -f ntfs` / `ntfs-3g -o ro` | FTK/X-Ways/UFS（复杂/损坏 NTFS） |
| VMDK/VHDX/QCOW2 | `qemu-img convert -O raw` → TSK/mount | BootMagix/VMware、FTK/X-Ways |
| 删除/未分配/分区 | `fls -d` / `blkls` / `icat` / `fsstat` / `mmls` | X-Ways、UFS、R-Studio |
| 文件 carving | `photorec` / `foremost` / `binwalk` | Windows ImageStrike（含 `bulk_extractor`） |
| BitLocker/LUKS | `cryptsetup bitlkOpen` / `open --readonly`（有密钥） | GES `task bitlocker`、Passware（合规） |
| 内存 | WSL `vol`（`dfir_check` 报 `backend:wsl` 时的路径） | Windows `vol` / MemProcFS（装了才有） |

> 已补：SleuthKit、PhotoRec、binwalk、ntfs-3g、qemu-img、pytsk3、Volatility3 2.28.2；bulk_extractor 用 Windows ImageStrike。
> 原则：WSL 能兜底 E01/ext4/NTFS/VHDX 的**只读分析**；复杂分区/RAID/BitLocker/图形化仍优先 Windows。

## 2. E01 / raw 主链
```bash
set -e
mkdir -p /mnt/ewf /mnt/case

# E01（传第一个分卷）
ewfmount "/mnt/z/案件/Server01.E01" /mnt/ewf
LOOP=$(losetup -f --show --read-only --partscan /mnt/ewf/ewf1)
echo "$LOOP"          # 例 /dev/loop0
lsblk

# 有分区：/dev/loop0p2；无分区表：直接用 /dev/loop0
mount -o ro,noload /dev/loop0p2 /mnt/case
findmnt /mnt/case     # 期望 ext4 ro,...
```

```bash
# raw ext4：二选一
losetup -f --show --read-only --partscan "/mnt/z/案件/disk.raw"
mount -o ro,noload /dev/loop0p2 /mnt/case
# 或
mount -o ro,loop "/mnt/z/案件/disk.raw" /mnt/case
```

**losetup 语法**：旧短选项组合（`-r -P --show`）会报
`the options --{sizelimit,partscan,read-only,show} are allowed during loop device setup only`。
写法应是 `losetup -f --show --read-only --partscan <img>`。

⚠️ **WSL2 实测（本机 kern 6.x + util-linux 2.x）：`losetup --partscan` 直接失败**，
即使 root 也报 `failed to set up loop device: No such file or directory`；普通用户报 `Permission denied`。
`losetup -f --show --read-only`（不带 `--partscan`）可以成功。所以 WSL2 上按分区挂载走**偏移法**，
不要依赖 `--partscan` 生成 `/dev/loop0pN`：

```bash
# 用 mmls 拿 start/length（单位=512B 扇区），然后直接 offset 挂载
START=$(mmls img | awk '$1 ~ /^[0-9]+:$/ && $3+0>0 {print $3; exit}')
LEN=$(mmls img   | awk '$1 ~ /^[0-9]+:$/ && $3+0>0 {print $5; exit}')
mount -o ro,loop,noload,offset=$((10#$START*512)),sizelimit=$((10#$LEN*512)) img /mnt/case
```

- 必须 `10#` 强制十进制：`mmls` 输出 `0000002048`，bash 会当八进制报 `value too great for base`。
- 挂载前用 `blkid -o value -s TYPE` 判文件系统；整盘会返回空 + `PTTYPE=dos`，裸文件系统镜像才返回类型。
- `mount` 不带 `-t` 时 **exfat/vfat 会报 `wrong fs type`**（内核无 exfat 模块），必须显式 `-t vfat`。
- NTFS 走 `ntfs-3g -o ro`（fuse），因为 `/proc/filesystems` 里没有 ntfs。

## 3. LVM

```bash
# 先看有没有 LVM
mmls /mnt/ewf/ewf1
pvs 2>/dev/null || true

# 激活（会写元数据；能在副本上做就别在原镜像上做）
vgscan
vgchange -ay --readonly <vg>
mount -o ro,noload /dev/<vg>/<lv> /mnt/case
```

- `vgscan` 没有 `--readonly`；只读标志加在 `vgchange` 上。
- 激活前先复制镜像到 `artifacts/`，或至少记录“这次激活可能改元数据”。
- LVM 起不来时用 `losetup -o <offset> --sizelimit <size>` 直接定位 LV 起点，再 `mount -o ro`。

## 4. LUKS / BitLocker（有密钥时）

```bash
# LUKS
cryptsetup open --readonly /dev/loop0p2 case
mount -o ro /dev/mapper/case /mnt/case

# BitLocker（cryptsetup 2.8.7 支持 bitlk）
cryptsetup bitlkDump /dev/loop0p2
cryptsetup bitlkOpen --readonly /dev/loop0p2 bitlk
mount -o ro /dev/mapper/bitlk /mnt/case
```

- 无密钥/恢复密钥：不要爆破；记 blocked，走 GES `task bitlocker` 或 Passware（授权合规）。
- 只在镜像副本上开；解密后的 mapper 仍按只读挂载。

## 5. NTFS

```bash
# raw NTFS：TSK 直接分析（含删除/未分配）
fsstat -f ntfs /mnt/ewf/ewf1
fls -f ntfs -r -p /mnt/ewf/ewf1
fls -f ntfs -r -d /mnt/ewf/ewf1        # 删除项

# 或 ntfs-3g 只读挂载
ntfs-3g -o ro /dev/loop0p2 /mnt/case
```

- 复杂/损坏 NTFS、动态磁盘、RAID：回 Windows 图形工具（FTK Imager / X-Ways / UFS Explorer）。
  安装路径随机器不同，用 `dfir_tools find` 或 `dfir_check` 的 `工具根` 查，**不要写死**；未安装则在报告里写明该限制。
- 不要把 NTFS 挂载成可写；不要跑 `chkdsk`/`ntfsfix`。

## 6. VMDK / VHDX / QCOW2

```bash
qemu-img info "/mnt/z/案件/disk.vhdx"
qemu-img convert -f vhdx -O raw "/mnt/z/案件/disk.vhdx" /tmp/disk.raw
# 然后按 raw 做 losetup/mmls/fls
```

- WSL 没有 `qemu-nbd`/`guestmount`，用 `qemu-img convert`；转出的 raw 落 `/tmp`，分析完删除，不要写回检材目录。

## 7. SleuthKit 删除/未分配

```bash
mmls disk.raw                          # 分区表
fsstat -o <offset> disk.raw            # 文件系统
fls -o <offset> -r -p disk.raw         # 全部文件
fls -o <offset> -r -d disk.raw         # 删除项
blkls -o <offset> disk.raw > unalloc.blkls
icat -o <offset> disk.raw <inode> > recovered.bin
```

- NTFS 加 `-f ntfs`；ext4 可省略。
- 删除文件恢复出的内容标“恢复值”，不冒充当前数据；算 hash 并记录 inode/offset。

## 8. 清理

```bash
umount /mnt/case
[ -n "$(command -v vgchange)" ] && vgchange -an <vg> 2>/dev/null || true
losetup -d /dev/loop0
fusermount -u /mnt/ewf
```

- 忘记 `umount` 会占住 loop 设备（`losetup -a` 查残留）；挂载命令 + loop + offset 写 `dfir_note(kind="artifact")`，报告附录给挂载命令。

## 9. 常见坑

- 旧短选项组合（`-r -P --show`）在本机会失败；用 `-f --show --read-only --partscan`。
- `/mnt/c` 是 9p：loop/大量 IO 先复制到 `/tmp`；WSL 读 `/mnt/c/hlnet/...` 可能 `EIO`，改用 Windows 侧直读。
- 可写挂载一次就可能改 journal/WAL；LVM 激活/`e2fsck`/`ntfsfix` 都会写盘，只读是硬约束，不要“顺手修一下”。
- 火眼 `/case/` 是虚拟视图，不是本地文件（复制用 `ges copy --dest`）；零命中不是“不存在”，区分解析失败、索引未覆盖、加密、删除、工具不支持。
