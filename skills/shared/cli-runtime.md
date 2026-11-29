# CLI 使用与约束

支持条件：需要已连接 Thunder-App-Analysis 后端、匹配案件和证据；动态、抓包、Frida 和脱壳还需要兼容设备及相应授权，不能保证所有 APK 均可分析。

## 文件与程序定位

文档链接相对于包含链接的文件解析，不相对于进程工作目录。产品 Skill 与 `shared/` 保持同级；宿主必须能读取共享参考文件。共享说明不作为 Skill 注册，不依赖外层入口提前加载。

每条命令使用解析后的 CLI 绝对路径。按以下顺序定位：

1. 使用用户或宿主明确提供的 CLI 路径，并检查文件存在。
2. 从本文档所在目录解析 `../bin/thunder-app-cli.exe`，即安装后的 `<install>/skills/bin/thunder-app-cli.exe`。
3. 源码开发时可从本文档目录解析 `../../thunder-app-cli.exe`；这不是安装布局。
4. 用 PowerShell `Get-Command thunder-app-cli.exe -CommandType Application` 在 PATH 查找。
5. 都不可用时报告缺少 CLI 并要求提供绝对路径，不猜测进程工作目录。

PowerShell 执行带引号的程序路径必须使用调用运算符：`& "<cli>" --help`。示例中的 `<cli>` 替换为实际绝对路径。

先执行 `& "<cli>" --help` 验证 CLI；默认后端为 `http://127.0.0.1:9112`，仅后端不在默认地址时使用 `--server`。

当前会话直接依据 JSON 查询和分析，输出方式见 [分析输出](analysis-output.md)。CLI audit 仅在需要留档时启用，不作为分析前置条件。

## 通用前置条件

- master 后端必须已启动。
- 只相信 CLI 返回的 JSON，不编造结果。
- 大多数案件和证据操作要求先执行 `case open --cid <cid>`。
- 案件使用 `cid`，证据应用使用 `cid + aid`；异步运行任务使用服务端返回的 `tid`。
- `device select --id <device_id>` 只选择设备，不代表设备满足某项能力的全部前置条件。
- 静态、源码、脱壳、动态、抓包和 Frida 的设备、ROOT/jailbreak、代理、证书、ABI、进程和互斥要求，以对应产品 Skill、当前命令帮助和实际预检结果为准，不在共享层复制环境条件清单。

## JSON 处理

命令通常返回：

```json
{"success":true,"data":{},"error":null}
```

失败时：

```json
{"success":false,"data":null,"error":{"code":"ERROR_CODE","message":"Failure message","suggestion":"Optional suggestion"}}
```

- 外层 `success` 表示 CLI 命令是否成功执行；能力结果字段位于 `data`。例如动态监控因预检未通过而返回 `data.started=false`，仍可能是 `success=true`，表示查询/预检成功但没有启动任务。
- 失败时保留 `error.code`、`error.message`、`error.suggestion` 和 `error.next`（字段存在时）。优先按 `error.next` 指引修正或执行下一步，不要只看 `suggestion`，也不要根据中文文案重新分类错误。
- 分页必须保留服务端的总数、返回数、偏移、截断和扫描边界。
- JSON 字段可用时，不解析 stderr/stdout 中的人类文本替代它。
- 不把缺失字段解释成否定结论。

## 授权与状态总则

授权范围、已有确认复用和停止清理统一遵循 [操作授权](authorization-model.md)；执行状态、任务处置和结果读完的判定遵循 [任务状态](task-lifecycle.md)。当前能力只读取其实际需要的规则，不额外启动其他任务。


## 错误与降级

先读取实际 `error.code/message/next` 和业务预检，不额外改写为一套错误枚举。环境问题按明确指引修复；互斥任务先核实归属并复用、等待或按授权停止；能力不支持时说明边界或切换能力。超时先检查原任务状态，参数错误先查对应命令帮助。CLI 不自动重试远端请求，AI 仅在纠正依据明确且副作用可控时决定重试，不因错误文案猜测换参。

- 后端连接失败：报告 master/9112 依赖，不假设分析成功。
- 案件、证据或设备不匹配：停止当前路由并要求重新确认作用域。
- `unsupported`、截断、扫描受限、TLS 不可见、源码缺失、加固阻断或交互未覆盖：原样披露边界，不写成“没有该行为”。
- 静态发现只表示包内声明或代码线索；运行时观察只表示本次设备、版本、时间和交互范围内实际发生；“未观察到”不等于“没有该行为”；不可见或未覆盖不能推出不存在。
- 当前 CLI 未暴露的命令不得自行创造；先读取相关 `--help`，仍不存在时明确报告能力不可用。

## 上下文与结果

案件、证据或设备作用域尚未确定，或用户要求建案、导入证据、管理设备时，读取 [上下文准备](context-setup.md)。不要为静态查询额外选择设备。

按 [分析输出](analysis-output.md) 回答当前问题并说明实际来源。形成分析结论时读取 [证据与结论语义](evidence-semantics.md)，跟踪任务时读取 [任务生命周期](task-lifecycle.md)。
