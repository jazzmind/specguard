/**
 * The RemediationPlan: the one stable shape in which SpecGuard hands security
 * findings to other systems (trackers, bots, dashboards).
 *
 * A plan is a list of items. Each item says what was found, where, which
 * capability and requirements it touches, what kind of change would fix it,
 * which claims must stay proven afterwards, and where it stands in a fixed
 * lifecycle. Other systems read plans from `.specguard/security/plans/` or the
 * API, and report progress back with `security plan set-status`.
 *
 * Defined with zod/v4 so the JSON Schema published at
 * `schemas/remediation-plan.v1.json` is generated from this definition rather
 * than written by hand. Objects are loose: a consuming system may add its own
 * fields to a plan it stores.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { z } from 'zod/v4';

import { FINDING_CLASSES } from './finding-taxonomy.js';

export const SEVERITY_LEVELS = ['critical', 'high', 'moderate', 'low', 'info'] as const;
export type PlanSeverity = (typeof SEVERITY_LEVELS)[number];

export const ITEM_TYPES = ['spec', 'code', 'dependency', 'secret'] as const;
export const CHANGE_TYPES = ['code', 'spec', 'dependency', 'config'] as const;
export const DETECTORS = ['advisory', 'semgrep', 'gitleaks', 'spec-review', 'plugin'] as const;
export const ITEM_STATUSES = ['open', 'planned', 'in-progress', 'fixed', 'verified', 'wont-fix'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const FindingCategorySchema = z.object({
  class: z.enum(FINDING_CLASSES).describe('Weakness class.'),
  cwe: z.array(z.string()).optional().describe('CWE ids, such as `CWE-89`.'),
  owasp: z.array(z.string()).optional().describe('OWASP Top 10 ids, such as `A03:2021`.'),
});

export const TRIAGE_VERDICTS = ['true-positive', 'false-positive', 'uncertain'] as const;

export const TriageSchema = z.looseObject({
  verdict: z.enum(TRIAGE_VERDICTS),
  fixable: z.boolean().describe('Whether a small, local code change would plausibly fix it.'),
  confidence: z.number().min(0).max(1),
  rationale: z.string(),
  model: z.string().describe('The model that judged it.'),
  at: z.string().describe('ISO 8601 timestamp.'),
});

export const FindingRefSchema = z.looseObject({
  id: z.string().describe('Stable id of the finding in its detector, such as an advisory id or a rule id plus location.'),
  detector: z.enum(DETECTORS),
  ruleId: z.string().optional(),
  source: z.string().optional().describe('For detector `plugin`: the id of the plugin detector that found it.'),
  message: z.string(),
  file: z.string().optional().describe('Repo-relative path.'),
  line: z.number().int().optional(),
  ecosystem: z.string().optional().describe('Package ecosystem, for a dependency finding.'),
  package: z.string().optional().describe('Package name, for a dependency finding.'),
  repo: z.string().optional().describe('Project directory relative to the config root. Empty or absent: the root.'),
  category: FindingCategorySchema.optional().describe('Weakness class and CWE/OWASP ids. Metadata only: never part of the fingerprint.'),
});

export const FindingDeltaSchema = z.looseObject({
  targetGone: z.boolean().describe('The target finding occurs at least once less after the fix than before it (multiset count by detector, rule, path and message).'),
  newFindings: z.array(
    z.looseObject({
      detector: z.string(),
      ruleId: z.string().optional(),
      path: z.string().optional(),
      category: FindingCategorySchema.optional(),
    }),
  ).describe('Findings the fix introduced, Semgrep and secrets included. Never carries a secret value.'),
  detectorsRun: z.array(z.string()).describe('Detectors that actually ran on the patched tree. One that was missing or failed is absent, so its silence proves nothing.'),
});

export const FixEvidenceSchema = z.looseObject({
  runId: z.string(),
  branch: z.string(),
  commit: z.string().optional(),
  verdict: z.enum(['PRESERVED', 'CHANGED', 'INCONCLUSIVE']),
  testsBefore: z.number().int().optional().describe('Tests in the baseline run.'),
  testsAfter: z.number().int().optional().describe('Tests in the patched full run.'),
  findingDelta: FindingDeltaSchema,
  report: z.string().describe('Path of the remediation evidence JSON for the run.'),
});

export const StatusChangeSchema = z.looseObject({
  status: z.enum(ITEM_STATUSES),
  at: z.string().describe('ISO 8601 timestamp.'),
  by: z.string().optional(),
  note: z.string().optional(),
  evidence: FixEvidenceSchema.optional().describe('Set on a `fixed` change made by `security fix`: why the fix can be trusted.'),
});

export const PlanItemSchema = z.looseObject({
  id: z.string().describe('Stable across scans: derived from what was found, not from when.'),
  title: z.string(),
  severity: z.enum(SEVERITY_LEVELS),
  type: z.enum(ITEM_TYPES).describe('What kind of finding this is.'),
  change: z.enum(CHANGE_TYPES).describe('What kind of change would fix it.'),
  summary: z.string().describe('The proposed change, in a sentence or two.'),
  findings: z.array(FindingRefSchema),
  capability: z.string().optional().describe('Id of the capability spec the finding falls under.'),
  unit: z.string().optional().describe('Key of the workspace unit (a repo or a monorepo package) the affected files are in, when the project has a workspace manifest.'),
  claims: z.array(z.string()).describe('Claim refs (`specKey#claimId`) the finding bears on.'),
  files: z.array(z.string()).describe('Repo-relative paths a fix would touch.'),
  verify: z.looseObject({
    scope: z.enum(['listed', 'all-proven']).describe('`listed`: the claims below. `all-proven`: every claim proven now.'),
    claims: z.array(z.string()).describe('Claim refs that must still be proven after the fix.'),
  }),
  status: z.enum(ITEM_STATUSES),
  statusHistory: z.array(StatusChangeSchema),
  category: FindingCategorySchema.optional().describe('The highest-ranked class across the item\'s findings, with their CWE and OWASP ids. Never part of the fingerprint.'),
  triage: TriageSchema.optional().describe('A model\'s first-pass judgement of a code finding. Advisory only: it never dismisses an item.'),
  externalRef: z.string().optional().describe('Id of this item in an external tracker.'),
  fingerprint: z.string().describe('Hash of the finding; equal fingerprints across scans are the same item.'),
});

export const RemediationPlanSchema = z.looseObject({
  version: z.literal(1),
  id: z.string(),
  createdAt: z.string().describe('ISO 8601 timestamp.'),
  tool: z.looseObject({ name: z.literal('specguard'), version: z.string().optional() }),
  previous: z.string().optional().describe('Id of the plan this scan carried statuses over from.'),
  items: z.array(PlanItemSchema),
});

export type PlanItem = z.infer<typeof PlanItemSchema>;
export type RemediationPlan = z.infer<typeof RemediationPlanSchema>;
export type FixEvidence = z.infer<typeof FixEvidenceSchema>;
export type FindingDelta = z.infer<typeof FindingDeltaSchema>;
export type FindingRef = z.infer<typeof FindingRefSchema>;

/**
 * The lifecycle. An item can always be reopened; `verified` is only reachable
 * from `fixed`; closing as `wont-fix` is possible from any open state.
 */
