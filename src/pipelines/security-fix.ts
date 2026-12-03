/**
 * `specguard security fix`: execute plan items with the remediation executor.
 *
 * The executor (`remediate`: temporary git worktree, patch, re-run the tests,
 * compare proof results before and after) is unchanged. This layer selects
 * the plan's dependency and code items, runs it once, and moves each item's
 * status according to what happened to its branch.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import type { Severity } from '../core/advisory.js';
import { ExitCode } from '../core/exit-codes.js';
import { canTransition, isSecretsItem, secretFiles, type FixEvidence, type ItemStatus, type PlanItem, type RemediationPlan } from '../core/remediation-schema.js';
import type { PipelineResult, SpecGuardConfig } from '../core/types.js';
import { emptyResult } from '../core/types.js';
import { findingIdsByKey, linkKeyForPlanItem } from './remediate/finding-links.js';
import { realGit } from './remediate/git.js';
import { runRemediate, type RemediateResult } from './remediate/index.js';
import type { Exec, ItemReport, RemediateDeps } from './remediate/types.js';
import { planStoreFor, readPlan } from './security-plan.js';
import { isTriagedFixable } from './security-triage.js';

/**
 * Apply status moves to the plan as it is now on disk. `fix` runs for minutes; a tracker may
 * have set an external reference or a status meanwhile, and rewriting the plan it read at the
 * start would undo that. A move is applied only when the item is still in the status `fix` left it in.
 */
async function applyMoves(
  config: SpecGuardConfig,
  planId: string,
  moves: Array<{ id: string; expect: ItemStatus; to: ItemStatus; note: string; evidence?: FixEvidence; then?: { to: ItemStatus; note: string } }>,
  log: (line: string) => void,
): Promise<void> {
  const updated = await planStoreFor(config).update(planId, (current) => {
    for (const m of moves) {
      const item = current.items.find((i) => i.id === m.id);
      if (!item) continue;
      if (item.status !== m.expect) {
        log(`[note] ${item.id} was moved to ${item.status} while the fix ran; left as is (${m.note})`);
        continue;
      }
      move(item, m.to, m.note, m.evidence);
      if (m.then) move(item, m.then.to, m.then.note, m.evidence);
    }
  });
  if (updated === null) throw new Error(`plan ${planId} can no longer be read; its items were not updated`);
}

export interface SecurityFixOpts {
  /** Plan id, or `latest` (default). */
  planId?: string;
  /** Fix one item only. */
  item?: string;
  /** Only items a model triaged as a fixable true positive (see `security triage`). */
  triaged?: boolean;
  pr?: boolean;
  dryRun?: boolean;
  noLlm?: boolean;
  /** Move a fixed item to `verified` when the evidence supports it: PRESERVED, target gone, nothing new, tests selected. */
  verify?: boolean;
  allowMajor?: boolean;
  ledger?: string;
  app?: string;
  onLog?: (line: string) => void;
}

export type RemediateFn = (config: SpecGuardConfig, opts: Parameters<typeof runRemediate>[1], deps?: Partial<RemediateDeps>) => Promise<RemediateResult>;

const FIXABLE: ReadonlyArray<PlanItem['type']> = ['dependency', 'code'];

/** The id remediate gives a finding: the advisory id, or `semgrep:<rule>@<path>` for code. */
export function remediationId(item: PlanItem): string | undefined {
  const f = item.findings[0];
  if (!f) return undefined;
  return item.type === 'code' ? `semgrep:${f.ruleId ?? ''}@${f.file ?? ''}` : f.id;
}

/** Every remediation id of an item's findings (an item may group several findings); a code id carries its line, as two findings of one rule in one file are different items. */
export function remediationIds(item: PlanItem): string[] {
  return item.findings.flatMap((f) => (item.type === 'code' ? [`semgrep:${f.ruleId ?? ''}@${f.file ?? ''}${f.line ? `:${f.line}` : ''}`] : f.id ? [f.id] : []));
}

/** `origin`'s URL, or undefined when git cannot read it. A failure here must not stop the fix. */
function originUrl(git: Exec, cwd: string): string | undefined {
  try {
    const result = git(['remote', 'get-url', 'origin'], cwd);
    if (result.status !== 0) return undefined;
    const url = result.stdout.trim();
    return url || undefined;
  } catch {
    // Missing git, or a remote read that throws, is the same as an unreadable origin.
    return undefined;
  }
}

const advisorySeverity = (s: PlanItem['severity']): Severity => (s === 'info' ? 'low' : s);

