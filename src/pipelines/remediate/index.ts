/**
 * `specguard remediate`: patch a vulnerable dependency or code issue in a temporary worktree,
 * prove behavior is preserved with the project's own tests, and only then propose the change.
 * A person merges, except for a dependency fix the auto-merge policy allows (patch or 1.x+ minor, manifests and lockfiles
 * only, every proof re-proven in every layer) on a base branch that requires checks, and only when asked twice (config and flag).
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Advisory, Severity } from '../../core/advisory.js';
import { meetsThreshold, SEVERITIES } from '../../core/advisory.js';
import { detectDependencyAdvisories } from '../../core/ecosystems/index.js';
import { defaultRunner } from '../../core/ecosystems/types.js';
import { labelsFromEnv, type CallLabels } from '../../core/gateway-labels.js';
import { realEnvOnly } from '../../core/env.js';
import { categorize } from '../../core/finding-taxonomy.js';
import { withLlmLabels } from '../../core/llm-runtime.js';
import { ExitCode, RemediateExit } from '../../core/exit-codes.js';
import { emptyResult, type PipelineResult, type RemediateConfig, type SpecGuardConfig } from '../../core/types.js';
import { resolveSemgrepConfigs } from '../../core/semgrep-config.js';
import { semgrepRuleHints } from '../../core/semgrep-rule-hints.js';
import type { VerdictResult } from '../../core/behavior-verdict.js';
import { sast } from '../security.js';
import { applyCodeFix, applyDependency, collectChanges, DEFAULT_LIMITS, enforce, scopeFor, snapshotTree } from './apply.js';
import { runBaseline, type BaselineResult } from './baseline.js';
import { addedSuppressionMarkers } from './suppression.js';
import { UNTRUSTED_NOTICE } from '../../core/untrusted-repo.js';
import { effectiveLimits, effectiveRemediate, resolveFixerSettings, untrustedRepoMode } from '../../core/fixer-trust.js';
import { resolveCodeFixer } from './code-fix.js';
import { detect } from './detect.js';
import {
  acquireLock,
  createWorktree,
  dirtyEntries,
  gitRoot,
  headCommit,
  realGh,
  realGit,
  releaseLock,
  removeWorktree,
  RemediateSetupError,
  readLock,
  LOCK_TTL_MS,
  type Worktree,
} from './git.js';
import { codeFindingDelta, findingsFromDetection, scanCode, scanFindingOf } from './rescan.js';
import { existingWork, planDependencies, sastBranch } from './plan.js';
import { findingIdsForKeys, linkKeysForRemediateItem, renderFindingLinksBlock, renderFindingTrailers } from './finding-links.js';
import { renderPrBody } from './report.js';
import { importingFiles, loadRegistryAt, reverseImporters, selectTests, specsForFiles, type Selection } from './select-tests.js';
import { armAutoMerge, ship } from './ship.js';
import { autoMergeDecision } from '../../core/auto-merge-policy.js';
import { installProject, projectEcosystems } from './steps.js';
import { resolveUserLedger } from './ledger.js';
import { verifyPatched, type VerifyOutcome } from './verify.js';
import type {
  DetectionReport,
  ItemReport,
  PlanItem,
  RemediateDeps,
  RemediateOpts,
  RemediationReport,
  SastIssue,
} from './types.js';

export type { RemediateDeps, RemediateOpts, RemediationReport } from './types.js';

export interface RemediateResult extends PipelineResult {
  report?: RemediationReport;
  /** Where the evidence JSON for this run was written, relative to the project root (absolute for a dry run). */
  reportPath?: string;
}

const defaultHttp: RemediateDeps['http'] = async (url, headers = {}) => {
  const h: Record<string, string> = { 'user-agent': 'specguard-remediate', ...headers };
  if (url.startsWith('https://api.github.com/') && process.env.GITHUB_TOKEN) h.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers: h, signal: AbortSignal.timeout(15_000) });
  return { status: res.status, text: await res.text() };
};

export function defaultDeps(): RemediateDeps {
  return { run: defaultRunner, git: realGit, gh: realGh, http: defaultHttp, now: () => new Date() };
}

export function parseSeverity(s: string | undefined): Severity | undefined {
  return s && (SEVERITIES as readonly string[]).includes(s) ? (s as Severity) : undefined;
}

export function pseudoAdvisory(i: SastIssue): Advisory {
  return {
    id: `semgrep:${i.ruleId}@${i.path}`,
    aliases: [],
    ecosystem: 'sast',
    package: i.path,
    installedVersion: '',
    vulnerableRange: '',
    fixedVersions: [],
    severity: i.severity,
    direct: true,
    dependencyPath: [],
    source: 'semgrep',
    title: i.message,
  };
}

