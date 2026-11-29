---
name: create-vm
description: 运行态仿真（BootMagix / VMware 派生虚拟机）的能力契约与无套件降级——规定 preflight 检查项、缺少 BootMagix 时必须报告的结论，以及为什么"没跑起来"不能写成"检材没有运行态证据"。
whenToUse: dfir_emulate 之前（Lite 会强制先读本卡），或遇到需要恢复系统运行态/内存密钥/服务验证的题时。
---

# 运行态仿真：契约与降级

## 1. 为什么需要它

静态解析拿不到三类东西：

1. 已丢失的运行时 **FIFO / tmpfs / 内存密钥**；
2. **服务是否真的能起来**（配置正确 ≠ 服务可启动）；
3. **Hook / 行为验证**需要活的进程环境。

遇到这些线索，正确动作是 `dfir_emulate action=preflight`，
而不是在静态数据里反复 grep。

## 2. 能力契约

| 环节 | 依赖 | 交付物 |
| --- | --- | --- |
| preflight | 宿主进程检查（master / master_user / BootMagix.* / vmware-vmx） | 可用性结论 + 冲突进程清单 |
| 派生 VM | BootMagix V4（`CREATEVM_CLI`） | 从检材派生的可启动 VM |
| 磁盘克隆 | Clonezilla（`CLONEZILLA_CLI`） | 可复现的克隆镜像 |
| 启动 | VMware Workstation（`vmrun.exe`） | 运行中的 guest + 网络可达性 |

## 3. 无套件时的 preflight 结论格式

本机缺 BootMagix / VMware 时，preflight 必须给出**可执行**的结论，不能只报"失败"：

```text
仿真不可用：<缺 BootMagix V4 | 缺 VMware Workstation | 缺 Clonezilla | 缺检材镜像>
已检查：<路径/环境变量清单>
影响：<题号>（涉及运行态、内存密钥、服务验证）
可选路径：
  1) 安装 <组件> 后重跑 dfir_emulate action=preflight；
  2) 用静态证据部分回答，并把"运行态未验证"写进 basis；
  3) 若检材含内存镜像，改用 dfir_memory（Volatility 3）取运行时线索。
```

## 4. 一条不能越的红线

**"仿真没跑起来" ≠ "检材没有运行态证据"。**

前者是工具链缺失，后者是取证结论。把前者写成后者，
就是把环境问题伪装成证据判断——这是本插件里最严重的一类错误，
比答不出题更糟。

正确写法：
> 未能验证运行态：本机缺 BootMagix V4 与 VMware Workstation，
> 无法派生并启动 VM。已用静态方式取得 X（配置文件、日志、内存镜像中的 Y），
> 运行态行为（Z）**未验证**，不能据此断言不存在。

## 5. 与 Lite 硬门的关系

Lite 模式下 `dfir_emulate` 的非只读动作（`create`/`boot`/`clone`）会检查
`entry.skills.has('create-vm')`；`probe`/`preflight`/`network`/`get-ip`/`stop` 不受此限。
先 `dfir_source action=prepare capability=emulation` 读到本卡再执行，
是本插件强制的顺序，不是可选项。
