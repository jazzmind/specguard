import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/core/config.js';
import { diffFindings, findingKey, targetGone } from '../../src/core/finding-diff.js';
import { RemediationPlanSchema, remediationPlanJsonSchema, type PlanItem, type RemediationPlan } from '../../src/core/remediation-schema.js';
import { runSecurityFix } from '../../src/pipelines/security-fix.js';
import { diffPlans, readPlan, runPlanDiff, writePlan } from '../../src/pipelines/security-plan.js';
import { makeFixture } from '../fixtures/remediate/make-project.js';

const T = 300_000;

const f = (ruleId: string, p: string, message = 'm', detector = 'semgrep') => ({ detector, ruleId, path: p, message });

describe('finding diff', () => {
  // [claims: capabilities/security-and-remediation#fix-verification-evidence, capabilities/security-and-remediation#fix-rescan-delta]
  it('two identical hits, one removed: the target is gone, though the survivor shares its fingerprint', () => {
    const hit = f('js.rule', 'src/a.js');
    expect(targetGone(hit, [hit, hit], [hit])).toBe(true);
    expect(targetGone(hit, [hit], [hit])).toBe(false);
    expect(targetGone(hit, [hit], [])).toBe(true);
    const d = diffFindings([hit, hit, f('other', 'x')], [hit, f('new', 'y')]);
    expect(d.removed.map((e) => [e.finding.ruleId, e.count])).toEqual([['js.rule', 1], ['other', 1]]);
    expect(d.added.map((e) => [e.finding.ruleId, e.count])).toEqual([['new', 1]]);
    expect(d.unchanged.map((e) => [e.finding.ruleId, e.count])).toEqual([['js.rule', 1]]);
    expect(findingKey(hit)).not.toBe(findingKey(f('js.rule', 'src/b.js')));
  });
});

/** A one-item code plan on a fixture whose Semgrep finding disappears once the fixer appends a marker. */
async function setup(opts: { file?: string } = {}) {
  const fx = makeFixture('safe');
  const file = opts.file ?? 'src/app.mjs';
  if (opts.file) {
    mkdirSync(path.join(fx.dir, 'src'), { recursive: true });
    writeFileSync(path.join(fx.dir, file), 'export const other = 1;\n');
  }
  // The drift registry says which spec owns src/app.mjs, so its claim-tagged tests are selected for a fix there.
  writeFileSync(
    path.join(fx.dir, '.specguard/drift-registry.json'),
    JSON.stringify({ 'app/clean': { specKey: 'app/clean', specHash: 'x', files: { 'src/app.mjs': { hash: 'x', lastChecked: '2026-12-03T00:00:00Z', lastVerdict: 'no-drift' } } } }),
  );
  writeFileSync(path.join(fx.dir, '.gitignore'), readFileSync(path.join(fx.dir, '.gitignore'), 'utf8') + '.specguard/security/\n');
  fx.git('add', '-A');
  fx.git('commit', '-q', '-m', 'setup');
  fx.git('push', '-q', 'origin', 'main');
  const config = await loadConfig(fx.dir);
  config.remediate = { ...config.remediate, semgrep: true, gitleaks: true };
  const item: PlanItem = {
    id: 'line-10', title: 'js.rule', severity: 'high', type: 'code', change: 'code', summary: 'fix',
    findings: [{ id: `js.rule@${file}:10`, detector: 'semgrep', ruleId: 'js.rule', message: 'm', file, line: 10 }],
    claims: [], files: [file], verify: { scope: 'listed', claims: [] }, status: 'open', statusHistory: [], fingerprint: 'ffffff000001',
  };
  await writePlan(config, { version: 1, id: 'scan-v', createdAt: '2026-12-03T00:00:00Z', tool: { name: 'specguard' }, items: [item] });
  const inner = fx.deps.run!;
  const mode = { gitleaks: 'clean' as 'clean' | 'missing' | 'secret-after' };
  const run: NonNullable<typeof fx.deps.run> = async (cmd, args, o) => {
    if (cmd === 'npm' && args[0] === 'audit') return { stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }), stderr: '', status: 0 };
    if (cmd === 'gitleaks') {
      if (mode.gitleaks === 'missing') return { stdout: '', stderr: 'not found', status: null, error: 'ENOENT' };
      const rows = mode.gitleaks === 'secret-after' && readFileSync(path.join(o.cwd, file), 'utf8').includes('// fixed')
        ? [{ RuleID: 'generic-api-key', Description: 'Possible secret', File: file, StartLine: 3, Secret: 'REDACTED' }]
        : [];
      writeFileSync(args[args.indexOf('--report-path') + 1], JSON.stringify(rows));
      return { stdout: '', stderr: '', status: 0 };
    }
    return inner(cmd, args, o);
  };
  const sast = async (dir: string) => ({
    ok: true,
    findings: readFileSync(path.join(dir, file), 'utf8').includes('// fixed') ? [] : [{ ruleId: 'js.rule', path: file, line: 10, message: 'm', severity: 'ERROR' }],
  });
  const codeFix = async (_found: unknown, content: string) => `${content.endsWith('\n') ? content : `${content}\n`}// fixed\n`;
  const fix = (verify: boolean, item?: string) => runSecurityFix(config, { noLlm: true, verify, item }, { ...fx.deps, run, sast, codeFix });
  const statusOf = () => readPlan(config, 'scan-v')!.items[0];
  return { fx, config, mode, fix, statusOf };
}

