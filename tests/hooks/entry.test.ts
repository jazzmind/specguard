import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { HOOK_MESSAGE_MAX } from '../../src/hooks/decide.js';
import { CHANGE_ID, claudePayload, editOf, hookRepo, readLog, runBundle, writeChange, writeRed } from '../helpers/hook-repo.js';
import { ENTRY_CEILING_MS, LATENCY_MULTIPLE, MARGIN_MS, expectWithinBaseline, judgeLatency, sampleAgainstBaseline } from '../helpers/timing.js';

const ctxOf = (r: ReturnType<typeof runBundle>): string => String(r.json?.hookSpecificOutput.additionalContext ?? '');

describe('the hook entry, spawned as the plugin runs it [spec-first-changes]', () => {
  // [claims: capabilities/spec-first-changes#hook-entry-protocol, capabilities/spec-first-changes#hook-enforce-denies-code]
  it('prints a deny as hookSpecificOutput with permissionDecision and the reason, and exits 0', () => {
    const repo = hookRepo({ shop: 'enforce' });
    const r = runBundle(editOf(repo, 'src/shop/cart.ts'));
    expect(r.status).toBe(0);
    expect(r.json).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'shop is at enforce: start a change before editing its code. Run: specguard change start shop --why "<what>"',
      },
    });
    expect(String(r.json?.hookSpecificOutput.permissionDecisionReason).length).toBeLessThanOrEqual(HOOK_MESSAGE_MAX);
  });

  // [claims: capabilities/spec-first-changes#hook-entry-protocol, capabilities/spec-first-changes#hook-warn-names-next-step]
  it('prints a warning as additionalContext without a permissionDecision, so it never skips the permission prompt', () => {
    const repo = hookRepo({ shop: 'warn' });
    const r = runBundle(editOf(repo, 'src/shop/cart.ts'));
    expect(r.status).toBe(0);
    expect(r.json).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: 'SpecGuard (warn): shop is at warn: start a change before editing its code. Run: specguard change start shop --why "<what>"',
      },
    });
  });

  // [claims: capabilities/spec-first-changes#hook-entry-protocol, capabilities/spec-first-changes#hook-observe-logs, capabilities/spec-first-changes#hook-decision-log]
  it('observe allows in silence and logs the decision', () => {
    const repo = hookRepo({ shop: 'observe' });
    const r = runBundle(editOf(repo, 'src/shop/cart.ts'));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(readLog(repo)).toEqual([expect.objectContaining({ code: 'OBSERVED', decision: 'allow', tool: 'Edit', paths: ['src/shop/cart.ts'], caps: ['shop'], level: 'observe', session: 's-1', agent: 'claude' })]);
  });

  // [claims: capabilities/spec-first-changes#hook-spec-test-free]
  it('allows specs, tests and unowned files at enforce, without a word', () => {
    const repo = hookRepo({ shop: 'enforce', auth: 'enforce' });
    for (const rel of ['specs/capabilities/shop.md', 'tests/shop.test.ts', 'src/orphan.ts']) {
      const r = runBundle(editOf(repo, rel));
      expect(r.stdout, rel).toBe('');
    }
  });

  // [claims: capabilities/spec-first-changes#hook-change-kinds, capabilities/spec-first-changes#hook-entry-protocol]
  it('lets an open refactor change edit code at enforce', () => {
    const repo = hookRepo({ shop: 'enforce' });
    writeChange(repo, 'refactor');
    const r = runBundle(editOf(repo, 'src/shop/cart.ts'));
    expect(r.stdout).toBe('');
    expect(readLog(repo).at(-1)).toMatchObject({ code: 'ALLOW_REFACTOR', change: CHANGE_ID });
  });

  // [claims: capabilities/spec-first-changes#hook-stage-lock, capabilities/spec-first-changes#hook-live-red]
  it('answers an edit to a locked test with the back-at-red message, then notices the edit through the live red check', () => {
    const repo = hookRepo({ shop: 'enforce' });
    writeChange(repo, 'feature');
    writeRed(repo, ['tests/shop.test.ts']);
    const first = runBundle(editOf(repo, 'tests/shop.test.ts'));
    expect(ctxOf(first)).toContain(`change ${CHANGE_ID} is back at "red"`);
    expect(ctxOf(first)).toContain(`specguard change red ${CHANGE_ID}`);
    expect(readLog(repo).at(-1)).toMatchObject({ code: 'LOCK_TESTS', decision: 'allow', change: CHANGE_ID });

    // The test is now edited: no index rebuild is needed for the guard to see that red no longer holds (it re-hashes live).
    writeFileSync(path.join(repo.dir, 'tests/shop.test.ts'), "it('totals @claim:capabilities/shop#cart-totals', () => { /* edited */ });\n");
    const second = runBundle(editOf(repo, 'src/shop/cart.ts'));
    expect(second.json?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(readLog(repo).at(-1)).toMatchObject({ code: expect.stringMatching(/^DENY_(BEFORE_RED|NOT_APPROVED)$/) });
  });

  // [claims: capabilities/spec-first-changes#hook-agent-bash-guard]
  it('denies a Bash command that approves requirements, and allows an ordinary one', () => {
    const repo = hookRepo({ shop: 'observe' });
    const denied = runBundle(claudePayload(repo, { tool: 'Bash', input: { command: 'npx -y -p specguard-ai specguard spec approve shop --yes' } }));
    expect(denied.json?.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
    expect(String(denied.json?.hookSpecificOutput.permissionDecisionReason)).toContain("a person's decision");
    expect(readLog(repo).at(-1)).toMatchObject({ code: 'DENY_BASH_APPROVE', tool: 'Bash' });

    const ok = runBundle(claudePayload(repo, { tool: 'Bash', input: { command: 'git status && npm test' } }));
    expect(ok.stdout).toBe('');
  });

  // [claims: capabilities/spec-first-changes#hook-codex-patch-paths, capabilities/spec-first-changes#hook-entry-protocol]
  it('reads a Codex apply_patch payload and denies when any patched path is guarded', () => {
    const repo = hookRepo({ shop: 'enforce' });
    const patch = ['*** Begin Patch', '*** Update File: src/orphan.ts', '@@', '-a', '+b', '*** Update File: src/shop/cart.ts', '@@', '-a', '+b', '*** End Patch'].join('\n');
    const payload = JSON.stringify({ session_id: 'c-1', turn_id: 'turn-1', cwd: repo.dir, hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch }, model: 'm' });
    const r = runBundle(payload, { args: ['pre-tool-use', '--agent', 'codex'] });
    expect(r.status).toBe(0);
    expect(r.json?.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(readLog(repo).at(-1)).toMatchObject({ agent: 'codex', tool: 'apply_patch', paths: ['src/orphan.ts', 'src/shop/cart.ts'] });
  });

  // [claims: capabilities/spec-first-changes#hook-silent-outside-project]
  it('is silent, and writes nothing, in a directory with no SpecGuard config', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sg-nohook-'));
    const r = runBundle(JSON.stringify({ cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(dir, 'src/a.ts'), content: 'x' } }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(existsSync(path.join(dir, '.specguard'))).toBe(false);
  });

  // [claims: capabilities/spec-first-changes#hook-silent-outside-project]
  it('is silent for a path outside the repository and logs nothing for it', () => {
    const repo = hookRepo({ shop: 'enforce' });
    const outside = path.join(mkdtempSync(path.join(os.tmpdir(), 'sg-elsewhere-')), 'notes.md');
    const r = runBundle(claudePayload(repo, { tool: 'Write', input: { file_path: outside, content: 'x' } }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(readLog(repo)).toEqual([]);
  });

  // [claims: capabilities/spec-first-changes#hook-silent-outside-project]
  it('finds the project from a subdirectory', () => {
    const repo = hookRepo({ shop: 'enforce' });
    const sub = path.join(repo.dir, 'src', 'shop');
    const r = runBundle(JSON.stringify({ cwd: sub, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'cart.ts', old_string: 'a', new_string: 'b' } }));
    expect(r.json?.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  // [claims: capabilities/spec-first-changes#hook-silent-outside-project]
  it('treats a path reached through a symlink to the repository as inside it', () => {
    const repo = hookRepo({ shop: 'enforce' });
    const link = path.join(mkdtempSync(path.join(os.tmpdir(), 'sg-link-')), 'repo-link');
    symlinkSync(repo.dir, link);
    const r = runBundle(claudePayload(repo, { tool: 'Edit', input: { file_path: path.join(link, 'src/shop/cart.ts'), old_string: 'a', new_string: 'b' } }));
    expect(r.json?.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  // [claims: capabilities/spec-first-changes#hook-fails-open, capabilities/spec-first-changes#hook-entry-fail-open-message]
  it('fails open with a notice on malformed JSON in a SpecGuard project', () => {
    const repo = hookRepo({ shop: 'enforce' });
    const r = runBundle('{ this is not json', { cwd: repo.dir });
    expect(r.status).toBe(0);
    expect(r.json?.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(ctxOf(r)).toMatch(/could not decide .*edit allowed\. CI still checks this change\./);
    expect(readLog(repo).at(-1)).toMatchObject({ code: 'ERROR_OPEN', decision: 'allow' });
  });

  // [claims: capabilities/spec-first-changes#hook-fails-open, capabilities/spec-first-changes#hook-entry-fail-open-message]
  it('allows a payload with an unknown tool or event without a word', () => {
    const repo = hookRepo({ shop: 'enforce' });
    expect(runBundle(claudePayload(repo, { tool: 'Read', input: { file_path: path.join(repo.dir, 'src/shop/cart.ts') } })).stdout).toBe('');
    expect(runBundle(JSON.stringify({ cwd: repo.dir, hook_event_name: 'SessionStart', source: 'startup' })).stdout).toBe('');
    expect(runBundle('', { cwd: repo.dir }).status).toBe(0);
  });

  // [claims: capabilities/spec-first-changes#hook-fails-open, capabilities/spec-first-changes#hook-on-error-deny]
  it('an unreadable config allows with ERROR_OPEN by default, and denies with ERROR_CLOSED under hooks.onError deny', () => {
    for (const onError of ['allow', 'deny'] as const) {
      const repo = hookRepo({ shop: 'enforce', config: { hooks: { onError } } });
      expect(runBundle(editOf(repo, 'src/shop/cart.ts')).json?.hookSpecificOutput.permissionDecision).toBe('deny'); // a good index first
      // The config no longer parses, so the index cannot be rebuilt.
      writeFileSync(path.join(repo.dir, '.specguard/config.json'), JSON.stringify({ apps: 'broken', hooks: { onError } }));
      const r = runBundle(editOf(repo, 'src/shop/cart.ts'));
      expect(r.status).toBe(0);
      if (onError === 'allow') {
        expect(r.json?.hookSpecificOutput.permissionDecision).toBeUndefined();
        expect(ctxOf(r)).toContain('edit allowed');
        expect(readLog(repo).at(-1)).toMatchObject({ code: 'ERROR_OPEN', decision: 'allow' });
      } else {
        expect(r.json?.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
        expect(String(r.json?.hookSpecificOutput.permissionDecisionReason)).toContain('hooks.onError is "deny"');
        expect(readLog(repo).at(-1)).toMatchObject({ code: 'ERROR_CLOSED', decision: 'deny' });
      }
    }
  });

  // [claims: capabilities/spec-first-changes#hook-index-cache]
  it('rebuilds a stale index in process: a spec raised to enforce binds on the very next call', () => {
    const repo = hookRepo({ shop: 'observe' });
    expect(runBundle(editOf(repo, 'src/shop/cart.ts')).stdout).toBe('');
    const spec = path.join(repo.dir, 'specs/capabilities/shop.md');
    writeFileSync(spec, readFileSync(spec, 'utf8').replace('enforce: observe', 'enforce: enforce'));
    expect(runBundle(editOf(repo, 'src/shop/cart.ts')).json?.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  // [claims: capabilities/spec-first-changes#hook-speed, capabilities/spec-first-changes#hook-latency-baseline]
  it('answers within a bounded multiple of bare node start-up on a warm index, with no model and no network', () => {
    const repo = hookRepo({ shop: 'enforce' });
    runBundle(editOf(repo, 'src/shop/cart.ts')); // builds and caches the index
    const series = sampleAgainstBaseline(5, () => runBundle(editOf(repo, 'src/shop/cart.ts')).ms);
    expect(series.hook).toHaveLength(5);
    expect(series.baseline).toHaveLength(5);
    expectWithinBaseline(series, { ceilingP50Ms: ENTRY_CEILING_MS });
  });

  // [claims: capabilities/spec-first-changes#hook-latency-baseline]
  it('takes a baseline sample right after each hook sample, one for one', () => {
    const order: string[] = [];
    const series = sampleAgainstBaseline(3, () => { order.push('hook'); return 1; }, { baseline: () => { order.push('base'); return 2; } });
    expect(order).toEqual(['hook', 'base', 'hook', 'base', 'hook', 'base']);
    expect(series).toEqual({ hook: [1, 1, 1], baseline: [2, 2, 2] });
  });

  // [claims: capabilities/spec-first-changes#hook-latency-ratio, capabilities/spec-first-changes#hook-latency-helper-judgement]
  it('judges stubbed timings: a slow hook fails, a hook within the multiple passes, a hook over the ceiling fails', () => {
    expect(LATENCY_MULTIPLE).toBeLessThanOrEqual(3);
    const baseline = [30, 32, 35, 38, 40];
    expect(judgeLatency({ hook: baseline.map((b) => b + 300), baseline }, { ceilingP50Ms: ENTRY_CEILING_MS }).ok).toBe(false);
    expect(judgeLatency({ hook: baseline.map((b) => b * 2), baseline }, { ceilingP50Ms: ENTRY_CEILING_MS }).ok).toBe(true);
    // The margin compares fastest samples, so load that scales both series does not trip it, and a real regression does.
    const loadedBase = [50, 150, 250, 150, 150];
    const loadedHook = [130, 300, 450, 300, 300];
    expect(judgeLatency({ hook: loadedHook, baseline: loadedBase }, { ceilingP50Ms: ENTRY_CEILING_MS }).ok).toBe(true);
    const quietBase = [40, 40, 40, 40, 40];
    expect(judgeLatency({ hook: quietBase.map(() => 200), baseline: quietBase }, { ceilingP50Ms: ENTRY_CEILING_MS }).ok).toBe(false);
    // Within 3x on the medians but over the margin on the fastest samples.
    const slowBase = [100, 100, 100, 100, 100];
    expect(judgeLatency({ hook: slowBase.map((b) => b + MARGIN_MS + 50), baseline: slowBase }, { ceilingP50Ms: ENTRY_CEILING_MS }).ok).toBe(false);
    expect(judgeLatency({ hook: slowBase.map((b) => b + MARGIN_MS - 10), baseline: slowBase }, { ceilingP50Ms: ENTRY_CEILING_MS }).ok).toBe(true);
    const slow = [6000, 6100, 6200, 6300, 6400];
    expect(judgeLatency({ hook: slow, baseline: slow.map((t) => t * 2) }, { ceilingP50Ms: ENTRY_CEILING_MS }).ok).toBe(false);
  });

  // [claims: capabilities/spec-first-changes#hook-latency-ratio]
  it('judges the 95th percentile too when asked, against its own ceiling', () => {
    const baseline = Array.from({ length: 30 }, () => 40);
    const spiky = [...Array.from({ length: 27 }, () => 40), 400, 400, 400];
    expect(judgeLatency({ hook: spiky, baseline }, { ceilingP50Ms: 2000 }).ok).toBe(true);
    expect(judgeLatency({ hook: spiky, baseline }, { ceilingP50Ms: 2000, p95: { ceilingMs: 5000 } }).ok).toBe(false);
    expect(judgeLatency({ hook: baseline, baseline }, { ceilingP50Ms: 2000, p95: { ceilingMs: 5000 } }).ok).toBe(true);
  });

  // [claims: capabilities/spec-first-changes#hook-latency-failure-message]
  it('explains a failure with both series in whole milliseconds, medians, 95th percentiles, the multiple and the ceiling', () => {
    const verdict = judgeLatency({ hook: [340.4, 350.6, 360, 370, 380], baseline: [30.2, 31, 32, 33, 34] }, { ceilingP50Ms: 5000 });
    expect(verdict.ok).toBe(false);
    for (const part of ['hook 340, 351, 360, 370, 380', 'baseline 30, 31, 32, 33, 34', 'median', 'p95', `${LATENCY_MULTIPLE}x`, '5000 ms']) expect(verdict.message).toContain(part);
    expect(() => expectWithinBaseline({ hook: [340, 350, 360, 370, 380], baseline: [30, 31, 32, 33, 34] }, { ceilingP50Ms: 5000 })).toThrow(/baseline 30, 31, 32, 33, 34/);
  });

  // [claims: capabilities/spec-first-changes#hook-decision-log]
  it('rolls the log over past 1 MB instead of growing without bound', () => {
    const repo = hookRepo({ shop: 'observe' });
    runBundle(editOf(repo, 'src/shop/cart.ts'));
    const log = path.join(repo.dir, '.specguard/cache/hooks.jsonl');
    writeFileSync(log, `${'x'.repeat(1_000_100)}\n`);
    runBundle(editOf(repo, 'src/shop/cart.ts'));
    expect(readFileSync(path.join(repo.dir, '.specguard/cache/hooks.1.jsonl'), 'utf8').length).toBeGreaterThan(1_000_000);
    expect(readLog(repo)).toHaveLength(1);
  });

  // [claims: capabilities/spec-first-changes#hook-approval-edit-denied]
  it('denies an edit to an approval already on disk, even one that only changes a hash, and leaves other history alone', () => {
    const repo = hookRepo({ shop: 'observe' });
    const approval = 'specs/history/2026-10-26-approval-aaaaaa-shop.md';
    repo.write(approval, '---\nid: 2026-10-26-approval-aaaaaa-shop\ndate: 2026-10-26\nkind: approval\nmethod: command\napproves:\n  - "capabilities/shop#cart-totals@0123456789abcdef"\n---\n\nApproved.\n');
    const decision = 'specs/history/2026-10-26-a-decision.md';
    repo.write(decision, '---\nid: 2026-10-26-a-decision\ndate: 2026-10-26\nkind: decision\n---\n\nWhy.\n');

    const edit = (rel: string) =>
      claudePayload(repo, { tool: 'Edit', input: { file_path: path.join(repo.dir, rel), old_string: '0123456789abcdef', new_string: 'fedcba9876543210' } });
    const denied = runBundle(edit(approval));
    expect(denied.status).toBe(0);
    expect(denied.json?.hookSpecificOutput.permissionDecision).toBe('deny');

    const allowed = runBundle(edit(decision));
    expect(allowed.status).toBe(0);
    expect(allowed.json?.hookSpecificOutput.permissionDecision).toBeUndefined();
  });
});
