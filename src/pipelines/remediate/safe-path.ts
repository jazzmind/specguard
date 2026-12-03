/**
 * Path safety for fixes applied to a worktree: a finding names a path, the repository is untrusted, and a
 * symlink in the repository must never turn "edit this file" into "write somewhere else".
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { RemediateSetupError } from './git.js';

/**
 * The absolute path of `rel` under `root`, after checking that no component is a symlink, the target is a regular
 * file and the real path stays under the real root. Throws RemediateSetupError otherwise.
 */
export function assertSafeTarget(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  const relative = path.relative(root, abs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new RemediateSetupError(`finding path escapes the repository: ${rel}`);
  let cur = path.resolve(root);
  const parts = relative.split(path.sep);
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      throw new RemediateSetupError(`finding path does not exist: ${rel}`);
    }
    if (st.isSymbolicLink()) throw new RemediateSetupError(`finding path goes through a symbolic link: ${rel}`);
    if (i === parts.length - 1 && !st.isFile()) throw new RemediateSetupError(`finding path is not a regular file: ${rel}`);
  }
  const realRoot = realpathSync(root);
  const real = realpathSync(abs);
  if (path.relative(realRoot, real).startsWith('..')) throw new RemediateSetupError(`finding path resolves outside the repository: ${rel}`);
  return abs;
}

/**
 * Overwrite an existing regular file without following a link. The content goes to a new temp file created in the
 * file's parent with `O_CREAT|O_EXCL|O_NOFOLLOW` (so a planted link of that name is never followed), with the target's
 * mode, then `rename`d over the target; a symlink at the target is replaced, never written through. Node has no
 * `openat`/`O_DIRECTORY` handle for the parent, so the parent is re-verified (`assertSafeTarget`: no link on any
 * component, real path under the real root) immediately before the open and again before the rename; the remaining
 * window is a parent swapped for a link between that last check and the rename, which needs the attacker to be running
 * code in the worktree during the fix (an agent fixer runs in a separate disposable copy, see claude-code-fix.ts).
 */
export function writeTargetNoFollow(root: string, rel: string, content: string): void {
  const abs = assertSafeTarget(root, rel);
  const mode = statSync(abs).mode & 0o777;
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${randomBytes(6).toString('hex')}.sg-tmp`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmp, flags, mode);
  try {
    writeFileSync(fd, content);
  } catch (err) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    assertSafeTarget(root, rel); // the target and its parents are still the same plain files and directories
    renameSync(tmp, abs);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
