# 案件、证据与设备上下文准备

先读取 [CLI 使用与约束](cli-runtime.md)。仅准备本能力需要的上下文；静态查询和源码查询不要求设备或代理。

## 案件与证据流程

### 案件查询与打开状态

1. 列出或检查案件时执行 `case list` 或 `case detail --cid <cid>`，报告案件 ID、名称、编号和路径。
2. `case list` 不是证据应用列表；完整证据列表使用 `evidence list --cid <cid>`。
3. 查询当前案件时执行 `case current`；仅 `data.opened=true` 表示已有打开案件，`data.opened=false` 时明确报告 master
   当前未打开案件。
4. 已知 `cid` 时优先执行 `case open --cid <cid>`；只有已知 `.taac` 数据库路径时才使用
   `case open --case-path "<case_db_path>"`。

场景示例：

```powershell
# 列出案件；不能把结果当成证据应用列表
& "<cli>" case list

# 查看指定案件详情
& "<cli>" case detail --cid 1

# 检查 master 当前是否已打开案件
& "<cli>" case current

# 已知案件 ID 时打开案件
& "<cli>" case open --cid 1

# 仅在已知 .taac 数据库路径时按路径打开
& "<cli>" case open --case-path "D:\Cases\CASE-001.taac"

# 查询指定案件下的完整证据应用列表
& "<cli>" evidence list --cid 1
```

案件操作成功时，报告 `cid`、`caseNumber`、`name` 和 `casePath`（字段存在时）。

### 建案

1. 用户要求创建案件时，使用 `case create`；必须提供 `--name` 和 `--case-path`。
2. `--case-path` 是案件保存根目录，不是最终生成的 `.taac` 数据库文件路径；返回的 `casePath` 才是后端生成的案件数据库文件路径。
3. 只有用户提供时才增加 `--username`、`--investigator`、`--description` 或 `--remark`，不要自行填充这些值。
4. 以返回 JSON 为准；成功时报告 `cid`、`caseNumber`、`name` 和 `casePath`（字段存在时）。

场景示例：

```powershell
# 使用必填信息创建案件；--case-path 指向保存根目录
& "<cli>" case create --name "示例案件" --case-path "D:\Cases"

# 用户明确提供可选信息时才附加对应参数
& "<cli>" case create --name "示例案件" --case-path "D:\Cases" --investigator "张三" --description "移动应用取证"
```

### 导入证据

1. 用户提供受支持的应用证据且指定已有案件时，先执行 `case current`。
2. 仅当 `data.opened=true` 且 `data.cid` 与目标案件 ID 一致时继续；否则执行 `case open --cid <cid>`。
3. 用户提供证据但未指定案件时，先执行 `case current`；若 `data.opened=true`，除非用户要求其他案件，否则使用当前案件。
4. 如果没有已打开案件，执行 `case list` 查找已有案件。没有明确目标时，要求用户指定要使用的案件，或提供案件名称、编号和保存路径以便先建案；案件目标确定前不得导入证据。
5. 确认案件后执行 `evidence add --cid <cid> --file "<path-or-url>"`。`<path-or-url>` 可以是本地路径或可下载 URL；本地路径必须能被
   master 进程访问，这不是文件上传接口。
6. 只有用户提供显示名称时才增加 `--name`。
7. 以返回 JSON 为准；成功时报告 `cid`、`aid`、`appName`、`pkgName`、`appOs`、`fileFmt` 和 `analysis`（字段存在时）。

场景示例：

```powershell
# 用户指定 cid=1：先确认当前案件，必要时打开目标案件，再导入本地证据
& "<cli>" case current
& "<cli>" case open --cid 1
& "<cli>" evidence add --cid 1 --file "D:\samples\test app.apk"

# 用户指定显示名称时才附加 --name
& "<cli>" evidence add --cid 1 --file "D:\samples\test.apk" --name "测试应用"

# URL 证据由 master 下载
& "<cli>" evidence add --cid 1 --file "https://example.com/sample.apk"

# 用户未指定案件：先查当前案件；没有已打开案件时再列出已有案件
& "<cli>" case current
& "<cli>" case list
```

上述命令表示分支场景，不是每次都顺序执行：`case current` 已返回匹配案件时不要重复执行 `case open`；案件仍不明确时不要执行
`evidence add`。

### 证据查询

1. 查询单条证据或完整证据元数据时先确定 `cid/aid`；不知道 `aid` 时可执行 `evidence list --cid <cid>`，已知文件哈希时可执行 `evidence by-hash --cid <cid> --algorithm <algorithm> --hash <hash>` 定位匹配证据。列表包含 `md5Val`、`sha1Val`、`sha256Val`。
2. 执行 `evidence detail --cid <cid> --aid <aid>` 获取证据记录。
3. 用户查询标准化应用身份字段（如包名或版本）时，路由到静态分析 Skill 的 `analysis detail`，从合并返回的基本信息中读取。

场景示例：

```powershell
# aid 未知时先列出案件内证据
& "<cli>" evidence list --cid 1

# 已知文件哈希时，在指定案件内定位匹配证据
& "<cli>" evidence by-hash --cid 1 --algorithm sha256 --hash "<sha256>"

# 查询一条证据的完整元数据
& "<cli>" evidence detail --cid 1 --aid 2

# 查询包名、Application ID、应用名或版本时使用标准化身份查询
& "<cli>" analysis detail --cid 1 --aid 2
```

证据操作成功时，报告 `cid`、`aid`、`appName`、`pkgName`、`appOs`、`fileFmt` 和 `analysis`（字段存在时）；标准化身份查询的字段解释和输出规则由静态分析
Skill 负责。

## 设备通用流程

1. 列出设备时执行 `device list --refresh`，报告设备 ID、名称、系统、ROOT 状态和设备类型（字段存在时）；用户选定后执行
   `device select --id <device_id>`。
2. 查询当前设备时执行 `device info`。若返回 `NO_DEVICE_SELECTED`，执行 `device list --refresh`，需要选择时让用户指定设备
   ID。
3. `device select` 只改变 master 当前选择，不代表满足某项分析能力的全部条件。
4. 只有用户要求清除或断开当前设备时才执行 `device disconnect`。

用户目标明确后，按需用 `case current`、`evidence detail` 和 `device info` 确认作用域；已知 aid 时直接查详情，不为确认单条证据分页扫描列表。不要仅凭文件名、包名或会话记忆猜测 cid/aid/tid。