export async function runRemediate(config: SpecGuardConfig, opts: RemediateOpts = {}, depsIn: Partial<RemediateDeps> = {}): Promise<RemediateResult> {
  const result: RemediateResult = emptyResult('remediate');
  const deps: RemediateDeps = { ...defaultDeps(), ...depsIn };
  const cfg: RemediateConfig = effectiveRemediate(config);
  const root = config.rootDir ?? process.cwd();
  const log = (line: string) => {
    result.messages.push(line);
    opts.onLog?.(line);
  };
  const threshold = opts.minSeverity ?? parseSeverity(cfg.minSeverity) ?? 'high';
  const runId = opts.runId ?? `rem-${deps.now().toISOString().replace(/[:.]/g, '-')}`;
  const allowMajor = opts.allowMajor ?? cfg.allowMajor ?? false;
  if (untrustedRepoMode()) result.messages.push(UNTRUSTED_NOTICE); // the CLI already printed it; kept in the report
  const mode = opts.scanOnly ? 'scan-only' : opts.dryRun ? 'dry-run' : 'full';

  // ---- detection (read-only, user's tree) --------------------------------------------------------
  let detection: DetectionReport;
  try {
    detection = await detect(config, root, deps, {
      threshold,
      advisory: opts.advisory,
      useOsv: cfg.osv,
      useSemgrep: cfg.semgrep,
      useGitleaks: cfg.gitleaks,
      app: opts.app,
    });
  } catch (err) {
    log(`detection failed: ${err instanceof Error ? err.message : String(err)}`);
    result.exitCode = RemediateExit.SetupError;
    return result;
  }
  for (const w of detection.warnings) log(`[warn] ${w}`);
  for (const a of detection.advisories) log(`[advisory] ${a.severity.toUpperCase()} ${a.id} ${a.package}@${a.installedVersion || '?'} -> ${a.fixedVersions.join(', ') || 'no fix published'}${a.direct ? '' : ' (transitive)'}`);
  for (const s of detection.sast) log(`[sast] ${s.severity.toUpperCase()} ${s.ruleId} ${s.path}${s.line ? `:${s.line}` : ''} ${s.message}`);
  for (const s of detection.secrets) log(`[secret] ${s.ruleId} ${s.path}${s.line ? `:${s.line}` : ''} ${s.message}`);
  for (const s of detection.suppressed) log(`[ignored] ${s.id}: ${s.reason}${s.expires ? ` (until ${s.expires})` : ''}`);
  log(`remediate: ${detection.advisories.length} advisory(ies), ${detection.sast.length} code finding(s), ${detection.secrets.length} secret(s) at or above ${threshold}`);

  const report: RemediationReport = { runId, startedAt: deps.now().toISOString(), mode, detection, plan: [], results: [] };
  result.report = report;
  const findings = detection.advisories.length + detection.sast.length + detection.secrets.length;

  if (opts.scanOnly) {
    result.exitCode = findings > 0 ? ExitCode.SecurityIssues : ExitCode.Success;
    return result;
  }
  if (detection.advisories.length + detection.sast.length === 0) {
    log(detection.secrets.length ? 'nothing to patch automatically: secrets are reported only and need rotation' : 'nothing to remediate');
    result.exitCode = detection.secrets.length ? ExitCode.SecurityIssues : ExitCode.Success;
    return result;
  }

  // ---- safety rails ---------------------------------------------------------------------------
  let gitTop: string;
  try {
    gitTop = gitRoot(deps.git, root);
    const dirty = dirtyEntries(deps.git, gitTop);
    if (dirty.length) throw new RemediateSetupError(`the working tree is not clean (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', ...' : ''}); commit or stash first. Remediation never touches your working tree.`);
    const lock = readLock(root);
    if (opts.dryRun) {
      if (lock && !opts.force && deps.now().getTime() - Date.parse(lock.startedAt) < LOCK_TTL_MS) throw new RemediateSetupError(`.specguard/remediate.lock is fresh (run ${lock.runId}); another remediation is running.`);
    } else {
      acquireLock(root, runId, deps.now(), opts.force);
    }
  } catch (err) {
    log(`[error] ${err instanceof Error ? err.message : String(err)}`);
    result.exitCode = RemediateExit.SetupError;
    return result;
  }

  const tmpRoot = deps.tmpRoot ?? os.tmpdir();
  const evidenceRoot = opts.dryRun ? mkdtempSync(path.join(tmpRoot, 'sg-remediation-')) : path.join(root, '.specguard', 'remediation');
  const evidenceDir = path.join(evidenceRoot, opts.dryRun ? '' : runId);
  mkdirSync(evidenceDir, { recursive: true });
  const relRoot = path.relative(realpathSync(gitTop), realpathSync(root));
  const prefix = cfg.branchPrefix ?? 'specguard/remediate/';
  const worktrees: Worktree[] = [];

  try {
    // ---- plan ------------------------------------------------------------------------------------
    const llmOn = !(opts.noLlm || deps.llm === false);
    // `--no-llm` also turns the agent fixer off, unless the operator set SPECGUARD_FIXER=claude-code (a repository config cannot).
    const fixerSt = resolveFixerSettings(config);
    const codeFixOn = (llmOn || Boolean(deps.codeFix) || fixerSt.fixerFromEnv) && !(fixerSt.skipReason && !deps.codeFix);
    const codeFixOffWhy = fixerSt.skipReason && !deps.codeFix ? `code fixes skipped: ${fixerSt.skipReason}` : 'code fixes need the LLM layer (disabled for this run)';
    const maxAdv = effectiveLimits(config).maxAdvisories ?? 5;
    const only = opts.onlyIds ? new Set(opts.onlyIds.map((i) => i.toUpperCase())) : undefined;
    const planDetection: DetectionReport = only
      ? {
          ...detection,
          advisories: detection.advisories.filter((a) => [a.id, ...a.aliases].some((i) => only.has(i.toUpperCase()))),
          sast: detection.sast.filter((s) => only.has(`semgrep:${s.ruleId}@${s.path}:${s.line ?? ''}`.toUpperCase()) || only.has(`semgrep:${s.ruleId}@${s.path}`.toUpperCase())),
        }
      : detection;
    const plan: PlanItem[] = await planDependencies(config, planDetection, deps, deps.run, { allowMajor, branchPrefix: prefix, maxAdvisories: maxAdv, threshold, checkPr: Boolean(opts.pr), llm: llmOn, repoRoot: gitTop }, (m) => log(`[warn] ${m}`));
    for (const issue of planDetection.sast.slice(0, Math.max(0, maxAdv - plan.length))) {
      const branch = sastBranch(prefix, issue);
      const exists = existingWork(deps, gitTop, branch, Boolean(opts.pr));
      // Secrets are never auto-fixed: by class (a hardcoded-credential rule), and any file that also holds a gitleaks finding.
      const secretWhy =
        categorize({ detector: 'semgrep', ruleId: issue.ruleId, cwe: issue.cwe, owasp: issue.owasp }).class === 'secrets'
          ? 'a secret finding is never auto-fixed (rotate it by hand)'
          : detection.secrets.some((s) => s.path === issue.path)
            ? 'the file also holds a secret finding; code fixes there are refused until it is rotated by hand'
            : undefined;
      plan.push({
        advisories: [pseudoAdvisory(issue)],
        candidate: { advisoryIds: [pseudoAdvisory(issue).id], ecosystem: 'sast', package: issue.path, fromVersion: '', toVersion: '', bump: 'unknown', mode: 'direct' },
        alternatives: [],
        branch,
        changeType: 'code',
        risk: { score: 20, level: 'low', factors: ['single-file code fix'] },
        issue,
        skip: secretWhy ?? (exists ? `${exists}; skipped (idempotent re-run)` : !codeFixOn ? codeFixOffWhy : undefined),
      });
    }
    report.plan = plan.map((p) => ({ branch: p.branch, changeType: p.changeType, risk: p.risk, breaking: p.breaking, skip: p.skip, advisoryIds: p.advisories.map((a) => a.id), candidate: p.candidate }));
    for (const p of plan) log(p.skip ? `[skip] ${p.branch}: ${p.skip}` : `[plan] ${p.branch}: ${p.changeType === 'dependency' ? `${p.candidate.package} ${p.candidate.fromVersion} -> ${p.candidate.toVersion} (${p.candidate.bump})` : `${p.issue?.ruleId} in ${p.issue?.path}`}, risk ${p.risk.level}`);
    const runnable = plan.filter((p) => !p.skip);
    if (runnable.length === 0) {
      const idempotent = plan.length > 0 && plan.every((p) => /idempotent/.test(p.skip ?? ''));
      log(idempotent ? 'every advisory already has a remediation branch or PR' : 'nothing could be planned automatically');
      result.exitCode = idempotent ? ExitCode.Success : ExitCode.SecurityIssues;
      return result;
    }

    // ---- baseline (once, in its own worktree at HEAD) ---------------------------------------------------
    const head = headCommit(deps.git, gitTop);
    report.baseCommit = head;
    const baseWt = createWorktree(deps.git, gitTop, `specguard-remediate-baseline-${runId}`.replace(/[^A-Za-z0-9._/-]/g, '-'), tmpRoot);
    worktrees.push(baseWt);
    const baseRoot = path.join(baseWt.dir, relRoot);
    const userLedger = await resolveUserLedger(root, opts.ledger);
    log(`baseline: installing, building and running the tests twice in a temporary worktree`);
    const ecosBase = projectEcosystems(config, baseRoot, deps.run, opts.app);
    const baseline: BaselineResult = await runBaseline({ config, root: baseRoot, ecos: ecosBase, run: deps.run, cfg, userLedger, evidenceDir, runId, app: opts.app });
    log(`baseline: ${baseline.summary.total} test(s), ${baseline.quarantined.length} flaky, env ${baseline.env.hash.slice(0, 12)}`);
    if (!baseline.green) {
      for (const r of baseline.reasons) log(`[baseline] ${r}`);
      log('baseline is not green: no patch was applied');
      result.exitCode = RemediateExit.SetupError;
      result.failed = 1;
      return result;
    }

    // ---- per item -------------------------------------------------------------------------------------
    const advisoriesBefore = [...detection.advisories, ...detection.belowThreshold, ...detection.sast.map(pseudoAdvisory)];
    const registry = loadRegistryAt(baseRoot, root);
    const linkKeyCounts = new Map<string, number>();
    for (const item of runnable) {
      for (const key of linkKeysForRemediateItem(item)) linkKeyCounts.set(key, (linkKeyCounts.get(key) ?? 0) + 1);
    }
    // A key shared by two fixes does not name either of them. A key shared by two plan items is the same.
    const blockedFindingKeys = new Set<string>([...(opts.ambiguousFindingKeys ?? []), ...[...linkKeyCounts].filter(([, n]) => n > 1).map(([key]) => key)]);
    for (const item of runnable) {
      const itemReport = await processItem({ item, config, cfg, deps, opts, gitTop, relRoot, tmpRoot, baseline, advisoriesBefore, registry, evidenceDir, runId, threshold, worktrees, log, blockedFindingKeys, detection });
      report.results.push(itemReport);
      result.items.push({ key: item.branch, status: itemReport.error ? 'failed' : itemReport.skipped ? 'skipped' : 'created', message: itemReport.error ?? itemReport.verdict });
      if (itemReport.error) result.failed += 1;
      else if (itemReport.skipped) result.skipped += 1;
      else result.created += 1;
    }

    // ---- exit code: worst item wins ------------------------------------------------------------------
    const done = report.results;
    result.exitCode = done.some((r) => r.error)
      ? RemediateExit.SetupError
      : done.some((r) => r.verdict === 'CHANGED')
        ? RemediateExit.Changed
        : done.some((r) => r.verdict === 'INCONCLUSIVE')
          ? RemediateExit.Inconclusive
          : done.length > 0 && done.every((r) => r.verdict === 'PRESERVED')
            ? RemediateExit.Preserved
            : ExitCode.SecurityIssues;
    return result;
  } catch (err) {
    log(`[error] ${err instanceof Error ? err.message : String(err)}`);
    result.exitCode = RemediateExit.SetupError;
    return result;
  } finally {
    for (const wt of worktrees.reverse()) removeWorktree(deps.git, wt, wt.branch.startsWith('specguard-remediate-baseline-') || Boolean(opts.dryRun));
    try {
      const out = path.join(evidenceRoot, opts.dryRun ? 'report.json' : `${runId}.json`);
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
      result.reportPath = opts.dryRun ? out : path.relative(root, out).split(path.sep).join('/');
      log(`report: ${out}`);
    } catch {
      /* the report is best-effort */
    }
    if (!opts.dryRun) releaseLock(root, runId);
  }
}

