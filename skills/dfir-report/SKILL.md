---
name: dfir-report
description: 取证报告：Pro 详细模板（答案表+验证列+blocked/unblock+限制+附录）与 Lite 极简模板（题号/答案/依据/置信度/blocked 原因），以及 docx 导出与 IR 附加。
whenToUse: 答案已基本齐备，需要生成报告、交付答案表或导出 docx 时。
---

# 取证报告

## 1. 生成 Markdown

```
dfir_report()
```

生成 `cases/<案件>/report.md`。报告口径由模式决定：

- **Pro**：详细模板（答案表 + 验证列 + blocked/unblock + 时间线 + 关键发现 + 附录）。
- **Lite**：极简模板（题号/答案/依据/置信度/状态 + blocked 原因），不要验证矩阵/长附录。

## 2. Pro 详细模板

1. 基本信息（案件、场景、时区、开案时间、火眼案件号）
2. 检材清单（路径、类型、大小、SHA-256）
3. 答案表：题号 | 问题 | 答案 | 状态 | 验证 | 依据 | 证据 | 置信度
4. 时间线（事件时间、描述、来源、证据）
5. 关键发现与假设（observed / inferred 分开）
6. blocked / not_determinable 清单：原因 + `unblockCondition` + 缺口
7. 附录：工具/采集命令、中间产物路径、verifications.jsonl 说明

答案表要求：

- 每题一行；题号与试卷一致；答案用原始值。
- 依据要能复现：文件路径 + 键/偏移/行号/记录 id + 命令。
- `blocked` 单独标注“未获取”，不要留空或猜；`partial` 写清缺哪部分。
- 置信度：high（两个独立来源 + Checker pass）/ medium（单来源但可复现）/ low（间接推断）。
- 验证列只引用 `verifications.jsonl` 的 `pass`；`stale`/`insufficient` 不算已验证。

## 3. Lite 极简模板

只保留五列：

```markdown
| 题号 | 答案 | 依据（证据） | 置信度 | 状态 |
|---|---|---|---|---|
| S16 | 5000 | challenge.db / shipment_core: SELECT count(*) = 5000；dataset_meta 7/ACTIVE | high | answered |
| S13 | — | 面单 353 张，无 1621/4474；`shipment_secret` 未解 | low | blocked |
```

- 不要写“已验证/验证矩阵/长附录”；Lite 没跑 Checker，报告不得暗示已验证。
- blocked 原因写在 Blocked 节：缺什么密钥/采集/设备/授权，什么条件可解锁。
- 依据一行能复现即可：文件 + 表/键/偏移 + 命令或查询片段。

## 4. 证据引用

- 检材：`ev-1`、`ev-2`（case.json 里的 id）。
- 火眼记录：`Goldeneyes://<case_number>/<node_id>#<行号>`，放 `basis`/报告引用，不放 `evidenceRefs`。
- 报告里不要贴大段原始日志；关键片段（≤5 行）放附录，正文只给结论 + 引用。
- 哈希写完整 SHA-256；不要只写前 8 位。

## 5. 导出 docx

比赛/单位要求 Word 时：

1. 先确保 `report.md` 内容完整。
2. 用 `office-docx` 技能把 Markdown 转 docx（保留标题层级、表格）。
3. 检查表格是否跨页断裂、中文是否乱码、页眉页脚。
4. 导出后**不要**再手工改数值；以 `answers.jsonl` 为准。

## 6. IR 报告附加

- 影响范围（主机/账号/数据）
- IOC（IP、域名、哈希、注册表键、文件路径）
- 处置建议（隔离、重置凭据、修补入口）
- 未决问题与证据局限
- 动态/仿真结论标 `derived`，不与原始证据混写

## 7. 常见坑

- 报告数字与答案表不一致（手工改过报告，没改 answers）——以台账为准重新生成。
- 把 `partial` 写成 `answered`；把 `blocked` 留空。
- 时间线混用 UTC 与本地时间，且没标注。
- 把“未验证的假设”写成结论；假设放发现节，结论必须有证据。
- Lite 报告写了“已验证”——没跑 Checker 就不能这么写。
- `verification-stale` 还标“已验证”——答案变更后旧 verdict 已失效。
- 涉密/隐私数据脱敏：报告对外时隐去身份证、手机号、密码；比赛按题目要求。
