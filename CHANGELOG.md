# 变更记录

## [0.26.7] — 2026-11-30

复盘收口（E01能力探测）：逐条核实 13 条缺陷与 5 项优化，其中把上轮"已修"实为无效的缺陷 3 真正修好。

- **缺陷 3（here-string → `wsl -e bash -s` 的 BOM）真修复**：实测真因不是 `$OutputEncoding`，
  而是控制台代码页 65001 让 PS 5.1 给原生命令 stdin 恒加 `EF BB BF`（默认 / UTF8nobom / ASCII
  都一样，`chcp 936` 才没有），换编码器只是把两个 BOM 变成一个。改为在 bash 侧用 `sed` 剥
  BOM+CR，注入片段不含双引号以穿过 PowerShell 原生参数转义；回归含端到端真管道复现。
- **其余缺陷逐一核实并保留修复**：`dfir_mount` GPT/FUSE 分区枚举（真实 mmls 输出回归）、
  `wsl -l -v` UTF-16 解码、预算墙一次拦截、后台任务落定未回读点名、语法模板注入
  （`lib/recipes.js` 13 条带 `verifiedOn`）、取数面登记、账本口径 / 取数面报告。
- **门禁**：build 逐字节复现 / validate / manifest 1289 files / verify-full pass /
  tests PASS=79 SKIP=8 FAIL=0 / check-versions·public-check·doctor 全绿。

## [0.26.6] — 2026-11-29

- **停滞计数口径修正**：`bumpStep` 从 `systemPrompt.context` 的 text 回调（每次上下文装配都跑，
  一步 2~3 次）移到 `agent/pre-step`（每步一次）。实测 19 个真实步骤被记成 37 步，
  `STALL_STEPS=20` 的阈值 8 步就被击穿，正在解题的会话被持续提示「写 HANDOFF 开新对话」。
- **协议加两条硬规则**（`lib/protocol.js`，实测依据见本地复盘记录，不入库）：
  「一步一件事」——Lite 拒绝并发调用，多个独立读取合并成一条命令，本场 5 次拒绝≈2.5 分钟；
  「压缩后先读再动」——compaction 之后先读 `HANDOFF.md` 与 `artifacts/reports/*.md`，
  不要重新 resume、重读全量索引、重跑已完成提取。
- **`dfir-app-analysis` 补 WebView 落点表**：混合应用的等级/昵称等「名称」类字段在
  `app_webview/Default/HTTP Cache/Cache_Data/*_0` 与缓存的 JS 映射表里，DB 只有数字 id。

## [0.26.5] — 2026-11-29

实战测试（`cases/shizhan-20261129`）暴露的五处缺陷，按缺陷逐条修：

- **输出协议守卫（新）**：`lib/output-guard.js` 挂在 `llm/stream` 上。assistant 输出出现伪工具调用标签
  （`<name="write">` 这类）或 `</thinking>` 泄漏进正文时，把 finish 改写成
  `MALFORMED_RESPONSE`，交给已有重试策略重发；此前这种消息被当成「模型答完了」，
  turn 以 `completed` 静默收尾，日志里一条 error 都没有。
- **pwsh 中文编码**：含非 ASCII 的 pwsh 命令前置 `[Console]::OutputEncoding=UTF8`
  引导行，PowerShell 5.1 不再按 cp936 写 stdout/stderr（实测 before=gb2312 → after=utf-8）。
- **pwsh 解析失败换路**：`ParserError / MissingExpressionAfterToken` 触发 block 反馈，
  明确要求「写成 .sh/.ps1 再执行」，不再让模型原样重试嵌套引号命令。
- **守卫误拦**：命令里的绝对路径令牌先过 `looksLikeAbsolutePath()`，
  不再把 Python 格式串反转义出的 `f:\n` 当路径拒掉（step 26 的整条索引脚本就是这么被拦的）；
  同一命令被同一规则连续拒绝 ≥2 次时追加「换做法」指令（step 7/8/11/15 都耗在同一个拒绝上）。
- **答案 evidenceRefs 继承**：`dfir_answer` 缺 `evidenceRefs` 时按题目映射 / 单检材继承，
  不再报错逼模型整条重发（step 47→48 白丢 70 秒）。
- **停滞计数跨会话泄漏**：`stepsSinceAnswer` 是案件级状态，接管案件时清零，
  否则新会话第 54 步就收到「已连续 100 步没有新答案入账」，被推向写 HANDOFF 收摊。

测试：`test/output-guard-test.mjs`、`test/guard-tokens-test.mjs`（夹具取自事故现场）。

## [0.26.4] — 2026-11-29

- 公开发布准备：清理本地开发记录与学习材料，README 重写，作者统一为 `baoan778`。
- 保留 27 个 `dfir_*` 工具、单预设双模型档、证据门禁、离线知识库与诊断 CLI。

## 0.26.x 系列

- 0.26.0：新增 `dfir_timeline bucket`、`tools/case-brief.mjs`、`tools/export-answers.mjs`。
- 0.25.x：新增 `tools/env-report.mjs`、`tools/gateway-selftest.mjs`、派生内容引用纪律。
- 0.24.x：清理零引用模块，补充构建/安装文档。
