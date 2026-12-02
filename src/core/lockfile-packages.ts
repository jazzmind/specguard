/**
 * The set of package names in a lockfile. The auto-merge gate compares the set before and after a change: a name
 * that appears only after is a package nobody chose. Versions are ignored, so a bump of an existing package is
 * not a new package. Pure: reads nothing from disk.
 *
 * Spec: specs/capabilities/auto-merge-gate.md
 */
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

export type LockfileResult = { ok: true; names: Set<string> } | { ok: false; reason: string };

const names = (set: Iterable<string>): LockfileResult => ({ ok: true, names: new Set(set) });
const unreadable = (file: string, why: string): LockfileResult => ({ ok: false, reason: `${file}: ${why}` });

function npmLock(file: string, text: string): LockfileResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return unreadable(file, 'not valid JSON');
  }
  const o = json as { lockfileVersion?: unknown; packages?: unknown } | null;
  if (!o || typeof o !== 'object' || (o.lockfileVersion !== 2 && o.lockfileVersion !== 3) || !o.packages || typeof o.packages !== 'object') {
    return unreadable(file, 'only lockfileVersion 2 and 3 with a packages map are read');
  }
  const out = new Set<string>();
  for (const [key, value] of Object.entries(o.packages as Record<string, { name?: unknown } | null>)) {
    if (key === '') continue;
    const marker = key.lastIndexOf('node_modules/');
    if (marker >= 0) out.add(key.slice(marker + 'node_modules/'.length));
    else out.add(typeof value?.name === 'string' ? value.name : key); // a workspace package
  }
  return names(out);
}

/** `/lodash@4.17.21`, `@scope/pkg@1.0.0(react@18.0.0)` (v6+) or `/@scope/pkg/1.0.0` (v5) -> the package name. */
function pnpmName(key: string): string | undefined {
  const bare = key.replace(/^\//, '').replace(/\(.*$/, '');
  const at = bare.indexOf('@', 1);
  if (at > 0) return bare.slice(0, at);
  const slash = bare.lastIndexOf('/');
  return slash > 0 ? bare.slice(0, slash) : undefined;
}

function pnpmLock(file: string, text: string): LockfileResult {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return unreadable(file, 'not valid YAML');
  }
  const o = doc as { lockfileVersion?: unknown; packages?: unknown; snapshots?: unknown } | null;
  if (!o || typeof o !== 'object' || o.lockfileVersion === undefined) return unreadable(file, 'no lockfileVersion');
  const out = new Set<string>();
  for (const section of [o.packages, o.snapshots]) {
    if (section === undefined || section === null) continue;
    if (typeof section !== 'object') return unreadable(file, 'packages is not a map');
    for (const key of Object.keys(section)) {
      const name = pnpmName(key);
      if (!name) return unreadable(file, `cannot read the package in ${key}`);
      out.add(name);
    }
  }
  return names(out);
}

function yarnLock(file: string, text: string): LockfileResult {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#') || /^\s/.test(line)) continue;
    if (line === '__metadata:') continue;
    if (!line.endsWith(':')) return unreadable(file, `unexpected line: ${line.slice(0, 40)}`);
    for (const raw of line.slice(0, -1).split(',')) {
      const spec = raw.trim().replace(/^"|"$/g, '');
      const at = spec.indexOf('@', 1);
      if (at <= 0) return unreadable(file, `cannot read the package in ${line.slice(0, 40)}`);
      out.add(spec.slice(0, at));
    }
  }
  return names(out);
}

const pythonName = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, '-');

/** `[[package]]` tables with a `name`: poetry.lock, uv.lock and Cargo.lock. */
function tomlLock(file: string, text: string, normalize: (n: string) => string): LockfileResult {
  const out = new Set<string>();
  let open = false;
  let named = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#') || /^\s/.test(line) || /^[\]})]/.test(line)) continue;
    if (line.trim() === '[[package]]') {
      if (open && !named) return unreadable(file, 'a [[package]] table has no name');
      open = true;
      named = false;
      continue;
    }
    if (line.startsWith('[')) {
      if (open && !named) return unreadable(file, 'a [[package]] table has no name');
      open = false;
      continue;
    }
    if (!/^[\w."'-]+\s*=/.test(line)) return unreadable(file, `not TOML: ${line.slice(0, 40)}`);
    const m = open && !named ? /^name\s*=\s*"([^"]+)"/.exec(line) : null;
    if (m) {
      out.add(normalize(m[1]!));
      named = true;
    }
  }
  if (open && !named) return unreadable(file, 'a [[package]] table has no name');
  return names(out);
}

function goSum(file: string, text: string): LockfileResult {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const f = line.trim().split(/\s+/);
    if (f.length !== 3 || !f[2]!.startsWith('h1:')) return unreadable(file, `unexpected line: ${line.slice(0, 40)}`);
    out.add(f[0]!);
  }
  return names(out);
}

/** Package names in the lockfile `file` (any directory) with content `text`; unreadable for any other file or malformed text. */
export function lockfilePackages(file: string, text: string): LockfileResult {
  switch (path.posix.basename(file.replace(/\\/g, '/'))) {
    case 'package-lock.json':
      return npmLock(file, text);
    case 'pnpm-lock.yaml':
      return pnpmLock(file, text);
    case 'yarn.lock':
      return yarnLock(file, text);
    case 'poetry.lock':
    case 'uv.lock':
      return tomlLock(file, text, pythonName);
    case 'Cargo.lock':
      return tomlLock(file, text, (n) => n);
    case 'go.sum':
      return goSum(file, text);
    default:
      return unreadable(file, 'not a lockfile this gate can read');
  }
}
