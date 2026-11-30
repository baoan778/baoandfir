# baoandfir · 电子数据取证预设（Lite v4.2 / 0.26.7）

> 把 DeepSeek Harness 变成一个**证据优先、可复核、可交付**的电子数据取证工作台。
> 一个预设、两种模型档、27 个 `dfir_*` 工具、离线知识库与可回滚安装。

[![version](https://img.shields.io/badge/version-0.26.7-0B7285?style=flat-square)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-MIT-2F9E44?style=flat-square)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522-1C7ED6?style=flat-square)](https://nodejs.org)
[![platform](https://img.shields.io/badge/platform-Windows%20%2B%20WSL2-7048E8?style=flat-square)](docs/install.md)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2--rc.5-1098AD?style=flat-square)](https://github.com/deepseek-ai)

---

## 为什么是它

普通聊天模型会“像”取证；`baoandfir` 要求每条结论都能落到一次**真实工具运行的观测锚点**上
（文件路径、哈希、行号/偏移、数据库表键）。做不到就记 `blocked` 并写清解锁条件——不允许猜。

- **一个预设**：日常、比赛、IR 共用同一套纪律，按对话判断交付物，不让人先选模式。
- **两种档位**：`online`（大上下文，27 工具）/ `local`（小模型，核心 13 工具）；运行时按真实模型 id 自动切换。
- **证据门禁**：claim 账本 + `provenance` 锚点 + verdict 绑定 `answerHash`，改答案旧复核自动失效。
- **离线可用**：知识库是本地 BM25 词法检索，无需 embedding、无需联网。
- **商业套件可选**：火眼 GoldenEyes / BootMagix / 雷电 APPAnalysis 存在则增强，缺失时走开源后端与结构化降级。

## 快速开始

```bash
# 1) 安装依赖（宿主 SDK 随包 vendor，无需联网）
npm install --ignore-scripts

# 2) 构建 + 校验
node build.mjs
node validate.cjs
node tools/build-manifest.mjs
python -X utf8 verify-full.py

# 3) 在 DSH 的「插件」页安装本目录（不要用 dsh plugin add 操作 desktop profile）
```

安装细节、依赖探测、故障定位见 [docs/install.md](docs/install.md)。

## 架构

```text
┌──────────────────────────── DSH 会话 ────────────────────────────┐
│  预设 baoandfir（从宿主 standard 现场派生，不手抄快照）          │
│  ├─ persona：证据第一 / 只读优先 / 不臆造 / 交叉验证            │
│  ├─ 27 个 dfir_* 工具（证据、答题、复核、报告、采集、知识）      │
│  └─ skill provider：27 张原生技能卡 + 商业套件动态发现           │
├──────────────────────────────────────────────────────────────────┤
│  执行层：WSL 只读挂载 · TSK/ewf · Volatility3 · tshark · SQLite   │
│  证据层：cases/<案>/（JSON/JSONL）· artifacts/ · provenance.jsonl │
│  门禁：claim ⇒ provenance 锚点 ⇒ verdict(answerHash) ⇒ report     │
└──────────────────────────────────────────────────────────────────┘
```

## 27 个工具

| 组 | 工具 |
|---|---|
| 开案与证据 | `dfir_scope` `dfir_open` `dfir_source` `dfir_tools` |
| 答题与账本 | `dfir_answer` `dfir_note` `dfir_board` `dfir_triage` `dfir_checkpoint` |
| 复核与交付 | `dfir_check` `dfir_verify` `dfir_report` `dfir_writeup` `dfir_submission` |
| 采集与分析 | `dfir_search` `dfir_mount` `dfir_pcap` `dfir_memory` `dfir_sqlite` `dfir_timeline` |
| 应用与仿真 | `dfir_emulate` `dfir_app` `dfir_archive` `dfir_media` |
| 知识与路由 | `dfir_kb` `dfir_route` `dfir_wiki` |

完整参数与示例见 [docs/README.md](docs/README.md) 与各 `skills/` 卡。

## 验证

```bash
node build.mjs              # 派生自检：宿主行不丢失
node validate.cjs           # js-yaml 结构复核
node tools/build-manifest.mjs
python -X utf8 verify-full.py
node tools/run-tests.mjs    # PASS/SKIP/FAIL 分离，SKIP 必须打印 "SKIP "
```

发布/换机另跑：

```bash
node tools/check-versions.mjs
node tools/public-check.mjs
node tools/doctor.mjs
node tools/env-report.mjs
```

## 文档

| 文档 | 内容 |
|---|---|
| [docs/install.md](docs/install.md) | 安装位置、依赖探测、自检、故障定位 |
| [docs/lite-v4.2.md](docs/lite-v4.2.md) | 连续分析、重复检测、停止条件 |
| [docs/limits.md](docs/limits.md) | 已知限制与刻意取舍 |
| [docs/tradeoffs.md](docs/tradeoffs.md) | 为什么不做界面 / 不做多预设 / 不内置语料 |
| [docs/kb.md](docs/kb.md) | 本地知识库构建与检索 |
| [docs/notes.md](docs/notes.md) | 比赛手册的形状与用法 |
| [docs/build.md](docs/build.md) | 构建、派生与校验 |

## 隐私与边界

- **不随包分发**：案件检材、答案、WP 语料、商业软件本体、模型凭据。
- 证据只读：原始检材不修改；派生内容落 `cases/<案>/artifacts/`。
- 工具执行是**策略门禁**（argv 白名单、禁提权/解释器、路径白名单），不是操作系统沙箱；
  信任模型见 [SECURITY.md](SECURITY.md)。

## 许可

MIT。随包第三方依赖的许可证与来源见 [NOTICE.md](NOTICE.md)。
