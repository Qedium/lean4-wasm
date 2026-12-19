// 全量 Mathlib 的按需加载规划器：把 import 图切成依赖有序的分块，并导出运行时索引。
//
// 只读 .lean 源码（可选读官方预编译缓存的实际产物大小），不调用 Lean 工具链，
// 因此可以在廉价 runner 上对 7000+ 模块的全量 Mathlib 做确定性规划。
// 运行时按 `chunks[].dependsOn` 顺序拉取分块并在 MEMFS 落盘，即可只下载当前 import 闭包。
//
// 用法：
//   node scripts/mathlib-on-demand.ts --mathlib-root work/mathlib --out work/ondemand
//   node scripts/mathlib-on-demand.ts --mathlib-root work/mathlib --lib work/mathlib-official-lib \
//     --mode roots --roots Mathlib.Tactic.Ring,Aesop --chunk-bytes 16777216 --out work/ondemand
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib';
import {
  CliError,
  optionalString,
  parseArgs,
  requireNumber,
  requireString,
  runCli,
  type FlagSpec,
} from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import { requireDir } from './lib/fs-guards.ts';
import { ARTIFACT_SUFFIXES, CORE_ROOTS, DEFAULT_CHUNK_BYTES } from './lib/lean-module-constants.ts';
import { indexSources, readImports } from './mathlib-slice.ts';
import { indexArtifacts } from './ci/mathlib-core-tactics.ts';

/** 本科形式化数学最常用的战术根，与 mathlib-core-tactics 扩展包保持一致。 */
export const DEFAULT_ROOTS = [
  'Mathlib.Tactic.Ring',
  'Mathlib.Tactic.Linarith',
  'Mathlib.Tactic.NormNum',
  'Mathlib.Tactic.Positivity',
  'Mathlib.Tactic.FieldSimp',
  'Aesop',
  'Mathlib.Data.Real.Basic',
] as const;

/** 高频热闭包根，用于引导拓扑序聚集与分层分块以降低下载放大。 */
export const DEFAULT_HOT_ROOTS = [
  'Aesop',
  'Mathlib.Tactic.Ring',
  'Mathlib.Tactic.NormNum',
  'Mathlib.Tactic.Linarith',
  'Mathlib.Tactic.FieldSimp',
  'Mathlib.Tactic.Positivity',
  'Mathlib.Data.Real.Basic',
  'Mathlib.Data.Nat.Prime.Basic',
] as const;

/** 热层（共享核心与高频战术）默认分块上限：16 MiB。 */
export const DEFAULT_HOT_CHUNK_BYTES = 16 * 1024 * 1024;

export type OrderingMode = 'baseline' | 'hot-closure';

export interface GraphModule {
  readonly imports: readonly string[];
  readonly bytes: number;
}

export type Graph = ReadonlyMap<string, GraphModule>;

export interface ModuleEntry {
  readonly chunk: string;
  readonly bytes: number;
  readonly imports: readonly string[];
  /** 到最近叶子模块的最长依赖距离，用于运行时分层预取。 */
  readonly depth: number;
}

export interface ChunkEntry {
  readonly id: string;
  readonly modules: readonly string[];
  readonly bytes: number;
  readonly dependsOn: readonly string[];
}

export interface OnDemandStats {
  readonly moduleCount: number;
  readonly edgeCount: number;
  readonly externalCount: number;
  readonly chunkCount: number;
  readonly totalBytes: number;
  readonly maxChunkBytes: number;
  readonly maxDepth: number;
  readonly bytesSource: 'source' | 'artifacts';
  /** 热层分块上限（仅当与主 chunkBytes 不同时记录，保持向后兼容）。 */
  readonly hotChunkBytes?: number;
  /** 热层分块数量。 */
  readonly hotChunkCount?: number;
  /** 拓扑排序策略。 */
  readonly ordering?: OrderingMode;
}

export interface OnDemandIndex {
  readonly schema: 1;
  readonly mode: 'roots' | 'full';
  readonly roots: readonly string[];
  readonly chunkBytes: number;
  readonly modules: Record<string, ModuleEntry>;
  readonly chunks: readonly ChunkEntry[];
  readonly stats: OnDemandStats;
  readonly indexSha256: string;
}

