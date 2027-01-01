#!/usr/bin/env node
/**
 * 校验 config/lean4-runtime.json 与 config/lean4-wasm64-runtime.json 的结构约束。
 *
 * 这份清单同时被 Pages Function、Service Worker、构建期下载脚本和上传脚本消费，
 * 任何字段漂移都会在运行时才炸，所以放在 CI 最前面拦下来。
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeRuntimeCacheKey,
  type CacheKeyAsset,
  type CacheKeyExtension,
} from './lib/cache-key.ts';
import { expectPositionals, parseArgs, runCli, type FlagSpec } from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import { normalizeReleasePath } from './lib/release-paths.ts';

type ErrorRecorder = (message: string) => void;
type ManifestRecord = Record<string, unknown>;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = resolve(root, 'config/lean4-runtime.json');

/** Cloudflare Pages 单文件上限为 25 MiB（压缩后字节）。 */
export const MAX_COMPRESSED_BYTES = 25 * 1024 * 1024;

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';
const isHttps = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('https://');
const isRecord = (value: unknown): value is ManifestRecord =>
  Boolean(value) && typeof value === 'object';

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/** 校验 asset.name 为安全的单段文件名（禁止路径分隔符、遍历段、控制字符与首尾空白）。 */
export const validateAssetName = (
  name: unknown,
  assetLabel: string,
  recordError: ErrorRecorder,
): void => {
  if (!isNonEmptyString(name)) return;
  if (name !== name.trim()) {
    recordError(`${assetLabel}.name 不能包含首尾空白: ${JSON.stringify(name)}`);
    return;
  }
  if (name === '.' || name === '..' || name.includes('..')) {
    recordError(`${assetLabel}.name 不能是 .、.. 或包含 .. 遍历段: ${name}`);
    return;
  }
  if (name.includes('/') || name.includes('\\')) {
    recordError(`${assetLabel}.name 不能包含路径分隔符: ${name}`);
    return;
  }
  if (name.includes('\0') || hasControlChar(name)) {
    recordError(`${assetLabel}.name 不能包含空字节或控制字符: ${JSON.stringify(name)}`);
  }
};

export interface ValidateAssetEntryOptions {
  readonly keys?: Set<string>;
  readonly prefixMustStartWithWasm?: boolean;
  readonly allowRanged?: boolean;
}

/** 校验单个资产条目（扩展资产与 depIndexAsset 共用）。 */
export const validateAssetEntry = (
  rawAsset: unknown,
  assetLabel: string,
  recordError: ErrorRecorder,
  { keys, prefixMustStartWithWasm = false, allowRanged = false }: ValidateAssetEntryOptions = {},
): void => {
  const asset = isRecord(rawAsset) ? rawAsset : undefined;
  for (const field of ['name', 'key', 'contentType'] as const) {
    if (!isNonEmptyString(asset?.[field])) {
      recordError(`${assetLabel}.${field} 必须是非空字符串`);
    }
  }
  validateAssetName(asset?.name, assetLabel, recordError);
  if (typeof asset?.bytes !== 'number' || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) {
    recordError(`${assetLabel}.bytes 必须是正整数`);
  } else if (asset.bytes > MAX_COMPRESSED_BYTES) {
    recordError(
      `${assetLabel}.bytes=${asset.bytes} 超过 Cloudflare Pages 25 MiB 压缩后上限（${MAX_COMPRESSED_BYTES}）`,
    );
  }
  const sha256 = typeof asset?.sha256 === 'string' ? asset.sha256 : '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    recordError(`${assetLabel}.sha256 必须是 64 位小写十六进制`);
  }
  const contentType = typeof asset?.contentType === 'string' ? asset.contentType : '';
  if (!contentType.includes('/')) {
    recordError(`${assetLabel}.contentType 缺少 MIME 主/子类型`);
  }
  if (
    asset?.encoding !== undefined &&
    (typeof asset.encoding !== 'string' || !['gzip', 'zstd'].includes(asset.encoding))
  ) {
    recordError(`${assetLabel}.encoding 只能是 gzip 或 zstd`);
  }
  if (asset?.encoding === 'zstd') {
    if (
      typeof asset.uncompressedBytes !== 'number' ||
      !Number.isSafeInteger(asset.uncompressedBytes) ||
      asset.uncompressedBytes <= 0
    ) {
      recordError(`${assetLabel}.uncompressedBytes 必须是正整数`);
    }
    const uncompressedSha =
      typeof asset.uncompressedSha256 === 'string' ? asset.uncompressedSha256 : '';
    if (!/^[0-9a-f]{64}$/.test(uncompressedSha)) {
      recordError(`${assetLabel}.uncompressedSha256 必须是 64 位小写十六进制`);
    }
  }
  if (allowRanged) {
    if (asset?.ranged !== undefined && typeof asset.ranged !== 'boolean') {
      recordError(`${assetLabel}.ranged 必须是布尔值`);
    }
    if (asset?.ranged === true && asset.encoding !== 'zstd') {
      recordError(`${assetLabel} 标记 ranged 时必须同时声明 encoding: zstd`);
    }
  }

  const key = asset?.key;
  if (typeof key === 'string') {
    if (key.startsWith('/')) recordError(`${assetLabel}.key 不能以 / 开头`);
    if (key.includes('..')) recordError(`${assetLabel}.key 不能包含 ..`);
    if (key.includes('\\')) recordError(`${assetLabel}.key 不能包含反斜杠`);
    if (prefixMustStartWithWasm && !key.startsWith('wasm-lean4/')) {
      recordError(`${assetLabel}.key 必须位于 wasm-lean4/ 前缀下: ${key}`);
    }
    if (keys) {
      if (keys.has(key)) recordError(`${assetLabel}.key 重复`);
      keys.add(key);
    }
  }
};

