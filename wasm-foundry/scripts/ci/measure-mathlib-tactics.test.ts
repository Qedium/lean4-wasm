import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBaseline, measureMathlibTactics } from './measure-mathlib-tactics.ts';

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

const write = (path: string, data: string | Buffer): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};

const artifactSuffixes: Array<[string, number]> = [
  ['.olean', 100],
  ['.olean.server', 10],
  ['.olean.private', 20],
  ['.ir.sig', 5],
  ['.ir', 30],
];

const writeArtifacts = (libRoot: string, module: string): void => {
  const rel = module.replaceAll('.', '/');
  for (const [suffix, bytes] of artifactSuffixes) {
    write(join(libRoot, `${rel}${suffix}`), Buffer.alloc(bytes, 1));
  }
};

const buildFixture = (): {
  root: string;
  index: string;
  config: string;
} => {
  const root = mkdtempSync(join(tmpdir(), 'mathlib-tactic-sizing-'));
  roots.push(root);
  const mathlib = join(root, 'mathlib4');
  const sources: Record<string, string> = {
    'Mathlib/Algebra/Group/Basic.lean': '',
    'Mathlib/Data/Real/Basic.lean': 'import Mathlib.Algebra.Group.Basic\n',
    'Mathlib/Tactic/Ring.lean': 'import Mathlib.Data.Real.Basic\n',
    'Mathlib/Tactic/Linarith.lean': 'import Mathlib.Tactic.Ring\n',
    'Mathlib/Tactic/NormNum.lean': '',
    'Mathlib/Tactic/Positivity.lean': '',
    'Mathlib/Tactic/FieldSimp.lean': 'import Mathlib.Tactic.Ring\n',
    'Mathlib/Tactic/Aesop.lean': 'import Aesop\n',
  };
  for (const [path, body] of Object.entries(sources)) {
    write(join(mathlib, path), body);
    writeArtifacts(
      join(mathlib, '.lake/build/lib/lean'),
      path.slice(0, -'.lean'.length).replaceAll('/', '.'),
    );
  }

  write(join(root, 'aesop', 'Aesop.lean'), 'import Batteries.Data.Foo\n');
  writeArtifacts(join(mathlib, '.lake/packages/aesop/.lake/build/lib/lean'), 'Aesop');

  write(join(root, 'batteries', 'Batteries/Data/Foo.lean'), '');
  writeArtifacts(
    join(mathlib, '.lake/packages/batteries/.lake/build/lib/lean'),
    'Batteries.Data.Foo',
  );

  const index = join(root, 'lean-mathlib-64.index.json');
  const baselineFiles = [
    'Mathlib/Algebra/Group/Basic.olean',
    'Mathlib/Algebra/Group/Basic.olean.server',
    'Mathlib/Algebra/Group/Basic.olean.private',
    'Mathlib/Data/Real/Basic.olean',
  ];
  write(index, `${JSON.stringify({ files: baselineFiles.map((path) => ({ path })) })}\n`);
  const raw = readFileSync(index);
  const config = join(root, 'lean4-wasm64-runtime.json');
  write(
    config,
    `${JSON.stringify({
      extensions: [
        {
          assets: [
            {
              name: 'lean-mathlib-64.index.json',
              sha256: createHash('sha256').update(raw).digest('hex'),
              bytes: raw.byteLength,
            },
          ],
        },
      ],
    })}\n`,
  );
  return { root, index, config };
};

