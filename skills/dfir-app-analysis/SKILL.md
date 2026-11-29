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

## 4. 与其他卡的分工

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
