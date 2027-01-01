#!/usr/bin/env node
/**
 * 将已构建的 mathlib-full / mathlib-core-tactics GitHub Actions Artifact 幂等发布到 Cloudflare R2，
 * 并输出可直接合并进 lean-init-ide `config/lean4-wasm64-runtime.json` 的 `extensions[]` 片段（含 `depIndexAsset`）。
 */
import {
  CliError,
  expectPositionals,
  optionalString,
  parseArgs as parseCliFlags,
  type FlagSpec,
} from '../lib/cli.ts';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeRuntimeCacheKey } from '../lib/cache-key.ts';
import {
  buildAwsArgs,
  buildModelScopeCredentialHelper,
  ensureLfsGitattributes,
  isS3NotFoundMessage,
  sha256File,
  withExponentialBackoff,
  type AwsExecutor,
  type CommandExecutor,
  type RetryOptions,
} from '../lib/publish-primitives.ts';
import {
  classifyExistingObject,
  classifyExistingReleaseFile,
  immutableReleasePrefix,
  isPreconditionFailed,
  normalizeReleasePath,
  orderAssetsPointerLast,
  resolveImmutableAssetKey,
  resolveModelScopeRepoForRoute,
  resolveR2BucketForRoute,
  resolveReleaseRoute,
} from '../lib/release-paths.ts';

const resolveContainedFile = (
  baseDir: string,
  rawPath: string,
  label: string,
  stripTrailingSlash = false,
): string => {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error(`${label} 路径非法: ${JSON.stringify(rawPath)}`);
  }
  const canonical = normalizeReleasePath(rawPath, { label, stripTrailingSlash });
  const root = path.resolve(baseDir);
  const target = path.resolve(root, canonical);
  const rel = path.relative(root, target);
  if (
    !rel ||
    rel === '..' ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    path.isAbsolute(rel)
  ) {
    throw new Error(`${label} 越界访问目标目录: ${rawPath}`);
  }
  return target;
};

export { withExponentialBackoff };
export type { RetryOptions };

export type ExtensionAssetEntry = {
  readonly name: string;
  readonly key: string;
  readonly source?: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly encoding?: 'zstd' | 'gzip';
  readonly uncompressedBytes?: number;
  readonly uncompressedSha256?: string;
};

export type ExtensionManifestEntry = {
  readonly id: string;
  readonly label: string;
  readonly mode?: 'eager' | 'on-demand';
  readonly requires: readonly string[];
  readonly depIndexAsset?: ExtensionAssetEntry;
  readonly assets: readonly ExtensionAssetEntry[];
};

export type UploadEntry = {
  readonly name: string;
  readonly filePath: string;
  readonly key: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly contentType: string;
};

export type PublishTarget = 'both' | 'r2' | 'modelscope';

export type PublishPlan = {
  readonly extension: ExtensionManifestEntry;
  readonly uploadEntries: readonly UploadEntry[];
  readonly keyPrefix: string;
  readonly releaseCacheKey: string;
};

const deriveKeyPrefix = (assets: readonly ExtensionAssetEntry[]): string => {
  const firstKey = assets[0]?.key ?? '';
  const slash = firstKey.lastIndexOf('/');
  if (slash <= 0) {
    throw new Error(`无法从资产 key 推断目录前缀: ${firstKey}`);
  }
  return firstKey.slice(0, slash);
};

const deriveLeanVersionFromKeys = (assets: readonly ExtensionAssetEntry[]): string => {
  for (const asset of assets) {
    const parts = (asset.key ?? '').split('/');
    const rootIndex = parts.findIndex(
      (part) => part === 'wasm-lean4' || part === 'wasm-lean4-staging',
    );
    if (rootIndex < 0) continue;
    const dirIndex = parts[rootIndex] === 'wasm-lean4-staging' ? rootIndex + 2 : rootIndex + 1;
    const match = /^(\d+\.\d+\.\d+)/.exec(parts[dirIndex] ?? '');
    if (match?.[1]) return match[1];
  }
  throw new Error('无法从扩展资产 key 推断 Lean 版本（需要 wasm-lean4/<version>/... 前缀）');
};

