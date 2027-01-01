/**
 * 幂等同步 wasm32 / wasm64 运行时清单（如 `config/lean4-runtime.json` 与
 * `config/lean4-wasm64-runtime.json`），默认保留目标清单中由独立工作流维护的
 * `extensions` 条目（例如主应用仓 `Qedium/lean-init-ide` 中的 `mathlib-full`），
 * 防止两仓手工搬运导致清单漂移或误删扩展。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CliError,
  optionalString,
  parseArgs,
  requireString,
  runCli,
  type FlagSpec,
} from './lib/cli.ts';
import { computeRuntimeCacheKey } from './lib/cache-key.ts';
import { isMainModule } from './lib/entry.ts';
import { requireFile } from './lib/fs-guards.ts';
import {
  applyImmutableManifestKeys,
  deriveLeanVersionFromManifest,
  immutableReleasePrefix,
  type ReleaseManifestLike,
} from './lib/release-paths.ts';

export interface ManifestAsset {
  readonly name: string;
  readonly key: string;
  readonly local?: string;
  readonly [field: string]: unknown;
}

export interface ManifestExtension {
  readonly id: string;
  readonly label?: string;
  readonly requires?: readonly string[];
  readonly assets: readonly ManifestAsset[];
  readonly [field: string]: unknown;
}

export interface RuntimeManifest {
  readonly arch?: string;
  readonly cacheKey: string;
  readonly assets: readonly ManifestAsset[];
  readonly extensions?: readonly ManifestExtension[];
  readonly [field: string]: unknown;
}

export interface MergeManifestOptions {
  /** 需要显式移除的扩展 id 列表（如已退役的旧 `mathlib` 裁切）。 */
  readonly dropExtensions?: readonly string[];
  /** 始终保留目标清单版本的扩展 id 列表（即使源清单也包含同 id）。 */
  readonly preserveExtensions?: readonly string[];
  /** 跳过带有 `local` 仓库路径字段的资产（跨仓同步到主应用仓时常用）。 */
  readonly excludeLocalAssets?: boolean;
  /** 需要显式排除的顶层资产名称列表（如 `runner-worker.js`）。 */
  readonly excludeAssets?: readonly string[];
  /** 可选发布 Git ref（如 `refs/heads/main` 或 `refs/heads/exp/foo`）；staging 清单必须显式提供。 */
  readonly ref?: string;
}

const isStagingKey = (value: unknown): boolean =>
  typeof value === 'string' &&
  (value === 'wasm-lean4-staging' || value.startsWith('wasm-lean4-staging/'));

const hasStagingManifestPaths = (manifest: RuntimeManifest | undefined): boolean => {
  if (!manifest) return false;
  const mirror = manifest.mirror as { readonly prefix?: unknown } | undefined;
  if (isStagingKey(mirror?.prefix)) return true;
  if (manifest.assets.some((asset) => isStagingKey(asset.key))) return true;
  if (
    Array.isArray(manifest.extensions) &&
    manifest.extensions.some(
      (ext: ManifestExtension) =>
        ext.assets.some((asset: ManifestAsset) => isStagingKey(asset.key)) ||
        isStagingKey((ext.depIndexAsset as { readonly key?: unknown } | undefined)?.key),
    )
  ) {
    return true;
  }
  return false;
};

export interface MergeManifestResult {
  readonly manifest: RuntimeManifest;
  readonly serialized: string;
  readonly changed: boolean;
  readonly arch: string;
  readonly oldCacheKey: string | null;
  readonly newCacheKey: string;
  readonly assetCount: number;
  readonly updatedExtensions: readonly string[];
  readonly preservedExtensions: readonly string[];
  readonly addedExtensions: readonly string[];
  readonly droppedExtensions: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const assertManifestShape = (raw: unknown, label: string): RuntimeManifest => {
  if (!isRecord(raw)) throw new CliError(`${label} 必须是 JSON 对象`);
  if (typeof raw.cacheKey !== 'string' || raw.cacheKey.trim() === '') {
    throw new CliError(`${label}.cacheKey 必须是非空字符串`);
  }
  if (!Array.isArray(raw.assets) || raw.assets.length === 0) {
    throw new CliError(`${label}.assets 必须是非空数组`);
  }
  if (raw.extensions !== undefined) {
    if (!Array.isArray(raw.extensions)) {
      throw new CliError(`${label}.extensions 必须是数组`);
    }
    for (const [index, ext] of raw.extensions.entries()) {
      if (!isRecord(ext) || typeof ext.id !== 'string' || ext.id.trim() === '') {
        throw new CliError(`${label}.extensions[${index}].id 必须是非空字符串`);
      }
    }
  }
  return raw as RuntimeManifest;
};

const resolveArch = (manifest: RuntimeManifest): string =>
  typeof manifest.arch === 'string' && manifest.arch.trim() !== '' ? manifest.arch : 'wasm32';

const parseCsv = (value: string | undefined): string[] =>
  value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];

