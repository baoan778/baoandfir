---
name: dfir-app-analysis
description: APP/APK 取证：Thunder APPAnalysis CLI（health 门禁、案件/证据、静态、源码、脱壳、动态、抓包、Frida），以及 jadx/adb/7z 回退与授权边界。
whenToUse: 检材含 APK、Android 应用数据、加固样本，或题目要求分析 APP 权限/接口/加密/运行时行为时。
---

# APP 分析（Thunder + 回退工具）

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。


## 0. health 门禁（先做，失败即停）

先确认本机装了雷电 APPAnalysis：`dfir_tools find 'thunder'`（`present:false` 说明未安装，直接走 §3 回退）。
路径取该项的 `path`，不要写死厂商目录。

```powershell
& '<thunder-app-cli 路径>' health
```

- 成功才继续；失败（`dial tcp 127.0.0.1:9112`）说明 APPAnalysis master 未启动：
  启动 APPAnalysis 主程序，**不要猜 cid/aid**。
- 优先用 `dfir_app`（health/case-*/evidence-*/static/source/unpack/dynamic/capture/frida/result/raw）；状态变更动作需 `confirm=true`。`result` 是 `analysis detail` 的别名；`raw` 也按状态变更处理，先确认。
- `--server` 默认 `http://127.0.0.1:9112`；不要改成随机端口。
- APPAnalysis 的 `AAConsole.exe` 是控制台/服务，不是证据解析入口。

## 1. 案件与证据

```powershell
& '<thunder-app-cli 路径>' case current
& '...\thunder-app-cli.exe' evidence list --cid <cid>
& '...\thunder-app-cli.exe' analysis basic --cid <cid> --aid <aid>
& '...\thunder-app-cli.exe' analysis permissions --cid <cid> --aid <aid>
```

- `cid` = 案件；`aid` = 证据/应用。先从 `case current` / `evidence list` 拿，不要手拼。
- 状态变更动作（`unpack start/stop` / `dynamic` / `capture` / `frida`）需要用户明确授权；
  原始 APK 只读，结果落 `--audit-dir` 或 `artifacts/app/`。

## 2. 六条分析路线

| 路线 | 命令 | 适用 |
|---|---|---|
| 静态身份 | `analysis basic` / `analysis permissions` | 包名、版本、签名、权限、第三方 SDK |
| 源码 | `source decompile --cid <cid> --aid <aid>` | 接口、鉴权、加密、硬编码 |
| 脱壳 | `unpack start --cid <cid> --aid <aid>`（按 `_shared/authorization-model.md`） | 加固/壳；需要授权与耗时 |
| 动态 | `dynamic start --cid <cid> --aid <aid>` | 文件/设备/网络行为；需设备 |
| 抓包 | `capture start --cid <cid> --aid <aid>` | HTTP(S) 请求；需代理/证书 |
| Frida | `frida catalog --cid <cid> --aid <aid> --goal "<目标>"` | Key/IV/SQL/JNI/TLS；需 root/兼容 |

- 子 skill 是执行卡，顶层卡是路由器。**随机自带**（本 bundle 的 `skills/thunder-app-*`，不依赖厂商安装）：
  - `thunder-app-static-analysis`（包名/权限/签名/SDK）
  - `thunder-app-source-reverse`（反编译与机制链）
  - `thunder-app-unpack`（加固脱壳）
  - `thunder-app-dynamic-monitor`（运行行为）
  - `thunder-app-network-capture`（通信与请求响应）
  - `thunder-app-frida-validation`（Hook 验证）
  装了雷电时，厂商侧同名目录在 `<APPAnalysis>/skills/thunder-app-analysis/`，以本机探测为准。
- 动态/抓包/Frida 的前置：Android 设备、ADB、ROOT、代理/证书、Frida 兼容、结构化授权；
  缺一项就写 blocked，不要在没有设备时假装跑过。

## 3. 无 Thunder 时的回退

```powershell
# 反编译：用 jar，不要用会挂起的 jadx.exe
# jadx-cli.jar 随雷电安装；没装就用 WSL 侧 jadx，或 dfir_tools find 'jadx' 查
java -jar <jadx-cli.jar> -d artifacts/app/jadx <app.apk>

# 设备/备份：adb 用 PATH 或 dfir_tools find 'adb' 报的路径
adb devices
adb pull /data/data/<pkg>/databases artifacts/app/db

# 拆包：用 dfir_tools find 'sevenzip' 报的 7z，或 WSL 的 7z
& '<7z.exe 路径>' l <app.apk>
& '<7z.exe 路径>' x <app.apk> -oartifacts/app/unzip
```

