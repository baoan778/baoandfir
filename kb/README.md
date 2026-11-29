# kb/ — 本地知识库

这个目录里只有 `notes.json`（比赛手册）是**原创编译产物**、随仓库分发。
其余两个文件是**本地资产，不入库**：

| 文件 | 来源 | 是否入库 |
|---|---|---|
| `notes.json` | `docs/source/电子取证比赛总结.md` 经 `tools/notes-build.mjs` 编译 | 是 |
| `corpus.json.gz` | 第三方 writeup 语料归档（123 篇，约 1.0 MB） | **否** |
| `index.json` | 由语料构建的 BM25 索引（4229 chunk） | **否** |

## 为什么语料不入库

语料来自西电电子取证 Wiki、HTB Sherlocks、CyberDefenders、SOC Lab 等第三方写作者，
没有明确的再分发授权（见 `docs/OPEN-SOURCE.md`）。仓库只提供抓取与构建脚本。

## 在本机生成

```bash
# 1) 抓取（需要网络；已抓过的会跳过）
node tools/kb-fetch.mjs

# 2) 构建索引（清洗 + 切块 + 打标）
node tools/kb-build.mjs
```

抓取结果落在 `kb/corpus/<source>/`（`.gitignore` 已排除）。`tools/kb-fetch.ps1`
与 `tools/kb-fetch-github.ps1` 是 PowerShell 版，效果相同。

## 语料缺失时会发生什么

- `dfir_kb` / `dfir_wiki` 返回 `available:false` 并说明索引未构建，不会崩。
- `test/kb-test.mjs` 只在索引存在时跑检索断言；`test/kb-en-test.mjs` 与
  `test/kb-pack-test.mjs` 在语料缺失时按 `test/preconditions.mjs` 的约定 SKIP。
- `kb/notes.json` 不依赖语料，手册检索照常可用。

## 打包/解包

`tools/kb-pack.mjs` 负责 `kb/corpus/` ⇄ `kb/corpus.json.gz` 的往返：

```bash
node tools/kb-pack.mjs pack     # 目录 -> 归档
node tools/kb-pack.mjs unpack   # 归档 -> 目录
node tools/kb-pack.mjs check    # 两者是否同步
```