interface ItemCtx {
  item: PlanItem;
  config: SpecGuardConfig;
  cfg: RemediateConfig;
  deps: RemediateDeps;
  opts: RemediateOpts;
  gitTop: string;
  relRoot: string;
  tmpRoot: string;
  baseline: BaselineResult;
  advisoriesBefore: Advisory[];
  registry: ReturnType<typeof loadRegistryAt>;
  evidenceDir: string;
  runId: string;
  threshold: Severity;
  worktrees: Worktree[];
  log: (l: string) => void;
  blockedFindingKeys: ReadonlySet<string>;
  /** What detection saw before any patch, for the code re-scan comparison. */
  detection: DetectionReport;
}

/** Labels for the AI calls made while one item is applied and verified (the gateway sees them as headers). */
export function itemLabels(item: PlanItem, runId: string): CallLabels {
  const slug = item.branch.slice(item.branch.lastIndexOf('/') + 1);
  const issue = item.issue;
  const category = issue
    ? categorize({ detector: 'semgrep', ruleId: issue.ruleId, cwe: issue.cwe, owasp: issue.owasp }).class
    : 'vulnerable-dependency';
  // The operator's run label (real environment only) wins so one harness run is one gateway run; SpecGuard's own id travels as `remediation`.
  const operatorRun = labelsFromEnv(realEnvOnly()).run;
  return { phase: 'fix', run: operatorRun ?? runId, remediation: runId, rule: issue?.ruleId ?? item.advisories[0]?.id, category, severity: issue?.severity ?? item.advisories[0]?.severity, item: slug };
}

