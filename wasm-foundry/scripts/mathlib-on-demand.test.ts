import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  benchmarkLocality,
  buildGraph,
  buildOnDemandIndex,
  computeHotClosures,
  DEFAULT_HOT_ROOTS,
  DEFAULT_ROOTS,
  planChunks,
  planOnDemand,
  renderLocalityReport,
  renderSummary,
  selectModules,
  topologicalOrder,
  type Graph,
  type OnDemandIndex,
} from './mathlib-on-demand.ts';
import { createMathlibLoader, planModules } from './assets/mathlib-loader.mjs';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const workspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'mathlib-ondemand-'));
  dirs.push(root);
  return root;
};

const writeFile = (root: string, path: string, content: string) => {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
};

const graphOf = (entries: Record<string, { imports: readonly string[]; bytes: number }>): Graph =>
  new Map(Object.entries(entries));

const sampleGraph = () =>
  graphOf({
    'Mathlib.D': { imports: [], bytes: 40 },
    'Mathlib.B': { imports: ['Mathlib.D'], bytes: 40 },
    'Mathlib.C': { imports: ['Mathlib.D'], bytes: 40 },
    'Mathlib.A': { imports: ['Mathlib.B', 'Mathlib.C'], bytes: 10 },
    'Mathlib.Unrelated': { imports: [], bytes: 10 },
  });

describe('selectModules', () => {
  it('只保留根闭包，并忽略内置模块', () => {
    const graph = graphOf({
      'Mathlib.A': { imports: ['Mathlib.B', 'Init.Prelude'], bytes: 1 },
      'Mathlib.B': { imports: [], bytes: 1 },
      'Mathlib.Other': { imports: [], bytes: 1 },
    });
    const selection = selectModules(graph, 'roots', ['Mathlib.A']);
    expect([...selection.selected].sort()).toEqual(['Mathlib.A', 'Mathlib.B']);
    expect(selection.externals).toEqual([]);
  });

  it('full 模式覆盖全部模块', () => {
    const selection = selectModules(sampleGraph(), 'full', []);
    expect(selection.selected.size).toBe(5);
  });

  it('报告缺失根与无法解析的外部依赖', () => {
    const graph = graphOf({ 'Mathlib.A': { imports: ['Foo.Bar'], bytes: 1 } });
    const selection = selectModules(graph, 'roots', ['Mathlib.A', 'Mathlib.Missing']);
    expect(selection.missing).toEqual(['Mathlib.Missing']);
    expect(selection.externals).toEqual(['Foo.Bar']);
  });
});

describe('topologicalOrder / planChunks', () => {
  it('依赖先于使用者，并按体积切块', () => {
    const graph = sampleGraph();
    const selection = selectModules(graph, 'roots', ['Mathlib.A']);
    const ordered = topologicalOrder(graph, selection.selected);
    expect(ordered.order.indexOf('Mathlib.D')).toBeLessThan(ordered.order.indexOf('Mathlib.B'));
    expect(ordered.order.indexOf('Mathlib.B')).toBeLessThan(ordered.order.indexOf('Mathlib.A'));
    expect(ordered.depth.get('Mathlib.A')).toBe(2);

    const { chunks, chunkOf } = planChunks(graph, ordered, 100);
    expect(chunks.map((chunk) => chunk.modules)).toEqual([
      ['Mathlib.D', 'Mathlib.B'],
      ['Mathlib.C', 'Mathlib.A'],
    ]);
    expect(chunks[0]?.bytes).toBe(80);
    expect(chunks[1]?.dependsOn).toEqual(['chunk-0000']);
    expect(chunkOf.get('Mathlib.A')).toBe('chunk-0001');
  });

  it('单模块超过上限时独占一块', () => {
    const graph = graphOf({
      'Mathlib.Big': { imports: [], bytes: 500 },
      'Mathlib.Small': { imports: ['Mathlib.Big'], bytes: 1 },
    });
    const ordered = topologicalOrder(graph, new Set(graph.keys()));
    const { chunks } = planChunks(graph, ordered, 100);
    expect(chunks.map((chunk) => chunk.modules)).toEqual([['Mathlib.Big'], ['Mathlib.Small']]);
  });

  it('拒绝 import 环', () => {
    const graph = graphOf({
      'Mathlib.A': { imports: ['Mathlib.B'], bytes: 1 },
      'Mathlib.B': { imports: ['Mathlib.A'], bytes: 1 },
    });
    expect(() => topologicalOrder(graph, new Set(graph.keys()))).toThrow(/import 环/);
  });

  it('拒绝非正的分块上限', () => {
    const graph = sampleGraph();
    const ordered = topologicalOrder(graph, new Set(graph.keys()));
    expect(() => planChunks(graph, ordered, 0)).toThrow(/chunk-bytes/);
  });
});

