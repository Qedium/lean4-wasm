import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGraph,
  buildOnDemandIndex,
  DEFAULT_ROOTS,
  planChunks,
  planOnDemand,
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
