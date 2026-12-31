import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, zstdCompressSync, constants as zlibConstants } from 'node:zlib';
import { isMainModule } from './lib/entry.ts';
import {
  assetSources,
  composeUrl,
  type AssetSourceEntry,
  type AssetSourceManifest,
} from './lib/manifest-sources.ts';
import { sha256Hex } from './lib/publish-primitives.ts';
import { normalizeReleasePath } from './lib/release-paths.ts';

/**
 * Downloads the pinned Lean 4.35.0 Init runtime used by @wasm-idle/lsp.
 *
 * The manifest in config/lean4-runtime.json is shared with the Service Worker and
 * Pages Functions: the primary source is the same-origin /cdn/ gateway; the
 * fallback baseUrl points at the GitHub Release and is used here (Node) for
 * upstream artifacts. Upstream artifacts use `.gz` names while the runtime expects
 * `.gz.bin`. Every file is verified against its pinned byte count and SHA-256.
 *
 * Node cannot fetch a relative /cdn/ URL without an origin. Set LEAN_ASSET_ORIGIN
 * (e.g. https://criticalthinking.de5.net) to use the deployed gateway during builds;
 * otherwise the build goes straight to the GitHub Release assets.
 * LEAN_ASSET_BASE_URL overrides the primary source entirely.
 */
export interface FetchAssetEntry extends AssetSourceEntry {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly local?: string;
  readonly upstream?: string;
  readonly upstreamBytes?: number;
  readonly upstreamSha256?: string;
  readonly uncompressedBytes?: number;
  readonly uncompressedSha256?: string;
}

export interface FetchManifestData extends AssetSourceManifest {
  readonly assets: readonly FetchAssetEntry[];
  readonly extensions?: readonly {
    readonly id?: string;
    readonly assets: readonly FetchAssetEntry[];
  }[];
}

export interface FetchWithRetryDeps {
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly logger?: Pick<Console, 'warn'>;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'public', 'wasm-lean4');

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const resolvePrimaryOverride = (
  manifestData: Pick<AssetSourceManifest, 'primary'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined => {
  const assetOrigin = env.LEAN_ASSET_ORIGIN?.trim();
  const primaryBaseUrl = manifestData.primary.baseUrl ?? '';
  return (
    env.LEAN_ASSET_BASE_URL?.trim() ||
    (assetOrigin && primaryBaseUrl.startsWith('/')
      ? new URL(primaryBaseUrl, assetOrigin).href
      : undefined)
  );
};

/**
 * 扩展包默认不进构建目录：线上由编辑器按需从 R2 拉取。
 * 浏览器 E2E 需要真实编译 Std / Batteries 课程，CI 里用 LEAN_FETCH_EXTENSIONS=1 临时放进
 * public/wasm-lean4，让本地网关能像生产 /cdn 一样提供分片；这些文件只进 CI 工件，不参与部署。
 */
export const resolveAssetList = <T>(
  manifestData: {
    readonly assets: readonly T[];
    readonly extensions?: readonly { readonly assets: readonly T[] }[];
  },
  { includeExtensions = false }: { readonly includeExtensions?: boolean } = {},
): T[] => {
  const extensionAssets = includeExtensions
    ? (manifestData.extensions ?? []).flatMap((extension) => extension.assets)
    : [];
  return [...manifestData.assets, ...extensionAssets];
};

/**
 * GitHub Release / 镜像在大规模并发下偶发连接重置或 5xx；
 * 单个源内重试，避免一次抖动就让整个构建失败。
 */
export const fetchWithRetry = async (
  url: string,
  init: RequestInit | undefined,
  attempts = 3,
  { fetchImpl = fetch, sleepImpl = sleep, logger = console }: FetchWithRetryDeps = {},
): Promise<Response> => {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, init);
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`HTTP ${response.status}`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`warn   ${url} 第 ${attempt}/${attempts} 次请求失败：${message}，重试`);
        await sleepImpl(attempt * 1000);
      }
    }
  }
  throw lastError;
};

export const isValidAssetFile = (
  file: string,
  asset: Pick<FetchAssetEntry, 'bytes' | 'sha256'>,
): boolean => {
  if (!existsSync(file)) return false;
  if (statSync(file).size !== asset.bytes) return false;
  return sha256Hex(readFileSync(file)) === asset.sha256;
};