/** 魔搭镜像按 wasm64 扁平前缀存放（如 wasm-lean4/4.36.0-wasm64/<asset.name>），自动剥离 /extensions 或 /extensions/<id>。 */
export const deriveModelScopePrefix = (assets: readonly ExtensionAssetEntry[]): string =>
  deriveKeyPrefix(assets).replace(/\/extensions(?:\/[^/]+)?$/, '');

/** 校验 artifact 解压目录内的 extensions.json 与可选 ondemand 依赖索引，生成 R2 上传计划与清单片段。 */
export const buildPublishPlan = (options: {
  readonly artifactDir: string;
  readonly mode?: 'eager' | 'on-demand';
  readonly leanVersion?: string;
  readonly ref?: string;
  readonly cacheKey?: string;
}): PublishPlan => {
  const packDir = path.join(options.artifactDir, 'pack');
  const extensionsPath = path.join(packDir, 'extensions.json');
  if (!existsSync(extensionsPath)) {
    throw new Error(
      `缺少 ${extensionsPath}（请确认传入的是 mathlib-full 或 mathlib-core-tactics 解压目录）`,
    );
  }
  const parsed = JSON.parse(readFileSync(extensionsPath, 'utf8')) as ExtensionManifestEntry[];
  const base = parsed[0];
  const rawAssets: unknown = base?.assets;
  if (!base || !Array.isArray(rawAssets) || rawAssets.length === 0) {
    throw new Error(`${extensionsPath} 不包含有效的扩展条目`);
  }

  const uploadEntries: UploadEntry[] = [];
  for (const asset of base.assets) {
    const safeName = normalizeReleasePath(asset.name, { label: 'asset.name' });
    const fileName = asset.source ?? safeName;
    const filePath = resolveContainedFile(packDir, fileName, 'asset.source');
    if (!existsSync(filePath)) {
      throw new Error(`缺失扩展资产文件: ${filePath}`);
    }
    const stat = statSync(filePath);
    if (stat.size !== asset.bytes) {
      throw new Error(`${asset.name} 字节数不符: ${stat.size} != ${asset.bytes}`);
    }
    const verified = sha256File(filePath);
    if (verified.sha256 !== asset.sha256) {
      throw new Error(`${asset.name} SHA-256 校验失败`);
    }
    uploadEntries.push({
      name: asset.name,
      filePath,
      key: asset.key,
      bytes: asset.bytes,
      sha256: asset.sha256,
      contentType: asset.contentType,
    });
  }

  let depIndexAsset: ExtensionAssetEntry | undefined;
  const ondemandZst = path.join(options.artifactDir, 'ondemand', 'mathlib-ondemand-index.json.zst');
  const ondemandRaw = path.join(options.artifactDir, 'ondemand', 'mathlib-ondemand-index.json');
  if (existsSync(ondemandZst) && existsSync(ondemandRaw)) {
    const zstInfo = sha256File(ondemandZst);
    const rawInfo = sha256File(ondemandRaw);
    const keyPrefix = deriveKeyPrefix(base.assets);
    const name = 'mathlib-ondemand-index.json.zst';
    depIndexAsset = {
      name,
      key: `${keyPrefix}/${name}`,
      bytes: zstInfo.bytes,
      sha256: zstInfo.sha256,
      contentType: 'application/octet-stream',
      encoding: 'zstd',
      uncompressedBytes: rawInfo.bytes,
      uncompressedSha256: rawInfo.sha256,
    };
    uploadEntries.push({
      name: depIndexAsset.name,
      filePath: ondemandZst,
      key: depIndexAsset.key,
      bytes: depIndexAsset.bytes,
      sha256: depIndexAsset.sha256,
      contentType: depIndexAsset.contentType,
    });
  }

  const resolvedMode = options.mode ?? (depIndexAsset ? 'on-demand' : 'eager');
  const leanVersion = options.leanVersion ?? deriveLeanVersionFromKeys(base.assets);
  const releaseCacheKey = options.cacheKey ?? computeRuntimeCacheKey('wasm64', uploadEntries);
  const keyPrefix = immutableReleasePrefix({
    leanVersion,
    cacheKey: releaseCacheKey,
    ref: options.ref ?? '',
  });
  const rewrite = (entry: { readonly name: string; readonly key: string }): string =>
    resolveImmutableAssetKey({
      key: entry.key,
      name: entry.name,
      id: base.id,
      prefix: keyPrefix,
    });

  const rewrittenEntries = orderAssetsPointerLast(
    uploadEntries.map((entry) => ({ ...entry, key: rewrite(entry) })),
  );
  const extension: ExtensionManifestEntry = {
    id: base.id,
    label: base.label,
    mode: resolvedMode,
    requires: base.requires,
    ...(depIndexAsset ? { depIndexAsset: { ...depIndexAsset, key: rewrite(depIndexAsset) } } : {}),
    assets: base.assets.map((asset) => {
      const { source: _source, ...clean } = asset;
      void _source;
      return { ...clean, key: rewrite(asset) };
    }),
  };

  return { extension, uploadEntries: rewrittenEntries, keyPrefix, releaseCacheKey };
};

