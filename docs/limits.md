# 已知限制（P7）

> 从 README 拆出：这些多是刻意取舍，不是待办。

- **案件目录不能放在会话工作区里**：宿主把每个会话做成 `git worktree`（`.agents/worktrees/<session>/`），
  会话被删除或回收时连目录一起删，且不入回收站。案件（答案、artifact、报告）默认落在
  `<主工作树>/cases/`，显式传 `caseDir` 落在 `.agents/worktrees/` 下会被直接拒绝。
  手工搬案件时也守这条：搬到主工作树、独立盘或任何会话之外的位置。见 INC-009。

- **沙箱策略不一致（实测，不是缺陷但必须知道）**：
  - 用 `pwsh` / `bash` 直接调 `wsl.exe` → `Wsl/E_ACCESSDENIED`；`\\wsl.localhost\<distro>\...` UNC 路径 → `Access is denied`。
    同一台机器上 `dfir_tools run toolId=wsl-*` 内部拼的**就是** `wsl.exe -d <distro> -- <程序>`，却正常放行。
    结论：**要跑 WSL 工具一律走 `dfir_tools run`，不要自己拼 `wsl.exe`**。
  - 宿主沙箱若**根本不允许创建子进程**，`execFile` 会同步抛 `spawn EPERM`。`lib/wsl.js` 已捕获并降级为
    「WSL 不可用」，于是相关测试走 `skip()` 而不是崩溃——但这意味着这类环境里 WSL 路线整体不可用，不是你配错了。
  - 案内无法装 Python 依赖：`pip install --target <案件目录>` 报权限错误，`python -m venv` 的 ensurepip 也失败。
    需要额外库时用 `dfir_tools run` 调 WSL 侧已有的工具，或把产物落到已登记的输出根。
- `dfir_mount` 现在会挂载**全部**可挂分区（每个分区一个 `root_<起始扇区>` 挂载点，全部进读取白名单），
  返回里 `mounts[]` 逐个列出、`mountsTried[]` 记录挂不上的分区。`mountPoint` 仍为第一个成功项以保持兼容。
  实测镜像第一个可挂分区常是 `System Reserved`，关键证据在第二个——**先 `wsl-mmls` 再决定**仍然是最省的路径。
- `dfir_tools run` 默认整形输出：滤掉 IDE/缓存噪音与 TSK 重复属性行，文本回 50 行 / 8 KB，全量落
  `artifacts/exec/`；`icat` 的 stdout 若命中 SQLite/regf/evtx/zip/PNG/PE 等魔数**不直出**，只回 hex 摘要 +
  落盘路径 + 下一步工具。放宽用 `--no-filter` / `--head N` / `--max-bytes N`。二进制永远不进上下文。
- `dfir_source ls` 加 `magic=true` 时会对**本机可读**的条目探测真实类型（扩展名伪装很常见：实测
  `Program Files` 下 4 个「文档」全是 PNG）。GES 虚拟路径（`/case/`、`/evidence_mounts/`）没有本机字节可探测，
  该参数对它们无效果。
- `dfir_source copy` 的 `dest` 遵循 `cp` 语义：已存在且是目录 → 拷到 `dest/<源文件名>`；已存在且是文件、
  或目标文件已存在 → **拒绝覆盖**（`copy` 曾把一个目录整体替换成同名文件，那个目录是 `artifacts/vol3/`）。
- **`read_image` 是宿主工具，本插件改不了它**，但改不了它不等于没办法：
  `dfir_media action=index` 现在**嗅探文件头**，所以改名的图片（`.xlsx`/`.docx`/`.rar` 其实是 PNG）
  也会被索引到，并带 `actual` + `extensionMismatch`；`index` 返回 `disguised` 计数与样本，一次调用就能回答
  「这里有没有扩展名说谎的文件」。`action=ocr` 对这类文件**先按真实扩展名暂存副本**（写进 `artifacts/ocr/`，
  原始检材不动）再交给 tesseract。要自己喂 `read_image` 时，用 `dfir_tools run wsl-icat` 落盘出来的那份
  （已按真实扩展名命名），或 `dfir_source ls magic=true` 查到真实类型后另存。不要靠改名试错。
  探测上限 400 个候选/次，超出时 `probeTruncated=true`——那是"没查完"，不是"没有"。