export interface ValidateExtensionListOptions {
  readonly requirePrefix?: boolean;
  readonly prefixMustStartWithWasm?: boolean;
}

export const validateExtensionList = (
  extensions: unknown,
  existingKeys: readonly unknown[],
  recordError: ErrorRecorder,
  { requirePrefix = true, prefixMustStartWithWasm = false }: ValidateExtensionListOptions = {},
): void => {
  if (extensions === undefined) return;
  if (!Array.isArray(extensions)) {
    recordError('extensions 必须是数组');
    return;
  }
  const ids = new Set<string>();
  const keys = new Set(existingKeys.filter((key): key is string => typeof key === 'string'));
  for (const [index, rawExtension] of extensions.entries()) {
    const extension = isRecord(rawExtension) ? rawExtension : undefined;
    const label = `extensions[${index}]`;
    if (!isNonEmptyString(extension?.id)) recordError(`${label}.id 必须是非空字符串`);
    else if (ids.has(extension.id)) recordError(`${label}.id 重复`);
    else ids.add(extension.id);
    if (!isNonEmptyString(extension?.label)) recordError(`${label}.label 必须是非空字符串`);
    if (requirePrefix && !isNonEmptyString(extension?.prefix)) {
      recordError(`${label}.prefix 必须是非空字符串`);
    }
    if (
      extension?.mode !== undefined &&
      (typeof extension.mode !== 'string' || !['eager', 'on-demand'].includes(extension.mode))
    ) {
      recordError(`${label}.mode 只能是 eager 或 on-demand`);
    }
    if (extension?.requires !== undefined && !Array.isArray(extension.requires)) {
      recordError(`${label}.requires 必须是数组`);
    } else if (requirePrefix && !Array.isArray(extension?.requires)) {
      recordError(`${label}.requires 必须是数组`);
    }
    if (!Array.isArray(extension?.assets) || extension.assets.length === 0) {
      recordError(`${label}.assets 必须是非空数组`);
    } else {
      if (
        !extension.assets.some(
          (asset) =>
            isRecord(asset) && typeof asset.name === 'string' && asset.name.endsWith('.index.json'),
        )
      ) {
        recordError(`${label}.assets 缺少 .index.json`);
      }
      for (const [assetIndex, asset] of extension.assets.entries()) {
        validateAssetEntry(asset, `${label}.assets[${assetIndex}]`, recordError, {
          keys,
          prefixMustStartWithWasm,
        });
      }
    }
    if (extension?.depIndexAsset !== undefined) {
      const depLabel = `${label}.depIndexAsset`;
      if (!extension.depIndexAsset || typeof extension.depIndexAsset !== 'object') {
        recordError(`${depLabel} 必须是对象`);
      } else {
        validateAssetEntry(extension.depIndexAsset, depLabel, recordError, {
          keys,
          prefixMustStartWithWasm,
        });
      }
    }
    if (extension?.mode === 'on-demand' && !extension.depIndexAsset) {
      recordError(`${label}.mode 为 on-demand 时必须提供 depIndexAsset`);
    }
  }
  for (const rawExtension of extensions) {
    const extension = isRecord(rawExtension) ? rawExtension : undefined;
    const requires = Array.isArray(extension?.requires) ? extension.requires : [];
    for (const dependency of requires) {
      if (typeof dependency !== 'string' || !ids.has(dependency)) {
        recordError(`${String(extension?.id)}.requires 引用了未知扩展 ${String(dependency)}`);
      }
    }
  }
};

