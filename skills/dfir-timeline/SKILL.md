---
name: dfir-timeline
description: 取证时间线：跨 Windows/Linux/PCAP/内存的时间源对齐、UTC 归一、时钟漂移估计、冲突单列，以及 Plaso/psort 的可选用法。
whenToUse: 题目问“时间/顺序/先后/首次落地”，或需要把多个检材的事件排成一条线时。
---

# 时间线

## 0. 优先用工具

```
dfir_timeline()                                  // 合并案件 notes 里的 timeline
dfir_timeline({ sources: ["events.csv"] })       // 再加外部 CSV/JSONL/JSON
```

CSV 表头支持 `time/event/source` 或 `时间/事件/来源`；无法解析的时间排在最后并计数。
产物：`artifacts/timeline/timeline.md` + `timeline.json`。
无时区的时间按本机时区解释；跨时区检材仍要在报告里注明。

## 1. 时间源

| 来源 | 时间语义 | 注意 |
|---|---|---|
| `$MFT` / `$UsnJrnl` | UTC | SI 与 FN 可能不一致（时间戳篡改） |
| EVTX | 记录时间（UTC 存储、按本地时区显示） | 日志缺口本身是信号 |
| Prefetch / Amcache | 首次/末次执行 | 可能只有末次 |
| LNK / JumpList | 目标访问时间 | 与文件系统时间交叉 |
| Linux auth.log/syslog | 本地时区 | 看 `/etc/timezone` |
| journald | UTC 或本地 | 用 `journalctl` 输出自带时区 |
| PCAP | UTC 时间戳 | 与主机时钟可能偏移 |
| 内存 | 系统时间 | 可能被篡改，仅作参考 |

## 2. 统一时区

- 内部统一存 **UTC**；报告里写“UTC+8”或“原始时区”。
- 先确认检材时区：Windows `TimeZoneInformation`；Linux `/etc/timezone`、`/etc/localtime`。
- 夏令时/时钟偏移要在报告里解释，不要静默修正。
- 同一事件多个来源：保留原始时间 + 归一后 UTC；不要只留一个。

## 3. 记录方式

```
dfir_note({
  kind: "timeline",
  occurredAt: "2026-05-28T09:16:47+08:00",
  text: "上传 cache.php 到 /var/www/html/uploadfile",
  source: "nginx access.log:812 / auth.log:203",
  evidenceRef: "ev-1"
})
```

- `occurredAt` 是事件发生时间，不是“我记录的时间”。
- 一条事件一行；同一事件多个来源写在一个 note 的 source 里。
- 只记与问题相关的事件，不要把日志行全倒进时间线。

## 4. Plaso / psort（可选）

本机当前**未确认安装** `psort`/`log2timeline.py`，先探测：

```powershell
wsl -d $D -u root -- bash -lc 'command -v psort log2timeline.py plaso'
```

有则用：

```bash
log2timeline.py --storage-file artifacts/timeline/plaso.db <image-or-mount>
psort.py -o l2tcsv -w artifacts/timeline/super.csv artifacts/timeline/plaso.db
# 过滤时间窗
psort.py -o l2tcsv -w artifacts/timeline/window.csv artifacts/timeline/plaso.db \
  "date > '2026-09-01 00:00:00' AND date < '2026-09-02 00:00:00'"
```

没有就**不要假装跑过**：用 `dfir_timeline` + 手工 CSV/JSONL；需要时在 `artifacts/` 下临时 venv
`python3 -m venv artifacts/timeline/venv && pip install plaso`，装完先跑 `psort.py --version`。
Plaso 产物是“超级时间线”，仍需用原始 locator 回查；不要直接引用它的推断顺序。

## 5. 时钟漂移

- 用有绝对时间的源做锚：PCAP 帧时间、EVTX 记录时间、NTP/日志启动时间。
- 估算偏移：同一事件在两个源的差值；取多个样本，写“约 +N 秒/分钟”，不要只用一个点。
- 漂移写进 notes：来源、样本数、偏移、方向；报告里说明“未修正/已按 +N 修正”。
- 虚拟机 `.vmem`/挂起恢复、时区改过、系统时间被改，都会造成漂移；与 `TimeZoneInformation`、
  `timestomp` 信号一起看。
- 不要为了“排顺”静默平移时间；先记录冲突，再决定是否修正。

## 6. 冲突检测（单列，不合并）

| 冲突 | 检查 |
|---|---|
| 同一文件 | `$SI` vs `$FN` 时间差 → 可能 timestomp |
| 同一登录 | EVTX 4624 vs auth.log vs `last` 不一致 → 时区/时钟/日志被删 |
| 同一连接 | 内存 `netscan` vs PCAP vs 防火墙日志 |
| 同一进程 | Prefetch 末次运行 vs Amcache vs BAM |
| 日志缺口 | Security.evtx 某段空白 + 1102 → 强信号 |

- 冲突不要强行排序；写成“冲突表”：事件、源 A 时间、源 B 时间、差值、解释、证据。
- 无法确定先后就写“顺序不可判定”，不要编一个看起来顺的故事。
- 负结论（“某时间没发生”）要有时间窗 + 来源覆盖。

## 7. 工具

- 火眼：`ges ls /case/` 里常有解析后的时间线/登录记录；`ges copy --dest` 后排序。
- 内存：MemProcFS 的 forensic 时间线视图。
- 手工：把各来源导成 CSV（时间、来源、事件、证据），用 Python/Excel 合并排序。
- Plaso/psort 见 §4；没有就用手工方案，不要等工具。

## 8. 常见坑

- 把“文件修改时间”当“事件发生时间”：下载/解压/复制都会改 mtime。
- 忘记时区：UTC 与 UTC+8 差 8 小时，答案直接错。
- 只看一条来源：关键结论至少两个独立来源。
- 时间线不是越全越好：与问题无关的事件会稀释注意力（本地模型尤其如此）。
- 混用秒/毫秒/微秒 epoch；先看 `typeof`/字段宽度。
- 把“超级时间线”的顺序当事实：它只是排序结果，冲突仍要单列。
