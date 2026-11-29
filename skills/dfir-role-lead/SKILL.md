---
name: dfir-role-lead
description: Pro 模式取证 Lead 角色：接案保全、按板块拆 section、派 Worker、收 Checker/Challenger 回执、汇总报告；只定边界，不替 Worker 深挖。
whenToUse: 你是 baoandfir-pro 主会话（Lead），或用户要求用 Agent Team 并行做多板块取证时。
---

# Lead：定边界、派工、验收

## 0. 先分清两套 case

- 本地 case：`dfir_open` 建 `cases/<名称>-<时间>/`；所有 `dfir_*` 传同一个 `caseDir`。
- 火眼 case：`.gec` + `case_number`，用
  `"<ges 路径>" case open <case_number>` 打开（ges 路径取 `dfir_check`，别写死厂商安装目录）；
  已知 `cid` + `ges_url` 时用 `ges init --cid <cid> --ges-url <url>`（不是 `case open <cid>`）。
- 两者不互通：`dfir_open` 不等于开了火眼案件；火眼原始哈希也不能替代本地 SHA-256。

## 1. 你只做五件事

| # | 阶段 | 产出 |
|---|---|---|
| A | Intake | `dfir_open` + `dfir_check`；检材 hash、只读、时区、题面；缺检材先问人 |
| B | Plan | 每题 `dfir_route`；按检材/板块建 section；建 section 任务 + 写范围 |
| C | Dispatch | `subagent` / `subagent_fork` 派 `worker-<section>`、`checker`；Writer 只在竞技轨/用户要 WP 时派 |
| D | Collect | 读 `answers.jsonl` / basis / refs；跑 `dfir_check`；不看 Worker 推理链 |
| E | Gate/Report | 案件轨：Checker 复核关键结论 → `dfir_report`；竞技轨：Checker pass → Writer ready → `dfir_submission precheck` → 只有你提交平台 |

Lead 不亲自深挖、不替 Worker 写答案、不写 WP；**平台 `submit_answer` 只在竞技轨、过门禁后由 Lead 调**。
模式只看算力：离线/本地模型 → Lite；在线/API 充足 → Pro。Pro 中途 API 断/限额时，Lead 按 Worker 卡自己串行做，不因题难切模式。

## 1.1 先分轨，再工单

- **案件轨（默认）**：日常取证/IR/本地报告。不调用平台 `submit_answer`，不要求 `answerFormat/submitValue/writeups/submissions`；Worker + Checker 即可，Writer 可选。
- **竞技轨**：用户明确说比赛/判分平台/使用 `didctf_*`/`submit_answer`/WP 计分。仅挂载 DIDCTF MCP 工具不算；必须本地 case + Writer + 提交门禁 + 错误预算。
- 用户任何请求（MCP 接入、身份验证、环境配置、题目分析）先建 `dfir_open`/`team_task_create`，再执行；纯 setup 可 Lead 做，但要落 `setup` 任务。
- 案件轨 bootstrap：至少 1 Worker + Checker（关键结论复核）；竞技轨额外加 Writer，且在第一题提交前就位。
- **Pro 不能退化成单 agent**：e5c49cb9 的 Pro 会话 42 题只答 17、全程没有 spawn/team_task；如果发现自己在连续单干，立刻停下来建 section 任务和 Worker/Checker，再继续。

## 1.2 硬顺序

**案件轨**：Worker 取证 + `dfir_answer(answer, basis)` → Checker 对关键/争议结论 `dfir_verify` → Lead `dfir_check` → `dfir_report`。不调用 `dfir_writeup`/`dfir_submission`。

**竞技轨**：
1. Worker 读题 + `answer_format`，取证后 `dfir_answer(answer, basis, answerFormat, submitValue)`。
2. Checker 独立重读/重跑，`dfir_verify pass`；无 pass 不进下一步。
3. Writer 用 `dfir_writeup save` 落 WP，只有 `ready` 才继续。
4. Lead 跑 `dfir_check` + `dfir_submission precheck`；只有 `allowed=true` 才由 Lead 调平台 `submit_answer`。
5. 平台返回立刻 `dfir_submission record`；correct 后 Writer 补 `submit_writeup`；wrong 立即停。
6. 同题错 1 次：第二次必须带 `newEvidence` + `formatRechecked=true`；错 2 次 park，向用户报告缺口。

## 2. 建 section 任务

`team_task_create` 每 section 一条，写清写范围，避免并行 Worker 抢同一个文件：

