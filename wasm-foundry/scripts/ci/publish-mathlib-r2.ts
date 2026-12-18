#!/usr/bin/env node
/**
 * 将已构建的 mathlib-full / mathlib-core-tactics GitHub Actions Artifact 幂等发布到 Cloudflare R2，
 * 并输出可直接合并进 lean-init-ide `config/lean4-wasm64-runtime.json` 的 `extensions[]` 片段（含 `depIndexAsset`）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  classifyExistingObject,
  classifyExistingReleaseFile,
  immutableReleasePrefix,
  isPreconditionFailed,
  orderAssetsPointerLast,
  resolveImmutableAssetKey,
  resolveModelScopeRepoForRoute,
  resolveReleaseRoute,
} from '../lib/release-paths.ts';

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

export type CommandExecutor = (
  cmd: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
) => string;

export type AwsExecutor = (args: readonly string[]) => string;

export interface RetryOptions {
  readonly attempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => void;
  readonly shouldRetry?: (error: unknown) => boolean;
}

const DEFAULT_NON_RETRYABLE =
  /(^|\D)(400|401|403|412)(\D|$)|Forbidden|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|PreconditionFailed/i;

const defaultShouldRetry = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return !DEFAULT_NON_RETRYABLE.test(message);
};

const defaultSleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** 指数退避重试（同步执行器版本），失败次数耗尽后抛出最后一次错误。 */
export const withExponentialBackoff = <T>(
  label: string,
  fn: () => T,
  options: RetryOptions = {},
  log: (line: string) => void = (line) => console.log(line),
): T => {
  const attempts = options.attempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 8000;
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !shouldRetry(error)) break;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const message = error instanceof Error ? error.message : String(error);
      log(`${label} 第 ${attempt}/${attempts} 次失败：${message}，${delay}ms 后重试`);
      sleep(delay);
    }
  }
  throw lastError;
};

