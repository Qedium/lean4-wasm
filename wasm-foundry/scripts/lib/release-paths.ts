/**
 * 不可变发布路径、分支路由与防覆盖判定的单一真源。
 *
 * 生产对象键：`wasm-lean4/<leanVersion>-<cacheKey>/<name>`
 * exp/* staging：`wasm-lean4-staging/<branch-slug>/<leanVersion>-<cacheKey>/<name>`
 * 仅 `refs/heads/main` 允许写入生产桶与 ModelScope master；任意其它分支直接拒绝。
 */
import { createHash } from 'node:crypto';

export const RELEASE_KEY_ROOT = 'wasm-lean4';
export const STAGING_KEY_ROOT = 'wasm-lean4-staging';
export const MAIN_REF = 'refs/heads/main';
export const EXP_REF_PREFIX = 'refs/heads/exp/';
export const DEFAULT_MODELSCOPE_REPO = 'HQZMSu/lean4-assets';
export const DEFAULT_STAGING_MODELSCOPE_REPO = 'HQZMSu/lean4-assets-staging';
export const DEFAULT_STAGING_R2_BUCKET = 'lean4-ide-releases-staging';

export type ReleaseChannel = 'production' | 'staging';

export interface ReleaseRoute {
  readonly channel: ReleaseChannel;
  readonly ref: string;
  readonly refSlug: string;
  readonly keyRoot: string;
  readonly branch: string;
}

export interface ReleaseAssetLike {
  name?: string;
  key?: string;
  source?: string;
}

export interface ReleaseExtensionLike {
  id?: string;
  assets?: ReleaseAssetLike[];
  depIndexAsset?: ReleaseAssetLike;
}

export interface ReleaseManifestLike {
  assets?: ReleaseAssetLike[];
  extensions?: ReleaseExtensionLike[];
  mirror?: { label?: string; baseUrl?: string; prefix?: string };
  cacheKey?: string;
  leanVersion?: string;
}

export interface RemoteObjectState {
  readonly exists?: boolean;
  readonly notFound?: boolean;
  readonly bytes?: number;
  readonly total?: number;
  readonly sha256?: string;
  readonly etag?: string;
}

export interface ExpectedObjectState {
  readonly bytes: number;
  readonly sha256: string;
  readonly md5?: string;
}

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const requireSegment = (value: string, label: string): string => {
  const trimmed = value.trim();
  if (!trimmed || !SEGMENT_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`release: ${label} 非法路径段: ${JSON.stringify(value)}`);
  }
  return trimmed;
};

export const isExpReleaseRef = (ref: string): boolean => {
  if (!ref.startsWith(EXP_REF_PREFIX)) return false;
  const branch = ref.slice('refs/heads/'.length);
  const rest = branch.slice('exp/'.length);
  if (!rest || rest === 'exp') return false;
  if (
    /\s|\\|\.\./.test(rest) ||
    rest.startsWith('/') ||
    rest.endsWith('/') ||
    rest.includes('//')
  ) {
    return false;
  }
  return /^[A-Za-z0-9._/-]+$/.test(rest);
};

export const releaseRefSlug = (ref: string): string => {
  if (ref === MAIN_REF) return 'main';
  if (!isExpReleaseRef(ref)) {
    throw new Error(
      `release gate: 拒绝在非受信分支发布 ${ref || '(空)'}；仅允许 ${MAIN_REF} 生产或 ${EXP_REF_PREFIX}* staging`,
    );
  }
  const slug = ref
    .slice('refs/heads/'.length)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(`release gate: 无法从分支推导 staging slug: ${ref}`);
  return slug;
};

/**
 * 解析发布路由。本地脚本未设置 GITHUB_REF 时默认 production（仅本地显式执行），
 * 但任何显式传入的非 main / 非 exp/* ref 一律 fail-closed 抛错。
 */
export const resolveReleaseRoute = (rawRef?: string): ReleaseRoute => {
  const ref = (rawRef ?? '').trim();
  if (!ref) {
    return {
      channel: 'production',
      ref: '',
      refSlug: 'local',
      keyRoot: RELEASE_KEY_ROOT,
      branch: 'master',
    };
  }
  if (ref === MAIN_REF) {
    return {
      channel: 'production',
      ref,
      refSlug: 'main',
      keyRoot: RELEASE_KEY_ROOT,
      branch: 'master',
    };
  }
  if (isExpReleaseRef(ref)) {
    const slug = releaseRefSlug(ref);
    return {
      channel: 'staging',
      ref,
      refSlug: slug,
      keyRoot: `${STAGING_KEY_ROOT}/${slug}`,
      branch: 'staging',
    };
  }
  throw new Error(
    `release gate: 拒绝在非受信分支发布 ${ref}；生产发布仅允许 ${MAIN_REF}，${EXP_REF_PREFIX}* 显式路由至 staging`,
  );
};

