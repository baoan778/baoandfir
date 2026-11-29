---
name: dfir-lite-routing
description: Lite v4.2 的计算机、手机、服务器、APK、流量与内存工具路由，以及检材范围、题组记忆和密码处理约束。
---

# Lite v4.2 路由

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。


先服从 `baoandfir:protocol` 的证据、案件和交付契约。技能是执行步骤，不能用“已知道方法”代替读取实际商业 Skill 和调用工具。

## 入口与升级

| 场景 | 必须先做 | 按缺口继续 |
|---|---|---|
| 计算机、手机 | open 明确 kind/精确路径 → source inspect → 查看 parsedCatalog → query 相关解析数据/挂载文件 | 先定位相关分类/数据；可直接用本案已绑定文件和本地工具补充。显式 fallback 仍须记录真实覆盖限制 |
| 服务器 | 同上，先查系统/配置/服务/容器/数据库 | WSL 只读挂载、镜像/容器层；运行时 FIFO/tmpfs/密钥线索触发 prepare emulation + 实际 preflight；再 route-review/BootMagix 副本/快照/隔离网络，静态破解成功不是前提 |
| APK | source inspect 读取雷电通用/静态 Skill，探测后端 | jadx 定向查调用链；雷电 cid/aid 与精确 APK 绑定；其他产品能力 prepare 对应 Skill |
| 流量 | capinfos/协议、时间窗、会话摘要 | tshark display filter → tcp.stream/对象导出；WSL 补充，Kali 先探测 VM/SSH/工具 |
| 内存 | 镜像身份、系统与符号检查 | Volatility 进程/网络/文件；MemProcFS 挂载；定向提取密钥再回到实际对象验证 |

`dfir_source inspect` 返回真实 Skill 文本、路径、SHA256 和 CLI 观察，不是一个“应当加载 Skill”的待办。原始响应保存在本案 artifacts/source。不要绕到终端直接读未绑定火眼案件。

## 本机目录

`dfir_tools find query="..."` 从 `resources/local-tools.catalog.json` 查询。检索词用 `archive zip`、`registry evtx`、`sqlite`、`bitlocker memory`、`jadx apk`、`traffic` 等。

- 压缩/密码：7-Zip + John/zip2john/rar2john，Hashcat、Passware 按真实格式选择。
- Windows：Registry Explorer、EvtxECmd、X-Ways、FTK Imager；SQLite CLI/GUI。SQLCipher 先验证 cipher_version。
- 恢复/文件系统：UFS、R-Studio、VeraCrypt；WinHex 包先确认是否为安装器。
- 内存：Volatility、MemProcFS、LovelyMem，BitLocker/LUKS/TrueCrypt/VeraCrypt/微信定向提取器。
- 文件/媒介：rg/fd、plist、EXIF、邮件工具、bulk_extractor/binwalk/foremost、PNG/隐写、ffmpeg。
- 网络/APP：`dfir_check` 报的 tshark/capinfos（Windows 侧 Program Files 或 WSL 内）；jadx/adb 按需核实；不要假定发行版叫 Arch——用 `dfir_check` 的 `wsl.distro`。

目录快照只证明文件存在；probe 是固定版本/帮助命令；实际分析结果才证明本题可用。商用许可证、动态设备和 GUI 工作流另验。不要每题全盘扫描工具目录（用 `dfir_tools find` 按需查），不要把安装器当分析工具。

## 密钥与五位数字

1. 已有密钥：立即 `dfir_archive unlock password=...`，对同一 SHA256 对象完整测试后解压，直接读输出。
2. 明确“恰好五位纯数字”才 digits5：00000..99999，共100000个，保留前导零，固定 mask、限时、恢复同一 John session。
3. timeout、hash 提取失败、格式不支持不能说穷尽；命中仍须完整测试和实际解压。不要找到密码还继续爆破。
4. 快捷恢复器支持 ZIP/RAR；7z 等格式按目录选适用提取器/Hashcat/Passware，不能编造已经执行。

