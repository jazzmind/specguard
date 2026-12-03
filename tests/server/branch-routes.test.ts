import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/core/config.js';
import type { RemediationPlan } from '../../src/core/remediation-schema.js';
import { planToSarif } from '../../src/core/sarif.js';
import type { Snapshot } from '../../src/core/snapshot.js';
import type { Backend } from '../../src/server/central/backend.js';
import { buildSnapshot } from '../../src/pipelines/publish.js';
import { backendMakers, openPlan, startOn, type BranchServer } from '../helpers/branch-fixture.js';
import { makeV2Repo } from '../helpers/v2-repo.js';

const cliSarifText = (plan: RemediationPlan): string => `${JSON.stringify(planToSarif(plan), null, 2)}\n`;

let started: BranchServer | undefined;
afterEach(async () => {
  await started?.stop();
  started = undefined;
});

let template: Snapshot | undefined;
async function snap(over: Partial<Snapshot> & { plan?: RemediationPlan | null } = {}): Promise<Snapshot> {
  template ??= await buildSnapshot(await loadConfig(makeV2Repo().dir), { project: 'demo' });
  const { plan, ...rest } = over;
  const base = JSON.parse(JSON.stringify(template)) as Snapshot;
  // The template carries the runner this machine recorded; a test names the runner it wants, or has none (an older client).
  delete base.runner;
  return { ...base, ...rest, plans: plan === null ? [] : plan ? [plan] : base.plans } as Snapshot;
}

const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

async function post(s: BranchServer, token: string, snapshot: Snapshot): Promise<Response> {
  return fetch(`${s.base}/api/v1/projects/${snapshot.project}/snapshots`, { method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify(snapshot) });
}
const get = (s: BranchServer, token: string, route: string): Promise<Response> => fetch(`${s.base}/api/v1/projects/demo/security/${route}`, { headers: auth(token) });

interface Tokens {
  maint: string;
  viewer: string;
  otherViewer: string;
}
async function tokens(s: BranchServer): Promise<Tokens> {
  return {
    maint: await s.mint({ name: 'laptop', role: 'maintainer', owner: 'dev@acme.test', project: 'demo' }),
    viewer: await s.mint({ name: 'defense-command', role: 'viewer', project: 'demo' }),
    otherViewer: await s.mint({ name: 'other', role: 'viewer', project: 'other' }),
  };
}