const TRANSITIONS: Record<ItemStatus, readonly ItemStatus[]> = {
  open: ['planned', 'in-progress', 'fixed', 'wont-fix'],
  planned: ['open', 'in-progress', 'fixed', 'wont-fix'],
  'in-progress': ['open', 'planned', 'fixed', 'wont-fix'],
  fixed: ['open', 'verified'],
  verified: ['open'],
  'wont-fix': ['open'],
};

export function canTransition(from: ItemStatus, to: ItemStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

/** Statuses that still need work. */
export const UNRESOLVED: readonly ItemStatus[] = ['open', 'planned', 'in-progress'];

const SEVERITY_RANK: Record<PlanSeverity, number> = { critical: 4, high: 3, moderate: 2, low: 1, info: 0 };
export const severityRank = (s: PlanSeverity): number => SEVERITY_RANK[s];

export const PLAN_SCHEMA_FILE = 'schemas/remediation-plan.v1.json';

/** The JSON Schema other systems validate plans against. */
export function remediationPlanJsonSchema(): Record<string, unknown> {
  return {
    ...(z.toJSONSchema(RemediationPlanSchema) as Record<string, unknown>),
    $id: 'https://specguard.dev/schemas/remediation-plan.v1.json',
    title: 'SpecGuard RemediationPlan v1',
  };
}

/**
 * Secrets are never auto-fixed, whichever detector found them: the item is a secret, its class (or any of its findings') is
 * `secrets` (a Semgrep hardcoded-credential rule included), or a finding came from gitleaks.
 */
export function isSecretsItem(item: PlanItem): boolean {
  if (item.type === 'secret' || item.category?.class === 'secrets') return true;
  return item.findings.some((f) => f.category?.class === 'secrets' || (f as { detector?: string }).detector === 'gitleaks');
}

/** Files (as plan paths) that hold a gitleaks finding: no code fix may touch them. */
export function secretFiles(plan: Pick<RemediationPlan, 'items'>): Set<string> {
  const out = new Set<string>();
  for (const i of plan.items) {
    for (const f of i.findings) {
      if (f.file && ((f as { detector?: string }).detector === 'gitleaks' || i.type === 'secret')) out.add(f.file);
    }
  }
  return out;
}
