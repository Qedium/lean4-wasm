// 摸底完整 Mathlib 依赖树：对核心战术模块计算传递闭包、相对当前 wasm64 基线的增量、
// 原始解压体积与 zstd 压缩体积，并导出全量 mathlib-deps.json。
//
// 用于本地/离线摸底（pnpm run measure:mathlib；一次性实验 workflow spike-mathlib-tactic-sizing.yml 已退役）；不打包、不上传任何发布资产。
// 统计保留 .olean / .olean.server / .olean.private / .ir / .ir.sig / .ilean，不做 private 剔除。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { constants as zlibConstants, gzipSync, zstdCompressSync } from 'node:zlib';
import {
  CliError,
  optionalString,
  parseArgs,
  requireNumber,
  requireString,
  runCli,
  type FlagSpec,
} from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';
import { requireDir, requireFile } from '../lib/fs-guards.ts';
import {
  ARTIFACT_SUFFIXES,
  CORE_ROOTS,
  DEFAULT_CHUNK_BYTES,
  SUFFIX_RANK,
  type ArtifactSuffix,
} from '../lib/lean-module-constants.ts';
import { indexSources, readImports } from '../mathlib-slice.ts';
import { findLakeLibDirs } from './collect-lake-libs.ts';

export interface ArtifactFile {
  readonly suffix: ArtifactSuffix;
  readonly path: string;
  readonly bytes: number;
}

export interface ModuleRecord {
  readonly name: string;
  readonly root: string;
  readonly imports: readonly string[];
  readonly artifacts: readonly ArtifactFile[];
}

export interface TargetDefinition {
  readonly id: string;
  readonly label: string;
  readonly roots: readonly string[];
  /** 存在才纳入；缺失时只记警告，不阻断测量。 */
  readonly optionalRoots?: readonly string[];
  readonly reference?: boolean;
}

export const CORE_TARGETS: readonly TargetDefinition[] = [
  { id: 'ring', label: 'Mathlib.Tactic.Ring', roots: ['Mathlib.Tactic.Ring'] },
  { id: 'linarith', label: 'Mathlib.Tactic.Linarith', roots: ['Mathlib.Tactic.Linarith'] },
  { id: 'normnum', label: 'Mathlib.Tactic.NormNum', roots: ['Mathlib.Tactic.NormNum'] },
  { id: 'positivity', label: 'Mathlib.Tactic.Positivity', roots: ['Mathlib.Tactic.Positivity'] },
  { id: 'fieldsimp', label: 'Mathlib.Tactic.FieldSimp', roots: ['Mathlib.Tactic.FieldSimp'] },
  {
    id: 'aesop',
    label: 'Aesop + Mathlib.Tactic.Aesop',
    roots: ['Aesop'],
    optionalRoots: ['Mathlib.Tactic.Aesop'],
  },
];

export const REFERENCE_TARGET: TargetDefinition = {
  id: 'real-basic',
  label: 'Mathlib.Data.Real.Basic',
  roots: ['Mathlib.Data.Real.Basic'],
  reference: true,
};

const NLINARITH_CANDIDATES = ['Mathlib.Tactic.Nlinarith', 'Mathlib.Tactic.Linarith.Nlinarith'];

export interface BaselineInfo {
  readonly modules: ReadonlySet<string>;
  readonly sha256: string;
  readonly declaredBytes: number;
}

export interface ModuleSize {
  readonly rawBytes: number;
  readonly zstdBytes: number;
  readonly files: readonly string[];
  readonly missing: readonly string[];
}

export interface TopModule {
  readonly name: string;
  readonly root: string;
  readonly bytes: number;
}

export interface TopSubtree {
  readonly name: string;
  readonly modules: number;
  readonly bytes: number;
}

export interface TargetMeasurement {
  readonly id: string;
  readonly label: string;
  readonly roots: readonly string[];
  readonly reference: boolean;
  readonly totalModules: number;
  readonly newModules: number;
  readonly externalImports: readonly string[];
  readonly rawBytes: number;
  readonly zstdBytes: number;
  readonly missingArtifacts: readonly string[];
  readonly topModules: readonly TopModule[];
  readonly topSubtrees: readonly TopSubtree[];
}