export const immutableReleasePrefix = (options: {
  readonly leanVersion: string;
  readonly cacheKey: string;
  readonly ref?: string;
}): string => {
  const leanVersion = requireSegment(options.leanVersion, 'leanVersion');
  const cacheKey = requireSegment(options.cacheKey, 'cacheKey');
  const route = resolveReleaseRoute(options.ref);
  return `${route.keyRoot}/${leanVersion}-${cacheKey}`;
};

export interface NormalizeReleasePathOptions {
  readonly label?: string;
  readonly stripTrailingSlash?: boolean;
  readonly allowEmpty?: boolean;
}

/**
 * 规范化不可变发布相对路径（统一 POSIX `/`、拒绝前导 `/`、空段 `//`、`.` 与 `..`）。
 * 供 `release-paths.ts`、`upload-modelscope.mjs` 与 `verify-live-manifest.ts` 共用，防止多点漂移。
 */
export const normalizeReleasePath = (
  raw: string,
  options: NormalizeReleasePathOptions = {},
): string => {
  const label = options.label ?? 'release path';
  const normalized = raw.trim().replace(/\\/g, '/');
  if (!normalized) {
    if (options.allowEmpty) return '';
    throw new Error(`${label} 不能为空: ${JSON.stringify(raw)}`);
  }
  if (normalized.startsWith('/')) {
    throw new Error(`${label} 不允许以 "/" 开头: ${JSON.stringify(raw)}`);
  }
  const candidate = options.stripTrailingSlash ? normalized.replace(/\/+$/, '') : normalized;
  if (!candidate) {
    if (options.allowEmpty) return '';
    throw new Error(`${label} 不能为空: ${JSON.stringify(raw)}`);
  }
  const segments = candidate.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label} 不允许包含空段、"." 或路径遍历段 "..": ${JSON.stringify(raw)}`);
  }
  return segments.join('/');
};

/** 判断规范化后的路径是否落在 staging 根目录或其子路径下。 */
export const isStagingReleasePath = (canonicalPath: string): boolean =>
  canonicalPath === STAGING_KEY_ROOT || canonicalPath.startsWith(`${STAGING_KEY_ROOT}/`);

/** 从旧版 `wasm-lean4/<version>/...` 或新版前缀中取出相对资产路径。 */
export const releaseRelativePath = (key: string, fallbackName?: string): string => {
  const clean = normalizeReleasePath(key, {
    label: 'release: asset.key',
    stripTrailingSlash: true,
    allowEmpty: true,
  });
  if (clean) {
    const parts = clean.split('/');
    const rootIndex = parts.findIndex(
      (part) => part === RELEASE_KEY_ROOT || part === STAGING_KEY_ROOT,
    );
    if (rootIndex >= 0) {
      const skip = parts[rootIndex] === STAGING_KEY_ROOT ? rootIndex + 3 : rootIndex + 2;
      const nested = parts.slice(skip).join('/');
      if (nested) return nested;
    }
    const extensionIndex = clean.indexOf('/extensions/');
    if (extensionIndex >= 0) return clean.slice(extensionIndex + 1);
  }
  if (fallbackName && fallbackName.trim()) {
    return normalizeReleasePath(fallbackName, {
      label: 'release: asset.name',
      stripTrailingSlash: true,
    });
  }
  return clean;
};

export const resolveImmutableAssetKey = (asset: {
  readonly key?: string;
  readonly name?: string;
  readonly id?: string;
  readonly prefix: string;
}): string => {
  const prefix = normalizeReleasePath(asset.prefix, {
    label: 'release: immutable prefix',
    stripTrailingSlash: true,
  });
  let relative: string;
  if (asset.key && asset.key.trim()) {
    relative = releaseRelativePath(asset.key, asset.name);
  } else if (asset.id && asset.name) {
    relative = `extensions/${asset.id}/${asset.name}`;
  } else if (asset.name) {
    relative = asset.name;
  } else {
    throw new Error('release: 资产缺少 key 与 name');
  }
  const safeRelative = normalizeReleasePath(relative, { label: 'release: 非法相对资产路径' });
  return `${prefix}/${safeRelative}`;
};

/** 将清单中全部资产 key 与 mirror.prefix 统一改写为不可变前缀（就地修改并返回）。 */
export const applyImmutableManifestKeys = <T extends ReleaseManifestLike>(
  manifest: T,
  prefix: string,
): T => {
  const normalized = normalizeReleasePath(prefix, {
    label: 'release: immutable prefix',
    stripTrailingSlash: true,
  });
  for (const asset of manifest.assets ?? []) {
    asset.key = resolveImmutableAssetKey({
      ...(asset.key === undefined ? {} : { key: asset.key }),
      ...(asset.name === undefined ? {} : { name: asset.name }),
      prefix: normalized,
    });
  }
  for (const extension of manifest.extensions ?? []) {
    for (const asset of extension.assets ?? []) {
      asset.key = resolveImmutableAssetKey({
        ...(asset.key === undefined ? {} : { key: asset.key }),
        ...(asset.name === undefined ? {} : { name: asset.name }),
        ...(extension.id === undefined ? {} : { id: extension.id }),
        prefix: normalized,
      });
    }
    if (extension.depIndexAsset) {
      const asset = extension.depIndexAsset;
      asset.key = resolveImmutableAssetKey({
        ...(asset.key === undefined ? {} : { key: asset.key }),
        ...(asset.name === undefined ? {} : { name: asset.name }),
        ...(extension.id === undefined ? {} : { id: extension.id }),
        prefix: normalized,
      });
    }
  }
  manifest.mirror = { ...(manifest.mirror ?? {}), prefix: normalized };
  return manifest;
};

export const deriveLeanVersionFromManifest = (
  manifest: ReleaseManifestLike & { readonly runtime?: string },
): string | undefined => {
  if (typeof manifest.leanVersion === 'string' && manifest.leanVersion.trim()) {
    return manifest.leanVersion.trim();
  }
  const runtimeMatch = /(\d+\.\d+\.\d+)/.exec(manifest.runtime ?? '');
  if (runtimeMatch?.[1]) return runtimeMatch[1];
  const keys: Array<string | undefined> = [
    ...(manifest.assets ?? []).map((asset) => asset.key),
    ...(manifest.extensions ?? []).flatMap((extension) => [
      ...(extension.assets ?? []).map((asset) => asset.key),
      extension.depIndexAsset?.key,
    ]),
  ];
  for (const key of keys) {
    if (!key) continue;
    const parts = key.split('/');
    const rootIndex = parts.findIndex(
      (part) => part === RELEASE_KEY_ROOT || part === STAGING_KEY_ROOT,
    );
    if (rootIndex < 0) continue;
    const dirIndex = parts[rootIndex] === STAGING_KEY_ROOT ? rootIndex + 2 : rootIndex + 1;
    const match = /^(\d+\.\d+\.\d+)/.exec(parts[dirIndex] ?? '');
    if (match?.[1]) return match[1];
  }
  return undefined;
};

export const isPointerReleaseAsset = (name: string): boolean => {
  const normalized = name.trim().toLowerCase();
  return (
    /(?:^|[.-])index\.json(?:\.zst)?$/.test(normalized) ||
    normalized.includes('manifest') ||
    normalized === 'sha256sums'
  );
};

/** 让数据分片先上传，manifest / index / SHA256SUMS 最后上传（原子指针切换）。 */
export const orderAssetsPointerLast = <T extends { readonly name: string }>(
  assets: readonly T[],
): T[] => {
  const payload: T[] = [];
  const pointers: T[] = [];
  for (const asset of assets) {
    if (isPointerReleaseAsset(asset.name)) pointers.push(asset);
    else payload.push(asset);
  }
  return [...payload, ...pointers];
};

/** 不可变对象写入判定：缺失才上传，字节/哈希一致可幂等跳过，不一致必须拒绝覆盖。 */
export const classifyExistingObject = (
  remote: RemoteObjectState | null | undefined,
  expected: ExpectedObjectState,
): 'upload' | 'skip' | 'conflict' => {
  if (!remote || remote.notFound === true || remote.exists === false) return 'upload';
  const bytes = remote.bytes ?? remote.total;
  const remoteSha = (remote.sha256 ?? '').trim().toLowerCase();
  const remoteEtag = (remote.etag ?? '')
    .trim()
    .toLowerCase()
    .replace(/^"|"$/g, '')
    .replace(/-\d+$/, '');
  const expectedSha = expected.sha256.trim().toLowerCase();
  const expectedMd5 = (expected.md5 ?? '').trim().toLowerCase();
  if (bytes !== expected.bytes) return 'conflict';
  if (remoteSha && remoteSha === expectedSha) return 'skip';
  if (expectedMd5 && remoteEtag && remoteEtag === expectedMd5) return 'skip';
  return 'conflict';
};

const extractCliErrorText = (error: unknown): string => {
  const err = error as { stderr?: unknown; message?: unknown } | null | undefined;
  const stderr =
    typeof err?.stderr === 'string'
      ? err.stderr
      : Buffer.isBuffer(err?.stderr)
        ? err.stderr.toString('utf8')
        : '';
  const fallback =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error == null
          ? ''
          : (JSON.stringify(error) ?? '');
  const raw = stderr.trim() || fallback;
  return raw.replace(/^Command failed:.*(?:\r?\n|$)/i, '');
};

export const isPreconditionFailed = (error: unknown): boolean => {
  const text = extractCliErrorText(error);
  if (/(?:^|\D)5\d\d(?:\D|$)/.test(text)) return false;
  return /(?:^\s*412\s*$|\(\s*412\s*\)|\b(?:HTTP|status)\s*:?\s*412\b|\bPreconditionFailed\b|\bPrecondition\s+Failed\b|\bConditionalRequestConflict\b|At least one of the pre-conditions you specified did not hold)/i.test(
    text,
  );
};

export const isS3NotFoundError = (error: unknown): boolean => {
  const text = extractCliErrorText(error);
  if (/(?:^|\D)5\d\d(?:\D|$)/.test(text)) return false;
  return (
    /\(\s*404\s*\)/.test(text) ||
    /\b(?:HTTP|status)\s*:?\s*404\b/i.test(text) ||
    /\bNoSuchKey\b/i.test(text) ||
    /(?:An error occurred|HeadObject|GetObject|404)[^\n]*\bNot Found\b/i.test(text)
  );
};

export const parseLfsPointerSha256 = (text: string): string | undefined =>
  /oid sha256:([0-9a-f]{64})/i.exec(text)?.[1]?.toLowerCase();

export const classifyExistingReleaseFile = (
  existing: { readonly bytes?: Uint8Array; readonly pointerText?: string } | null | undefined,
  expected: ExpectedObjectState,
): 'upload' | 'skip' | 'conflict' => {
  if (!existing) return 'upload';
  if (existing.pointerText !== undefined) {
    const oid = parseLfsPointerSha256(existing.pointerText);
    if (!oid) return 'conflict';
    return oid === expected.sha256.toLowerCase() ? 'skip' : 'conflict';
  }
  if (!existing.bytes) return 'conflict';
  if (existing.bytes.byteLength !== expected.bytes) return 'conflict';
  const digest = createHash('sha256').update(existing.bytes).digest('hex');
  return digest === expected.sha256.toLowerCase() ? 'skip' : 'conflict';
};

const WASM64_RELEASE_TOKEN_RE = /(?:^|-)w(?:asm)?64(?:-|$)/i;
const WASM32_RELEASE_TOKEN_RE = /-z[0-9a-f]+$/i;

const classifyReleaseDirLane = (name: string): 'wasm64' | 'mathlib' | 'wasm32' | 'other' => {
  const lower = name.toLowerCase();
  if (WASM64_RELEASE_TOKEN_RE.test(lower)) return 'wasm64';
  if (lower.includes('-mathlib')) return 'mathlib';
  if (WASM32_RELEASE_TOKEN_RE.test(lower)) return 'wasm32';
  return 'other';
};

/** 保留 current + 至少 1 个同架构/同产物族历史版本作为回滚窗口，其余旧版本才允许清理。 */
export const selectPrunableReleaseDirs = (
  existingNames: readonly string[],
  currentName: string,
  keepPrevious = 1,
): string[] => {
  const keep = Math.max(0, Math.floor(keepPrevious));
  let pool = existingNames.filter((name) => name !== currentName);
  if (currentName !== '') {
    const lane = classifyReleaseDirLane(currentName);
    if (lane === 'other') return [];
    pool = pool.filter((name) => classifyReleaseDirLane(name) === lane);
  }
  const others = [...new Set(pool)].sort().reverse();
  const retained = new Set(others.slice(0, keep));
  return others.filter((name) => !retained.has(name));
};

export const resolveR2BucketForRoute = (
  route: ReleaseRoute,
  options: { readonly prodBucket?: string; readonly stagingBucket?: string },
): string => {
  if (route.channel === 'production') {
    const bucket = (options.prodBucket ?? '').trim();
    if (!bucket) throw new Error('release: 生产 R2 bucket 不能为空');
    return bucket;
  }
  const staging = (options.stagingBucket ?? '').trim();
  return staging || DEFAULT_STAGING_R2_BUCKET;
};

export const resolveModelScopeRepoForRoute = (
  route: ReleaseRoute,
  options: { readonly prodRepo?: string; readonly stagingRepo?: string } = {},
): string => {
  if (route.channel === 'production') {
    return (options.prodRepo ?? '').trim() || DEFAULT_MODELSCOPE_REPO;
  }
  return (options.stagingRepo ?? '').trim() || DEFAULT_STAGING_MODELSCOPE_REPO;
};
