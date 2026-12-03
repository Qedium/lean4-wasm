// 计算 wasm64 可选扩展包 mathlib-core-tactics 的精确模块集合。
//
// 目标闭包是 6 个高频战术根 + Mathlib.Data.Real.Basic 的静态 import 并集；减去
// Init/Std/Lean/Lake 与已发布 lean-mathlib-64 的 189 个模块后，得到需要新增打包的模块
// （v4.36.0 实测 832 个；Real.Basic 叠加只多 28 个）。
// 同时导出全量依赖索引 mathlib-deps.json（模块 -> 直接 import + 字节），供后续按需补拉。
//
// 统计与打包口径始终保留 .olean / .olean.server / .olean.private / .ir / .ir.sig / .ilean，
// 绝不剔除 .olean.private（私有声明缺失会让 initFn 报 unknown declaration）。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib';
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
import { indexSources, readImports } from '../mathlib-slice.ts';
import { requireDir, requireFile } from '../lib/fs-guards.ts';

const CORE_ROOTS = new Set(['Init', 'Std', 'Lean', 'Lake']);

export const ARTIFACT_SUFFIXES = [
  '.olean',
  '.olean.server',
  '.olean.private',
  '.ilean',
  '.ir',
  '.ir.sig',
] as const;
export type ArtifactSuffix = (typeof ARTIFACT_SUFFIXES)[number];

const SUFFIX_RANK = new Map<string, number>(ARTIFACT_SUFFIXES.map((suffix, i) => [suffix, i]));

export const CORE_TACTIC_ROOTS = [
  'Mathlib.Tactic.Ring',
  'Mathlib.Tactic.Linarith',
  'Mathlib.Tactic.NormNum',
  'Mathlib.Tactic.Positivity',
  'Mathlib.Tactic.FieldSimp',
  'Aesop',
] as const;

/**
 * 实数域几乎完全落在 6 大战术闭包内，叠加只多出 28 个模块（v4.36.0 实测），
 * 因此第一批包直接带上 Mathlib.Data.Real.Basic，避免用户再为 ℝ 单独拉 632 个模块。
 */
export const SUPPLEMENTAL_ROOTS = ['Mathlib.Data.Real.Basic'] as const;

/** v4.36.0 没有独立模块，存在时一并纳入。 */
export const OPTIONAL_TACTIC_ROOTS = ['Mathlib.Tactic.Aesop'] as const;

/** v4.36.0 实测值（6 大战术 + Real.Basic）；由 CLI --expect-new-modules 传入后强校验。 */
export const EXPECTED_NEW_MODULES = 832;

export interface ArtifactFile {
  readonly suffix: ArtifactSuffix;
  readonly path: string;
  readonly bytes: number;
}

export interface CoreTacticsResult {
  readonly roots: readonly string[];
  readonly baselineModules: number;
  readonly closureModules: number;
  readonly modules: readonly string[];
  readonly files: number;
  readonly rawBytes: number;
  readonly suffixCounts: Readonly<Record<ArtifactSuffix, number>>;
  readonly depsModules: number;
  readonly depsRawBytes: number;
  readonly depsZstdBytes: number;
}

export interface CoreTacticsOptions {
  readonly mathlibRoot: string;
  readonly libDir: string;
  readonly baselineIndexPath: string;
  readonly outDir: string;
  readonly baselineConfigPath?: string;
  readonly expectNewModules?: number;
  readonly zstdLevel?: number;
}

const suffixOf = (name: string): ArtifactSuffix | undefined =>
  ARTIFACT_SUFFIXES.find((suffix) => name.endsWith(suffix));

const walkFiles = (dir: string, visit: (file: string) => void): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, visit);
    else if (entry.isFile() || entry.isSymbolicLink()) visit(path);
  }
};

