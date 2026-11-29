# 真实检材验收（live E2E）

默认套件（`node tools/run-tests.mjs`）里的真实检材测试会 SKIP，这是对的：它们需要本机
有检材、有 WSL。但「全部 SKIP 也算绿」正是这个仓库踩过四次的坑，所以真实检材验收单独
提供一条命令，并且**把 SKIP 当失败**。

```bash
node tools/live-e2e.mjs                    # 要求检材存在；任何 SKIP 都算失败
node tools/live-e2e.mjs --allow-skip       # 本机没有检材时用（只打印 SKIP 并退出 0）
```

## 它跑哪三条

| 测试 | 证明什么 | 约耗时 |
|---|---|---|
| `test/live-case-test.mjs` | 10 GB E01 注册与流式哈希、只读 bind、worker 共享检材、黑板、答案通道、真实分区枚举 | 35–45 s |
| `test/live-session-e2e.mjs`（`DFIR_LIVE_E2E=1`） | 完整会话链路：scope → open → import-questions → resume → triage → inspect → WSL 检索 → answer → check → report，并核对 `case.json` / `answers.jsonl` / `provenance.jsonl` / `report.md` 落盘 | 35–45 s |
| `test/local-evidence-smoke.mjs`（`DFIR_LOCAL_CASE`） | 真实案件目录上的题单/门禁/检查点/媒体计划；未观测答案必须被拒 | 1–2 s |

合计约 **2 分钟**，其中大部分是 10 GB 镜像的 SHA-256。

## 前置条件

- Windows 10/11，**WSL2** 里有 TSK（`fls` / `mmls` / `icat`）；`live-session-e2e` 会真实调用。
- 检材与题单在本机：

  | 环境变量 | 默认值 |
  |---|---|
  | `DFIR_LIVE_EVIDENCE` | `E:\Evidence\2-计算机检材\PC.E01` |
  | `DFIR_LIVE_QUESTIONS` | `E:\Evidence\题目.txt` |

- Node ≥ 22，Python 3.10+（验收自身不跑 Python，CI 里用来先校验清单）。

## 案件目录从哪来

`local-evidence-smoke` 需要一个含 `case.json` 的案件目录。两种方式：

1. **自动生成**（默认）：`tools/live-e2e.mjs` 用 `dfir_open` 把检材和题目登记到临时目录，
   跑完即删。
2. **复用已有案件**：设 `DFIR_LOCAL_CASE=<caseDir>`（目录里要有 `case.json`），
   例如平时 `dfir_open` 生成的案件目录。

题单解析沿用 `live-e2e` 里的「计算机取证」板块规则（`N.请分析计算机检材，…【答案格式：…】`），
换赛题格式时需要改 `tools/live-e2e.mjs` 里的正则，或直接复用 `DFIR_LOCAL_CASE`。

## CI（可选）

`.github/workflows/live-e2e.yml` 是**手动触发**（`workflow_dispatch`），跑在自托管 runner 上：

- runner 标签：`self-hosted`、`windows`、`x64`、`dfir-evidence`
- 仓库变量：`DFIR_LIVE_EVIDENCE` / `DFIR_LIVE_QUESTIONS`（或触发时手动填写）
- 为什么不用 GitHub 托管 runner：检材不能上传，WSL2 + TSK 在托管环境也不可靠
- 工作流先跑 `validate` / `manifest --check` / `verify-full`，再用 `tools/live-e2e.mjs`
  跑真实链路；SKIP 会让这一步红

## 失败语义

- `FAIL`：真实链路坏了，必须修。
- `SKIP`（未加 `--allow-skip`）：环境没准备好（检材/题单不在、WSL 不可用）。
  验收任务里这是失败——「什么都没测」不能算通过。