export interface FullIndexStats {
  readonly modules: number;
  readonly mathlibModules: number;
  readonly rawJsonBytes: number;
  readonly gzipBytes: number;
  readonly zstdBytes: number;
}

export interface MeasureResult {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly leanVersion: string;
  readonly mathlibTag: string;
  readonly baseline: {
    readonly modules: number;
    readonly sha256: string;
    readonly declaredBytes: number;
  };
  readonly targets: readonly TargetMeasurement[];
  readonly union: TargetMeasurement;
  readonly fullIndex: FullIndexStats;
  readonly notes: readonly string[];
}

export interface MeasureOptions {
  readonly mathlibRoot: string;
  readonly mathlibProject: string;
  readonly baselineIndexPath: string;
  readonly baselineConfigPath?: string;
  readonly outDir: string;
  readonly leanVersion?: string;
  readonly mathlibTag?: string;
  readonly zstdLevel?: number;
  readonly chunkBytes?: number;
  readonly targets?: readonly TargetDefinition[];
}

const artifactModuleName = (
  relPath: string,
): { module: string; suffix: ArtifactSuffix } | undefined => {
  for (const suffix of ARTIFACT_SUFFIXES) {
    if (relPath.endsWith(suffix)) {
      return { module: relPath.slice(0, -suffix.length).replaceAll('/', '.'), suffix };
    }
  }
  return undefined;
};

const walkFiles = (dir: string, visit: (file: string) => void): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, visit);
    else if (entry.isFile() || entry.isSymbolicLink()) visit(path);
  }
};

/** 收集 Lake 所有包（主工程 + .lake/packages）里的编译产物，按模块名归并。 */
export const indexArtifacts = (mathlibProject: string): Map<string, ArtifactFile[]> => {
  const byModule = new Map<string, ArtifactFile[]>();
  for (const libDir of findLakeLibDirs(mathlibProject)) {
    walkFiles(libDir, (file) => {
      const rel = relative(libDir, file).split(sep).join('/');
      const parsed = artifactModuleName(rel);
      if (!parsed) return;
      const bytes = statSync(file).size;
      const list = byModule.get(parsed.module) ?? [];
      list.push({ suffix: parsed.suffix, path: file, bytes });
      byModule.set(parsed.module, list);
    });
  }
  for (const list of byModule.values()) {
    list.sort((a, b) => (SUFFIX_RANK.get(a.suffix) ?? 99) - (SUFFIX_RANK.get(b.suffix) ?? 99));
  }
  return byModule;
};

export const buildModuleRecords = (
  mathlibRoot: string,
  mathlibProject: string,
): Map<string, ModuleRecord> => {
  const sources = indexSources(mathlibRoot);
  const artifacts = indexArtifacts(mathlibProject);
  const modules = new Map<string, ModuleRecord>();
  for (const [name, source] of sources) {
    const imports = readImports(readFileSync(source, 'utf8'));
    modules.set(name, {
      name,
      root: name.split('.')[0] ?? name,
      imports,
      artifacts: artifacts.get(name) ?? [],
    });
  }
  return modules;
};

export const computeClosure = (
  modules: ReadonlyMap<string, ModuleRecord>,
  roots: readonly string[],
): { included: Set<string>; externals: Set<string>; missingRoots: string[] } => {
  const included = new Set<string>();
  const externals = new Set<string>();
  const missingRoots: string[] = [];
  const visit = (mod: string): void => {
    if (included.has(mod)) return;
    const record = modules.get(mod);
    if (!record) {
      const root = mod.split('.')[0] ?? mod;
      if (!CORE_ROOTS.has(root)) externals.add(mod);
      return;
    }
    included.add(mod);
    for (const imported of record.imports) visit(imported);
  };
  for (const root of roots) {
    if (!modules.has(root) && !CORE_ROOTS.has(root.split('.')[0] ?? root)) missingRoots.push(root);
    visit(root);
  }
  return { included, externals, missingRoots };
};

