---
name: dfir-encryption-stego
description: 加密与隐写取证：VeraCrypt/BitLocker/LUKS/压缩包/SQLCipher 的只读打开与密码来源，ImageStrike/binwalk/steghide/pngcheck/foremost 与 CyberChef 的层序化分析。
whenToUse: 检材含加密容器、加密数据库、带密码压缩包、图片/音频/文档隐写、嵌套文件或多层编码时。
---

# 加密与隐写

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。

## 0. 先分类，再动手

```powershell
# 看头、看熵、看字符串；不要凭扩展名判断
Format-Hex -Path <file> -Count 64
# exiftool / binwalk / foremost / strings 都在 WSL（dfir_check 会报 present）
$D = (wsl -l -q | Select-Object -First 1).Trim()
wsl -d $D -- exiftool -a -u -g1 /mnt/c/<case>/<file>
wsl -d $D -- binwalk /mnt/c/<case>/<file>
```

| 现象 | 优先方向 |
|---|---|
| 头是 `SQLite format 3` 但打不开 | SQLCipher / WAL / 损坏 |
| 头是 `Veracrypt`/`TRUE`/随机高熵 | VeraCrypt/TrueCrypt 容器 |
| `-FVE-FS-` 或 BitLocker 元数据 | BitLocker（有恢复密钥） |
| `LUKS` 魔数 | LUKS（有密码/密钥文件） |
| `PK\x03\x04` / `7z\xBC\xAF` / `Rar!` | ZIP/7z/RAR（可能加密） |
| 图片尾部有附加数据/多段 `FFD8` | 图片隐写/嵌套 |
| 文本像 base64/hex/ROT | 编码链，不是加密 |

## 1. 加密容器

VeraCrypt / KeePass / Passware 是**本机不一定安装的 Windows GUI**，不要写死路径直接 spawn：
先用 `dfir_tools find 'veracrypt'` / `'keepass'` / `'passware'` 查 `present`，缺失就走下面的 WSL CLI 或标 `blocked`。

> Passware 只在授权范围内做密码恢复，不把破解组件固化进流程。

```bash
# LUKS（WSL，只读映射）
cryptsetup open --readonly /dev/loop0p2 case
mount -o ro /dev/mapper/case /mnt/case

# BitLocker（WSL，需恢复密钥/密码）
cryptsetup bitlkDump /dev/loop0p2
cryptsetup bitlkOpen --readonly /dev/loop0p2 bitlk
mount -o ro /dev/mapper/bitlk /mnt/case
```

- 没有密钥就 `blocked`，写“需要恢复密钥/密码/内存密钥”；不要先爆破。
- 密码来源优先级：题面/案情 → 便签/邮件/聊天 → 配置文件 → 内存（`WeCharKeySearch.exe` 等）→ 授权字典。
- 密码只写“来源 + 已获取”，不把明文写进报告。

## 2. 压缩包

用 `dfir_archive`（自动解析本机 7-Zip：`C:/Program Files/7-Zip/7z.exe` 或 WSL `7z`），或直接：

```powershell
& 'C:\Program Files\7-Zip\7z.exe' l <archive>     # 路径以 dfir_tools find 'sevenzip' 为准
& 'C:\Program Files\7-Zip\7z.exe' x <archive> -oartifacts/unpack
```

- 先 `7z l` 看是否加密、是否分卷、文件名编码；不要直接双击解压到检材目录。
- 加密 ZIP/RAR：先找密码来源；需要恢复时用 Passware/授权字典，记录尝试范围。
- 解压出的文件逐个 `file` + hash；嵌套压缩继续下一层，记录层序。

## 3. SQLCipher / 加密数据库

Windows 侧 SQLCipher CLI 通常没有，用 WSL 的 `/usr/bin/sqlcipher`（`dfir_check` 会报）：

```powershell
wsl -d $D -- sqlcipher /mnt/c/<case>/<app.db>
# 交互内：
PRAGMA key = "x'<64位hex密钥>'";
.tables
SELECT count(*) FROM <table>;
```

- 定位用 `dfir_tools find 'sqlcipher'`（Windows 侧常为 `present:false`）；图形化用 DB Browser for SQLCipher（装了才有）。
- 加密头不是 `SQLite format 3` 时，先确认是否 SQLCipher；`PRAGMA key` 后仍报错 = 密钥错或版本不匹配。
- WAL 一起复制：`.db` + `-wal` + `-shm`；`.recover` 救删除记录，结果标“恢复值”。
- 微信/QQ 密钥：IMEI+uin、内存、配置文件；没有来源就 blocked。

## 4. 隐写

WSL 已装的是 `binwalk` / `foremost` / `exiftool` / `strings`；`pngcheck`、`steghide`、`bulk_extractor`
**不保证存在**——先 `wsl -d $D -- bash -lc 'command -v pngcheck steghide bulk_extractor'` 确认再调。

```powershell
$C = '/mnt/c/<case>'
wsl -d $D -- binwalk -Me $C/<file> --directory $C/artifacts/binwalk
wsl -d $D -- foremost -T -i $C/<file> -o $C/artifacts/foremost
# 存在才用：pngcheck -7t、steghide info/extract、bulk_extractor -o
```

- F5：需要 ImageStrike 自带的 `F5` jar（本机通常没有）；缺失就在报告里写明隐写工具缺口，不要伪造结果。
- 音频/文档：先 `binwalk`/`foremost`，再看 metadata/附加数据；不要一上来做 LSB 全通道扫描。
- `HoneyScoop` 当前缺 .NET 7.0，未装 runtime 前不要当可用工具。
- 编码链可以纯 CLI 复现（`base64 -d` / `xxd -r -p` / python3），**不依赖 CyberChef**；
  用 CyberChef 手工试时把每步输入/输出 hash 记下来，别只留一张截图。

## 5. 编码与层序

固定顺序（每层记录输入/输出 hash）：

```text
file/魔数 → strings/exiftool → binwalk -Me → foremost/7z 解包
→ 解压(zlib/gzip/zip) → 解码(base64/hex/URL/ROT/QR) → 解密(AES/RSA/容器)
```

- 先判断“压缩”还是“加密”：高熵 + 有头 = 压缩；高熵 + 无头 + 有密码线索 = 加密。
- 多层编码要写层序和每层字节；不要只给最终明文。
- QR/条码：先裁图/纠偏再解码；失败记录“图像质量不足”，不要猜内容。
- LSB 假阳性：先看 alpha/调色板/通道统计，再用已知明文对照；随机噪声不是隐写。

## 6. 证据与报告

- 每层：文件路径 + SHA-256 + 命令 + offset（若可得）+ 输出 hash。
- 密码：只写来源与“已获取/未获取”，不写明文；报告对外脱敏。
- 解不出：`blocked` + 已试工具/层数 + 缺密码/缺字典/缺设备中的哪一项。
- 动态/手工操作标 `derived`；原始检材只读，提取物写 `artifacts/stego/`。

## 7. 常见坑

- 盲目爆破：先找密码来源；爆破要有授权、范围和时限。
- 把压缩数据当加密：先 `7z l`/`binwalk` 看头，再决定是否解密。
- 层序错：先解密再解压 vs 先解压再解密，结果完全不同；每层留痕。
- 破坏性提取：`steghide extract` 前先复制；不要在原文件上反复写。
- 只跑一个工具就下“没有隐写”：换 binwalk/foremost/pngcheck/steghide 交叉，零命中写覆盖边界。
- 忽略元数据时间与 EXIF：可能直接给密码提示或拍摄设备/位置。
