# 全量包安装说明（0.26.4 / 取证 Lite v4.2）

包内含完整插件、27 个 `dfir_*` 工具（23 个共用 + 4 个 Lite 运行层）、27 张原生 Skill（产品卡从本机商业套件动态加载、不随包）、shared 契约、工具索引、**随包比赛手册（`kb/notes.json`）**、离线 JS 依赖、测试与可回滚安装器。WP 知识库语料与本机索引不入库（见 `kb/README.md`）；商业软件（火眼 GoldenEyes / BootMagix / 雷电 APPAnalysis）、模型凭据、案件检材**不在包内**，由本机已有安装提供；缺失时插件给结构化降级，不崩。

## 0. 两条安装路线，先选路线

| 路线 | 适用 | 隔离性 | 操作 |
|---|---|---|---|
| **A. 独立 profile（推荐）** | 想把取证当成一个专门的 DSH 工作台，不与日常插件互相污染 | 完全隔离：独立 `profiles/forensics`、独立预设、独立 node_modules | 见 §1 |
| B. 装进现有 profile | 想在自己的日常 profile 里多一个取证预设 | 与已有插件同处一个 profile，升级宿主时一起动 | `manage-update.py install`，见 §2 |

本机当前是**路线 B**（`D:\deepseek\profiles\desktop`），见 §3；路线 A 适合把取证完全隔离在一个专用 profile 里。

## 1. 路线 A：独立 profile

```bash
# 1) 建 profile（已存在则跳过）
dsh plugin --profile forensics add "link:<本机绝对路径>"
```

然后编辑 `<DSH_HOME>/profiles/forensics/package.json`，把 `dsh.profile.bundles` 写成：

```json
"bundles": [
  "@deepseek-ai/dsh-base",
  "@deepseek-ai/dsh-web-app",
  "baoandfir"
]
```

`@deepseek-ai/dsh-base` 是**必须的**：Pro 预设的 HARD TEAM GATE 要求 `subagent` / `team_task_create` / `team_task_list` / `list_agents`，这四个工具由 base 里的 `agent-team`、`tool-agent-team`、`tool-subagent-control`、`tool-subagent` 行注册（宿主自带，不需要 pnpm 安装）。

两条历史坑：

- `@deepseek-ai/dsh-experimental-agent-team-profile` 在 DSH 0.2.2 已**退役**（asar 里 0 个文件，`RETIRED_BUNDLES` 还包含它，app 启动时会自动从 profile 里删掉）。旧说明让加这一行是错的：它已经不存在，留在 bundles 里只会在启动时被静默移除。团队能力现在全在 `dsh-base` 里。
- 派工工具名也换了：0.2.1 及更早叫 `spawn_teammate`，0.2.2 起是 `subagent`（`tool-subagent` 行的 `toolName`）。插件按 `subagent` 探测；探不到就自动降级成单 agent 文案并写进 `baoandfir:protocol`，不报错——但也就失去了 Pro 的分队能力。`baoandfir-boot.log` 里出现 `preset:team-tools:absent` 就是这个状态。

`profiles/forensics/cordis.yml` 与 `cordis.patch.yml` 保持空数组 `[]` 即可——预设本身就在插件的 `cordis.patch.yml` 里。

启动：

```bash
"<DSH 可执行文件>" "<app.asar>/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile forensics
```

## 2. 路线 B：装进现有 profile

在解压后的仓库根目录（**包根 = 仓库根，2026-11-25 起不再有 `baoandfir/` 子目录**）用 Windows 命令提示符执行：

```bat
python -X utf8 verify-full.py
python -X utf8 tools\manage-update.py check
python -X utf8 tools\manage-update.py install --receipt ..\Lite-v4.2-install.json
```

默认目标跟随宿主自己的 profile 根，规则与宿主解析 profile 的规则完全一致（宿主源码里 `loadProfileDirectory('dsh', join(resolveDshHome(), 'profiles', 'desktop'), ...)`，而 `resolveDshHome` 是 **`$DSH_HOME` > `~/.dsh`**）：

| 环境 | 默认目标 |
|---|---|
| 设了 `DSH_HOME`（本机 `D:\deepseek`） | `%DSH_HOME%\profiles\desktop\plugins\baoandfir` |
| 未设 `DSH_HOME` | `%USERPROFILE%\.dsh\profiles\desktop\plugins\baoandfir` |

