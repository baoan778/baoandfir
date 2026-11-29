# NOTICE — 随包分发的第三方依赖

`node_modules/` 里的 1035 个文件不是「随手装的依赖」，而是随包分发的固定组成：
插件以 `link:` 安装时，Node 从插件真实路径解析裸导入，找不到 DSH 自带的
`@deepseek-ai/dsh-tools` 等包。它们全部收录在 `FULL-MANIFEST.json` 里逐文件校验。

## 组成

| 包 | 版本来源 | 许可证 |
|---|---|---|
| `@deepseek-ai/*`（33 个：cordis、dsh-tools、dsh-agent-loop、schemastery…） | 本机 DSH 安装中复制（当前 0.2.2-rc.5） | MIT |
| `js-yaml` | npm | MIT |
| `zod` | npm | MIT |
| `argparse` | npm | Python-2.0 |
| `node-addon-native-custom-loader`、`node-addon-require-builtin` | 随宿主运行时 | 见各自 LICENSE |

每个包的 `LICENSE`/`README.md` 都随目录保留（`find node_modules -iname 'LICENSE*'` 可查）。

## 重建

宿主升级后（纯 Node 读宿主 asar，不需要 Electron）：

```bash
node tools/vendor-host-deps.mjs
node tools/extract-standard.mjs
node build.mjs
node tools/build-manifest.mjs
python -X utf8 verify-full.py
```

`tools/doctor.mjs` 会报告当前 vendor 的 `@deepseek-ai/dsh` 版本与
`dsh-plugin.json.supports.dsh` 的支持区间，升级后先跑它。

## 不随包分发的内容

- 商业取证软件（火眼 / BootMagix / APPAnalysis）与其 Skill 文本；
- 第三方 writeup 语料与索引；
- 模型权重、API key、案件检材。

各包的 `LICENSE` / `README` 随目录保留。