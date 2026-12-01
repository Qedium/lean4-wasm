import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCoreTactics,
  CORE_TACTIC_ROOTS,
  indexArtifacts,
  loadBaselineModules,
  SUPPLEMENTAL_ROOTS,
} from './mathlib-core-tactics.ts';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const workspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'core-tactics-'));
  dirs.push(root);
  return root;
};

const writeFile = (root: string, path: string, content: string) => {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
};

const artifacts = ['.olean', '.olean.server', '.olean.private', '.ilean', '.ir', '.ir.sig'];

const writeArtifacts = (libDir: string, module: string) => {
  const rel = module.replaceAll('.', '/');
  for (const suffix of artifacts) {
    writeFile(libDir, `${rel}${suffix}`, `${module}${suffix}`);
  }
};

const fixture = () => {
  const root = workspace();
  const mathlibRoot = join(root, 'mathlib');
  const libDir = join(root, 'lib');

  // 六个核心战术根 + 一个传递依赖（Batteries）+ 一个已发布基线模块。
  writeFile(mathlibRoot, 'mathlib4/lean-toolchain', 'leanprover/lean4:v4.36.0\n');
  writeFile(mathlibRoot, 'mathlib4/Mathlib/Tactic/Ring.lean', 'import Mathlib.Algebra.Basic\n');
  writeFile(mathlibRoot, 'mathlib4/Mathlib/Tactic/Linarith.lean', 'import Mathlib.Tactic.Ring\n');
  writeFile(mathlibRoot, 'mathlib4/Mathlib/Tactic/NormNum.lean', 'import Mathlib.Algebra.Basic\n');
  writeFile(
    mathlibRoot,
    'mathlib4/Mathlib/Tactic/Positivity.lean',
    'import Mathlib.Tactic.NormNum\n',
  );
  writeFile(
    mathlibRoot,
    'mathlib4/Mathlib/Tactic/FieldSimp.lean',
    'import Mathlib.Tactic.Linarith\n',
  );
  writeFile(mathlibRoot, 'mathlib4/Mathlib/Algebra/Basic.lean', 'import Batteries.Data.Foo\n');
  writeFile(mathlibRoot, 'mathlib4/Mathlib/Data/Real/Basic.lean', 'import Mathlib.Tactic.Ring\n');
  writeFile(mathlibRoot, 'aesop/Aesop.lean', 'import Lean\n');
  writeFile(mathlibRoot, 'batteries/Batteries/Data/Foo.lean', '');

  const all = [
    'Mathlib.Tactic.Ring',
    'Mathlib.Tactic.Linarith',
    'Mathlib.Tactic.NormNum',
    'Mathlib.Tactic.Positivity',
    'Mathlib.Tactic.FieldSimp',
    'Mathlib.Data.Real.Basic',
    'Mathlib.Algebra.Basic',
    'Aesop',
    'Batteries.Data.Foo',
  ];
  for (const module of all) writeArtifacts(libDir, module);

  const baselineIndex = join(root, 'lean-mathlib-64.index.json');
  writeFileSync(
    baselineIndex,
    `${JSON.stringify({
      files: [{ path: 'Mathlib/Algebra/Basic.olean' }],
    })}\n`,
  );

  return { root, mathlibRoot, libDir, baselineIndex };
};