`check` / `install` / `rollback` 三个子命令共用这套默认值；换 profile 用 `DSH_PROFILE`，或用 `--target` 直接指到真实目录：

```bat
set DSH_HOME=D:\deepseek
python -X utf8 tools\manage-update.py check
python -X utf8 tools\manage-update.py install --receipt ..\Lite-v4.2-install.json
```

> 早期版本把默认值写死成 `%USERPROFILE%\.dsh\...`，并附一句「Desktop 版的 profile 根其实在 `%APPDATA%\dsh-desktop\harness\profiles`」。**这句话是错的**：宿主从不用那个目录读 profile（那是 Tauri 外壳自己的数据目录，`profiles` 只是早期一次迁移留下的旧副本），照着设 `--target` 会把插件装到一个宿主永远不加载的地方。现在两个默认值都跟着 `DSH_HOME` 走，装错位置这种情况从默认路径上消失了。

安装器先校验包内全部哈希，保留原目录为完整备份，新依赖树整体替换；不删案件、不改 provider 凭据、不启 VM、不重启 DSH。回滚用同一份回执：

```bat
python -X utf8 tools\manage-update.py rollback --receipt ..\Lite-v4.2-install.json
```

## 3. 本机已部署状态与验收（2026-11-28）

| 项 | 值 |
|---|---|
| profile | `<DSH_HOME>\profiles\desktop`（本机 `D:\deepseek\profiles\desktop`）——**不是** `%APPDATA%\dsh-desktop\harness\profiles`（旧外壳副本） |
| 依赖 | `baoandfir: link:E:/baoandfir`（profile 里还有许多其他插件，互不隔离） |
| bundles | base + web-app + baoandfir + 其他日常插件（团队工具全在 base 里） |
| cordis.yml / cordis.patch.yml | 用户层有日常配置（locale/模型/权限预设等），不是 `[]` |
| 启动自检 | `D:\deepseek\baoandfir-boot.log`（由 `DSH_HOME` 决定；不是 `%APPDATA%` 下）。每轮预设 5–6 行 `xx: ok`；行数随时间增长，**不是固定 12 行** |
| 团队工具 | 探测三态：`available`（可分队）/ `absent`（本 profile 无团队工具 → 自动降级单 agent）/ `unprobed`（ctx 还探不到）。日志里有两类行：`preset:team-tools` 是**加载期**探测（此时还没有 agent，看的是全局视图，`unprobed`/`absent` 正常）；`preset:team-tools:turn` 是**首轮渲染**探测，带上了 agent 作用域——0.2.2 的团队工具是按 agent 作用域注册的，只有这一行能反映真实能力，看到 `turn:available` 就说明分队可用 |
| 测试 | `node tools/run-tests.mjs` → 本机 PASS=65 SKIP=7 FAIL=0 TIMEOUT=0 / 72（kb 索引已建）；无 `kb/index.json` 时 PASS=64 SKIP=8；没有可读 DSH 安装的环境再 SKIP `host-asar-test`，为 PASS=63 SKIP=9（不再需要预设 `DSH_WSL_DISTRO`：`lib/wsl.js` 会自己问 `wsl -l -v` 取默认发行版） |
| 完整性 | `python -X utf8 verify-full.py` → 1290 files, version 0.23.0, status=pass |
| 结构校验 | `node validate.cjs` → VALIDATION OK（单预设 23 top-level / 29 total、`skillDirs` 为宿主自带 1 条） |
| 清单一致性 | `node tools/build-manifest.mjs --check` → current (1290 files) |
| 资源快照 | `node tools/build-resources.mjs` → exit 0，73/73 能力 present（windows 26/26、wsl 47/47） |

启动后读一眼 `baoandfir-boot.log` 就能判断装没装好：`preset:model-class:*` / `preset:text-budget:*` / `preset:registerTools` / `preset:protocol` / `preset:skills`。任何一行后面不是 `ok`，就是该行对应的模块没起来（此时该行会带一行的错误摘要，不是完整堆栈）。`preset:team-tools` 的三态不是错误，但**分队能力看 `preset:team-tools:turn`**：加载期的 `preset:team-tools` 只是全局视图快照，永远探不到按 agent 作用域注册的团队工具。0.22.0 起没有 UI 行，boot log 里不再出现 `ui:routes`。