/** 把合并后的库目录索引成 模块名 -> 全部编译产物（含 .olean.private / .ir / .ilean）。 */
export const indexArtifacts = (libDir: string): Map<string, ArtifactFile[]> => {
  const byModule = new Map<string, ArtifactFile[]>();
  walkFiles(libDir, (file) => {
    const suffix = suffixOf(basename(file));
    if (suffix === undefined) return;
    const rel = relative(libDir, file).split(sep).join('/');
    const module = rel.slice(0, -suffix.length).replaceAll('/', '.');
    const list = byModule.get(module) ?? [];
    list.push({ suffix, path: rel, bytes: statSync(file).size });
    byModule.set(module, list);
  });
  for (const list of byModule.values()) {
    list.sort((a, b) => (SUFFIX_RANK.get(a.suffix) ?? 99) - (SUFFIX_RANK.get(b.suffix) ?? 99));
  }
  return byModule;
};

export interface ClosureResult {
  readonly included: ReadonlySet<string>;
  readonly externals: readonly string[];
  readonly missingRoots: readonly string[];
}

/** 从源码 import 图求传递闭包；核心模块与无法解析的外部依赖单独报告。 */
export const computeClosure = (
  sources: ReadonlyMap<string, readonly string[]>,
  roots: readonly string[],
): ClosureResult => {
  const included = new Set<string>();
  const externals = new Set<string>();
  const missingRoots: string[] = [];
  const visit = (module: string): void => {
    if (included.has(module)) return;
    const imports = sources.get(module);
    if (imports === undefined) {
      const root = module.split('.')[0] ?? module;
      if (!CORE_ROOTS.has(root)) externals.add(module);
      return;
    }
    included.add(module);
    for (const imported of imports) visit(imported);
  };
  for (const root of roots) {
    if (!sources.has(root) && !CORE_ROOTS.has(root.split('.')[0] ?? root)) missingRoots.push(root);
    visit(root);
  }
  return { included, externals: [...externals], missingRoots };
};

export const buildSourceImports = (mathlibRoot: string): Map<string, readonly string[]> => {
  const sources = new Map<string, readonly string[]>();
  for (const [module, source] of indexSources(mathlibRoot)) {
    sources.set(module, readImports(readFileSync(source, 'utf8')));
  }
  return sources;
};

/** 已发布 lean-mathlib-64 索引里的模块集合；可选地对照运行时清单校验 SHA-256。 */
export const loadBaselineModules = (
  indexPath: string,
  configPath?: string,
): { modules: Set<string>; sha256: string } => {
  const path = requireFile(indexPath, 'baseline index');
  const raw = readFileSync(path);
  const parsed = JSON.parse(raw.toString()) as { files?: Array<{ path?: unknown }> };
  if (!Array.isArray(parsed.files)) throw new CliError(`基线索引缺少 files: ${path}`);
  const modules = new Set<string>();
  for (const entry of parsed.files) {
    const file = entry.path;
    if (typeof file !== 'string' || !file.endsWith('.olean')) continue;
    modules.add(file.slice(0, -'.olean'.length).replaceAll('/', '.'));
  }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  if (configPath !== undefined) {
    const config = JSON.parse(readFileSync(requireFile(configPath, 'config'), 'utf8')) as {
      assets?: Array<{ name?: unknown; sha256?: unknown }>;
      extensions?: Array<{ assets?: Array<{ name?: unknown; sha256?: unknown }> }>;
    };
    const assets = [
      ...(config.assets ?? []),
      ...(config.extensions ?? []).flatMap((extension) => extension.assets ?? []),
    ];
    const declared = assets.find((asset) => asset.name === basename(path));
    if (declared === undefined) throw new CliError(`运行时清单里找不到 ${basename(path)}`);
    if (declared.sha256 !== sha256) {
      throw new CliError(
        `基线索引 SHA-256 与运行时清单不一致: ${String(declared.sha256)} != ${sha256}`,
      );
    }
  }
  return { modules, sha256 };
};

const resolveRoots = (sources: ReadonlyMap<string, readonly string[]>): string[] => {
  const requiredRoots = [...CORE_TACTIC_ROOTS, ...SUPPLEMENTAL_ROOTS];
  const missing = requiredRoots.filter((root) => !sources.has(root));
  if (missing.length > 0) throw new CliError(`闭包根模块不存在: ${missing.join(', ')}`);
  const optional = OPTIONAL_TACTIC_ROOTS.filter((root) => sources.has(root));
  return [...requiredRoots, ...optional];
};