describe('security fix --verify', () => {
  // [claims: capabilities/security-and-remediation#fix-verification-evidence]
  it('attaches evidence to the fixed transition and leaves the item fixed without --verify', async () => {
    const s = await setup();
    await s.fix(false);
    const item = s.statusOf();
    expect(item.status).toBe('fixed');
    const ev = item.statusHistory.find((h) => h.status === 'fixed')?.evidence;
    expect(ev).toMatchObject({ verdict: 'PRESERVED', findingDelta: { targetGone: true, newFindings: [], detectorsRun: ['semgrep', 'gitleaks'] } });
    expect(ev?.report).toMatch(/^\.specguard\/remediation\/.+\.json$/);
    expect(ev?.testsAfter).toBeGreaterThan(0);
    expect(RemediationPlanSchema.safeParse(readPlan(s.config, 'scan-v')).success).toBe(true);
  }, T);

  // [claims: capabilities/security-and-remediation#fix-verification-evidence]
  it('verifies with evidence when the target is gone, nothing new appeared and tests ran', async () => {
    const s = await setup();
    await s.fix(true);
    const item = s.statusOf();
    expect(item.status).toBe('verified');
    expect(item.statusHistory.map((h) => h.status)).toEqual(['in-progress', 'fixed', 'verified']);
    expect(item.statusHistory.find((h) => h.status === 'verified')?.evidence?.findingDelta.targetGone).toBe(true);
  }, T);

  // [claims: capabilities/security-and-remediation#security-fix-item]
  it('--item fixes the named item only and rejects an unknown id', async () => {
    const s = await setup();
    const none = await runSecurityFix(s.config, { item: 'nope', noLlm: true });
    expect(none.failed).toBe(1);
    expect(s.statusOf().status).toBe('open');
    await s.fix(false, 'line-10');
    expect(s.statusOf().status).toBe('fixed');
  }, T);

  // [claims: capabilities/security-and-remediation#fix-rescan-secrets]
  it('a fix that introduces a secret is CHANGED and never verified; the secret value is not copied', async () => {
    const s = await setup();
    s.mode.gitleaks = 'secret-after';
    const res = await s.fix(true);
    const item = s.statusOf();
    expect(item.status).toBe('in-progress');
    expect(res.messages.join('\n')).toMatch(/CHANGED/);
    const report = JSON.parse(readFileSync(path.join(s.fx.dir, '.specguard/remediation', readdirRun(s.fx.dir)), 'utf8')) as { results: Array<{ verdict: string; findingDelta: { newFindings: Array<{ detector: string }> } }> };
    expect(report.results[0].verdict).toBe('CHANGED');
    expect(report.results[0].findingDelta.newFindings.map((n) => n.detector)).toEqual(['gitleaks']);
    expect(JSON.stringify(report)).not.toContain('REDACTED');
  }, T);

  // [claims: capabilities/security-and-remediation#fix-rescan-secrets]
  it('gitleaks missing: a warning, the detector is not counted as run, and the item is not verified', async () => {
    const s = await setup();
    s.mode.gitleaks = 'missing';
    const res = await s.fix(true);
    const item = s.statusOf();
    expect(item.status).toBe('fixed');
    expect(res.messages.join('\n')).toMatch(/not installed|not scanned for secrets/);
    const ev = item.statusHistory.find((h) => h.status === 'fixed')?.evidence;
    expect(ev?.findingDelta.detectorsRun).toEqual(['semgrep']);
    expect(item.statusHistory.at(-1)?.note).toMatch(/not verified: gitleaks did not run/);
  }, T);

  // [claims: capabilities/security-and-remediation#fix-verification-evidence]
  it('no test selected for the change: the fix stays fixed and the note says why', async () => {
    const s = await setup({ file: 'src/other.mjs' });
    const res = await s.fix(true);
    const item = s.statusOf();
    expect(item.status).toBe('fixed');
    expect(item.statusHistory.at(-1)?.note).toMatch(/not verified: no test was selected/);
    expect(res.messages.join('\n')).toMatch(/not verified/);
  }, T);
});

