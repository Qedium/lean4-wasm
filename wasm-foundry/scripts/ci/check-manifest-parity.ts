/**
 * 轻量跨仓运行时清单一致性校验脚本（见 Qedium/lean4-wasm#71、#101）。
 *
 * 默认双架构模式（`--reference-dir <dir>`）同时校验：
 * - `config/lean4-runtime.json` (`wasm32`)
 * - `config/lean4-wasm64-runtime.json` (`wasm64`)
 *
 * 任一架构缺失文件、JSON 非法、`arch` 不匹配、`cacheKey`、`mirror.prefix`、
 * `assets`（含路径、字节数、SHA-256）、`extensions`（含 `depIndexAsset`）或
 * 任意顶层契约字段漂移，均 fail-closed 退出。
 *
 * 同时兼容单文件模式：`--reference <file> [--target <file>]`。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';
import { requireDir, requireFile } from '../lib/fs-guards.ts';

const foundryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export type ManifestArch = 'wasm32' | 'wasm64';

export interface ManifestParityTarget {
  readonly arch: ManifestArch;
  readonly relativePath: string;
}

export const DEFAULT_MANIFEST_TARGETS: readonly ManifestParityTarget[] = [
  { arch: 'wasm32', relativePath: 'config/lean4-runtime.json' },
  { arch: 'wasm64', relativePath: 'config/lean4-wasm64-runtime.json' },
];

export interface ManifestParityOptions {
  /** 仅当显式开启时忽略单侧独有且声明了 `local` 字段的仓库本地资产（默认 false）。 */
  readonly excludeLocalAssets?: boolean;
}

export interface ManifestParityResult {
  readonly ok: boolean;
  readonly diffs: readonly string[];
  readonly arch: string | null;
  readonly cacheKey: string | null;
  readonly prefix: string | null;
  readonly assetCount: number;
  readonly extensionIds: readonly string[];
}

