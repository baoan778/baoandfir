---
name: dfir-binary-reverse
description: 恶意样本与二进制逆向的静态取证：PE 结构/加壳判定、反调试与加密 API 定位、Feistel/RC4/AES 算法识别、密钥与常量表取证、按题解密 Encrypted.* 文件；含"绝不运行样本"的边界与复现脚本要求。
whenToUse: 检材含 .exe/.dll/.sys/.so 样本、题目问反调试 API/勒索扩展名/加密算法/密钥/配置，或要求解密样本生成的密文文件时。
---

# 恶意代码与逆向

> **工具定位图例**：Pro 模式看 `dfir_check` 的 `tools`/`searched`/`skills`（需先 `dfir_open` 开案）；Lite 模式用 `dfir_tools find <query>`。两者同源，任一侧报 `present:false` 即为真实缺失，**不要拼猜测路径**去 spawn。
> 本机已登记：`yara` / `floss` / `upx` / `diec` / `radare2` / `pe-sieve` / `ghidra-headless`（Windows），`wsl-binwalk` / `wsl-python3`（WSL）。`ghidra-headless` 是 `.bat` 启动器，`dfir_tools run` 会拒跑，用 `find` 取路径后交宿主 shell。

## 0. 先立规矩：样本不动

- **不运行、不仿真启动、不双击**。加密器/勒索样本跑起来会改写宿主文件与注册表。
- 解包只落到案件目录（`work/binary/`），检材保持只读。
- 需要动态结论时，写清"未取得动态证据"，用静态证据 + 复现脚本替代，不要编运行时行为。

## 1. 定型：是什么、有没有壳

```bash
file sample.exe                       # 架构/位数/是否 .NET
python3 -c "import pefile,sys;pe=pefile.PE('sample.exe');print(hex(pe.FILE_HEADER.TimeDateStamp));[print(s.Name,hex(s.Misc_VirtualSize),hex(s.Characteristics)) for s in pe.sections]"
diec sample.exe                       # 编译器/加壳器（dfir_tools run diec）
upx -l sample.exe                     # 是否 UPX 壳（-d 脱壳到工作区副本）
```

- 节名异常（`UPX0/UPX1`、`.aspack`、乱码节）或节熵 > 7.2 → 先脱壳，否则导入表是假的。
- `.NET` 样本直接上 dnSpy/ILSpy 思路，别在汇编层耗时间。
- `TimeDateStamp`、节表、`.rsrc` 版本信息都是可作答的"属性类"答案。

## 2. 导入表 = 行为地图（最快出答案的一步）

按功能分组打印导入，比逐函数读汇编快一个量级：

```bash
python3 - <<'PY'
import pefile
pe = pefile.PE('sample.exe')
for e in pe.DIRECTORY_ENTRY_IMPORT:
    print(e.dll.decode())
    print('   ', ', '.join((i.name or b'').decode(errors='ignore') for i in e.imports))
PY
```

| 看到什么 | 说明什么 | 常见题 |
|---|---|---|
| `IsDebuggerPresent` / `CheckRemoteDebuggerPresent` / `NtQueryInformationProcess` / `OutputDebugString` | 反调试 | 问"反调试 API 名"→ 答函数名，注意 `NtQueryInformationProcess` 常配 `ProcessDebugPort` |
| `FindFirstFile` / `MoveFile` / `CreateFileW` | 遍历与改名 | 勒索扩展名（看改名的字符串拼接） |
| `CryptAcquireContext` / `CryptEncrypt` / 自实现轮函数 | 加密 | 算法/密钥来源 |
| `RegSetValue` / `CreateService` / `schtasks` | 持久化 | 自启动项路径 |
| `InternetOpen` / `WinHttpOpen` / `WSAStartup` | 外联 | C2 域名/IP（常在字符串或配置里） |

## 3. 字符串与常量：密钥往往就在这

```bash
floss sample.exe > strings.txt        # 含栈上/解码后的字符串，比 strings 全
strings -el sample.exe                # 宽字符单独一遍（中文路径、注册表键常是 UTF-16）
```

- 勒索扩展名、日志文件名、注册表键、User-Agent 通常是**明文或简单异或**，先 `strings` 再谈解密。
- 日志路径类答案要**逐字**抄（含反斜杠与大小写）。

## 4. 算法识别：按结构判，不按印象猜

| 特征 | 判为 |
|---|---|
| 256 字节常量表 + 两指针交换（KSA/PRGA 双循环） | RC4 |
| 64 字节常量 S 盒 + 9/11/13 轮循环 + `SubBytes/ShiftRows/MixColumns` | AES（看轮数定 128/192/256） |
| 明文分两半、多轮 `(L,R) -> (R, L xor F(R,K))` | Feistel（DES 的 16 轮、或自研轮数） |
| 常量 `0x9E3779B9` / `0x61C88647` | TEA/XTEA/XXTEA |
| 逐字节 `xor` 一个短 key 循环 | 简单异或（key 长度 = 循环长度） |

用 Ghidra headless 出反编译比手工读汇编快：

```bash
"<ghidra>/support/analyzeHeadless.bat" <projDir> proj -import sample.exe \
  -postScript DecompileFunction.java -deleteProject
```

或 `radare2 -A -q -c 'afl; pdf @ main' sample.exe`。

## 5. 密钥/配置的取证与复现

1. 找到密钥常量或派生逻辑（常见：硬编码 + 机器名/时间戳做拼接）。
2. **写成独立脚本**在 `work/binary/` 复算，输入用题目给的密文文件（如 `Encrypted.enc.exe`）。
3. 脚本、输入 hash、输出 hash 一起进 artifacts，答案的 `basis` 里写"脚本路径 + 密钥字节 + 输入输出 hash"。

```bash
python3 decrypt.py Encrypted.enc.exe out.bin   # 复现脚本，不调用样本本体
```

- 题目要求"解密后的文件"时，先确认输出是否还是 PE（说明解的是外层），再定是否要二次解密。
- `Encrypted.enc.exe` 这类命名常暗示"被加密的原程序"，解密后可能是合法程序，也可能是下一层载荷。

## 6. 必查项清单

- 样本 SHA-256 + 来源路径（`dfir_check` 的 evidence 表）
- 架构 / 编译器 / 是否加壳（脱壳前后各一份 hash）
- 关键 API 名 + 所在 DLL + 调用点 RVA
- 常量表/密钥/IV 的**字节内容与文件偏移**
- 复现脚本路径与输入输出 hash
- 答案格式（大小写、分隔符、是否带 `0x`）

## 7. 卡住时

- 导入表被抹 → 找 `GetProcAddress`/`LoadLibrary` 的动态解析表，字符串里有 API 名。
- 反编译太乱 → 先看 `main` 的调用图（`afl` / Ghidra 的 Function Graph），按行为分块读，不要通读。
- 算法认不出 → 用已知明文攻击：拿一段可预测明文（如文件头 `MZ`、全零块）喂进去看输出规律。
- 时间不够 → 只答"可静态确定"的题（API 名、扩展名、路径、常量），把"需要动态"的标 blocked。
