/**
 * Which Semgrep rule sets a scan uses. The default is `auto`; a run that must be reproducible pins them:
 * `security.semgrep.configs` in the config, or the operator's `SPECGUARD_SEMGREP_CONFIGS` (a comma list, real
 * environment only, which wins). An entry is a registry id (`auto`, `p/<ruleset>`, `r/<rule>`) or a local rule file or
 * directory. A local path from an in-repository (untrusted) config must stay inside the repository and contain no
 * symbolic link; the operator's own env var or trusted config may name any path. The initial scan and the re-scan of a fix
 * resolve the same list, so the finding delta compares like with like.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { realEnvOnly } from './env.js';
import { configIsTrusted } from './fixer-trust.js';
import type { SpecGuardConfig } from './types.js';

export type SemgrepConfigEntry = { kind: 'registry'; value: string } | { kind: 'local'; value: string; host: string };

export const DEFAULT_SEMGREP_CONFIGS = ['auto'] as const;
export const SEMGREP_CONFIGS_ENV = 'SPECGUARD_SEMGREP_CONFIGS';
const REGISTRY_ID = /^(auto|[pr]\/[A-Za-z0-9][A-Za-z0-9._/-]*)$/;

export class SemgrepConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SemgrepConfigError';
  }
}

/** No component from `root` down to `abs` is a symbolic link, and the real path stays under the real root. */
function confinedAndPlain(root: string, abs: string): string | undefined {
  const relative = path.relative(root, abs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return 'is outside the repository';
  let cur = path.resolve(root);
  for (const part of relative.split(path.sep)) {
    cur = path.join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return 'does not exist';
    }
    if (st.isSymbolicLink()) return 'goes through a symbolic link';
  }
  if (path.relative(realpathSync(root), realpathSync(abs)).startsWith('..')) return 'resolves outside the repository';
  return undefined;
}

/**
 * The entries to scan with. Throws `SemgrepConfigError` for an entry that is neither a registry id nor an acceptable
 * path, rather than quietly scanning with fewer rules (a pinned scan that silently changed would not be reproducible).
 */
export function resolveSemgrepConfigs(
  config: Pick<SpecGuardConfig, 'resolvedVia'> & { security?: { semgrep?: { configs?: string[] } }; rootDir?: string },
  root: string = config.rootDir ?? process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): SemgrepConfigEntry[] {
  const fromEnv = (realEnvOnly(env)[SEMGREP_CONFIGS_ENV] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const trusted = fromEnv.length > 0 || configIsTrusted(config);
  const raw = fromEnv.length > 0 ? fromEnv : config.security?.semgrep?.configs?.length ? config.security.semgrep.configs : [...DEFAULT_SEMGREP_CONFIGS];
  return raw.map((entry) => {
    if (REGISTRY_ID.test(entry)) return { kind: 'registry' as const, value: entry };
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(entry) || entry.startsWith('-')) throw new SemgrepConfigError(`semgrep config "${entry}" is not a registry id (auto, p/<ruleset>, r/<rule>) or a local path`);
    const host = path.resolve(root, entry);
    if (!trusted) {
      const why = confinedAndPlain(root, host);
      if (why) throw new SemgrepConfigError(`semgrep config "${entry}" ${why}; a repository's own config may only name rule files inside the repository (set ${SEMGREP_CONFIGS_ENV} in the environment to use others)`);
    } else {
      try {
        lstatSync(host);
      } catch {
        throw new SemgrepConfigError(`semgrep config "${entry}" does not exist`);
      }
    }
    return { kind: 'local' as const, value: entry, host };
  });
}