describe('buildCoreTactics', () => {
  it('按 6 个战术闭包并集减去基线，保留全部产物后缀并导出依赖索引', () => {
    const { root, mathlibRoot, libDir, baselineIndex } = fixture();
    const outDir = join(root, 'out');
    const result = buildCoreTactics({
      mathlibRoot,
      libDir,
      baselineIndexPath: baselineIndex,
      outDir,
      expectNewModules: 8,
    });

    expect(result.roots).toEqual([...CORE_TACTIC_ROOTS, ...SUPPLEMENTAL_ROOTS]);
    expect(result.baselineModules).toBe(1);
    expect(result.modules).toEqual([
      'Aesop',
      'Batteries.Data.Foo',
      'Mathlib.Data.Real.Basic',
      'Mathlib.Tactic.FieldSimp',
      'Mathlib.Tactic.Linarith',
      'Mathlib.Tactic.NormNum',
      'Mathlib.Tactic.Positivity',
      'Mathlib.Tactic.Ring',
    ]);
    expect(result.suffixCounts['.olean']).toBe(8);
    expect(result.suffixCounts['.olean.private']).toBe(8);
    expect(result.suffixCounts['.ir']).toBe(8);
    expect(result.files).toBe(8 * artifacts.length);

    const modules = JSON.parse(readFileSync(join(outDir, 'modules.json'), 'utf8')) as string[];
    expect(modules).toEqual(result.modules);
    const deps = JSON.parse(readFileSync(join(outDir, 'mathlib-deps.json'), 'utf8')) as Record<
      string,
      { imports: string[]; bytes: number; root: string }
    >;
    expect(deps['Mathlib.Tactic.Ring']?.imports).toEqual(['Mathlib.Algebra.Basic']);
    expect(deps['Mathlib.Tactic.Ring']?.root).toBe('Mathlib');
    expect(deps['Aesop']?.root).toBe('Aesop');
    expect(readFileSync(join(outDir, 'mathlib-deps.json.zst')).byteLength).toBeGreaterThan(0);
    const summary = JSON.parse(readFileSync(join(outDir, 'summary.json'), 'utf8')) as {
      depsZstdBytes: number;
    };
    expect(summary.depsZstdBytes).toBeGreaterThan(0);
  });

  it('新增模块数与预期不一致时失败', () => {
    const { mathlibRoot, libDir, baselineIndex } = fixture();
    expect(() =>
      buildCoreTactics({
        mathlibRoot,
        libDir,
        baselineIndexPath: baselineIndex,
        outDir: join(workspace(), 'out'),
        expectNewModules: 804,
      }),
    ).toThrow(/新增模块数 8 与预期 804 不一致/);
  });

  it('缺少 .olean.private 时直接失败，不静默剔除', () => {
    const { root, mathlibRoot, libDir, baselineIndex } = fixture();
    rmSync(join(libDir, 'Mathlib/Tactic/Ring.olean.private'));
    expect(() =>
      buildCoreTactics({
        mathlibRoot,
        libDir,
        baselineIndexPath: baselineIndex,
        outDir: join(root, 'out'),
      }),
    ).toThrow(/缺少 \.olean\.private/);
  });

  it('闭包含无法解析的外部依赖时失败', () => {
    const { root, mathlibRoot, libDir, baselineIndex } = fixture();
    writeFile(mathlibRoot, 'mathlib4/Mathlib/Tactic/Ring.lean', 'import External.Foo\n');
    expect(() =>
      buildCoreTactics({
        mathlibRoot,
        libDir,
        baselineIndexPath: baselineIndex,
        outDir: join(root, 'out'),
      }),
    ).toThrow(/无法解析的外部依赖: External\.Foo/);
  });
});

describe('loadBaselineModules', () => {
  it('只取 .olean 并可按运行时清单校验 SHA-256', () => {
    const root = workspace();
    const indexPath = join(root, 'lean-mathlib-64.index.json');
    const raw = `${JSON.stringify({
      files: [{ path: 'Mathlib/Order/Basic.olean' }, { path: 'Mathlib/Order/Basic.ilean' }],
    })}\n`;
    writeFileSync(indexPath, raw);
    const loaded = loadBaselineModules(indexPath);
    expect([...loaded.modules]).toEqual(['Mathlib.Order.Basic']);

    const configPath = join(root, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        extensions: [{ assets: [{ name: 'lean-mathlib-64.index.json', sha256: 'deadbeef' }] }],
      }),
    );
    expect(() => loadBaselineModules(indexPath, configPath)).toThrow(/SHA-256 与运行时清单不一致/);
  });
});

describe('indexArtifacts', () => {
  it('按模块归并 6 类后缀', () => {
    const root = workspace();
    writeArtifacts(root, 'Mathlib.Tactic.Ring');
    const indexed = indexArtifacts(root);
    expect(indexed.get('Mathlib.Tactic.Ring')?.map((item) => item.suffix)).toEqual(artifacts);
  });
});