**boot log 只记真实宿主启动**（2026-11-26 起）：测试文件会 import `lib/preset-entry.js` 并用假 ctx 调 `apply()`，以前这些假启动行会混进同一份时间线——`preset:model-class:unknown` 和 `Lite v4 requires the official tools.guard API` 挨着真实启动的 `preset:model-class:online`，看起来像线上故障。现在 `lib/boot-log.js` 对「入口脚本位于本包 `test/` 下」或「运行 `tools/run-tests.mjs`」的进程直接不写；`tools/run-tests.mjs` 另外给子进程设 `DFIR_BOOT_LOG=off`。调试测试时要看日志，用 `DFIR_BOOT_LOG=on` 强制打开；CI 里想显式关掉用 `DFIR_BOOT_LOG=off`。判断安装状态时，以整组 `preset:model-class:online` + `preset:registerTools: ok` + `preset:skills: ok` 为准，单看某一行可能来自历史或调试。设置页签在 0.22.0 已移除，boot log 里不会再有 `ui:routes` 行。

## 4. 新建会话选哪个预设

**只有一个预设 `baoandfir`，两种模式由模型能力自动决定。**

| 档位 | 什么时候 | 行为差异 |
|---|---|---|
| `online` | 本机有云端 API key | 单次工具输出上限 4000 字，裁剪宽松 |
| `local` | 有本地推理端口（ollama / vllm / lm-studio / llama.cpp / text-generation-webui） | 上限 1600 字，裁剪收紧 |
| `unknown` | 都没有 | 按 `local` 的弱档处理（猜错只损失篇幅，不会崩上下文） |

**编排、证据门禁在两种档位下完全相同；文本预算与可见工具面不同**：
`online` / `unknown` 暴露全部 27 个工具，`local` 只暴露核心 13 个
（scope/open/source/tools/archive/search/triage/answer/verify/check/report/checkpoint/note）。
工具没有删除，`DFIR_FULL_TOOLSET=1` 可强制全量。
团队门禁由 `probeTeamTools` 按下本机是否注册 `team_task_*` + `subagent` 自动启停，
不需要用户挑模式。

构建期探测结果写进预设（`forensics` 行的 `config.modelClass`）；
运行时还会按真实 model id 重判一次，文本预算与工具面一起切，所以 profile 换机器也不会沿用错误档位。
想看探测结果：`node build.mjs` 末行会打印 `model class:` 与 `text budget:`。

## 5. 外部工具：装了哪些、缺了哪些

插件已改为**候选解析 + 结构化降级**，不再因为某个硬路径不存在就抛错停机。