const defaultAwsExecutor: AwsExecutor = (args) =>
  execFileSync('aws', [...args], { encoding: 'utf8' });

export { isS3NotFoundMessage };

/** 幂等上传资产到 R2（远端 ContentLength + Metadata.sha256 均命中时跳过）。 */
export const uploadPlanToR2 = (options: {
  readonly entries: readonly UploadEntry[];
  readonly bucket: string;
  readonly endpoint: string;
  readonly dryRun?: boolean;
  readonly execAws?: AwsExecutor;
  readonly log?: (line: string) => void;
  readonly retry?: RetryOptions;
  readonly ref?: string;
}): { readonly uploaded: number; readonly skipped: number } => {
  const execAws = options.execAws ?? defaultAwsExecutor;
  const log = options.log ?? ((line: string) => console.log(line));
  const retry = options.retry ?? {};
  const route = resolveReleaseRoute(options.ref ?? '');
  let uploaded = 0;
  let skipped = 0;

  const headObject = (key: string) =>
    withExponentialBackoff(
      `S3 head-object ${key}`,
      () => {
        try {
          const headRaw = execAws(
            buildAwsArgs(
              [
                's3api',
                'head-object',
                '--bucket',
                options.bucket,
                '--key',
                key,
                '--output',
                'json',
              ],
              { endpoint: options.endpoint },
            ),
          );
          return JSON.parse(headRaw) as {
            ContentLength?: number;
            ETag?: string;
            Metadata?: { sha256?: string };
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isS3NotFoundMessage(message)) return null;
          throw new Error(`${key} S3 head-object 失败: ${message}`, { cause: error });
        }
      },
      retry,
      log,
    );

  const assess = (
    meta: {
      ContentLength?: number;
      ETag?: string;
      Metadata?: { sha256?: string };
    } | null,
    entry: UploadEntry,
  ): 'upload' | 'skip' | 'conflict' =>
    classifyExistingObject(
      meta
        ? {
            exists: true,
            bytes: Number(meta.ContentLength ?? 0),
            sha256: meta.Metadata?.sha256 ?? '',
            etag: meta.ETag ?? '',
          }
        : null,
      { bytes: entry.bytes, sha256: entry.sha256 },
    );

  for (const entry of orderAssetsPointerLast(options.entries)) {
    if (!entry.key.startsWith(`${route.keyRoot}/`)) {
      throw new Error(
        `${entry.key} 不属于当前发布路由前缀 ${route.keyRoot}/（ref=${route.ref || 'local'}）`,
      );
    }
    if (options.dryRun) {
      log(`dry-run s3://${options.bucket}/${entry.key} (${entry.bytes} bytes)`);
      skipped += 1;
      continue;
    }
    const existing = headObject(entry.key);
    const verdict = assess(existing, entry);

    if (verdict === 'skip') {
      log(`skip   s3://${options.bucket}/${entry.key} (${entry.bytes} bytes)`);
      skipped += 1;
      continue;
    }
    if (verdict === 'conflict') {
      throw new Error(
        `${entry.key} 已存在且字节/哈希不一致，拒绝原地覆盖不可变对象；请更新 cacheKey 后发布`,
      );
    }

    const checksumSha256 = Buffer.from(entry.sha256, 'hex').toString('base64');
    log(`upload s3://${options.bucket}/${entry.key} (${entry.bytes} bytes)`);
    try {
      withExponentialBackoff(
        `S3 put-object ${entry.key}`,
        () => {
          execAws(
            buildAwsArgs(
              [
                's3api',
                'put-object',
                '--bucket',
                options.bucket,
                '--key',
                entry.key,
                '--body',
                entry.filePath,
                '--content-type',
                entry.contentType,
                '--cache-control',
                'public,max-age=31536000,immutable',
                '--checksum-sha256',
                checksumSha256,
                '--metadata',
                `sha256=${entry.sha256},bytes=${entry.bytes}`,
                '--if-none-match',
                '*',
              ],
              { endpoint: options.endpoint },
            ),
          );
        },
        retry,
        log,
      );
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
      const raced = headObject(entry.key);
      if (assess(raced, entry) === 'skip') {
        log(`skip   s3://${options.bucket}/${entry.key} (并发写入已存在且内容一致)`);
        skipped += 1;
        continue;
      }
      throw new Error(`${entry.key} 条件写入冲突（If-None-Match: *）：远端内容不一致，拒绝覆盖`, {
        cause: error,
      });
    }
    uploaded += 1;

    withExponentialBackoff(
      `S3 verify ${entry.key}`,
      () => {
        const after = headObject(entry.key);
        if (assess(after, entry) !== 'skip') {
          throw new Error(
            `${entry.key} 上传后远程校验失败：${JSON.stringify({ bytes: entry.bytes, sha256: entry.sha256, remote: after })}`,
          );
        }
        return after;
      },
      retry,
      log,
    );
    log(`verify s3://${options.bucket}/${entry.key} (${entry.bytes} bytes, sha256 ok)`);
  }

  return { uploaded, skipped };
};

