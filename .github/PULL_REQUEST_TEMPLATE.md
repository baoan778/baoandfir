## 改了什么

<!-- 一句话说明行为变化；涉及工具/门禁时写清对用户的影响。 -->

## 为什么

<!-- 触发问题、真实场景或 issue 链接。 -->

## 验证

- [ ] `node build.mjs`
- [ ] `node validate.cjs`
- [ ] `node tools/build-manifest.mjs`（增删文件必须）
- [ ] `python -X utf8 verify-full.py`
- [ ] `node tools/run-tests.mjs` → `PASS=__ SKIP=__ FAIL=0`

SKIP 的原因（如有）：

## 检查

- [ ] 没有把真实检材、第三方 writeup、商业产品文本加入仓库
- [ ] 同步了 `docs/FILE-MAP.md` 与相关文档