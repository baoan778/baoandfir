# baoandfir — DFIR preset for DeepSeek Harness

> 中文说明见 [README.md](README.md). This English file is a summary for GitHub
> visitors; the Chinese README is the authoritative document.

`baoandfir` is a **forensics preset plugin** for [DeepSeek Harness](https://github.com/deepseek-ai)
(DSH). It turns a DSH session into a DFIR workbench: 27 `dfir_*` tools, an
evidence-first claim ledger, provenance gates on every answer, checkpointed
continuous analysis, and a bundled competition handbook.

It is **not** a standalone forensic suite. The actual acquisition and parsing is
done by external tools (TSK, Volatility 3, tshark, jadx, VeraCrypt, …); the
plugin orchestrates them, keeps the case state, and refuses answers that cannot
be traced back to a tool run.

## What you get

| Capability | How |
|---|---|
| Disk / image work | `dfir_open`, `dfir_mount`, `dfir_source`, `dfir_search` (TSK via WSL, read-only) |
| Memory | `dfir_memory` (Volatility 3) |
| Network | `dfir_pcap` (tshark/capinfos) |
| App / APK | `dfir_app` (Thunder CLI when licensed, open-source chain otherwise) |
| Emulation | `dfir_emulate` (BootMagix when licensed, vmrun + qemu-img otherwise) |
| Answers | `dfir_answer`, `dfir_verify`, `dfir_check` — provenance-gated |
| Delivery | `dfir_report`, `dfir_writeup`, `dfir_submission` |
| Knowledge | `dfir_kb`, `dfir_wiki` (local BM25, no embedding) |
| Ops | `dfir_triage`, `dfir_checkpoint`, `dfir_board`, `dfir_note` |

There is no separate UI: every action happens inside a DSH session.

Two model tiers are detected automatically: `online` (4,000-char tool output
budget, all 27 tools) and `local` (1,600-char budget, 13 core tools). The
orchestration and the evidence gates are identical in both.

## Requirements

- **DSH ≥ 0.2.2-rc.5** (needs `tools.guard`, awaited `tools/execute`, dynamic
  `SystemPrompt.context`).
- **Windows 10/11** with **WSL2** for the disk/memory/network toolchain.
  Open-source backends cover most analysis without the commercial suite.
- **Node.js ≥ 22**, Python 3.10+ (only for the verification scripts).
- Optional: GoldenEyes V4 / BootMagix V4 / APPAnalysis (licensed), VeraCrypt,
  Wireshark, Volatility 3, TSK, jadx/apktool.

## Install

```bash
# 1. Add the plugin to a DSH profile
dsh plugin --profile <profile> add "link:<absolute path to this repo>"

# 2. Add the bundle to the profile's dsh.profile.bundles
#    ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "baoandfir"]

# 3. Start DSH and pick the `baoandfir` preset in a new session
```

Full instructions, profile layout and troubleshooting: [docs/install.md](docs/install.md).

## Verify the checkout

```bash
node build.mjs                  # derive cordis.patch.yml from .standard.patch.yml
node validate.cjs               # parse + structure check
node tools/build-manifest.mjs --check
python -X utf8 verify-full.py   # sha256 of every shipped file
node tools/run-tests.mjs        # PASS=65 SKIP=7 FAIL=0 on a prepared host
                                # (64/8 without a kb index, 63/9 without a readable DSH install)
```

The SKIPs are environmental by design (no bench fixture, no Strata endpoint,
no `DFIR_MEM` / `DFIR_LOCAL_CASE`, live e2e off, no kb index, no readable DSH
install). They are not failures.

## Repository layout

See [README.md](README.md) and [docs/install.md](docs/install.md). Short version:

```
lib/       54 runtime modules (tools, Lite runtime, evidence ledger, adapters)
skills/    27 bundled skill cards (generic DFIR + role cards; vendor cards load from the product install)
test/      72 runnable tests + support modules
tools/     build, manifest, knowledge-base and release scripts
docs/      install, execution flow, review ledger, file map
resources/ local tool catalog snapshots
kb/        local knowledge base (index built from fetched corpus, not redistributed)
```

## Licensing and third-party content

- Code: **MIT** ([LICENSE](LICENSE)).
- The repository **does not redistribute** third-party writeups or commercial
  product skill text. `kb/corpus.json.gz`, `kb/index.json` and the
  `skills/thunder-*` cards are local-only artifacts (see
  [NOTICE.md](NOTICE.md) and [kb/README.md](kb/README.md)).
- Bundled skills and the competition handbook are original summaries, not
  copies of vendor documentation.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). Every change must keep the five
verification commands green; the manifest is regenerated whenever a file is
added or removed.