describe('planOnDemand', () => {
  it('生成确定性索引与依赖有序的分块', () => {
    const graph = graphOf({
      'Mathlib.D': { imports: [], bytes: 40 },
      'Mathlib.B': { imports: ['Mathlib.D'], bytes: 40 },
      'Mathlib.A': { imports: ['Mathlib.B'], bytes: 10 },
    });
    const first = planOnDemand(graph, {
      mode: 'roots',
      roots: ['Mathlib.A'],
      chunkBytes: 100,
      bytesSource: 'artifacts',
    });
    const second = planOnDemand(graph, {
      mode: 'roots',
      roots: ['Mathlib.A'],
      chunkBytes: 100,
      bytesSource: 'artifacts',
    });
    expect(first.indexSha256).toBe(second.indexSha256);
    expect(first.stats.bytesSource).toBe('artifacts');
    expect(first.chunks[0]?.dependsOn).toEqual([]);
    expect(first.modules['Mathlib.A']?.chunk).toBe('chunk-0000');
    expect(first.modules['Mathlib.A']?.imports).toEqual(['Mathlib.B']);
  });

  it('拒绝缺失根与外部依赖', () => {
    const graph = graphOf({ 'Mathlib.A': { imports: ['Foo.Bar'], bytes: 1 } });
    expect(() =>
      planOnDemand(graph, { mode: 'roots', roots: ['Mathlib.A'], chunkBytes: 1 }),
    ).toThrow(/外部依赖/);
    expect(() =>
      planOnDemand(graph, { mode: 'roots', roots: ['Mathlib.None'], chunkBytes: 1 }),
    ).toThrow(/闭包根不存在/);
  });

  it('edgeCount 仅统计选中子图内的边，忽略未选中模块指向选中模块的边', () => {
    const graph = graphOf({
      'Mathlib.D': { imports: [], bytes: 40 },
      'Mathlib.B': { imports: ['Mathlib.D'], bytes: 40 },
      'Mathlib.A': { imports: ['Mathlib.B'], bytes: 10 },
      'Mathlib.Outside1': { imports: ['Mathlib.D', 'Mathlib.B'], bytes: 20 },
      'Mathlib.Outside2': { imports: ['Mathlib.A'], bytes: 20 },
    });
    const index = planOnDemand(graph, {
      mode: 'roots',
      roots: ['Mathlib.A'],
      chunkBytes: 100,
    });
    expect(index.stats.moduleCount).toBe(3);
    expect(index.stats.edgeCount).toBe(2);
    expect(index.stats.maxDepth).toBe(2);
  });

  it('摘要包含模式、模块数与分块信息', () => {
    const graph = sampleGraph();
    const index = planOnDemand(graph, { mode: 'full', roots: [...DEFAULT_ROOTS], chunkBytes: 100 });
    const summary = renderSummary(index);
    expect(summary).toContain('全量');
    expect(summary).toContain('模块 **5**');
    expect(summary).toContain('chunk-0000');
  });
});

