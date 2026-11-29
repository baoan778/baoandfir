---
name: dfir-triage
description: Lite v4.1 的依赖优先队列、实际动作成本、TDI 估计、场景升级与题组外部记忆。
whenToUse: 开案后开始逐题取证前，或出现失败重试、依赖、密钥、运行态数据和上下文压力时。
---

# Lite 取证调度

证据优先：题干、答案格式、历史 WP 不是本案证据。先绑定用户指定检材；计算机/手机/服务器先 dfir_source inspect，APP 先读雷电 Skill 并探测。具体路线加载 dfir-lite-routing。

dfir_open 自动初始化 triage 与题组 checkpoint。dfir_triage next 只选依赖已 done 的题，再按实际成本、TDI 排序；high 默认可按任务授权有界执行。TDI 由剩余步骤、信心、上下文占用和失败次数估计，只是调度指标，不证明答案正确。

| 成本 | 当前动作 | 处理 |
|---|---|---|
| low | 已解析字段、已知密钥测试、定向配置/注册表/SQLite/日志 | 优先执行 |
| medium | 多步定向解析、单流流量、短时间线、受限内存提取 | 依赖就绪后继续 |
| high | VM 启动、设备动态、批量 OCR、大范围恢复、未知密钥长计算 | 限时分批、保存恢复点，不因关键词直接放弃 |

1. 读完全部题，确认 topic/evidenceRefs/dependsOn，修订 checkpoint 分组。关联题先检索本案 checkpoint；若原映射过窄，用 scope question 明确修订并记原因。
2. 取就绪题，明确对象、缺口、一个下一动作与成功条件；等工具返回再决定下一步。商业解析不足后 fallback 查询本地工具并实际尝试。
3. 同工具、同参数及输入版本连续返回相同结果三次会阻止重复调用；新目标、分页、修改后的脚本可继续。静态不足且确需运行态时，prepare 对应 Skill 后尝试有条件动态升级；设备/许可证/只读条件缺失记录真实错误。
4. dfir_answer 自动写答案/claims、更新 triage，并在题组全部有记录时 checkpoint。blocked/not_determinable 写 unblockCondition；blocked 不是解出。
5. 每阶段 dfir_check，它是结构检查。关键结论交叉验证，交人工复核。大输出落 artifacts，压缩前保存未决项与精确来源，恢复先显式绑定案件。

已知密钥必须立即验证解密。恰好五位数字为00000..99999，用 dfir_archive digits5 固定集合、限时和恢复；取消旧500组门槛。超时不等于穷尽，命中后须完整测试及解压。OCR 每批≤20张，可按任务继续多批。

上下文以实际后端容量为准，不假定200K。案后 Raw 保存在本案 experience；Wiki 维护和 Skill 修改放在独立复盘。

## v4.1 执行与恢复

单一真源是execution-plan.json；triage/todo-projection由计划及实时答案生成。status查看，plan传nodes+reason修订（所有题恰好覆盖一次，允许空questionIds的共享前置，依赖无环）。next按依赖、实际成本与TDI调度，可明确选questionId/nodeId。

每次分析先 next，示例：`action=next questionId=Q1 toolName=read_file methodFamily=unit-read target=ev-1 successCondition=取得ExecStart行`，再实际read_file登记路径。target为绝对路径/ev-N，不是描述。参数错可重新next替换尚未执行的同工具动作；取消用`finish outcome=cancelled`。允许结果为evidence/hypothesis_excluded/no_gain/error/in_flight/cancelled，不猜枚举。未执行不能记evidence；已执行的证据用artifactPath+locator记录。

needs_resume时先checkpoint resume，epoch可省略；程序实际重读计划和检查点，并保持当前答案、累计诊断计数及用户最新转向。status和文字声明不能代替恢复回执。旧方法族与静态预算计数仅用于诊断，不再截断路线；真实输入与结果重复检测跨压缩/重启保留。用户先仿真/运行时密钥则prepare emulation；不把静态成功设为前置。

key的verified/decrypted状态必须有结构化验证回执：verified=true、精确目标SHA256、verificationMethod，decrypted另需ok和已存在extracted输出。archive工具自动生成并登记；其他工具应保存真实验证结果再登记。不得为绕过门禁编造回执。

reconcile需要resourceId、resourceStatus（settled/cancelled/in-flight）、现存artifactPath及具体note。结果未知先查外部状态，停止/读取任务输出在恢复门禁下仍可用。详见LITE-V4.1.md。

## Lite v4.2 连续执行

先选择真实问题；直接调用工具，由运行层自动领取并结束动作。多个问题共用检材时用 next questionId 选择一次，显式一次性动作仍兼容。不因固定次数或耗时将有进展的问题标为 blocked。
