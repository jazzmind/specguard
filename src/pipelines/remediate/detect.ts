/**
 * Detection: dependency advisories (ecosystem audit + OSV), Semgrep findings, gitleaks secrets.
 * Dedupes, applies the ignore file, sorts by severity and applies the threshold.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  applyIgnore,
  isActiveIgnore,
  dedupeAdvisories,
  loadIgnoreFile,
  meetsThreshold,
  normalizeSeverity,
  sortAdvisories,
  type Advisory,
  type Severity,
} from '../../core/advisory.js';
import { detectDependencyAdvisories } from '../../core/ecosystems/index.js';
import { resolveSemgrepConfigs } from '../../core/semgrep-config.js';
import type { SpecGuardConfig } from '../../core/types.js';
import { sast } from '../security.js';
import type { DetectionReport, RemediateDeps, SastIssue, SecretIssue } from './types.js';

export interface DetectOpts {
  threshold: Severity;
  /** Only this advisory id/alias. */
  advisory?: string;
  useOsv?: boolean;
  useSemgrep?: boolean;
  useGitleaks?: boolean;
  app?: string;
}

/** Distinct project directories to audit: each app's repo, relative to the config root. */
export function projectDirs(config: SpecGuardConfig, root: string, app?: string): string[] {
  const dirs = new Set<string>();
  for (const a of config.apps) {
    if (app && a.name !== app) continue;
    dirs.add(path.resolve(root, a.repo || '.'));
  }
  return [...dirs];
}

export function semgrepSeverity(s: string | undefined): Severity {
  const v = (s ?? '').toUpperCase();
  if (v === 'ERROR') return 'high';
  if (v === 'WARNING') return 'moderate';
  if (v === 'INFO') return 'low';
  return normalizeSeverity(s);
}