export interface PlanOptions {
  readonly mode: 'roots' | 'full';
  readonly roots: readonly string[];
  readonly chunkBytes: number;
  /** 热层分块上限；未指定时取 min(DEFAULT_HOT_CHUNK_BYTES, chunkBytes)。 */
  readonly hotChunkBytes?: number;
  /** 引导局部性的热闭包根列表；未指定时使用 DEFAULT_HOT_ROOTS。 */
  readonly hotRoots?: readonly string[];
  /** 拓扑排序策略：hot-closure（默认）或 baseline（字典序后序 DFS）。 */
  readonly ordering?: OrderingMode;
  /** 字节来源只影响摘要文字；图本身已由调用方选好。 */
  readonly bytesSource?: 'source' | 'artifacts';
}

export interface ClosureLocalityMetric {
  readonly root: string;
  readonly moduleCount: number;
  readonly closureBytes: number;
  readonly chunkCount: number;
  readonly fetchedBytes: number;
  readonly overfetchRatio: number;
}

export interface LocalityBenchmarkReport {
  readonly roots: readonly ClosureLocalityMetric[];
  readonly avgChunkCount: number;
  readonly avgOverfetchRatio: number;
  readonly maxOverfetchRatio: number;
  readonly totalClosureBytes: number;
  readonly totalFetchedBytes: number;
  readonly overallOverfetchRatio: number;
}

export interface Selection {
  readonly selected: ReadonlySet<string>;
  readonly externals: readonly string[];
  readonly missing: readonly string[];
}

/** 多根后序闭包；full 模式下自洽地选取全部模块。 */
export const selectModules = (
  graph: Graph,
  mode: 'roots' | 'full',
  roots: readonly string[],
): Selection => {
  if (mode === 'full') {
    return { selected: new Set(graph.keys()), externals: [], missing: [] };
  }
  const selected = new Set<string>();
  const externals = new Set<string>();
  const missing: string[] = [];
  const visit = (module: string): void => {
    if (selected.has(module)) return;
    const node = graph.get(module);
    if (node === undefined) {
      const root = module.split('.')[0] ?? module;
      if (CORE_ROOTS.has(root)) return;
      externals.add(module);
      return;
    }
    selected.add(module);
    for (const imported of node.imports) visit(imported);
  };
  for (const root of roots) {
    if (!graph.has(root) && !CORE_ROOTS.has(root.split('.')[0] ?? root)) {
      missing.push(root);
      continue;
    }
    visit(root);
  }
  return { selected, externals: [...externals].sort(), missing };
};

interface OrderedResult {
  readonly order: readonly string[];
  readonly depth: ReadonlyMap<string, number>;
}

export interface TopologicalOrderOptions {
  /** 引导局部性的热闭包根列表；为空时退化为字典序后序 DFS。 */
  readonly hotRoots?: readonly string[];
  /** 排序策略：默认 hot-closure（当提供非空 hotRoots 时生效），baseline 保持原字典序 DFS。 */
  readonly ordering?: OrderingMode;
}

export interface HotClosureInfo {
  readonly hotModules: Set<string>;
  readonly closureCount: Map<string, number>;
  readonly orderedRoots: string[];
}

/** 计算热闭包根集合在选中子图内的传递闭包及被引用频次（确定性）。 */
export const computeHotClosures = (
  graph: Graph,
  selected: ReadonlySet<string>,
  hotRoots: readonly string[],
): HotClosureInfo => {
  const hotModules = new Set<string>();
  const closureCount = new Map<string, number>();
  const seenRoots = new Set<string>();
  const orderedRoots: string[] = [];
  for (const root of hotRoots) {
    if (seenRoots.has(root) || !selected.has(root)) continue;
    seenRoots.add(root);
    orderedRoots.push(root);
    const closure = new Set<string>();
    const stack: string[] = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined || closure.has(current) || !selected.has(current)) continue;
      closure.add(current);
      for (const imported of graph.get(current)?.imports ?? []) {
        if (selected.has(imported) && !closure.has(imported)) stack.push(imported);
      }
    }
    for (const module of closure) {
      hotModules.add(module);
      closureCount.set(module, (closureCount.get(module) ?? 0) + 1);
    }
  }
  return { hotModules, closureCount, orderedRoots };
};

