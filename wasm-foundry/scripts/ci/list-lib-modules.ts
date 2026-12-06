// 从合并后的 Lean 库目录生成「可打包模块清单」：尽可能收全 Mathlib 及其依赖，
// 但只保留同时具备 .olean 与 .olean.private 的模块，避免私有声明缺失导致 initFn 未知声明。
//
// 用法：
//   node scripts/ci/list-lib-modules.ts --lib work/mathlib-official-lib --out work/mathlib-full/modules.json
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CliError,
  optionalString,
  parseArgs,
  requireString,
  runCli,
  type FlagSpec,
} from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';
import { requireDir } from '../lib/fs-guards.ts';
import {
  ARTIFACT_SUFFIXES,
  indexArtifacts,
  type ArtifactFile,
  type ArtifactSuffix,
} from './mathlib-core-tactics.ts';

/** 随 Init/Std/Lean 运行时另外发布的根，不进入 Mathlib 扩展包。 */
export const DEFAULT_EXCLUDED_ROOTS = [
  'Init',
  'Std',
  'Lean',
  'Lake',
  'LeanExport',
  'Leanc',
  'LeanIR',
  'LeanChecker',
] as const;

export interface LibModuleSelection {
  readonly modules: readonly string[];
  readonly stats: {
    readonly available: number;
    readonly selected: number;
    readonly excludedCore: number;
    readonly skippedNoOlean: number;
    readonly skippedNoPrivate: number;
    readonly suffixCounts: Readonly<Record<ArtifactSuffix, number>>;
  };
}

const has = (files: readonly ArtifactFile[], suffix: ArtifactSuffix): boolean =>
  files.some((file) => file.suffix === suffix);

export const selectLibModules = (
  artifacts: ReadonlyMap<string, readonly ArtifactFile[]>,
  excludedRoots: ReadonlySet<string> = new Set(DEFAULT_EXCLUDED_ROOTS),
): LibModuleSelection => {
  const modules: string[] = [];
  const suffixCounts = Object.fromEntries(ARTIFACT_SUFFIXES.map((suffix) => [suffix, 0])) as Record<
    ArtifactSuffix,
    number
  >;
  let excludedCore = 0;
  let skippedNoOlean = 0;
  let skippedNoPrivate = 0;
  for (const [module, files] of artifacts) {
    const root = module.split('.')[0] ?? module;
    if (excludedRoots.has(root)) {
      excludedCore += 1;
      continue;
    }
    if (!has(files, '.olean')) {
      skippedNoOlean += 1;
      continue;
    }
    if (!has(files, '.olean.private')) {
      skippedNoPrivate += 1;
      continue;
    }
    modules.push(module);
    for (const file of files) suffixCounts[file.suffix] += 1;
  }
  modules.sort();
  return {
    modules,
    stats: {
      available: artifacts.size,
      selected: modules.length,
      excludedCore,
      skippedNoOlean,
      skippedNoPrivate,
      suffixCounts,
    },
  };
};

export interface BuildModuleListOptions {
  readonly libDir: string;
  readonly outPath: string;
  readonly excludedRoots?: readonly string[];
}

export const buildModuleList = (options: BuildModuleListOptions): LibModuleSelection => {
  const libDir = requireDir(options.libDir, 'lib');
  const artifacts = indexArtifacts(libDir);
  if (artifacts.size === 0) throw new CliError(`库目录里没有可识别的编译产物: ${libDir}`);
  const excluded =
    options.excludedRoots === undefined || options.excludedRoots.length === 0
      ? new Set(DEFAULT_EXCLUDED_ROOTS)
      : new Set(options.excludedRoots);
  const selection = selectLibModules(artifacts, excluded);
  if (selection.modules.length === 0) throw new CliError('没有可打包的模块');
  mkdirSync(dirname(options.outPath), { recursive: true });
  writeFileSync(options.outPath, `${JSON.stringify(selection.modules, null, 2)}\n`);
  return selection;
};

const SPEC: Record<string, FlagSpec> = {
  lib: { kind: 'string', required: true, valueName: 'dir' },
  out: { kind: 'string', required: true, valueName: 'file' },
  'exclude-roots': { kind: 'string', valueName: 'A,B' },
};

const splitList = (value: string | undefined): string[] | undefined =>
  value === undefined
    ? undefined
    : value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const excludedRoots = splitList(optionalString(parsed, 'exclude-roots'));
  const result = buildModuleList({
    libDir: requireString(parsed, 'lib'),
    outPath: requireString(parsed, 'out'),
    ...(excludedRoots === undefined ? {} : { excludedRoots }),
  });
  console.log(
    `list-lib-modules: available=${result.stats.available} selected=${result.stats.selected} ` +
      `excludedCore=${result.stats.excludedCore} noOlean=${result.stats.skippedNoOlean} ` +
      `noPrivate=${result.stats.skippedNoPrivate}`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