function move(item: PlanItem, to: ItemStatus, note: string, evidence?: FixEvidence): void {
  if (!canTransition(item.status, to)) return;
  // The note matters even when the status does not change: it is how a tracker learns the branch and the verdict.
  item.statusHistory.push({ status: to, at: new Date().toISOString(), by: 'specguard', note, ...(evidence ? { evidence } : {}) });
  item.status = to;
}

/**
 * Why a PRESERVED fix is not yet `verified`, or undefined when the evidence supports it. Verified needs the
 * target finding gone, no new finding (secrets included), the behaviour verdict PRESERVED and at least one test
 * selected for the change, so "no tests ran" can never read as "nothing broke".
 */
export function unverifiedBecause(hit: ItemReport, evidence: FixEvidence | undefined): string | undefined {
  if (hit.verdict !== 'PRESERVED') return `verdict is ${hit.verdict ?? 'unknown'}`;
  if (hit.reviewRequired) return 'passed only after detector feedback; review the diff';
  if (!evidence) return 'no finding re-scan evidence was produced';
  const d = evidence.findingDelta;
  const isCode = hit.advisoryIds.some((id) => id.startsWith('semgrep:'));
  const missing = (isCode ? ['semgrep', 'gitleaks'] : ['advisory']).filter((x) => !d.detectorsRun.includes(x));
  if (missing.length) return `${missing.join(' and ')} did not run on the patched tree, so its silence proves nothing`;
  if (!d.targetGone) return 'the target finding was not confirmed gone (the detector may not have run on the patched tree)';
  if (d.newFindings.length > 0) return `${d.newFindings.length} new finding(s) appeared`;
  if (hit.selectedTests.total < 1) return 'no test was selected for this change';
  return undefined;
}