const moduleBytes = (artifacts: readonly ArtifactFile[] | undefined): number =>
  (artifacts ?? []).reduce((sum, artifact) => sum + artifact.bytes, 0);

const MiB = (bytes: number): string => (bytes / 1048576).toFixed(2);

const renderSummary = (
  result: CoreTacticsResult,
  baselineSha: string,
  leanVersion: string,
  mathlibTag: string,
): string => {
  const lines: string[] = [];
  lines.push('## mathlib-core-tactics 扩展包');
  lines.push('');
  lines.push(
    `- Lean \`${leanVersion}\`，Mathlib \`${mathlibTag}\`；基线 ${result.baselineModules} 个已发布模块（index = \`${baselineSha.slice(0, 12)}\`）。`,
  );
  lines.push(`- 闭包根：${result.roots.map((root) => `\`${root}\``).join('、')}。`);
  lines.push(
    `- 闭包模块 ${result.closureModules}，相对基线新增 **${result.modules.length}** 个模块，打包文件 ${result.files} 个。`,
  );
  lines.push('');
  lines.push('| 产物 | 数量 |');
  lines.push('| --- | ---: |');
  for (const suffix of ARTIFACT_SUFFIXES) {
    lines.push(`| \`${suffix}\` | ${result.suffixCounts[suffix]} |`);
  }
  lines.push('');
  lines.push(`- 新增原始体积：${MiB(result.rawBytes)} MiB`);
  lines.push(
    `- 全量依赖索引 \`mathlib-deps.json\`：${result.depsModules} 模块，原始 ${MiB(
      result.depsRawBytes,
    )} MiB / zstd ${MiB(result.depsZstdBytes)} MiB`,
  );
  lines.push('');
  return `${lines.join('\n')}\n`;
};

const parseLeanVersion = (mathlibRoot: string): string => {
  const toolchain = join(mathlibRoot, 'mathlib4', 'lean-toolchain');
  try {
    const text = readFileSync(toolchain, 'utf8').trim();
    return (text.split(':').at(-1) ?? text).replace(/^v/, '');
  } catch {
    return 'unknown';
  }
};

