import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAssetsEnv } from './lib/assets-env.ts';
import { isMainModule } from './lib/entry.ts';
import { assetSources } from './lib/manifest-sources.ts';
import { buildAwsArgs, isS3NotFoundMessage, sha256Hex } from './lib/publish-primitives.ts';
import {
  classifyExistingObject,
  immutableReleasePrefix,
  isPreconditionFailed,
  normalizeReleasePath,
  orderAssetsPointerLast,
  resolveImmutableAssetKey,
  resolveR2BucketForRoute,
  resolveReleaseRoute,
  type ReleaseRoute,
} from './lib/release-paths.ts';
import { resolveUploadConfig } from './lib/upload-config.ts';

/**
 * Publishes the pinned Lean runtime to the Cloudflare R2 bucket.
 *
 * Default mode uses an authenticated Wrangler session (`npx wrangler login`).
 * `--s3` uses the R2 S3-compatible endpoint with a bucket-scoped API token:
 *
 *   R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com \
 *   AWS_PROFILE=lean-r2 \
 *     node scripts/upload-assets.ts --s3
 *
 * The AWS profile supplies AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY; the token
 * should be scoped to this bucket with Object Read & Write only.
 * Every local file is verified against the manifest's byte count and SHA-256
 * before upload. Immutable object keys are versioned as
 * `wasm-lean4/<leanVersion>-<cacheKey>/<name>` (exp/* gets a staging prefix) and
 * are written with `If-None-Match: *`; existing objects with different bytes
 * are rejected instead of being overwritten in place.
 *
 *   npm run upload:assets                 # production, skip unchanged objects
 *   npm run upload:assets -- --dry-run    # print what would happen
 *   npm run upload:assets -- --verify-only
 *   npm run upload:assets -- --local      # local miniflare bucket instead
 *   npm run upload:assets -- --only lean.mjs   # immutable objects are never overwritten
 *   npm run upload:assets -- --s3         # bucket-scoped R2 S3 credentials
 */
interface UploadAssetEntry {
  readonly name: string;
  key: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly local?: string;
  readonly source?: string;
  readonly encoding?: string;
  readonly extension?: boolean;
  readonly extensionId?: string;
}

interface UploadExtensionEntry {
  readonly id: string;
  readonly assets: readonly UploadAssetEntry[];
  readonly depIndexAsset?: UploadAssetEntry;
}

interface UploadManifestData {
  readonly leanVersion?: string;
  readonly cacheKey?: string;
  readonly bucket?: string;
  readonly primary: { readonly label?: string; readonly baseUrl?: string };
  readonly mirror?: {
    readonly label?: string;
    readonly baseUrl?: string;
    readonly prefix?: string;
  };
  readonly fallback?: { readonly label?: string; readonly baseUrl?: string };
  readonly assets: readonly UploadAssetEntry[];
  readonly extensions?: readonly UploadExtensionEntry[];
}

interface RemoteProbeResult {
  readonly etag: string;
  readonly total: number;
  readonly sha256?: string;
  readonly notFound?: boolean;
  readonly error?: string;
}

