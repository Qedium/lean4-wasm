import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectModuleArtifacts, packageWasm64Extensions } from './package-wasm64-extensions.ts';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const workspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'pkg-ext-'));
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

describe('packageWasm64Extensions', () => {
  it('按扩展打包索引与分片，并写入 key/source/hash 回执', () => {
    const root = workspace();
    const libDir = join(root, 'lib');
    const outDir = join(root, 'out');
    writeLib(libDir, {
      'Mathlib/Order/Basic.olean': 'order-olean',
      'Mathlib/Order/Basic.olean.server': 'order-server',
    });
    const specPath = join(root, 'spec.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        keyPrefix: 'wasm-lean4/4.36.0-rc2-wasm64/extensions',
        level: 1,
        extensions: [
          {
            id: 'mathlib',
            label: 'Mathlib 教学子集',
            requires: [],
            lib: libDir,
            roots: ['Mathlib'],
            prefix: 'lean-mathlib-64',
          },
        ],
      }),
    );

    const extensions = packageWasm64Extensions({ specPath, outDir, chunkBytes: 1024 });

    expect(extensions).toHaveLength(1);
    const [mathlib] = extensions;
    expect(mathlib?.id).toBe('mathlib');
    expect(mathlib?.requires).toEqual([]);
    expect(mathlib?.assets.map((asset) => asset.name)).toEqual([
      'lean-mathlib-64.index.json',
      'lean-mathlib-64-00.pack.zst.bin',
    ]);
    const pack = mathlib?.assets[1];
    expect(pack?.key).toBe(
      'wasm-lean4/4.36.0-rc2-wasm64/extensions/mathlib/lean-mathlib-64-00.pack.zst.bin',
    );
    expect(pack?.source).toBe('lean-mathlib-64-00.pack.zst.bin');
    expect(pack?.encoding).toBe('zstd');
    expect(pack?.uncompressedBytes).toBeGreaterThan(0);
    const index = JSON.parse(readFileSync(join(outDir, 'lean-mathlib-64.index.json'), 'utf8')) as {
      files: Array<{ path: string }>;
    };
    expect(index.files.map((file) => file.path)).toEqual([
      'Mathlib/Order/Basic.olean',
      'Mathlib/Order/Basic.olean.server',
    ]);
  });

  it('扩展目录没有 olean 时直接失败，不产出空包', () => {
    const root = workspace();
    const specPath = join(root, 'spec.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        keyPrefix: 'x',
        extensions: [
          {
            id: 'mathlib',
            label: 'Mathlib',
            lib: root,
            roots: ['Mathlib'],
            prefix: 'lean-mathlib-64',
          },
        ],
      }),
    );

    expect(() => packageWasm64Extensions({ specPath, outDir: join(root, 'out') })).toThrow(
      /没有 olean/,
    );
  });

  it('拒绝未声明的依赖与重复 id', () => {
    const root = workspace();
    const specPath = join(root, 'spec.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        keyPrefix: 'x',
        extensions: [
          {
            id: 'mathlib',
            label: 'Mathlib',
            requires: ['std'],
            lib: root,
            roots: ['Mathlib'],
            prefix: 'lean-mathlib-64',
          },
        ],
      }),
    );

    expect(() => packageWasm64Extensions({ specPath, outDir: join(root, 'out') })).toThrow(
      /未声明/,
    );
  });

  it('按显式模块清单打包，并允许 requires 引用 knownExtensions', () => {
    const root = workspace();
    const libDir = join(root, 'lib');
    writeLib(libDir, {
      'Mathlib/Tactic/Ring.olean': 'ring',
      'Mathlib/Tactic/Ring.olean.private': 'ring-private',
      'Mathlib/Tactic/Ring.olean.server': 'ring-server',
      'Mathlib/Tactic/Ring.ilean': 'ring-ilean',
      'Mathlib/Tactic/Ring.ir': 'ring-ir',
      'Mathlib/Tactic/Ring.ir.sig': 'ring-ir-sig',
      'Mathlib/Tactic/Unlisted.olean': 'unlisted',
    });
    const modulesPath = join(root, 'modules.json');
    writeFileSync(modulesPath, `${JSON.stringify(['Mathlib.Tactic.Ring'])}\n`);
    const specPath = join(root, 'spec.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        keyPrefix: 'x',
        level: 1,
        knownExtensions: ['std', 'mathlib'],
        extensions: [
          {
            id: 'mathlib-core-tactics',
            label: 'Mathlib 核心战术',
            requires: ['std', 'mathlib'],
            lib: libDir,
            modules: modulesPath,
            prefix: 'lean-mathlib-core-tactics-64',
          },
        ],
      }),
    );

    const [extension] = packageWasm64Extensions({ specPath, outDir: join(root, 'out') });
    expect(extension?.requires).toEqual(['std', 'mathlib']);
    const index = JSON.parse(
      readFileSync(join(root, 'out', 'lean-mathlib-core-tactics-64.index.json'), 'utf8'),
    ) as { files: Array<{ path: string }> };
    expect(index.files.map((file) => file.path)).toEqual([
      'Mathlib/Tactic/Ring.ilean',
      'Mathlib/Tactic/Ring.ir',
      'Mathlib/Tactic/Ring.ir.sig',
      'Mathlib/Tactic/Ring.olean',
      'Mathlib/Tactic/Ring.olean.private',
      'Mathlib/Tactic/Ring.olean.server',
    ]);
  });

  it('显式模块缺少 .olean.private 时失败', () => {
    const root = workspace();
    const libDir = join(root, 'lib');
    writeLib(libDir, { 'Mathlib/Tactic/Ring.olean': 'ring' });
    const modulesPath = join(root, 'modules.json');
    writeFileSync(modulesPath, `${JSON.stringify(['Mathlib.Tactic.Ring'])}\n`);
    const specPath = join(root, 'spec.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        keyPrefix: 'x',
        extensions: [
          {
            id: 'mathlib-core-tactics',
            label: 'x',
            lib: libDir,
            modules: modulesPath,
            prefix: 'lean-mathlib-core-tactics-64',
          },
        ],
      }),
    );
    expect(() => packageWasm64Extensions({ specPath, outDir: join(root, 'out') })).toThrow(
      /缺少 \.olean\.private/,
    );
  });

  it('拒绝非法模块名（斜杠、反斜杠、空段、首尾点、空白、NUL），并放行合法 Unicode/撇号/法文引号模块名', () => {
    const root = workspace();
    const libDir = join(root, 'lib');
    const invalidNames = [
      '',
      ' ',
      'Mathlib/Basic',
      'Mathlib\\Basic',
      'Mathlib..Basic',
      '.Mathlib.Basic',
      'Mathlib.Basic.',
      'Mathlib.Basic\0',
      'Mathlib. Basic',
    ];
    for (const bad of invalidNames) {
      expect(() => collectModuleArtifacts(libDir, [bad])).toThrow(/非法模块名/);
    }

    writeLib(libDir, {
      "Mathlib/α'/«Foo»/Basic.olean": 'ok',
      "Mathlib/α'/«Foo»/Basic.olean.private": 'ok-priv',
    });
    const artifacts = collectModuleArtifacts(libDir, ["Mathlib.α'.«Foo».Basic"]);
    expect(artifacts).toEqual([
      "Mathlib/α'/«Foo»/Basic.olean",
      "Mathlib/α'/«Foo»/Basic.olean.private",
    ]);
  });

  it('按规范化相对路径去重模块清单', () => {
    const root = workspace();
    const libDir = join(root, 'lib');
    writeLib(libDir, {
      'Mathlib/Basic.olean': 'ok',
      'Mathlib/Basic.olean.private': 'ok-priv',
    });
    expect(() => collectModuleArtifacts(libDir, ['Mathlib.Basic', 'Mathlib.Basic'])).toThrow(
      /模块清单重复/,
    );
  });

  it('拒绝非法或包含路径穿越的 spec.keyPrefix', () => {
    const root = workspace();
    const libDir = join(root, 'lib');
    writeLib(libDir, { 'Std/Data.olean': 'ok' });
    for (const badPrefix of ['wasm-lean4/../evil', '/leading', 'a//b', 'a\\..\\b', '///']) {
      const specPath = join(root, 'bad-spec.json');
      writeFileSync(
        specPath,
        JSON.stringify({
          keyPrefix: badPrefix,
          extensions: [{ id: 'std', label: 'Std', lib: libDir, roots: ['Std'], prefix: 'std' }],
        }),
      );
      expect(() => packageWasm64Extensions({ specPath, outDir: join(root, 'out') })).toThrow();
    }
  });

  it('拒绝不同扩展共用相同 prefix，防止平铺输出目录互相覆盖', () => {
    const root = workspace();
    const libDir = join(root, 'lib');
    writeLib(libDir, {
      'Std/Data.olean': 'std-data',
      'Extra/Mod.olean': 'extra-mod',
    });
    const specPath = join(root, 'dup-prefix-spec.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        keyPrefix: 'wasm-lean4/extensions',
        extensions: [
          { id: 'ext-a', label: 'Ext A', lib: libDir, roots: ['Std'], prefix: 'lean-shared' },
          { id: 'ext-b', label: 'Ext B', lib: libDir, roots: ['Extra'], prefix: 'lean-shared' },
        ],
      }),
    );
    expect(() => packageWasm64Extensions({ specPath, outDir: join(root, 'out') })).toThrow(
      /ext-b.*prefix 重复: lean-shared/,
    );
  });
});
