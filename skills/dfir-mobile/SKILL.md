---
name: dfir-mobile
description: 手机取证：iOS 备份（Manifest.db/plist、密码、_DEC）、Android Backup v5、MIUI .bak、app 数据、SQLCipher、微信/QQ 与 Thunder APP 路由。
whenToUse: 检材是 iOS/Android 备份、手机镜像、APP 数据目录，或题目涉及“手机/聊天/相册/位置”时。
---

# 手机取证

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。


## 1. iOS 备份

```
<backup>/
├── Info.plist
├── Manifest.plist      # 是否加密、备份密码相关
├── Manifest.db         # 文件清单（fileID -> domain/relativePath）
├── Status.plist
└── <hash>/<hash>       # 实际文件（按 fileID 分目录）
```

- 备份密码常见弱口令：`0000`、`1234`；需要恢复时按授权用 Passware/hashcat 对 `Manifest.plist`。
- 有些工具会生成 `_DEC` 后缀的解密文件：用它覆盖原始加密文件，并把 `Manifest.plist`
  的加密标志改为 `false`，即可当未加密备份分析。
- `Manifest.db` 是 SQLite：

```powershell
# 本机 sqlite3：Windows 侧查 dfir_tools find 'sqlite3'；没有就用 WSL 侧 sqlite3
wsl -d $D -- sqlite3 /mnt/c/<case>/Manifest.db "select fileID, domain, relativePath from Files limit 20;"
```

- 分析工具：iLEAPP/ALEAPP（若安装）；本机还有 plist Editor、UFS Explorer。

## 2. iOS 常见数据

- 通讯录/短信/通话：`Library/SMS/sms.db`、`CallHistory.storedata`
- 微信：`Documents/<hash>/` 下的 `MM.sqlite`（可能加密）
- 相册：`Media/DCIM/`、`PhotoData/`
- 位置：`Library/Caches/locationd/`、`consolidated.db`
- WiFi：`Library/Preferences/com.apple.wifi.plist`、`networkd.plist`
- 账号：Keychain（加密）、`Accounts3.sqlite`

## 3. Android Backup v5

- `adb backup` 产物是 `.ab`，文件头 `ANDROID BACKUP`；第 2 行是版本，**v5 为 AES-256 加密**。
- 先确认版本与是否加密：

```powershell
Get-Content <backup.ab> -TotalCount 3
# 期望：ANDROID BACKUP / 5 / 1（第三行 1=加密）
```

- 未加密：去掉头部后用 zlib 解 tar；或使用 `abe`/`android-backup-extractor`（若本机有）：
  `java -jar <abe.jar> unpack <backup.ab> <backup.tar> <password>`
  本机未固定 `abe.jar` 路径，先 `Get-ChildItem -Recurse -Filter abe.jar` 找；找不到就记录缺口。
- v5 加密：必须有备份密码；没有就 `blocked`，不要暴力跑。
- 解出的 tar 用 `7z x`/`tar -xf` 展开，再按包名找 `apps/<pkg>/db/*.db`、`sp/`、`f/`。

```powershell
# 7-Zip 用 dfir_archive 或 dfir_tools find 'sevenzip' 报的路径
& '<7z.exe 路径>' x <backup.tar> -oartifacts/mobile/ab
```

## 4. Android / MIUI 数据

- 应用数据：`/data/data/<pkg>/`（需 root 或镜像）：`databases/*.db`、`shared_prefs/*.xml`、`files/`。
- 微信：`MicroMsg/` 下 `EnMicroMsg.db`（旧版 SQLCipher；密钥常由 IMEI+uin 派生）；
  新版可能在 `com.tencent.mm/MicroMsg/<hash>/` 下，先找 `.db` + `-wal`。
- QQ：`com.tencent.mobileqq/databases/`。
- **MIUI 本地备份**：通常在 `MIUI/backup/AllBackup/<日期>/`，`.bak` 是小米私有/加密格式，
  不是标准 zip；先 `file`/`7z l` 判类型。能解就按 tar/zip 处理，解不开就 `blocked`，
  不要把它当普通压缩包硬解。`descriptor.xml`/`backup.xml` 可提供包名与文件清单线索。
- APK 本身：`apktool`/`jadx` 看权限、包名、签名；运行时用 Thunder（见 §6）。

## 5. SQLCipher（微信/QQ/APP 库）

```powershell
# 加密库必须用 SQLCipher 版 sqlite：Windows 侧 dfir_tools find 'sqlcipher'（本机通常是 null）
wsl -d $D -- sqlcipher /mnt/c/<case>/<app.db>
# 交互内：
PRAGMA key = "x'<64位hex密钥>'";
.tables
```

- 图形化验证用 DB Browser for SQLCipher（装了才有；不要假定路径）；
- 复制 `.db` + `-wal` + `-shm` 整组，先试 `PRAGMA key`，再查表；
- 密钥来源：IMEI+uin（旧版微信）、配置文件、内存（`WeCharKeySearch.exe`）、案件材料；
  没有密钥就 blocked，不要用“常见弱口令”当结论。

## 6. Thunder APP 路由（APK/运行时）

先 `dfir_tools find 'thunder'` 确认已装；`present:false` 就跳到 §4 用 WSL/本地库直接分析。

```powershell
$T = '<thunder-app-cli 路径>'
& $T health
& $T case current
& $T evidence list --cid <cid>
& $T analysis basic --cid <cid> --aid <aid>
& $T source decompile --cid <cid> --aid <aid>
```

- `health` 失败（9112 拒绝连接）→ 先启动 APPAnalysis，不要猜 `cid/aid`。
- 动态/抓包/脱壳/Frida 需要设备、root、授权；详细路线见 `dfir-app-analysis`。
- APK 静态也可 `java -jar <jadx-cli.jar>`（随雷电安装；未装则用 WSL jadx）。

## 7. 火眼手机解析

- 手机检材导入火眼后，`ges ls /case/` 下通常有聊天、通话、联系人、交易、图片分类。
- 用 `ges read` / `ges grep` 查询；引用记录用 `Goldeneyes://` 基址 + 行号。
- 火眼解析不了的加密备份，回到手工流程（密码/`_DEC`/SQLCipher）。

## 8. 常见坑

- 备份密码不是题目给的：先试 `0000`/`1234`，再查案情/其他检材（密码可能写在便签/聊天里）。
- 时区：iOS 备份里的时间可能是 UTC/本地；与短信/通话时间交叉确认。
- 多设备/多账号：先确认“这台手机属于谁”，再回答“谁做了什么”。
- 微信 DB 加密：没有密钥就不要硬猜；内存/密钥文件可能提供线索。
- 图片/视频的 EXIF 与相册时间可能不一致；以文件系统/数据库时间为准并注明。
- MIUI `.bak` 和 Android Backup v5 不是同一种格式；先看头，别用同一套命令硬套。