interface ProbeHeaders {
  readonly status?: number;
  readonly etag: string;
  readonly contentRange: string;
  readonly contentLength: string;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const resolveContained = (baseDir: string, rawPath: string | undefined, label: string): string => {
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

export const resolveAssetSourcePath = (
  asset: { readonly name?: string; readonly local?: string; readonly extension?: boolean },
  {
    root: rootDir,
    outDir,
    extensionDir,
  }: { readonly root: string; readonly outDir: string; readonly extensionDir: string },
): string => {
  if (asset?.local !== undefined) {
    return resolveContained(rootDir, asset.local, 'asset.local');
  }
  return resolveContained(asset?.extension ? extensionDir : outDir, asset?.name, 'asset.name');
};

// 本地凭证文件放在仓库外，避免把 token 写进 git；已存在的环境变量优先。
loadAssetsEnv();

const outDir = path.join(root, 'public', 'wasm-lean4');
const manifest = JSON.parse(
  readFileSync(path.join(root, 'config', 'lean4-runtime.json'), 'utf8'),
) as UploadManifestData;

const args = process.argv.slice(2);
const has = (name: string): boolean => args.includes(name);
export const parseOption = (argv: readonly string[], name: string): string | undefined => {
  const prefix = `${name}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === name) {
      const next = argv[index + 1];
      return next && !next.startsWith('--') ? next : undefined;
    }
  }
  return undefined;
};
export const parseOnlyArgs = (argv: readonly string[]): string[] =>
  argv.reduce<string[]>((list, arg, index) => {
    const next = argv[index + 1];
    if (arg === '--only' && next && !next.startsWith('--')) list.push(next);
    else if (arg.startsWith('--only=')) {
      const value = arg.slice('--only='.length);
      if (value) list.push(value);
    }
    return list;
  }, []);
const option = (name: string): string | undefined => parseOption(args, name);
const only = parseOnlyArgs(args);

const local = has('--local');
const dryRun = has('--dry-run');
const verifyOnly = has('--verify-only');
const forceUpload = has('--force-upload');
const isMain = isMainModule(import.meta.url, process.argv[1]);
const releaseRef = process.env.GITHUB_REF ?? '';
const releaseRoute: ReleaseRoute | null = isMain ? resolveReleaseRoute(releaseRef) : null;
const releasePrefix = isMain
  ? immutableReleasePrefix({
      leanVersion: String(manifest.leanVersion ?? ''),
      cacheKey: String(manifest.cacheKey ?? ''),
      ref: releaseRef,
    })
  : '';
const s3 = has('--s3') || process.env.R2_S3 === '1';
// 扩展包不进入构建期下载目录；默认读 work/extensions，可用 --extensions 覆盖。
const extensionDir =
  option('--extensions') ?? process.env.LEAN_EXTENSION_DIR ?? path.join(root, 'work', 'extensions');
// 空字符串同样视为未设置：GitHub Actions 里缺失的 secret 会变成空串。
const cliProfile = option('--profile');
const cliEndpoint = option('--endpoint');
const cliBucket = option('--bucket');
const {
  profile,
  endpoint,
  bucket: configuredBucket,
} = resolveUploadConfig({
  s3,
  local,
  cli: {
    ...(cliProfile === undefined ? {} : { profile: cliProfile }),
    ...(cliEndpoint === undefined ? {} : { endpoint: cliEndpoint }),
    ...(cliBucket === undefined ? {} : { bucket: cliBucket }),
  },
  env: process.env,
  manifest,
});

export const resolveUploadBucket = ({
  releaseRoute: route,
  configuredBucket: prodBucket,
  env = process.env,
}: {
  readonly releaseRoute: { readonly channel?: string } | null;
  readonly configuredBucket?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): string | undefined => {
  if (route?.channel !== 'staging') return prodBucket;
  const stagingBucket = env.R2_BUCKET_STAGING?.trim() || env.R2_STAGING_BUCKET?.trim();
  return resolveR2BucketForRoute(route as ReleaseRoute, {
    ...(prodBucket === undefined ? {} : { prodBucket }),
    ...(stagingBucket ? { stagingBucket } : {}),
  });
};

const bucket =
  resolveUploadBucket({
    releaseRoute,
    ...(configuredBucket === undefined ? {} : { configuredBucket }),
    env: process.env,
  }) ?? '';
// 主源是站点同源 /cdn/ 网关；探测时补一个可达的站点域名。
const probeOrigin = process.env.LEAN_ASSET_ORIGIN?.trim() || 'https://criticalthinking.de5.net';

const md5 = (data: Uint8Array): string => createHash('md5').update(data).digest('hex');

const run = (command: string, argv: readonly string[], options: SpawnSyncOptions = {}): string => {
  const result = spawnSync(command, argv, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} exited with ${result.status}: ${String(result.stderr ?? '').trim()}`,
    );
  }
  return String(result.stdout ?? '');
};

const wrangler = (argv: readonly string[]): void => {
  const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  run(command, ['-y', 'wrangler', ...argv], { stdio: 'inherit', encoding: undefined });
};

const awsArgs = (argv: readonly string[]): string[] =>
  buildAwsArgs(argv, {
    ...(profile === undefined ? {} : { profile }),
    ...(endpoint === undefined ? {} : { endpoint }),
    region: process.env.AWS_REGION ?? 'auto',
  });

const aws = (argv: readonly string[], options: SpawnSyncOptions = {}): string =>
  run('aws', awsArgs(argv), options);

