/**
 * Ship: scoped commit on the remediation branch, then (only with `--pr`) push and `gh pr create`.
 * Merging is never done here. The one exception is `armAutoMerge`, which only runs when the auto-merge policy
 * allowed it, and only asks GitHub to merge once the base branch's required checks pass.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Verdict } from '../../core/behavior-verdict.js';
import { parsePorcelain, partitionByScope, type ChangeScope } from '../../core/git-scope.js';
import { hasRequiredChecks } from '../../core/auto-merge-policy.js';
import { currentBranch, hasRemote, RemediateSetupError } from './git.js';
import type { Exec } from './types.js';

export interface ShipArgs {
  git: Exec;
  gh: Exec;
  /** The worktree (branch checked out). */
  wtDir: string;
  /** The user's repo, used to read the base branch. */
  repoRoot: string;
  branch: string;
  scope: ChangeScope;
  commitMessage: string;
  title: string;
  bodyPath: string;
  body: string;
  verdict: Verdict;
  pr: boolean;
  baseBranch?: string;
}

export interface ShipResult {
  commit: string;
  staged: string[];
  skippedPaths: string[];
  pushed: boolean;
  prUrl?: string;
  draft: boolean;
  /** The branch the pull request targets. */
  base?: string;
  /** `owner/repo` of `origin`, which every gh call for this pull request names with `--repo`. */
  repo?: string;
}

/** Commit identity for CI machines that have none configured. */
function identityArgs(git: Exec, cwd: string): string[] {
  const email = git(['config', 'user.email'], cwd).stdout.trim();
  const name = git(['config', 'user.name'], cwd).stdout.trim();
  return email && name ? [] : ['-c', 'user.name=specguard-remediate', '-c', 'user.email=specguard-remediate@users.noreply.github.com'];
}

function ok(r: { status: number; stderr: string; stdout: string }, what: string): string {
  if (r.status !== 0) throw new RemediateSetupError(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
  return r.stdout.trim();
}

/** `owner/repo` from a remote URL (https, ssh or scp form); nothing when the URL does not end in two path segments. */
export function repoFromUrl(url: string): string | undefined {
  const m = /[:/]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** The `owner/repo` that `origin` points at, so gh never falls back to its own default repository (`upstream` in a fork). */
export function originRepo(git: Exec, cwd: string): string | undefined {
  const r = git(['remote', 'get-url', 'origin'], cwd);
  return r.status === 0 ? repoFromUrl(r.stdout) : undefined;
}

export function shouldBeDraft(v: Verdict): boolean {
  return v !== 'PRESERVED';
}

export function ship(a: ShipArgs): ShipResult {
  const status = a.git(['status', '--porcelain', '-z', '--untracked-files=all'], a.wtDir);
  const changed = parsePorcelain(status.stdout);
  const { stage, skipped } = partitionByScope(changed, a.scope);
  if (stage.length === 0) throw new RemediateSetupError('nothing to commit inside the allowed scope');
  ok(a.git(['add', '--', ...stage], a.wtDir), 'git add');
  ok(a.git([...identityArgs(a.git, a.wtDir), 'commit', '--no-verify', '-m', a.commitMessage], a.wtDir), 'git commit');
  const commit = ok(a.git(['rev-parse', 'HEAD'], a.wtDir), 'git rev-parse HEAD');
  const draft = shouldBeDraft(a.verdict);
  const result: ShipResult = { commit, staged: stage, skippedPaths: skipped, pushed: false, draft };
  if (!a.pr) return result;

  if (!hasRemote(a.git, a.repoRoot)) throw new RemediateSetupError('--pr needs a git remote named origin');
  const repo = originRepo(a.git, a.repoRoot);
  if (!repo) throw new RemediateSetupError('the URL of origin could not be read as owner/repo, so the pull request would not be known to go to origin');
  ok(a.git(['push', '--set-upstream', 'origin', a.branch], a.wtDir), `git push origin ${a.branch}`);
  result.pushed = true;

  mkdirSync(path.dirname(a.bodyPath), { recursive: true });
  writeFileSync(a.bodyPath, a.body);
  const base = a.baseBranch ?? currentBranch(a.git, a.repoRoot) ?? 'main';
  const args = ['pr', 'create', '--title', a.title, '--body-file', a.bodyPath, '--base', base, '--head', a.branch, '--repo', repo];
  if (draft) args.push('--draft');
  const out = ok(a.gh(args, a.wtDir), 'gh pr create');
  result.prUrl = /https?:\/\/\S+/.exec(out)?.[0];
  result.base = base;
  result.repo = repo;
  return result;
}

/**
 * Ask GitHub to merge `prUrl` once its required checks pass (`gh pr merge --auto --squash`). Refuses when the base
 * branch has no required status checks or they cannot be read, because auto-merge on such a branch merges at once.
 */
export function armAutoMerge(gh: Exec, cwd: string, prUrl: string, base: string, repo: string | undefined): { armed: boolean; reason?: string } {
  if (!repo) return { armed: false, reason: 'the repository of origin is unknown, so auto-merge is not armed' };
  const protection = gh(['api', `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`], cwd);
  if (protection.status !== 0 || !hasRequiredChecks(protection.stdout)) {
    return { armed: false, reason: `${base} has no required status checks, or they could not be read, so auto-merge would merge before any check ran` };
  }
  const merge = gh(['pr', 'merge', prUrl, '--auto', '--squash', '--repo', repo], cwd);
  return merge.status === 0 ? { armed: true } : { armed: false, reason: `gh pr merge --auto failed: ${(merge.stderr || merge.stdout).trim().slice(0, 300)}` };
}