function readdirRun(dir: string): string {
  // The run's evidence JSON sits next to its evidence directory.
  return readdirSync(path.join(dir, '.specguard/remediation')).find((n) => n.endsWith('.json'))!;
}

const planItem = (id: string, file: string, message = 'm', category?: PlanItem['category']): PlanItem => ({
  id, title: id, severity: 'high', type: 'code', change: 'code', summary: 's',
  findings: [{ id: `${id}@${file}`, detector: 'semgrep', ruleId: 'js.rule', message, file, ...(category ? { category } : {}) }],
  claims: [], files: [file], verify: { scope: 'listed', claims: [] }, status: 'open', statusHistory: [], fingerprint: id,
});
const mkPlan = (id: string, items: PlanItem[]): RemediationPlan => ({ version: 1, id, createdAt: '2026-12-03T00:00:00Z', tool: { name: 'specguard' }, items });

describe('security plan diff', () => {
  const cat = { class: 'injection' as const, cwe: ['CWE-89'] };
  const a = mkPlan('scan-a', [planItem('x1', 'a.js', 'm', cat), planItem('x2', 'a.js', 'm', cat), planItem('y', 'b.js')]);
  const b = mkPlan('scan-b', [planItem('x1', 'a.js', 'm', cat), planItem('z', 'c.js')]);

  // [claims: capabilities/security-and-remediation#plan-diff]
  it('counts duplicates as a multiset and reports added, removed and unchanged', () => {
    const d = diffPlans(a, b);
    expect(d.counts).toEqual({ added: 1, removed: 2, unchanged: 1 });
    expect(d.removed.find((e) => e.path === 'a.js')).toMatchObject({ count: 1, category: cat, items: ['x1', 'x2'] });
    expect(d.added[0]).toMatchObject({ path: 'c.js', items: ['z'] });
  });

  // [claims: capabilities/security-and-remediation#plan-diff]
  it('prints text lines with category and a stable JSON shape, and exits 0', async () => {
    const fx = makeFixture('safe');
    const config = await loadConfig(fx.dir);
    await writePlan(config, a);
    await writePlan(config, b);
    const res = runPlanDiff(config, 'scan-a', 'scan-b');
    expect(res.exitCode).toBe(0);
    const text = res.messages.join('\n');
    expect(text).toContain('scan-a -> scan-b: 1 added, 2 removed, 1 unchanged');
    expect(text).toContain('<injection CWE-89>');
    expect(text).toMatch(/\+ .*c\.js/);
    const json = JSON.parse(JSON.stringify(res)).planDiff as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(['added', 'counts', 'planA', 'planB', 'removed', 'unchanged', 'version']);
    expect(json.version).toBe(1);
    expect(runPlanDiff(config, 'scan-a', 'nope').exitCode).not.toBe(0);
  }, T);
});

describe('plan schema compatibility', () => {
  // [claims: capabilities/security-and-remediation#fix-verification-evidence]
  it('a plan written before evidence existed still validates, and so does one with evidence', () => {
    const old = mkPlan('scan-old', [{ ...planItem('o', 'a.js'), status: 'fixed', statusHistory: [{ status: 'fixed', at: '2026-11-01T00:00:00Z', by: 'specguard', note: 'branch x' }] }]);
    expect(RemediationPlanSchema.safeParse(old).success).toBe(true);
    const withEvidence = structuredClone(old);
    withEvidence.items[0].statusHistory[0].evidence = { runId: 'r', branch: 'b', verdict: 'PRESERVED', findingDelta: { targetGone: true, newFindings: [], detectorsRun: ['semgrep'] }, report: '.specguard/remediation/r.json' };
    expect(RemediationPlanSchema.safeParse(withEvidence).success).toBe(true);
    const published = JSON.stringify(remediationPlanJsonSchema());
    expect(published).toContain('findingDelta');
    expect(JSON.parse(readFileSync(path.resolve(__dirname, '../../schemas/remediation-plan.v1.json'), 'utf8'))).toEqual(JSON.parse(published));
  });
});
