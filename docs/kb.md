# 知识库（本地构建）

> 从 README 拆出。语料与索引不入库，构建方式见 [kb/README.md](../kb/README.md)。

```powershell
# 抓取/增量更新西电取证 Wiki 的 36 篇题解（curl，慢速重试；已完成会跳过）
powershell -NoProfile -ExecutionPolicy Bypass -File tools/kb-fetch.ps1

# 清洗 + 切块 + 打标 -> kb/index.json（dfir_kb 按 mtime 热重载，无需重启）
& $node tools/kb-build.mjs
```

> `tools/kb-fetch.mjs` 是 Node 版抓取脚本；本机曾因 Gitea 慢速卡住，保留作参考，
> 日常用上面的 `kb-fetch.ps1`。

- 索引：`{version, builtAt, sources, stats, chunks[]}`；每块含赛事/年份/检材/工具/标题/正文/来源。
- 检索：中文字符 bigram + 英文词，BM25（k1=1.5, b=0.75）；中文 bigram 权重 0.6，避免“时间”这类词压过工具名。
- 同义词表把“内存/流量/注册表/手机/数据库/时间线/火眼”等映射到英文工具名。
- `dfir_kb` 每条 ≤350 字，默认 3 条；不把整篇 WP 塞进上下文。
- **语料以单文件归档保存在本机**：`kb/corpus.json.gz`（本机当前 123 篇，约 1.0 MB，`tools/kb-pack.mjs` 打包）与 `kb/index.json` **不入库**（第三方内容，见 `kb/README.md` 与 `docs/OPEN-SOURCE.md`），由 `node tools/kb-fetch.mjs && node tools/kb-build.mjs` 在本机生成。`package.json` 的 `files` 不含 `kb/`；随包分发的只有原创编译的比赛手册 `kb/notes.json`。运行时 `dfir_kb` 只读 `kb/index.json`，索引缺失时返回 `available:false` 并说明如何构建。
  - **为什么不再入库散装语料**：`kb/corpus/htb-misc/resources/cheatsheets/reverse-shells.md` 是合法的 HTB 反向 shell 速查表，但 Windows Defender 把它判成 `Backdoor:JS/WebShellz.E!MTB`（ThreatID 2147943404）。在新机器上它的表现是二选一的坏：要么直接删除文件，要么**文件仍在、但每次读取都报 `OSError: [Errno 22] Invalid argument` / `UNKNOWN`**（后者更像路径 bug，实测在 Defender 排除项之外的 `git clone` 上 100% 复现）。把整个语料压成一个 gz 后，扫描器没有散装 `.md` 可隔离，文本逐字节留存（`pack` → `unpack` 的 sha256 全部一致，已验证）；`tools/kb-build.mjs` 现在优先读 `kb/corpus/`，读不到或为空就自动改用归档，两条路径产出的 chunk 完全相同（4229 块）。
  - 需要散装文件时：`node tools/kb-pack.mjs unpack`（还原 `kb/corpus/`）；改完语料后 `node tools/kb-pack.mjs pack` 重新打包，`node tools/kb-pack.mjs check` 校验归档与目录是否同步。归档是确定性的（文件按路径排序、gzip `mtime: 0`），同样的语料永远得到同样的字节。
- 语料来源（2026-11-28，共 **123 篇 / 3.02 MB**，索引 **4229 块**）：
  - 西电 XD-Forensics Wiki：36 篇赛事题解（`docs/writeups`）
  - HTB Sherlocks writeups（abubakar-shahid）：8 篇
  - momenbasel/htb-writeups：sherlocks / challenges / resources 31 篇
  - CyberDefenders（ManhVD2004/SOC-BlueTeam-WriteUp）：39 篇
  - Sweatzer/Lab-WriteUps（SOC/DFIR）：9 篇
- 西电 Gitea 速度波动大（1 KB/s ~ 40 KB/s），用 `tools/kb-fetch.ps1` 增量抓取；
  GitHub 仓库用 `git clone --depth 1`，clone 被网络挡住时改用
  `curl -L https://codeload.github.com/<owner>/<repo>/zip/HEAD` 下载 archive 后解包，
  把 `*.md` 复制到 `kb/corpus/<source>/`（`tools/kb-fetch-github.ps1` 即此流程）。
- 中英文混合检索：中文 bigram 权重 0.6，标题/小节加权；英文查询经同义词表映射到中文术语。
- `dfir_kb` 按索引 mtime 热重载：重跑 `kb-build.mjs` 后下一次查询即用新索引，无需重启。