/** 依赖优先的拓扑序（后序 DFS）；Lean 不允许 import 环，出现环直接报错。 */
export const topologicalOrder = (
  graph: Graph,
  selected: ReadonlySet<string>,
  options: TopologicalOrderOptions = {},
): OrderedResult => {
  const useHotClosure =
    options.ordering !== 'baseline' &&
    options.hotRoots !== undefined &&
    options.hotRoots.length > 0;
  const hotInfo = useHotClosure ? computeHotClosures(graph, selected, options.hotRoots) : undefined;
  const state = new Map<string, 'visiting' | 'done'>();
  const depth = new Map<string, number>();
  const order: string[] = [];
  const stack: string[] = [];

  const sortImports = (imports: readonly string[]): string[] => {
    if (hotInfo === undefined || hotInfo.orderedRoots.length === 0) return [...imports];
    return [...imports].sort((a, b) => {
      const countDiff = (hotInfo.closureCount.get(b) ?? 0) - (hotInfo.closureCount.get(a) ?? 0);
      if (countDiff !== 0) return countDiff;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  };

  const visit = (module: string): void => {
    const seen = state.get(module);
    if (seen === 'done') return;
    if (seen === 'visiting') {
      throw new CliError(`import 环: ${[...stack, module].join(' -> ')}`);
    }
    state.set(module, 'visiting');
    stack.push(module);
    let deepest = -1;
    for (const imported of sortImports(graph.get(module)?.imports ?? [])) {
      if (!selected.has(imported)) continue;
      visit(imported);
      deepest = Math.max(deepest, depth.get(imported) ?? 0);
    }
    stack.pop();
    state.set(module, 'done');
    depth.set(module, deepest + 1);
    order.push(module);
  };

  if (hotInfo !== undefined && hotInfo.orderedRoots.length > 0) {
    // 先按热闭包根顺序发射高频闭包，共享依赖按引用频次优先落入最前分块。
    for (const root of hotInfo.orderedRoots) visit(root);
  }
  for (const module of [...selected].sort()) visit(module);
  return { order, depth };
};

export interface PlanChunksOptions {
  /** 热层分块上限（字节）；未指定时与 chunkBytes 相同。 */
  readonly hotChunkBytes?: number;
  /** 热层模块集合；未指定时所有模块按主 chunkBytes 分块。 */
  readonly hotModules?: ReadonlySet<string>;
}

/** 贪心按体积切块：后序保证依赖只可能落在当前或更早的分块，天然无环。 */
export const planChunks = (
  graph: Graph,
  ordered: OrderedResult,
  chunkBytes: number,
  options: PlanChunksOptions = {},
): { chunks: ChunkEntry[]; chunkOf: Map<string, string>; hotChunkCount: number } => {
  if (!Number.isFinite(chunkBytes) || chunkBytes <= 0) {
    throw new CliError(`--chunk-bytes 必须为正数，收到 ${chunkBytes}`);
  }
  const hotChunkBytes = options.hotChunkBytes ?? chunkBytes;
  if (!Number.isFinite(hotChunkBytes) || hotChunkBytes <= 0) {
    throw new CliError(`--hot-chunk-bytes 必须为正数，收到 ${hotChunkBytes}`);
  }
  const hotModules = options.hotModules;
  const chunks: ChunkEntry[] = [];
  const chunkOf = new Map<string, string>();
  let modules: string[] = [];
  let bytes = 0;
  let currentTier: 'hot' | 'cold' | undefined;
  let hotChunkCount = 0;

  const flush = (): void => {
    if (modules.length === 0) return;
    const id = `chunk-${String(chunks.length).padStart(4, '0')}`;
    for (const module of modules) chunkOf.set(module, id);
    if (currentTier === 'hot') hotChunkCount += 1;
    chunks.push({ id, modules, bytes, dependsOn: [] });
    modules = [];
    bytes = 0;
    currentTier = undefined;
  };
  for (const module of ordered.order) {
    const size = graph.get(module)?.bytes ?? 0;
    const tier: 'hot' | 'cold' = hotModules?.has(module) ? 'hot' : 'cold';
    const tierLimit = tier === 'hot' ? hotChunkBytes : chunkBytes;
    // 热层与冷层不混装进同一分块，避免热导入误拉取大体积长尾模块。
    if (modules.length > 0 && (currentTier !== tier || bytes + size > tierLimit)) flush();
    // 单模块超限时独占一块，避免为了塞进上限而破坏依赖顺序。
    currentTier = tier;
    modules.push(module);
    bytes += size;
  }
  flush();

  for (const chunk of chunks) {
    const deps = new Set<string>();
    for (const module of chunk.modules) {
      const own = chunkOf.get(module);
      for (const imported of graph.get(module)?.imports ?? []) {
        const other = chunkOf.get(imported);
        if (other !== undefined && other !== own) deps.add(other);
      }
    }
    const ownIndex = chunks.findIndex((entry) => entry.id === chunk.id);
    for (const dep of deps) {
      const depIndex = chunks.findIndex((entry) => entry.id === dep);
      if (depIndex >= ownIndex) {
        throw new CliError(`分块依赖顺序错误: ${chunk.id} -> ${dep}`);
      }
    }
    const sorted = [...deps].sort();
    chunks[ownIndex] = { ...chunk, dependsOn: sorted };
  }
  return { chunks, chunkOf, hotChunkCount };
};

const moduleBytesFromSources = (
  mathlibRoot: string,
  modules: ReadonlySet<string>,
): Map<string, number> => {
  const byModule = new Map<string, number>();
  for (const [module, file] of indexSources(mathlibRoot)) {
    if (modules.has(module)) byModule.set(module, statSync(file).size);
  }
  return byModule;
};

const moduleBytesFromArtifacts = (
  libDir: string,
  modules: ReadonlySet<string>,
): Map<string, number> => {
  const artifacts = indexArtifacts(libDir);
  const byModule = new Map<string, number>();
  for (const module of modules) {
    const files = artifacts.get(module);
    if (files === undefined) continue;
    byModule.set(
      module,
      files.reduce((sum, file) => sum + file.bytes, 0),
    );
  }
  return byModule;
};

export const buildGraph = (
  mathlibRoot: string,
  libDir: string | undefined,
  modules: ReadonlySet<string>,
): { graph: Graph; bytesSource: 'source' | 'artifacts' } => {
  const sources = indexSources(mathlibRoot);
  if (sources.size === 0) throw new CliError(`没有索引到任何 Lean 源文件: ${mathlibRoot}`);
  const bytes =
    libDir === undefined
      ? moduleBytesFromSources(mathlibRoot, modules)
      : moduleBytesFromArtifacts(libDir, modules);
  const graph = new Map<string, GraphModule>();
  for (const module of modules) {
    const file = sources.get(module);
    if (file === undefined) continue;
    graph.set(module, {
      imports: readImports(readFileSync(file, 'utf8')),
      bytes: bytes.get(module) ?? 0,
    });
  }
  if (graph.size === 0) throw new CliError(`目标集合没有对应的 .lean 源文件: ${mathlibRoot}`);
  return { graph, bytesSource: libDir === undefined ? 'source' : 'artifacts' };
};

export const planOnDemand = (graph: Graph, options: PlanOptions): OnDemandIndex => {
  const selection = selectModules(graph, options.mode, options.roots);
  if (selection.missing.length > 0) {
    throw new CliError(`闭包根不存在: ${[...selection.missing].sort().join(', ')}`);
  }
  if (selection.externals.length > 0) {
    throw new CliError(`闭包含无法解析的外部依赖: ${selection.externals.join(', ')}`);
  }
  const ordering: OrderingMode = options.ordering ?? 'hot-closure';
  const hotRoots = options.hotRoots ?? DEFAULT_HOT_ROOTS;
  const hotInfo =
    ordering === 'hot-closure' && hotRoots.length > 0
      ? computeHotClosures(graph, selection.selected, hotRoots)
      : undefined;
  const hasHotModules = hotInfo !== undefined && hotInfo.hotModules.size > 0;
  const effectiveHotChunkBytes =
    options.hotChunkBytes ??
    (hasHotModules ? Math.min(DEFAULT_HOT_CHUNK_BYTES, options.chunkBytes) : options.chunkBytes);

  const ordered = topologicalOrder(graph, selection.selected, {
    ordering,
    hotRoots,
  });
  const { chunks, chunkOf, hotChunkCount } = planChunks(graph, ordered, options.chunkBytes, {
    ...(hasHotModules
      ? { hotChunkBytes: effectiveHotChunkBytes, hotModules: hotInfo.hotModules }
      : {}),
  });

  const modules: Record<string, ModuleEntry> = {};
  for (const module of [...selection.selected].sort()) {
    const node = graph.get(module);
    const chunk = chunkOf.get(module);
    if (node === undefined || chunk === undefined) throw new CliError(`模块未入块: ${module}`);
    modules[module] = {
      chunk,
      bytes: node.bytes,
      imports: [...node.imports].sort(),
      depth: ordered.depth.get(module) ?? 0,
    };
  }

  let edgeCount = 0;
  for (const module of selection.selected) {
    const node = graph.get(module);
    if (!node) continue;
    for (const imported of node.imports) if (selection.selected.has(imported)) edgeCount += 1;
  }
  const totalBytes = [...selection.selected].reduce(
    (sum, module) => sum + (graph.get(module)?.bytes ?? 0),
    0,
  );
  let maxDepth = 0;
  for (const depth of ordered.depth.values()) {
    if (depth > maxDepth) maxDepth = depth;
  }
  let maxChunkBytes = 0;
  for (const chunk of chunks) {
    if (chunk.bytes > maxChunkBytes) maxChunkBytes = chunk.bytes;
  }
  const stats: OnDemandStats = {
    moduleCount: selection.selected.size,
    edgeCount,
    externalCount: selection.externals.length,
    chunkCount: chunks.length,
    totalBytes,
    maxChunkBytes,
    maxDepth,
    bytesSource: options.bytesSource ?? 'source',
    ...(hasHotModules
      ? {
          hotChunkBytes: effectiveHotChunkBytes,
          hotChunkCount,
          ordering,
        }
      : options.ordering === 'baseline'
        ? { ordering }
        : {}),
  };
  const index: Omit<OnDemandIndex, 'indexSha256'> = {
    schema: 1,
    mode: options.mode,
    roots: [...options.roots],
    chunkBytes: options.chunkBytes,
    modules,
    chunks,
    stats,
  };
  const digest = createHash('sha256').update(JSON.stringify(index)).digest('hex');
  return { ...index, indexSha256: digest };
};

/** 计算给定常用 import 根在当前索引下的分块数、拉取字节、闭包字节与下载放大比。 */
export const benchmarkLocality = (
  index: OnDemandIndex,
  roots: readonly string[] = DEFAULT_HOT_ROOTS,
): LocalityBenchmarkReport => {
  const chunkBytesMap = new Map<string, number>();
  for (const chunk of index.chunks) chunkBytesMap.set(chunk.id, chunk.bytes);

  const metrics: ClosureLocalityMetric[] = [];
  for (const root of roots) {
    if (!(root in index.modules)) continue;
    const closure = new Set<string>();
    const stack: string[] = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined || closure.has(current)) continue;
      const entry = index.modules[current];
      if (entry === undefined) continue;
      closure.add(current);
      for (const imported of entry.imports) {
        if (!closure.has(imported) && imported in index.modules) stack.push(imported);
      }
    }
    let closureBytes = 0;
    const chunkIds = new Set<string>();
    for (const module of closure) {
      const entry = index.modules[module];
      if (entry === undefined) continue;
      closureBytes += entry.bytes;
      chunkIds.add(entry.chunk);
    }
    let fetchedBytes = 0;
    for (const chunkId of chunkIds) fetchedBytes += chunkBytesMap.get(chunkId) ?? 0;
    const overfetchRatio = closureBytes > 0 ? fetchedBytes / closureBytes : 1;
    metrics.push({
      root,
      moduleCount: closure.size,
      closureBytes,
      chunkCount: chunkIds.size,
      fetchedBytes,
      overfetchRatio,
    });
  }

  const count = metrics.length;
  const totalClosureBytes = metrics.reduce((sum, m) => sum + m.closureBytes, 0);
  const totalFetchedBytes = metrics.reduce((sum, m) => sum + m.fetchedBytes, 0);
  const avgChunkCount = count > 0 ? metrics.reduce((sum, m) => sum + m.chunkCount, 0) / count : 0;
  const avgOverfetchRatio =
    count > 0 ? metrics.reduce((sum, m) => sum + m.overfetchRatio, 0) / count : 0;
  const maxOverfetchRatio =
    count > 0 ? metrics.reduce((max, m) => Math.max(max, m.overfetchRatio), 0) : 0;
  const overallOverfetchRatio = totalClosureBytes > 0 ? totalFetchedBytes / totalClosureBytes : 1;

  return {
    roots: metrics,
    avgChunkCount,
    avgOverfetchRatio,
    maxOverfetchRatio,
    totalClosureBytes,
    totalFetchedBytes,
    overallOverfetchRatio,
  };
};

