---
name: ges-case-management
description: 火眼（GoldenEyes V4）案件管理能力契约与降级口径——本机未安装商业套件时，用本案本地检材（dfir_open/dfir_search/dfir_mount/dfir_sqlite/dfir_pcap）完成等价的案件绑定、检材登记与根目录枚举，并把"未安装"写进结论而不是伪装成"无数据"。
whenToUse: Lite 模式 dfir_source action=inspect 前，或任何需要"火眼案件/检材"语义而本机无 GOLDENEYES_HOME 时。
---

# 火眼案件管理：契约 + 无套件降级

> 这张卡是**契约卡**，不是商业套件文案。它的作用：让 Lite 的
> `ges-case-management` 硬门在**没有火眼的机器上也能被诚实满足**，
> 而不是抛 `Required installed Skill missing` 把整条链路卡死。

## 1. 能力契约（有无套件都成立）

火眼案件管理只提供四件事，缺套件时逐条映射到本案本地能力：

| 火眼能力 | 语义 | 本机替代（无套件） |
| --- | --- | --- |
| 案件容器 | 一个案件绑定一组检材与解析产物 | `dfir_open` 建立的 `cases/<案件>/`（case.json + artifacts/） |
| 检材登记 | 每个检材有唯一 eid、原始哈希、路径身份 | `caseObj.sources[]`：id、sha256、原始路径、read-only 标记 |
| 解析根枚举 | `/case/<路由>/` 列出分类树与记录数 | `dfir_search scope=inventory` 列出本地实际文件；镜像走 `dfir_mount` 只读挂载后 `ls` |
| 解析查询 | 在解析数据上 keyword/regex 检索 | `dfir_search`（本地）+ `dfir_sqlite`（结构化库）+ `dfir_pcap`（流量） |

## 2. 判定：本机到底有没有火眼

按顺序检查，**不得凭印象断言**：

1. `GOLDENEYES_HOME` / `GES_HOME` 环境变量指向的目录。
2. `GOLDENEYES_HOME` / `GES_HOME`；再退到厂商默认安装目录（`<Program Files>/Honglian/GoldenEyesV4` 等），盘符随机器不同，**不要照抄 D: 盘**。
3. 有效安装的标志是 **同时存在** `Python311/python.exe` 与 `pyplugin/pygesclient`。

三者都不成立 → 结论写 **"本机未安装 GoldenEyes V4"**，走第 3 节降级。

## 3. 无套件时的执行口径（必须照做，不能跳过）

1. **先绑案**：`dfir_open` 给出 caseDir；Lite 下 `dfir_source action=intake` 登记检材。
2. **再枚举**：对每个检材列出真实的顶层结构（`dfir_search scope=inventory` 或 `dfir_mount` 后 `ls`）。
   只列根目录**不算**查询覆盖，必须至少对一条实际数据做定向 read/grep（见 `ges-case-analysis`）。
3. **写清缺口**：任何"解析分类不存在"的判断，都必须同时给出
   - 已检查的路径清单，
   - 实际限制（未安装套件 / 未挂载 / 未解密 / 索引未建），
   - 受影响的题号。
4. **禁止的措辞**：「无解析数据」「火眼没解析出」「挂载树只有目录所以没有」。
   正确的措辞：「本机无 GoldenEyes V4，无法验证火眼解析结果；已用本地只读挂载与 `dfir_search` 覆盖 X 路径、Y 类型记录，未覆盖 Z（原因：…）」。

## 4. 装了套件之后

一旦 `GOLDENEYES_HOME` 有效，本卡的降级段落自动不适用：以
`/case/<路由>/` 与 `/evidence_mounts/eid-…/` 的真实返回为准，
能力边界见 `dfir_source action=inspect` 返回的 `GES_CAPABILITIES`。
**降级路径永远不能覆盖真实套件返回的数据**——真实解析结果优先。