- APK 本质是 zip：先看 `AndroidManifest.xml`、`classes*.dex`、`lib/`、`assets/`、签名。
- `jadx.exe`（APPAnalysis 同目录 wrapper）会挂起并尝试 WebSocket；只用 `java -jar jadx-cli.jar`。
- 应用数据：`/data/data/<pkg>/databases/*.db`、`shared_prefs/*.xml`、`files/`、`cache/`；
  加密 DB 用 SQLCipher（见 `dfir-database-app` / `dfir-mobile`）。

**混合应用（WebView / 内嵌 H5）必须多查一层**：等级名、昵称、会员档位这类「服务端下发的名字」
往往只在 WebView 的 HTTP 缓存里，DB 里只有数字 id（如 `login.type=4`、`from_level`）。

| 落点 | 内容 | 怎么读 |
| --- | --- | --- |
| `system/notification_log.db`（表 `log`） | **通知挂出/收起的时间线**：`pkg` + `when_ms` + `event_type`（1=post，3=remove）。应用没留下会话记录时，这是「某时刻确实在用某应用」的旁证 | `select pkg,event_type,when_ms from log where pkg='<包名>' order by when_ms`；注意表里**没有通知正文**，只有时间与包名 |
| `data/com.android.providers.telephony/databases/mmssms.db`（表 `sms`） | 短信正文（验证码/会议邀请/账单），常与上面的时间线互相印证 | `select date,address,body from sms order by date`，`date` 是毫秒时间戳 |
| `app_webview/Default/HTTP Cache/Cache_Data/*_0` | 服务端接口响应体；**很多响应体是 gzip**（从字节 `1f 8b 08` 起），直接按 UTF-8 读是乱码 | 定位 `1f8b08` 起点后 zlib 解压，再按 UTF-8/GBK 双解码（见 §3.1） |
| `app_webview/Default/Local Storage/leveldb/` | H5 的 localStorage / IndexedDB | LevelDB，简单键值可直接 strings |
| `app_webview/Default/Service Worker/CacheStorage/` | PWA 资源与接口缓存 | 同 HTTP Cache |
| 同目录下被缓存的 `*.js` / `*.css` | 前端把 id→名称的映射写死在 JS 里（`switch(level)` 之类） | grep `GetVipName`/`GetLevelName`/`Rank`/`Name:` |

判定顺序：先用用户档案接口（`/userinfo/...?useridx=`）拿到 `level` / `grade` 的**数字**，
再到缓存的前端 JS 里找 `(level)=>名称` 的映射表，两者相乘才是「等级名称」；
不要拿 `grade` 的区间换算（那是 tier 1..6）当名称。

**等级名称 ≠ 贵族名称**：同一份 JS 里常有两套表——`GetVipName(level)`（普通土豪/红色VIP/…/至尊皇冠）
是**贵族/会员**名称，`getGuardRankName(level)` 是守护名称，都不是「用户等级名称」。
用户等级名称往往是**服务端下发的动态阶梯**（实测某案：等级名「一无所有」在 `/data`、WebView 缓存、
APK 的 `resources.arsc` 与 `classes*.dex` 里都搜不到，本地只有 `level=1` 这个数字）。
遇到这种情况：先确认本地是否真的没有（按上表逐面搜一遍，并试 UTF-8 与 UTF-16LE 两种编码），
没有就在答案里写明「名称需在线等级页/接口」，**不要**拿贵族表或 `LV n` 顶替。

**Flutter 应用别只按 `*.db` 找库**：业务库常是无扩展名文件（如 `databases/app_database.db_manager`），
`files/mmkv/*` 往往是广告/设备配置而不是业务数据。做法是按文件头扫一遍：