/**
 * 解析并校验清单中的 `asset.local` 路径，确保严格位于 `rootDir` 内。
 * 复用 `normalizeReleasePath` 拦截 `..`、`.`、空段与前导斜杠，并额外拦截盘符/绝对路径与越界 escape。
 */
export const resolveLocalAssetPath = (
  rootDir: string,
  rawLocal: string,
  assetLabel: string,
  recordError: ErrorRecorder,
): string | null => {
  let normalizedLocal: string;
  try {
    normalizedLocal = normalizeReleasePath(rawLocal, { label: `${assetLabel}.local` });
  } catch (error) {
    recordError(error instanceof Error ? error.message : String(error));
    return null;
  }
  if (isAbsolute(rawLocal) || isAbsolute(normalizedLocal) || /^[A-Za-z]:/.test(normalizedLocal)) {
    recordError(`${assetLabel}.local 不允许是绝对路径: ${rawLocal}`);
    return null;
  }
  const resolvedRoot = resolve(rootDir);
  const localPath = resolve(resolvedRoot, normalizedLocal);
  const rel = relative(resolvedRoot, localPath);
  if (
    !rel ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    recordError(`${assetLabel}.local 越界逃逸出 rootDir: ${rawLocal}`);
    return null;
  }
  return localPath;
};

export interface ValidateManifestOptions {
  readonly arch: string;
  readonly rootDir?: string;
  readonly allowMissingLocal?: boolean;
}

