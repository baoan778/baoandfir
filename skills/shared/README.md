# 产品 Skill 共享说明

本目录不是 Skill，与六个产品 Skill 同级，不需要外层 SKILL.md。链接相对于包含链接的文件解析；CLI 安装位置与定位方式统一见 cli-runtime.md。

## 按任务读取

- 首次执行 CLI：读取 [CLI 使用与约束](cli-runtime.md)。普通只读查询可直接依据 JSON 回答，不强制生成分析任务对象。
- 案件、证据或设备不明确：按需读取 [上下文准备](context-setup.md)，仅准备当前能力需要的作用域。
- 启动或采集：先读取 [操作授权](authorization-model.md) 和 [任务生命周期](task-lifecycle.md)，确认任务范围和清理责任。
- 分析与输出：按需读取 [单会话分析输出](analysis-output.md) 与 [证据语义](evidence-semantics.md)；涉及采集结果时读取覆盖规则，涉及敏感字段时读取分类规则。

## 文件职责

| 文件 | 维护内容 |
|---|---|
| [cli-runtime.md](cli-runtime.md) | 程序定位、调用方式、JSON、错误及后续动作 |
| [context-setup.md](context-setup.md) | 案件、证据、设备的业务准备流程 |
| [authorization-model.md](authorization-model.md) | 授权范围、已有确认复用、停止清理与范围变化 |
| [analysis-output.md](analysis-output.md) | 当前会话的结论、来源定位、限制、清理说明与可选留档 |
| [task-lifecycle.md](task-lifecycle.md) | 产品任务状态、停止确认、结果读完和实际处置 |
| [collection-coverage.md](collection-coverage.md) | 记录/字节分页、交互时间窗和覆盖边界 |
| [data-classification.md](data-classification.md) | 敏感数据分类、确认依据与脱敏展示 |
| [evidence-semantics.md](evidence-semantics.md) | 证据来源等级、通信/数据传输结论与推断边界 |

## 能力选择

| 用户目标 | 产品 Skill |
|---|---|
| 应用身份、权限、组件、SDK 和包内静态线索 | thunder-app-static-analysis |
| 源码准备、可定位代码与机制链 | thunder-app-source-reverse |
| 加固阻断后的脱壳与产物获取 | thunder-app-unpack |
| 实际行为和调用来源 | thunder-app-dynamic-monitor |
| 实际通信、请求响应和传输内容 | thunder-app-network-capture |
| 明确运行参数或 Hook 验证 | thunder-app-frida-validation |

本组 Skill 主要面向 APK。其他格式或平台能否执行，以对应 Skill、当前命令帮助与实际响应为准；选择了能力不代表环境已满足。共享层只维护共同规则，能力特有的代理配置、停止定位方式和参数约束由对应 Skill/reference 维护。

在同一会话中切换 Skill 时复用已确认的目标和依据，不要求交接对象、持久化索引或跨会话恢复。