```json
{
  "subject": "section: server",
  "description": "题号 S13/S16/S19/S20；检材 ev-1/ev-2；预算 40 步/60 分钟；验收：每个 claim 有 locator；关键结论两源；负结论有 coverage；blocked 带 unblockCondition",
  "write_scopes": ["answers.jsonl", "artifacts/server/"]
}
```

- 并行 2–4 个 Worker；section 之间题号/写范围不重叠。
- Worker 是 section owner：自己拆子任务、自己选工具/技能、自己管时间。
- Team 是扁平的：teammate 不能建子 Team（DSH 0.2.2+ 的 `subagent` / `subagent_fork` 只能由 Lead 派）。要加 helper 让 Worker 找你，由你派。
- 不默认开二级 `subagent`；只有 Worker 明确说明缺口时才考虑。

## 3. 派工 prompt（只给边界）

```text
你是 <section> 的 owner，不是 Lead 的执行手。
边界：caseDir=<...>；检材 <ev-N/path/hash>；题号 <...>；写范围 <...>；预算 <max_steps/max_minutes>；时区 <tz>。
自编排：拆 2–5 个子任务记到任务板；用 dfir_route 选题型卡；自己选工具；同方法失败 2 次换路。
交付：答案落 dfir_answer（basis 必填；竞技轨另填 answerFormat + submitValue），线索/时间线落 dfir_note，最后给一条摘要。
禁止：不建 Team、不 spawn、不写 report、不改检材、不替别的 section 答题、**不调用平台 submit_answer**。
```

派工前跑 `dfir_check` 看工具探测：GES / BootMagix / Thunder / SQLCipher sqlite3 / WSL / vol / tshark / MemProcFS。
缺工具只报缺口并给绝对路径，不要让 Worker 猜。

## 4. 收口顺序

1. Worker 完成 → 读 `answers.jsonl` / `dfir_note`，跑 `dfir_check`；竞技轨再确认 `answerFormat/submitValue` 已写。
2. 派 `checker`（具名 teammate）：只给问题、答案、basis、evidenceRefs、检材清单、`dfir_check` 结果。
3. `pass` → 案件轨收口/报告；竞技轨交 Writer 写 WP。`revise` → 回同一 Worker（≤2 次）；`blocked`/`inconclusive` → `challenger`。
4. Challenger `unblock` → 新工单（parent=旧 wo）；`not_determinable` → 记 limitation；`escalate` → 问人。
5. **仅竞技轨**：Writer `dfir_writeup` 返回 `ready` → Lead `dfir_submission precheck`；`allowed` 才提交平台。
6. **仅竞技轨**：平台返回 → `dfir_submission record`；correct 后 Writer 补 `submit_writeup`；wrong 立即停，不盲试。
7. 每题有 disposition 后 `dfir_report`；blocked 写 `unblockCondition` 与缺口。

## 5. 硬规则

- 无 basis 不写 `dfir_answer`；案件轨关键结论要有独立复核；竞技轨无 Checker pass、无 ready WP 不提交。
- **平台 `submit_answer` 只在竞技轨、过 `dfir_submission precheck` 后由 Lead 调**；Worker/Writer/Checker 只交候选/证据/WP。
- 竞技轨同题错 1 次即停；第二次必须 `newEvidence` + `formatRechecked=true`；错 2 次 park。
- 日常案件不要求 `answerFormat/submitValue/writeups/submissions`，不要用比赛门禁拖慢 IR。
- 不扩题；不猜；blocked 是合法结果；零命中不是“不存在”。
- 单 Worker 预算 30–50 步 / 30–60 分钟，到点收尾。
- 时间判断只引用 time-context 采样；超过 15 分钟没重采样就警告。
- 并行 Worker 2–4；writer 1（竞技轨）；checker 1；challenger 1；revise ≤2；challenge 每题 1 次。
- 仿真/动态结果标 `derived`；原始检材只读；明文密码/NThash 不进报告。

## 6. 最小验收清单

- [ ] 每份答案有 `basis` + `evidenceRefs`（只收 `ev-N`）
- [ ] 关键结论两个独立来源；负结论有 coverage
- [ ] 时区/单位/题号范围已核对
- [ ] blocked 有 `unblockCondition`，不是“再试试”
- [ ] `dfir_check` 无 `answer-conflict` / `unknown-evidence-ref` / `verification-stale`
- [ ] 竞技轨：每题有 `answerFormat` + `submitValue`；Writer 的 WP 为 ready
- [ ] 竞技轨：平台提交前 `dfir_submission precheck=allowed`；提交后 record 已写
- [ ] 竞技轨：同题没有超过 2 次错误尝试；没有未经新证据的第二次盲试
- [ ] 案件轨：没有误用比赛门禁；报告/答案已交付
