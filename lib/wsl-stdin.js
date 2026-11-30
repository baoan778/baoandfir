/**
 * Harden the "here-string piped into WSL" pattern.
 *
 * WHY (measured 2026-11-30, case E01能力探测): the model writes
 *
 *     $s = @'
 *     set +e
 *     fls -o 673792 /mnt/d/检材/PC.E01 > out.tsv
 *     '@ -replace "`r",""
 *     $s | wsl -e bash -s 2>&1
 *
 * and bash then sees a UTF-8 BOM glued to the first token
 * (`bash: line 1: ﻿set: command not found`) or a trailing CR on the redirect
 * target (`'out.tsv'$'\r': No such file`). The command still reports success, so
 * the model believes it ran. Measured ~20 times in one session.
 *
 * THE ROOT CAUSE IS NOT $OutputEncoding — that was a wrong first theory, twice.
 * Measured on this host (PS 5.1.26100, active console code page 65001):
 *
 *   encoder set to …                       bytes on the child's stdin
 *   default (unset)                        EF BB BF + "echo hi\r\n"
 *   (New-Object Text.UTF8Encoding $false)  EF BB BF + "echo hi\r\n"   ← still a BOM
 *   [Text.Encoding]::UTF8                  EF BB BF EF BB BF + …      ← two BOMs
 *   [Text.Encoding]::ASCII                 EF BB BF + "echo hi\r\n"   ← even ASCII!
 *
 *   cmd /c "… | python …"                  "hi\r\n"                   ← no BOM
 *   chcp 936, then pipe                    "echo hi\r\n"              ← no BOM
 *
 * i.e. Windows PowerShell 5.1 prepends EF BB BF to a native command's stdin
 * whenever the console code page is 65001 (UTF-8) — the active code page here —
 * regardless of `$OutputEncoding`. Swapping encoders only turns two BOMs into
 * one; it cannot remove the last one. Setting the code page to 936 does remove
 * it, but would then encode the Chinese paths in every script as GBK, and it
 * relies on a per-console setting the host may not have. So we strip the BOM
 * (and a trailing CR) at the *bash* side, where the bytes actually land, using
 * only bash builtins + sed and no double quotes — so the injected text survives
 * PowerShell's native-argument quoting (a double-quoted snippet is mangled:
 * `"$l"` reaches bash as `\"$l\"`).
 *
 * The strip is expressed with bash ANSI-C quoting (`$'…'`) so `\xef\xbb\xbf`
 * and `\r` are expanded by bash *before* sed runs — this works with both GNU sed
 * (WSL/Ubuntu) and the reduced WinuxCmd sed found on some Windows hosts.
 *
 * Verification: `test/wsl-stdin-guard-test.mjs` runs the injected snippet
 * against a real `bash` with a BOM+CRLF script and asserts it executes, and (on
 * Windows) reproduces the PowerShell pipe end-to-end.
 */

/** bash-side normaliser injected in front of the stdin-script consumer. */
export const BOM_CR_STRIP = "sed -e $'s/^\\xef\\xbb\\xbf//' -e $'s/\\r$//' | bash -s";

/**
 * Rewrite `… | wsl … bash -s` so the bash that reads the script strips a
 * leading UTF-8 BOM and trailing CR from each line first. Only touches commands
 * that pipe a here-string into a `bash -s` (stdin-script) consumer; a
 * `bash -lc '…'` call takes its command as an argument and is left alone.
 */
export function hardenWslStdin(command) {
  const cmd = String(command ?? '');
  if (!/@'\s*\r?\n/.test(cmd)) return cmd;            // no here-string: nothing to protect
  if (!/\|\s*wsl(?:\.exe)?\b/i.test(cmd)) return cmd; // not feeding wsl: leave it alone
  if (cmd.includes('s/^\\xef\\xbb\\xbf')) return cmd; // already hardened: idempotent

  // Escape single quotes the PowerShell way (double them), then wrap in single
  // quotes; the snippet deliberately contains no double quotes.
  const psSafe = BOM_CR_STRIP.replace(/'/g, "''");
  return cmd.replace(
    /(\|\s*wsl(?:\.exe)?\b[^\n|]*?\bbash)\s+-s\b/gi,
    (_m, head) => `${head} -c '${psSafe}'`,
  );
}

/**
 * Repair text that was UTF-16LE but decoded byte-wise (Latin-1).
 *
 * `wsl -l -v` / `wsl --list` write UTF-16LE. When the shell decodes that with
 * the console code page, every ASCII character arrives followed by U+0000
 * (`" \x00 \x00N\x00A\x00M\x00E\x00"`). On 2026-11-30 the model read that as
 * "WSL 不可用" and nearly abandoned the only environment that had the tools.
 *
 * Only fires on a clearly interleaved pattern (many NULs, nearly all at odd
 * indices). Ordinary text with a stray NUL is left alone, and anything that is
 * already correct is returned unchanged — so this is safe to run on every
 * shell result.
 */
export function deNulUtf16(text) {
  const s = String(text ?? '');
  const nul = (s.match(/\u0000/g) || []).length;
  if (!nul || nul < Math.max(4, s.length * 0.15)) return s;
  let odd = 0, even = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 0) (i % 2 ? odd++ : even++);
  if (odd < even * 4) return s; // not the interleaved shape → do not guess
  return s.replace(/\u0000/g, '');
}
