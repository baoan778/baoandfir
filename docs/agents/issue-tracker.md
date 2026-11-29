# Issue tracker: Local Markdown（不入库）

issue 与 spec 是本机的工作草稿，存在仓库根的 `.scratch/` 下，**该目录在 `.gitignore` 里，
不进仓库**。删掉 `.scratch/` 不丢信息：真正的交付记录是 git 历史，以及
`审查报告-2026-11-16.md` §10 的修复台账（每条都标了"已修"的证据或"不改"的理由）。

## Conventions

- 一个特性一个目录：`.scratch/<feature-slug>/`
- spec 是 `.scratch/<feature-slug>/spec.md`
- 实现 issue 一票一文件：`.scratch/<feature-slug>/issues/<NN>-<slug>.md`，从 `01` 起，
  **不要写成一个合并的 tickets 文件**
- triage 状态写在每个 issue 文件靠上的 `Status:` 行（角色字符串见 `triage-labels.md`）
- 讨论历史追加到文件底部 `## Comments` 标题下

## 什么时候用、什么时候别用

用：需要跨多轮的排查与重构，草稿能减少重复沟通。

**别用**：单点 bug 修复、一行改动、review 反馈的直接落实。直接改代码 + 写进 commit message
更省事，而且 commit 本身就是可追溯的记录。本项目历史上最接近 spec 的东西其实是
`审查报告-2026-11-16.md` 与 `PLAN-v2.md`，说明重活并不依赖 `.scratch/` 才能推进。

## 当 skill 说"publish to the issue tracker"

在 `.scratch/<feature-slug>/` 下新建文件（目录不存在就建）。这条路径不会被提交，
所以**同时**要在 commit message 或 `审查报告` §10 里留下结论，否则等于没写。

## 当 skill 说"fetch the relevant ticket"

读给定路径的文件。用户通常会直接给路径或编号。