export const verifyAssetBytes = (
  asset: Pick<FetchAssetEntry, 'name' | 'bytes' | 'sha256'>,
  data: Uint8Array,
): void => {
  const actualSha = sha256Hex(data);
  if (data.length !== asset.bytes || actualSha !== asset.sha256) {
    throw new Error(
      `${asset.name} verification failed: ${data.length} bytes / ${actualSha}; ` +
        `expected ${asset.bytes} / ${asset.sha256}`,
    );
  }
};

/**
 * zstd 资产的原始字节仍在上游 GitHub Release（gzip）。下载后按清单校验上游 gzip，
 * 再解压、以 level 19 重新压缩，最后用交付哈希复核。这样 CI 不需要预上传 R2。
 */
const fetchUpstream = async (
  manifest: FetchManifestData,
  asset: FetchAssetEntry,
): Promise<Buffer> => {
  if (!asset.upstream || !asset.upstreamBytes || !asset.upstreamSha256) {
    throw new Error(`${asset.name} 缺少 upstream 字段，无法生成 zstd 资产`);
  }
  const fallbackBaseUrl = manifest.fallback?.baseUrl;
  if (!fallbackBaseUrl) {
    throw new Error(`${asset.name} 缺少 fallback.baseUrl，无法拉取上游 gzip`);
  }
  const url = composeUrl(fallbackBaseUrl, asset.upstream);
  const response = await fetchWithRetry(url, {
    headers: { 'Accept-Encoding': 'identity' },
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`upstream HTTP ${response.status}: ${url}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length !== asset.upstreamBytes || sha256Hex(data) !== asset.upstreamSha256) {
    throw new Error(`${asset.name} 上游 gzip 校验失败`);
  }
  return data;
};

export const toZstd = (
  asset: Pick<
    FetchAssetEntry,
    'name' | 'bytes' | 'sha256' | 'uncompressedBytes' | 'uncompressedSha256'
  >,
  upstream: Uint8Array,
): Buffer => {
  const raw = gunzipSync(upstream);
  const data = zstdCompressSync(raw, {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 },
  });
  if (raw.length !== asset.uncompressedBytes || sha256Hex(raw) !== asset.uncompressedSha256) {
    throw new Error(`${asset.name} 解压后的字节数或 SHA-256 与清单不一致`);
  }
  verifyAssetBytes(asset, data);
  return data;
};

const fetchFromSources = async (
  manifest: FetchManifestData,
  asset: FetchAssetEntry,
  primaryOverride: string | undefined,
): Promise<{ data: Buffer; label: string }> => {
  let lastError: unknown;
  // 构建期把魔搭镜像也纳入回退：GitHub Release 偶发抖动时仍能完成下载。
  const candidates = assetSources(manifest, asset, primaryOverride, {
    includeMirror: true,
  }).filter((source) => /^https?:\/\//i.test(source.url));
  if (candidates.length === 0) {
    throw new Error(`no fetchable absolute source for ${asset.name}; set LEAN_ASSET_ORIGIN`);
  }
  for (const source of candidates) {
    try {
      const response = await fetchWithRetry(source.url, {
        headers: { 'Accept-Encoding': 'identity' },
        redirect: 'follow',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = Buffer.from(await response.arrayBuffer());
      verifyAssetBytes(asset, data);
      return { data, label: source.label };
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`warn   ${asset.name} <- ${source.label}: ${message}`);
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`all sources failed for ${asset.name}: ${message}`);
};

/**
 * 构建期在 Node 下额外尝试拉取 GitHub Release 中已预压好的同名 zstd 分片，
 * 避免直接回退 130MB gzip 现场重压缩；失败时记录告警并返回 null。
 */
const fetchPrecompressedFallback = async (
  manifest: FetchManifestData,
  asset: FetchAssetEntry,
): Promise<{ data: Buffer; label: string } | null> => {
  if (!manifest.fallback?.baseUrl || !asset.name) return null;
  const fallbackLabel = manifest.fallback.label ?? 'fallback';
  try {
    const url = composeUrl(manifest.fallback.baseUrl, asset.name);
    const response = await fetchWithRetry(url, {
      headers: { 'Accept-Encoding': 'identity' },
      redirect: 'follow',
    });
    if (!response.ok) {
      console.warn(
        `warn   ${asset.name} <- ${fallbackLabel} (precompressed): HTTP ${response.status}`,
      );
      return null;
    }
    const data = Buffer.from(await response.arrayBuffer());
    verifyAssetBytes(asset, data);
    return { data, label: fallbackLabel };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`warn   ${asset.name} <- ${fallbackLabel} (precompressed): ${message}`);
    return null;
  }
};

const resolveContainedPath = (
  baseDir: string,
  rawPath: string | undefined,
  label: string,
): string => {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error(`${label} 不能为空`);
  }
  const safeRel = normalizeReleasePath(rawPath, { label });
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, safeRel);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (
    !rel ||
    rel === '..' ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    path.isAbsolute(rel)
  ) {
    throw new Error(`${label} 路径越界，必须位于允许目录内: ${JSON.stringify(rawPath)}`);
  }
  return resolvedTarget;
};

export const resolveFetchTargetPath = (
  targetOutDir: string,
  assetName: string | undefined,
): string => {
  if (typeof assetName !== 'string' || assetName.trim() === '') {
    throw new Error('asset.name 不能为空');
  }
  const safeRel = normalizeReleasePath(assetName, { label: 'asset.name' });
  if (safeRel.includes('/')) {
    throw new Error(`asset.name 必须是单层文件名，不允许包含子目录: ${JSON.stringify(assetName)}`);
  }
  return resolveContainedPath(targetOutDir, safeRel, 'asset.name');
};

export const resolveLocalAssetPath = (rootDir: string, localPath: string | undefined): string =>
  resolveContainedPath(rootDir, localPath, 'asset.local');

const runCli = async (): Promise<void> => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'config', 'lean4-runtime.json'), 'utf8'),
  ) as FetchManifestData;
  const primaryOverride = resolvePrimaryOverride(manifest, process.env);

  mkdirSync(outDir, { recursive: true });

  let downloaded = 0;
  let reused = 0;

  const assetsToPrepare = resolveAssetList(manifest, {
    includeExtensions: process.env.LEAN_FETCH_EXTENSIONS === '1',
  });

  for (const asset of assetsToPrepare) {
    const target = resolveFetchTargetPath(outDir, asset.name);
    if (isValidAssetFile(target, asset)) {
      reused += 1;
      console.log(`reuse  ${asset.name}`);
      continue;
    }

    let data: Buffer;
    let label = 'local';
    const localPath = asset.local ? resolveLocalAssetPath(root, asset.local) : null;
    if (localPath && existsSync(localPath)) {
      data = readFileSync(localPath);
      verifyAssetBytes(asset, data);
    } else if (asset.encoding === 'zstd') {
      // 优先尝试镜像/主源直接拉取已压缩分片，或者同时把 GitHub Release 的预压缩同名文件作为 Node 构建期直连源，
      // 只有直接拉取未命中时，才回退到上游 gzip 现场转压。
      try {
        ({ data, label } = await fetchFromSources(manifest, asset, primaryOverride));
      } catch (directError) {
        const precompressed = await fetchPrecompressedFallback(manifest, asset);
        if (precompressed) {
          ({ data, label } = precompressed);
        } else {
          if (!asset.upstream || !asset.upstreamBytes || !asset.upstreamSha256) {
            throw directError;
          }
          const message = directError instanceof Error ? directError.message : String(directError);
          console.warn(`warn   ${asset.name} 预压缩直连未命中（${message}），回退上游 gzip 转压`);
          data = toZstd(asset, await fetchUpstream(manifest, asset));
          label = 'upstream gzip -> zstd';
        }
      }
    } else {
      ({ data, label } = await fetchFromSources(manifest, asset, primaryOverride));
    }

    writeFileSync(target, data);
    downloaded += 1;
    console.log(`ok     ${asset.name} <- ${label}`);
  }

  const primary = primaryOverride ?? manifest.primary.baseUrl ?? '';
  console.log(
    `\nLean Init runtime ready: ${downloaded} downloaded, ${reused} reused, ${assetsToPrepare.length} total.` +
      `\nprimary: ${manifest.primary.label ?? ''} (${primary}); fallback: ${manifest.fallback?.label ?? ''}`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) {
  await runCli();
}
