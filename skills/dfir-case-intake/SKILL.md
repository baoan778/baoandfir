---
name: dfir-case-intake
description: 取证案件开立与检材保全：工具能力探测、两套 case、本地/火眼哈希口径、只读原则与 evidenceRefs 规范；适用于比赛与真实 IR 的第一阶段。
whenToUse: 用户给出检材路径/镜像，或要求“开始取证/开案/保全检材”时。
---

# 案件接收与保全

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。


## 0. 先问清楚（最多 3 个问题）

1. 场景：比赛还是真实 IR？（比赛要答案表；IR 要时间线与处置建议）
2. 检材边界：只有这些文件，还是还有磁盘/内存/手机镜像？
3. 时区：检材所在系统时区（不知道就先用 `Asia/Shanghai`，标“待确认”）。

## 1. 工具能力探测（开案时跑一次）

**首选 `dfir_check`**：它一次性返回火眼/vol(backend)/tshark/MemProcFS/BootMagix/Thunder/SQLCipher/7-Zip/vmrun、
WSL 侧的 ewfmount/TSK、`wsl.distro`，以及每条缺失项的第一处搜索位置。**不要手敲写死的绝对路径去试**——
商用套件（火眼/BootMagix/雷电）装在哪台机器就指向哪里，写死必然在迁移后误报。

```text
dfir_check                              # 全量三态探测，含 wsl.distro 与工具根（只读豁免）
dfir_tools find 'sqlcipher'             # 单点：present / path / surface
dfir_tools find '火眼'                  # 中文 tags 也能匹配
```

需要自己验 WSL 侧时（先取本机 distro，不要照抄 `Arch`）：

```powershell
$D = (wsl -l -q | Select-Object -First 1).Trim()
wsl -d $D -u root -- bash -lc 'command -v ewfmount losetup cryptsetup fls ntfs-3g qemu-img photorec binwalk'
```

- 工具存在 ≠ 后端可用：记录“可用 / 需启动 / 缺失”三态（`dfir_tools probe` 会真跑一次 `--version`/`-h`）。
- 缺工具写缺口 + 回退路径，不要猜路径。商用套件缺失时按 `skills/contracts/` 的降级卡执行。
- `dfir_check` 也会探测 GES/BootMagix/Thunder/SQLCipher/WSL/vol/tshark/MemProcFS；开案后跑一次。

## 1.5 开案后立刻拿分区表（不要先 dfir_mount）

**实测代价：跳过这一步，280 步里有约 150 步花在读错卷上。**

```text
dfir_tools run toolId=wsl-mmls argv=["<E01 绝对路径>"]                    # 分区表：几卷、哪卷有文件系统
dfir_tools run toolId=wsl-fls  argv=["-o","<起始扇区>","<E01 绝对路径>"]   # 直接列根目录，不挂载
```

- Windows 镜像的**第一个可挂分区通常是 `System Reserved`（几百 MB、无证据）**；系统卷在 `part-1187840` 这种位置。
  只跟随"第一个挂载点"会一直读错卷，而报错长成 `TSK could not enumerate volume 2`，看起来像文件系统坏了。
- 对每个 NTFS 分区先 `fls -o <起始扇区>` 看根目录，再决定要不要 `dfir_mount`。
- `dfir_mount` 现在会挂载**全部**可挂分区并把每个挂载点写进白名单（返回里有 `mounts[]`），
  但"先 mmls 再决定"始终少一步、少一次误判。
- 题单一步导入：`dfir_scope action=import-questions path="<题单>" section="计算机取证"`，
  不需要占位题、不需要逐题 `scope question`。`dfir_scope action=intake path=...` 会先报板块菜单与题数。

## 1.6 容器判定：`inspect` 报「no enumerable filesystem」≠ 没数据

`dfir_source inspect` 对整卷报 `no enumerable filesystem` 时，先看它是不是**打包容器**而不是裸文件系统：手机 `/data` 常被打成一个 tar（成员如 `data/`、`user/0`、`user_de/0`、`media/0`、`system/`、`misc/`、`app/`）。先取成员索引/`file` 看一眼再决定按 tar/zip 处理，不要一上来就判“检材损坏”。

固定 tar 提取配方（Windows MSYS tar，已实测）：

```bash
tar --force-local --wildcards -xf 'D:/检材/手机检材/data.dd' \
  -C 'E:/baoandfir/cases/<案>/artifacts/extract' \
  'data/*' 'user_de/0/*' 'media/0/Android/data/*'
```

三个坑一次避开：`--force-local`（否则 `D:` 被当远程主机）、路径用**正斜杠**（`-C` 用反斜杠会被转义）、`--wildcards`（否则前缀匹配报 `Not found in archive`）。`data/` 通常几百 MB，**一次全解**胜过逐包猜前缀。

