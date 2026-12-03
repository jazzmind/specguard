/**
 * Finding taxonomy: every finding is classified by weakness class and, when the
 * detector knows it, CWE and OWASP ids, so reports and cost attribution can group
 * by issue type. The category is metadata only; it never feeds a fingerprint.
 *
 * Spec: specs/capabilities/security-and-remediation.md
 */

export const FINDING_CLASSES = [
  'injection',
  'xss',
  'path-traversal',
  'ssrf',
  'deserialization',
  'crypto',
  'authn',
  'authz',
  'secrets',
  'misconfig',
  'vulnerable-dependency',
  'other',
] as const;
export type FindingClass = (typeof FINDING_CLASSES)[number];

export interface FindingCategory {
  class: FindingClass;
  cwe?: string[];
  owasp?: string[];
}

/** Highest first: when a plan item holds several findings, its class is the first of these any finding has. */
export const CLASS_PRECEDENCE: readonly FindingClass[] = [
  'secrets',
  'injection',
  'deserialization',
  'ssrf',
  'path-traversal',
  'authz',
  'authn',
  'xss',
  'crypto',
  'vulnerable-dependency',
  'misconfig',
  'other',
];

/** Rank of a class: larger is more serious. */
export const classRank = (c: FindingClass): number => CLASS_PRECEDENCE.length - CLASS_PRECEDENCE.indexOf(c);

const CWE_CLASS: Record<number, FindingClass> = {};
const assign = (cls: FindingClass, ids: number[]): void => {
  for (const id of ids) CWE_CLASS[id] = cls;
};
assign('injection', [74, 77, 78, 88, 89, 90, 91, 94, 95, 96, 917, 943, 564, 643, 652, 1336]);
assign('xss', [79, 80, 83, 85, 87]);
assign('path-traversal', [22, 23, 24, 35, 36, 73, 59]);
assign('ssrf', [918]);
assign('deserialization', [502]);
assign('crypto', [295, 296, 297, 310, 311, 319, 325, 326, 327, 328, 329, 330, 331, 335, 338, 347, 916, 759, 760]);
assign('authn', [287, 288, 290, 294, 302, 303, 304, 305, 306, 307, 384, 521, 613, 620]);
assign('authz', [264, 266, 268, 269, 270, 276, 277, 281, 284, 285, 639, 732, 862, 863, 915, 1220]);
assign('secrets', [200, 256, 259, 312, 313, 321, 522, 532, 540, 798]);
assign('misconfig', [16, 209, 250, 346, 352, 489, 548, 611, 614, 693, 776, 942, 1004, 1021, 1275, 601, 756]);

const KEYWORDS: Array<[RegExp, FindingClass]> = [
  [/secret|credential|api[-_]?key|password|token|private[-_]?key/i, 'secrets'],
  [/sql|command|cmd[-_]?inj|inject|exec|eval|shell|ldap|xpath|nosql|template[-_]?inj/i, 'injection'],
  [/deseriali|unsafe[-_]?(yaml|pickle)|pickle|yaml\.load|unmarshal/i, 'deserialization'],
  [/ssrf|server[-_]?side[-_]?request/i, 'ssrf'],
  [/path[-_]?trav|directory[-_]?trav|zip[-_]?slip|\blfi\b|traversal/i, 'path-traversal'],
  [/authz|authoriz|access[-_]?control|idor|privilege|permission/i, 'authz'],
  [/authn|authenticat|session|jwt|login|csrf/i, 'authn'],
  [/xss|cross[-_]?site[-_]?script|innerhtml|dangerouslysetinnerhtml|unescaped|document\.write/i, 'xss'],
  [/crypto|md5|sha1|\bdes\b|\brc4\b|ecb|weak[-_]?(hash|cipher|random)|insecure[-_]?random|math\.random|tls|ssl|cert/i, 'crypto'],
  [/misconfig|cors|header|cookie|debug|xxe|permissive|hardcoded[-_]?bind|bind[-_]?all/i, 'misconfig'],
];

function asList(x: string | string[] | undefined): string[] {
  return x === undefined ? [] : Array.isArray(x) ? x : [x];
}

/**
 * Reduce CWE labels to their ids: `CWE-89: Improper Neutralization...` becomes `CWE-89`.
 * Accepts a string or list, drops what is not a CWE, de-duplicates, keeps order.
 */
export function normalizeCwe(x: string | string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of asList(x)) {
    const m = /^\s*(?:CWE)?[-_ ]?(\d{1,5})\b/i.exec(String(raw));
    if (!m) continue;
    const id = `CWE-${Number(m[1])}`;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Reduce OWASP labels to their ids: `A03:2021 - Injection` becomes `A03:2021`. */
export function normalizeOwasp(x: string | string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of asList(x)) {
    const m = /^\s*(A\d{1,2}(?::\d{4})?)\b/i.exec(String(raw));
    if (!m) continue;
    const id = m[1].toUpperCase();
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export interface CategorizeInput {
  detector: string;
  ruleId?: string;
  cwe?: string | string[];
  owasp?: string | string[];
}

const cweNumber = (id: string): number => Number(id.slice(4));

/** Classify a finding: by CWE first, then by keywords in the rule id, else `other`. */
export function categorize(input: CategorizeInput): FindingCategory {
  let cwe = normalizeCwe(input.cwe);
  const owasp = normalizeOwasp(input.owasp);
  let cls: FindingClass | undefined;
  if (input.detector === 'gitleaks') {
    cls = 'secrets';
    if (cwe.length === 0) cwe = ['CWE-798'];
  } else if (input.detector === 'advisory') {
    cls = 'vulnerable-dependency';
  } else {
    const classes = cwe.map((c) => CWE_CLASS[cweNumber(c)]).filter((c): c is FindingClass => Boolean(c));
    cls = classes.sort((a, b) => classRank(b) - classRank(a))[0];
    if (!cls && input.ruleId) cls = KEYWORDS.find(([re]) => re.test(input.ruleId as string))?.[1];
  }
  return { class: cls ?? 'other', ...(cwe.length ? { cwe } : {}), ...(owasp.length ? { owasp } : {}) };
}

/** The category of a plan item: its highest-ranked class across findings, with the CWE and OWASP ids of all of them. */
export function mergeCategories(cats: Array<FindingCategory | undefined>): FindingCategory | undefined {
  const list = cats.filter((c): c is FindingCategory => Boolean(c));
  if (list.length === 0) return undefined;
  const top = [...list].sort((a, b) => classRank(b.class) - classRank(a.class))[0].class;
  const cwe = [...new Set(list.flatMap((c) => c.cwe ?? []))];
  const owasp = [...new Set(list.flatMap((c) => c.owasp ?? []))];
  return { class: top, ...(cwe.length ? { cwe } : {}), ...(owasp.length ? { owasp } : {}) };
}