describe('buildGraph / buildOnDemandIndex', () => {
  const fixture = () => {
    const root = workspace();
    const mathlibRoot = join(root, 'mathlib');
    writeFile(mathlibRoot, 'mathlib4/Mathlib/A.lean', 'import Mathlib.B\nimport Mathlib.C\n');
    writeFile(mathlibRoot, 'mathlib4/Mathlib/B.lean', 'import Mathlib.D\n');
    writeFile(mathlibRoot, 'mathlib4/Mathlib/C.lean', 'import Mathlib.D\n');
    writeFile(mathlibRoot, 'mathlib4/Mathlib/D.lean', 'def d := 1\n');
    writeFile(mathlibRoot, 'mathlib4/Mathlib/E.lean', 'import Mathlib.D\n');
    return { root, mathlibRoot };
  };

  it('从源码构建图并在没有产物时按源码字节计', () => {
    const { mathlibRoot } = fixture();
    const { graph, bytesSource } = buildGraph(
      mathlibRoot,
      undefined,
      new Set(['Mathlib.A', 'Mathlib.D']),
    );
    expect(bytesSource).toBe('source');
    expect(graph.get('Mathlib.A')?.bytes).toBeGreaterThan(0);
  });

  it('写入索引、zstd 与摘要，并可按预编译产物计字节', () => {
    const { root, mathlibRoot } = fixture();
    const libDir = join(root, 'lib');
    for (const module of ['Mathlib.A', 'Mathlib.B', 'Mathlib.C', 'Mathlib.D']) {
      const rel = module.replaceAll('.', '/');
      for (const suffix of ['.olean', '.olean.private']) {
        writeFile(libDir, `${rel}${suffix}`, 'x'.repeat(64));
      }
    }
    const outDir = join(root, 'out');
    const result = buildOnDemandIndex({
      mathlibRoot,
      libDir,
      outDir,
      mode: 'roots',
      roots: ['Mathlib.A'],
      chunkBytes: 100,
    });
    expect(result.index.stats.bytesSource).toBe('artifacts');
    expect(result.index.stats.moduleCount).toBe(4);
    expect(result.indexZstdBytes).toBeGreaterThan(0);
    expect(readFileSync(join(outDir, 'mathlib-ondemand-index.json'), 'utf8')).toContain(
      'Mathlib.A',
    );
    expect(readFileSync(join(outDir, 'summary.md'), 'utf8')).toContain('按需加载规划');
    expect(readFileSync(join(outDir, 'summary.json'), 'utf8')).toContain('moduleCount');
  });

  it('超过 --max-modules 时拒绝运行', () => {
    const { mathlibRoot } = fixture();
    expect(() =>
      buildOnDemandIndex({
        mathlibRoot,
        outDir: join(mathlibRoot, 'out'),
        mode: 'full',
        roots: [],
        chunkBytes: 100,
        maxModules: 2,
      }),
    ).toThrow(/max-modules/);
  });
});

describe('mathlib-loader 运行时', () => {
  const plan = (): OnDemandIndex => {
    const graph = graphOf({
      'Mathlib.D': { imports: [], bytes: 40 },
      'Mathlib.B': { imports: ['Mathlib.D'], bytes: 40 },
      'Mathlib.C': { imports: ['Mathlib.D'], bytes: 40 },
      'Mathlib.A': { imports: ['Mathlib.B', 'Mathlib.C'], bytes: 10 },
    });
    return planOnDemand(graph, {
      mode: 'full',
      roots: ['Mathlib.A'],
      chunkBytes: 100,
    });
  };

  it('只加载目标 import 闭包涉及的分块', async () => {
    const index = plan();
    const fetched: string[] = [];
    const loader = createMathlibLoader(index, {
      fetchChunk: async (chunk) => {
        fetched.push(chunk.id);
        return new Uint8Array(chunk.bytes);
      },
    });
    const result = await loader.ensure(['Mathlib.D']);
    expect(result.modules).toEqual(['Mathlib.D']);
    expect(fetched).toEqual(['chunk-0000']);
    expect(result.loadedChunks).toEqual(['chunk-0000']);
  });

  it('共享分块只下载一次，并保持依赖顺序', async () => {
    const index = plan();
    const fetched: string[] = [];
    const progress: number[] = [];
    const loader = createMathlibLoader(index, {
      fetchChunk: async (chunk) => {
        fetched.push(chunk.id);
        return new Uint8Array(chunk.bytes);
      },
      onProgress: (event) => progress.push(event.loaded),
    });
    const first = await loader.ensure(['Mathlib.A']);
    expect(fetched).toEqual(['chunk-0000', 'chunk-0001']);
    expect(first.loadedChunks).toEqual(['chunk-0000', 'chunk-0001']);
    expect(progress).toEqual([1, 2]);

    const second = await loader.ensure(['Mathlib.C']);
    expect(second.reusedChunks).toBe(2);
    expect(loader.stats().loadedChunks).toEqual(['chunk-0000', 'chunk-0001']);
  });

  it('并发 ensure 不会重复下载同一分块', async () => {
    const index = plan();
    const fetchChunk = vi.fn(
      async (chunk: { id: string; bytes: number }) =>
        new Promise<Uint8Array>((resolve) => {
          setTimeout(() => resolve(new Uint8Array(chunk.bytes)), 5);
        }),
    );
    const loader = createMathlibLoader(index, { fetchChunk });
    await Promise.all([loader.ensure(['Mathlib.A']), loader.prefetch(['Mathlib.A'])]);
    expect(fetchChunk).toHaveBeenCalledTimes(index.chunks.length);
  });

  it('报告缺失模块并支持取消', async () => {
    const index = plan();
    const loader = createMathlibLoader(index, {
      fetchChunk: async (chunk) => new Uint8Array(chunk.bytes),
    });
    const missing = await loader.ensure(['Mathlib.Nope']);
    expect(missing.missing).toEqual(['Mathlib.Nope']);
    expect(missing.chunkIds).toEqual([]);

    const controller = new AbortController();
    controller.abort();
    await expect(loader.ensure(['Mathlib.A'], { signal: controller.signal })).rejects.toThrow(
      /取消/,
    );
  });

  it('拒绝未知 schema 与缺少 fetchChunk', () => {
    expect(() =>
      createMathlibLoader(
        { schema: 2 as unknown as 1, modules: {}, chunks: [] },
        {
          fetchChunk: async () => new Uint8Array(),
        },
      ),
    ).toThrow(/schema/);
    // @ts-expect-error 运行时必须拒绝缺少 fetchChunk 的调用。
    expect(() => createMathlibLoader(plan(), {})).toThrow(/fetchChunk/);
  });

  it('planModules 返回排序后的闭包与分块', () => {
    const result = planModules(plan(), ['Mathlib.A']);
    expect(result.modules).toEqual(['Mathlib.A', 'Mathlib.B', 'Mathlib.C', 'Mathlib.D']);
    expect(result.chunkIds).toEqual(['chunk-0000', 'chunk-0001']);
  });
});

