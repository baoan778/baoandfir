# 工具面成本（改工具前先量）

> 从 README 拆出。

```bash
node tools/schema-cost.mjs          # 27 个工具逐条：description / 参数散文 / 结构 JSON
node tools/schema-cost.mjs --json   # 机器可读，便于对比改动前后
```

只统计模型真正看得到的字段：DSH 的 `projectToolSchema()` 只下发 `name / description /
parameters`，`output.schema` 只用于校验与渲染、**不进 prompt**。用真实 AgentLoop 抓到的
请求体实测：`model-facing = 29,025 字符`，其中描述 3,939、参数散文 5,334、结构 JSON 19,752。
散文全部砍半也只省约 2,653 字符（9.2%），所以「删描述瘦身」性价比很低；
真正有效的是**按模式裁剪工具面**：`local` 档只下发核心 13 个，14,277 字符（-51%，见「一个预设，两种模式」）。

## 实测基线卡（改性能前先填，没数字就写「未测」）

字符成本之外，「快不快」也要有基线，否则改动前后各说各话。复制这张表填实测值（同一台机器、同一宿主版本才有可比性）：

| 项 | 值 |
|---|---|
| 采集日期 / 机器 | |
| Node / Python | |
| 宿主 DSH / 本插件版本 | |
| 模型与网关 | |

| 场景 | 命令 | 耗时 | 能否复跑 |
|---|---|---|---|
| 起会话 + 首轮工具调用 | | | |
| `dfir_open`（10 GB E01，无提供哈希） | | | |
| `dfir_source ls`（挂载后 1 万条目目录） | | | |
| `dfir_tools run tshark -r <pcap>` | | | |
| `dfir_report`（30 题） | | | |

纪律：**只填实测**；没条件跑的写「⚠ 未测 + 原因」，不要把缺样本/缺端点写成通过。

