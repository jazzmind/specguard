/**
 * Suppression markers in a fix's diff. A fix that "resolves" a finding by adding a comment the scanner honours
 * (`nosemgrep`, `gitleaks:allow`, a lint or Sonar opt-out) has hidden the finding, not fixed it. Semgrep is run with
 * `--disable-nosem` and gitleaks ignores `gitleaks:allow` where it can; this check covers the rest and older tools.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import type { Exec } from './types.js';

export const SUPPRESSION_MARKER = /nosemgrep|gitleaks:allow|eslint-disable|#\s*noqa|@SuppressWarnings|NOSONAR|\bnosec\b/i;

/** `path: added line` for each line the worktree's diff adds that carries a suppression marker. */
export function addedSuppressionMarkers(git: Exec, wt: string): string[] {
  const r = git(['diff', 'HEAD', '-U0', '--no-color', '--no-ext-diff'], wt);
  if (r.status !== 0) return [];
  const out: string[] = [];
  let file = '';
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('+++ ')) file = line.replace(/^\+\+\+ (b\/)?/, '');
    else if (line.startsWith('+') && SUPPRESSION_MARKER.test(line)) out.push(`${file}: ${line.slice(1).trim().slice(0, 100)}`);
  }
  return out;
}