describe.each(backendMakers)('branch routes: %s [branch-routes]', (_name, make) => {
  const start = async (extra: Parameters<typeof startOn>[1] = {}): Promise<{ s: BranchServer; t: Tokens }> => {
    started = await startOn(await make(), extra);
    return { s: started, t: await tokens(started) };
  };

  // [claims: capabilities/gate-publish-anywhere#branch-plan-route]
  it('serves the newest plan of each branch with its commit, runner, origin, received time and publisher', async () => {
    const { s, t } = await start();
    expect((await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'cx1', plan: openPlan('plan-a'), runner: { kind: 'laptop' } } as Partial<Snapshot>))).status).toBe(201);
    expect((await post(s, t.maint, await snap({ branch: 'feat/y', commit: 'cy1', plan: openPlan('plan-b') }))).status).toBe(201);
    expect((await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'cx2', plan: openPlan('plan-c'), runner: { kind: 'laptop' } } as Partial<Snapshot>))).status).toBe(201);

    const x = await get(s, t.viewer, 'plans/latest?branch=feat%2Fx');
    expect(x.status).toBe(200);
    const bx = (await x.json()) as { branch: string; commit: string; runner: { kind: string }; origin: string; receivedAt: string; publishedBy: string; plan: RemediationPlan };
    expect(bx).toMatchObject({ branch: 'feat/x', commit: 'cx2', runner: { kind: 'laptop' }, origin: 'local', publishedBy: 'dev@acme.test' });
    expect(bx.plan.id).toBe('plan-c');
    expect(Date.parse(bx.receivedAt)).not.toBeNaN();

    const y = (await (await get(s, t.viewer, 'plans/latest?branch=feat%2Fy')).json()) as { plan: RemediationPlan; runner: { kind: string } };
    expect(y.plan.id).toBe('plan-b');
    // A snapshot stored without a runner reads as unknown.
    expect(y.runner).toEqual({ kind: 'unknown' });
  });

  // [claims: capabilities/gate-publish-anywhere#publish-serialised-per-project]
  it('keeps a PATCH on a plan item that lands while a publish is merging that plan', async () => {
    const inner = await make();
    let armed: (() => Promise<void>) | undefined;
    // While the publish merges the stored plan, a PATCH is sent and given time to finish: unserialised, the publish then writes its stale merge over it.
    const backend: Backend = {
      ...inner,
      plans: (project) => {
        const store = inner.plans(project);
        return {
          ...store,
          update: async (id, fn) =>
            store.update(id, async (plan) => {
              const fire = armed;
              armed = undefined;
              if (fire) await fire();
              return fn(plan);
            }),
        };
      },
    };
    started = await startOn(backend);
    const s = started;
    const t = await tokens(s);
    expect((await post(s, t.maint, await snap({ branch: 'main', commit: 'm1', plan: openPlan('plan-1') }))).status).toBe(201);
    let patched: Promise<Response> | undefined;
    armed = async () => {
      patched = fetch(`${s.base}/api/v1/projects/demo/security/plans/plan-1/items/plan-1-0`, { method: 'PATCH', headers: { ...auth(t.maint), 'content-type': 'application/json' }, body: JSON.stringify({ status: 'in-progress' }) });
      await new Promise((r) => setTimeout(r, 300));
    };
    expect((await post(s, t.maint, await snap({ branch: 'main', commit: 'm2', plan: openPlan('plan-1') }))).status).toBe(201);
    expect((await patched!).status).toBe(200);
    const stored = (await s.backend.plans('demo').read('plan-1'))!;
    expect(stored.items.find((i) => i.id === 'plan-1-0')!.status).toBe('in-progress');
  });

  // [claims: capabilities/gate-publish-anywhere#branch-plan-route]
  it('answers 404 naming a branch that has no snapshot, and behaves as before without a branch', async () => {
    const { s, t } = await start();
    await post(s, t.maint, await snap({ branch: 'main', commit: 'm1', plan: openPlan('plan-main') }));
    const missing = await get(s, t.viewer, 'plans/latest?branch=feat%2Fnone');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('feat/none');

    const plain = await get(s, t.viewer, 'plans/latest');
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual(await s.backend.plans('demo').read('latest'));
  });

  // [claims: capabilities/gate-publish-anywhere#branch-sarif-route]
  it('serves that plan as SARIF 2.1.0 byte-for-byte what the CLI writes, and the default branch without a branch', async () => {
    const { s, t } = await start();
    const planX = openPlan('plan-x', 2, 'src/x.ts');
    await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'cx1', plan: planX }));
    const res = await get(s, t.viewer, 'sarif?branch=feat%2Fx');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/sarif+json');
    const text = await res.text();
    expect(text).toBe(cliSarifText(planX));
    expect(JSON.parse(text).version).toBe('2.1.0');
    expect(JSON.parse(text).runs[0].results).toHaveLength(2);

    const defaultPlan = openPlan('plan-main', 1, 'src/main.ts');
    await post(s, t.maint, await snap({ branch: 'main', commit: 'm1', plan: defaultPlan }));
    const plain = await get(s, t.viewer, 'sarif');
    expect(plain.status).toBe(200);
    expect(await plain.text()).toBe(cliSarifText((await s.backend.plans('demo').read('latest'))!));
  });

  // [claims: capabilities/gate-publish-anywhere#branch-sarif-route]
  it('answers 404 when no plan exists for the branch or the project', async () => {
    const { s, t } = await start();
    await post(s, t.maint, await snap({ branch: 'feat/noplan', commit: 'n1', plan: null }));
    expect((await get(s, t.viewer, 'sarif?branch=feat%2Fnoplan')).status).toBe(404);
    expect((await get(s, t.viewer, 'sarif?branch=feat%2Fnever')).status).toBe(404);
    expect((await get(s, t.viewer, 'sarif')).status).toBe(404);
  });

  // [claims: capabilities/gate-publish-anywhere#read-only-caller-refused]
  it('lets a viewer token read both routes for its project and nothing outside it', async () => {
    const { s, t } = await start();
    await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'cx1', plan: openPlan('plan-a') }));
    expect((await get(s, t.viewer, 'plans/latest?branch=feat%2Fx')).status).toBe(200);
    expect((await get(s, t.viewer, 'sarif?branch=feat%2Fx')).status).toBe(200);
    expect((await get(s, t.otherViewer, 'plans/latest?branch=feat%2Fx')).status).toBe(403);
    expect((await get(s, t.otherViewer, 'sarif?branch=feat%2Fx')).status).toBe(403);
    expect((await fetch(`${s.base}/api/v1/projects/demo/security/sarif?branch=feat%2Fx`)).status).toBe(401);
  });

  // [claims: capabilities/gate-publish-anywhere#read-only-caller-refused]
  it('refuses a viewer\'s publish with 403, stores nothing, keeps every branch\'s newest snapshot, and records the refusal', async () => {
    const { s, t } = await start();
    await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'cx1', plan: openPlan('plan-a') }));
    const before = (await s.backend.snapshots.latestOnBranch('demo', 'feat/x'))!.record.id;

    const refused = await post(s, t.viewer, await snap({ branch: 'feat/x', commit: 'evil', plan: openPlan('plan-evil') }));
    expect(refused.status).toBe(403);
    expect((await s.backend.snapshots.latestOnBranch('demo', 'feat/x'))!.record.id).toBe(before);
    expect(await s.backend.snapshots.latestOnBranch('demo', 'feat/evil')).toBeUndefined();
    const audit = await s.backend.readAudit();
    const entry = audit.find((a) => a.action === 'write.refused');
    expect(entry?.detail).toMatch(/snapshots/);
    expect(entry?.detail).toMatch(/maintainer/);
  });

  // [claims: capabilities/gate-publish-anywhere#default-branch-plan-store]
  // [claims: capabilities/gate-publish-anywhere#branch-plan-route]
  // [claims: capabilities/gate-publish-anywhere#branch-sarif-route]
  it('keeps the unbranched reads on the default branch after a feature branch publishes last', async () => {
    const { s, t } = await start();
    const planA = openPlan('plan-a', 1, 'src/a.ts');
    const planB = openPlan('plan-b', 2, 'src/b.ts');
    await post(s, t.maint, await snap({ branch: 'main', commit: 'm1', plan: planA }));
    const storeAfterMain = JSON.stringify(await s.backend.plans('demo').read('latest'));
    await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'cx1', plan: planB }));

    expect(JSON.stringify(await s.backend.plans('demo').read('latest'))).toBe(storeAfterMain);
    expect(await s.backend.plans('demo').read('plan-b')).toBeNull();
    const plain = (await (await get(s, t.viewer, 'plans/latest')).json()) as RemediationPlan;
    expect(plain.id).toBe('plan-a');
    expect(await (await get(s, t.viewer, 'sarif')).text()).toBe(cliSarifText(plain));
    const feat = (await (await get(s, t.viewer, 'plans/latest?branch=feat%2Fx')).json()) as { plan: RemediationPlan };
    expect(feat.plan.id).toBe('plan-b');
    expect(await (await get(s, t.viewer, 'sarif?branch=feat%2Fx')).text()).toBe(cliSarifText(planB));
  });

  // [claims: capabilities/gate-publish-anywhere#default-branch-plan-store]
  it('merges the plans of master and of an unbranched snapshot, and leaves the store empty for a feature-only project', async () => {
    const { s, t } = await start();
    await post(s, t.maint, await snap({ branch: 'feat/only', commit: 'f1', plan: openPlan('plan-f') }));
    expect(await s.backend.plans('demo').read('latest')).toBeNull();
    expect((await get(s, t.viewer, 'sarif')).status).toBe(404);

    await post(s, t.maint, await snap({ branch: 'master', commit: 'ms1', plan: openPlan('plan-master') }));
    expect(((await s.backend.plans('demo').read('latest')) as RemediationPlan).id).toBe('plan-master');
    const unbranched = await snap({ commit: 'u1', plan: openPlan('plan-none') });
    delete unbranched.branch;
    await post(s, t.maint, unbranched);
    expect(((await s.backend.plans('demo').read('latest')) as RemediationPlan).id).toBe('plan-none');
  });

  // [claims: capabilities/gate-publish-anywhere#server-runner-strict]
  // [claims: capabilities/gate-publish-anywhere#server-branch-bounded]
  // [claims: capabilities/gate-publish-anywhere#invalid-snapshot-stores-nothing]
  it('answers 400 naming the field for a free-text runner or a malformed branch, and stores nothing', async () => {
    const { s, t } = await start();
    expect((await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'cx1', plan: openPlan('plan-a'), runner: { kind: 'laptop' } } as Partial<Snapshot>))).status).toBe(201);
    const before = (await s.backend.snapshots.latestOnBranch('demo', 'feat/x'))!.record.id;
    const bad: Array<[string, Record<string, unknown>]> = [
      ['runner', { runner: { kind: 'laptop', host: 'build box' } }],
      ['runner', { runner: { kind: 'laptop', host: '../etc' } }],
      ['runner', { runner: { kind: 'laptop', host: 'a/b' } }],
      ['runner', { runner: { kind: 'laptop', host: 'x'.repeat(65) } }],
      ['runner', { runner: { kind: 'toaster' } }],
      ['runner', { runner: { kind: 'laptop', note: 'hi' } }],
      ['branch', { branch: 'x'.repeat(300) }],
      ['branch', { branch: 'feat/\tx' }],
      ['branch', { branch: 'feat x' }],
      ['branch', { branch: 'a..b' }],
    ];
    for (const [field, over] of bad) {
      const res = await post(s, t.maint, await snap({ branch: 'feat/x', commit: 'evil', plan: openPlan('plan-evil'), ...over } as Partial<Snapshot>));
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(await res.text(), JSON.stringify(over)).toContain(field);
    }
    expect((await s.backend.snapshots.latestOnBranch('demo', 'feat/x'))!.record.id).toBe(before);
    const plan = await get(s, t.viewer, 'plans/latest?branch=feat%2Fx');
    expect(JSON.stringify(await plan.json())).toContain('plan-a');
  });

  // [claims: capabilities/gate-publish-anywhere#cli-values-still-accepted]
  it('still accepts what the CLI sends: a host label, no runner, git-legal branch names', async () => {
    const { s, t } = await start();
    const ok = [
      { branch: 'release-1.2', runner: { kind: 'command-node', host: 'cmd-01.internal' } },
      { branch: 'feat/y' },
      { branch: '123/merge' },
      { branch: 'feat/café' },
      { branch: undefined },
    ];
    for (const over of ok) expect((await post(s, t.maint, await snap({ ...over, plan: openPlan('plan-ok') } as Partial<Snapshot>))).status, JSON.stringify(over)).toBe(201);
    const a = (await (await get(s, t.viewer, 'plans/latest?branch=release-1.2')).json()) as { runner: unknown };
    expect(a.runner).toEqual({ kind: 'command-node', host: 'cmd-01.internal' });
    const b = (await (await get(s, t.viewer, 'plans/latest?branch=feat%2Fy')).json()) as { runner: unknown };
    expect(b.runner).toEqual({ kind: 'unknown' });
  });

  // [claims: capabilities/gate-publish-anywhere#branch-routes-safe]
  it('returns no spec or source text and masks credentials in a plan', async () => {
    const { s, t } = await start();
    const leaky = openPlan('plan-leak');
    leaky.items[0]!.summary = 'key ghp_abcdefghijklmnopqrstuvwxyz0123456789 in config';
    const withFiles = await snap({ branch: 'feat/x', commit: 'cx1', plan: leaky });
    const marker = 'UNIQUE-SPEC-BODY-MARKER';
    withFiles.files = { ...withFiles.files, [`${withFiles.specsRoot}/leak.md`]: `# Leak\n${marker}\n` };
    await post(s, t.maint, withFiles);
    for (const route of ['plans/latest?branch=feat%2Fx', 'sarif?branch=feat%2Fx']) {
      const body = await (await get(s, t.viewer, route)).text();
      expect(body).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
      expect(body).not.toContain(marker);
    }
  });

  // [claims: capabilities/gate-publish-anywhere#branch-routes-safe]
  it('counts both routes against the caller\'s rate limit', async () => {
    const { s, t } = await start({ rateLimit: { perMinute: 10, docsPerMinute: 30, anonymousPerMinute: 60 } });
    const codes: number[] = [];
    for (let i = 0; i < 14; i += 1) codes.push((await get(s, t.viewer, 'sarif?branch=feat%2Fx')).status);
    expect(codes).toContain(429);
  });
});
