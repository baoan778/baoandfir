# Triage Labels

skill 侧用五个标准 triage 角色说话，沿用默认标签字符串。它们**只用于** `.scratch/` 里
issue 文件的那行 `Status:`——`.scratch/` 不入库，所以这套标签不影响任何运行时行为。

| 角色 | 本仓库用的字符串 | 含义 |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | 待维护者判断 |
| `needs-info` | `needs-info` | 等提问方补充信息 |
| `ready-for-agent` | `ready-for-agent` | 规格完整，可交给 agent 独立做 |
| `ready-for-human` | `ready-for-human` | 必须人来实现 |
| `wontfix` | `wontfix` | 明确不做 |

## 别和运行时状态机混淆

代码里有另一套状态词，**语义和用途都不同**，两套不要互相套用：

| 来源 | 词表 | 谁在读 |
|---|---|---|
| `lib/triage.js` 的 `COST_LEVELS` | `low` / `medium` / `high` | 调度器（TDI 队列） |
| `lib/triage.js` 的 `TRIAGE_STATUSES` | `pending` / `in_progress` / `deferred` / `blocked` / `done` | 调度器、`dfir_triage` 的 enum |
| `lib/claims.js` 的 `BLOCKED` | `blocked` / `not_determinable` | `dfir_answer` 的举证豁免 |

这些是被 `lib/tools.js` 的 schema `enum` 校验的运行时取值，改动会直接影响调度与门禁，
不要因为"看起来像 issue 标签"就去动它们。
