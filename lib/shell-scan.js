// Strip shell heredoc / PowerShell here-string BODIES so that a script being
// written into the case (its *content*) is not mistaken for paths the current
// command executes. The bodies are file content for a later execution — the
// separate run of that script is what must pass the guard, not the write.
//
// Incident 2026-11-29 (#10): `cat > artifacts/tools/a21.py <<'PY' … PY` was
// rejected wholesale because a path inside the script body tripped the
// "unregistered absolute path" scan, so the file never got created and the
// next `python a21.py` failed with "file not found". The `write` tool worked
// only because it is not a shell command.

/** POSIX: `<<TAG` … newline `TAG` (also `<<-TAG`). Keep the `<<TAG …` header
 *  line (so any `> target` on it is still scanned), drop body + terminator. */
const POSIX_HEREDOC = /(<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2[^\n]*)\r?\n[\s\S]*?\r?\n[ \t]*\3[ \t]*(?=\r?\n|$)/g;
/** PowerShell here-string: `@'` … newline `'@` (and the double-quoted variant). */
const PS_HERESTRING = /(@(['"])\r?\n)[\s\S]*?\r?\n\2@/g;

export function stripScriptBodies(text) {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  let out = text.replace(POSIX_HEREDOC, (_m, head) => `${head}\n`);
  out = out.replace(PS_HERESTRING, (_m, head) => head);
  return out;
}

/** Return a copy of tool arguments with any heredoc/here-string body removed
 *  from string values; non-heredoc values are untouched (same reference). */
export function stripArgBodies(args) {
  if (!args || typeof args !== 'object') return args;
  const out = Array.isArray(args) ? [...args] : { ...args };
  let changed = false;
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === 'string' && v.length < 2_000_000 && (v.includes('<<') || v.includes("@'") || v.includes('@"'))) {
      const s = stripScriptBodies(v);
      if (s !== v) { out[k] = s; changed = true; }
    }
  }
  return changed ? out : args;
}

/** Absolute + GES-virtual path tokens the guard should vet for one tool call,
 *  computed from the body-stripped text (script content excluded). */
export function scanPaths(args) {
  const stripped = stripArgBodies(args);
  const cmd = stripped && typeof stripped.command === 'string' ? stripped.command : JSON.stringify(stripped || {});
  const absolute = (cmd.replaceAll('\\\\', '\\').match(/[A-Za-z]:[\\/][^\s"'<>|;]+/g) || []);
  const virtual = (cmd.match(/\/(?:case|evidence_mounts)\/[^\s"'<>|;\\]*/g) || []);
  return { absolute, virtual, command: cmd };
}