| 能力 | 解析来源（按序） | 本机现状 |
|---|---|---|
| 7-Zip | `A7Z` / `SEVENZIP` → `C:/Program Files/7-Zip` → 旧 `E:/Tools/...` | ✅ `C:\Program Files\7-Zip\7z.exe` |
| John | `JOHN_HOME` → `C:/Users/*/Tools/john/*` → 旧路径 | ✅ `Tools\john\john-1.9.0-jumbo-1-win64\run\john.exe` |
| hashcat | `HASHCAT_HOME` → `C:/Users/*/Tools/hashcat/*` → PATH | ✅ `hashcat-7.1.2\hashcat.exe` |
| tshark / capinfos | `TSHARK` / `TSHARK_HOME` / `WIRESHARK_HOME` → `Program Files/Wireshark` → PATH | ✅ Wireshark 4.6.8 |
| 火眼 GES Skill | `BAOANDFIR_SKILL_DIRS` → `GOLDENEYES_HOME` / `GES_HOME` → 厂商默认目录 → 包内 `skills/contracts` | ⚠️ 商业套件未装 → 落降级卡；但 `ges` 本身**照常可用**，改由 WSL 开源后端应答（见下） |
| BootMagix / create-vm | `BOOTMAGIX_HOME` → 厂商默认目录 → 包内契约卡 | ⚠️ 商用，无开源等同物 → 不装；仿真/克隆走 `vmrun` + WSL `qemu-system-x86_64` / `qemu-img` |
| 雷电 APPAnalysis | `THUNDER_APP_CLI` / `APPANALYSIS_HOME` → 厂商默认目录 → 回退 jadx 静态 | ⚠️ 商用，无开源等同物 → 不装；APP 分析走 `jadx` + `apktool`（均已装并登记进 catalog） |
| Volatility 3 | Windows `vol`（PATH）→ 失败再探 WSL `vol` / `vol.py` | ✅ Windows 后端（anaconda ctf 环境）；WSL 也有 `/usr/local/bin/vol` |
| vmrun | `VMWARE_HOME` → `Program Files (x86)/VMware` → 本机实测 `D:/VMware-workstation-17` | ✅ `D:\VMware-workstation-17\vmrun.exe` |
| MemProcFS | `MEMPROCFS_HOME` → `C:/Users/*/Tools/memprocfs` → `C:/Program Files/MemProcFS` | ✅ 已装（GitHub 开源 AGPLv3 v5.19.4，`MemProcFS.exe`）；是内存盘 M: 挂载器，`mode=gui` 不参与 `run` |
| SQLCipher(win) | 无官方 Windows CLI；只认 `PanelForensics/lib/sqlcipher.exe` | ⚠️ 不装：唯一社区二进制是 2022 年 13 星镜像，证据主机不用；改用 WSL `/usr/bin/sqlcipher`（catalog 里是 `wsl-sqlcipher`） |
| 逆向/样本工具 | `*_HOME` → `C:/Users/*/Tools/<name>` → `C:/Tools/<name>` → `C:/Program Files/<name>` | ✅ 九个原本装了但 Agent 看不见，0.15.2 起登记进 catalog：`jadx` 1.5.6、`apktool`、`yara64` 4.5.5、`FLOSS` 3.1.1、`UPX` 5.2.1、`diec`（Detect It Easy 3.21）、`radare2` 6.2.2、`pe-sieve`、Ghidra 12.1.3 headless（`.bat`，`run` 拒跑用 `find` 取路径） |

装好商业套件后**不需要改代码**，设环境变量或装到默认路径即可；`dfir_check` 会把这些路径和真实绝对路径一起打印出来，作为可核对的体检单。

**WSL2 侧**（本机 distro `MyLinux`）：`ewfmount/ewfexport/ewfinfo/ewfacquire`、`mmls/fls/icat/fsstat/blkls`、`photorec/binwalk/foremost`、`ntfs-3g/ntfsfix`、`qemu-img`、`sqlite3/sqlcipher`、`exiftool`、`vol`、`tshark/capinfos`、`7z/john/hashcat`、`rg/strings`、`cryptsetup/losetup/vgchange`、`pv` 全部已装（33/33）。

注意两类真实约束（已写进 `skills/dfir-wsl-mount`）：

- `losetup --partscan` 在 WSL2 上**不可用**（root 也报 `failed to set up loop device: No such file or directory`），必须用偏移挂载 `mount -o ro,loop,noload,offset=$((10#$START*512)),sizelimit=$((10#$LEN*512))`；`10#` 强制十进制，否则 `mmls` 的 `0000002048` 被 bash 当八进制报 `value too great for base`。
- 内核无 ntfs/exfat 模块：NTFS 走 `ntfs-3g -o ro`，vfat/exfat 必须显式 `-t vfat`（不带 `-t` 的 offset mount 报 `wrong fs type`）。
- loop/mount/vgchange/cryptsetup 需要 root：`wsl.exe -d <distro> -u root -- bash <script>`。

## 6. 降级发生在哪、以什么形式出现

三条设计原则，避免"看起来能用其实在瞎编"：

1. **Skill 缺失不是抛错，是给契约卡**：`skills/contracts/` 下有 `ges-case-management` / `ges-case-analysis` / `create-vm` 三张随包卡，写明无商业套件时可做什么、必须声明什么、不能声称什么。它们**故意不计入原生注册卡**（`lib/skills.js` 只扫一层），避免污染技能清单。雷电产品卡不入库，本机装了 APPAnalysis 时由 `lib/skills.js` 从产品目录动态加载。
2. **工具缺失是结构化返回**：`dfir_app` 在 CLI 不存在时返回 `{ok:false, error:{code:'THUNDER_CLI_MISSING', fallback:...}}`，而不是 throw；`dfir_archive` 在 John 缺失时按 `status:'john_missing'` 报，让你能区分「没有线索」和「没有工具」。
3. **团队工具缺失是协议自描述**：`baoandfir:protocol` 每轮重算，若探测到 team 工具不可用，就写「TEAM GATE 已降级」，并要求报告首段标注降级。**探测不了 ≠ 不存在**：拿不到工具视图时保留完整契约，绝不静默删条款。

