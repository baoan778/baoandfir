# 比赛手册（kb/notes.json）

> 从 README 拆出。手册是原创编译产物，随仓库分发；语料见 [kb/README.md](../kb/README.md)。

`kb/notes.json` 是**结构化比赛手册**，与 WP 语料分开。编译源（`docs/source/`）不随公开仓库分发；需要重建时用 `--doc` 指定自己的源文件：
WP 写的是「某届某题怎么解」（历史经验，要先验证适用性），手册写的是「这类题怎么做、去哪找、别踩什么坑」
（可直接照查当前检材）。两者都不产生证据——证据只能来自检材。

```bash
node tools/notes-build.mjs --doc <你的比赛复盘.md>   # 编译
node tools/notes-build.mjs --check  # 逐字节比对，确认生成物与源同步（CI/改完必跑）
node tools/notes-build.mjs --doc <路径>  # 指定别的源文件
```

- 形状：`{version, builtAt, source:{file,sha256,lines,bytes}, stats, qtypes[11], chunks[]}`；
  chunk 分 5 类：`meta`（概览）/ `direction`（21 个技术方向总章）/ `subtopic`（55 个子技术深入）/
  `ref`（207 个速查块：21 个「详细点」章 + 6 个「深入展开」章 + Windows 大表等，表格原样保留）/
  `template`（赛中解题模板 + 赛后复盘模板）。
- 确定性：`builtAt` 取该源文件**最后一次 git 提交时间**，不取 `new Date()`；键按构造顺序写出。
  取 git 时间是因为 mtime 跨机器不可复现——git checkout 会把文件时间刷成拷贝时间，别人 clone 下来
  重新编译就和我们差字节（本仓库踩过：worktree 与主 checkout 编出的 `notes.json` 差第 34 字节）。
  源文件没入库（或本机没装 git）时才退回 mtime，那种情况下`--check`仍按字节把关。
  同样的源在同样提交上永远得到同样的字节，这条是`--check`能进 CI 的前提。
- 读取层 `lib/notes.js`：`searchNotes()`（BM25，中文 bigram 权重 0.7，标题加权两次）/ `getNote(title)` /
  `guideCard(routeTypeId, {problemType, direction, alsoDirection})` / `listNotes()` / `renderGuideCard()` /
  `classifyProblem()`（题面 → 11 题型）/ `resolveDirection()`（题面 → 21 方向）；按 mtime 热重载，缺文件返回
  `{available:false, error:"kb/notes.json not built"}` 而不是抛异常。
- 接线：`dfir_route` 的返回带 `guide`（该题型的流程 + 检材落点表 + 速查表 + 题型解法，纯文本 ≤2600 字）；
  `dfir_kb source=notes` 供模型在卡住时自查速查表，`list:true` 先列目录。
- **`misc` 的方向补偿**：`lib/route.js` 只分 9 类检材，手册却有 21 个方向。题面落进 `misc` 时，
  `resolveDirection()` 按关键词把方向捞回来（磁盘恢复 191 题 / 密码 107 / 区块链 60 / 恶意代码 49 /
  无线 35 / 物联网 26 / 文档 25 / 邮件 23 / 浏览器 25 / 内存 42 / 云与虚拟化 30，加上系统信息、
  数据分析/脚本、其他/未分类 共 12 个），否则这些章节永远挂不到卡上。
  其中 11 个方向原先在手册里只有一句模板话、没有落点表也没有子技术，所以一直没收；手册逐个补齐了
  真实正文（各自的检材落点表 + 3–5 个 `#####` 子技术 + 独立的技术定位与易错点）之后才进 `DIRECTION_HINTS`。
  补齐顺序：系统信息 / 数据分析 / 其他（排表尾，关键词刻意写窄，否则会把「Windows 注册表 USB 最后插入时间」
  这类具体题面截走；修好后「系统版本是多少」能拿到 1.9K 字真卡而不是 722 字模板），随后是无线、内存、
  邮件、恶意代码、区块链、物联网、云与虚拟化、文档办公这八个。现在 21 个方向全都有落点表与速查章，
  `resolveDirection()` 命中的方向必然能渲染出「必查检材与落点」。
  判定不明时返回 `null`，退到下面说的通用模板 + 题型解法。
- **兼看方向（`alsoDirection`）**：检材分类与题面语义不总是一致。「管理员密码的哈希是多少」route 判
  `stego-encoding`、关键词判密码学；「Windows 注册表里管理员密码的哈希」route 判 `win-host`、关键词仍判
  密码学。只挂检材方向，worker 拿不到哈希/加密那几段；只挂关键词方向，它不知道去哪取。所以
  `dfir_route` 把关键词方向作为**兼看方向**同卡挂上：正文给定位/流程/必知/易错四行，速查章跟在主速查章
  后面并**预留预算**（不预留的话 Windows 的两张表就能把 2600 字吃满，兼看章节等于没挂）；工单 prompt
  里也补一行「兼看方向：…」。两者相同时不重复挂。
- **通用模板兜底**：手册里 `kind:"template"` 的那一块（赛中通用解题模板 + 复盘四问）是不分方向的唯一
  方法论。方向判定不出来时（`misc` 且无关键词命中），`renderGuideCard()` 用「先做对象画像 → 再做题目
  拆解 → 最后做证据闭环」替掉原来那句「手册里没有这个方向的专章」。
- **训练路线章节（约 700 行）不入索引**：它讲的是人怎么练，不是 agent 怎么查。
- **分发**：与 `kb/corpus.json.gz` 一样，`kb/` 不在 `package.json` 的 `files` 里，npm 包不带手册；
  全量目录里 `kb/notes.json` 入库并由 `FULL-MANIFEST.json` 校验 sha256。缺了它不影响启动——
  `dfir_kb source=notes` 返回 `{available:false}`，`dfir_route` 只少 `guide` 字段。