const LFS_POINTER_HEADER = 'version https://git-lfs.github.com/spec/v1';
const LFS_POINTER_HEADER_BYTES = Buffer.from(LFS_POINTER_HEADER, 'ascii');
const MAX_LFS_POINTER_BYTES = 1024;
const MIN_GIT_SHOW_MAX_BUFFER = 64 * 1024;

export type BinaryCommandExecutor = (
  cmd: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly maxBuffer?: number;
  },
) => Buffer;

const defaultCmdExecutor: CommandExecutor = (cmd, args, options) =>
  execFileSync(cmd, [...args], {
    encoding: 'utf8',
    cwd: options?.cwd,
    env: options?.env,
  });

const defaultBinaryCmdExecutor: BinaryCommandExecutor = (cmd, args, options) =>
  execFileSync(cmd, [...args], {
    encoding: 'buffer',
    cwd: options?.cwd,
    env: options?.env,
    ...(options?.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
  });

const toExistingReleaseState = (
  raw: Uint8Array,
): { readonly pointerText: string } | { readonly bytes: Uint8Array } => {
  if (
    raw.byteLength >= LFS_POINTER_HEADER_BYTES.byteLength &&
    raw.byteLength <= MAX_LFS_POINTER_BYTES &&
    Buffer.from(raw.buffer, raw.byteOffset, LFS_POINTER_HEADER_BYTES.byteLength).equals(
      LFS_POINTER_HEADER_BYTES,
    ) &&
    raw.every((byte) => byte < 0x80)
  ) {
    return {
      pointerText: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8'),
    };
  }
  return { bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) };
};

