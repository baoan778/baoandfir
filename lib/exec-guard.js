/**
 * Execution vetting for `dfir_tools run`.
 *
 * Why this file exists: `run` used to hand the model's argv straight to
 * `wsl.exe`, and `dfir_tools` sits in the ADMIN set that skips the generic path
 * whitelist. Three separate holes followed from that one line:
 *
 *   1. `wsl -u root -- ...` ran as root inside the distro, which the Windows
 *      harness sandbox cannot see at all — a privilege escalation, not an
 *      analysis step.
 *   2. `wsl -- bash -c '...'` / `python -c` / `node -e` executed arbitrary
 *      inline code, so every Lite gate (question scope, evidence binding,
 *      answer gate) could be bypassed with one tool call.
 *   3. Nothing checked the paths inside argv, so a catalog CLI could read or
 *      write outside the registered evidence scope.
 *
 * The policy is deliberately narrow: `run` executes a *catalog* program — a
 * Windows CLI directly, a WSL CLI through `wsl.exe` — never a shell, never a
 * generic interpreter, never with a user/privilege flag, and only on paths the
 * case scope allows. Anything else belongs to the harness's own shell tools,
 * where the host sandbox and its approval policy apply.
 *
 * The returned program is always the catalog's absolute path, so a hijacked
 * PATH cannot substitute a different binary for the one the operator approved.
 */

const MAX_ARGS = 128;
const MAX_ARG_CHARS = 4096;
const MAX_TOTAL_CHARS = 65536;

/** Shells and language runtimes: the program *is* arbitrary code. */
const INTERPRETERS = new Set([
  'sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'csh', 'tcsh', 'fish', 'busybox',
  'python', 'python2', 'python3', 'perl', 'ruby', 'node', 'nodejs', 'php', 'lua', 'tclsh', 'wish',
  'pwsh', 'powershell', 'cmd', 'command', 'wsl',
  // Launchers: a fixed binary that executes whatever follows.
  'env', 'xargs', 'nohup', 'setsid', 'timeout', 'nice', 'stdbuf', 'script', 'watch',
  // Privilege escalation.
  'sudo', 'su', 'doas', 'pkexec', 'runuser',
]);

/** wsl.exe flags refused outright, with the reason shown to the caller. */
const WSL_DENIED = new Map([
  ['-u', '以 root 运行会绕过 Windows 侧全部沙箱与门禁；取证只用当前用户'],
  ['--user', '以 root 运行会绕过 Windows 侧全部沙箱与门禁；取证只用当前用户'],
  ['--system', '以 SYSTEM 运行会绕过 Windows 侧全部沙箱与门禁'],
  ['--mount', '挂载磁盘会改变主机状态；取证挂载一律走 dfir_mount 的只读路径'],
  ['--unmount', '卸载磁盘会中断其他取证步骤'],
  ['--import', '导入发行版会改变主机状态'],
  ['--export', '导出发行版不属于在办案件'],
  ['--install', '安装发行版会改变主机状态'],
  ['--update', '更新发行版会改变主机状态'],
  ['--manage', '托管开关会改变主机状态'],
  ['--set-default-user', '改变默认用户属于主机配置变更'],
  ['--set-version', '改变发行版版本属于主机配置变更'],
  ['--set-default', '改变默认发行版属于主机配置变更'],
  ['-d', '发行版由本机解析结果固定，避免切到 docker-desktop 等非取证环境'],
  ['--distribution', '发行版由本机解析结果固定，避免切到 docker-desktop 等非取证环境'],
]);

/** wsl.exe flags that consume the following token as a value. */
const WSL_VALUE_OPTS = new Set(
  ['-d', '--distribution', '--cd', '--shell-type', '-u', '--user', '--import', '--export', '--mount', '--unmount',
    '--set-default', '--set-version', '--set-default-user', '--manage'].filter((f) => !WSL_DENIED.has(f)),
);