export const validateManifest = async (
  rawManifest: unknown,
  { arch, rootDir = root, allowMissingLocal = false }: ValidateManifestOptions,
): Promise<string[]> => {
  const manifest = isRecord(rawManifest) ? rawManifest : {};
  const errors: string[] = [];
  const fail: ErrorRecorder = (message) => {
    errors.push(message);
  };

  if (!isNonEmptyString(manifest.cacheKey)) fail('cacheKey 必须是非空字符串');
  if (manifest.schemaVersion !== 1) fail('schemaVersion 必须为 1');
  if (manifest.arch !== arch) fail(`arch 必须为 ${arch}`);

  if (arch === 'wasm32') {
    if (!isNonEmptyString(manifest.leanVersion)) fail('leanVersion 必须是非空字符串');
  } else {
    for (const field of ['leanVersion', 'runtime'] as const) {
      if (!isNonEmptyString(manifest[field])) fail(`${field} 必须是非空字符串`);
    }
  }

  for (const branch of ['primary', 'fallback'] as const) {
    if (arch === 'wasm64' && branch === 'fallback' && manifest.fallback === undefined) continue;
    const source = manifest[branch];
    if (!isRecord(source)) {
      fail(`${branch} 缺失`);
      continue;
    }
    if (!isNonEmptyString(source.label)) fail(`${branch}.label 必须是非空字符串`);
    if (!isNonEmptyString(source.baseUrl)) fail(`${branch}.baseUrl 必须是非空字符串`);
  }

  if (
    isRecord(manifest.primary) &&
    typeof manifest.primary.baseUrl === 'string' &&
    manifest.primary.baseUrl
  ) {
    const base = manifest.primary.baseUrl;
    if (!base.startsWith('/') || base.startsWith('//')) {
      fail(`primary.baseUrl 必须是同源相对路径，实际为 ${base}`);
    }
  }

  if (
    isRecord(manifest.fallback) &&
    manifest.fallback.baseUrl &&
    !isHttps(manifest.fallback.baseUrl)
  ) {
    fail(`fallback.baseUrl 必须是 https 地址，实际为 ${JSON.stringify(manifest.fallback.baseUrl)}`);
  }

  if (manifest.mirror !== undefined) {
    if (!isRecord(manifest.mirror)) {
      fail('mirror 必须是对象');
    } else {
      if (!isNonEmptyString(manifest.mirror.label)) fail('mirror.label 必须是非空字符串');
      if (!isHttps(manifest.mirror.baseUrl)) {
        fail(`mirror.baseUrl 必须是 https 地址，实际为 ${String(manifest.mirror.baseUrl)}`);
      } else if (!manifest.mirror.baseUrl.endsWith('/')) {
        fail('mirror.baseUrl 必须以 / 结尾');
      }
      if (manifest.mirror.prefix !== undefined && !isNonEmptyString(manifest.mirror.prefix)) {
        fail('mirror.prefix 必须是非空字符串');
      }
    }
  }

  if (manifest.experimental !== undefined && typeof manifest.experimental !== 'boolean') {
    fail('experimental 必须是布尔值');
  }

  const assets = manifest.assets;
  if (!Array.isArray(assets)) {
    fail('assets 必须是数组');
  } else if (arch === 'wasm32' && assets.length === 0) {
    fail('assets 必须是非空数组');
  } else {
    const keys = new Set<string>();
    const sources = new Set<string>();
    const names = new Set<string>();

    for (const [index, rawAsset] of assets.entries()) {
      const asset = isRecord(rawAsset) ? rawAsset : undefined;
      const label =
        typeof asset?.key === 'string' && asset.key
          ? `assets[${index}] (${asset.key})`
          : `assets[${index}]`;

      for (const field of ['name', 'key', 'contentType'] as const) {
        if (!isNonEmptyString(asset?.[field])) fail(`${label}.${field} 必须是非空字符串`);
      }

      if (isNonEmptyString(asset?.name)) {
        validateAssetName(asset.name, label, fail);
        if (names.has(asset.name)) fail(`${label}.name 重复: ${asset.name}`);
        names.add(asset.name);
      }

      if (!isNonEmptyString(asset?.source) && !isNonEmptyString(asset?.local)) {
        fail(`${label} 必须提供 source 或 local`);
      }

      if (
        typeof asset?.bytes !== 'number' ||
        !Number.isSafeInteger(asset.bytes) ||
        asset.bytes <= 0
      ) {
        fail(`${label}.bytes 必须是正整数`);
      } else if (asset.bytes > MAX_COMPRESSED_BYTES) {
        fail(
          `${label}.bytes=${asset.bytes} 超过 Cloudflare Pages 25 MiB 压缩后上限（${MAX_COMPRESSED_BYTES}）`,
        );
      }

      const sha256 = typeof asset?.sha256 === 'string' ? asset.sha256 : '';
      if (!/^[0-9a-f]{64}$/.test(sha256)) {
        fail(`${label}.sha256 必须是 64 位小写十六进制`);
      }

      const contentType = typeof asset?.contentType === 'string' ? asset.contentType : '';
      if (!contentType.includes('/')) {
        fail(`${label}.contentType 缺少 MIME 主/子类型`);
      }

      if (
        asset?.encoding !== undefined &&
        (typeof asset.encoding !== 'string' || !['gzip', 'zstd'].includes(asset.encoding))
      ) {
        fail(`${label}.encoding 只能是 gzip 或 zstd`);
      }
      if (asset?.ranged !== undefined && typeof asset.ranged !== 'boolean') {
        fail(`${label}.ranged 必须是布尔值`);
      }
      if (asset?.ranged === true && asset.encoding !== 'zstd') {
        fail(`${label} 标记 ranged 时必须同时声明 encoding: zstd`);
      }
      if (asset?.encoding === 'zstd') {
        if (arch === 'wasm32' || asset.upstream !== undefined) {
          for (const field of ['upstream', 'upstreamSha256', 'uncompressedSha256'] as const) {
            if (!isNonEmptyString(asset[field])) fail(`${label}.${field} 必须是非空字符串`);
          }
          const upstreamSha = typeof asset.upstreamSha256 === 'string' ? asset.upstreamSha256 : '';
          if (!/^[0-9a-f]{64}$/.test(upstreamSha)) {
            fail(`${label}.upstreamSha256 必须是 64 位小写十六进制`);
          }
          if (
            typeof asset.upstreamBytes !== 'number' ||
            !Number.isSafeInteger(asset.upstreamBytes) ||
            asset.upstreamBytes <= 0
          ) {
            fail(`${label}.upstreamBytes 必须是正整数`);
          }
        }
        const uncompressedSha =
          typeof asset.uncompressedSha256 === 'string' ? asset.uncompressedSha256 : '';
        if (!/^[0-9a-f]{64}$/.test(uncompressedSha)) {
          fail(`${label}.uncompressedSha256 必须是 64 位小写十六进制`);
        }
        if (
          typeof asset.uncompressedBytes !== 'number' ||
          !Number.isSafeInteger(asset.uncompressedBytes) ||
          asset.uncompressedBytes <= 0
        ) {
          fail(`${label}.uncompressedBytes 必须是正整数`);
        }
      }

      const key = asset?.key;
      if (typeof key === 'string') {
        if (key.startsWith('/')) fail(`${label}.key 不能以 / 开头`);
        if (key.includes('..')) fail(`${label}.key 不能包含 ..`);
        if (key.includes('\\')) fail(`${label}.key 不能包含反斜杠`);
        if (keys.has(key)) fail(`${label}.key 重复`);
        keys.add(key);
        if (arch === 'wasm64') {
          const slash = key.lastIndexOf('/');
          if (slash <= 0) {
            fail(`${label}.key 必须包含目录前缀`);
          } else {
            const dir = key.slice(0, slash);
            if (!dir.startsWith('wasm-lean4/')) {
              fail(`${label}.key 必须位于 wasm-lean4/ 前缀下，实际为 ${dir}`);
            }
            if (isNonEmptyString(asset?.name) && key.slice(slash + 1) !== asset.name) {
              fail(`${label}.key 文件名必须与 name 一致: ${key}`);
            }
          }
        }
      }

      const source = asset?.source;
      if (typeof source === 'string') {
        if (sources.has(source)) fail(`${label}.source 与其它资产重复`);
        sources.add(source);
      }

      // 仓库内资产（local）直接比对字节与哈希：格式化、换行符转换都会让它们漂移。
      if (isNonEmptyString(asset?.local)) {
        const localPath = resolveLocalAssetPath(rootDir, asset.local, label, fail);
        if (!localPath) continue;

        let data: Buffer;
        try {
          data = await readFile(localPath);
        } catch (error) {
          const errCode =
            error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
          if (allowMissingLocal && errCode === 'ENOENT') {
            console.log(`提示：${asset.local} 不存在，按 allowMissingLocal 跳过本地字节校验`);
            continue;
          }
          const code = errCode ? ` (${errCode})` : '';
          const message = error instanceof Error ? error.message : String(error);
          fail(`${label} 读取本地文件失败${code}: ${asset.local} (${message})`);
          continue;
        }

        if (data.length !== asset.bytes) {
          fail(`${label} 本地文件应为 ${String(asset.bytes)} 字节，实际 ${data.length} 字节`);
        } else {
          const digest = createHash('sha256').update(data).digest('hex');
          if (digest !== asset.sha256) {
            fail(`${label} 本地文件 SHA-256 与清单不一致，实际 ${digest}`);
          }
        }
      }
    }

    if (arch === 'wasm64' && assets.length > 0) {
      const required = ['lean-lsp-adapted.mjs', 'lean-lsp.wasm.zst', 'lean-init-64.index.json'];
      for (const name of required) {
        if (!names.has(name)) fail(`assets 缺少必需资产 ${name}`);
      }
      const packIndices: number[] = [];
      for (const name of names) {
        const match = /^lean-init-64-(\d{2})\.pack\.zst\.bin$/.exec(name);
        if (match?.[1]) packIndices.push(Number(match[1]));
      }
      if (packIndices.length === 0) {
        fail('assets 缺少 lean-init-64-NN.pack.zst.bin 分片');
      } else {
        packIndices.sort((left, right) => left - right);
        packIndices.forEach((value, position) => {
          if (value !== position) {
            fail(`lean-init-64 分片编号必须从 00 连续，缺少 ${String(position).padStart(2, '0')}`);
          }
        });
      }
    }

    const extensionKeys = assets.map((asset) => (isRecord(asset) ? asset.key : undefined));
    validateExtensionList(manifest.extensions, extensionKeys, fail, {
      requirePrefix: arch !== 'wasm64',
      prefixMustStartWithWasm: arch === 'wasm64',
    });

    if (arch === 'wasm64' && assets.length > 0) {
      const keyDirs = new Set(
        assets
          .map((asset) => (isRecord(asset) ? asset.key : undefined))
          .filter((key): key is string => typeof key === 'string' && key.lastIndexOf('/') > 0)
          .map((key) => key.slice(0, key.lastIndexOf('/'))),
      );
      if (keyDirs.size > 1) {
        fail(`wasm64 资产 key 目录不一致: ${[...keyDirs].join(', ')}`);
      }
      const keyDir = [...keyDirs][0];
      if (
        keyDir &&
        isRecord(manifest.mirror) &&
        typeof manifest.mirror.prefix === 'string' &&
        manifest.mirror.prefix &&
        keyDir !== manifest.mirror.prefix
      ) {
        fail(`mirror.prefix 必须与资产 key 目录一致: ${manifest.mirror.prefix} != ${keyDir}`);
      }
    }
  }

  if (Array.isArray(assets)) {
    const cacheAssets = assets as readonly CacheKeyAsset[];
    const cacheExtensions = Array.isArray(manifest.extensions)
      ? (manifest.extensions as readonly CacheKeyExtension[])
      : [];
    const expected = computeRuntimeCacheKey(arch, cacheAssets, cacheExtensions);
    // 兼容权威源 Qedium/lean-init-ide 仅基于顶层 assets 计算的 cacheKey（见 #71）。
    const assetsOnly = computeRuntimeCacheKey(arch, cacheAssets, []);
    if (manifest.cacheKey !== expected && manifest.cacheKey !== assetsOnly) {
      fail(
        `cacheKey 与资产不一致：清单 ${String(manifest.cacheKey)}，按实际发布资产重算为 ${expected}（仅顶层 assets 为 ${assetsOnly}）`,
      );
    }
  }

  return errors;
};