export function relSrc(p: string): string {
  return p.replace(/^\/src\//, '').replace(/^\.\//, '');
}

/** SpecGuard's own gitleaks config: the default rules and nothing the repository adds (no allowlist, no path ignores). */
export const GITLEAKS_CONFIG = 'title = "SpecGuard default rules"\n\n[extend]\nuseDefault = true\n';

/**
 * Secret scan with SpecGuard's own config. The repository's `.gitleaks.toml`, `.gitleaksignore` and (where the installed
 * gitleaks supports `--ignore-gitleaks-allow`) `gitleaks:allow` comments cannot hide a finding. An older gitleaks that
 * does not know the flag is retried without it; the diff check for suppression markers then covers the gap.
 */
export async function detectSecrets(dir: string, deps: Pick<RemediateDeps, 'run'>): Promise<{ issues: SecretIssue[]; warning?: string }> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'sg-gitleaks-'));
  const report = path.join(tmp, 'report.json');
  const config = path.join(tmp, 'gitleaks.toml');
  const ignore = path.join(tmp, '.gitleaksignore');
  try {
    writeFileSync(config, GITLEAKS_CONFIG);
    writeFileSync(ignore, '');
    const base = ['detect', '--no-git', '--redact', '--source', '.', '--config', config, '--gitleaks-ignore-path', ignore, '--report-format', 'json', '--report-path', report, '--exit-code', '0'];
    let res = await deps.run('gitleaks', [...base, '--ignore-gitleaks-allow'], { cwd: dir, timeoutMs: 180_000 });
    if (res.error !== 'ENOENT' && res.status !== 0 && /unknown flag|unknown shorthand/i.test(`${res.stderr}${res.stdout}`)) {
      res = await deps.run('gitleaks', base, { cwd: dir, timeoutMs: 180_000 });
    }
    if (res.error === 'ENOENT') return { issues: [], warning: 'gitleaks is not installed; secret scan skipped (install from https://github.com/gitleaks/gitleaks).' };
    let rows: Array<{ RuleID?: string; Description?: string; File?: string; StartLine?: number }> = [];
    try {
      rows = JSON.parse(readFileSync(report, 'utf8')) as typeof rows;
    } catch {
      if (res.status !== 0) return { issues: [], warning: `gitleaks failed (exit ${res.status ?? 'none'}): ${`${res.stderr}${res.stdout}`.trim().slice(0, 160)}; secret scan skipped.` };
      rows = [];
    }
    // The matched secret is never copied into the report.
    return { issues: rows.map((r) => ({ kind: 'secret' as const, ruleId: r.RuleID ?? 'secret', path: r.File ?? '', line: r.StartLine, message: `${r.Description ?? 'Possible secret'} (needs rotation; not auto-fixed)` })) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function detect(config: SpecGuardConfig, root: string, deps: RemediateDeps, opts: DetectOpts): Promise<DetectionReport> {
  const warnings: string[] = [];
  const sources: string[] = [];
  let all: Advisory[] = [];
  const dirs = projectDirs(config, root, opts.app);

  for (const dir of dirs) {
    const det = await detectDependencyAdvisories(dir, { run: deps.run, useOsv: opts.useOsv });
    const rel = path.relative(root, dir).split(path.sep).join('/');
    all.push(...det.advisories.map((a) => ({ ...a, repo: rel || undefined })));
    warnings.push(...det.warnings.map((w) => (dirs.length > 1 ? `[${rel || '.'}] ${w}` : w)));
    for (const s of det.sources) if (!sources.includes(s)) sources.push(s);
  }
  all = dedupeAdvisories(all);

  if (opts.advisory) {
    const want = opts.advisory.toUpperCase();
    all = all.filter((a) => [a.id, ...a.aliases].some((i) => i.toUpperCase() === want));
  }

  const ignoreEntries = loadIgnoreFile(root);
  const ignored = applyIgnore(all, ignoreEntries, deps.now());
  // An expired entry (or one with no expiry) no longer suppresses anything: say so, so it is renewed or deleted on purpose.
  for (const e of ignoreEntries) {
    if (isActiveIgnore(e, deps.now())) continue;
    warnings.push(e.expires ? `ignore entry ${e.id} expired on ${e.expires} and no longer suppresses it (${e.reason})` : `ignore entry ${e.id} has no expiry date, so it suppresses nothing`);
  }
  const sorted = sortAdvisories(ignored.kept);
  const advisories = sorted.filter((a) => meetsThreshold(a.severity, opts.threshold));
  const belowThreshold = sorted.filter((a) => !meetsThreshold(a.severity, opts.threshold));

  const sastIssues: SastIssue[] = [];
  if (opts.useSemgrep !== false && !opts.advisory) {
    // The same rule sets as the re-scan of a fix (rescan.ts), so the finding delta compares like with like.
    const configs = resolveSemgrepConfigs(config, config.rootDir ?? root);
    for (const dir of dirs) {
      const res = await (deps.sast ?? ((d: string) => sast.run(d, undefined, { disableNosem: true, configs })))(dir);
      if (!res.ok) {
        warnings.push('semgrep did not run (Docker/Semgrep unavailable); SAST findings skipped.');
        break;
      }
      if (!sources.includes('semgrep')) sources.push('semgrep');
      for (const f of res.findings) {
        const sev = semgrepSeverity(f.severity);
        if (!meetsThreshold(sev, opts.threshold)) continue;
        const rel = path.relative(root, path.resolve(dir, relSrc(f.path))).split(path.sep).join('/');
        sastIssues.push({ kind: 'sast', ruleId: f.ruleId, path: rel, line: f.line, message: f.message, severity: sev, ...(f.cwe?.length ? { cwe: f.cwe } : {}), ...(f.owasp?.length ? { owasp: f.owasp } : {}) });
      }
    }
  }

  const secrets: SecretIssue[] = [];
  if (opts.useGitleaks !== false && !opts.advisory) {
    const seen = new Set<string>();
    for (const dir of dirs) {
      const g = await detectSecrets(dir, deps);
      if (g.warning) {
        if (!seen.has(g.warning)) warnings.push(g.warning);
        seen.add(g.warning);
        break;
      }
      if (!sources.includes('gitleaks')) sources.push('gitleaks');
      secrets.push(...g.issues.map((i) => ({ ...i, path: path.relative(root, path.resolve(dir, i.path)).split(path.sep).join('/') })));
    }
  }

  return {
    advisories,
    suppressed: ignored.suppressed.map((s) => ({ id: s.advisory.id, reason: s.entry.reason, expires: s.entry.expires })),
    belowThreshold,
    sast: sastIssues,
    secrets,
    warnings,
    sources,
    threshold: opts.threshold,
  };
}
