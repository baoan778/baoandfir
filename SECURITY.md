# 安全策略（SECURITY）

## 报告漏洞

请不要开公开 issue。通过 GitHub 仓库的 **Private vulnerability reporting**
（Settings → Security）提交，或在仓库页面的 Security 标签下选择「Report a
vulnerability」。维护者会在 7 天内确认。

请说明：影响版本、复现步骤、影响面（是否可写案件目录、是否可执行任意命令、
是否可读取案件外文件）。

## 信任模型（重要）

`baoandfir` 是**编排层**，不是沙箱：

- `dfir_tools run` 会执行外部取证二进制（TSK、Volatility、tshark、jadx、7z、hashcat…）。
  `lib/exec-guard.js` 只做 argv 策略（禁提权/解释器、路径白名单、只读校验），
  **不能阻止被调用的工具本身的行为**。
- 插件承诺对检材**只读**：挂载走只读绑定，写操作只落在案件目录的
  `artifacts/`、报告与状态文件；`dfir_tools action=clean` 只允许清理本案
  `artifacts/` 子目录。
- 插件默认不联网。联网只发生在：宿主模型调用、`tools/kb-fetch.*`（抓语料）、
  以及使用者显式调用的外部工具。
- 案件数据（检材、答案、会话日志）永远不应进入 git 仓库；`.gitignore` 已排除
  常见镜像后缀与 `cases/`。

## 使用建议

- 用专门的取证工作站/虚拟机运行，不要在日常办公机上处理不可信镜像。
- 商业取证软件按厂商许可安装；本仓库不附带任何商业二进制。
- 案件结束后按 `docs/install.md` §9.6 的清理清单处理临时挂载与产物。