const MiB = (bytes: number): string => (bytes / 1048576).toFixed(2);

export const renderLocalityReport = (report: LocalityBenchmarkReport): string => {
  if (report.roots.length === 0) return '';
  const lines = [
    '### 热闭包局部性基准（下载放大评估）',
    '',
    `- 平均分块数 **${report.avgChunkCount.toFixed(2)}**，平均放大比 **${report.avgOverfetchRatio.toFixed(2)}x**，最大放大比 **${report.maxOverfetchRatio.toFixed(2)}x**，汇总放大比 **${report.overallOverfetchRatio.toFixed(2)}x**。`,
    '',
    '| 导入根 | 闭包模块 | 分块数 | 闭包体积 (MiB) | 拉取体积 (MiB) | 放大比 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...report.roots.map(
      (m) =>
        `| \`${m.root}\` | ${m.moduleCount} | ${m.chunkCount} | ${MiB(m.closureBytes)} | ${MiB(m.fetchedBytes)} | ${m.overfetchRatio.toFixed(2)}x |`,
    ),
    '',
  ];
  return lines.join('\n');
};

export const renderSummary = (
  index: OnDemandIndex,
  localityReport?: LocalityBenchmarkReport,
): string => {
  const { stats } = index;
  const largest = [...index.chunks].sort((a, b) => b.bytes - a.bytes).slice(0, 8);
  const orderingNote =
    stats.ordering === undefined
      ? ''
      : `；排序策略 \`${stats.ordering}\`${
          stats.hotChunkBytes === undefined
            ? ''
            : `（热层上限 ${MiB(stats.hotChunkBytes)} MiB，${stats.hotChunkCount ?? 0} 块）`
        }`;
  const lines = [
    `## Mathlib 按需加载规划（${index.mode === 'full' ? '全量' : '战术闭包'}）`,
    '',
    `- 模块 **${stats.moduleCount}**，内部 import 边 ${stats.edgeCount}，分块 **${stats.chunkCount}**。`,
    `- 解压体积 ${MiB(stats.totalBytes)} MiB（来源：${stats.bytesSource === 'artifacts' ? '预编译产物' : '.lean 源码'}），最大分块 ${MiB(stats.maxChunkBytes)} MiB。`,
    `- 最长依赖深度 ${stats.maxDepth}；索引 SHA-256 \`${index.indexSha256.slice(0, 16)}\`${orderingNote}。`,
    '',
    '| 分块 | 模块数 | 体积 (MiB) | 依赖分块 |',
    '| --- | ---: | ---: | --- |',
    ...largest.map(
      (chunk) =>
        `| \`${chunk.id}\` | ${chunk.modules.length} | ${MiB(chunk.bytes)} | ${
          chunk.dependsOn.length === 0 ? '—' : chunk.dependsOn.join(', ')
        } |`,
    ),
    '',
    ...(localityReport && localityReport.roots.length > 0
      ? [renderLocalityReport(localityReport)]
      : []),
    '运行时只需按 `chunks[].dependsOn` 拉取目标 import 闭包涉及的分块；`modules[].chunk` 给出模块到分块的映射。',
    '',
  ];
  return `${lines.join('\n')}\n`;
};