/**
 * 校验已提交到 `HEAD` 的 ModelScope 资产：
 * - Git LFS pointer 必须解析出与清单一致的 `oid sha256:<hex>`；
 * - 非 LFS 资产必须以原始字节 Buffer 读取并强制校验字节数与 SHA-256（fail-closed，避免 UTF-8 解码损坏）。
 */
export const verifyModelScopeHeadAsset = (options: {
  readonly prefix: string;
  readonly entry: Pick<UploadEntry, 'name' | 'bytes' | 'sha256'>;
  readonly workDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execCmdBuffer?: BinaryCommandExecutor;
}): void => {
  if (!Number.isSafeInteger(options.entry.bytes) || options.entry.bytes < 0) {
    throw new Error(`${options.entry.name} 预期字节数非法: ${String(options.entry.bytes)}`);
  }
  const canonicalPrefix = normalizeReleasePath(options.prefix, {
    label: 'prefix',
    stripTrailingSlash: true,
  });
  const execCmdBuffer = options.execCmdBuffer ?? defaultBinaryCmdExecutor;
  const raw = execCmdBuffer('git', ['show', `HEAD:${canonicalPrefix}/${options.entry.name}`], {
    cwd: options.workDir,
    ...(options.env === undefined ? {} : { env: options.env }),
    maxBuffer: Math.max(MIN_GIT_SHOW_MAX_BUFFER, options.entry.bytes + 1024),
  });
  const existingState = toExistingReleaseState(raw);
  const verdict = classifyExistingReleaseFile(existingState, {
    bytes: options.entry.bytes,
    sha256: options.entry.sha256,
  });
  if (verdict !== 'skip') {
    if ('pointerText' in existingState) {
      throw new Error(`${options.entry.name} LFS pointer sha256 与清单不一致`);
    }
    throw new Error(
      `${options.entry.name} 非 LFS 资产字节数或 SHA-256 与清单不一致（expected ${options.entry.bytes} bytes / ${options.entry.sha256}）`,
    );
  }
};

/**
 * 幂等推送扩展资产到魔搭（ModelScope）公开数据集仓库（Git LFS 扁平目录 `<prefix>/<name>`）。
 * 与 `wasm64-publish-modelscope.sh` 和前端 `assetSources()` 的镜像路径规则严格一致。
 */
