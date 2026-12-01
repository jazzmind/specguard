/**
 * The two branch-aware read routes of the team server: the plan in a branch's newest snapshot, and the same plan as
 * SARIF. They are plain reads, so they inherit everything the API does for any project read (project scoping, the
 * secret redactor, rate limits); a snapshot is only ever written through the publish route, which needs a maintainer.
 *
 * Spec: specs/capabilities/gate-publish-anywhere.md
 */
import type { RemediationPlan } from '../../core/remediation-schema.js';
import { sarifText } from '../../core/sarif.js';
import type { ApiResponse } from '../api.js';
import type { ProjectRegistry, ProjectSource } from '../project.js';

const json = (status: number, value: unknown): ApiResponse => ({ status, type: 'application/json; charset=utf-8', body: JSON.stringify(value) });

type Found = NonNullable<Awaited<ReturnType<NonNullable<ProjectRegistry['latestOnBranch']>>>>;

/** The newest snapshot a branch has, or the response that says why there is none. */
async function onBranch(registry: ProjectRegistry, project: ProjectSource, branch: string): Promise<{ found: Found } | { refusal: ApiResponse }> {
  if (branch === '') return { refusal: json(400, { error: 'branch must name a branch' }) };
  const found = await registry.latestOnBranch?.(project.name, branch);
  return found ? { found } : { refusal: json(404, { error: `no snapshot for branch "${branch}" of project "${project.name}"` }) };
}

/** `GET /security/plans/latest?branch=`: the plan in the branch's newest snapshot, with where it came from. */
export async function branchPlan(registry: ProjectRegistry, project: ProjectSource, branch: string): Promise<ApiResponse> {
  const got = await onBranch(registry, project, branch);
  if ('refusal' in got) return got.refusal;
  const { record, snapshot } = got.found;
  return json(200, {
    project: project.name,
    branch,
    ...(snapshot.commit ? { commit: snapshot.commit } : {}),
    // A snapshot stored before runners were recorded has none.
    runner: snapshot.runner ?? { kind: 'unknown' },
    origin: snapshot.origin,
    receivedAt: record.receivedAt ?? record.createdAt,
    ...(record.publishedBy ? { publishedBy: record.publishedBy } : {}),
    plan: snapshot.plans[0] ?? null,
  });
}

/** `GET /security/sarif[?branch=]`: unresolved plan items as SARIF, from a branch's newest snapshot or, without a branch, the project's plan. */
export async function branchSarif(registry: ProjectRegistry, project: ProjectSource, branch: string | undefined): Promise<ApiResponse> {
  let plan: RemediationPlan | null;
  if (branch === undefined) plan = await project.plans.read('latest');
  else {
    const got = await onBranch(registry, project, branch);
    if ('refusal' in got) return got.refusal;
    plan = got.found.snapshot.plans[0] ?? null;
  }
  if (!plan) return json(404, { error: branch === undefined ? 'no remediation plan' : `no remediation plan for branch "${branch}"` });
  return { status: 200, type: 'application/sarif+json', body: sarifText(plan) };
}