还有一条不是降级、容易被误读成降级：**`ges` 有两个后端**。装了火眼 V4 走商业 CLI；没装就走 WSL 里的
The Sleuth Kit + libewf + qemu-img（`lib/os-ges.js`），argv 表面与虚拟路径语法完全一致，调用方不用改代码。
所以 `dfir_check` 现在报的是「解析层：开源后端（WSL `<distro>`：TSK fls/icat/mmls/fsstat + libewf + qemu-img）；
火眼 V4 未安装，ges 调用照常可用」，而不是一句「火眼 缺失」——后者让人以为磁盘检材读不了，其实能读。

选路用 `DFIR_GES_BACKEND`：`opensource`（默认，无需许可）/ `vendor`（显式请求商业火眼）。钉 `vendor` 而本机没装时**显式报错**，
不偷偷换后端。开源后端的三个真实限制（`/evidence_mounts` 是 TSK 只读视图不是 OS 挂载点、无分类层所以「分类为空 ≠ 数据不存在」、
`fls` 枚举 `partial` 时必须说明没枚举完）会随每轮协议复述，也写在 `ges status --json` 的 `backend_note` 里。

## 7. 端到端挂载验收（0.15.1 新增）

`test/mount-e2e-test.mjs` 不再只测探针和脚本拼接，而是**真造一块双分区磁盘镜像**（msdos + ext4@2048 + vfat@67584），用插件自己的 `mountImage()` 走完整链路：

```text
mmls 枚举分区 → losetup --offset 建只读 loop → 按 fs 类型挂载 → findmnt 校验 ro → 读分区内文件 → umount → 校验无残留 loop/mount
```

本机实测输出：

```text
ok: ext4 @2048 + vfat @67584 mounted read-only, content read, unmounted clean
```

夹具在 WSL 内即时构建（仓库不带二进制），WSL / root / loop / mkfs 任一缺失时**诚实 SKIP** 而不是失败。

### 这一步抓到的两个真实缺陷

| 缺陷 | 症状 | 修法 |
|---|---|---|
| `mountImage()` 不落盘挂载记录 | 库 API 挂载成功后 `unmountImage(caseDir,{id})` 找不到记录 → `removed:0`，loop 与挂载点**永久泄漏**，后续挂载报 loop 耗尽 | `mountImage` 接受 `caseDir`，成功后先 `writeMounts` 再返回；记账失败写进 `warnings` 提示手工 umount |
| `dfir_mount` 重复记账 | 工具层又 push 一次 → 每次挂载两条记录，按 id 卸载后留下幽灵记录指向已 detach 的 loop | 记账只保留在库层一处，工具层只传 `caseDir` |

### 变异测试（证明护栏真的会响）

| 变异 | 结果 |
|---|---|
| 关掉 `mmls` 分区枚举（`CANDS=''`） | **测试失败** `ext4 partition should mount` |
| 让挂载记录重复两条 | **测试失败** `mount must be recorded exactly once, got 2` |
| 去掉 vfat 的显式 `-t` | 通过 —— 本内核自动识别 vfat，这条变异**不可观测**，如实记录 |
| 去掉只读校验 | 通过 —— 挂载本身仍是 `-o ro`，该校验是第二道闸，非唯一防线 |

后两条如实标注为「当前环境不可观测」，不假装护栏覆盖了它们。
## 8. 复测真实模型性能（可选）

```bat
set DFIR_BENCH_HOME=<独立运行目录>
set DFIR_BENCH_FIXTURE=<包>/release/benchmark-fixture.json
rem 该 fixture 里的 source 路径指向本机检材，换机需修改或另备一份
set DFIR_BENCH_BASELINE=<同宿主依赖的旧版插件目录>
set DFIR_BENCH_STRESS=1
set DFIR_BENCH_SUMMARY=4096
node test\bench-strata-v41.mjs <新B标签>
```

