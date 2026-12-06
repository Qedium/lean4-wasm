import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildModuleList, DEFAULT_EXCLUDED_ROOTS, selectLibModules } from './list-lib-modules.ts';
import { indexArtifacts } from './mathlib-core-tactics.ts';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const workspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'list-lib-modules-'));
  dirs.push(root);
  return root;
};

const writeLib = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
};

describe('selectLibModules', () => {
  it('排除核心根，并跳过缺少 .olean / .olean.private 的模块', () => {
    const root = workspace();
    const lib = join(root, 'lib');
    writeLib(lib, {
      'Init/Prelude.olean': 'i',
      'Init/Prelude.olean.private': 'i',
      'Mathlib/A.olean': 'a',
      'Mathlib/A.olean.private': 'a',
      'Mathlib/A.ir': 'a',
      'Mathlib/B.olean': 'b',
      'Batteries/C.olean': 'c',
      'Batteries/C.olean.private': 'c',
      'Batteries/C.olean.server': 'c',
    });

    const selection = selectLibModules(indexArtifacts(lib));
    expect(selection.modules).toEqual(['Batteries.C', 'Mathlib.A']);
    expect(selection.stats.excludedCore).toBe(1);
    expect(selection.stats.skippedNoPrivate).toBe(1);
    expect(selection.stats.selected).toBe(2);
    expect(selection.stats.suffixCounts['.olean']).toBe(2);
    expect(selection.stats.suffixCounts['.olean.server']).toBe(1);
  });

  it('支持自定义排除根', () => {
    const root = workspace();
    const lib = join(root, 'lib');
    writeLib(lib, {
      'Mathlib/A.olean': 'a',
      'Mathlib/A.olean.private': 'a',
      'Foo/B.olean': 'b',
      'Foo/B.olean.private': 'b',
    });
    const selection = selectLibModules(indexArtifacts(lib), new Set(['Foo']));
    expect(selection.modules).toEqual(['Mathlib.A']);
    expect(selection.stats.excludedCore).toBe(1);
  });
});

describe('buildModuleList', () => {
  it('写出排序后的模块清单', () => {
    const root = workspace();
    const lib = join(root, 'lib');
    writeLib(lib, {
      'Mathlib/Z.olean': 'z',
      'Mathlib/Z.olean.private': 'z',
      'Aesop/A.olean': 'a',
      'Aesop/A.olean.private': 'a',
    });
    const out = join(root, 'out', 'modules.json');
    const result = buildModuleList({ libDir: lib, outPath: out });
    expect(result.modules).toEqual(['Aesop.A', 'Mathlib.Z']);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(['Aesop.A', 'Mathlib.Z']);
    expect(DEFAULT_EXCLUDED_ROOTS).toContain('Init');
  });

  it('空库或没有可选模块时报错', () => {
    const root = workspace();
    const empty = join(root, 'empty');
    mkdirSync(empty);
    expect(() => buildModuleList({ libDir: empty, outPath: join(root, 'o.json') })).toThrow();
    const onlyCore = join(root, 'core');
    writeLib(onlyCore, {
      'Init/Prelude.olean': 'i',
      'Init/Prelude.olean.private': 'i',
    });
    expect(() => buildModuleList({ libDir: onlyCore, outPath: join(root, 'o.json') })).toThrow(
      /没有可打包的模块/,
    );
  });
});
