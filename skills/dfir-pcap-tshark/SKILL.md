---
name: dfir-pcap-tshark
description: 流量取证：tshark 会话统计、HTTP/DNS 导出、TCP 流追踪、文件还原、TLS 元数据、C2 判据与对象哈希；配合 dfir_search 跨 GES/WSL/raw 搜索。
whenToUse: 检材是 PCAP，或题目涉及“流量分析/木马通信/WebShell 上传/数据外传”时。
---

# 流量取证（tshark）

## 0. 优先用工具（本地模型友好）

```
dfir_pcap({ pcap, action: "summary" })
dfir_pcap({ pcap, action: "http", limit: 30 })
dfir_pcap({ pcap, action: "dns", limit: 30 })
dfir_pcap({ pcap, action: "flows", limit: 30 })
dfir_pcap({ pcap, action: "stream", streamIndex: 0 })
dfir_pcap({ pcap, action: "extract" })
```

工具把完整输出写到 `<case>/artifacts/pcap/<时间>-<action>/`，只回短摘要。
工具覆盖不到的自定义过滤、TLS 字段、端到端脚本，用下面的原生命令。

## 1. 先看规模

```powershell
capinfos capture.pcap
tshark -r capture.pcap -q -z io,phs
tshark -r capture.pcap -q -z conv,tcp
tshark -r capture.pcap -q -z endpoints,ip
```

大包先按时间/协议过滤，不要一上来全量导出：

```powershell
tshark -r capture.pcap -Y "http.request" -T fields `
  -e frame.number -e frame.time -e ip.src -e ip.dst -e http.host -e http.request.uri
```

## 2. 常用导出

```powershell
# HTTP 对象（含上传文件）
tshark -r capture.pcap --export-objects http,artifacts/http

# DNS 查询 + answer
tshark -r capture.pcap -Y dns -T fields `
  -e frame.time -e dns.qry.name -e dns.a | Sort-Object -Unique

# 追踪某条 TCP 流
tshark -r capture.pcap -q -z follow,tcp,ascii,0

# TLS 元数据（无解密也要给 SNI/证书）
tshark -r capture.pcap -Y "tls.handshake.extensions_server_name" `
  -T fields -e frame.time -e ip.src -e tls.handshake.extensions_server_name
tshark -r capture.pcap -Y "tls.handshake.type==11" `
  -T fields -e frame.number -e x509sat.printableString
```

- 导出的对象逐个算 hash：
  `Get-ChildItem artifacts/http -File | Get-FileHash -Algorithm SHA256`；
  再 `file` 判类型，别凭扩展名。
- `dfir_search` 可跨 GES/WSL/raw 搜索：GS 先查索引状态，WSL 用 `rg`，raw 用
  `grep -aob`/`strings -t d`；零命中返回覆盖边界，不写“不存在”。

## 3. WebShell 流量

1. `http.request.method == "POST"` 找上传/命令执行请求。
2. 看 URI（`cache.php`、`uploadfile`）与 body 长度。
3. 追踪流：`follow,tcp,ascii,<n>`。
4. body 可能是 base64 + AES/RSA；密钥常在 URL 参数（如 32 位 hex 的 `ver`）或 Cookie。
5. 解密后把命令与输出写进 `dfir_note`，答案引用 `frame.number`。

## 4. 挖矿 / C2 判据

C2 不能只凭“看起来像”，至少给两类证据：

- **周期性**：固定间隔（如 60s/jitter），`frame.time` 差值序列；不是“连续很多包”。
- **包大小/方向**：请求小、响应小且稳定；下载/上传阶段才有大包。
- **心跳 URI/头**：固定 URI、固定 User-Agent、Cookie 字段；结合 DNS/TLS SNI。
- **DNS**：长随机子域、TXT 记录、固定 NS；`tshark -Y dns` 看 qname/answer。
- **矿池**：`stratum`、钱包地址；`tcp contains "stratum"`。

```powershell
tshark -r capture.pcap -Y "ip.addr==<c2>" -T fields `
  -e frame.time -e tcp.len -e ip.src -e ip.dst -e tcp.flags
```

## 5. 与主机交叉

- 流量里的 IP/域名 → 回内存 `netscan`、磁盘浏览器历史、DNS 缓存。
- 导出的文件 → 算哈希、`file` 判类型、查 VT/沙箱（谨慎，比赛环境可能断网）。
- 主机日志时间与 PCAP 时间戳可能有时钟偏移；对齐前先确认，偏移写进 notes。

## 6. 常见坑

- `tshark` 默认按接口抓包；离线必须 `-r`。
- HTTP 对象导出会漏 chunked/gzip；必要时 `follow` 手工拼，或 `--export-objects` 后再解压。
- TLS 没有私钥就只能看元数据；不要在证书/SAN 上过度推断“一定是某组织”。
- 时间：PCAP 时间戳可能是 UTC，主机日志是本地时区；对齐前先确认。
- 大文件先 `-Y` 过滤再导出，避免磁盘被撑爆。
- 抓包截断/TCP 重组不完整时，导出对象可能残缺；标 `partial`，别当完整文件。
- 扫描器噪音不是入侵：区分“扫到了”和“利用了”，后者要有请求/响应/落地证据。
