# Domain Docs

本仓库怎么消费领域文档。

## 先读这些

- `README.md` —— 行为与限制的权威说明。
- `docs/reports/审查报告-2026-11-16.md` §10 —— 「已修 / 有意不做」的台账，避免重复提同类建议。

**没有 `GLOSSARY.md`，也没有 `docs/adr/`，且不打算加。** 见到引用这两个路径的指引，
按不存在处理，不要为了"补齐结构"去新建它们——领域词已经由代码定义，再造一份文档必然漂移。

## 领域词从哪来

不要发明词，也不要换同义词。权威来源是这几个模块的导出常量和 README 的对应段落：

| 词 | 定义处 | 含义 |
|---|---|---|
| `claim` / `evidenceRef` | `lib/claims.js` | 一条答案与其引用的证据；`BLOCKED` 集合里的状态豁免举证 |
| `provenance` | `lib/provenance.js` | 答案依据能否对上某次真实工具运行的锚点（摘要/路径/表/键/偏移） |
| `cost` / TDI 状态 | `lib/triage.js` | `low/medium/high` 与 `pending/in_progress/deferred/blocked/done` |
| `partial` / `coverage` | `lib/os-ges.js` 等 | 枚举被时间预算截断；`partial` 必须说明，不能当"不存在" |
| 降级口径 | `skills/contracts/` | 商业套件缺失时可做什么、不能声称什么 |

改这些常量时，README 中引用它们的段落要一起改——数字和词表在文档里是硬编码的。

## 提案里碰到"与既有取舍冲突"

显式写出来，不要静默覆盖。本项目的多数"缺陷"在 `docs/reports/审查报告-2026-11-16.md` §10 里
已有"不改"的理由（例如 `package.json` 故意不声明 `peerDependencies`、
`kb/corpus/**` 故意不入库），重开这些议题要给出新证据，而不是重新陈述问题。