export const loadBaseline = (indexPath: string, configPath?: string): BaselineInfo => {
  const raw = readFileSync(requireFile(indexPath, 'baseline index'));
  const parsed = JSON.parse(raw.toString()) as { files?: Array<{ path?: unknown }> };
  if (!Array.isArray(parsed.files)) throw new CliError(`基线索引缺少 files: ${indexPath}`);
  const modules = new Set<string>();
  for (const entry of parsed.files) {
    const path = entry.path;
    if (typeof path !== 'string' || !path.endsWith('.olean')) continue;
    modules.add(path.slice(0, -'.olean'.length).replaceAll('/', '.'));
  }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  if (configPath !== undefined) {
    const config = JSON.parse(readFileSync(requireFile(configPath, 'baseline config'), 'utf8')) as {
      assets?: Array<{ name?: unknown; sha256?: unknown; bytes?: unknown }>;
      extensions?: Array<{ assets?: Array<{ name?: unknown; sha256?: unknown; bytes?: unknown }> }>;
    };
    const assets = [
      ...(config.assets ?? []),
      ...(config.extensions ?? []).flatMap((extension) => extension.assets ?? []),
    ];
    const declared = assets.find((asset) => asset.name === basename(indexPath));
    if (!declared) throw new CliError(`基线配置里找不到 ${basename(indexPath)} 的校验项`);
    if (declared.sha256 !== sha256) {
      throw new CliError(`基线索引 SHA-256 与配置不一致: ${String(declared.sha256)} != ${sha256}`);
    }
    if (typeof declared.bytes === 'number' && declared.bytes !== raw.byteLength) {
      throw new CliError(`基线索引长度与配置不一致: ${declared.bytes} != ${raw.byteLength}`);
    }
  }
  return { modules, sha256, declaredBytes: raw.byteLength };
};

export const zstdBytesForFiles = (
  files: readonly string[],
  level: number,
  chunkBytes: number,
): number => {
  if (!Number.isInteger(level) || level < 1 || level > 22) {
    throw new CliError(`zstd level 必须是 1..22，收到 ${level}`);
  }
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    throw new CliError(`chunkBytes 必须是正整数，收到 ${chunkBytes}`);
  }
  let buffer = Buffer.allocUnsafe(chunkBytes);
  let used = 0;
  let total = 0;
  const flush = (): void => {
    if (used === 0) return;
    const compressed = zstdCompressSync(buffer.subarray(0, used), {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: level },
    });
    total += compressed.byteLength;
    used = 0;
  };
  for (const file of files) {
    const data = readFileSync(file);
    let offset = 0;
    while (offset < data.byteLength) {
      const count = Math.min(chunkBytes - used, data.byteLength - offset);
      data.copy(buffer, used, offset, offset + count);
      used += count;
      offset += count;
      if (used === chunkBytes) flush();
    }
  }
  flush();
  buffer = Buffer.alloc(0);
  return total;
};

export const measureModuleSet = (
  names: Iterable<string>,
  modules: ReadonlyMap<string, ModuleRecord>,
  level: number,
  chunkBytes: number,
): ModuleSize => {
  const files: string[] = [];
  const missing: string[] = [];
  let rawBytes = 0;
  for (const name of [...names].sort()) {
    const record = modules.get(name);
    if (!record || !record.artifacts.some((artifact) => artifact.suffix === '.olean')) {
      missing.push(name);
      continue;
    }
    for (const artifact of record.artifacts) {
      rawBytes += artifact.bytes;
      files.push(artifact.path);
    }
  }
  return {
    rawBytes,
    zstdBytes: zstdBytesForFiles(files, level, chunkBytes),
    files,
    missing,
  };
};

const moduleBytes = (record: ModuleRecord): number =>
  record.artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0);

const topModules = (
  names: Iterable<string>,
  modules: ReadonlyMap<string, ModuleRecord>,
  limit = 10,
): TopModule[] =>
  [...names]
    .map((name) => {
      const record = modules.get(name);
      return {
        name,
        root: record?.root ?? name.split('.')[0] ?? name,
        bytes: record ? moduleBytes(record) : 0,
      };
    })
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
    .slice(0, limit);