/** HEAD an object through the S3 API; returns notFound when it does not exist. */
export const headS3 = (
  asset: Pick<UploadAssetEntry, 'key'>,
  {
    bucketName = bucket,
    awsImpl = aws,
  }: {
    readonly bucketName?: string;
    readonly awsImpl?: (argv: readonly string[], options?: SpawnSyncOptions) => string;
  } = {},
): RemoteProbeResult => {
  try {
    const output = awsImpl([
      's3api',
      'head-object',
      '--bucket',
      bucketName,
      '--key',
      asset.key,
      '--output',
      'json',
    ]);
    const meta = JSON.parse(output) as {
      ETag?: unknown;
      ContentLength?: unknown;
      Metadata?: { sha256?: unknown };
    };
    return {
      etag: (typeof meta.ETag === 'string' ? meta.ETag : '')
        .replace(/^"|"$/g, '')
        .replace(/-\d+$/, ''),
      total: Number(meta.ContentLength ?? 0),
      sha256: typeof meta.Metadata?.sha256 === 'string' ? meta.Metadata.sha256 : '',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isS3NotFoundMessage(message)) return { etag: '', total: 0, notFound: true };
    return { etag: '', total: 0, error: message };
  }
};

export const parseProbeTotal = (headers?: Partial<ProbeHeaders>): number => {
  const contentRange = String(headers?.contentRange ?? '').trim();
  if (contentRange) {
    const slash = contentRange.lastIndexOf('/');
    const totalRaw = slash >= 0 ? contentRange.slice(slash + 1).trim() : '';
    if (/^\d+$/.test(totalRaw)) {
      return Number(totalRaw);
    }
  }
  const contentLength = String(headers?.contentLength ?? '').trim();
  if (headers?.status !== 206 && /^\d+$/.test(contentLength)) {
    return Number(contentLength);
  }
  throw new Error(
    `remote probe missing valid total length (content-range=${JSON.stringify(contentRange)}, content-length=${JSON.stringify(contentLength)})`,
  );
};