## 题组记忆与关联

开案自动 checkpoint-plan；可显式修订 groups。每题只属一组、全部题须覆盖，group 依赖无环。例如 Q1–5 系统、Q6–8 远联、Q9–10 表格。关联题先按 ev-N/题号/tags/entities search，再 load，核对新旧答案和原始来源。原题限定映射过窄时，用 scope question 明确修订并记原因。

一组全部有 answered/blocked 记录后自动保存，blocked 组仍 partial。动态/解密前另存摘要。load 不覆盖当前账本，staleQuestions 必须回读；损坏快照不参与命中。SHA256 索引用于一致性检测，不提供防恶意管理员篡改认证。

## 小模型动作纪律

每轮只保留“当前对象/缺口/下一动作/成功条件”。等结果再发依赖动作，禁止猜 cid/eid/aid/tid。相同工具、参数、输入版本和结果连续重复才触发拦截；新目标、分页、修改后的脚本允许继续。定期复核缺口，避免无目的遍历。大结果留片段、完整文件指针、覆盖范围；报告不写思维链。

Qwen 思考深度、模板和 tool parser 在后端验证。不要把全局低温、关闭思考、假定200K或硬砍输出 token 当普遍优化。用真实题集比较正确率、误检材次数、完整耗时和恢复能力。

## 压缩恢复与动作

当前状态以 dfir-lite:execution-state 为准；needs_resume 先 dfir_checkpoint resume。直接调用工具，运行层自动登记、校验与保存；切题用 dfir_triage next questionId。显式一次性动作仍可用。运行态线索或用户先仿真时动态优先，不先穷举静态。连续执行与停止条件以 LITE-V4.2.md 为准。旧版本文档用于历史追溯。


## v4.1.2 必须执行的闭环

先 scope intake 读完整题单，再 open 正式题号；漏题或只有 Q0 用 scope questions 带 reason 追加/迁移，原答案历史保留。用户排除的题带 excluded/excludeReason。空 questionIds 的共享节点须 sharedFor=[真实题号]，计数随真实题号继承作诊断，不再以固定次数或时间截断静态分析。

火眼 /case/ 为解析分类及结构化 CSV/chat 记录，/evidence_mounts/ 为原始镜像内文件视图；两者互补，挂载根只有目录不等于解析不足。inspect 返回能力边界和 parsedCatalog，fallback 前必须 query 相关解析分类/数据。部分数据可已解密，但不能承诺任意格式；运行时密钥改走仿真。显示统计后缀由运行层清洗，虚拟路径走 query；query 支持分页和 keyword/regex。Bash GES 调用由运行层补 MSYS 变量，明确错误不因 exit=0 当成功。

observed 是已保存的原始输出，不能当 verified，也不再默认 no_gain；有结论就按真实题号 answer 写 claims。报告分母排除用户明确跳过题，Q0 不算真题完成。运行时线索会强制要求 prepare + preflight，预检失败须记录真实回执和 unblockCondition；就绪时实际调用仿真，不能以普通静态 shell 冒充。以 LITE-V4.2.md 和当前运行层返回为准。

VM 创建与启动分开记录：started=false/noStart 仅为 emulation_created，不放行运行态分析。已有 VM 使用 dfir_emulate start（vmx、evidenceRefs、confirm=true），必须命中本案 vms.json 且持有近期预检回执；通过 vmrun start exact-vmx nogui 启动，不重复 create。启动成功仍须核实登录/网络/服务和 Hook 实际产物。

实际启动后的本案 guest/Hook 可直接使用对应任务的工具动作，不要求先走静态 fallback；仍须 source inspect、正确检材范围、真实 VM 启动回执与证据验证。

共享前置的完成使用 finish outcome=evidence nodeComplete=true，并提供实际执行后的 artifactPath/locator。运行层保存 sharedReceipt 并解锁依赖；真实题目必须用 answer，不能用节点完成冒充答案入账。