export interface BuildOptions extends PlanOptions {
  readonly mathlibRoot: string;
  readonly libDir?: string;
  readonly outDir: string;
  readonly maxModules?: number;
}

export interface BuildResult {
  readonly index: OnDemandIndex;
  readonly indexBytes: number;
  readonly indexZstdBytes: number;
  readonly localityReport: LocalityBenchmarkReport;
}

export const buildOnDemandIndex = (options: BuildOptions): BuildResult => {
  const mathlibRoot = requireDir(options.mathlibRoot, 'mathlib-root');
  const libDir = options.libDir === undefined ? undefined : requireDir(options.libDir, 'lib');
  const sample = indexSources(mathlibRoot);
  if (options.maxModules !== undefined && sample.size > options.maxModules) {
    throw new CliError(`模块数 ${sample.size} 超过 --max-modules ${options.maxModules}`);
  }
  // 先按源码图确定选择集合，再按相同集合取产物字节，避免两套索引口径不一致。
  const probe = buildGraph(mathlibRoot, undefined, new Set(sample.keys()));
  const selection = selectModules(probe.graph, options.mode, options.roots);
  if (selection.missing.length > 0) {
    throw new CliError(`闭包根不存在: ${[...selection.missing].sort().join(', ')}`);
  }
  const { graph, bytesSource } = buildGraph(mathlibRoot, libDir, selection.selected);
  const index = planOnDemand(graph, { ...options, bytesSource });
  const localityReport = benchmarkLocality(index, options.hotRoots ?? DEFAULT_HOT_ROOTS);

  const buffer = Buffer.from(`${JSON.stringify(index)}\n`, 'utf8');
  const zstd = zstdCompressSync(buffer, {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 },
  });
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(join(options.outDir, 'mathlib-ondemand-index.json'), buffer);
  writeFileSync(join(options.outDir, 'mathlib-ondemand-index.json.zst'), zstd);
  writeFileSync(join(options.outDir, 'summary.md'), renderSummary(index, localityReport));
  writeFileSync(join(options.outDir, 'summary.json'), `${JSON.stringify(index.stats, null, 2)}\n`);
  writeFileSync(
    join(options.outDir, 'locality-report.json'),
    `${JSON.stringify(localityReport, null, 2)}\n`,
  );
  return {
    index,
    indexBytes: buffer.byteLength,
    indexZstdBytes: zstd.byteLength,
    localityReport,
  };
};

