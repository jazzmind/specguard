/**
 * The one ignore filter every spec watcher in the extension uses: built-in generated trees, `specguard.watchExclude`
 * and the user's `files.watcherExclude`. The glob list is read once and kept until the configuration changes.
 *
 * Spec: specs/capabilities/integration-surfaces.md
 */
import * as vscode from 'vscode';
import { clearGlobCache, DEFAULT_WATCH_EXCLUDE, enabledGlobs, isExcludedPath } from './refresh-control.js';

let globs: string[] | undefined;

/** Globs whose events are ignored. */
export function watchExcludeGlobs(): string[] {
  if (globs) return globs;
  const own = vscode.workspace.getConfiguration('specguard').get<string[]>('watchExclude', DEFAULT_WATCH_EXCLUDE);
  const user = enabledGlobs(vscode.workspace.getConfiguration('files').get<Record<string, unknown>>('watcherExclude'));
  globs = [...DEFAULT_WATCH_EXCLUDE, ...(Array.isArray(own) ? own : []), ...user];
  return globs;
}

/** True when a watcher event for this file path should be dropped. */
export function isWatchExcluded(fsPath: string): boolean {
  return isExcludedPath(fsPath, watchExcludeGlobs());
}

/** Forget the cached globs and compiled patterns; call from `onDidChangeConfiguration`. */
export function invalidateWatchExclude(e?: vscode.ConfigurationChangeEvent): void {
  if (e && !e.affectsConfiguration('specguard.watchExclude') && !e.affectsConfiguration('files.watcherExclude')) return;
  globs = undefined;
  clearGlobCache();
}