export async function runSecurityFix(
  config: SpecGuardConfig,
  opts: SecurityFixOpts = {},
  deps: Partial<RemediateDeps> = {},
  remediate: RemediateFn = runRemediate,
): Promise<PipelineResult> {
  const result = emptyResult('security-fix');
  const log = (line: string): void => {
    result.messages.push(line);
    opts.onLog?.(line);
  };
  const plan: RemediationPlan | null = readPlan(config, opts.planId ?? 'latest');
  if (!plan) {
    result.failed = 1;
    result.exitCode = ExitCode.InternalError;
    log(`no plan "${opts.planId ?? 'latest'}"; run \`specguard security scan\` first`);
    return result;
  }

  const chosen = opts.item ? plan.items.filter((i) => i.id === opts.item) : plan.items;
  if (opts.item && chosen.length === 0) {
    result.failed = 1;
    result.exitCode = ExitCode.InternalError;
    log(`no item "${opts.item}" in plan ${plan.id}`);
    return result;
  }
  const fromPlugin = (i: PlanItem): boolean => (i.findings[0] as { detector?: string } | undefined)?.detector === 'plugin';
  const secretPaths = secretFiles(plan);
  const onSecretFile = (i: PlanItem): boolean => i.type === 'code' && i.findings.some((f) => f.file !== undefined && secretPaths.has(f.file));
  const fixable = (i: PlanItem): boolean => FIXABLE.includes(i.type) && !fromPlugin(i) && !isSecretsItem(i) && !onSecretFile(i);
  const selected = chosen.filter((i) => fixable(i) && (i.status === 'open' || i.status === 'planned') && (!opts.triaged || isTriagedFixable(i)));
  for (const i of chosen) {
    if (fixable(i)) continue;
    log(`[skip] ${i.id}: ${i.type === 'spec' ? 'a spec-level finding is fixed by changing the spec; then `security plan set-status`' : fromPlugin(i) ? 'found by a plugin detector, which reports but does not patch; fix it by hand, then `security plan set-status`' : onSecretFile(i) && !isSecretsItem(i) ? 'the file also holds a secret finding; a code fix there is refused until the secret is rotated by a person' : 'a secret needs rotation by a person; it is reported, never patched'}`);
    result.skipped += 1;
  }
  if (selected.length === 0) {
    log('nothing to fix automatically');
    return result;
  }

  // One run covers every selected item; a single dependency item narrows it to its advisory.
  const only = selected.length === 1 && selected[0].type === 'dependency' ? remediationId(selected[0]) : undefined;
  const lowest = selected.map((i) => advisorySeverity(i.severity)).sort((a, b) => (['critical', 'high', 'moderate', 'low', 'unknown'].indexOf(b) - ['critical', 'high', 'moderate', 'low', 'unknown'].indexOf(a)))[0];

  const before = new Map(selected.map((i) => [i.id, i.status]));
  if (!opts.dryRun) {
    await applyMoves(config, plan.id, selected.map((i) => ({ id: i.id, expect: i.status, to: 'in-progress' as const, note: 'remediation started' })), log);
  }
  let run: RemediateResult;
  const linked = findingIdsByKey(
    originUrl(deps.git ?? realGit, config.rootDir ?? process.cwd()),
    selected.flatMap((item) => {
      const key = linkKeyForPlanItem(item);
      return key ? [{ key, fingerprint: item.fingerprint }] : [];
    }),
  );
  if (linked.reason) log(linked.reason);
  if (linked.dropped) log('finding links: a finding id was dropped');
  try {
    run = await remediate(
      config,
      {
        advisory: only,
        // `--item` (and `--triaged`) name what to fix: only the selected items' findings are planned, not every other finding at the threshold.
        ...(opts.item || opts.triaged ? { onlyIds: selected.flatMap(remediationIds) } : {}),
        minSeverity: lowest,
        allowMajor: opts.allowMajor,
        ledger: opts.ledger,
        pr: opts.pr,
        dryRun: opts.dryRun,
        noLlm: opts.noLlm,
        app: opts.app,
        onLog: opts.onLog,
        ...(linked.byItem ? { findingIdsByItem: linked.byItem } : {}),
        ...(linked.ambiguous && linked.ambiguous.length > 0 ? { ambiguousFindingKeys: linked.ambiguous } : {}),
      },
      deps,
    );
  } catch (err) {
    // A crash must not strand the items in `in-progress`, where nothing would pick them up again.
    if (!opts.dryRun) {
      const why = `remediation did not finish: ${err instanceof Error ? err.message : String(err)}`;
      await applyMoves(config, plan.id, selected.map((i) => ({ id: i.id, expect: 'in-progress' as const, to: before.get(i.id) ?? 'open', note: why })), log).catch(() => undefined);
    }
    throw err;
  }
  for (const m of run.messages) if (!opts.onLog) result.messages.push(m);

  const reports: ItemReport[] = run.report?.results ?? [];
  const moves: Array<{ id: string; expect: ItemStatus; to: ItemStatus; note: string; evidence?: FixEvidence; then?: { to: ItemStatus; note: string } }> = [];
  for (const item of selected) {
    const id = remediationId(item);
    const hit = reports.find((r) => id !== undefined && r.advisoryIds.includes(id));
    let note: string;
    let to: ItemStatus;
    let evidence: FixEvidence | undefined;
    let then: { to: ItemStatus; note: string } | undefined;
    if (!hit) {
      to = 'open';
      note = 'not attempted in this run (outside the advisory limit, below the threshold, or not detected)';
    } else if (hit.error) {
      to = 'open';
      note = `remediation failed: ${hit.error}`;
    } else if (hit.skipped) {
      to = 'planned';
      note = `skipped: ${hit.skipped}`;
    } else if (hit.verdict === 'PRESERVED') {
      to = 'fixed';
      note = `branch ${hit.branch}${hit.pr?.url ? ` (${hit.pr.url})` : ''}; behaviour preserved`;
      if (hit.findingDelta) {
        evidence = {
          runId: run.report?.runId ?? '',
          branch: hit.branch,
          ...(hit.commit ? { commit: hit.commit } : {}),
          verdict: hit.verdict,
          ...(hit.baseline ? { testsBefore: hit.baseline.total } : {}),
          ...(hit.patched ? { testsAfter: hit.patched.total } : {}),
          findingDelta: hit.findingDelta,
          report: run.reportPath ?? '',
        };
      }
      if (opts.verify) {
        const why = unverifiedBecause(hit, evidence);
        if (why) note += `; not verified: ${why}`;
        else then = { to: 'verified', note: `verified: target finding gone, no new findings (detectors: ${evidence!.findingDelta.detectorsRun.join(', ')}), ${hit.selectedTests.total} test(s) selected, behaviour preserved` };
      }
    } else {
      to = 'in-progress';
      note = `branch ${hit.branch}; verdict ${hit.verdict ?? 'unknown'}: review before merging`;
    }
    if (!opts.dryRun) moves.push({ id: item.id, expect: 'in-progress', to, note, ...(evidence ? { evidence } : {}), ...(then ? { then } : {}) });
    result.items.push({ key: item.id, status: to === 'fixed' ? 'updated' : to === 'open' ? 'failed' : 'skipped', message: note });
    if (to === 'fixed') result.updated += 1;
    else if (to === 'open') result.failed += 1;
    else result.skipped += 1;
    log(`${item.id}: ${then ? then.to : to} (${then ? then.note : note})`);
  }
  if (!opts.dryRun) await applyMoves(config, plan.id, moves, log);
  result.exitCode = run.exitCode;
  return result;
}
