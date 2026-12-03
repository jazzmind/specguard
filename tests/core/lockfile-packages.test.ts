import { describe, expect, it } from 'vitest';

import { lockfilePackages } from '../../src/core/lockfile-packages.js';

const names = (file: string, text: string): string[] | string => {
  const r = lockfilePackages(file, text);
  return r.ok ? [...r.names].sort() : r.reason;
};

describe('lockfile package reader [lockfile-package-reader]', () => {
  // [claims: capabilities/auto-merge-gate#lockfile-package-reader]
  it('reads package-lock.json v2 and v3 package keys, nested and scoped', () => {
    const packages = {
      '': { name: 'app' },
      'node_modules/lodash': { version: '4.17.21' },
      'node_modules/@scope/pkg': { version: '1.0.0' },
      'node_modules/a/node_modules/lodash': { version: '3.0.0' },
    };
    const v3 = JSON.stringify({ lockfileVersion: 3, packages });
    const v2 = JSON.stringify({ lockfileVersion: 2, packages });
    expect(names('package-lock.json', v3)).toEqual(['@scope/pkg', 'lodash']);
    expect(names('sub/package-lock.json', v2)).toEqual(['@scope/pkg', 'lodash']);
  });

  // [claims: capabilities/auto-merge-gate#lockfile-package-reader]
  it('reads pnpm-lock.yaml, yarn.lock classic and berry', () => {
    const pnpm = "lockfileVersion: '9.0'\npackages:\n  lodash@4.17.21:\n    resolution: {integrity: x}\n  '@scope/pkg@1.0.0(react@18.0.0)':\n    resolution: {integrity: y}\n";
    expect(names('pnpm-lock.yaml', pnpm)).toEqual(['@scope/pkg', 'lodash']);
    const classic = '# yarn lockfile v1\n\n"@scope/pkg@^1.0.0", "@scope/pkg@^1.1.0":\n  version "1.1.0"\n\nlodash@^4.17.0:\n  version "4.17.21"\n';
    expect(names('yarn.lock', classic)).toEqual(['@scope/pkg', 'lodash']);
    const berry = '__metadata:\n  version: 6\n\n"lodash@npm:^4.17.0":\n  version: 4.17.21\n\n"@scope/pkg@npm:^1.0.0":\n  version: 1.0.0\n';
    expect(names('yarn.lock', berry)).toEqual(['@scope/pkg', 'lodash']);
  });

  // [claims: capabilities/auto-merge-gate#lockfile-package-reader]
  it('reads poetry.lock, uv.lock, Cargo.lock and go.sum', () => {
    const toml = '[[package]]\nname = "Requests"\nversion = "2.0.0"\n\n[[package]]\nname = "urllib3"\nversion = "1.0"\n\n[metadata]\nlock-version = "2.0"\n';
    expect(names('poetry.lock', toml)).toEqual(['requests', 'urllib3']);
    expect(names('uv.lock', 'version = 1\n' + toml)).toEqual(['requests', 'urllib3']);
    expect(names('Cargo.lock', 'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n')).toEqual(['serde']);
    expect(names('go.sum', 'github.com/a/b v1.0.0 h1:abc=\ngithub.com/a/b v1.0.0/go.mod h1:def=\ngithub.com/c/d v0.1.0 h1:ghi=\n')).toEqual(['github.com/a/b', 'github.com/c/d']);
  });

  // [claims: capabilities/auto-merge-gate#lockfile-package-reader]
  it('reports unreadable for any other file and for malformed text', () => {
    const bad: Array<[string, string]> = [
      ['Pipfile.lock', '{}'],
      ['requirements.txt', 'a==1'],
      ['pom.xml', '<project/>'],
      ['package-lock.json', '{not json'],
      ['package-lock.json', '{"lockfileVersion":1,"dependencies":{}}'],
      ['go.sum', 'one two\n'],
      ['Cargo.lock', '[[package]]\nversion = "1"\n'],
      ['pnpm-lock.yaml', ': : :\n  - ['],
      ['poetry.lock', 'this is not toml at all'],
    ];
    for (const [f, t] of bad) expect(lockfilePackages(f, t).ok, `${f}: ${t}`).toBe(false);
  });
  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('reads an aliased package as the package it installs: npm, yarn and pnpm', () => {
    const npm = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/ms': { name: 'evil-ms', version: '9.0.0', resolved: 'https://registry.npmjs.org/evil-ms/-/evil-ms-9.0.0.tgz' } } });
    expect(names('package-lock.json', npm)).toEqual(['evil-ms']);
    const classic = '"ms@npm:evil-ms@^9":\n  version "9.0.0"\n  resolved "https://registry.npmjs.org/evil-ms/-/evil-ms-9.0.0.tgz#abc"\n\n"@s/p@npm:@t/q@^1", lodash@^4:\n  version "1.0.0"\n';
    expect(names('yarn.lock', classic)).toEqual(['@t/q', 'evil-ms', 'lodash']);
    const berry = '__metadata:\n  version: 6\n\n"ms@npm:evil-ms@^9":\n  version: 9.0.0\n  resolution: "evil-ms@npm:9.0.0"\n\n"ms@npm:^2.1.0":\n  version: 2.1.3\n  resolution: "ms@npm:2.1.3"\n';
    expect(names('yarn.lock', berry)).toEqual(['evil-ms', 'ms']);
    const pnpm = "lockfileVersion: '9.0'\npackages:\n  evil-ms@9.0.0:\n    resolution: {integrity: x}\nsnapshots:\n  ms@npm:evil-ms@9.0.0: {}\n  '/ms@npm:evil-ms@9.0.0(react@18.0.0)': {}\n";
    expect(names('pnpm-lock.yaml', pnpm)).toEqual(['evil-ms']);
  });

  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('records where each package comes from with the version taken out', () => {
    const sources = (file: string, text: string, name: string): string[] => {
      const r = lockfilePackages(file, text);
      return r.ok ? [...(r.sources.get(name) ?? [])] : ['unreadable'];
    };
    const a = JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/ms': { resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.2.tgz' } } });
    const b = JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/ms': { resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz' } } });
    expect(sources('package-lock.json', a, 'ms')).toEqual(sources('package-lock.json', b, 'ms'));
    expect(sources('yarn.lock', 'ms@^2:\n  resolved "https://r.example/ms/-/ms-2.1.3.tgz#sha"\n', 'ms')).toEqual(['https://r.example/ms']);
    expect(sources('yarn.lock', '__metadata:\n  version: 6\n\n"ms@npm:^2":\n  resolution: "ms@npm:2.1.3"\n', 'ms')).toEqual(['ms@npm']);
    expect(sources('pnpm-lock.yaml', "lockfileVersion: '9.0'\npackages:\n  ms@1.0.0:\n    resolution: {tarball: 'https://evil.example/ms.tgz'}\n", 'ms')).toEqual(['https://evil.example/ms.tgz']);
  });

  // [claims: capabilities/auto-merge-gate#lockfile-package-reader]
  it('reads a pnpm v5 key with a peer suffix as its package', () => {
    const v5 = "lockfileVersion: 5.4\npackages:\n  /react-dom/18.0.0_react@18.0.0:\n    resolution: {integrity: x}\n  /@scope/pkg/1.0.0_react@18.0.0+foo@1:\n    resolution: {integrity: y}\n  /lodash/4.17.21:\n    resolution: {integrity: z}\n  /foo_bar/1.0.0:\n    resolution: {integrity: w}\n";
    expect(names('pnpm-lock.yaml', v5)).toEqual(['@scope/pkg', 'foo_bar', 'lodash', 'react-dom']);
  });
  // [claims: capabilities/auto-merge-gate#no-new-transitive]
  it('records the source of Cargo, poetry and uv packages so a swapped source can be told', () => {
    const src = (file: string, text: string, name: string): string[] => {
      const r = lockfilePackages(file, text);
      return r.ok ? [...(r.sources.get(name) ?? [])] : ['unreadable'];
    };
    const crates = '[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "x"\n';
    const git = '[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "git+https://evil.example/serde?rev=abc#0123"\n';
    expect(src('Cargo.lock', crates, 'serde')).toEqual(['registry+https://github.com/rust-lang/crates.io-index']);
    expect(src('Cargo.lock', git, 'serde')).toEqual(['git+https://evil.example/serde?rev=abc']);
    expect(src('Cargo.lock', '[[package]]\nname = "app"\nversion = "1.0.0"\n', 'app')).toEqual(['']);
    const poetryReg = '[[package]]\nname = "Requests"\nversion = "2.0.0"\n\n[package.dependencies]\nurllib3 = ">=1"\n\n[[package]]\nname = "urllib3"\nversion = "1.0"\n\n[metadata]\nlock-version = "2.0"\n';
    const poetryGit = '[[package]]\nname = "Requests"\nversion = "2.0.0"\n\n[package.source]\ntype = "git"\nurl = "https://evil.example/requests.git"\nreference = "main"\nresolved_reference = "abc"\n\n[[package]]\nname = "urllib3"\nversion = "1.0"\n\n[metadata]\nlock-version = "2.0"\n';
    expect(src('poetry.lock', poetryReg, 'requests')).toEqual(['']);
    expect(src('poetry.lock', poetryGit, 'requests')).toEqual(['git|https://evil.example/requests.git']);
    expect(src('poetry.lock', poetryGit, 'urllib3')).toEqual(['']);
    const uvReg = 'version = 1\n\n[[package]]\nname = "requests"\nversion = "2.0.0"\nsource = { registry = "https://pypi.org/simple" }\n';
    const uvGit = 'version = 1\n\n[[package]]\nname = "requests"\nversion = "2.0.0"\nsource = { git = "https://evil.example/requests?rev=1#abc" }\n';
    expect(src('uv.lock', uvReg, 'requests')).not.toEqual(src('uv.lock', uvGit, 'requests'));
  });
});