const CLI_SPEC: Record<string, FlagSpec> = {
  'allow-missing-local': {
    kind: 'boolean',
    description: '允许 local 资产在磁盘缺失（ENOENT）时跳过本地字节与 SHA-256 校验',
  },
};

const main = async (): Promise<void> => {
  const parsed = parseArgs(process.argv.slice(2), CLI_SPEC);
  expectPositionals(parsed, 0, 'node scripts/verify-manifest.ts [--allow-missing-local]');
  const allowMissingLocal = parsed.flags['allow-missing-local'] === true;

  const raw = await readFile(manifestPath, 'utf8');

  let manifest: { assets: Array<{ bytes: number }>; cacheKey?: string };
  try {
    manifest = JSON.parse(raw) as { assets: Array<{ bytes: number }>; cacheKey?: string };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`无法解析 ${manifestPath}: ${message}`);
    process.exit(1);
  }

  const errors = await validateManifest(manifest, {
    arch: 'wasm32',
    rootDir: root,
    allowMissingLocal,
  });
  if (errors.length > 0) {
    console.error(`资产清单校验失败（${errors.length} 项）：`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }

  const totalBytes = manifest.assets.reduce((sum, asset) => sum + asset.bytes, 0);
  console.log(
    `资产清单校验通过：${manifest.assets.length} 个资产，共 ${(totalBytes / 1024 / 1024).toFixed(2)} MiB，cacheKey=${manifest.cacheKey}`,
  );

  // 同时校验实验性 wasm64 清单结构（允许 assets 为空表示尚未发布）。
  try {
    const w64Raw = await readFile(resolve(root, 'config/lean4-wasm64-runtime.json'), 'utf8');
    const w64 = JSON.parse(w64Raw) as { assets: Array<{ bytes: number }>; cacheKey?: string };
    const w64Errors = await validateManifest(w64, {
      arch: 'wasm64',
      rootDir: root,
      allowMissingLocal,
    });
    if (w64Errors.length > 0) {
      console.error(`wasm64 资产清单校验失败（${w64Errors.length} 项）：`);
      for (const err of w64Errors) console.error(`  - ${err}`);
      process.exit(1);
    }
    const w64Bytes = w64.assets.reduce((sum, asset) => sum + asset.bytes, 0);
    console.log(
      `wasm64 清单校验通过：${w64.assets.length} 个资产，共 ${(w64Bytes / 1024 / 1024).toFixed(2)} MiB，cacheKey=${w64.cacheKey}`,
    );
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code !== 'ENOENT') throw error;
  }
};

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(main);
}