const SCRIPT_EXT = /\.(?:bat|cmd|ps1|vbs|js|mjs|cjs|py|pl|rb|sh|jar)$/i;
/** Absolute paths in either dialect; also catches `--out=/mnt/e/x` and `"C:\a b\x"`. */
const PATHISH = /\/mnt\/[A-Za-z]\/[^\s"'|;<>]*|[A-Za-z]:[\\/][^\s"'|;<>]*/g;

/** `7z.exe` and `/usr/bin/7z` both answer to `7z`. */
export function binName(value) {
  const base = String(value ?? '').replaceAll('\\', '/').split('/').filter(Boolean).pop() || '';
  return base.toLowerCase().replace(/\.exe$/, '');
}

/** Every absolute-looking path embedded in one argv token. */
export function pathsIn(list) {
  const out = [];
  for (const raw of list) for (const match of String(raw ?? '').matchAll(PATHISH)) out.push(match[0]);
  return out;
}

/**
 * Split `wsl.exe` argv into (options, command). `commandIndex: -1` means the
 * shape is not understood; callers must refuse rather than guess.
 */
export function parseWslArgv(argv) {
  const list = argv.map((v) => String(v ?? ''));
  const opts = [];
  let index = 0;
  while (index < list.length) {
    const token = list[index];
    if (token === '--') return { opts, commandIndex: index + 1 };
    if (!token.startsWith('-')) return { opts, commandIndex: index };
    const flag = token.split('=')[0];
    // `-uroot` is the same escalation as `-u root`.
    if (WSL_DENIED.has(flag) || /^-u./.test(token) || /^--(?:user|import|export|mount|unmount|install|update|manage|set-[\w-]+)=/.test(token)) {
      return { opts: [...opts, token], commandIndex: -1, denied: WSL_DENIED.get(flag) || '该参数会提权或改变主机状态' };
    }
    opts.push(token);
    index += 1;
    if (WSL_VALUE_OPTS.has(token)) {
      if (index >= list.length) return { opts, commandIndex: -1 };
      opts.push(list[index]);
      index += 1;
    }
  }
  return { opts, commandIndex: -1 };
}

function vetShape(argv) {
  if (!Array.isArray(argv)) throw new Error('argv must be an array of strings');
  const list = argv.map((v) => {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    throw new Error('argv entries must be strings');
  });
  if (list.length > MAX_ARGS) throw new Error(`Too many argv entries (max ${MAX_ARGS})`);
  let total = 0;
  for (const value of list) {
    if (value.includes('\u0000')) throw new Error('argv entry contains a NUL byte');
    if (value.length > MAX_ARG_CHARS) throw new Error(`argv entry too long (max ${MAX_ARG_CHARS})`);
    total += value.length;
  }
  if (total > MAX_TOTAL_CHARS) throw new Error(`argv too large (max ${MAX_TOTAL_CHARS} characters)`);
  return list;
}

export function refuseInterpreter(name) {
  return INTERPRETERS.has(binName(name));
}

/**
 * Vet one `run` request.
 *
 * @param {object} input
 * @param {string} input.toolId                 catalog id (`sevenzip`, `wsl-tshark`, …) or the generic `wsl`
 * @param {string[]} input.argv                 model-supplied arguments (for `wsl`: program comes first)
 * @param {Array<{id: string, surface: string, path: string, present: boolean, mode: string}>} input.catalog
 * @param {string[]} [input.wslPrograms]        absolute WSL paths from the catalog (aliases otherwise)
 * @param {(path: string) => boolean} [input.isAllowedPath]
 * @returns {{surface: 'windows'|'wsl', program: string, args: string[], command: string, viaRun: boolean}}
 */
export function vetRun({ toolId = '', argv = [], catalog = [], wslPrograms = [], isAllowedPath } = {}) {
  const list = vetShape(argv);
  const entry = catalog.find((t) => t.id === toolId);
  const surface = entry?.surface === 'wsl' || String(toolId).startsWith('wsl-') ? 'wsl' : 'windows';
  let command = '';
  let args = list;

  if (toolId === 'wsl') {
    const parsed = parseWslArgv(list);
    if (parsed.denied) throw new Error(`wsl 参数被拒绝：${parsed.denied}。`);
    if (parsed.commandIndex < 0 || parsed.commandIndex >= list.length) {
      throw new Error('wsl 必须显式给出要执行的程序（不要开交互 shell）：例如 argv=["tshark","-r","evidence.pcap"]');
    }
    command = list[parsed.commandIndex];
    args = list.slice(parsed.commandIndex + 1);
    if (refuseInterpreter(command)) {
      throw new Error(`拒绝执行解释器/shell（${binName(command)}）：dfir_tools run 只跑本机已登记的工具。`);
    }
    const resolved = resolveWslProgram(command, catalog, wslPrograms);
    if (!resolved) {
      throw new Error(
        `WSL 程序未登记：${command}。先用 dfir_tools find <查询> 确认本机工具与路径；` +
          '只运行 resources/local-tools.catalog.json 中 present 的 WSL 工具。',
      );
    }
    if (isAllowedPath) vetPaths([resolved, ...args], isAllowedPath);
    return { surface: 'wsl', program: resolved, args, command, viaRun: true };
  }

  if (!entry) throw new Error(`Unknown catalog toolId: ${toolId || '(empty)'}`);
  if (entry.mode !== 'cli') throw new Error(`Tool ${toolId} is ${entry.mode}, not a CLI; run 只用于命令行工具`);
  if (entry.present === false) throw new Error(`Tool ${toolId} is not installed on this host (present:false); 不要拼猜测路径`);
  const program = String(entry.path || '');
  if (!program) throw new Error(`Tool ${toolId} has no resolved path on this host`);
  if (refuseInterpreter(program) || SCRIPT_EXT.test(program)) {
    throw new Error(`拒绝执行脚本/解释器（${program}）：run 只接受本机已登记的可执行 CLI。`);
  }
  command = binName(program);
  // Only the model-supplied arguments are scope-checked: `program` is the
  // catalog's own executable (outside the case by design).
  if (isAllowedPath) vetPaths(args, isAllowedPath);
  return { surface, program, args, command, viaRun: false };
}

function resolveWslProgram(command, catalog, wslPrograms) {
  const wanted = binName(command);
  const direct = catalog.find((t) => t.surface === 'wsl' && t.present !== false && String(t.path || '') && binName(t.path) === wanted);
  if (direct) return String(direct.path);
  const alias = (wslPrograms || []).find((p) => binName(p) === wanted);
  return alias ? String(alias) : '';
}

function vetPaths(list, isAllowedPath) {
  for (const path of pathsIn(list)) {
    if (!isAllowedPath(path)) throw new Error(`检材范围外路径已拒绝：${path}`);
  }
}
