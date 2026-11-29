# 构建与校验

> 从 README 拆出。安装与卸载见 [install.md](install.md)。

```bash
# 1) 宿主升级后：把宿主的 standard 预设快照刷新到本仓库（纯 Node 读 asar，不需要 Electron）
node tools/extract-standard.mjs            # 也可显式传 <path-to-app.asar|node_modules>
node tools/extract-standard.mjs --check    # 只比对；快照过期时 exit 1

# 2) 派生 + 校验
node build.mjs
node validate.cjs

# 3) 安装：设置页 → 插件 → 安装（填本目录绝对路径）
#    ⚠ 不要用 `dsh plugin --profile desktop add`：desktop profile 由 Electron
#    应用独占，CLI 会报 "profile desktop is managed exclusively by the Electron
#    application"。用 GUI 插件管理器。
```

宿主升级还要重建随包依赖与清单（否则工具 schema 会和宿主注册表脱节）：

```bash
node tools/vendor-host-deps.mjs
node tools/build-manifest.mjs
python -X utf8 verify-full.py
```

当前派生自检输出（本机宿主 DSH 0.2.2-rc.5，standard 预设有 32 行）：

```
baoandfir: host=32 derived=29
  missing=["tool-schedule","tool-subagent-fork","workflow-ptc","tool-workflow"]
  extra  =["forensics"]  renamed=[]
DERIVATION CHECK OK — the preset preserves every host row it keeps
  model class: online (profile 配置的模型 deepseek-v4.1-flash → online)
  text budget: output=4000 chars
```

宿主行数随 DSH 版本变化，所以 `missing` 是「宿主有、本预设故意删掉」的清单，不是错误；
`extra` 只有 `forensics` 一行（本插件自己）。构建脚本以 `DERIVATION CHECK OK` 为通过条件，不写死行数。
rc.5 新增的 `tool-office` 行随宿主继承；如果哪天确认取证流程不需要它，写进 `dropRows`
并在自检的 `missing` 里说明原因，而不是手删生成物。

校验器（`node validate.cjs`）断言：1 个 insert（只有预设；UI 行已在 0.22.0 移除）、
`forensics` 行指向 `baoandfir/preset` 且按 `modelClass` 选文本预算、
`customSkillDirs` 是「宿主自带目录（`!!js` 表达式，rc.5 起指向预设包的 `skills/`）+
本机发现的弘连目录」的并集（本机无套件时只剩宿主那一条）、
单预设保留 subagent 但无 fork/workflow、persona 关键词、行 id 唯一、
`!!js` 表达式恰好 4 处（2 个平台守卫 + 1 个 profileContext + 1 个技能目录）。

`build.mjs` 从 `.standard.patch.yml` 现场派生，不手抄快照；宿主升级导致派生结果不同时它会拒绝
覆盖，因为已发布的文件里有人工验证过的措辞（雷电 CLI 行、证据优先规则）。确认差异来自宿主升级后，
用 `BAOANDFIR_BUILD_FORCE=1 node build.mjs` 重写，并跑 `test/host-asar-test.mjs` 确认快照与
正在运行的宿主一致。

## 可选：overlay 组合校验（发布 / 换机时）

`validate.cjs` 只做 js-yaml 结构复核，**不验证 `- id:` 在真实宿主上仍能匹配**。宿主升级后建议真跑一次：

```bash
node <DSH 安装目录>/lib/bin.js --patch <本仓库>/cordis.patch.yml --profile <profile> --dump-config >/dev/null
```

stderr 出现 `patch: entry ... not found` 即说明宿主行 id 变了：刷新 `.standard.patch.yml`
（`node tools/extract-standard.mjs`）后重跑 `build.mjs`。**不纳入五条门禁**——没有宿主 / 没有 profile
的机器上跑不了，会把环境缺失误报成插件失败。

校验要**正负都做**：先确认已知行（如 `preset-standard`）能被解析，再用一个不存在的 id 跑一次，
必须报 `patch: entry ... not found`。只做前者时，patch 解析器静默跳过错误也会显示「通过」。