const topSubtrees = (
  names: Iterable<string>,
  modules: ReadonlyMap<string, ModuleRecord>,
  limit = 10,
): TopSubtree[] => {
  const map = new Map<string, { modules: number; bytes: number }>();
  for (const name of names) {
    const parts = name.split('.');
    const subtree = parts.length > 1 ? `${parts[0] ?? name}.${parts[1] ?? ''}` : name;
    const record = modules.get(name);
    const entry = map.get(subtree) ?? { modules: 0, bytes: 0 };
    entry.modules += 1;
    entry.bytes += record ? moduleBytes(record) : 0;
    map.set(subtree, entry);
  }
  return [...map.entries()]
    .map(([name, entry]) => ({ name, ...entry }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
    .slice(0, limit);
};

const measureTarget = (
  definition: TargetDefinition,
  modules: ReadonlyMap<string, ModuleRecord>,
  baseline: BaselineInfo,
  level: number,
  chunkBytes: number,
): TargetMeasurement => {
  const { included, externals, missingRoots } = computeClosure(modules, definition.roots);
  if (missingRoots.length > 0) {
    throw new CliError(`目标 ${definition.id} 的模块不存在: ${missingRoots.join(', ')}`);
  }
  const newNames = new Set(
    [...included].filter((name) => {
      const root = name.split('.')[0] ?? name;
      return !CORE_ROOTS.has(root) && !baseline.modules.has(name);
    }),
  );
  const sizes = measureModuleSet(newNames, modules, level, chunkBytes);
  if (sizes.missing.length > 0) {
    throw new CliError(
      `目标 ${definition.id} 缺少编译产物（Mathlib cache 不完整？）: ${sizes.missing.slice(0, 20).join(', ')}`,
    );
  }
  return {
    id: definition.id,
    label: definition.label,
    roots: definition.roots,
    reference: definition.reference === true,
    totalModules: included.size,
    newModules: newNames.size,
    externalImports: [...externals].sort(),
    rawBytes: sizes.rawBytes,
    zstdBytes: sizes.zstdBytes,
    missingArtifacts: sizes.missing,
    topModules: topModules(newNames, modules),
    topSubtrees: topSubtrees(newNames, modules),
  };
};

const resolveTarget = (
  definition: TargetDefinition,
  modules: ReadonlyMap<string, ModuleRecord>,
): TargetDefinition => {
  const required = definition.roots.filter(
    (root) => modules.has(root) || CORE_ROOTS.has(root.split('.')[0] ?? root),
  );
  if (required.length === 0) {
    throw new CliError(`目标 ${definition.id} 的模块不存在: ${definition.roots.join(', ')}`);
  }
  const optional = (definition.optionalRoots ?? []).filter((root) => modules.has(root));
  return { ...definition, roots: [...required, ...optional] };
};

const buildTargets = (modules: ReadonlyMap<string, ModuleRecord>): TargetDefinition[] => {
  const targets: TargetDefinition[] = [...CORE_TARGETS];
  const nlinarith = NLINARITH_CANDIDATES.find((name) => modules.has(name));
  if (nlinarith !== undefined) {
    targets.push({ id: 'nlinarith', label: nlinarith, roots: [nlinarith] });
  }
  targets.push(REFERENCE_TARGET);
  return targets;
};

const unionDefinition = (targets: readonly TargetDefinition[]): TargetDefinition => ({
  id: 'core-tactics-union',
  label: '6 大核心战术并集',
  roots: [
    ...new Set(targets.filter((target) => !target.reference).flatMap((target) => target.roots)),
  ],
});

const parseLeanToolchainVersion = (mathlibProject: string): string => {
  const path = join(mathlibProject, 'lean-toolchain');
  try {
    const text = readFileSync(path, 'utf8').trim();
    const version = text.split(':').at(-1) ?? text;
    return version.replace(/^v/, '');
  } catch {
    return 'unknown';
  }
};

const MiB = (bytes: number): string => (bytes / 1048576).toFixed(2);

export const renderSummary = (result: MeasureResult): string => {
  const lines: string[] = [];
  lines.push('## Mathlib 战术/按需加载体积摸底');
  lines.push('');
  lines.push(
    `- Lean \`${result.leanVersion}\`，Mathlib \`${result.mathlibTag}\`；基线 ${result.baseline.modules} 个已发布模块（index = \`${result.baseline.sha256.slice(0, 12)}\`）。`,
  );
  lines.push(
    `- 统计口径：保留 \`.olean\` + \`.olean.server\` + \`.olean.private\` + \`.ir\` + \`.ir.sig\` + \`.ilean\`；zstd level / chunk 见 JSON。`,
  );
  lines.push('');
  lines.push('### 各目标相对基线的增量');
  lines.push('');
  lines.push('| 目标 | 闭包模块 | 新增模块 | 新增原始 MiB | 新增 zstd MiB |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const target of result.targets) {
    lines.push(
      `| ${target.label}${target.reference ? '（对照）' : ''} | ${target.totalModules} | ${target.newModules} | ${MiB(target.rawBytes)} | ${MiB(target.zstdBytes)} |`,
    );
  }
  const union = result.union;
  lines.push(
    `| **${union.label}** | **${union.totalModules}** | **${union.newModules}** | **${MiB(union.rawBytes)}** | **${MiB(union.zstdBytes)}** |`,
  );
  lines.push('');
  lines.push('### 并集中新增体积最大的子树');
  lines.push('');
  lines.push('| 子树 | 新增模块 | 原始 MiB |');
  lines.push('| --- | ---: | ---: |');
  for (const subtree of union.topSubtrees) {
    lines.push(`| ${subtree.name} | ${subtree.modules} | ${MiB(subtree.bytes)} |`);
  }
  lines.push('');
  lines.push('### 并集中新增体积最大的模块');
  lines.push('');
  lines.push('| 模块 | 原始 MiB |');
  lines.push('| --- | ---: |');
  for (const module of union.topModules) {
    lines.push(`| ${module.name} | ${MiB(module.bytes)} |`);
  }
  lines.push('');
  lines.push('### 全量按需索引 `mathlib-deps.json`');
  lines.push('');
  lines.push(
    `- 模块数：${result.fullIndex.modules}（其中 Mathlib.* ${result.fullIndex.mathlibModules}）`,
  );
  lines.push(
    `- 原始 ${MiB(result.fullIndex.rawJsonBytes)} MiB / gzip ${MiB(result.fullIndex.gzipBytes)} MiB / zstd ${MiB(result.fullIndex.zstdBytes)} MiB`,
  );
  if (result.notes.length > 0) {
    lines.push('');
    lines.push('### 说明');
    lines.push('');
    for (const note of result.notes) lines.push(`- ${note}`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
};

export const measureMathlibTactics = (options: MeasureOptions): MeasureResult => {
  const mathlibRoot = requireDir(options.mathlibRoot, 'mathlibRoot');
  const mathlibProject = requireDir(options.mathlibProject, 'mathlibProject');
  const outDir = options.outDir;
  const leanVersion = options.leanVersion ?? parseLeanToolchainVersion(mathlibProject);
  const mathlibTag = options.mathlibTag ?? `v${leanVersion}`;
  const level = options.zstdLevel ?? 19;
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  if (!Number.isInteger(level) || level < 1 || level > 22) {
    throw new CliError(`zstd level 必须是 1..22 整数，收到 ${level}`);
  }
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    throw new CliError(`chunkBytes 必须是正整数，收到 ${chunkBytes}`);
  }

  const baseline = loadBaseline(options.baselineIndexPath, options.baselineConfigPath);
  const modules = buildModuleRecords(mathlibRoot, mathlibProject);
  if (modules.size === 0) throw new CliError(`没有索引到任何 Mathlib 源文件: ${mathlibRoot}`);
  const rawTargets =
    options.targets && options.targets.length > 0 ? options.targets : buildTargets(modules);
  const targets = rawTargets.map((target) => resolveTarget(target, modules));
  const measured = targets.map((target) =>
    measureTarget(target, modules, baseline, level, chunkBytes),
  );
  const union = measureTarget(unionDefinition(targets), modules, baseline, level, chunkBytes);
  if (union.newModules === 0) {
    throw new CliError('核心战术并集没有相对基线的新增模块，请检查基线或源索引');
  }

  const deps: Record<string, { imports: readonly string[]; bytes: number; root: string }> = {};
  let mathlibModules = 0;
  for (const name of [...modules.keys()].sort()) {
    const record = modules.get(name);
    if (!record) continue;
    if (record.root === 'Mathlib') mathlibModules += 1;
    deps[name] = {
      imports: record.imports,
      bytes: moduleBytes(record),
      root: record.root,
    };
  }
  const depsJson = `${JSON.stringify(deps)}\n`;
  const depsBuffer = Buffer.from(depsJson, 'utf8');
  const fullIndex: FullIndexStats = {
    modules: modules.size,
    mathlibModules,
    rawJsonBytes: depsBuffer.byteLength,
    gzipBytes: gzipSync(depsBuffer, { level: 9 }).byteLength,
    zstdBytes: zstdCompressSync(depsBuffer, {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: level },
    }).byteLength,
  };

  const notes: string[] = [];
  const nlinarith = NLINARITH_CANDIDATES.find((name) => modules.has(name));
  notes.push(
    nlinarith === undefined
      ? 'nlinarith 没有独立模块，包含在 Mathlib.Tactic.Linarith 中。'
      : `nlinarith 独立模块：${nlinarith}。`,
  );
  const missingOptional = CORE_TARGETS.flatMap((target) =>
    (target.optionalRoots ?? []).filter((root) => !modules.has(root)),
  );
  if (missingOptional.length > 0) {
    notes.push(`可选模块不存在，已跳过：${[...new Set(missingOptional)].join(', ')}。`);
  }
  notes.push('基线模块取自已发布 lean-mathlib-64.index.json，不包含 Init/Std/Lean/Lake。');
  notes.push(`zstd 实测：level=${level}，${MiB(chunkBytes)} MiB 分片。`);

  const result: MeasureResult = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    leanVersion,
    mathlibTag,
    baseline: {
      modules: baseline.modules.size,
      sha256: baseline.sha256,
      declaredBytes: baseline.declaredBytes,
    },
    targets: measured,
    union,
    fullIndex,
    notes,
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'tactic-sizing.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(outDir, 'mathlib-deps.json'), depsJson);
  writeFileSync(join(outDir, 'summary.md'), renderSummary(result));
  return result;
};

const SPEC: Record<string, FlagSpec> = {
  'mathlib-root': { kind: 'string', required: true, valueName: 'dir' },
  'mathlib-project': { kind: 'string', required: true, valueName: 'dir' },
  'baseline-index': { kind: 'string', required: true, valueName: 'file' },
  'baseline-config': { kind: 'string', valueName: 'file' },
  out: { kind: 'string', required: true, valueName: 'dir' },
  'lean-version': { kind: 'string', valueName: 'ver' },
  'mathlib-tag': { kind: 'string', valueName: 'tag' },
  'zstd-level': { kind: 'number', valueName: '1..22' },
  'chunk-bytes': { kind: 'number', valueName: 'N' },
  targets: { kind: 'string', valueName: 'A,B' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const rawTargets = optionalString(parsed, 'targets');
  const targets =
    rawTargets === undefined
      ? undefined
      : rawTargets
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
          .map((root) => ({ id: root.toLowerCase(), label: root, roots: [root] }));
  const level =
    parsed.flags['zstd-level'] === undefined ? undefined : requireNumber(parsed, 'zstd-level');
  const chunkBytes =
    parsed.flags['chunk-bytes'] === undefined ? undefined : requireNumber(parsed, 'chunk-bytes');
  const baselineConfigPath = optionalString(parsed, 'baseline-config');
  const leanVersion = optionalString(parsed, 'lean-version');
  const mathlibTag = optionalString(parsed, 'mathlib-tag');
  const result = measureMathlibTactics({
    mathlibRoot: requireString(parsed, 'mathlib-root'),
    mathlibProject: requireString(parsed, 'mathlib-project'),
    baselineIndexPath: requireString(parsed, 'baseline-index'),
    outDir: requireString(parsed, 'out'),
    ...(baselineConfigPath === undefined ? {} : { baselineConfigPath }),
    ...(leanVersion === undefined ? {} : { leanVersion }),
    ...(mathlibTag === undefined ? {} : { mathlibTag }),
    ...(level === undefined ? {} : { zstdLevel: level }),
    ...(chunkBytes === undefined ? {} : { chunkBytes }),
    ...(targets === undefined ? {} : { targets }),
  });
  process.stdout.write(renderSummary(result));
  console.log(`wrote ${result.targets.length} targets + union -> ${requireString(parsed, 'out')}`);
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