const sha256File = (filePath: string): { bytes: number; sha256: string } => {
  const buf = readFileSync(filePath);
  return {
    bytes: buf.byteLength,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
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
  if (!base || !Array.isArray(base.assets) || base.assets.length === 0) {
    throw new Error(`${extensionsPath} 不包含有效的扩展条目`);
  }

  const uploadEntries: UploadEntry[] = [];
  for (const asset of base.assets) {
    const fileName = asset.source ?? asset.name;
    const filePath = path.join(packDir, fileName);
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
    resolveImmutableAssetKey({ key: entry.key, name: entry.name, prefix: keyPrefix });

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
          const headRaw = execAws([
            '--endpoint-url',
            options.endpoint,
            's3api',
            'head-object',
            '--bucket',
            options.bucket,
            '--key',
            key,
            '--output',
            'json',
          ]);
          return JSON.parse(headRaw) as {
            ContentLength?: number;
            ETag?: string;
            Metadata?: { sha256?: string };
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/404|NoSuchKey|Not Found/i.test(message)) return null;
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
          execAws([
            '--endpoint-url',
            options.endpoint,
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
          ]);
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

const LFS_RULES = [
  '*.bin filter=lfs diff=lfs merge=lfs -text',
  '*.gz filter=lfs diff=lfs merge=lfs -text',
  '*.zst filter=lfs diff=lfs merge=lfs -text',
  '*.json filter=lfs diff=lfs merge=lfs -text',
  '*.wasm filter=lfs diff=lfs merge=lfs -text',
  '*.pack filter=lfs diff=lfs merge=lfs -text',
] as const;

const defaultCmdExecutor: CommandExecutor = (cmd, args, options) =>
  execFileSync(cmd, [...args], {
    encoding: 'utf8',
    cwd: options?.cwd,
    env: options?.env,
  });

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
  readonly log?: (line: string) => void;
  readonly retry?: RetryOptions;
  readonly ref?: string;
  readonly branch?: string;
}): { readonly copied: number; readonly pushed: boolean } => {
  const execCmd = options.execCmd ?? defaultCmdExecutor;
  const log = options.log ?? ((line: string) => console.log(line));
  const retry = options.retry ?? {};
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
        `dry-run modelscope://${options.repo}/${options.prefix}/${entry.name} (${entry.bytes} bytes)`,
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
  const helper =
    '!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "oauth2" "$MODELSCOPE_TOKEN"; }; f';

  rmSync(options.workDir, { recursive: true, force: true });
  withExponentialBackoff(
    'modelscope clone',
    () =>
      execCmd(
        'git',
        [
          '-c',
          'credential.helper=',
          '-c',
          `credential.helper=${helper}`,
          'clone',
          '--depth',
          '1',
          repoUrl,
          options.workDir,
        ],
        { env },
      ),
    retry,
    log,
  );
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
  if (branch !== 'master') {
    execCmd('git', ['checkout', '-B', branch], { cwd: options.workDir, env });
  }
  withExponentialBackoff(
    'modelscope git-lfs install',
    () => execCmd('git', ['lfs', 'install', '--local'], { cwd: options.workDir, env }),
    retry,
    log,
  );

  const attrPath = path.join(options.workDir, '.gitattributes');
  let attrs = existsSync(attrPath) ? readFileSync(attrPath, 'utf8') : '';
  for (const rule of LFS_RULES) {
    if (!attrs.includes(rule)) {
      attrs = `${attrs}${attrs && !attrs.endsWith('\n') ? '\n' : ''}${rule}\n`;
    }
  }
  writeFileSync(attrPath, attrs);

  // 清理历史误落在 `<prefix>/extensions/<extensionId>` 下的重复子目录，保持与前端 `assetSources()` 扁平布局一致。
  const staleNestedDir = path.join(
    options.workDir,
    options.prefix,
    'extensions',
    options.extensionId,
  );
  if (existsSync(staleNestedDir)) {
    rmSync(staleNestedDir, { recursive: true, force: true });
  }

  for (const entry of orderAssetsPointerLast(options.entries)) {
    const target = path.join(options.workDir, options.prefix, entry.name);
    mkdirSync(path.dirname(target), { recursive: true });
    if (existsSync(target)) {
      const raw = readFileSync(target);
      const pointerText = raw.toString('utf8');
      const existingState = pointerText.startsWith('version https://git-lfs.github.com/spec/v1')
        ? { pointerText }
        : { bytes: new Uint8Array(raw) };
      const verdict = classifyExistingReleaseFile(existingState, {
        bytes: entry.bytes,
        sha256: entry.sha256,
      });
      if (verdict === 'skip') continue;
      if (verdict === 'conflict') {
        throw new Error(
          `${options.prefix}/${entry.name} 已存在且字节/哈希不一致，拒绝原地覆盖不可变对象`,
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
    log(`modelscope: ${options.prefix} (${options.extensionId}) 已最新，无需提交`);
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
          `assets: ${options.prefix} ${options.extensionId} (${options.entries.length} files)`,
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
    const pointer = execCmd('git', ['show', `HEAD:${options.prefix}/${entry.name}`], {
      cwd: options.workDir,
      env,
    });
    if (
      pointer.startsWith('version https://git-lfs.github.com/spec/v1') &&
      !pointer.includes(`oid sha256:${entry.sha256}`)
    ) {
      throw new Error(`${entry.name} LFS pointer sha256 与清单不一致`);
    }
  }
  log(
    `modelscope: uploaded ${options.repo}/${options.prefix} (${options.extensionId}, ${options.entries.length} files)`,
  );
  return { copied: options.entries.length, pushed: true };
};

const parseArgs = (argv: readonly string[]) => {
  let artifactDir = '';
  let bucket = process.env.R2_BUCKET || 'lean4-ide-releases';
  let endpoint = process.env.R2_ENDPOINT || '';
  let mode: 'eager' | 'on-demand' | undefined;
  let target: PublishTarget = 'r2';
  let modelScopeRepo = process.env.MODELSCOPE_REPO || '';
  let modelScopePrefix = '';
  let modelScopeWorkDir = path.resolve('work/ms-repo');
  let outJson = '';
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--artifact-dir' && next) {
      artifactDir = next;
      i += 1;
    } else if (arg === '--bucket' && next) {
      bucket = next;
      i += 1;
    } else if (arg === '--endpoint' && next) {
      endpoint = next;
      i += 1;
    } else if (arg === '--mode' && (next === 'eager' || next === 'on-demand')) {
      mode = next;
      i += 1;
    } else if (arg === '--target' && (next === 'both' || next === 'r2' || next === 'modelscope')) {
      target = next;
      i += 1;
    } else if (arg === '--modelscope-repo' && next) {
      modelScopeRepo = next;
      i += 1;
    } else if (arg === '--modelscope-prefix' && next) {
      modelScopePrefix = next;
      i += 1;
    } else if (arg === '--modelscope-workdir' && next) {
      modelScopeWorkDir = path.resolve(next);
      i += 1;
    } else if (arg === '--out-json' && next) {
      outJson = next;
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    }
  }
  return {
    artifactDir,
    bucket,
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
  resolveReleaseRoute(releaseRef);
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
    r2Result = uploadPlanToR2({
      entries: plan.uploadEntries,
      bucket: args.bucket,
      endpoint: args.endpoint || 'https://dry-run.invalid',
      dryRun: args.dryRun,
      ref: releaseRef,
    });
  }

  let msResult = { copied: 0, pushed: false };
  if (doModelScope) {
    const prefix = args.modelScopePrefix || deriveModelScopePrefix(plan.extension.assets);
    const route = resolveReleaseRoute(releaseRef);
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
