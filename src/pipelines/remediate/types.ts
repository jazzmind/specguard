/**
 * Shared types for the remediate pipeline and its injectable seams.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import type { Advisory, Candidate, Severity } from '../../core/advisory.js';
import type { Verdict, VerdictResult } from '../../core/behavior-verdict.js';
import type { CommandRunner } from '../../core/ecosystems/index.js';
import type { SastResult } from '../security.js';

export type ChangeType = 'dependency' | 'code';

/** Result of one git or gh invocation. */
export interface ExecResult {
  stdout: string;
  stderr: string;
  status: number;
}
/** Synchronous git/gh runner. Tests inject a fake `gh` and a local bare remote. */
export type Exec = (args: string[], cwd: string) => ExecResult;

export type HttpGet = (url: string, headers?: Record<string, string>) => Promise<{ status: number; text: string }>;

/** Everything with side effects, in one injectable bag. */
export interface RemediateDeps {
  run: CommandRunner;
  git: Exec;
  gh: Exec;
  http: HttpGet;
  /** Semgrep seam. Default: the security pipeline's `sast.run`. */
  sast?: (dir: string) => Promise<SastResult>;
  /** gitleaks via the command runner is used when absent. */
  now: () => Date;
  /** Build a temp directory path root. Default os.tmpdir(). */
  tmpRoot?: string;
  /** Disables the LLM analysis entirely (budget exhausted, offline). */
  llm?: boolean;
  /** Code fixer for Semgrep findings. Default: the LLM-backed fixer. */
  codeFix?: import('./apply.js').CodeFixer;
}

export interface RemediateOpts {
  scanOnly?: boolean;
  advisory?: string;
  minSeverity?: Severity;
  allowMajor?: boolean;
  /** Ledger the baseline snapshot starts from. Default: `paths.proofLedger` or `.specguard/proofs.json`. */
  ledger?: string;
  /** `true` push + `gh pr create`; `false` leave the branch; undefined leaves the branch (same as `false`). */
  pr?: boolean;
  dryRun?: boolean;
  /** Skip the (slow) LLM breaking-change analysis. */
  noLlm?: boolean;
  /** Run id override (tests). */
  runId?: string;
  /** Restrict to one app. */
  app?: string;
  /** Ignore a fresh lock (never the default). */
  force?: boolean;
  /** Arm GitHub auto-merge on pull requests the policy allows (also needs `remediate.autoMerge.enabled`). */
  autoMerge?: boolean;
  /**
   * Plan only the findings with these remediation ids (an advisory id or alias, or `semgrep:<rule>@<path>[:<line>]`). Detection and the
   * re-scan baseline still see everything, so the finding delta of the one fix stays meaningful; other findings are never planned.
   */
  onlyIds?: readonly string[];
  /** Called with progress lines. */
  onLog?: (line: string) => void;
  /**
   * Finding ids keyed by the shared finding-link key (repository, ecosystem, package
   * and advisory id, or rule, file and line). The loop names only the ids stored
   * under the keys of the item it is shipping. An item that is not in the map gets no
   * trailer and no block. Absent for a plain remediate or an app repair.
   */
  findingIdsByItem?: Readonly<Record<string, readonly string[]>>;
  /**
   * Keys that more than one plan item produced. A fix whose key is here gets no
   * trailer and no block.
   */
  ambiguousFindingKeys?: readonly string[];
}

export type FindingKind = 'dependency' | 'sast' | 'secret';

export interface SastIssue {
  kind: 'sast';
  ruleId: string;
  path: string;
  line?: number;
  message: string;
  severity: Severity;
  cwe?: string[];
  owasp?: string[];
}
export interface SecretIssue {
  kind: 'secret';
  ruleId: string;
  path: string;
  line?: number;
  message: string;
}

export interface DetectionReport {
  advisories: Advisory[];
  suppressed: Array<{ id: string; reason: string; expires?: string }>;
  belowThreshold: Advisory[];
  sast: SastIssue[];
  secrets: SecretIssue[];
  warnings: string[];
  sources: string[];
  threshold: Severity;
}

export interface PlanItem {
  advisories: Advisory[];
  candidate: Candidate;
  /** Other acceptable candidates, smallest first. */
  alternatives: Candidate[];
  branch: string;
  changeType: ChangeType;
  risk: RiskScore;
  breaking?: BreakingAnalysis;
  changelog?: string;
  /** Set for code fixes: the Semgrep finding to patch. */
  issue?: SastIssue;
  skip?: string;
}

export interface RiskScore {
  score: number;
  level: 'low' | 'medium' | 'high';
  factors: string[];
}

export interface BreakingAnalysis {
  summary: string;
  breaking: boolean;
  items: string[];
  confidence: 'low' | 'medium' | 'high';
  /** `llm` when the LLM layer answered; `heuristic` otherwise. */
  source: 'llm' | 'heuristic';
}

export interface FileChange {
  path: string;
  additions: number;
  deletions: number;
}

export interface TestSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  parsed: boolean;
  commands: string[];
}

export interface RemediationReport {
  runId: string;
  startedAt: string;
  mode: 'scan-only' | 'dry-run' | 'full';
  baseCommit?: string;
  detection: DetectionReport;
  plan: Array<Pick<PlanItem, 'branch' | 'changeType' | 'risk' | 'breaking' | 'skip'> & { advisoryIds: string[]; candidate: Candidate }>;
  results: ItemReport[];
}

export interface ItemReport {
  branch: string;
  advisoryIds: string[];
  verdict?: Verdict;
  verdictDetail?: VerdictResult;
  changedFiles: FileChange[];
  /** Fix attempts for a code finding: the first, and a retry made with the verification feedback. */
  /** Set when the item passed only after a retry made with detector feedback: a person must read the diff; never auto-promoted or auto-merged. */
  reviewRequired?: { reason: 'passed-after-detector-feedback'; attempts: number; ruleHintsGiven: boolean };
  attempts?: Array<{ attempt: number; verdict: Verdict; reasonKinds: string[] }>;
  selectedTests: { claimTagged: number; importing: number; total: number; files: string[] };
  baseline?: TestSummary;
  patched?: TestSummary;
  build?: { ok: boolean; skipped?: boolean };
  typecheck?: { ok: boolean; skipped?: boolean };
  sastDelta?: { before: number; after: number; new: string[] };
  /** What the fix did to the findings: was the target removed, did anything new appear, which detectors ran. */
  findingDelta?: import('../../core/remediation-schema.js').FindingDelta;
  evidence: Record<string, string>;
  prBodyPath?: string;
  pr?: { url?: string; draft: boolean; pushed: boolean; recorded?: boolean };
  /** Claims proven in some layer before the change and not after it. Empty when every proof held. */
  layersLost?: Array<{ claim: string; layers: string[] }>;
  /** What the auto-merge policy decided, and whether GitHub auto-merge was armed. Absent unless it was asked for. */
  autoMerge?: { eligible: boolean; armed: boolean; reasons: string[] };
  commit?: string;
  skipped?: string;
  error?: string;
}
