---
name: dfir-kb-routing
description: 手册与 WP 的检索纪律：先用本仓库自带的比赛手册（题型流程、速查表、检材落点），手册覆盖不到才查历史 WP；两者都不是本题证据。
whenToUse: 遇到不熟悉的题型/工具链、需要速查表（事件 ID、Logon Type、Volatility 插件、MFT/时间戳字段）、卡住、或需要判断"该不该查知识库/怎么查"时。
---

# 手册与 WP 检索纪律

本仓库有两套知识源，**用法完全不同**，不要混：

| 源 | 内容 | 怎么用 | 是不是证据 |
|---|---|---|---|
| `dfir_kb source=notes`（默认） | 本仓库自带的比赛手册：21 个技术方向的标准流程、必查检材与落点、约 90 张速查表、11 类题型解法 | 直接照查当前检材；`dfir_route` 已自动附上对应章节 | **不是**，但可作方法依据 |
| `dfir_kb source=wp` | 历史比赛 WP（西电取证 Wiki 等） | 先验证赛事/年份/版本/检材是否匹配 | **不是**，是别人的经验 |

## 1. 什么时候查哪个

- **先看 `dfir_route` 的 `guide`**：它已经带上该题型的流程、必查项、检材落点表和易错点。不要再手工拼一遍。
- 需要**具体数值**（事件 ID、Logon Type、Sysmon EventID、Volatility 插件名、邮件字段、SQLite 时间单位）→ `source=notes`。
- 手册里没有这个方向 / 现象很罕见 → `source=wp`。
- 题目基础信息、已经能直接读出的字段、当前观察已经明确的事实 → 都不用查。

## 2. notes 怎么查

```
dfir_kb({ query: "事件 ID 4624 Logon Type", topK: 2 })                     // 默认 source=notes
dfir_kb({ query: "MFT 时间戳 SI FN", artifact: "windows" })
dfir_kb({ query: "Volatility malfind 进程注入", artifact: "memory" })
dfir_kb({ source: "notes", list: true })                                    // 不知道有什么章节时先列目录
dfir_kb({ query: "iOS 备份 Manifest.db", kind: "ref" })                     // 只查速查表
```

- `kind` 可选：`direction`（方向总章）/ `subtopic`（子技术深入）/ `ref`（速查表）/ `qtype`（题型解法）/ `meta`（手册概览）。
- `topK` 默认 2：手册的块大，塞多了会挤掉检材观察。本地小模型固定 2。
- `direction` 可选：`Windows` / `内存` / `网络` / `移动` / `Linux` / `数据库` / `云` / `多媒体` / `时间线`（按中文关键词过滤 section）。

## 3. wp 怎么查

用"检材 + 工具 + 现象"组合；一次只查一个主题：

```
dfir_kb({ source: "wp", query: "iOS 备份 密码 Manifest.plist 加密", artifact: "mobile", topK: 2 })
dfir_kb({ source: "wp", query: "MySQL ibd 恢复 表结构", artifact: "database", topK: 2 })
```

- `artifact` 可选：`memory` / `pcap` / `windows` / `linux` / `mobile` / `database` / `timeline`。
- 先查"题型 + 现象"，再查"具体工具报错"；不要把关键词堆一起。

## 4. 验证 WP 适用性（必做）

1. 赛事/年份是否接近？工具版本是否一致（Vol3 2.x、GES 版本、iOS/Android 版本）？
2. 检材类型是否相同（Windows build、文件系统、手机型号、MySQL 版本）？
3. WP 作者是否标注"题目描述有误/答案存疑/环境不同"？
4. 与当前观察冲突时，**以当前观察为准**；把冲突写进 notes。

## 5. 不要照抄

- 不要直接复制 WP 的答案/路径/偏移/案件编号/密码。
- 手册的命令与表格可以直接照查，但路径、分区、用户、时间窗要按当前检材调整。
- 引用时写"按手册《…》章节"或"按某届 WP"，**不要写成"已证实"**。
- 手册/WP 的"常见答案"不能替代检材里的 locator；没有 locator 就只是线索。

## 6. 与工具链配合

- `dfir_route` 给方法与落点 → `ges`/`dfir_search` 查当前检材 → `dfir_answer` 记录证据。
- 三者不混：知识库不产生证据，火眼/挂载/原始文件产生证据，answer 记录证据。
- 查完任何知识源后，至少回到检材跑一条验证命令；否则不要把内容写进 `basis`。

## 7. 常见坑

- 手册未构建：`{ available: false, error: "kb/notes.json not built" }` → 跑 `node tools/notes-build.mjs`；期间用 `source=wp` 顶上，并在报告注明手册不可用。
- 把 WP 的答案直接填进 `dfir_answer`，没有本题 locator。
- 只查到一个相似题就停止验证；相似不等于同一检材。
- 用 WP 的"没有发现"支撑本题负结论；负结论必须有本题 coverage。
- 检索结果太长塞满上下文：topK 2 + 摘要，原文按需 `read`。
