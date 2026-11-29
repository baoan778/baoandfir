---
name: dfir-question-answering
description: 取证比赛答题策略：answered/partial/blocked/not_determinable 四态、答案格式、负结论 coverage、Pro 的 Checker/Challenger 回环与 Lite 人工复核口径。
whenToUse: 拿到题目清单，需要规划答题顺序、控制时间、处理 blocked/负结论、避免猜答案时。
---

# 比赛答题策略

## 0. 证据优先，答案在后

- 先看检材，再形成候选答案；题目措辞、`[标准格式]`、选项前缀、经验常识都不是证据。
- 候选答案只能决定“去哪里找”，不能填进 answer；必须回到文件/表/键/偏移/命令输出验证。
- 没有直接证据就 `blocked` / `not_determinable`，写 `unblockCondition`；不要用“看起来像/格式像/排除法”填答案。
- 假设允许用来选下一步查哪里，但必须做最小验证；推断题标 `inference=true`，不能标 high。

## 0.1 四态，不要只有“答了/没答”

| status | 含义 | 必填 |
|---|---|---|
| `answered` | 证据足够，答案可复现 | `basis` + `evidenceRefs` |
| `partial` | 只回答了一部分/只覆盖部分范围 | `basis` + 在 answer/basis 写清缺哪部分（可另记 `dfir_note(kind='clue')`） |
| `blocked` | 证据穷尽仍不够，或目标只在运行时/已销毁 | `unblockCondition`（什么条件能解锁） |
| `not_determinable` | 现有证据原理上无法回答（采集缺失/不可恢复） | `unblockCondition` + `dfir_note(kind='limitation')`（缺什么采集/为什么） |

```
dfir_answer({ questionId, answer, basis, evidenceRefs, confidence, status, unblockCondition, method, actor })
```

- `blocked` 是临时态：仿真/新证据到位后要重开，不是一锤定音。
- `not_determinable` 不是“没做”，要写清“缺什么、什么会改变答案”。
- 四态都要进报告；不要混在“已答”里。
- 当前 `dfir_answer` 已接受 `answered/partial/blocked/not_determinable`；两种不确定态都必须给 `unblockCondition`。

## 0.2 派生内容不可直接当原文引用

- OCR 文本、typed 投影、转码/转换后的副本、截图里的文字都是**派生内容**：可以据此作答，但引用必须落回原图/原文件（路径 + 行号/偏移），并在 `basis` 里写明「文字由 OCR/投影识别，需人工核对」。
- 只有走 `dfir_source read`（或 `dfir_tools run` 且输出确实含行号/偏移时）读出来的定位信息才是可引用的锚点；`copy` 出来的副本行号可能与原件不同，引用前在副本里重新定位，不要沿用原文件行号。
- 只入元数据的图片/视频不要编角标：引用落回原始文件；这类条目没有可锚定的 `evidenceRef`（等价于对方项目里的 `citable=0`）。
- 否定答案同样要写覆盖：查了哪些路径/时间窗/工具、索引是否 covered；零命中不等于不存在（`dfir_check` 会报 `negative-without-coverage`）。

## 1. 先建题面

- 把每道题原样录入 `dfir_open.questions`（题号必须与试卷一致）。
- 标注题型：win-host / memory / pcap / linux-server / database-app / mobile-app /
  emulation / stego-encoding / timeline（与 `dfir_route` 一致）。
- 记录每题的分值与提示；提示往往是关键线索。

## 2. 先易后难（按成本，不按难度分流模式）

**先用 `dfir_triage action=init` 建题队列**：low / medium / high 只是启发式，看到实际数据后可 `update` 修正。

- **low**：检材基本信息、账号/最近登录、明确的注册表键值/文件路径/日志字段、明文数据库单条记录、strings、时间戳、哈希、计数。先做。
- **medium**：多步解析、单表关联、单个 pcap、简单时间线。第二梯队。
- **high**：实际需要 VM/设备动态、批量 OCR、大范围恢复或长时间计算。Lite v4 按依赖与实际动作修正成本，有界执行；已知密钥、已解析字段不因关键词延后。Pro 按其独立编排契约。

不要在不做 triage 的情况下从第一题一路硬啃；也不要把 high 直接标 blocked。每完成 3–5 题用 `dfir_check` 看 triage 未收口项。

## 2.1 静态不够就动态

触发：静态读取/挂载两次失败、数据只在运行时/临时目录/加密服务/容器层、镜像引用文件已删除但运行态有痕迹。

Lite v4 先按 dfir-lite-routing 区分场景：计算机/手机/服务器先火眼；服务器静态不足再 WSL/BootMagix，APK 用 jadx/雷电及其产品 Skill。不要强迫所有领域走同一条挂载→VM→APP 链。  
动态前只读/快照、默认断网；需要管理员/改网段/对外连接时，把精确命令交给用户请求一次。**没有尝试可行动态路径之前，不要整类判 blocked。**

## 3. 每题流程

```
题目 → 定位检材/路径 → 提取 → 交叉验证 → dfir_answer
```

