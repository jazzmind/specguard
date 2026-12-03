/**
 * `specguard security triage`: a cheap-model first pass over open code findings.
 *
 * Each open code item is shown to a fast model with the rule, its weakness class and about 40 lines of the
 * surrounding source. The model says whether it looks like a real flaw, whether a small local change would fix it,
 * and how sure it is. A fixable true positive moves `open` to `planned`, so `security fix --triaged` spends its
 * effort there. Everything else stays `open`: a model never dismisses a finding, only a person does.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { z } from 'zod';

import { AgentWorkPendingError } from '../core/agent-work.js';
import { SEVERITIES, type Severity } from '../core/advisory.js';
import { ExitCode } from '../core/exit-codes.js';
import { llmGenerateObject, resolveTargets } from '../core/llm.js';
import { withLlmLabels } from '../core/llm-runtime.js';
import { fileExists, readFile } from '../core/reader.js';
import { canTransition, isSecretsItem, severityRank, type PlanItem, type PlanSeverity } from '../core/remediation-schema.js';
import type { PipelineResult, SpecGuardConfig } from '../core/types.js';
import { emptyResult } from '../core/types.js';
import { untrusted, withUntrustedNotice } from '../core/untrusted.js';
import { assertSafeTarget } from './remediate/safe-path.js';
import { planStoreFor, readPlan } from './security-plan.js';

/** Lines of source shown on each side of the finding line, and the cap on the characters sent. */
export const CONTEXT_RADIUS = 20;
export const MAX_CONTEXT_CHARS = 6000;
const MAX_MESSAGE_CHARS = 1000;
const MAX_RATIONALE_CHARS = 500;

export const TriageAnswerSchema = z.object({
  verdict: z.enum(['true-positive', 'false-positive', 'uncertain']),
  fixable: z.boolean().describe('True when a small, local code change would plausibly fix it.'),
  confidence: z.number().min(0).max(1),
  // An over-long rationale is cut, not rejected: rejecting it threw away a valid verdict and left the item untriaged.
  rationale: z
    .string()
    .describe('At most 500 characters.')
    .transform((s) => (s.length > MAX_RATIONALE_CHARS ? s.slice(0, MAX_RATIONALE_CHARS - 1) + '…' : s)),
});
export type TriageAnswer = z.output<typeof TriageAnswerSchema>;

const SYSTEM = withUntrustedNotice(
  'You triage one static-analysis finding in source code. Decide whether it is a real security flaw (true-positive), ' +
    'a detector mistake or unreachable/harmless pattern (false-positive), or cannot be told from the context shown (uncertain). ' +
    'Also say whether a small, local change to this code would plausibly fix it. Be conservative: when the context is not enough, answer uncertain. ' +
    'Your answer only orders work for a person; it does not close the finding. Keep the rationale under 500 characters.',
);

export interface SecurityTriageOpts {
  /** Plan id, or `latest` (default). */
  planId?: string;
  /** Triage one item only. */
  item?: string;
  /** At most this many items (highest severity first). */
  max?: number;
  minSeverity?: Severity;
  onLog?: (line: string) => void;
}

/** Lines `line - radius .. line + radius`, clamped to the file; the numbered excerpt, capped in size. */
export function contextWindow(text: string, line: number | undefined, radius = CONTEXT_RADIUS, maxChars = MAX_CONTEXT_CHARS): string {
  const lines = text.split(/\r?\n/);
  const at = Math.min(Math.max(line ?? 1, 1), lines.length);
  const from = Math.max(1, at - radius);
  const to = Math.min(lines.length, at + radius);
  const out: string[] = [];
  let size = 0;
  for (let n = from; n <= to; n += 1) {
    const row = `${n}${n === at ? '>' : ' '} ${lines[n - 1]}`;
    if (size + row.length + 1 > maxChars) {
      out.push('[... truncated]');
      break;
    }
    out.push(row);
    size += row.length + 1;
  }
  return out.join('\n');
}

