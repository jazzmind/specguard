/**
 * Re-scan a patched worktree with the code detectors (Semgrep and gitleaks) and compare with the
 * findings before the patch, so a fix that removes its target but plants a new finding (or a secret)
 * is not called safe.
 *
 * A detector that is missing or failed is left out of `detectorsRun` with a warning: its silence proves nothing.
 * Secret values are never copied: gitleaks runs with `--redact` and only rule, path and line are kept.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import path from 'node:path';

import { meetsThreshold, type Severity } from '../../core/advisory.js';
import { diffFindings, targetGone, type DiffableFinding } from '../../core/finding-diff.js';
import { categorize, type FindingCategory } from '../../core/finding-taxonomy.js';
import type { FindingDelta } from '../../core/remediation-schema.js';
import type { SpecGuardConfig } from '../../core/types.js';
import { resolveSemgrepConfigs } from '../../core/semgrep-config.js';
import { sast } from '../security.js';
import { detectSecrets, projectDirs, relSrc, semgrepSeverity } from './detect.js';
import type { DetectionReport, RemediateDeps, SastIssue } from './types.js';

export interface ScanFinding extends DiffableFinding {
  detector: 'semgrep' | 'gitleaks';
  ruleId: string;
  path: string;
  message: string;
  category?: FindingCategory;
}

export interface CodeScan {
  findings: ScanFinding[];
  detectorsRun: string[];
  warnings: string[];
}

/** The findings detection saw before any patch, in the same shape a re-scan produces. */
export function findingsFromDetection(d: Pick<DetectionReport, 'sast' | 'secrets'>): ScanFinding[] {
  return [
    ...d.sast.map((s): ScanFinding => ({ detector: 'semgrep', ruleId: s.ruleId, path: s.path, message: s.message, category: categorize({ detector: 'semgrep', ruleId: s.ruleId, cwe: s.cwe, owasp: s.owasp }) })),
    ...d.secrets.map((s): ScanFinding => ({ detector: 'gitleaks', ruleId: s.ruleId, path: s.path, message: s.message, category: categorize({ detector: 'gitleaks', ruleId: s.ruleId }) })),
  ];
}

export const scanFindingOf = (s: SastIssue): ScanFinding => ({ detector: 'semgrep', ruleId: s.ruleId, path: s.path, message: s.message, category: categorize({ detector: 'semgrep', ruleId: s.ruleId, cwe: s.cwe, owasp: s.owasp }) });

/** Run Semgrep and gitleaks over the project directories of a worktree. Paths are relative to `root`. */
export async function scanCode(config: SpecGuardConfig, root: string, deps: RemediateDeps, threshold: Severity, app?: string): Promise<CodeScan> {
  const out: CodeScan = { findings: [], detectorsRun: [], warnings: [] };
  const dirs = projectDirs(config, root, app);
  const rel = (dir: string, p: string): string => path.relative(root, path.resolve(dir, p)).split(path.sep).join('/');

  const semgrep: ScanFinding[] = [];
  let semgrepOk = dirs.length > 0;
  for (const dir of dirs) {
    try {
      // Resolved against the user's repository, not the patched worktree: the same rule sets as the initial scan (detect.ts).
      const configs = resolveSemgrepConfigs(config, config.rootDir ?? root);
      const res = await (deps.sast ?? ((d: string) => sast.run(d, undefined, { disableNosem: true, configs })))(dir);
      if (!res.ok) {
        semgrepOk = false;
        break;
      }
      for (const f of res.findings) {
        if (!meetsThreshold(semgrepSeverity(f.severity), threshold)) continue;
        semgrep.push(scanFindingOf({ kind: 'sast', ruleId: f.ruleId, path: rel(dir, relSrc(f.path)), message: f.message, severity: semgrepSeverity(f.severity), ...(f.cwe?.length ? { cwe: f.cwe } : {}), ...(f.owasp?.length ? { owasp: f.owasp } : {}) }));
      }
    } catch (err) {
      semgrepOk = false;
      out.warnings.push(`semgrep failed on the patched tree: ${err instanceof Error ? err.message : String(err)}`);
      break;
    }
  }
  if (semgrepOk) {
    out.detectorsRun.push('semgrep');
    out.findings.push(...semgrep);
  } else {
    out.warnings.push('semgrep did not run on the patched tree; the fix cannot be confirmed by a code re-scan.');
  }

  const secrets: ScanFinding[] = [];
  let gitleaksOk = dirs.length > 0;
  for (const dir of dirs) {
    try {
      const g = await detectSecrets(dir, deps);
      if (g.warning) {
        gitleaksOk = false;
        out.warnings.push(`${g.warning.replace(/; secret scan skipped.*$/, '')}: the patched tree was not scanned for secrets.`);
        break;
      }
      for (const i of g.issues) secrets.push({ detector: 'gitleaks', ruleId: i.ruleId, path: rel(dir, i.path), message: i.message, category: categorize({ detector: 'gitleaks', ruleId: i.ruleId }) });
    } catch (err) {
      gitleaksOk = false;
      out.warnings.push(`gitleaks failed on the patched tree: ${err instanceof Error ? err.message : String(err)}`);
      break;
    }
  }
  if (gitleaksOk) {
    out.detectorsRun.push('gitleaks');
    out.findings.push(...secrets);
  }
  return out;
}

/**
 * Compare a re-scan with the detection from before the patch. Only detectors that ran on both sides count:
 * a detector that did not run before has no baseline, so its findings after would all look new.
 */
export function codeFindingDelta(before: ScanFinding[], target: ScanFinding, after: CodeScan, ranBefore: readonly string[]): { delta: FindingDelta; warnings: string[] } {
  const comparable = after.detectorsRun.filter((d) => ranBefore.includes(d));
  const warnings = [...after.warnings];
  for (const d of after.detectorsRun) if (!comparable.includes(d)) warnings.push(`${d} ran on the patched tree but not before it, so its findings cannot be compared.`);
  const pick = (list: ScanFinding[]): ScanFinding[] => list.filter((f) => comparable.includes(f.detector));
  const diff = diffFindings(pick(before), pick(after.findings));
  return {
    warnings,
    delta: {
      targetGone: comparable.includes(target.detector) && targetGone(target, pick(before), pick(after.findings)),
      newFindings: diff.added.flatMap((a) => Array.from({ length: a.count }, () => ({ detector: a.finding.detector, ruleId: a.finding.ruleId, path: a.finding.path, ...(a.finding.category ? { category: a.finding.category } : {}) }))),
      detectorsRun: comparable,
    },
  };
}