export const parseCurlProbeHeaders = (output: unknown): ProbeHeaders => {
  const blocks = (typeof output === 'string' ? output : '')
    .trim()
    .split(/\r?\n\r?\n/)
    .filter((block) => /^HTTP\//i.test(block.trim()));
  const lastBlock = blocks[blocks.length - 1] ?? '';
  const lines = lastBlock.split(/\r?\n/);
  const statusMatch = /^HTTP\/\S+\s+(\d{3})/.exec(lines[0]?.trim() ?? '');
  if (!statusMatch?.[1]) {
    throw new Error('curl probe returned no HTTP status line');
  }
  const status = Number(statusMatch[1]);
  if (status !== 200 && status !== 206) {
    throw new Error(`HTTP ${status}`);
  }
  const findHeader = (prefix: string): string =>
    lines
      .find((line) => line.toLowerCase().startsWith(prefix))
      ?.slice(prefix.length)
      .trim() ?? '';
  const headers: ProbeHeaders = {
    etag: findHeader('etag:'),
    contentRange: findHeader('content-range:'),
    contentLength: findHeader('content-length:'),
  };
  if (!headers.contentRange && !headers.contentLength) {
    throw new Error(`HTTP ${status} missing content-range and content-length`);
  }
  if (status === 206 && !/\/\s*\d+\s*$/.test(headers.contentRange)) {
    throw new Error(
      `HTTP 206 missing valid total length in content-range (${JSON.stringify(headers.contentRange)})`,
    );
  }
  return headers;
};

/** Read object metadata through the deployed same-origin /cdn/ gateway. */
export const probeRemote = async (
  asset: UploadAssetEntry,
  attempts = 1,
  {
    manifestData = manifest,
    origin = probeOrigin,
    fetchImpl = fetch,
    runImpl = run,
    sleepImpl = async (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }),
  }: {
    readonly manifestData?: UploadManifestData;
    readonly origin?: string;
    readonly fetchImpl?: typeof fetch;
    readonly runImpl?: (
      command: string,
      argv: readonly string[],
      options?: SpawnSyncOptions,
    ) => string;
    readonly sleepImpl?: (ms: number) => Promise<void>;
  } = {},
): Promise<RemoteProbeResult> => {
  const [primary] = assetSources(manifestData, asset);
  if (!primary) throw new Error(`no primary source for ${asset.name}`);
  const absolute = primary.url.startsWith('/') ? new URL(primary.url, origin).href : primary.url;

  const probeOnce = async (): Promise<ProbeHeaders> => {
    // 每次探测换一个查询参数：避免 Cloudflare 边缘缓存住上传前的 404 或旧 ETag。
    const url = new URL(absolute);
    url.searchParams.set('_', String(Date.now()));
    const target = url.href;

    const readHeaders = async (): Promise<ProbeHeaders> => {
      const response = await fetchImpl(target, { headers: { Range: 'bytes=0-0' } });
      if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`);
      return {
        status: response.status,
        etag: response.headers.get('etag') ?? '',
        contentRange: response.headers.get('content-range') ?? '',
        contentLength: response.headers.get('content-length') ?? '',
      };
    };

    try {
      return await readHeaders();
    } catch {
      // Node fetch does not honor HTTP(S)_PROXY; curl does.
      const output = runImpl('curl', [
        '-sS',
        '-D',
        '-',
        '-o',
        '/dev/null',
        '-H',
        'Range: bytes=0-0',
        target,
      ]);
      return parseCurlProbeHeaders(output);
    }
  };

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const headers = await probeOnce();
      const total = parseProbeTotal(headers);
      const etag = headers.etag.replace(/^"|"$/g, '').replace(/-\d+$/, '');
      return { etag, total };
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await sleepImpl(1500);
      }
    }
  }
  // 404 = 对象确实缺失；其它错误说明网关还没上线或网络不通，不该据此重传。
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  if (/HTTP 404/.test(message)) {
    return { etag: '', total: 0, notFound: true };
  }
  throw lastError;
};

export const isUploadedS3ObjectVerified = (
  asset: Pick<UploadAssetEntry, 'bytes' | 'sha256'>,
  after: Partial<RemoteProbeResult> | null | undefined,
  localMd5: string,
): boolean => {
  if (!after || after.notFound || after.error || after.total !== asset.bytes) return false;
  if (after.sha256) return after.sha256 === asset.sha256;
  return Boolean(localMd5) && after.etag === localMd5;
};

export const handleRemoteProbeError = (
  asset: Pick<UploadAssetEntry, 'key'>,
  remote: Partial<RemoteProbeResult> | null | undefined,
  {
    s3: isS3 = false,
    logger = console,
  }: { readonly s3?: boolean; readonly logger?: Pick<Console, 'error'> } = {},
): boolean => {
  if (!remote?.error) return false;
  // S3 探测失败通常意味着凭据 / bucket / endpoint 配置错误，直接中止；
  // 网关模式下非 404 探测错误同样计入 failures，杜绝“0 uploaded 但退出码 0”的假成功。
  if (isS3) throw new Error(`${asset.key} S3 探测失败：${remote.error}`);
  logger.error(
    `fail   ${asset.key} (网关探测不可用：${remote.error}；可用 LEAN_ASSET_ORIGIN 指定站点域名)`,
  );
  return true;
};

export interface RunUploadCliOptions {
  readonly manifestData?: UploadManifestData;
  readonly rootDir?: string;
  readonly outDirPath?: string;
  readonly extensionDirPath?: string;
  readonly onlyFilters?: readonly string[];
  readonly extensionsOnly?: boolean;
  readonly releasePrefixValue?: string;
  readonly bucketName?: string;
  readonly s3Mode?: boolean;
  readonly localMode?: boolean;
  readonly dryRunMode?: boolean;
  readonly verifyOnlyMode?: boolean;
  readonly forceUploadMode?: boolean;
  readonly headS3Impl?: (asset: Pick<UploadAssetEntry, 'key'>) => RemoteProbeResult;
  readonly probeRemoteImpl?: (
    asset: UploadAssetEntry,
    attempts?: number,
  ) => Promise<RemoteProbeResult>;
  readonly awsImpl?: (argv: readonly string[], options?: SpawnSyncOptions) => string;
  readonly awsArgsImpl?: (argv: readonly string[]) => string[];
  readonly wranglerImpl?: (argv: readonly string[]) => void;
  readonly logger?: Pick<Console, 'log' | 'error'>;
  readonly exitImpl?: (code: number) => void;
}

export const runUploadCli = async ({
  manifestData = manifest,
  rootDir = root,
  outDirPath = outDir,
  extensionDirPath = extensionDir,
  onlyFilters = only,
  extensionsOnly = has('--extensions-only'),
  releasePrefixValue = releasePrefix,
  bucketName = bucket,
  s3Mode = s3,
  localMode: isLocal = local,
  dryRunMode = dryRun,
  verifyOnlyMode = verifyOnly,
  forceUploadMode = forceUpload,
  headS3Impl = headS3,
  probeRemoteImpl = probeRemote,
  awsImpl = aws,
  awsArgsImpl = awsArgs,
  wranglerImpl = wrangler,
  logger = console,
  exitImpl = (code: number) => process.exit(code),
}: RunUploadCliOptions = {}): Promise<{
  uploaded: number;
  skipped: number;
  verified: number;
  failures: number;
  selected: number;
}> => {
  const local = isLocal;
  const assets = orderAssetsPointerLast(
    [
      ...manifestData.assets,
      ...(manifestData.extensions ?? []).flatMap((extension) =>
        [...extension.assets, ...(extension.depIndexAsset ? [extension.depIndexAsset] : [])].map(
          (asset) => ({
            ...asset,
            extension: true,
            extensionId: extension.id,
          }),
        ),
      ),
    ]
      .filter(
        (asset) =>
          onlyFilters.length === 0 ||
          onlyFilters.includes(asset.name) ||
          onlyFilters.includes(asset.key),
      )
      .filter((asset) => !extensionsOnly || asset.extension === true)
      .map((asset) => ({
        ...asset,
        key: resolveImmutableAssetKey({
          key: asset.key,
          name: asset.name,
          ...(asset.extensionId === undefined ? {} : { id: asset.extensionId }),
          prefix: releasePrefixValue,
        }),
      })),
  );
  if (assets.length === 0) {
    throw new Error(`no manifest asset matches --only ${onlyFilters.join(', ')}`);
  }

  let uploaded = 0;
  let skipped = 0;
  let verified = 0;
  let failures = 0;

  for (const asset of assets) {
    const sourcePath = resolveAssetSourcePath(asset, {
      root: rootDir,
      outDir: outDirPath,
      extensionDir: extensionDirPath,
    });
    if (!existsSync(sourcePath)) {
      throw new Error(`missing ${sourcePath}; run "npm run fetch:assets" first`);
    }
    const data = readFileSync(sourcePath);
    const size = statSync(sourcePath).size;
    const digest = sha256Hex(data);
    if (size !== asset.bytes || digest !== asset.sha256) {
      throw new Error(`${asset.name} failed local verification (${size} bytes / ${digest})`);
    }
    const localMd5 = md5(data);
    const relative = path.relative(rootDir, sourcePath);
    const bodyPath = relative.startsWith('..') ? sourcePath : relative.split(path.sep).join('/');

    let remote: RemoteProbeResult | null = null;
    if (s3Mode) {
      remote = headS3Impl(asset);
    } else if (!local) {
      try {
        remote = await probeRemoteImpl(asset);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        remote = { etag: '', total: 0, error: message };
      }
    }
    const remoteState = remote
      ? {
          exists: !remote.notFound,
          notFound: remote.notFound === true,
          bytes: remote.total,
          total: remote.total,
          ...(remote.sha256 === undefined ? {} : { sha256: remote.sha256 }),
          etag: remote.etag,
        }
      : null;
    const decision = classifyExistingObject(remoteState, {
      bytes: asset.bytes,
      sha256: asset.sha256,
      md5: localMd5,
    });

    if (verifyOnlyMode) {
      if (decision === 'skip') {
        skipped += 1;
        logger.log(`ok     ${asset.key} (${s3Mode ? 'S3' : 'R2'} 已一致, ${size} bytes)`);
      } else if (remote?.notFound) {
        failures += 1;
        logger.error(`absent ${asset.key} (${s3Mode ? 'S3' : '网关'}返回 404)`);
      } else {
        failures += 1;
        logger.error(
          `fail   ${asset.key} (探测不可用：${remote?.error ?? 'ETag/长度/sha256 不一致'})`,
        );
      }
      continue;
    }

    if (handleRemoteProbeError(asset, remote, { s3: s3Mode, logger })) {
      failures += 1;
      continue;
    }

    if (decision === 'skip') {
      skipped += 1;
      logger.log(
        `skip   ${asset.key} (${s3Mode ? 'S3' : 'R2'} 已一致, ${size} bytes${forceUploadMode ? '；不可变对象禁止原地覆盖' : ''})`,
      );
      continue;
    }

    if (decision === 'conflict') {
      failures += 1;
      logger.error(
        `fail   ${asset.key} 已存在且字节/哈希不一致，拒绝原地覆盖不可变对象；请更新 cacheKey 后发布`,
      );
      continue;
    }

    if (s3Mode) {
      const checksumSha256 = Buffer.from(digest, 'hex').toString('base64');
      const putArgs = [
        's3api',
        'put-object',
        '--bucket',
        bucketName,
        '--key',
        asset.key,
        '--body',
        bodyPath,
        '--content-type',
        asset.contentType,
        '--cache-control',
        'public,max-age=31536000,immutable',
        '--checksum-sha256',
        checksumSha256,
        '--metadata',
        `sha256=${asset.sha256},bytes=${asset.bytes}`,
        '--if-none-match',
        '*',
      ];

      if (dryRunMode) {
        logger.log(`dry    aws ${awsArgsImpl(putArgs).join(' ')}`);
        continue;
      }

      logger.log(`upload ${asset.key} <- ${bodyPath} (${size} bytes)`);
      try {
        awsImpl(putArgs, { stdio: 'inherit', encoding: undefined });
      } catch (error) {
        if (!isPreconditionFailed(error)) throw error;
        const raced = headS3Impl(asset);
        if (handleRemoteProbeError(asset, raced, { s3: true, logger })) {
          failures += 1;
          continue;
        }
        const racedState = {
          exists: !raced.notFound,
          notFound: raced.notFound === true,
          bytes: raced.total,
          ...(raced.sha256 === undefined ? {} : { sha256: raced.sha256 }),
          etag: raced.etag,
        };
        if (
          classifyExistingObject(racedState, {
            bytes: asset.bytes,
            sha256: asset.sha256,
            md5: localMd5,
          }) === 'skip'
        ) {
          skipped += 1;
          logger.log(`skip   ${asset.key} (并发写入已存在且内容一致)`);
          continue;
        }
        failures += 1;
        logger.error(`fail   ${asset.key} 条件写入冲突（If-None-Match: *）：远端内容不一致`);
        continue;
      }
      uploaded += 1;

      const after = headS3Impl(asset);
      if (!isUploadedS3ObjectVerified(asset, after, localMd5)) {
        failures += 1;
        logger.error(`fail   ${asset.key} 上传完成，但 S3 校验未通过：${JSON.stringify(after)}`);
      } else {
        verified += 1;
        logger.log(`ok     ${asset.key} (S3 ${after.sha256 ? 'sha256' : 'ETag'} 已核对)`);
      }
      continue;
    }

    const putArgs = [
      'r2',
      'object',
      'put',
      `${bucketName}/${asset.key}`,
      '--file',
      bodyPath,
      '--content-type',
      asset.contentType,
      '--cache-control',
      'public,max-age=31536000,immutable',
      local ? '--local' : '--remote',
      ...(local ? ['--force'] : []),
    ];

    if (dryRunMode) {
      logger.log(`dry    npx wrangler ${putArgs.join(' ')}`);
      continue;
    }

    logger.log(`upload ${asset.key} <- ${bodyPath} (${size} bytes)`);
    try {
      wranglerImpl(putArgs);
    } catch (error) {
      if (!local) {
        const raced = await probeRemoteImpl(asset).catch(() => null);
        if (
          raced &&
          classifyExistingObject(
            {
              exists: !raced.notFound,
              ...(raced.notFound === undefined ? {} : { notFound: raced.notFound }),
              bytes: raced.total,
              etag: raced.etag,
            },
            { bytes: asset.bytes, sha256: asset.sha256, md5: localMd5 },
          ) === 'skip'
        ) {
          skipped += 1;
          logger.log(`skip   ${asset.key} (并发写入已存在且内容一致)`);
          continue;
        }
      }
      throw error;
    }
    uploaded += 1;

    if (!local) {
      try {
        const after = await probeRemoteImpl(asset, 4);
        if (after.notFound || after.etag !== localMd5 || after.total !== asset.bytes) {
          failures += 1;
          logger.error(`fail   ${asset.key} 上传完成，但远端校验未通过：${JSON.stringify(after)}`);
        } else {
          verified += 1;
          logger.log(`ok     ${asset.key} (ETag ${after.etag})`);
        }
      } catch (error) {
        failures += 1;
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`fail   ${asset.key} 上传完成，网关尚不可用于校验：${message}`);
      }
    }
  }

  logger.log(
    `\n${s3Mode ? 's3' : local ? 'local' : 'remote'} bucket ${bucketName}: ${uploaded} uploaded, ${skipped} unchanged, ` +
      `${verified} verified, ${failures} failed, ${assets.length} selected.`,
  );
  if (failures > 0) {
    logger.error(`upload-assets: ${failures} 个资产校验未通过`);
    exitImpl(1);
  }
  return { uploaded, skipped, verified, failures, selected: assets.length };
};

if (isMain) {
  await runUploadCli();
}