- 答案必须带 `basis`：文件、键值、偏移、命令与输出片段。
- 能给出“为什么不是其他选项”的证据更好（选择题）。
- 拿不到就 `blocked`/`not_determinable`，写清“卡在哪、试过什么、缺什么”，不要猜。

## 4. 答案格式

- 大小写、空格、单位、时间格式按题目要求；没要求时保留原始值。
- 选择题只填选项字母；填空题不要带多余标点。
- 时间题注意时区与格式（`YYYY-MM-DD HH:MM:SS`）。
- 数量题注意“组/个/条”的口径。

## 5. 交叉验证

- 关键结论至少两个独立来源（注册表 + EVTX、内存 + 磁盘、日志 + PCAP）。
- 两个来源冲突时：先查时区/时钟/版本，再判断哪个更可信；不要直接二选一。
- WP 里的答案也可能是错的（作者自己会标注“题目描述有误”），以检材观察为准。
- 推断题（由格式/邻近题反推）要标 `inference=true` 并降置信度。

## 6. 负结论的 coverage

“没有/未发现/已清除”必须绑定：

- **检索面**：查了哪些路径/分区/用户/时间窗/工具。
- **索引状态**：火眼 `index_state=current` 且 `index_coverage=covered`；否则 keyword 零命中不能支撑否定。
- **排除清单**：排除了哪些同名文件/替代路径/编码。
- 写 `dfir_note(kind="absence")`，字段：query/tool/scope/state；`dfir_check` 会对无 coverage 的负结论告警。

## 7. Checker / Challenger 回环

**先分轨**：

- **案件轨（默认）**：日常取证/IR，不调用平台 `submit_answer`；`dfir_answer` 只要 answer/basis，不需要 `answerFormat/submitValue/writeups/submissions`；Writer 可选。
- **竞技轨**：比赛/判分平台才启用 Writer + `dfir_writeup` + `dfir_submission` + 错误预算。

**Pro（Team）**：

1. Worker 落答案：案件轨 answer/basis；竞技轨另含 `answerFormat` + `submitValue`。Lead 跑 `dfir_check` → 派 `checker`（独立上下文）。
2. `pass` → 案件轨收口/report；竞技轨派 `writer` 写 WP / 核逐字格式，Writer `ready` 后 Lead 才能 `dfir_submission precheck`。
3. `revise` → 回同一 Worker（≤2 次）；`blocked`/`inconclusive` → `challenger`。
4. Challenger：`unblock` → 新工单；`not_determinable` → 记 limitation；`escalate` → 问人。
5. **仅竞技轨**：无 Checker pass、无 ready WP、无 `precheck allowed` 不准提交平台；平台 `submit_answer` 只由 Lead 调。
6. **仅竞技轨**：同题错 1 次即停；第二次必须 `newEvidence` + `formatRechecked=true`；错 2 次 park，禁止盲试变体。

**Lite（单 agent）**：

- 不自动跑 Checker/Challenger；`dfir_check` 只做结构自检（未答/缺 basis/未知引用/blocked 缺原因/检材漂移）。
- 人工复核：看答案 + 依据 + 置信度；必要时让 Lite 补证据或换角度。
- 用户明确说“用 Challenger 角度再试”时，才加载 `dfir-role-challenger`。
- 报告不写“已验证”，只写答案/依据/置信度/blocked 原因。

## 8. 阶段自检

每完成一组题或阶段结束调用 `dfir_check`（不要每题都跑）：

- 未答题、缺依据、未知证据引用、检材漂移。
- `blocked` 题要在报告里单列，不能混在“已答”里。
- `answer-conflict`（同题多版本）由 Lead 裁决；`verification-stale` 要重跑。

## 9. 常见坑

- 题目问“最后一次/第一次”，却拿了排序后的第一条。
- 多选题漏选；单位（KB/MB/字节）不一致。
- 把“文件存在”当“文件被执行”；把“安装”当“运行”。
- 只看一个用户/一台设备；题目可能问“所有账号/所有设备”。
- 比赛检材有“毒点”（加密备份、未给密码的压缩包、被改过的镜像）——先记录，再决定是否绕。
- 先下结论后验证（默认值幻觉）：任何“通常/应该”的断言先跑一条读取命令。
- 时间压力靠心算：只引用 time-context 的采样值；超过 15 分钟没重采样就警告。

## 10. 实战节奏（先落库 / 脚本规范）

- **先落库再深挖**：每确认一题立即 `dfir_answer`（或写入答案台账），不要攒到收尾；长会话被门禁打断时不丢已得结论。
- **答题顺序**：先用单点强证据题打底（短信 `mmssms.db`、`telecom/phone-account-registrar-state.xml`、`com.mobiletools.systemhelper` 拿号码/IMEI/IMSI），再做 App 内业务题，减少空转。
- **脚本规范**：脚本只写 UTF-8 日志文件，控制台只打印 ASCII 摘要（如 `doneN`）；中文 `print` 在 Windows 控制台易触发编码崩溃（exit 1）；大输出用 `read`/`grep` 读日志，不整屏打印。