describe('hot-closure 局部性排序、分层分块与基准报告', () => {
  const MiB = 1024 * 1024;

  /**
   * 构造贴近真实 Mathlib 的多闭包基准图：
   * - 8 个 DEFAULT_HOT_ROOTS 共享底层核心模块，并各自拥有少量战术私有模块；
   * - 大量按字母顺序穿插在热模块之间的冷门/长尾模块（如 Mathlib.Algebra.Cold*、Mathlib.Geometry.Cold*）。
   */
  const realisticGraph = (): Graph => {
    const entries: Record<string, { imports: readonly string[]; bytes: number }> = {};

    // 共享核心（12 MiB 合计，6 个模块各 2 MiB）
    entries['Mathlib.Core.Base'] = { imports: [], bytes: 2 * MiB };
    entries['Mathlib.Core.Order'] = { imports: ['Mathlib.Core.Base'], bytes: 2 * MiB };
    entries['Mathlib.Core.Algebra'] = { imports: ['Mathlib.Core.Base'], bytes: 2 * MiB };
    entries['Mathlib.Core.Meta'] = { imports: ['Mathlib.Core.Base'], bytes: 2 * MiB };
    entries['Mathlib.Core.Simp'] = { imports: ['Mathlib.Core.Meta'], bytes: 2 * MiB };
    entries['Mathlib.Core.Nat'] = {
      imports: ['Mathlib.Core.Order', 'Mathlib.Core.Algebra'],
      bytes: 2 * MiB,
    };

    // 每个热闭包根依赖共享核心 + 2 个私有模块（各 1.5 MiB）
    const hotDeps: Record<string, readonly string[]> = {
      Aesop: ['Mathlib.Core.Meta', 'Mathlib.Core.Simp'],
      'Mathlib.Tactic.Ring': ['Mathlib.Core.Algebra', 'Mathlib.Core.Meta'],
      'Mathlib.Tactic.NormNum': ['Mathlib.Core.Nat', 'Mathlib.Core.Simp'],
      'Mathlib.Tactic.Linarith': ['Mathlib.Core.Order', 'Mathlib.Core.Algebra'],
      'Mathlib.Tactic.FieldSimp': ['Mathlib.Core.Algebra', 'Mathlib.Core.Simp'],
      'Mathlib.Tactic.Positivity': ['Mathlib.Core.Order', 'Mathlib.Core.Nat'],
      'Mathlib.Data.Real.Basic': ['Mathlib.Core.Order', 'Mathlib.Core.Algebra'],
      'Mathlib.Data.Nat.Prime.Basic': ['Mathlib.Core.Nat'],
    };
    for (const root of DEFAULT_HOT_ROOTS) {
      const slug = root.replaceAll('.', '_');
      const p1 = `Mathlib.Util.${slug}.Helper1`;
      const p2 = `Mathlib.Util.${slug}.Helper2`;
      entries[p1] = { imports: hotDeps[root] ?? [], bytes: 1.5 * MiB };
      entries[p2] = { imports: [p1], bytes: 1.5 * MiB };
      entries[root] = { imports: [p2], bytes: 1 * MiB };
    }

    // 穿插在字母序之间的冷门/长尾模块（共 12 个，每个 8 MiB，合计 96 MiB）
    const coldNames = [
      'Mathlib.Algebra.ColdA',
      'Mathlib.Algebra.ColdB',
      'Mathlib.CategoryTheory.ColdC',
      'Mathlib.Combinatorics.ColdD',
      'Mathlib.Data.ColdE',
      'Mathlib.Data.Real.ColdF',
      'Mathlib.Geometry.ColdG',
      'Mathlib.MeasureTheory.ColdH',
      'Mathlib.NumberTheory.ColdI',
      'Mathlib.Tactic.ColdJ',
      'Mathlib.Topology.ColdK',
      'Mathlib.Util.ColdL',
    ];
    for (let i = 0; i < coldNames.length; i += 1) {
      const name = coldNames[i]!;
      const prev = i === 0 ? 'Mathlib.Core.Base' : coldNames[i - 1]!;
      // 让冷模块也依赖部分核心或前序冷模块，制造真实交错
      const extra = i % 3 === 0 ? ['Mathlib.Core.Algebra'] : [];
      entries[name] = { imports: [prev, ...extra], bytes: 8 * MiB };
    }

    return graphOf(entries);
  };

  const assertAcyclic = (index: OnDemandIndex): void => {
    const pos = new Map<string, number>();
    index.chunks.forEach((c, i) => pos.set(c.id, i));
    for (const chunk of index.chunks) {
      const own = pos.get(chunk.id);
      expect(own).toBeDefined();
      for (const dep of chunk.dependsOn) {
        const depPos = pos.get(dep);
        expect(depPos).toBeDefined();
        expect(depPos!).toBeLessThan(own!);
      }
    }
    // 同时检查模块级依赖不指向更晚分块
    for (const [mod, entry] of Object.entries(index.modules)) {
      const own = pos.get(entry.chunk);
      expect(own).toBeDefined();
      for (const imp of entry.imports) {
        const impEntry = index.modules[imp];
        if (impEntry === undefined) continue;
        const impPos = pos.get(impEntry.chunk)!;
        expect(impPos).toBeLessThanOrEqual(own!);
        if (impPos < own!) {
          const chunk = index.chunks[own!]!;
          expect(chunk.dependsOn).toContain(impEntry.chunk);
        }
      }
      expect(mod.length).toBeGreaterThan(0);
    }
  };

  it('在复杂多闭包 DAG 上严格保持分块无环与确定性（无论 Map 插入顺序）', () => {
    const graph = realisticGraph();
    const reversed = new Map([...graph.entries()].reverse());

    const plan1 = planOnDemand(graph, {
      mode: 'full',
      roots: [...DEFAULT_HOT_ROOTS],
      chunkBytes: 32 * MiB,
      hotChunkBytes: 16 * MiB,
      ordering: 'hot-closure',
    });
    const plan2 = planOnDemand(reversed, {
      mode: 'full',
      roots: [...DEFAULT_HOT_ROOTS],
      chunkBytes: 32 * MiB,
      hotChunkBytes: 16 * MiB,
      ordering: 'hot-closure',
    });

    assertAcyclic(plan1);
    assertAcyclic(plan2);
    expect(plan1.indexSha256).toBe(plan2.indexSha256);
    expect(JSON.stringify(plan1)).toBe(JSON.stringify(plan2));
    expect(plan1.schema).toBe(1);
  });

  it('hot-closure + 分层分块显著降低热导入的分块数与下载放大比', () => {
    const graph = realisticGraph();
    const baseline = planOnDemand(graph, {
      mode: 'full',
      roots: [...DEFAULT_HOT_ROOTS],
      chunkBytes: 32 * MiB,
      ordering: 'baseline',
    });
    const improved = planOnDemand(graph, {
      mode: 'full',
      roots: [...DEFAULT_HOT_ROOTS],
      chunkBytes: 32 * MiB,
      hotChunkBytes: 16 * MiB,
      ordering: 'hot-closure',
    });

    assertAcyclic(baseline);
    assertAcyclic(improved);

    const baseReport = benchmarkLocality(baseline, DEFAULT_HOT_ROOTS);
    const nextReport = benchmarkLocality(improved, DEFAULT_HOT_ROOTS);

    expect(baseReport.roots.length).toBe(DEFAULT_HOT_ROOTS.length);
    expect(nextReport.roots.length).toBe(DEFAULT_HOT_ROOTS.length);
    expect(nextReport.avgChunkCount).toBeLessThanOrEqual(baseReport.avgChunkCount);
    expect(nextReport.avgOverfetchRatio).toBeLessThan(baseReport.avgOverfetchRatio);
    expect(nextReport.overallOverfetchRatio).toBeLessThan(baseReport.overallOverfetchRatio);
    // 显著改善：平均放大比至少降低 25%
    expect(nextReport.avgOverfetchRatio).toBeLessThan(baseReport.avgOverfetchRatio * 0.75);
  });

  it('热层与冷层不混装进同一分块，并按 hotChunkBytes / chunkBytes 分层切块', () => {
    const graph = realisticGraph();
    const hotInfo = computeHotClosures(graph, new Set(graph.keys()), DEFAULT_HOT_ROOTS);
    const index = planOnDemand(graph, {
      mode: 'full',
      roots: [...DEFAULT_HOT_ROOTS],
      chunkBytes: 32 * MiB,
      hotChunkBytes: 16 * MiB,
      ordering: 'hot-closure',
    });

    expect(index.stats.hotChunkBytes).toBe(16 * MiB);
    expect(index.stats.ordering).toBe('hot-closure');
    expect(index.stats.hotChunkCount).toBeGreaterThan(0);

    for (const chunk of index.chunks) {
      const hasHot = chunk.modules.some((m) => hotInfo.hotModules.has(m));
      const hasCold = chunk.modules.some((m) => !hotInfo.hotModules.has(m));
      expect(hasHot && hasCold).toBe(false);
      if (hasHot && chunk.modules.length > 1) {
        expect(chunk.bytes).toBeLessThanOrEqual(16 * MiB);
      }
      if (hasCold && chunk.modules.length > 1) {
        expect(chunk.bytes).toBeLessThanOrEqual(32 * MiB);
      }
    }
  });

  it('拒绝非正的 hotChunkBytes，并在空热根集合时安全退化', () => {
    const graph = sampleGraph();
    const ordered = topologicalOrder(graph, new Set(graph.keys()));
    expect(() => planChunks(graph, ordered, 100, { hotChunkBytes: 0 })).toThrow(/hot-chunk-bytes/);

    const report = benchmarkLocality(
      planOnDemand(graph, { mode: 'full', roots: [], chunkBytes: 100 }),
      ['NonExistent.Module'],
    );
    expect(report.roots).toEqual([]);
    expect(renderLocalityReport(report)).toBe('');
  });

  it('buildOnDemandIndex 输出 locality-report.json 并在 summary.md 渲染基准表', () => {
    const root = workspace();
    const mathlibRoot = join(root, 'mathlib');
    writeFile(mathlibRoot, 'mathlib4/Aesop.lean', 'import Mathlib.Tactic.Ring\n');
    writeFile(mathlibRoot, 'mathlib4/Mathlib/Tactic/Ring.lean', 'def r := 1\n');
    const outDir = join(root, 'out');
    const result = buildOnDemandIndex({
      mathlibRoot,
      outDir,
      mode: 'full',
      roots: [...DEFAULT_HOT_ROOTS],
      chunkBytes: 32 * MiB,
      hotChunkBytes: 16 * MiB,
    });
    expect(result.localityReport.roots.map((r) => r.root)).toEqual([
      'Aesop',
      'Mathlib.Tactic.Ring',
    ]);
    const reportJson = readFileSync(join(outDir, 'locality-report.json'), 'utf8');
    expect(reportJson).toContain('overallOverfetchRatio');
    const summaryMd = readFileSync(join(outDir, 'summary.md'), 'utf8');
    expect(summaryMd).toContain('热闭包局部性基准');
  });
});