/** Triage applies to code findings from a detector that reports and can be patched; not secrets, dependencies or specs. */
export function triageable(item: PlanItem): boolean {
  if (item.type !== 'code' || isSecretsItem(item)) return false;
  return (item.findings[0] as { detector?: string } | undefined)?.detector !== 'plugin';
}

/** Whether `--triaged` takes the item: a model judged it a real flaw that a local change can fix. */
export function isTriagedFixable(item: PlanItem): boolean {
  return item.triage?.verdict === 'true-positive' && item.triage.fixable === true;
}

/**
 * Source around a finding, read only through `assertSafeTarget`: a path with a symbolic link in it, or that resolves
 * outside the repository, is never read (a committed link to a credential file must not reach the model).
 */
async function sourceAround(root: string, file: string | undefined, line: number | undefined): Promise<string | undefined> {
  if (!file) return undefined;
  let abs: string;
  try {
    abs = assertSafeTarget(root, file);
  } catch {
    return undefined;
  }
  if (!(await fileExists(abs))) return undefined;
  return contextWindow(await readFile(abs), line);
}

export async function runSecurityTriage(
  config: SpecGuardConfig,
  opts: SecurityTriageOpts = {},
  deps: { now?: () => Date } = {},
): Promise<PipelineResult> {
  const result = emptyResult('security-triage');
  const log = (line: string): void => {
    result.messages.push(line);
    opts.onLog?.(line);
  };
  const root = config.rootDir ?? process.cwd();
  const planId = opts.planId ?? 'latest';
  const plan = readPlan(config, planId);
  if (!plan) {
    result.failed = 1;
    result.exitCode = ExitCode.InternalError;
    log(`no plan "${planId}"; run \`specguard security scan\` first`);
    return result;
  }
  if (opts.minSeverity !== undefined && !(SEVERITIES as readonly string[]).includes(opts.minSeverity)) {
    result.failed = 1;
    result.exitCode = ExitCode.InternalError;
    log(`invalid minimum severity "${opts.minSeverity}"`);
    return result;
  }
  if (opts.item && !plan.items.some((i) => i.id === opts.item)) {
    result.failed = 1;
    result.exitCode = ExitCode.InternalError;
    log(`no item "${opts.item}" in plan ${plan.id}`);
    return result;
  }

  const floor = opts.minSeverity ? severityRank((opts.minSeverity === 'unknown' ? 'low' : opts.minSeverity) as PlanSeverity) : 0;
  const candidates = plan.items
    .filter((i) => (!opts.item || i.id === opts.item) && i.status === 'open' && severityRank(i.severity) >= floor)
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || a.id.localeCompare(b.id));
  const todo: PlanItem[] = [];
  for (const i of candidates) {
    if (triageable(i)) todo.push(i);
    else {
      log(`[skip] ${i.id}: ${i.type === 'secret' || isSecretsItem(i) ? 'a secret is never auto-fixed' : i.type === 'code' ? 'found by a plugin detector' : `a ${i.type} item is not triaged`}`);
      result.skipped += 1;
    }
  }
  const chosen = opts.max !== undefined && opts.max >= 0 ? todo.slice(0, opts.max) : todo;
  if (chosen.length === 0) {
    log('nothing to triage: no open code items');
    return result;
  }
  if (config.llm.provider === 'none') {
    result.skipped += chosen.length;
    result.exitCode = ExitCode.InternalError;
    log('triage needs a model and none is configured (llm.provider is "none"); items left untouched');
    return result;
  }

  const target = resolveTargets({ provider: config.llm.provider, model: config.llm.model, apiKeyEnv: config.llm.apiKeyEnv, pipeline: 'security-triage' })[0];
  const modelName = target?.model ?? config.llm.model;
  const now = (): string => (deps.now?.() ?? new Date()).toISOString();
  const verdicts = new Map<string, { answer: TriageAnswer; at: string }>();
  let pending = false;
  let budget: string | undefined;

  for (const item of chosen) {
    const f = item.findings[0];
    const cat = item.category;
    const src = await sourceAround(root, f?.file, f?.line);
    const prompt = [
      `Rule: ${f?.ruleId ?? 'unknown'}`,
      `Weakness class: ${cat?.class ?? 'other'}${cat?.cwe?.length ? ` (${cat.cwe.join(', ')})` : ''}`,
      `Severity: ${item.severity}`,
      `Location: ${f?.file ?? 'unknown'}${f?.line ? `:${f.line}` : ''}`,
      `Detector message:\n${untrusted('finding', (f?.message ?? item.summary).slice(0, MAX_MESSAGE_CHARS))}`,
      src !== undefined ? `Source around the finding (line marked with >):\n${untrusted('source', src)}` : 'The source file could not be read; judge from the message alone and prefer uncertain.',
    ].join('\n\n');
    try {
      const answer = await withLlmLabels(
        { phase: 'triage', rule: f?.ruleId, category: cat?.class, severity: item.severity, item: item.id },
        () =>
          llmGenerateObject({
            provider: config.llm.provider,
            model: config.llm.model,
            apiKeyEnv: config.llm.apiKeyEnv,
            pipeline: 'security-triage',
            system: SYSTEM,
            prompt,
            schema: TriageAnswerSchema,
          }),
      );
      verdicts.set(item.id, { answer, at: now() });
    } catch (err) {
      if (err instanceof AgentWorkPendingError) {
        pending = true;
        continue;
      }
      if ((err as { exitCode?: number } | null)?.exitCode === ExitCode.BudgetExceeded) {
        budget = err instanceof Error ? err.message : String(err);
        break;
      }
      result.failed += 1;
      result.items.push({ key: item.id, status: 'failed', message: `triage failed: ${err instanceof Error ? err.message : String(err)}` });
      log(`[warn] ${item.id}: triage failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (verdicts.size > 0) {
    // Applied to the plan as it is now: a tracker may have changed an item while the model ran.
    const updated = await planStoreFor(config).update(plan.id, (current) => {
      for (const [id, { answer, at }] of verdicts) {
        const item = current.items.find((i) => i.id === id);
        if (!item) continue;
        item.triage = { verdict: answer.verdict, fixable: answer.fixable, confidence: answer.confidence, rationale: answer.rationale, model: modelName, at };
        if (item.status === 'open' && answer.verdict === 'true-positive' && answer.fixable && canTransition('open', 'planned')) {
          item.statusHistory.push({ status: 'planned', at, by: 'specguard', note: `triage: true-positive (conf ${answer.confidence.toFixed(2)})` });
          item.status = 'planned';
        }
      }
    });
    if (updated === null) throw new Error(`plan ${plan.id} can no longer be read; triage results were not saved`);
  }

  for (const [id, { answer }] of verdicts) {
    const moved = answer.verdict === 'true-positive' && answer.fixable;
    result.updated += 1;
    result.items.push({ key: id, status: 'updated', message: `${answer.verdict}${answer.fixable ? ', fixable' : ''} (conf ${answer.confidence.toFixed(2)}): ${answer.rationale}` });
    log(`${id}: ${answer.verdict}${answer.fixable ? ', fixable' : ''} (conf ${answer.confidence.toFixed(2)})${moved ? ' -> planned' : ' (stays open)'}`);
  }
  if (budget) {
    log(`${budget}`);
    log(`triage stopped early: ${chosen.length - verdicts.size} item(s) not triaged`);
    result.exitCode = ExitCode.BudgetExceeded;
  } else if (pending) {
    log('triage is waiting for the host agent: answer the pending requests (`specguard agent pending`) and run it again');
    result.exitCode = ExitCode.AgentWorkPending;
  } else if (result.failed > 0 && verdicts.size === 0) {
    result.exitCode = ExitCode.InternalError;
  }
  log(`security triage: ${verdicts.size} of ${chosen.length} item(s) triaged; plan ${plan.id}`);
  return result;
}
