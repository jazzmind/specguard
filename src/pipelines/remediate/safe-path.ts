/**
 * Path safety for fixes applied to a worktree: a finding names a path, the repository is untrusted, and a
 * symlink in the repository must never turn "edit this file" into "write somewhere else".
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { closeSync, constants, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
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

/** Overwrite an existing regular file: re-check immediately before, and refuse to follow a symlink at open time. */
export function writeTargetNoFollow(root: string, rel: string, content: string): void {
  const abs = assertSafeTarget(root, rel);
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const fd = openSync(abs, constants.O_WRONLY | constants.O_TRUNC | noFollow);
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}