- **没有独立界面**（0.22.0 移除）：所有操作在 DSH 会话内完成；题目、答案、证据都以工具返回与
  对话形式呈现，不再有「综合取证」页签。取舍理由见 [tradeoffs.md](tradeoffs.md)。

- **手册（notes.json）与 WP 语料是两套东西**：手册覆盖 9 个技术方向 + 约 90 张速查表 + 11 类题型解法，
  但它来自单一份比赛总结（2026 年整理），方向覆盖不均（Windows/内存/流量最厚，云仿真/区块链最薄）；
  手册没覆盖的题回退 `source=wp` 或直接实测。
- 手册的表格是**原文照录**，不保证与当前工具版本一致（Volatility 2/3 插件名、GES 版本、iOS/Android 版本差异要自己核对）。
- 手册与 WP 都是词法 BM25，不做 embedding；`guide` 是题型级的固定段落，不针对具体检材裁剪。
- WP 语料只覆盖中文赛事（西电 Wiki）；英文 DFIR（HTB / CyberDefenders）尚未纳入。
- 检索是词法 BM25，不做 embedding；语义泛化有限，查询用“检材 + 工具 + 现象”更准。
- 索引不含图片/附件，WP 里的截图内容无法检索。
- 火眼导入检材仍由 `ges-case-management` 技能指导，插件不主动触发导入（解析可能几十分钟）。
- `dfir_open` 的 `goldeneyes.caseNumber` 会执行 `ges case open`，可能启动火眼 GUI；只想读状态就不要传它。
- 知识库条目是历史经验，不是本题证据；`dfir_check` 不校验答案与 WP 的关系。
- Lite 档仍保留全部 27 个工具（schema 都很小）；它靠“无委派 + 证据优先 + claim 账本 + TDI 队列 + checkpoint + 更短输出 + 调紧裁剪 + 结构自检 + 人工复核”控制上下文，而不是隐藏工具。
- `dfir_sqlite` 只读；检测到 SQLCipher/非 SQLite 文件头时会给 `PanelForensics/lib/sqlite3.exe` 与 `PRAGMA key` 提示，不硬开。`-wal` 存在时建议先整组复制。Windows 侧没有官方 SQLCipher CLI，加密库解密走 WSL 的 `sqlcipher`（catalog id `wsl-sqlcipher`，`dfir_tools run` 可直接调用）。
- `dfir_timeline` 对无时区时间按本机时区解释；外部 CSV 需要可识别表头或前三列顺序（时间/事件/来源）。
- `dfir_pcap` 依赖 `tshark`/`capinfos`（Wireshark）；`dfir_memory` 依赖 `vol`（Volatility 3）。缺失时工具返回明确错误，`dfir_check` 也会提示。
- Volatility 首次运行会构建符号缓存（本机在 Python 包内，约 1–3 分钟）；之后 `info`/`pslist` 约 1 秒。MemProcFS 仍是人工挂载工具（`M:\`），未做同步调用；catalog 里它的 `mode=gui`，`dfir_tools run` 会拒绝，用 `find` 取路径后自行启动。
- 样本/逆向工具（`jadx` / `apktool` / `yara` / `floss` / `upx` / `diec` / `radare2` / `pe-sieve` / Ghidra headless）0.15.2 起登记进 `resources/local-tools.catalog.json`，可直接 `dfir_tools run`。其中 `jadx` / `apktool` / Ghidra 的 `.bat` 入口会被执行器拒绝（脚本），所以另登记了 `jadx-jar` / `apktool-jar` 两个 `java -jar` 行；APK 链里的 `aapt2` / `apksigner` / `adb` / `frida` / `androguard` / `java` 同样已入 catalog。
- 0.2.1-rc.2 宿主：`tool-subagent` 不能再写 `persona` / `toolFilter`；单一预设沿用 standard 原样。
- **全量测试存在未定位的抖动（2026-11-29）**：约 8 次 `node tools/run-tests.mjs` 中 2 次
  `board-test.mjs` FAIL（一次确认为 board-test，一次未保留用例名），单独连跑 15/15 通过；
  本轮未改 `lib/board.js`。根因未定位；候选假设是 Windows 下 `mkdir` 锁可能临时返回
  `EPERM/EBUSY`，而 `withLock` 只重试 `EEXIST`——未证实，未据此改代码。
  **全绿不等于稳定**：改动后至少连跑两次再判定。