## 2. 两套 case（不要混）

| | 本地 case | 火眼 case |
|---|---|---|
| 建立 | `dfir_open` → `cases/<名称>-<时间>/` | `ges case open <cid>` / `ges evidence create` |
| 标识 | 目录 + `case.json` | `.gec` + `cid` + `eid` |
| 数据 | `answers.jsonl` / `notes.jsonl` / `artifacts/` | `/case/`、`/evidence_mounts/` 虚拟路径 |
| 读法 | 本地文件工具 | 只能 `ges ls/read/grep/copy` |

- `dfir_open` 不等于开了火眼案件；火眼原始哈希也不能替代本地 SHA-256。
- `/case/` 下的 `data.csv` 是虚拟视图，不是本地文件；要分析先 `ges copy --dest`。

## 3. 开案

```
dfir_open({
  caseName, scenario, timezone,
  evidence: [{ path, kind }],
  questions: [{ id: "Q1", text }]   // 比赛题先录入
})
```

工具会建 `cases/<名称>-<时间>/`、对文件流式计算 SHA-256、记录大小与类型。
目录型检材只统计文件数与总大小，不逐文件哈希。

## 4. 只读原则（硬约束）

- 原始检材**只读**；不要在原目录解压、改名、写脚本输出。
- 中间产物一律写 `cases/<案件>/artifacts/`。
- Linux 镜像用只读挂载（见 `dfir-wsl-mount`），不要 `mount` 可写。
- Windows 镜像优先火眼/FTK Imager 只读挂载；E01 可用 WSL `ewfmount`。
- 仿真/动态结果标 `derived`，不冒充原始证据。

## 5. 哈希口径：本地 SHA-256 vs 火眼原始哈希

```
# 本地：dfir_open 已算过；复核用
Get-FileHash -Algorithm SHA256 <path>
```

火眼“原始检材哈希”是另一套，仅在用户明确要求时跑：

```powershell
$GES = '<dfir_check 报的 ges 路径>'   # 未装火眼则本段整段跳过
& $GES status --json
& $GES evidence ls --offset 0 --limit 0 --json
& $GES task ls --eid <eid> --keyword hash --offset 0 --limit 0 --json
& $GES task create hash --eid <eid> --json      # 先查重；queued/processing/completed 不重复建
& $GES glob --pattern '**/检材信息/data.csv' --path /case/ --json
& $GES read /case/<...>/检材信息/data.csv
```

- 火眼给 MD5/SHA1/SHA256 三算法，来自 `检材信息/data.csv`；**任务成功 ≠ 哈希已写回**，要读回值。
- 本地 SHA-256 是对“你拿到的文件”算的；火眼哈希可能对镜像容器或解码后检材算，二者不能互相替代。
- 报告里写清“哪个工具、对哪个对象、什么算法”。

## 6. evidenceRefs 规范

- `dfir_answer.evidenceRefs` **只接受案件登记的 `ev-N`**（`ev-1`、`ev-2`…）。
- `Goldeneyes://<case>/<node>#<行号>`、`eid-N#路径` 这类人类可读引用写进 `basis` 文本，不要塞进 `evidenceRefs`。
- 否则 `dfir_check` 报 `unknown-evidence-ref`；先登记证据或改引用，不要忽略。

## 7. 问题清单

- 比赛：把每道题原样录入 `questions`，题号必须与试卷一致。
- IR：把假设写成问题，例如“攻击者如何进入”“首次落地时间”“是否外传”。
- 每题记分值/提示；提示常是密钥、格式或范围线索。

## 8. 目录约定

```
cases/<案件>/
├── case.json          # 检材 + 问题 + 哈希
├── answers.jsonl      # 答案与依据（append-only）
├── notes.jsonl        # 时间线/线索/产物/假设/absence
├── report.md          # 最终报告
└── artifacts/         # 导出的流、复制的数据库、脚本输出、挂载记录
```

## 9. 常见坑

- 时区没记：Windows `$MFT` 是 UTC，EVTX 按本地时区显示；跨源对比先统一。
- 直接双击打开镜像：会改访问时间；用只读挂载或取证工具。
- 哈希只算一次就丢：`case.json` 里的 SHA-256 是后续 `dfir_check` 的基线，别手工改。
- 把 `ges status` 失败当“没有案件”：先看 `ges case ls`，再启动火眼/`case open`。
- 比赛检材有“毒点”（加密容器、无密码压缩包、被改过的 iOS 备份）——先记录“无法直接解析”，不要猜密码当结论。
- 工具没探测就开工：BootMagix/Thunder/GES 后端未启动时，CLI 存在也跑不动。