describe('measureMathlibTactics', () => {
  it('计算闭包增量、原始/zstd 体积并导出全量 deps 索引', () => {
    const { root, index, config } = buildFixture();
    const out = join(root, 'out');
    const result = measureMathlibTactics({
      mathlibRoot: root,
      mathlibProject: join(root, 'mathlib4'),
      baselineIndexPath: index,
      baselineConfigPath: config,
      outDir: out,
      leanVersion: '4.36.0',
      mathlibTag: 'v4.36.0',
      zstdLevel: 1,
      chunkBytes: 64,
    });

    expect(result.baseline.modules).toBe(2);
    const ring = result.targets.find((target) => target.id === 'ring');
    expect(ring?.totalModules).toBe(3);
    expect(ring?.newModules).toBe(1);
    expect(ring?.rawBytes).toBe(165);
    expect(ring?.zstdBytes).toBeGreaterThan(0);

    const aesop = result.targets.find((target) => target.id === 'aesop');
    expect(aesop?.newModules).toBe(3);
    expect(aesop?.totalModules).toBe(3);

    expect(result.union.newModules).toBe(8);
    expect(result.union.topSubtrees[0]?.name).toContain('Mathlib');
    expect(result.fullIndex.modules).toBe(10);
    expect(result.fullIndex.mathlibModules).toBe(8);
    expect(result.fullIndex.rawJsonBytes).toBeGreaterThan(0);
    expect(result.fullIndex.gzipBytes).toBeGreaterThan(0);
    expect(result.fullIndex.zstdBytes).toBeGreaterThan(0);

    expect(JSON.parse(readFileSync(join(out, 'tactic-sizing.json'), 'utf8')).union.id).toBe(
      'core-tactics-union',
    );
    const deps = JSON.parse(readFileSync(join(out, 'mathlib-deps.json'), 'utf8')) as Record<
      string,
      { imports: string[]; bytes: number }
    >;
    expect(deps['Mathlib.Tactic.Ring']?.imports).toEqual(['Mathlib.Data.Real.Basic']);
    expect(deps['Mathlib.Tactic.Ring']?.bytes).toBe(165);
    const summary = readFileSync(join(out, 'summary.md'), 'utf8');
    expect(summary).toContain('6 大核心战术并集');
    expect(summary).toContain('| Mathlib.Data.Real.Basic（对照） |');
  });

  it('基线索引 SHA 与配置不一致时失败', () => {
    const { root, index } = buildFixture();
    const bad = join(root, 'bad-config.json');
    write(
      bad,
      `${JSON.stringify({
        extensions: [{ assets: [{ name: 'lean-mathlib-64.index.json', sha256: '0'.repeat(64) }] }],
      })}\n`,
    );
    expect(() => loadBaseline(index, bad)).toThrow(/SHA-256/);
  });

  it('可选目标模块缺失时跳过并记录说明', () => {
    const { root, index, config } = buildFixture();
    rmSync(join(root, 'mathlib4/Mathlib/Tactic/Aesop.lean'));
    rmSync(join(root, 'mathlib4/.lake/build/lib/lean/Mathlib/Tactic/Aesop.olean'));
    const result = measureMathlibTactics({
      mathlibRoot: root,
      mathlibProject: join(root, 'mathlib4'),
      baselineIndexPath: index,
      baselineConfigPath: config,
      outDir: join(root, 'out'),
      zstdLevel: 1,
      chunkBytes: 64,
    });
    const aesop = result.targets.find((target) => target.id === 'aesop');
    expect(aesop?.roots).toEqual(['Aesop']);
    expect(aesop?.totalModules).toBe(2);
    expect(result.notes.some((note) => note.includes('Mathlib.Tactic.Aesop'))).toBe(true);
  });

  it('新增模块缺少编译产物时失败并指出模块名', () => {
    const { root, index, config } = buildFixture();
    rmSync(join(root, 'mathlib4/.lake/build/lib/lean/Mathlib/Tactic/NormNum.olean'));
    expect(() =>
      measureMathlibTactics({
        mathlibRoot: root,
        mathlibProject: join(root, 'mathlib4'),
        baselineIndexPath: index,
        baselineConfigPath: config,
        outDir: join(root, 'out'),
        zstdLevel: 1,
        chunkBytes: 64,
      }),
    ).toThrow(/Mathlib\.Tactic\.NormNum/);
  });
});
