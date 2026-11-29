# 贡献指南（CONTRIBUTING）

感谢参与。这个仓库是 DSH 的取证预设插件，**行为改动必须有测试与文档**。

## 环境

- Node.js ≥ 22、Python 3.10+、Windows 10/11（WSL2 用于真实检材链路）
- 不需要预装商业取证软件；缺了会走开源后端或结构化降级

## 改完必须跑五条

```bash
node build.mjs                  # 从 .standard.patch.yml 派生预设，自检差异
node validate.cjs               # 用 js-yaml 复核生成物
node tools/build-manifest.mjs   # 重写 FULL-MANIFEST.json（增删文件必须重跑）
python -X utf8 verify-full.py   # 按清单逐文件校验 sha256
node tools/run-tests.mjs        # 全量测试
```

任何一条红了都不提交。`build-manifest.mjs` 与 `verify-full.py` 是一体的：
改了文件却不重跑清单，别人 clone 上会报 missing / hash mismatch。

发布前另跑一条门禁：

```bash
node tools/public-check.mjs     # 跟踪树里不能有案件检材/第三方语料/厂商文本/凭据
```

## 测试约定

- 新增测试放在 `test/`，文件名以 `-test.mjs` 结尾，跑测器会自动发现。
- 需要环境前提（真实检材、内存镜像、模型端点、bench 夹具）时，**必须**走
  `test/preconditions.mjs` 的 `skip()`：打印大写 `SKIP ` + 原因并 `exit 0`。
  写成 `console.log('skip: ...')` + `process.exit(0)` 会被计成 PASS——
  「从未跑过」冒充「已经通过」，这个仓库踩过四次。
- 需要写会话绑定/案件目录的测试，必须重定向 `DFIR_BINDINGS_DIR`（见
  `test/test-hygiene-test.mjs`）。
- 不要往真实 `DSH_HOME` 的 boot log 里写东西：`lib/boot-log.js` 对
  `test/` 进程自动静默（`DFIR_BOOT_LOG=on` 可强制打开调试）。

## 提交

- 一个提交做一件事；信息用中文或英文均可，说明**为什么**而不只是改了什么。
- 提交前 `git status` 必须是干净的（构建产物已入库的除外：`cordis.patch.yml`、
  `FULL-MANIFEST.json`、`resources/*.json`）。
- 不要把真实案件检材、第三方 writeup、商业产品 Skill 文本加进仓库
  （见 `SECURITY.md`）。

## 文档

- 行为变更同步 `README.md` 的变更段与 `docs/` 对应文件。
- 新增/删除文件后重跑 `node tools/build-manifest.mjs`。
- 目录约定见 `docs/README.md`。

## Pull Request

PR 描述里写清：改了什么、为什么、跑了哪五条、有没有 SKIP 及原因。
CI（`.github/workflows/ci.yml`）会重复跑一遍同样的五条。