需要本机已加载的模型端点（默认 `http://127.0.0.1:47831/v1`）。端点不可达或 fixture 未准备时，测试**输出 SKIP 并 exit 0**，由 `tools/run-tests.mjs` 单独计入 SKIP，不混进 PASS；这是为了不让「环境没准备好」伪装成「插件通过」或「插件失败」。

### 8.1 本地模型网关 5 项能力自检（新装/换模型先跑）

`model-capability.js` 只按环境变量和端口判「档位」，**不验证工具调用**。本地小模型最常见的失败是「能聊天、能流式，但根本不返回 `tool_calls`」，这种模型当取证 agent 用会空转。装好网关后先跑一次：

```bat
node tools\gateway-selftest.mjs --base http://127.0.0.1:8000/v1 --key <可空> --model <id>
node tools\gateway-selftest.mjs --json          rem 机器可读；CI/交接用
node tools\gateway-selftest.mjs --self-test     rem 不联网，只验解析逻辑
```

五项：`models`（地址/鉴权）· `chat`（能出字）· `stream`（SSE 增量）· `reasoning`（有就报，缺省不算失败）· `tool`（是否返回 `tool_calls`）。
退出码 `0` 全通过 / `1` 有失败 / `2` 用法错或网关不可达（**不可达≠通过**）。`tool` 一项为 × 时，这个模型只能聊天，不能做取证。

### 8.2 一份可粘贴的环境报告（排障/交接用）

```bat
node tools\env-report.mjs                               rem Markdown 到终端
node tools\env-report.mjs --out env.md                  rem 落盘
node tools\env-report.mjs --gateway http://127.0.0.1:8000/v1 --key <可空>
node tools\env-report.mjs --json                         rem 给工具链
```

聚合：`doctor` 的检查项与警告、网关 5 项自检（可选）、`mounts.json` 挂载摘要、`baoandfir-boot.log` 最后 20 行、插件根/DSH_HOME/profile/工作目录。
只读采集，不含检材内容与凭据；某一块缺失或坏掉时报告**如实标出**，不伪造「全绿」。

### 8.3 交接与交付（CLI，不进模型工具面）

```bat
node tools\case-brief.mjs --case cases\<案>            rem 打印案件简报
node tools\case-brief.mjs --case cases\<案> --write    rem 写 <案件目录>\CASE-BRIEF.md
node tools\export-answers.mjs --case cases\<案>        rem 写 <案件目录>\answers.csv
node tools\export-answers.mjs --case cases\<案> --out handover.csv --timeline
```

- `case-brief` 汇总进度/阻塞/检材/挂载/下一步。默认写案件目录（`cases/` 已被 `.gitignore`），**不会自动写仓库根的 `AGENTS.md`**——那会把案件摘要带进版本库，并让多个会话互相注入指令。`--out` 指向案件目录之外时会打印提醒。
- `export-answers` 输出 UTF-8 BOM + CRLF 的 CSV，Excel 直接打开；`blocked` 行保留，不静默变短；`--timeline` 另出一份时间线 CSV。

## 9. 常见故障定位

| 现象 | 查这里 |
|---|---|
| 预设列表里没有「取证模式」 | `baoandfir-boot.log` 少了 `preset:module-load`；或 bundles 没含 `baoandfir` |
| Team 一直在单人干活、不建工单 | 先看 `preset:team-tools:turn`（首轮渲染时的真实探测）：`absent` 说明本 profile 确实没有团队工具，查 bundles 有没有 `@deepseek-ai/dsh-base`、宿主是否 ≥0.2.2（旧版派工工具叫 `spawn_teammate`，已退役）。**只看到加载期的 `preset:team-tools:absent` 不能作为依据**：那时还没有 agent 作用域，全局视图里本来就没有团队工具 |
| `dfir_check` 说 tshark 缺失 | 设置 `TSHARK` 指向 `tshark.exe` 的绝对路径；旧版本用 PATH 探测会误报 |
| `dfir_app` 报 thunder-app-cli 不存在 | 设置 `THUNDER_APP_CLI` 或 `APPANALYSIS_HOME` |
| `dfir_source inspect` 说 Required installed Skill missing | 设置 `BAOANDFIR_SKILL_DIRS` 指向火眼 `skills` 目录；无商业套件时走 `skills/contracts` 降级卡 |
| 改了 `cordis.patch.yml` 想重新生成 | `node build.mjs` 会在生成结果与已发布文件不一致时**拒绝覆盖**并 exit 2；确认要换再加 `BAOANDFIR_BUILD_FORCE=1` |