function processItem(c: ItemCtx): Promise<ItemReport> {
  return withLlmLabels(itemLabels(c.item, c.runId), () => processItemLabeled(c));
}

async function processItemLabeled(c: ItemCtx): Promise<ItemReport> {
  const { item, deps, cfg, opts } = c;
  const slug = item.branch.slice(item.branch.lastIndexOf('/') + 1);
  const itemDir = path.join(c.evidenceDir, slug);
  mkdirSync(itemDir, { recursive: true });
  const rep: ItemReport = {
    branch: item.branch,
    advisoryIds: item.advisories.map((a) => a.id),
    changedFiles: [],
    selectedTests: { claimTagged: 0, importing: 0, total: 0, files: [] },
    evidence: { dir: itemDir, baselineLedger: c.baseline.snapshotPath },
  };
  let wt: Worktree | undefined;
  let keepBranch = false;
  try {
    wt = createWorktree(deps.git, c.gitTop, item.branch, c.tmpRoot);
    c.worktrees.push(wt);
    const root = path.join(wt.dir, c.relRoot);
    const ecos = projectEcosystems(c.config, root, deps.run, opts.app);
    const scope = scopeFor(item.changeType, ecos, wt.dir, item.issue ? [item.issue] : []);
    const limits = { maxFiles: cfg.maxFilesChanged ?? DEFAULT_LIMITS.maxFiles, maxLines: cfg.maxLinesChanged ?? DEFAULT_LIMITS.maxLines };
    // A fresh worktree has no node_modules or venv. A dependency fix installs as part of the fix; a code fix must
    // install first, or the patched test run fails for a reason that has nothing to do with the patch.
    // The snapshot is taken BEFORE the install: an install script that edits a tracked file (other than a lockfile)
    // fails the item. A lockfile touch-up is accepted and is not counted as the fix's change.
    let before = snapshotTree(deps.git, wt.dir);
    if (item.changeType === 'code') {
      for (const { dir, eco } of ecos) {
        const inst = await installProject(eco, dir, deps.run, cfg);
        if (!inst.ok) c.log(`[warn] ${item.branch}: install failed for ${eco.id} in ${path.relative(root, dir) || '.'}: ${inst.output.slice(-200).trim()}`);
      }
      const lockfiles = new Set(ecos.flatMap(({ dir, eco }) => eco.lockfiles().map((f) => path.relative(wt!.dir, path.join(dir, f)).split(path.sep).join('/'))));
      const now = snapshotTree(deps.git, wt!.dir);
      const touched = [...now.entries()].filter(([p, sig]) => sig.startsWith('t:') && before.get(p) !== sig && !lockfiles.has(p)).map(([p]) => p);
      if (touched.length) throw new RemediateSetupError(`install changed tracked file(s) other than a lockfile (${touched.slice(0, 5).join(', ')}); the item is failed`);
      before = now;
    }
    const check = () => enforce(collectChanges(deps.git, wt!.dir, before, scope, true), limits);

    // apply
    c.log(`[apply] ${item.branch}`);
    if (item.changeType === 'dependency') {
      await applyDependency(item, ecos, root, (eco, dir) => installProject(eco, dir, deps.run, cfg).then((r) => ({ ok: r.ok, output: r.output })));
    } else if (item.issue) {
      const fixer = deps.codeFix ?? resolveCodeFixer(c.config);
      const changed = await applyCodeFix(item.issue, wt.dir, fixer, { labels: { item: slug, run: c.runId }, evidenceDir: itemDir });
      if (!changed) {
        enforce(collectChanges(deps.git, wt.dir, before, scope), limits); // a fixer that returns nothing must not have left files behind
        rep.skipped = 'no safe automatic fix was produced for this finding';
        return rep;
      }
    }
    // The allowlist and the limits are enforced before the long steps.
    let cs = collectChanges(deps.git, wt.dir, before, scope);
    enforce(cs, limits);
    rep.changedFiles = cs.files;

    // selection
    const projectDir = path.resolve(root, item.advisories[0]?.repo ?? '.');
    const imports = item.changeType === 'dependency' ? await importingFiles(wt.dir, projectDir, item.candidate) : await reverseImporters(wt.dir, projectDir, item.issue!.path);
    const touched = item.changeType === 'dependency' ? imports : [item.issue!.path];
    const specKeys = specsForFiles(c.registry, touched);
    const selection: Selection = selectTests(c.baseline.tests, imports, specKeys);
    rep.selectedTests = { claimTagged: selection.claimTagged, importing: selection.importing, total: selection.ids.length, files: selection.files };

    const redetect = async (): Promise<Advisory[]> => {
      if (item.changeType === 'code') {
        const after = await (deps.sast ?? ((d: string) => sast.run(d, undefined, { disableNosem: true })))(projectDir);
        return after.findings.map((f) => pseudoAdvisory({ kind: 'sast', ruleId: f.ruleId, path: path.relative(wt!.dir, path.resolve(projectDir, f.path.replace(/^\/src\//, ''))).split(path.sep).join('/'), message: f.message, severity: ((): Severity => (f.severity?.toUpperCase() === 'ERROR' ? 'high' : f.severity?.toUpperCase() === 'WARNING' ? 'moderate' : 'low'))() }));
      }
      const det = await detectDependencyAdvisories(projectDir, { run: deps.run, useOsv: cfg.osv });
      return det.advisories;
    };

    const verify = async (): Promise<VerifyOutcome> => {
    const out = await verifyPatched({
      config: c.config,
      root,
      ecos,
      run: deps.run,
      cfg,
      baseline: c.baseline,
      changeType: item.changeType,
      targetAdvisoryIds: item.advisories.flatMap((a) => [a.id, ...a.aliases]),
      advisoriesBefore: c.advisoriesBefore,
      redetect,
      selection,
      threshold: c.threshold,
      findingDelta: async (advisoriesAfter) => {
        if (item.changeType === 'code' && item.issue) {
          const scan = await scanCode(c.config, root, deps, c.threshold, opts.app);
          const ranBefore = c.detection.sources.filter((d) => d === 'semgrep' || d === 'gitleaks');
          const { delta, warnings } = codeFindingDelta(findingsFromDetection(c.detection), scanFindingOf(item.issue), scan, ranBefore);
          for (const w of warnings) c.log(`[warn] ${item.branch}: ${w}`);
          return delta;
        }
        const target = new Set(item.advisories.flatMap((a) => [a.id, ...a.aliases]).map((s) => s.toUpperCase()));
        const ids = (a: Advisory): string[] => [a.id, ...a.aliases].map((s) => s.toUpperCase());
        const beforeIds = new Set(c.advisoriesBefore.flatMap(ids));
        return {
          targetGone: !advisoriesAfter.some((a) => ids(a).some((i) => target.has(i))),
          newFindings: advisoriesAfter
            .filter((a) => meetsThreshold(a.severity, c.threshold) && !ids(a).some((i) => beforeIds.has(i) || target.has(i)))
            .map((a) => ({ detector: 'advisory', ruleId: a.id, path: a.package })),
          detectorsRun: ['advisory'],
        };
      },
      evidenceDir: itemDir,
      runId: c.runId,
      afterBuild: check,
    });
    // Tests must not have rewritten anything: re-check the allowlist after the run.
    cs = collectChanges(deps.git, wt!.dir, before, scope, true);
    enforce(cs, limits);

    if (item.changeType === 'code') {
      const markers = addedSuppressionMarkers(deps.git, wt!.dir);
      if (markers.length) {
        out.verdict = {
          ...out.verdict,
          verdict: 'CHANGED',
          reasons: [...out.verdict.reasons, { kind: 'suppression-marker', level: 'changed', detail: `the fix adds a suppression marker instead of removing the finding: ${markers.slice(0, 3).join('; ')}` }],
        };
      }
    }
    return out;
    };
    let out = await verify();
    const attempts: NonNullable<ItemReport['attempts']> = [{ attempt: 1, verdict: out.verdict.verdict, reasonKinds: out.verdict.reasons.map((r) => r.kind) }];
    const maxAttempts = Math.min(3, Math.max(1, Math.trunc(cfg.maxFixAttempts ?? 2)));
    const RETRYABLE = new Set(['advisory-unresolved', 'test-regressed']);
    const retryable = (v: VerdictResult): boolean => v.verdict === 'CHANGED' && v.reasons.length > 0 && v.reasons.every((r) => RETRYABLE.has(r.kind));
    let ruleHintsGiven = false;
    while (item.changeType === 'code' && item.issue && attempts.length < maxAttempts && retryable(out.verdict)) {
      const attempt = attempts.length + 1;
      c.log(`[retry] ${item.branch}: attempt ${attempt} (${out.verdict.reasons.map((r) => r.kind).join(', ')})`);
      const target = new Set(item.advisories.flatMap((a) => [a.id, ...a.aliases]));
      const stillReported = out.advisoriesAfter
        .filter((a) => [a.id, ...a.aliases].some((i) => target.has(i)))
        .map((a) => ({ ruleId: item.issue!.ruleId, path: item.issue!.path, ...(item.issue!.line ? { line: item.issue!.line } : {}), message: a.title ?? '' }));
      let ruleHints: string | undefined;
      try {
        ruleHints = semgrepRuleHints(resolveSemgrepConfigs(c.config, c.config.rootDir ?? c.gitTop), item.issue.ruleId);
      } catch {
        /* an unresolvable config gives no hint */
      }
      if (ruleHints) ruleHintsGiven = true;
      const fixer = deps.codeFix ?? resolveCodeFixer(c.config);
      const changed = await applyCodeFix(item.issue, wt.dir, fixer, {
        labels: { item: slug, run: c.runId },
        evidenceDir: itemDir,
        feedback: { attempt, reasons: out.verdict.reasons.map((r) => ({ kind: r.kind, detail: r.detail })), ...(stillReported.length ? { stillReported } : {}), ...(ruleHints ? { ruleHints } : {}) },
      });
      if (!changed) break; // nothing new to judge: the first attempt's verdict stands
      cs = collectChanges(deps.git, wt.dir, before, scope);
      enforce(cs, limits);
      rep.changedFiles = cs.files;
      out = await verify();
      attempts.push({ attempt, verdict: out.verdict.verdict, reasonKinds: out.verdict.reasons.map((r) => r.kind) });
    }
    rep.attempts = attempts;
    if (attempts.length > 1) rep.reviewRequired = { reason: 'passed-after-detector-feedback', attempts: attempts.length, ruleHintsGiven };
    rep.verdict = out.verdict.verdict;
    rep.verdictDetail = out.verdict;
    rep.baseline = c.baseline.summary;
    rep.patched = out.patchedSummary;
    rep.build = { ok: out.build.ok, skipped: out.build.skipped };
    rep.typecheck = { ok: out.typecheck.ok, skipped: out.typecheck.skipped };
    rep.evidence.patchedLedger = out.patchedLedgerPath;
    if (out.findingDelta) rep.findingDelta = out.findingDelta;
    if (item.changeType === 'code') {
      const sastAfter = out.advisoriesAfter.map((a) => a.id);
      rep.sastDelta = { before: c.advisoriesBefore.filter((a) => a.ecosystem === 'sast').length, after: sastAfter.length, new: sastAfter.filter((id) => !c.advisoriesBefore.some((b) => b.id === id)) };
    }
    c.log(`[verdict] ${item.branch}: ${rep.verdict}${out.verdict.reasons.length ? ` (${out.verdict.reasons.map((r) => r.kind).join(', ')})` : ''}`);

    const linked = findingIdsForKeys(opts.findingIdsByItem, linkKeysForRemediateItem(item), c.blockedFindingKeys);
    if (linked.leftOff) c.log('finding links: a finding link was left off');
    if (linked.dropped) c.log('finding links: a finding id was dropped');
    const body = renderPrBody({ runId: c.runId, item, result: rep, verdict: out.verdict, evidenceRel: path.relative(c.gitTop, itemDir).split(path.sep).join('/') }) + renderFindingLinksBlock(linked.ids);
    const bodyPath = path.join(itemDir, 'pr-body.md');
    writeFileSync(bodyPath, body);
    rep.prBodyPath = bodyPath;

    if (opts.dryRun) {
      c.log(`[dry-run] ${item.branch}: not committed; branch removed`);
      return rep;
    }
    const ids = item.advisories.map((a) => a.id).join(', ');
    const subject = item.changeType === 'dependency' ? `bump ${item.candidate.package} ${item.candidate.fromVersion} -> ${item.candidate.toVersion} (${ids})` : `${item.issue?.ruleId} in ${item.issue?.path}`;
    const shipped = ship({
      git: deps.git,
      gh: deps.gh,
      wtDir: wt.dir,
      repoRoot: c.gitTop,
      branch: item.branch,
      scope,
      commitMessage: `fix(${item.changeType === 'dependency' ? 'deps' : 'security'}): ${subject}\n\nSpecGuard remediate run ${c.runId}. Verdict: ${rep.verdict}.\nA person reviews and merges unless the auto-merge policy allowed it (see the pull request comment).` + renderFindingTrailers(linked.ids),
      title: `[SpecGuard${rep.verdict === 'PRESERVED' ? '' : `: ${rep.verdict}`}${rep.reviewRequired ? ': needs review' : ''}] fix: ${subject}`.slice(0, 200),
      bodyPath,
      body,
      verdict: out.verdict.verdict,
      pr: Boolean(opts.pr),
      baseBranch: cfg.baseBranch,
    });
    keepBranch = true;
    rep.commit = shipped.commit;
    rep.pr = { url: shipped.prUrl, draft: shipped.draft, pushed: shipped.pushed, recorded: Boolean(opts.pr) };
    rep.layersLost = out.layersLost;
    if (shipped.pushed && shipped.prUrl && !shipped.draft && opts.autoMerge && rep.reviewRequired) {
      rep.autoMerge = { eligible: false, armed: false, reasons: ['passed only after detector feedback; a person reviews the diff'] };
    } else if (shipped.pushed && shipped.prUrl && !shipped.draft && opts.autoMerge) {
      const decision = autoMergeDecision({
        configEnabled: cfg.autoMerge?.enabled === true,
        flag: opts.autoMerge === true,
        changeType: item.changeType,
        changedFiles: rep.changedFiles.map((f) => f.path),
        candidate: item.candidate,
        denyPackages: cfg.autoMerge?.denyPackages,
        allowMinor: cfg.autoMerge?.allowMinor,
        verdict: out.verdict.verdict,
        verdictReasons: out.verdict.reasons.map((r) => `${r.kind}: ${r.detail}`),
        selectedTests: rep.selectedTests.total,
        layersNotReproven: out.layersLost,
        risk: item.risk.level,
        breaking: item.breaking?.breaking === true,
      });
      rep.autoMerge = { eligible: decision.eligible, armed: false, reasons: decision.failed };
      if (decision.eligible) {
        const armed = armAutoMerge(deps.gh, wt.dir, shipped.prUrl, shipped.base ?? cfg.baseBranch ?? 'main');
        rep.autoMerge.armed = armed.armed;
        if (!armed.armed && armed.reason) rep.autoMerge.reasons.push(armed.reason);
      }
      const note = rep.autoMerge.armed
        ? 'Auto-merge is armed: GitHub merges this pull request when its required checks pass. Every proof was shown to hold again in every layer it was proven in.'
        : `Auto-merge was not armed, so a person merges this one:\n${rep.autoMerge.reasons.map((r) => `- ${r}`).join('\n')}`;
      deps.gh(['pr', 'comment', shipped.prUrl, '--body', `**SpecGuard auto-merge policy**\n\n${note}`], wt.dir); // best effort: the decision is also in the report
      c.log(`[auto-merge] ${item.branch}: ${rep.autoMerge.armed ? 'armed' : `not armed (${rep.autoMerge.reasons[0] ?? 'not eligible'})`}`);
    }
    c.log(shipped.pushed ? `[pr] ${item.branch}: ${shipped.draft ? 'draft ' : ''}PR ${shipped.prUrl ?? 'created'}` : `[branch] ${item.branch}: committed ${shipped.commit.slice(0, 8)} (not pushed)`);
    return rep;
  } catch (err) {
    rep.error = err instanceof Error ? err.message : String(err);
    c.log(`[error] ${item.branch}: ${rep.error}; rolled back`);
    return rep;
  } finally {
    if (wt) {
      removeWorktree(deps.git, wt, !keepBranch);
      const i = c.worktrees.indexOf(wt);
      if (i >= 0) c.worktrees.splice(i, 1);
    }
  }
}
