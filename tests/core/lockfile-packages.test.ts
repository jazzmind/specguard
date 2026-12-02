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
});
