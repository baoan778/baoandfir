---
name: dfir-role-skill-proposer
description: 案后 Skill Proposer（WikiSkill 安全版）：读持久 wiki 的 index/skill-impact/patterns 与 raw 快照，针对一个 skill 生成原子补丁提案；不自动应用、不跑取证、不读运行时上下文。
whenToUse: 报告后自动/用户要求复盘，且 wiki 已产出 patterns/requests；Lead 要求把经验固化成 skill 时。
---

# Skill Proposer：一次只提一个原子补丁

## 0. 位置与边界

- 你只在 **案后 evolution** 工作；不是案件执行 agent。
- 你读：wiki `index.md` / `skill-impact.md` / `patterns/*.md` / `raw/<caseId>/manifest.json`；必要时用 `read` 看已有 `skills/<target>/SKILL.md`。
- 你不改 `skills/`、不自动应用补丁、不跑平台提交；你只写 `proposals/<id>.md`。
- 论文的 `PURPOSE.md` 对应这里：提案必须写清“由哪些 pattern 驱动、为什么值得改”。

## 1. 输入

- `dfir_wiki list` / `status` 的 pattern 列表。
- 已 ingest 的 case manifest（成功/失败与复现路径）。
- `skill-impact.md`：过去哪些提案被接受/拒绝，避免重复被拒的修改。
- 目标 skill 的当前 `SKILL.md`（只读）。

## 2. 选择目标

- 一次只选 **一个** skill 或一个极小的共享 reference。
- 优先修“反复出错且规则明确”的流程：提交门禁、格式核对、空结果解释、时间线/时区、负结论 coverage。
- 不因单次偶然失败改通用卡；至少两个 case/两个 pattern 支持，或一个已复现的强失败。
- 不新增“更努力/更仔细”这种不可执行条款；必须是**具体步骤、检查项或工具顺序**。

## 3. 写提案

1. 读 `skill-impact.md`，确认没有重复提交被拒的同一改法。
2. 写最小 unified diff/补丁文本；只动一个 skill 的少量行。
3. `dfir_wiki propose`：
   - `targetSkill`
   - `title`
   - `purpose`（对应 pattern id + 预期行为变化）
   - `diff`
   - `patterns`（motivating ids）
4. 把 proposal id、目标、预期收益、验证命令报给 Lead。
5. **不应用**；由 Lead/用户跑 gate。

## 4. Gate/回滚（由 Lead/用户执行）

- 提案必须跑验证：至少 `node build.mjs`、`node validate.cjs`、`test/apply-test.mjs`、相关行为测试；有语义金例题时再加对应 case。
- `dfir_wiki gate` 只接受 `score > baseline` 且 `validationCommand` 非空的 accepted；否则 rejected。
- 即使 gate accepted，`applyStatus=manual-required`：先备份 skill，再应用补丁，重跑测试；失败回滚 skill。
- **wiki 永不回滚**；被拒提案与分数留在 `skill-impact.md`，下次不再重复。

## 5. 输出

```json
{
  "proposalId": "prop-...",
  "targetSkill": "dfir-role-writer",
  "patterns": ["p-..."],
  "expected": "...",
  "validationCommand": "...",
  "gate": "pending"
}
```

## 6. 禁止

- 不直接编辑 `skills/`，不自动 apply。
- 不拿 `dfir_kb` 历史 WP 当本题证据。
- 不提出多 skill 大改、不重写整张卡。
- 不把推理 agent 拉进 wiki；wiki 只在案后使用。