export const buildCoreTactics = (options: CoreTacticsOptions): CoreTacticsResult => {
  const mathlibRoot = requireDir(options.mathlibRoot, 'mathlibRoot');
  const libDir = requireDir(options.libDir, 'lib');
  const level = options.zstdLevel ?? 19;
  if (!Number.isInteger(level) || level < 1 || level > 22) {
    throw new CliError(`zstd level 必须是 1..22 整数，收到 ${level}`);
  }

  const { modules: baseline, sha256: baselineSha } = loadBaselineModules(
    options.baselineIndexPath,
    options.baselineConfigPath,
  );
  const sources = buildSourceImports(mathlibRoot);
  if (sources.size === 0) throw new CliError(`没有索引到任何 Lean 源文件: ${mathlibRoot}`);
  const artifacts = indexArtifacts(libDir);

  const roots = resolveRoots(sources);
  const closure = computeClosure(sources, roots);
  if (closure.missingRoots.length > 0) {
    throw new CliError(`闭包根不存在: ${closure.missingRoots.join(', ')}`);
  }
  if (closure.externals.length > 0) {
    throw new CliError(`闭包含无法解析的外部依赖: ${[...closure.externals].sort().join(', ')}`);
  }

  const modules = [...closure.included]
    .filter((name) => {
      const root = name.split('.')[0] ?? name;
      return !CORE_ROOTS.has(root) && !baseline.has(name);
    })
    .sort();
  if (options.expectNewModules !== undefined && modules.length !== options.expectNewModules) {
    throw new CliError(
      `新增模块数 ${modules.length} 与预期 ${options.expectNewModules} 不一致（Mathlib 版本或基线索引变了？）`,
    );
  }
  if (modules.length === 0) throw new CliError('闭包相对基线没有新增模块');

  const suffixCounts = Object.fromEntries(ARTIFACT_SUFFIXES.map((suffix) => [suffix, 0])) as Record<
    ArtifactSuffix,
    number
  >;
  let files = 0;
  let rawBytes = 0;
  for (const module of modules) {
    const list = artifacts.get(module);
    if (list === undefined || !list.some((artifact) => artifact.suffix === '.olean')) {
      throw new CliError(`模块缺少 .olean 编译产物: ${module}`);
    }
    if (!list.some((artifact) => artifact.suffix === '.olean.private')) {
      throw new CliError(`模块缺少 .olean.private（私有声明会丢）: ${module}`);
    }
    for (const artifact of list) {
      suffixCounts[artifact.suffix] += 1;
      rawBytes += artifact.bytes;
      files += 1;
    }
  }

  const deps: Record<string, { imports: readonly string[]; bytes: number; root: string }> = {};
  for (const name of [...sources.keys()].sort()) {
    deps[name] = {
      imports: sources.get(name) ?? [],
      bytes: moduleBytes(artifacts.get(name)),
      root: name.split('.')[0] ?? name,
    };
  }
  const depsBuffer = Buffer.from(`${JSON.stringify(deps)}\n`, 'utf8');
  const depsZstd = zstdCompressSync(depsBuffer, {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: level },
  });

  const leanVersion = parseLeanVersion(mathlibRoot);
  const mathlibTag = `v${leanVersion}`;
  const result: CoreTacticsResult = {
    roots,
    baselineModules: baseline.size,
    closureModules: closure.included.size,
    modules,
    files,
    rawBytes,
    suffixCounts,
    depsModules: Object.keys(deps).length,
    depsRawBytes: depsBuffer.byteLength,
    depsZstdBytes: depsZstd.byteLength,
  };

  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(join(options.outDir, 'modules.json'), `${JSON.stringify(modules, null, 2)}\n`);
  writeFileSync(join(options.outDir, 'mathlib-deps.json'), depsBuffer);
  writeFileSync(join(options.outDir, 'mathlib-deps.json.zst'), depsZstd);
  writeFileSync(join(options.outDir, 'summary.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(
    join(options.outDir, 'summary.md'),
    renderSummary(result, baselineSha, leanVersion, mathlibTag),
  );
  return result;
};

const SPEC: Record<string, FlagSpec> = {
  'mathlib-root': { kind: 'string', required: true, valueName: 'dir' },
  lib: { kind: 'string', required: true, valueName: 'dir' },
  'baseline-index': { kind: 'string', required: true, valueName: 'file' },
  'baseline-config': { kind: 'string', valueName: 'file' },
  out: { kind: 'string', required: true, valueName: 'dir' },
  'expect-new-modules': { kind: 'number', valueName: 'N' },
  'zstd-level': { kind: 'number', valueName: '1..22' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const baselineConfigPath = optionalString(parsed, 'baseline-config');
  const expectNewModules =
    parsed.flags['expect-new-modules'] === undefined
      ? undefined
      : requireNumber(parsed, 'expect-new-modules');
  const zstdLevel =
    parsed.flags['zstd-level'] === undefined ? undefined : requireNumber(parsed, 'zstd-level');
  const result = buildCoreTactics({
    mathlibRoot: requireString(parsed, 'mathlib-root'),
    libDir: requireString(parsed, 'lib'),
    baselineIndexPath: requireString(parsed, 'baseline-index'),
    ...(baselineConfigPath === undefined ? {} : { baselineConfigPath }),
    outDir: requireString(parsed, 'out'),
    ...(expectNewModules === undefined ? {} : { expectNewModules }),
    ...(zstdLevel === undefined ? {} : { zstdLevel }),
  });
  console.log(
    `mathlib-core-tactics: ${result.modules.length} modules, ${result.files} files, ` +
      `raw=${MiB(result.rawBytes)} MiB, deps.zst=${MiB(result.depsZstdBytes)} MiB`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