const splitList = (value: string | undefined): string[] | undefined =>
  value === undefined
    ? undefined
    : value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);

const SPEC: Record<string, FlagSpec> = {
  'mathlib-root': { kind: 'string', required: true, valueName: 'dir' },
  lib: { kind: 'string', valueName: 'dir' },
  out: { kind: 'string', required: true, valueName: 'dir' },
  mode: { kind: 'string', valueName: 'roots|full' },
  roots: { kind: 'string', valueName: 'A,B' },
  'hot-roots': { kind: 'string', valueName: 'A,B' },
  'chunk-bytes': { kind: 'number', valueName: 'N' },
  'hot-chunk-bytes': { kind: 'number', valueName: 'N' },
  ordering: { kind: 'string', valueName: 'hot-closure|baseline' },
  'max-modules': { kind: 'number', valueName: 'N' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const modeRaw = optionalString(parsed, 'mode') ?? 'full';
  if (modeRaw !== 'roots' && modeRaw !== 'full') {
    throw new CliError(`--mode 只能是 roots 或 full，收到 ${modeRaw}`);
  }
  const orderingRaw = optionalString(parsed, 'ordering') ?? 'hot-closure';
  if (orderingRaw !== 'hot-closure' && orderingRaw !== 'baseline') {
    throw new CliError(`--ordering 只能是 hot-closure 或 baseline，收到 ${orderingRaw}`);
  }
  const roots = splitList(optionalString(parsed, 'roots')) ?? [...DEFAULT_ROOTS];
  const hotRoots = splitList(optionalString(parsed, 'hot-roots'));
  const chunkBytes =
    parsed.flags['chunk-bytes'] === undefined
      ? DEFAULT_CHUNK_BYTES
      : requireNumber(parsed, 'chunk-bytes');
  const hotChunkBytes =
    parsed.flags['hot-chunk-bytes'] === undefined
      ? undefined
      : requireNumber(parsed, 'hot-chunk-bytes');
  const maxModules =
    parsed.flags['max-modules'] === undefined ? undefined : requireNumber(parsed, 'max-modules');
  const libDir = optionalString(parsed, 'lib');
  const result = buildOnDemandIndex({
    mathlibRoot: requireString(parsed, 'mathlib-root'),
    ...(libDir === undefined ? {} : { libDir }),
    outDir: requireString(parsed, 'out'),
    mode: modeRaw,
    roots,
    ...(hotRoots === undefined ? {} : { hotRoots }),
    chunkBytes,
    ...(hotChunkBytes === undefined ? {} : { hotChunkBytes }),
    ordering: orderingRaw,
    ...(maxModules === undefined ? {} : { maxModules }),
  });
  const localitySuffix =
    result.localityReport.roots.length > 0
      ? `, locality avg ${result.localityReport.avgChunkCount.toFixed(2)} chunks / ${result.localityReport.avgOverfetchRatio.toFixed(2)}x overfetch`
      : '';
  console.log(
    `mathlib-on-demand: ${result.index.stats.moduleCount} modules, ` +
      `${result.index.stats.chunkCount} chunks, ` +
      `index ${MiB(result.indexBytes)} MiB / zstd ${MiB(result.indexZstdBytes)} MiB${localitySuffix}`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);

// 保留后缀常量导出，便于运行时/测试断言打包口径与扩展包一致。
export { ARTIFACT_SUFFIXES };