### 9.1 宿主侧已知故障（不是本插件缺陷）

以下问题与插件无关，来自 DSH 桌面/Web 运行环境本身；写在这里是因为它们看起来都像「取证插件坏了」。定位顺序：先排除这些，再查 `baoandfir-boot.log`。

| 现象 | 机理 | 处置 |
|---|---|---|
| 首页白屏、日志里 `431` | 多次换端口启动累积旧 `dsh-auth-<hash>` cookie，撑爆请求头 | 完全退出桌面端（托盘退出）后重开；不要只关窗口 |
| 新版本装了但界面/预设没变 | 关窗只是隐藏到托盘，新实例连到旧实例或端口被占 | 从托盘彻底退出所有实例，再启动 |
| 中文案件路径报「索引库不存在」/查不到 | 控制台/HTTP 传中文路径被转码 | 传案号或 ASCII 路径；路径参数用 UTF-8 |
| 后端突然失联（`E_BACKEND_LOST` 类） | 外部服务（火眼/MYOS）被关闭或断连 | 重开对应服务后 `dfir_scope action=resume` 接管，不要重建案件 |
| 首次启动很慢 | 解包 + 杀毒扫描 | 属预期，见 `docs/limits.md` |

## 9.5 比赛现场设置建议

- **`reasoningEffort` 用 `medium`**：2026-11-22 实测 `deepseek-v4.1-flash` + `xhigh`，首 5 轮思考
  11/12/14/26/？秒，合计 63 秒，多数在自我协商“先干什么”，对答案零贡献。这是宿主侧设置，
  插件无权改；比赛档建议 medium。
- **案卷建在工作区内**（`cases/<名称>`），派工 `write_scopes` 用工作区相对 POSIX 路径；
  建到工作区外时 `dfir_open` 会当场警告，并把写范围写进任务 `description`。
- **有官方哈希就传**：`dfir_open` 的 `evidence[].sha256` 接收主办方清单，44 GB 重算的 142 秒直接归零。
- **开赛前把盘挂进 WSL**：`dfir_open` 现在会探测每个检材在 WSL 内是否可见，不可见时直接给出
  `wsl -d <distro> -u root -- mkdir/mount -t drvfs '<盘符>:' /mnt/<盘符> -o ro`。

## 9.6 赛后清理清单

- WSL：`losetup -a`、`mount | grep dsh-mount`、`dmsetup ls`；按 `umount → losetup -d → dmsetup remove → vgchange -an`
  顺序收尾，并结束残留 `ewfmount` 进程。
- Docker：`docker rm -f <比赛容器>`（如 `fortools`）。
- `/tmp`：解包中间件、临时脚本；它们不属于案件产物。
- 案件目录保留；重跑产生的 `artifacts/` 子目录可用 `dfir_tools action=clean path=<artifacts 子目录>` 清理
  （该动作只允许本案 `artifacts/` 下的子目录，检材与案件状态永不删除）。

## 10. 升级与自检（维护者用）

```bat
:: 宿主升级后先对齐宿主：快照、随包依赖、派生预设
node tools\extract-standard.mjs        :: 从运行中的 asar 刷新 .standard.patch.yml（--check 只比对）
node tools\vendor-host-deps.mjs        :: 按宿主版本重建 node_modules/（纯 Node，不需要 Electron）
node build.mjs                         :: 从 .standard.patch.yml 派生出 cordis.patch.yml
node validate.cjs                      :: 预设能否解析、persona 关键约束是否还在

:: 常规门禁
node tools\build-manifest.mjs          :: 重新生成 FULL-MANIFEST.json
node tools\build-manifest.mjs --check  :: CI：清单是否过期
python -X utf8 verify-full.py          :: 逐文件哈希校验
node tools\run-tests.mjs               :: 全量测试，输出 PASS/SKIP/FAIL
node tools\notes-build.mjs --check     :: 比赛手册 kb/notes.json 是否与源 markdown 同步
```

`tools/extract-standard.mjs` 用纯 Node 读宿主 asar（`tools/host-asar.mjs` 是共享 reader），
写出的 `.standard.patch.yml` 是 `build.mjs` 的派生输入；`test/host-asar-test.mjs` 会逐字节
比对快照与正在运行的宿主，宿主升级后忘刷新会直接红。

