/**
 * Hints about what a Semgrep rule accepts as a fix, read from the local rule files a scan was configured with.
 *
 * A taint rule only stops reporting when the code passes through one of its own `pattern-sanitizers`, so a correct fix
 * in another form is still reported. The hint is the rule's sanitizer list, handed to a fixer that is retrying after
 * verification rejected its first attempt. Only files named by `resolveSemgrepConfigs` are read (it has already applied
 * the trust rules); registry entries, directories, unreadable or very large files give no hint and nothing here throws.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { readFileSync, statSync } from 'node:fs';

import { parse, stringify } from 'yaml';

import type { SemgrepConfigEntry } from './semgrep-config.js';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_HINT_CHARS = 1500;

interface Rule {
  id: string;
  sanitizers?: unknown;
}

const parsed = new Map<string, Rule[]>();

/** Forget parsed rule files (tests). */
export function resetRuleHintCache(): void {
  parsed.clear();
}

function rulesIn(file: string): Rule[] {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return [];
    const key = `${file}:${st.size}:${st.mtimeMs}`;
    const hit = parsed.get(key);
    if (hit) return hit;
    const doc = parse(readFileSync(file, 'utf8')) as { rules?: unknown } | null;
    const rules: Rule[] = [];
    for (const r of Array.isArray(doc?.rules) ? doc!.rules : []) {
      if (r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string') {
        rules.push({ id: (r as { id: string }).id, sanitizers: (r as Record<string, unknown>)['pattern-sanitizers'] });
      }
    }
    parsed.set(key, rules);
    return rules;
  } catch {
    return [];
  }
}

/** The finding id as written, and with a repeated last segment dropped (a rule file named after its rule). */
function candidates(findingId: string): string[] {
  const parts = findingId.split('.');
  const out = [findingId];
  if (parts.length > 1 && parts[parts.length - 1] === parts[parts.length - 2]) out.push(parts.slice(0, -1).join('.'));
  return out;
}

/** A compact text naming the sanitizers the rule for `findingId` accepts, or undefined. */
export function semgrepRuleHints(entries: readonly SemgrepConfigEntry[], findingId: string): string | undefined {
  try {
    const ids = candidates(findingId);
    let best: Rule | undefined;
    for (const e of entries) {
      if (e.kind !== 'local') continue;
      for (const r of rulesIn(e.host)) {
        if (!r.sanitizers || !ids.some((id) => id === r.id || id.endsWith(`.${r.id}`))) continue;
        if (!best || r.id.length > best.id.length) best = r;
      }
    }
    if (!best) return undefined;
    const text = stringify({ 'pattern-sanitizers': best.sanitizers }).trim();
    return text.length > MAX_HINT_CHARS ? `${text.slice(0, MAX_HINT_CHARS)}\n...` : text;
  } catch {
    return undefined;
  }
}
