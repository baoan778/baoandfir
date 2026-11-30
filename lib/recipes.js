/**
 * Verified command recipes, matched by question text and injected into the
 * per-step state. One per step, only when the current question matches.
 *
 * WHY (2026-11-30, case E01能力探测): Q2 spent ~12 of its 20 actions trying
 * regipy / hivexsh -c / reglookup syntax before landing the answer; the
 * answer was a directory name. The model does not lack tools, it lacks the
 * exact spelling that works on THIS host. One of the spellings it tried
 * (`hivexsh -c`) had been suggested by the monitor and is not supported by
 * the installed hivexsh at all — which is exactly why every entry below must
 * carry a `verifiedOn` record. `test/recipes-test.mjs` refuses to build a table
 * with an unverified or stale entry.
 *
 * `verifiedOn` = where and when the command was observed to succeed, and
 * which observation proves it. `cmd` uses `<OFF>`/`<E01>` style placeholders
 * the model fills in; the recipe never embeds a case path.
 */
export const RECIPES = [
  {
    id: 'capability',
    match: /具备|能力|环境.*(检测|是否)|是否安装|工具.*(齐全|可用|检测)|能不能/,
    title: '能力/环境探测',
    cmd: 'dfir_check 一次；需要逐个工具版本时 dfir_tools action=probe。两者一次出全部结果，不要用 shell 手搓探针。',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5', evidence: 'P1：13 个手搓探针才答出能力题，dfir_check/dfir_tools probe 全程未调用' },
  },

  {
    id: 'file-index',
    match: /文件(在|路径)|在哪|全盘|索引|desktop|下载目录/,
    title: '带路径的全盘索引',
    cmd: 'fls -r -p -o <OFF> "<E01>" > artifacts/fs/p<O>.tsv   # 必须 -p，否则只有文件名；fls 最后一个参数是 inode 不是路径',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / sleuthkit 4.11.1', evidence: '缺陷 9：无 -p 的 fls -r 建出 42 万行无路径索引，每题重走 inode；-p 版本 11:18 成功' },
  },

  {
    id: 'extract-inode',
    match: /取出|提取|\bicat\b|\binode\b|这个文件/,
    // 注意：不能裸写 `icat`——"Navicat" 里就含 icat，2026-11-30 回放时把 Navicat 题面错配到取文件模板。
    title: '按 inode 取文件',
    cmd: 'icat -o <OFF> "<E01>" <INODE> > artifacts/extracted/<name>   # 再 sha256sum / file 核对',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / sleuthkit 4.11.1', evidence: 'Q8/Q10/Q18：base.apk、两份 exe、history.log 均以此法取出并校验大小' },
  },

  {
    id: 'ewf-layout',
    match: /分区|扇区|文件系统|E01.*布局|mmls/i,
    title: 'E01 分区布局',
    cmd: 'ewfinfo "<E01>"; mmls "<E01>"   # 分区起始扇区即 TSK 的 -o 偏移（GPT：Basic data）',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / ewf-tools 20140807 / sleuthkit 4.11.1', evidence: 'P1：ewfinfo+mmls 直读 E01 成功，GPT 两个 Basic data 673792 / 167768064' },
  },

  {
    id: 'os-build',
    match: /版本号|内部版本|系统版本|补丁|UBR|CurrentBuild/,
    title: '系统内部版本号',
    cmd: 'grep -oE "10\.0\.[0-9]+\.[0-9]+" <索引> | sort -u   # WinSxS 组件目录名直接含 build.ubr；SOFTWARE hive 76MB，不要全量 dump',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5', evidence: 'Q2：WinSxS 目录名 amd64_microsoft-windows-os-kernel_…_10.0.18362.2274_… 即答案；此前 20 个动作两次全量 dump 未果' },
  },

  {
    id: 'mac-wmi',
    match: /网卡|MAC|物理地址/,
    title: '网卡 MAC（WMI 仓库）',
    cmd: 'icat -o <OFF> "<E01>" <OBJECTS.DATA inode> > /tmp/OBJECTS.DATA; strings -el /tmp/OBJECTS.DATA | grep -aoE "([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}" | sort -u   # 路径 Windows\\System32\\wbem\\Repository\\OBJECTS.DATA；注册表里只有 Ndi\\Params 模板，没有值',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5', evidence: 'Q1：27MB OBJECTS.DATA 全文件唯一命中 00:80:C7:8F:6C:96' },
  },

  {
    id: 'apk-meta',
    match: /apk|包名|加固|权限|应用名|版本名/i,
    title: 'APK 元数据（androguard）',
    cmd: 'python3 -c "from androguard.core.apk import APK;a=APK(\'<apk>\');print(a.get_package(),a.get_app_name(),a.get_androidversion_name());print(a.get_permissions())"   # 壳特征另查 lib/: libjiagu/libDexHelper/libshella/libnesec/libexec；androguard 4.1.4 已 pip --user 安装',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / androguard 4.1.4', evidence: 'Q13–Q15：一个 base.apk 出 3 题，get_package/get_app_name/get_permissions 均成功' },
  },

  {
    id: 'saz',
    match: /流量|抓包|pcap|saz|fiddler|请求|登录.*api|user-agent|手机型号|UA\b/i,
    title: 'Fiddler SAZ 流量包',
    cmd: 'python3 -c "import zipfile;z=zipfile.ZipFile(\'<saz>\');[print(n,z.read(n)[:200]) for n in z.namelist() if n.endswith(\'_c.txt\')][:5]"   # raw/NNNN_c.txt 请求、_s.txt 响应；响应体可能 gzip；手机抓包常是 .saz 不是 .pcap',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / Windows Python', evidence: 'Q4–Q7：dididi.saz 3207 会话，POST /App/Login/login 明文密码；全盘无 .pcap' },
  },

  {
    id: 'vmdk',
    match: /vmdk|虚拟磁盘|模拟器盘|夜神|雷电|nox|leidian/i,
    title: '模拟器虚拟磁盘',
    cmd: 'qemu-img info "<vmdk>"   # 虚拟容量可达 119–256 GiB；convert -O raw 只写 WSL 的 /tmp（ext4 稀疏），切勿写 /mnt/e',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / qemu-img', evidence: 'Q8：三盘 qemu-img info 成功；raw 在 /home 实占 41M/517M/336M' },
  },

  {
    id: 'pe',
    match: /函数地址|节表|reloc|PE|导入表|导出表/i,
    title: 'PE 头与函数地址（pefile）',
    cmd: 'python3 -c "import pefile;p=pefile.PE(\'<exe>\',fast_load=True);print([(s.Name,s.VirtualAddress) for s in p.sections]);p.parse_data_directories();print([(e.name,e.address) for e in p.DIRECTORY_ENTRY_EXPORT.symbols if e.name and b\'curl\' in e.name][:5])"',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / pefile', evidence: 'Q11/Q12：pefile 取导出表 curl_version_info RVA 0x393C0、.reloc VA 0x35B5000' },
  },

  {
    id: 'ntlm-crack',
    match: /开机密码|登录密码|口令|SAM|hash/i,
    title: 'Windows 账户口令（SAM）',
    cmd: 'john --format=NT --wordlist=<rockyou> --rules=best64 --pot=/tmp/j.pot --session=/tmp/j2 <hash.txt>; john --mask=\'?d?d?d?d?d?d?d?d\' --pot=/tmp/j.pot --session=/tmp/j3 <hash.txt>   # john 装在 /opt/john，不带 --pot/--session 会因无写权限失败',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / john 1.9.0-jumbo-1', evidence: 'Q3：不加 --pot/--session 时 chmod/fopen 被拒；加上后 rockyou 14.3M + 8 位数字 1 亿均正常跑完' },
  },

  {
    id: 'navicat',
    match: /navicat|数据库.*密码|root.*密码|连接密码/i,
    title: 'Navicat 连接口令',
    cmd: 'reglookup <NTUSER.DAT> | grep -i "PremiumSoft.*Pwd"   # HKCU\\Software\\PremiumSoft\\Navicat\\Servers\\<conn>\\Pwd；密文用 Navicat v1 算法（Blowfish-PCBC，key=SHA1(\'3DC5CA39\')，IV=E(0xFF*8)）解，不是 AES、不是 CFB',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / reglookup + pycryptodome', evidence: 'Q18：Pwd B2365DC9AFBC20032E48 以 PCBC 解出 (=3]Zwjt#W；官方向量 This is a test→0EA71F51… 命中；C833…→Ea1KMSRBnY2eB4pK' },
  },

  {
    id: 'hive-small',
    match: /注册表|hive|winlogon|run.*启动|最近打开/i,
    title: '注册表 hive 读取',
    cmd: 'reglookup "<hive>" | grep -i "<关键词>"   # 小 hive（NTUSER/SYSTEM 14MB）直接读；SOFTWARE 76MB 很慢，先想是否有更直接的落点；hivexsh 本机不支持 -c',
    verifiedOn: { at: '2026-11-30', host: 'WSL Ubuntu 22.04.5 / reglookup', evidence: 'Q18：reglookup NTUSER 成功列出 Servers 键值；Q2：SOFTWARE 全量 dump 73MB 未果；hivexsh -c 实测不支持' },
  },
];