`notes-build.mjs --check` 逐字节比对 `kb/notes.json` 与 `docs/source/电子取证比赛总结.md`：改了手册却忘了重编译，这一步会红。`builtAt` 取该文件的最后一次 git 提交时间而不是 mtime——mtime 会被 `git checkout` 刷成拷贝时间，不同 clone 编出的字节就不一样；`test/notes-test.mjs` 另比构建记录的源 sha256，确认产物确实对应当前手册。

`build.mjs` 从 `.standard.patch.yml` 快照现场派生预设，不手抄插件行；宿主升级导致派生结果不同时它会拒绝覆盖，因为已发布的文件里有人工验证过的措辞（雷电 CLI 行、证据优先规则）。确认差异来自宿主升级后，先刷新快照，再按需用 `BAOANDFIR_BUILD_FORCE=1` 重写产物。

> **杀软误报已从根上解决**：`kb/corpus/htb-misc/resources/cheatsheets/reverse-shells.md` 等几份 HTB 速查表会被 Windows Defender 判成木马（`Backdoor:JS/WebShellz.E!MTB`，本机实测 ThreatID 2147943404）。在新机器上它的表现二选一：直接删除文件；或**文件仍在但每次读取都报 `Errno 22`**（更像路径 bug）。本仓库所在的 `E:\baoandfir` 恰好是 Defender 排除路径，所以平时看不到；在排除项之外 clone 必然踩到。
>
> 现在散装语料**不入库**，改为单文件 `kb/corpus.json.gz`（本机当前 123 篇，约 1.0 MB）。扫描器没有散装 `.md` 可隔离，文本逐字节留存；`tools/kb-build.mjs` 读不到 `kb/corpus/` 就自动用归档重建索引，两条路径产出的 4229 个 chunk 完全相同。所以**在排除项之外 clone 也能直接 `verify-full.py` 通过**（已实测）。
>
> 仍然建议把仓库加入杀软排除项——那只是省心，不再是前提条件。需要散装文件时 `node tools/kb-pack.mjs unpack`；改完语料 `node tools/kb-pack.mjs pack`；`node tools/kb-pack.mjs check` 看归档是否与目录同步。

## 11. 开发：worktree 里的改动怎么生效

宿主从 profile 的 `node_modules/baoandfir` 加载插件，本机那是一个指向 **`E:\baoandfir`（主检出）** 的链接；
`.agents/worktrees/<id>` 只是同一个仓库的另一份检出。所以在 worktree 里改代码、跑五条校验，都只影响
worktree 自己——GUI 里跑的仍是主检出的旧代码。这不是配置错误，是「安装指向主检出」的必然结果。

生效路径只有一条：

```bat
:: 1) 在 worktree 里改完并跑绿五条校验，提交
git add -A && git commit -m "..." 
:: 2) 合并回主检出（worktree 分支从 master 切出时通常是快进）
git -C E:/baoandfir merge --ff-only <worktree-branch>
:: 3) 让宿主重新加载插件：重启 DSH，或用插件热重载（页面刷新）
```

要点：

- **不要**把 profile 的 `link:` 改指 worktree。worktree 在会话结束后会被清理，指向它的 profile 会直接
  加载失败；并行会话各自有 worktree，也会互相污染。
- 合并后确认主检出真的更新了：`git -C E:/baoandfir log --oneline -1` 能看到你的提交，
  且 `E:\baoandfir\lib\...` 是改动后的内容。
- 未合并的 worktree 提交在 worktree 被删后只能从 reflog/分支找回；交付记录以主检出为准。
- 判断「改动有没有生效」不要看文件 mtime，看 boot log 的整组启动行或实际行为；插件模块在进程内是
  加载时缓存的，改完文件不重载不会变。

## 生效方式

预设声明在 **DSH 启动时**读取。实测安装后 live 配置已注册 preset 条目
（`Config.listConfigs` 可见 `preset-baoandfir`）；
新建会话时若预设选择器没出现，重启 DSH 再看。

## 卸载

设置页 → 插件 → 卸载 `baoandfir`。不要用 `dsh plugin --profile desktop remove`
（同一 CLI 限制）。只删预设声明；case 目录、WP 索引、火眼技能目录都不受影响。
