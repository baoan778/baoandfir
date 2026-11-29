/** Bounded archive recovery: a supplied key always precedes cracking. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { hashFile } from './case-store.js';
import { atomicJson, readJson } from './checkpoint-v4.js';
import { resolveSevenZip, resolveJohn, resolveJohnExtractor } from './tool-paths.js';
import { runWslScript, shQuote, toWslPath } from './wsl.js';
const runP = promisify(execFile);
async function run(executable, argv, { signal, cwd, timeoutMs = 120000 } = {}) {
  try {
    const actual = /7z\.exe$/i.test(executable) ? [argv[0], '-sccUTF-8', ...argv.slice(1)] : argv;
    const r = await runP(executable, actual, { signal, cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return { ok: true, code: 0, stdout: r.stdout, stderr: r.stderr, timedOut: false };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { ok: false, code: typeof e.code === 'number' ? e.code : null, stdout: String(e.stdout || ''), stderr: String(e.stderr || e.message), timedOut: Boolean(e.killed) || e.code === 'ETIMEDOUT' };
  }
}
export function validateArchiveListing(text, archivePath) {
  const lines = String(text).split(/\r?\n/), marker = lines.findIndex(line => /^-{10,}$/.test(line.trim()));
  const members = marker >= 0 ? lines.slice(marker + 1) : lines;
  const paths = members.filter(line => line.startsWith('Path = ')).map(line => line.slice(7));
  for (const p of paths) {
    if (p === archivePath || p === basename(archivePath)) continue;
    if (/^(?:[a-z]:|[\\/])/i.test(p) || p.replaceAll('\\', '/').split('/').includes('..')) throw new Error('Archive contains an unsafe member path');
  }
  if (/^(?:Symbolic Link|Hard Link) = /m.test(text)) throw new Error('Archive link members require separate manual review');
  return paths.length;
}
export function extractFiveDigitPassword(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const match = /:([0-9]{5})(?::|$)/.exec(line); if (match) return match[1];
  }
  return null;
}
export function registerArchiveTool({ register, entryOf, requireBound, workspaceOf, allowed, audit }) {
  register(defineTool({ name: 'dfir_archive', description: '本案压缩包/加密容器：inspect 查看；unlock 用已知密码验证并立即解压；digits5 仅枚举已知恰好五位纯数字；vc-open/vc-close 用已知密码只读打开 VeraCrypt/TrueCrypt 卷（可 hidden=true）。传 password 时永远先解密，成功后禁止重复爆破；超时不等于穷尽。',
    parameters: { action: { type: 'string', enum: ['inspect', 'unlock', 'digits5', 'vc-open', 'vc-close'] }, path: { type: 'string', required: true }, password: { type: 'string' }, hidden: { type: 'boolean', description: 'vc-open：按隐藏卷打开（--tcrypt-hidden）' },
      evidenceRefs: { type: 'array', items: { type: 'string' }, required: true }, timeoutMs: { type: 'number' }, caseDir: { type: 'string' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    async execute(args, exec) {
      const entry = entryOf(exec), base = workspaceOf(null, exec), dir = requireBound(entry, args.caseDir, base), archive = resolve(base, args.path);
      if (!allowed(entry, archive)) throw new Error('Archive is outside this case evidence scope');
      const action = args.action || 'inspect', timeoutMs = Math.max(1000, Math.min(600000, Number(args.timeoutMs) || 120000));
      // VeraCrypt/TrueCrypt containers are not archives: 7-Zip cannot open them and
      // the case password is usually already known. cryptsetup's tcrypt mode (with
      // --veracrypt) opens them read-only; the mount point stays inside the case so
      // Windows-side tools can read the contents too.
      if (action === 'vc-open' || action === 'vc-close') {
        const tag = 'vc-' + createHash('sha1').update(String(archive)).digest('hex').slice(0, 10);
        const mapper = tag.replace(/-/g, '_');
        const mountDir = join(dir, 'artifacts', 'vc', tag);
        await mkdir(mountDir, { recursive: true });
        if (action === 'vc-close') {
          const r = await runWslScript([
            `umount ${shQuote(toWslPath(mountDir))} 2>/dev/null`,
            `cryptsetup close ${mapper} 2>/dev/null`,
            `true`,
          ], { timeoutMs: 60000, signal: exec.signal, asRoot: true });
          await audit(entry, { tool: 'dfir_archive', action: 'vc-close', path: archive });
          return { ok: true, closed: mapper, mountPoint: mountDir, output: String(r.stdout || '') };
        }
        const password = args.password;
        if (!password) throw new Error('vc-open requires the known password; do not guess here');
        const hidden = args.hidden === true ? '--tcrypt-hidden' : '';
        const r = await runWslScript([
          `set +e`,
          `out=$(printf '%s' ${shQuote(String(password))} | cryptsetup open --type tcrypt --veracrypt ${hidden} --key-file=- ${shQuote(toWslPath(archive))} ${mapper} 2>&1); rc=$?`,
          `echo "RC=$rc"`,
          `if [ "$rc" = "0" ]; then mount -o ro /dev/mapper/${mapper} ${shQuote(toWslPath(mountDir))}; echo "MOUNT_RC=$?"; ls -la ${shQuote(toWslPath(mountDir))} 2>/dev/null | head -30; fi`,
          `echo "$out" | head -3`,
          `true`,
        ], { timeoutMs: Math.max(30000, timeoutMs), signal: exec.signal, asRoot: true });
        const stdout = String(r.stdout || '');
        const rc = Number((/^RC=(\d+)/m.exec(stdout) || [])[1] ?? 1);
        const mountRc = Number((/^MOUNT_RC=(\d+)/m.exec(stdout) || [])[1] ?? 1);
        await audit(entry, { tool: 'dfir_archive', action: 'vc-open', path: archive, hidden: Boolean(hidden), ok: rc === 0 });
        return {
          ok: rc === 0 && mountRc === 0,
          mapper,
          mountPoint: mountDir,
          hidden: Boolean(hidden),
          rc,
          mountRc,
          output: stdout.slice(0, 3000),
          next: rc !== 0
            ? '密码不对或不是 VeraCrypt/TrueCrypt 卷（也可能是隐藏卷：加 hidden=true 再试）。不要在这里爆破。'
            : '内容已只读挂载；用 dfir_source action=query/read 或 dfir_tools 读 mountPoint。用完 vc-close。',
        };
      }
      const seven = resolveSevenZip(); if (!seven) throw new Error('7-Zip not found: set A7Z (or SEVEN_ZIP_HOME) to 7z.exe, or install 7-Zip in Program Files.');
      const identity = await hashFile(archive, exec.signal), outDir = join(dir, 'artifacts', 'archive', identity.slice(0, 20));
      await mkdir(outDir, { recursive: true });
      const receiptPath = join(outDir, 'receipt.json'), prior = await readJson(receiptPath);
      let password = args.password;
      if (password !== undefined && !String(password).length) throw new Error('Empty password is ambiguous; use inspect for an unencrypted archive');
      if (password === undefined && prior?.sha256 === identity && prior.ok && prior.status === 'extracted' && prior.extracted && existsSync(prior.extracted) && (await readdir(prior.extracted)).length) return { ...prior, receiptPath, cached: true, next: '已验证解压结果，直接读取输出；不再爆破。' };
      if (action === 'inspect' && password === undefined) {
        const r = await run(seven, ['l', '-slt', '-p__DSH_NO_INTERACTIVE_PROMPT__', '-bd', archive], { signal: exec.signal, cwd: outDir, timeoutMs });
        await writeFile(join(outDir, 'listing.txt'), r.stdout + '\n' + r.stderr, 'utf8');
        return { ok: r.ok, artifactPath: join(outDir, 'listing.txt'), output: r.stdout.slice(0, 2000), truncated: r.stdout.length > 2000, next: '已知密钥用 unlock；恰好五位数字可用 digits5。' };
      }
      if (password === undefined && action === 'unlock') throw new Error('unlock requires password; do not replace a known-key task with cracking');
      if (password === undefined) {
        if (action !== 'digits5') throw new Error('Unsupported archive action');
        const extension = archive.toLowerCase().endsWith('.zip') ? 'zip' : archive.toLowerCase().endsWith('.rar') ? 'rar' : '';
        if (!extension) return { ok: false, status: 'unsupported_extractor', candidateCount: 100000, next: '7z 等格式请用 Hashcat/John 对应提取器或 Passware；不得声称已穷尽。' };
        const extractor = resolveJohnExtractor(extension), john = resolveJohn(), hashPath = join(outDir, 'archive.hash'), pot = join(outDir, 'john.pot');
        if (!john) return { ok: false, status: 'john_missing', candidateCount: 100000, next: 'John 未安装：设置 JOHN_HOME 指向 john.exe 所在目录，或安装 John the Ripper jumbo。禁止声称五位数字集合已排除。' };
        if (!extractor) return { ok: false, status: 'extractor_missing', candidateCount: 100000, next: `缺少 ${extension}2john 提取器：设置 JOHN_EXTRACTOR_DIR 或使用 Passware/其他提取器；禁止盲换 hash mode。` };
        const extracted = await run(extractor, [archive], { cwd: outDir, signal: exec.signal, timeoutMs });
        if (!extracted.ok || !extracted.stdout.includes('$')) return { ok: false, status: 'hash_extraction_failed', error: extracted.stderr.slice(0, 1600), next: '核对格式/加密类型，换 Passware 或正确提取器，禁止盲换 hash mode。' };
        await writeFile(hashPath, extracted.stdout, 'utf8');
        const session = join(outDir, 'digits5');
        const crackArgs = existsSync(session + '.rec') ? [`--restore=${session}`] : ['--mask=?d?d?d?d?d', `--session=${session}`, `--pot=${pot}`, hashPath];
        const crack = await run(john, crackArgs, { cwd: outDir, signal: exec.signal, timeoutMs });
        await writeFile(join(outDir, 'john.log'), crack.stdout + '\n' + crack.stderr, 'utf8');
        const show = await run(john, ['--show', `--pot=${pot}`, hashPath], { cwd: outDir, signal: exec.signal, timeoutMs: 10000 });
        password = extractFiveDigitPassword(show.stdout);
        if (password === null) {
          const exhausted = crack.ok && !crack.timedOut && /Session completed/.test(crack.stderr + crack.stdout);
          const result = { ok: false, sha256: identity, status: crack.timedOut ? 'timeout' : exhausted ? 'exhausted' : 'tool_error_or_incomplete', candidateCount: 100000,
            artifactPath: join(outDir, 'john.log'), error: crack.stderr.slice(-1200), next: '仅 exhausted 且格式正确才能排除此五位数字集合；超时可恢复同一 session，不能声称密码不存在。' };
          await atomicJson(receiptPath, result); return result;
        }
      }
      // A supplied/recovered candidate is always tested against this exact archive and then extracted.
      const test = await run(seven, ['t', `-p${password}`, '-bd', '-y', archive], { cwd: outDir, signal: exec.signal, timeoutMs });
      if (!test.ok) {
        await writeFile(join(outDir, 'password-test.txt'), test.stdout + '\n' + test.stderr, 'utf8');
        return { ok: false, status: test.timedOut ? 'verification_timeout' : 'password_verification_failed', artifactPath: join(outDir, 'password-test.txt'), next: '该候选未通过完整测试；检查对象/编码/格式，保留失败，不自动启动新爆破。' };
      }
      const listing = await run(seven, ['l', '-slt', `-p${password}`, '-bd', archive], { cwd: outDir, signal: exec.signal, timeoutMs });
      if (!listing.ok) throw new Error('Could not enumerate decrypted archive members');
      validateArchiveListing(listing.stdout, archive);
      const destination = join(outDir, `extracted-${randomUUID().slice(0, 8)}`); await mkdir(destination);
      const extract = await run(seven, ['x', archive, `-p${password}`, `-o${destination}`, '-bd', '-y'], { cwd: outDir, signal: exec.signal, timeoutMs });
      await writeFile(join(outDir, 'extraction.txt'), extract.stdout + '\n' + extract.stderr, 'utf8');
      const files = await readdir(destination);
      const result = { ok: extract.ok && files.length > 0, target:archive, sha256: identity, verified: true, receiptPath, verificationMethod:'7z t exact archive then 7z x', status: extract.ok && files.length ? 'extracted' : 'extraction_failed_or_empty',
        extracted: destination, files: files.slice(0, 30), password: String(password), passwordSource: args.password !== undefined ? 'supplied' : 'digits5', candidateCount: args.password !== undefined ? 1 : 100000, artifactPath: join(outDir, 'extraction.txt') };
      // The receipt stores only a key digest. Cleartext from John stays in this case's pot, never global Wiki.
      await atomicJson(receiptPath, { ...result, password: undefined, passwordDigest: createHash('sha256').update(String(password)).digest('hex') });
      await audit(entry, { tool: 'dfir_archive', evidenceRefs: args.evidenceRefs, sha256: identity, status: result.status, extracted: destination });
      return result;
    } }));
}
