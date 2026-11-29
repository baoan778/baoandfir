# baoandfir

DSH（DeepSeek Harness）的电子数据取证预设包。仓库根就是插件包根。

## 常用命令（改完必跑）

```bash
node build.mjs
node validate.cjs
node tools/build-manifest.mjs
python -X utf8 verify-full.py
node tools/run-tests.mjs
```

五条全绿才算改完。SKIP 必须由 `test/preconditions.mjs` 的 `skip()` 打印大写 `SKIP ` 并 exit 0。

## 发布/换机额外门禁

```bash
node tools/check-versions.mjs
node tools/public-check.mjs
node tools/doctor.mjs
```

## 目录

- `lib/` 运行时与 27 个 `dfir_*` 工具
- `skills/` 原生技能卡与契约
- `tools/` 构建、校验、测试与诊断 CLI
- `resources/` 工具目录与环境快照
- `docs/` 产品文档（安装、限制、取舍、知识库、构建）
- `test/` 测试；`kb/notes.json` 随包比赛手册

## 规则

- 原始检材只读；派生内容只写 `cases/<案>/artifacts/`。
- 证据门禁优先于“看起来对”：答案必须引用一次真实运行的观测锚点。
- 新增/删除文件后重跑 `tools/build-manifest.mjs`，否则 `verify-full.py` 会失败。
