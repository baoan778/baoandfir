---
name: dfir-database-app
description: 数据库与应用数据取证：SQLite（WAL/shm、freelist、.recover）、SQLCipher 加密库、MySQL ibd/frm/binlog、浏览器数据库与火眼 /case/ 导出；含 ges copy --dest 正确参数。
whenToUse: 检材含 .db/.sqlite/.ibd/.frm、浏览器数据、微信/QQ 数据，或题目要求“还原交易/聊天/账号记录”时。
---

# 数据库与应用数据

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源（都来自 `lib/tool-paths.js` 的解析器与 `resources/local-tools.catalog.json`），任一侧报 `present:false` 即为真实缺失，不要拼猜测路径去 spawn。

## 0. 优先用工具（SQLite）

```
dfir_sqlite({ path: "app.db", action: "info" })
dfir_sqlite({ path: "app.db", action: "tables" })
dfir_sqlite({ path: "app.db", action: "schema", table: "messages" })
dfir_sqlite({ path: "app.db", action: "query", sql: "select * from messages order by sent_at limit 20" })
```

工具只有 `info/tables/schema/query` 四个 action，只读打开（SELECT/WITH/PRAGMA）。
完整结果写 `artifacts/sqlite/`，只回摘要；`info` 会提示 `-wal` 是否存在。
加密库（SQLCipher）工具打不开，走 §2；MySQL 走 §3。

## 1. 先复制，再分析

SQLite 运行时会有 `-wal` / `-shm`；只复制 `.db` 会丢最近写入。

```powershell
# 火眼案件：复制参数是 --dest，不是 -o
$GES = '<dfir_check 报的 ges 路径>'   # 未装火眼则跳过本段，按本地复制流程走
& $GES copy /evidence_mounts/eid-1/path/app.db --dest artifacts/db/
& $GES copy /evidence_mounts/eid-1/path/app.db-wal --dest artifacts/db/

# 本地复制整组
Copy-Item app.db,app.db-wal,app.db-shm artifacts/db/ -ErrorAction SilentlyContinue
```

- `/case/`、`/evidence_mounts/` 是虚拟路径，只能用 `ges` 读；`ges copy` 的复制目标是 `--dest`。
- 复制后只在副本上查询；原库可能被应用占用或继续写入。

## 2. SQLite / SQLCipher

**优先用 `dfir_sqlite`**（`node:sqlite`，只读，WAL/shm 整组处理）；需要 shell 时再选外部 CLI。
Windows 侧 `sqlite3.exe` 不一定装，**WSL 侧一定有**（`/usr/bin/sqlite3`，`dfir_check` 会报）：

```powershell
$D = (wsl -l -q | Select-Object -First 1).Trim()
wsl -d $D -- sqlite3 /mnt/c/<case>/artifacts/db/app.db ".tables"
wsl -d $D -- sqlite3 /mnt/c/<case>/artifacts/db/app.db ".schema messages"
wsl -d $D -- sqlite3 /mnt/c/<case>/artifacts/db/app.db "select * from messages order by timestamp desc limit 20;"
```

- 加密库：头部不是 `SQLite format 3`、`node:sqlite` 打不开时，用 SQLCipher CLI：

Windows 侧 SQLCipher CLI 通常**没有**（`dfir_tools find 'sqlcipher'` → `present:false`），用 WSL 的 `/usr/bin/sqlcipher`：

```powershell
wsl -d $D -- sqlcipher /mnt/c/<case>/artifacts/db/app.db
```

```text
PRAGMA key = "x'<64位hex密钥>'";
.tables
SELECT count(*) FROM <table>;
```

- 图形化验证：DB Browser for SQLCipher（装了才有，不要假定路径）。
- 时间字段先 `select typeof(ts), ts limit 5`：Unix 秒/毫秒、Windows FILETIME、字符串都可能。
- 删除记录：`PRAGMA freelist_count`、未分配页；`.recover` 救删除行：

```powershell
& $SQLITE artifacts/db/app.db ".recover" | & $SQLITE artifacts/db/recovered.db
```

  恢复结果标“恢复值”，不冒充当前数据；先复制再 `.recover`。
- WAL：不要对原件跑 `wal_checkpoint`（会写盘）；在副本上让 SQLite 自动应用，或用
  `sqlite3` 打开副本后查 `PRAGMA journal_mode`。WAL 帧/`-shm` 也是证据，保留原件。

## 3. MySQL

- 数据目录：`/var/lib/mysql/<db>/`，`.ibd`（InnoDB 表空间）、`.frm`（旧版结构）、`db.opt`。
- MySQL 8：`ibd2sdi table.ibd` 可提取表结构/字典信息。
- 最稳：复制整个数据目录到 `artifacts/`，用同版本 MySQL 容器挂载只读副本，再查询。
- `binlog`（`mysql-bin.*`）能还原增删改；`mysqlbinlog` 解析，给 position。
- 被加密/损坏的表：先记录现象，不要反复 `innodb_force_recovery` 写坏副本。

## 4. 浏览器数据

- Chrome/Edge：`History`、`Login Data`、`Web Data`、`Cookies`、`Bookmarks`（SQLite/JSON）。
- Firefox：`places.sqlite`、`formhistory.sqlite`、`logins.json`、`key4.db`。
- 先复制整组（含 `-wal`/`-shm`）；`Login Data` 里的密码是加密的，需 DPAPI/主密钥。
- 时间字段：Chrome 是 1601 epoch 微秒；Firefox 是 Unix 微秒；先 `typeof` 再看。

## 5. 火眼 `/case/` 数据

- 火眼已解析的记录在 `/case/` 下，如 `聊天记录/`、`交易记录/`、`图片分类/`、`实体分类/`。
- 用 `ges read` 看 CSV/TXT；需要 pandas 时 `ges copy --dest artifacts/`。
- 引用记录用 `ges read` 顶部基址 + 行号，不要手拼。

## 6. 常见坑

- 直接对原库执行 SQL：会改 `-wal`，破坏证据；只在副本上操作。
- `ges copy` 的输出参数是 `--dest`；不要把 `-o` 当输出参数。
- 时间单位混用：秒/毫秒/微秒差 1000 倍，答案差之千里。
- 字符集：UTF-8/GBK/UTF-16；乱码先判断编码，不要当“加密”。
- 多账号/多设备：先按账号/设备分组，再回答“属于谁”。
- 只看到一条记录就下结论：交易/聊天类题目常要求汇总（笔数、总额、时间范围）。
- 把“删除恢复值”当“当前数据”：分开写，标 confidence。