export const mergeRuntimeManifest = (
  sourceRaw: unknown,
  targetRaw: unknown | undefined,
  options: MergeManifestOptions = {},
): MergeManifestResult => {
  const source = assertManifestShape(sourceRaw, 'source');
  const target = targetRaw === undefined ? undefined : assertManifestShape(targetRaw, 'target');
  const previousSerialized = target === undefined ? null : `${JSON.stringify(target, null, 2)}\n`;

  const sourceArch = resolveArch(source);
  if (target !== undefined) {
    const targetArch = resolveArch(target);
    if (sourceArch !== targetArch) {
      throw new CliError(
        `架构不匹配：source 为 ${sourceArch}，target 为 ${targetArch}，拒绝跨架构覆盖`,
      );
    }
  }

  const dropSet = new Set(options.dropExtensions ?? []);
  const preserveSet = new Set(options.preserveExtensions ?? []);
  const excludeAssetSet = new Set(options.excludeAssets ?? []);

  const filteredAssets = source.assets.filter((asset) => {
    if (excludeAssetSet.has(asset.name)) return false;
    if (
      options.excludeLocalAssets &&
      typeof asset.local === 'string' &&
      asset.local.trim() !== ''
    ) {
      return false;
    }
    return true;
  });
  if (filteredAssets.length === 0) {
    throw new CliError('过滤后的顶层 assets 为空，请检查 --exclude-asset / --exclude-local-assets');
  }

  const incomingById = new Map<string, ManifestExtension>();
  const incomingOrder: string[] = [];
  for (const ext of source.extensions ?? []) {
    if (dropSet.has(ext.id)) continue;
    incomingById.set(ext.id, ext);
    incomingOrder.push(ext.id);
  }

  const mergedExtensions: ManifestExtension[] = [];
  const seenIds = new Set<string>();
  const updatedExtensions: string[] = [];
  const preservedExtensions: string[] = [];
  const addedExtensions: string[] = [];
  const droppedExtensions: string[] = [];

  for (const existing of target?.extensions ?? []) {
    if (dropSet.has(existing.id)) {
      droppedExtensions.push(existing.id);
      continue;
    }
    const incoming = incomingById.get(existing.id);
    if (incoming && !preserveSet.has(existing.id)) {
      mergedExtensions.push(incoming);
      updatedExtensions.push(existing.id);
    } else {
      mergedExtensions.push(existing);
      preservedExtensions.push(existing.id);
    }
    seenIds.add(existing.id);
  }

  for (const id of incomingOrder) {
    if (seenIds.has(id)) continue;
    const incoming = incomingById.get(id);
    if (!incoming) continue;
    mergedExtensions.push(incoming);
    addedExtensions.push(id);
    seenIds.add(id);
  }

  const merged: Record<string, unknown> = structuredClone({ ...source, assets: filteredAssets });
  if (mergedExtensions.length > 0) {
    merged.extensions = structuredClone(mergedExtensions);
  } else {
    delete merged.extensions;
  }
  const cacheKey = computeRuntimeCacheKey(sourceArch, filteredAssets, mergedExtensions);
  merged.cacheKey = cacheKey;
  const normalizedRef = options.ref?.trim() || undefined;
  const leanVersion = deriveLeanVersionFromManifest(merged);
  if (leanVersion) {
    if (!normalizedRef && (hasStagingManifestPaths(source) || hasStagingManifestPaths(target))) {
      throw new CliError(
        '源或目标清单包含 staging 前缀（wasm-lean4-staging/），必须显式提供 --ref 以避免静默提升为生产前缀',
      );
    }
    applyImmutableManifestKeys(
      merged as ReleaseManifestLike,
      immutableReleasePrefix({
        leanVersion,
        cacheKey,
        ...(normalizedRef === undefined ? {} : { ref: normalizedRef }),
      }),
    );
  }

  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  const changed = previousSerialized !== serialized;

  return {
    manifest: merged as RuntimeManifest,
    serialized,
    changed,
    arch: sourceArch,
    oldCacheKey: target?.cacheKey ?? null,
    newCacheKey: cacheKey,
    assetCount: filteredAssets.length,
    updatedExtensions,
    preservedExtensions,
    addedExtensions,
    droppedExtensions,
  };
};

