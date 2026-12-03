/**
 * Per-call attribution labels for an AI gateway. A run, repo, phase, rule, category, severity and item label are
 * turned into request headers so a gateway can attribute cost and findings. Only short, printable, non-secret values
 * are sent; anything else is dropped rather than escaped.
 *
 * Spec: specs/capabilities/platform-foundation.md
 */

export interface CallLabels {
  run?: string;
  repo?: string;
  phase?: string;
  rule?: string;
  category?: string;
  severity?: string;
  item?: string;
  /** SpecGuard's own remediation run id; `run` stays the operator's label. */
  remediation?: string;
}

export const DEFAULT_LABEL_HEADER_PREFIX = 'x-specguard-';
const MAX_VALUE_LENGTH = 128;
const LABEL_KEYS: ReadonlyArray<keyof CallLabels> = ['run', 'repo', 'phase', 'rule', 'category', 'severity', 'item', 'remediation'];

/** Headers a caller-supplied (static) header may not set: credentials, protocol framing and hop-by-hop fields. */
const FORBIDDEN_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'anthropic-version', 'anthropic-beta', 'host', 'content-length', 'content-type',
  'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'cookie', 'set-cookie', 'accept-encoding',
]);

/** Reduced to `[A-Za-z0-9-]` and lowercased. Empty for a name that may not be set. */
function headerName(name: string): string {
  const n = name.replace(/[^A-Za-z0-9-]/g, '').toLowerCase();
  return FORBIDDEN_HEADERS.has(n) ? '' : n;
}

/** Printable ASCII, no CR or LF, at most 128 characters; surrounding space trimmed. Otherwise undefined. */
function cleanValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  if (!v || v.length > MAX_VALUE_LENGTH) return undefined;
  return /^[\x20-\x7e]+$/.test(v) ? v : undefined;
}

/**
 * Headers for one call: static headers plus one header per label, named `prefix + key`. Names are reduced to
 * lowercase `[A-Za-z0-9-]`, and credential and hop-by-hop headers (authorization, x-api-key, anthropic-version, host, content-length, connection, ...) are refused; a value that is not clean is dropped. Label headers win over static ones of the same name.
 */
export function labelHeaders(
  labels: CallLabels | undefined,
  opts: { prefix?: string; static?: Record<string, string> } = {},
): Record<string, string> {
  const prefix = opts.prefix ?? DEFAULT_LABEL_HEADER_PREFIX;
  const out: Record<string, string> = {};
  const put = (name: string, value: unknown): void => {
    const n = headerName(name);
    const v = cleanValue(value);
    if (n && v !== undefined) out[n] = v;
  };
  for (const [k, v] of Object.entries(opts.static ?? {})) put(k, v);
  for (const key of LABEL_KEYS) put(prefix + key, labels?.[key]);
  return out;
}

/** The `ANTHROPIC_CUSTOM_HEADERS` format: `Name: value` per line. Same sanitization as `labelHeaders`. */
export function customHeadersEnv(h: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(h)) {
    const n = headerName(k);
    const value = cleanValue(v);
    if (n && value !== undefined) lines.push(`${n}: ${value}`);
  }
  return lines.join('\n');
}

/** Labels from `SPECGUARD_LLM_LABELS` (`run=a;repo=b`, split on `;` or `,`) and `SPECGUARD_RUN_ID`. Unknown keys are ignored. */
export function labelsFromEnv(env: NodeJS.ProcessEnv = process.env): CallLabels {
  const out: CallLabels = {};
  for (const part of (env.SPECGUARD_LLM_LABELS ?? '').split(/[;,]/)) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim() as keyof CallLabels;
    const value = part.slice(eq + 1).trim();
    if (LABEL_KEYS.includes(key) && value) out[key] = value;
  }
  const runId = env.SPECGUARD_RUN_ID?.trim();
  if (runId && !out.run) out.run = runId;
  return out;
}