export interface ManifestParityPairResult {
  readonly arch: ManifestArch;
  readonly relativePath: string;
  readonly referencePath: string;
  readonly targetPath: string;
  readonly ok: boolean;
  readonly diffs: readonly string[];
  readonly cacheKey: string | null;
  readonly prefix: string | null;
  readonly assetCount: number;
  readonly extensionIds: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

const summarizeExtensionIds = (extensions: unknown): string[] => {
  if (!Array.isArray(extensions)) return [];
  return extensions
    .filter((entry): entry is Record<string, unknown> => isRecord(entry))
    .map((entry) => (typeof entry.id === 'string' ? entry.id : '<unknown>'));
};

const hasLocalPath = (entry: unknown): boolean =>
  isRecord(entry) && typeof entry.local === 'string' && entry.local.trim() !== '';

const assetNameOf = (entry: unknown): string | undefined =>
  isRecord(entry) && typeof entry.name === 'string' && entry.name.trim() !== ''
    ? entry.name
    : undefined;

const filterUnpairedLocalAssets = (
  primary: readonly unknown[],
  other: readonly unknown[],
): unknown[] => {
  const otherNames = new Set(
    other.map(assetNameOf).filter((name): name is string => Boolean(name)),
  );
  return primary.filter((entry) => {
    if (!hasLocalPath(entry)) return true;
    const name = assetNameOf(entry);
    // 同名资产若在另一侧存在则保留参与比对，防止用 local 字段遮蔽漂移。
    return name !== undefined && otherNames.has(name);
  });
};

const diffAssets = (
  reference: unknown,
  target: unknown,
  options: ManifestParityOptions,
): string[] => {
  if (!Array.isArray(reference) || !Array.isArray(target)) {
    return [
      `assets 类型不一致: reference=${Array.isArray(reference) ? 'array' : typeof reference}, target=${Array.isArray(target) ? 'array' : typeof target}`,
    ];
  }

  const refItems = options.excludeLocalAssets
    ? filterUnpairedLocalAssets(reference, target)
    : reference;
  const tgtItems = options.excludeLocalAssets
    ? filterUnpairedLocalAssets(target, reference)
    : target;

  if (canonicalJson(refItems) === canonicalJson(tgtItems)) return [];

  const diffs: string[] = [];
  if (refItems.length !== tgtItems.length) {
    diffs.push(`assets 数量不一致: reference=${refItems.length} 项, target=${tgtItems.length} 项`);
  }

  const refNames = refItems.map(assetNameOf);
  const tgtNames = tgtItems.map(assetNameOf);
  const refNameSet = new Set(refNames.filter((name): name is string => Boolean(name)));
  const tgtNameSet = new Set(tgtNames.filter((name): name is string => Boolean(name)));

  for (const name of refNameSet) {
    if (!tgtNameSet.has(name)) diffs.push(`assets 缺失: target 缺少 ${name}`);
  }
  for (const name of tgtNameSet) {
    if (!refNameSet.has(name)) diffs.push(`assets 多出: target 多出 ${name}`);
  }

  const maxLen = Math.max(refItems.length, tgtItems.length);
  for (let i = 0; i < maxLen; i += 1) {
    const refAsset = refItems[i];
    const tgtAsset = tgtItems[i];
    if (canonicalJson(refAsset) === canonicalJson(tgtAsset)) continue;
    if (refAsset === undefined || tgtAsset === undefined) continue;
    if (!isRecord(refAsset) || !isRecord(tgtAsset)) {
      diffs.push(`assets[${i}] 结构不一致`);
      continue;
    }
    const label = assetNameOf(refAsset) ?? assetNameOf(tgtAsset) ?? String(i);
    if (assetNameOf(refAsset) !== assetNameOf(tgtAsset)) {
      diffs.push(
        `assets[${i}] 名称/顺序不一致: reference=${assetNameOf(refAsset) ?? '<unknown>'}, target=${assetNameOf(tgtAsset) ?? '<unknown>'}`,
      );
      continue;
    }
    const keys = [...new Set([...Object.keys(refAsset), ...Object.keys(tgtAsset)])].sort();
    const changedKeys = keys.filter(
      (key) => canonicalJson(refAsset[key]) !== canonicalJson(tgtAsset[key]),
    );
    diffs.push(`assets[${i}] (${label}) 字段漂移: ${changedKeys.join(', ')}`);
  }

  return diffs;
};

const diffExtensions = (reference: unknown, target: unknown): string[] => {
  if (!Array.isArray(reference) || !Array.isArray(target)) {
    return [
      `extensions 类型不一致: reference=${Array.isArray(reference) ? 'array' : typeof reference}, target=${Array.isArray(target) ? 'array' : typeof target}`,
    ];
  }
  const refIds = summarizeExtensionIds(reference);
  const tgtIds = summarizeExtensionIds(target);
  const diffs: string[] = [];
  if (canonicalJson(refIds) !== canonicalJson(tgtIds)) {
    diffs.push(
      `extensions 列表/id 不一致: reference=[${refIds.join(',')}], target=[${tgtIds.join(',')}]`,
    );
  }
  const maxLen = Math.max(reference.length, target.length);
  for (let i = 0; i < maxLen; i += 1) {
    const refExt = reference[i];
    const tgtExt = target[i];
    if (canonicalJson(refExt) === canonicalJson(tgtExt)) continue;
    if (!isRecord(refExt) || !isRecord(tgtExt)) {
      diffs.push(`extensions[${i}] 结构不一致`);
      continue;
    }
    const label = typeof refExt.id === 'string' ? refExt.id : String(i);
    const keys = [...new Set([...Object.keys(refExt), ...Object.keys(tgtExt)])].sort();
    const changedKeys = keys.filter(
      (key) => canonicalJson(refExt[key]) !== canonicalJson(tgtExt[key]),
    );
    diffs.push(`extensions[${i}] (${label}) 字段漂移: ${changedKeys.join(', ')}`);
  }
  return diffs;
};

const readMirrorPrefix = (manifest: Record<string, unknown>): string | null => {
  const mirror = manifest.mirror;
  if (!isRecord(mirror)) return null;
  return typeof mirror.prefix === 'string' ? mirror.prefix : null;
};

export const compareManifestParity = (
  referenceRaw: unknown,
  targetRaw: unknown,
  options: ManifestParityOptions = {},
): ManifestParityResult => {
  if (!isRecord(referenceRaw)) {
    throw new CliError('reference 清单必须是 JSON 对象');
  }
  if (!isRecord(targetRaw)) {
    throw new CliError('target 清单必须是 JSON 对象');
  }

  const diffs: string[] = [];
  const topKeys = [...new Set([...Object.keys(referenceRaw), ...Object.keys(targetRaw)])].sort();

  for (const key of topKeys) {
    const inRef = key in referenceRaw;
    const inTgt = key in targetRaw;
    if (inRef !== inTgt) {
      diffs.push(`顶层字段缺失差异: ${key} (reference=${inRef}, target=${inTgt})`);
      continue;
    }
    const refVal = referenceRaw[key];
    const tgtVal = targetRaw[key];
    if (key === 'assets') {
      diffs.push(...diffAssets(refVal, tgtVal, options));
      continue;
    }
    if (canonicalJson(refVal) === canonicalJson(tgtVal)) continue;

    if (key === 'cacheKey') {
      diffs.push(`cacheKey 不一致: reference=${String(refVal)}, target=${String(tgtVal)}`);
    } else if (key === 'extensions') {
      diffs.push(...diffExtensions(refVal, tgtVal));
    } else {
      diffs.push(
        `顶层字段不一致: ${key} (reference=${canonicalJson(refVal)}, target=${canonicalJson(tgtVal)})`,
      );
    }
  }

  return {
    ok: diffs.length === 0,
    diffs,
    arch: typeof targetRaw.arch === 'string' ? targetRaw.arch : null,
    cacheKey: typeof targetRaw.cacheKey === 'string' ? targetRaw.cacheKey : null,
    prefix: readMirrorPrefix(targetRaw),
    assetCount: Array.isArray(targetRaw.assets) ? targetRaw.assets.length : 0,
    extensionIds: summarizeExtensionIds(targetRaw.extensions),
  };
};

const readJsonFile = (filePath: string, label: string): unknown => {
  const checkedPath = requireFile(filePath, label);
  try {
    return JSON.parse(readFileSync(checkedPath, 'utf8')) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(`${label} JSON 解析失败 (${checkedPath}): ${message}`);
  }
};

export const checkManifestPairs = (
  referenceDir: string,
  targetDir: string,
  options: ManifestParityOptions = {},
  targets: readonly ManifestParityTarget[] = DEFAULT_MANIFEST_TARGETS,
): ManifestParityPairResult[] => {
  const resolvedRefDir = requireDir(referenceDir, 'reference-dir');
  const resolvedTgtDir = requireDir(targetDir, 'target-dir');

  return targets.map((entry): ManifestParityPairResult => {
    const referencePath = resolve(resolvedRefDir, entry.relativePath);
    const targetPath = resolve(resolvedTgtDir, entry.relativePath);

    let reference: unknown;
    let target: unknown;
    let result: ManifestParityResult;
    try {
      reference = readJsonFile(referencePath, `${entry.arch} reference manifest`);
      target = readJsonFile(targetPath, `${entry.arch} target manifest`);
      result = compareManifestParity(reference, target, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        arch: entry.arch,
        relativePath: entry.relativePath,
        referencePath,
        targetPath,
        ok: false,
        diffs: [message],
        cacheKey: null,
        prefix: null,
        assetCount: 0,
        extensionIds: [],
      };
    }

    const diffs = [...result.diffs];
    const refArch =
      isRecord(reference) && typeof reference.arch === 'string' ? reference.arch : null;
    if (refArch !== entry.arch) {
      diffs.unshift(`reference.arch 必须为 ${entry.arch}，实际为 ${refArch ?? '<missing>'}`);
    }
    if (result.arch !== entry.arch) {
      diffs.unshift(`target.arch 必须为 ${entry.arch}，实际为 ${result.arch ?? '<missing>'}`);
    }

    return {
      arch: entry.arch,
      relativePath: entry.relativePath,
      referencePath,
      targetPath,
      ok: diffs.length === 0,
      diffs,
      cacheKey: result.cacheKey,
      prefix: result.prefix,
      assetCount: result.assetCount,
      extensionIds: result.extensionIds,
    };
  });
};

const defaultTargetPathForReference = (referenceRaw: unknown): string => {
  const arch = isRecord(referenceRaw) ? referenceRaw.arch : undefined;
  const matched = DEFAULT_MANIFEST_TARGETS.find((entry) => entry.arch === arch);
  if (!matched) {
    throw new CliError(
      `无法从 reference.arch (${String(arch)}) 推导默认目标清单路径，请显式传入 --target <file>`,
    );
  }
  return resolve(foundryRoot, matched.relativePath);
};

const SPEC: Record<string, FlagSpec> = {
  reference: {
    kind: 'string',
    valueName: 'file',
    description: '单文件模式：权威参考清单路径（搭配可选 --target）',
  },
  target: {
    kind: 'string',
    valueName: 'file',
    description: '单文件模式：待校验的目标清单路径',
  },
  'reference-dir': {
    kind: 'string',
    valueName: 'dir',
    description:
      '双架构模式：权威参考仓根目录（同时校验 config/lean4-runtime.json 与 config/lean4-wasm64-runtime.json）',
  },
  'target-dir': {
    kind: 'string',
    valueName: 'dir',
    description: '双架构模式：待校验的目标仓根目录（默认 wasm-foundry/）',
  },
  'exclude-local-assets': {
    kind: 'boolean',
    description: '可选：忽略仅存在于单侧且带 local 字段的仓库本地资产（默认关闭，严格全量比对）',
  },
};

const main = (): void => {
  const rawArgv = process.argv.slice(2);
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  const parsed = parseArgs(argv, SPEC);
  if (parsed.positionals.length > 0) {
    throw new CliError(`多余位置参数: ${parsed.positionals.join(' ')}`);
  }

  const referenceArg = optionalString(parsed, 'reference');
  const targetArg = optionalString(parsed, 'target');
  const referenceDirArg = optionalString(parsed, 'reference-dir');
  const targetDirArg = optionalString(parsed, 'target-dir');
  const options: ManifestParityOptions = {
    excludeLocalAssets: Boolean(parsed.flags['exclude-local-assets']),
  };

  if (referenceDirArg !== undefined) {
    if (referenceArg !== undefined || targetArg !== undefined) {
      throw new CliError('--reference-dir 不能与 --reference 或 --target 同时使用');
    }
    const results = checkManifestPairs(referenceDirArg, targetDirArg ?? foundryRoot, options);
    const failed = results.filter((entry) => !entry.ok);
    for (const entry of results) {
      if (entry.ok) {
        console.log(
          `manifest-parity [ok] arch=${entry.arch} file=${entry.relativePath} cacheKey=${entry.cacheKey} prefix=${entry.prefix ?? '<none>'} assets=${entry.assetCount} extensions=[${entry.extensionIds.join(',')}]`,
        );
      } else {
        console.error(
          `manifest-parity [fail] arch=${entry.arch} file=${entry.relativePath}（${entry.diffs.length} 项差异）：`,
        );
        for (const diff of entry.diffs) {
          console.error(`  - ${diff}`);
        }
      }
    }
    if (failed.length > 0) {
      throw new CliError(
        `双架构清单一致性校验失败: ${failed.map((entry) => `${entry.arch} (${entry.relativePath})`).join(', ')}`,
      );
    }
    return;
  }

  if (targetDirArg !== undefined) {
    throw new CliError('--target-dir 必须与 --reference-dir 搭配使用');
  }
  if (referenceArg === undefined) {
    throw new CliError(
      '缺少必需参数：请提供 --reference-dir <dir>（双架构校验）或 --reference <file>（单文件校验）',
    );
  }

  const reference = readJsonFile(referenceArg, 'reference manifest');
  const targetPath = targetArg ?? defaultTargetPathForReference(reference);
  const target = readJsonFile(targetPath, 'target manifest');

  const result = compareManifestParity(reference, target, options);
  if (!result.ok) {
    console.error(`清单一致性校验失败（${result.diffs.length} 项差异）：`);
    for (const diff of result.diffs) {
      console.error(`  - ${diff}`);
    }
    throw new CliError(`目标清单与权威参考清单不一致: ${targetPath}`);
  }

  console.log(
    `manifest-parity [ok] arch=${result.arch ?? '<unknown>'} cacheKey=${result.cacheKey} prefix=${result.prefix ?? '<none>'} assets=${result.assetCount} extensions=[${result.extensionIds.join(',')}]`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
