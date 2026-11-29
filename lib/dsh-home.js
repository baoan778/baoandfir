/**
 * Where DSH keeps its per-user state, resolved the same way every other part of
 * the harness resolves it.
 *
 * Why this module exists: four call sites in this plugin needed "the DSH home"
 * and each rolled its own `homedir()` join. On a machine that sets `DSH_HOME`
 * (this one uses `D:\deepseek`) that silently splits state across two roots —
 * the boot log and the case UI followed `DSH_HOME` while the wiki and the Lite
 * session bindings wrote to `C:\Users\<user>\.dsh`. A resumed session then could
 * not find its own binding, and the wiki it had just written looked empty.
 *
 * The profile name matters for the same reason: `profiles/desktop` is a default,
 * not a constant. Running the `forensics` profile must not read or write another
 * profile's wiki, or two profiles disagree about which patterns exist.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

/** DSH's per-user data root (`DSH_HOME`, else `~/.dsh`). */
export function dshHome() {
  const configured = process.env.DSH_HOME;
  if (typeof configured === 'string' && configured.trim() !== '') return configured;
  return join(homedir(), '.dsh');
}

/**
 * The active profile's directory name.
 *
 * Defaults to `desktop` because that is what the harness itself defaults to;
 * every caller that cares also accepts an explicit env override for its own
 * subdirectory, so a wrong guess degrades to "wrote nothing useful" rather than
 * to a crash.
 */
export function profileName() {
  const configured = process.env.DSH_PROFILE;
  if (typeof configured === 'string' && configured.trim() !== '') return configured;
  return 'desktop';
}

/** `<DSH_HOME>/profiles/<profile>`. */
export function profileDir() {
  return join(dshHome(), 'profiles', profileName());
}