/** Return the first recipe whose `match` hits the text, else null. */
export function pickRecipe(text) {
  const s = String(text ?? '');
  if (!s.trim()) return null;
  return RECIPES.find((r) => r.match.test(s)) || null;
}

/** Validate the table at build time. Throws with a precise reason. */
export function assertRecipesVerifiable(list = RECIPES) {
  const problems = [];
  for (const r of list) {
    if (!r.id || !r.title || !r.cmd) problems.push(`${r.id || '(no id)'}: missing id/title/cmd`);
    if (!(r.match instanceof RegExp)) problems.push(`${r.id}: match must be a RegExp`);
    if (!r.verifiedOn || !r.verifiedOn.at || !r.verifiedOn.host || !r.verifiedOn.evidence) problems.push(`${r.id}: verifiedOn needs at/host/evidence`);
    if (/^\d{4}-\d{2}/.test(r.verifiedOn?.at || '')) {
      const ageDays = (Date.now() - Date.parse(r.verifiedOn.at)) / 86400000;
      if (ageDays > 180) problems.push(`${r.id}: verifiedOn ${r.verifiedOn.at} is older than 180 days — re-verify or drop`);
    } else problems.push(`${r.id}: verifiedOn.at must be YYYY-MM-DD`);
    if (/hivexsh\s+-c\b/.test(r.cmd)) problems.push(`${r.id}: hivexsh -c is not supported on the reference host (measured 2026-11-30)`);
    if (/[A-Z]:\\|\/mnt\/[a-z]\/检材|cases\//i.test(r.cmd)) problems.push(`${r.id}: cmd must not embed a case path`);
  }
  if (problems.length) throw new Error(`recipes table is not verifiable:\n- ${problems.join('\n- ')}`);
  return true;
}