export const uploadPlanToModelScope = (options: {
  readonly entries: readonly UploadEntry[];
  readonly extensionId: string;
  readonly repo: string;
  readonly prefix: string;
  readonly workDir: string;
  readonly token: string;
  readonly dryRun?: boolean;
  readonly execCmd?: CommandExecutor;
  readonly execCmdBuffer?: BinaryCommandExecutor;
  readonly log?: (line: string) => void;
  readonly retry?: RetryOptions;
  readonly ref?: string;
  readonly branch?: string;
}): { readonly copied: number; readonly pushed: boolean } => {
  const execCmd = options.execCmd ?? defaultCmdExecutor;
  const execCmdBuffer: BinaryCommandExecutor =
    options.execCmdBuffer ??
    (options.execCmd
      ? (cmd, args, cmdOptions) => Buffer.from(options.execCmd!(cmd, args, cmdOptions), 'utf8')
      : defaultBinaryCmdExecutor);
  const log = options.log ?? ((line: string) => console.log(line));
  const retry = options.retry ?? {};
  const canonicalPrefix = normalizeReleasePath(options.prefix, {
    label: 'prefix',
    stripTrailingSlash: true,
  });
  const route = resolveReleaseRoute(options.ref ?? '');
  const branch = options.branch ?? route.branch;
  const seenNames = new Set<string>();
  for (const entry of options.entries) {
    if (seenNames.has(entry.name)) {
      throw new Error(`modelscope 扁平布局出现重名资产: ${entry.name}`);
    }
    seenNames.add(entry.name);
  }

  if (options.dryRun) {
    for (const entry of options.entries) {
      log(
        `dry-run modelscope://${options.repo}/${canonicalPrefix}/${entry.name} (${entry.bytes} bytes)`,
      );
    }
    return { copied: options.entries.length, pushed: false };
  }

  if (!options.token) {
    throw new Error('缺少 MODELSCOPE_TOKEN（可传 --dry-run 仅校验不推送）');
  }

  const repoUrl = `https://www.modelscope.cn/datasets/${options.repo}.git`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MODELSCOPE_TOKEN: options.token,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  const helper = buildModelScopeCredentialHelper();
  const credentialArgs = ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`];

  rmSync(options.workDir, { recursive: true, force: true });
  const remoteBranchExists =
    branch !== 'master' &&
    Boolean(
      withExponentialBackoff(
        'modelscope ls-remote',
        () =>
          execCmd(
            'git',
            [...credentialArgs, 'ls-remote', '--heads', repoUrl, `refs/heads/${branch}`],
            { env },
          ),
        retry,
        log,
      ).trim(),
    );
  const cloneArgs = [
    ...credentialArgs,
    'clone',
    '--depth',
    '1',
    ...(remoteBranchExists ? ['--branch', branch] : []),
    repoUrl,
    options.workDir,
  ];
  withExponentialBackoff('modelscope clone', () => execCmd('git', cloneArgs, { env }), retry, log);
  execCmd('git', ['config', 'user.name', 'github-actions[bot]'], { cwd: options.workDir, env });
  execCmd(
    'git',
    ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'],
    {
      cwd: options.workDir,
      env,
    },
  );
  execCmd('git', ['config', 'credential.helper', ''], { cwd: options.workDir, env });
  execCmd('git', ['config', '--add', 'credential.helper', helper], { cwd: options.workDir, env });
  if (branch !== 'master' && !remoteBranchExists) {
    execCmd('git', ['checkout', '-B', branch], { cwd: options.workDir, env });
  }
  withExponentialBackoff(
    'modelscope git-lfs install',
    () => execCmd('git', ['lfs', 'install', '--local'], { cwd: options.workDir, env }),
    retry,
    log,
  );

  const attrPath = path.join(options.workDir, '.gitattributes');
  ensureLfsGitattributes(attrPath);

  const prefixDir = resolveContainedFile(options.workDir, canonicalPrefix, 'prefix', true);
  // 清理历史误落在 `<prefix>/extensions/<extensionId>` 下的重复子目录，保持与前端 `assetSources()` 扁平布局一致。
  const staleNestedDir = resolveContainedFile(
    prefixDir,
    `extensions/${options.extensionId}`,
    'extensionId',
    true,
  );
  if (existsSync(staleNestedDir)) {
    rmSync(staleNestedDir, { recursive: true, force: true });
  }

  for (const entry of orderAssetsPointerLast(options.entries)) {
    const target = resolveContainedFile(prefixDir, entry.name, 'entry.name');
    mkdirSync(path.dirname(target), { recursive: true });
    if (existsSync(target)) {
      const raw = readFileSync(target);
      const existingState = toExistingReleaseState(raw);
      const verdict = classifyExistingReleaseFile(existingState, {
        bytes: entry.bytes,
        sha256: entry.sha256,
      });
      if (verdict === 'skip') continue;
      if (verdict === 'conflict') {
        throw new Error(
          `${canonicalPrefix}/${entry.name} 已存在且字节/哈希不一致，拒绝原地覆盖不可变对象`,
        );
      }
    }
    copyFileSync(entry.filePath, target);
  }

  withExponentialBackoff(
    'modelscope git add',
    () => execCmd('git', ['add', '-A'], { cwd: options.workDir, env }),
    retry,
    log,
  );
  const status = execCmd('git', ['status', '--porcelain'], { cwd: options.workDir, env });
  if (!status.trim()) {
    log(`modelscope: ${canonicalPrefix} (${options.extensionId}) 已最新，无需提交`);
    return { copied: options.entries.length, pushed: false };
  }

  withExponentialBackoff(
    'modelscope git commit',
    () =>
      execCmd(
        'git',
        [
          'commit',
          '-m',
          `assets: ${canonicalPrefix} ${options.extensionId} (${options.entries.length} files)`,
        ],
        { cwd: options.workDir, env },
      ),
    retry,
    log,
  );
  withExponentialBackoff(
    'modelscope git push',
    () => execCmd('git', ['push', 'origin', branch], { cwd: options.workDir, env }),
    retry,
    log,
  );

  const localHead = execCmd('git', ['rev-parse', 'HEAD'], { cwd: options.workDir, env }).trim();
  withExponentialBackoff(
    'modelscope remote verify',
    () => {
      const remote = execCmd('git', ['ls-remote', 'origin', `refs/heads/${branch}`], {
        cwd: options.workDir,
        env,
      });
      const remoteHead = remote.trim().split(/\s+/)[0] ?? '';
      if (remoteHead !== localHead) {
        throw new Error(`远程 ${branch} HEAD ${remoteHead || '(空)'} != 本地 ${localHead}`);
      }
      return remoteHead;
    },
    retry,
    log,
  );
  for (const entry of options.entries) {
    verifyModelScopeHeadAsset({
      prefix: canonicalPrefix,
      entry,
      workDir: options.workDir,
      env,
      execCmdBuffer,
    });
  }
  log(
    `modelscope: uploaded ${options.repo}/${canonicalPrefix} (${options.extensionId}, ${options.entries.length} files)`,
  );
  return { copied: options.entries.length, pushed: true };
};

export const resolvePublishR2Bucket = (options: {
  readonly ref: string;
  readonly bucket: string;
  readonly explicitBucket: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): string => {
  if (options.explicitBucket) return options.bucket;
  const env = options.env ?? process.env;
  const route = resolveReleaseRoute(options.ref);
  const stagingBucket = env.R2_BUCKET_STAGING?.trim() || env.R2_STAGING_BUCKET?.trim();
  return resolveR2BucketForRoute(route, {
    prodBucket: options.bucket,
    ...(stagingBucket ? { stagingBucket } : {}),
  });
};

const PUBLISH_MATHLIB_CLI_SPEC: Record<string, FlagSpec> = {
  'artifact-dir': { kind: 'string', valueName: 'dir' },
  bucket: { kind: 'string', valueName: 'name' },
  endpoint: { kind: 'string', valueName: 'url' },
  mode: { kind: 'string', valueName: 'eager|on-demand' },
  target: { kind: 'string', valueName: 'both|r2|modelscope' },
  'modelscope-repo': { kind: 'string', valueName: 'owner/repo' },
  'modelscope-prefix': { kind: 'string', valueName: 'prefix' },
  'modelscope-workdir': { kind: 'string', valueName: 'dir' },
  'out-json': { kind: 'string', valueName: 'path' },
  'dry-run': { kind: 'boolean' },
};

export const parseArgs = (argv: readonly string[]) => {
  const parsed = parseCliFlags(argv, PUBLISH_MATHLIB_CLI_SPEC);
  expectPositionals(parsed, 0, 'publish-mathlib-r2.ts --artifact-dir <dir> [options]');

  const artifactDir = optionalString(parsed, 'artifact-dir') ?? '';
  const explicitBucketArg = optionalString(parsed, 'bucket');
  const explicitBucket = explicitBucketArg !== undefined;
  const bucket = explicitBucketArg ?? (process.env.R2_BUCKET || 'lean4-ide-releases');
  const endpoint = optionalString(parsed, 'endpoint') ?? (process.env.R2_ENDPOINT || '');

  const modeRaw = optionalString(parsed, 'mode');
  let mode: 'eager' | 'on-demand' | undefined;
  if (modeRaw !== undefined) {
    if (modeRaw !== 'eager' && modeRaw !== 'on-demand') {
      throw new CliError(`参数 --mode 仅支持 eager 或 on-demand，收到 ${modeRaw}`);
    }
    mode = modeRaw;
  }

  const targetRaw = optionalString(parsed, 'target');
  let target: PublishTarget = 'r2';
  if (targetRaw !== undefined) {
    if (targetRaw !== 'both' && targetRaw !== 'r2' && targetRaw !== 'modelscope') {
      throw new CliError(`参数 --target 仅支持 both、r2 或 modelscope，收到 ${targetRaw}`);
    }
    target = targetRaw;
  }

  const modelScopeRepo =
    optionalString(parsed, 'modelscope-repo') ?? (process.env.MODELSCOPE_REPO || '');
  const modelScopePrefix = optionalString(parsed, 'modelscope-prefix') ?? '';
  const modelScopeWorkDirArg = optionalString(parsed, 'modelscope-workdir');
  const modelScopeWorkDir = path.resolve(modelScopeWorkDirArg ?? 'work/ms-repo');
  const outJson = optionalString(parsed, 'out-json') ?? '';
  const dryRun = parsed.flags['dry-run'] === true;

  return {
    artifactDir,
    bucket,
    explicitBucket,
    endpoint,
    mode,
    target,
    modelScopeRepo,
    modelScopePrefix,
    modelScopeWorkDir,
    outJson,
    dryRun,
  };
};

const main = () => {
  const args = parseArgs(process.argv.slice(2));
  const releaseRef = process.env.GITHUB_REF ?? '';
  const route = resolveReleaseRoute(releaseRef);
  if (!args.artifactDir) {
    throw new Error('缺少必需参数 --artifact-dir <dir>');
  }
  const plan = buildPublishPlan({
    artifactDir: args.artifactDir,
    ...(args.mode ? { mode: args.mode } : {}),
    ref: releaseRef,
  });

  const doR2 = args.target === 'both' || args.target === 'r2';
  const doModelScope = args.target === 'both' || args.target === 'modelscope';

  let r2Result = { uploaded: 0, skipped: 0 };
  if (doR2) {
    if (!args.dryRun && !args.endpoint) {
      throw new Error('缺少 R2_ENDPOINT（可传 --dry-run 仅校验并生成清单片段）');
    }
    const r2Bucket = resolvePublishR2Bucket({
      ref: releaseRef,
      bucket: args.bucket,
      explicitBucket: args.explicitBucket,
      env: process.env,
    });
    r2Result = uploadPlanToR2({
      entries: plan.uploadEntries,
      bucket: r2Bucket,
      endpoint: args.endpoint || 'https://dry-run.invalid',
      dryRun: args.dryRun,
      ref: releaseRef,
    });
  }

  let msResult = { copied: 0, pushed: false };
  if (doModelScope) {
    const prefix = args.modelScopePrefix || deriveModelScopePrefix(plan.extension.assets);
    msResult = uploadPlanToModelScope({
      entries: plan.uploadEntries,
      extensionId: plan.extension.id,
      repo: args.modelScopeRepo || resolveModelScopeRepoForRoute(route),
      prefix,
      workDir: args.modelScopeWorkDir,
      token: process.env.MODELSCOPE_TOKEN || '',
      dryRun: args.dryRun,
      ref: releaseRef,
    });
  }

  const snippet = `${JSON.stringify(plan.extension, null, 2)}\n`;
  if (args.outJson) {
    writeFileSync(args.outJson, snippet);
  }
  console.log(
    `publish-mathlib-r2 done: id=${plan.extension.id} mode=${plan.extension.mode} prefix=${plan.keyPrefix} target=${args.target} r2(uploaded=${r2Result.uploaded},skipped=${r2Result.skipped}) modelscope(copied=${msResult.copied},pushed=${msResult.pushed})`,
  );
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