```bash
# 在应用目录下枚举所有 SQLite（含无扩展名），再列表看行数
python3 - <<'PY'
import os, sqlite3
for dp,_,fs in os.walk('.'):
    for f in fs:
        p=os.path.join(dp,f)
        try:
            if os.path.getsize(p)<1024 or open(p,'rb').read(16)!=b'SQLite format 3\x00': continue
            con=sqlite3.connect(f'file:{p}?mode=ro',uri=True)
            tabs=[(r[0],con.execute(f'select count(*) from "{r[0]}"').fetchone()[0])
                  for r in con.execute("select name from sqlite_master where type='table' and name not like 'sqlite_%'")]
            con.close(); print(p, tabs[:6])
        except Exception: pass
PY
```



### 3.1 编码、缓存解压与「已安装清单」判定

**中文乱码（UTF-8 被当 GBK 解）**：大量字段是 UTF-8 字节被按 GBK 读出（如“海卓懒人记账”会显示成“娴峰崜鎳掍汉璁拌处”）。统一修复后再下结论：

```python
def fix(s):
    try: return s.encode('gbk').decode('utf-8')   # UTF-8 字节 -> 正确中文
    except Exception: return s
```

**WebView 缓存正文常是 gzip**：`app_webview/.../HTTP Cache/Cache_Data/*_0` 的响应体常以 `1f 8b 08` 开头，需从该起点 zlib 解压后再 UTF-8/GBK 双解码，否则看不到 UserInfo / 等级 / 价目等关键 JSON：

```python
import zlib
i = data.find(b'\x1f\x8b\x08')
text = (zlib.decompress(data[i:], 16 + zlib.MAX_WBITS) if i >= 0 else data).decode('utf-8', 'replace')
```

**「已安装清单」用 `system/packages.xml`，不要用 `parse.db`**：判断“装了哪些 App / 有几款同类软件”时，`system/packages.xml` 的 `<package name=...>` 才是在装清单（实测某机 316 个包）。`data/com.android.fileexplorer/databases/parse.db` 的 `DIR_PARSE` 只是**文件管理器的“目录→App 归属猜测”**，含大量未安装应用（如 Yandex/MapQuest）；拿它当已装清单会数错、会误判。
- App 身份优先读 APK 的 `AndroidManifest`/`resources.arsc` 的 `application label`（解包后按 UTF-16LE/UTF-8 取中文标签），比 `parse.db` 的中文名可靠（label 可能与目录名完全不同：如“记账小能手”的包名是 `com.csmountainaccount.easy`）。
- **找不到某个包 ≠ 数据缺失**：先核对真实包名，再按 SQLite 文件头扫业务库；确认没有才写“检材内无该包数据 + 已查路径 + unblockCondition”，不写“不存在”。

**字段语义先核对再答题**：会议类“会议号”有三层——`privateMeetingNum`（账号个人会议号，来自登录响应）、`meetingNum`/`roomUuid`（单场会议室号，每次不同）、预约会议号；basis 必须写明取自哪一层，别用单场号冒充个人号。页面“数值”（如 `LV 1`）≠“名称”（等级名称通常服务端下发，本地只有数字）。



- APK 代码/运行时/脱壳/Frida → 本卡（Thunder）；纯 APK 逆向也可用 `apk-reverse` skill。
- iOS 备份/手机镜像/微信 QQ 数据 → `dfir-mobile`。
- SQLCipher/明文库 → `dfir-database-app`。
- 网络流量 → `dfir-pcap-tshark`；动态抓包产物再回流量卡分析。

## 5. 证据与输出

- 静态结论：文件路径 + 包名/版本/签名 + 权限 + 代码位置（类/方法/行）。
- 动态结论：设备/系统版本 + 启动命令 + 请求/响应 + 堆栈/日志 + 时间；标 `derived`。
- 抓包：请求方法/URL/头/体 + 证书/代理设置 + 时间；密钥/IV 给来源。
- 脱壳：原 APK hash + 壳类型 + dump 文件 hash + 加载测试结果。
- 解不出：`blocked` + 已试路线 + 缺设备/授权/密钥中的哪一项。

## 6. 常见坑

- `health` 失败还继续猜 `cid/aid`——先停。
- 把 `analysis basic` 的“检测到加固”当“已脱壳”。
- 动态结果当原始证据——标 derived，并写“当时是否一定如此”。
- 设备未 root 就调 Frida——先 `adb shell id` 确认。
- 抓包只看到密文就断言“无明文”——先确认证书/代理是否生效。
- 中文路径塞进 `bash -lc "..."` 会坏；落 ASCII 脚本再执行。