export interface SyncManifestFileOptions extends MergeManifestOptions {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly dryRun?: boolean;
}

export const syncRuntimeManifestFile = (options: SyncManifestFileOptions): MergeManifestResult => {
  const sourceFile = requireFile(options.sourcePath, 'source manifest');
  const sourceRaw = JSON.parse(readFileSync(sourceFile, 'utf8')) as unknown;

  let targetRaw: unknown | undefined;
  if (existsSync(options.targetPath)) {
    targetRaw = JSON.parse(readFileSync(options.targetPath, 'utf8')) as unknown;
  }

  const result = mergeRuntimeManifest(sourceRaw, targetRaw, options);

  if (result.changed && !options.dryRun) {
    mkdirSync(dirname(options.targetPath), { recursive: true });
    writeFileSync(options.targetPath, result.serialized, 'utf8');
  }
  return result;
};

const SPEC: Record<string, FlagSpec> = {
  source: { kind: 'string', required: true, valueName: 'file', description: '源清单路径' },
  target: { kind: 'string', required: true, valueName: 'file', description: '目标清单路径' },
  'dry-run': { kind: 'boolean', description: '只打印合并摘要，不写盘' },
  check: { kind: 'boolean', description: '漂移检查模式：目标清单与合并结果不一致时以非零退出' },
  'drop-extension': {
    kind: 'string',
    valueName: 'ids',
    description: '逗号分隔的需移除扩展 id（例如 mathlib）',
  },
  'preserve-extension': {
    kind: 'string',
    valueName: 'ids',
    description: '逗号分隔的强制保留目标版本的扩展 id',
  },
  'exclude-local-assets': {
    kind: 'boolean',
    description: '排除带 local 字段的仓库本地资产（跨仓同步到 lean-init-ide 时使用）',
  },
  'exclude-asset': {
    kind: 'string',
    valueName: 'names',
    description: '逗号分隔的需排除顶层资产名（例如 runner-worker.js）',
  },
  ref: {
    kind: 'string',
    valueName: 'git-ref',
    description: '发布渠道 Git ref（默认读取 GITHUB_REF，用于区分生产与 exp/* staging 前缀）',
  },
};

const formatList = (items: readonly string[]): string => (items.length > 0 ? items.join(',') : '-');

const main = (): void => {
  const rawArgv = process.argv.slice(2);
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  const parsed = parseArgs(argv, SPEC);
  if (parsed.positionals.length > 0) {
    throw new CliError(`多余位置参数: ${parsed.positionals.join(' ')}`);
  }

  const dryRun = Boolean(parsed.flags['dry-run']) || Boolean(parsed.flags.check);
  const check = Boolean(parsed.flags.check);

  const ref = optionalString(parsed, 'ref') ?? process.env.GITHUB_REF;
  const result = syncRuntimeManifestFile({
    sourcePath: requireString(parsed, 'source'),
    targetPath: requireString(parsed, 'target'),
    dryRun,
    dropExtensions: parseCsv(optionalString(parsed, 'drop-extension')),
    preserveExtensions: parseCsv(optionalString(parsed, 'preserve-extension')),
    excludeLocalAssets: Boolean(parsed.flags['exclude-local-assets']),
    excludeAssets: parseCsv(optionalString(parsed, 'exclude-asset')),
    ...(ref === undefined ? {} : { ref }),
  });

  const action = !result.changed ? 'up-to-date' : dryRun ? 'would-update' : 'updated';
  console.log(
    `sync-manifest [${action}] arch=${result.arch} cacheKey=${result.oldCacheKey ?? '<new>'}->${result.newCacheKey} assets=${result.assetCount} updated=[${formatList(result.updatedExtensions)}] preserved=[${formatList(result.preservedExtensions)}] added=[${formatList(result.addedExtensions)}] dropped=[${formatList(result.droppedExtensions)}]`,
  );

  if (check && result.changed) {
    throw new CliError(`目标清单与源清单合并结果存在漂移: ${requireString(parsed, 'target')}`);
  }
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
