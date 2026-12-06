#!/usr/bin/env node
/**
 * 将已构建的 mathlib-full / mathlib-core-tactics GitHub Actions Artifact 幂等发布到 Cloudflare R2，
 * 并输出可直接合并进 lean-init-ide `config/lean4-wasm64-runtime.json` 的 `extensions[]` 片段（含 `depIndexAsset`）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
  readonly filePath: string;
  readonly key: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly contentType: string;
};

export type PublishPlan = {
  readonly extension: ExtensionManifestEntry;
  readonly uploadEntries: readonly UploadEntry[];
};

export type AwsExecutor = (args: readonly string[]) => string;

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

/** 校验 artifact 解压目录内的 extensions.json 与可选 ondemand 依赖索引，生成 R2 上传计划与清单片段。 */
export const buildPublishPlan = (options: {
  readonly artifactDir: string;
  readonly mode?: 'eager' | 'on-demand';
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
      filePath: ondemandZst,
      key: depIndexAsset.key,
      bytes: depIndexAsset.bytes,
      sha256: depIndexAsset.sha256,
      contentType: depIndexAsset.contentType,
    });
  }

  const resolvedMode = options.mode ?? (depIndexAsset ? 'on-demand' : 'eager');
  const extension: ExtensionManifestEntry = {
    id: base.id,
    label: base.label,
    mode: resolvedMode,
    requires: base.requires,
    ...(depIndexAsset ? { depIndexAsset } : {}),
    assets: base.assets.map((asset) => {
      const { source: _source, ...clean } = asset;
      void _source;
      return clean;
    }),
  };

  return { extension, uploadEntries };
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
}): { readonly uploaded: number; readonly skipped: number } => {
  const execAws = options.execAws ?? defaultAwsExecutor;
  const log = options.log ?? ((line: string) => console.log(line));
  let uploaded = 0;
  let skipped = 0;

  for (const entry of options.entries) {
    if (options.dryRun) {
      log(`dry-run s3://${options.bucket}/${entry.key} (${entry.bytes} bytes)`);
      skipped += 1;
      continue;
    }
    let alreadyPresent = false;
    try {
      const headRaw = execAws([
        '--endpoint-url',
        options.endpoint,
        's3api',
        'head-object',
        '--bucket',
        options.bucket,
        '--key',
        entry.key,
        '--output',
        'json',
      ]);
      const meta = JSON.parse(headRaw) as {
        ContentLength?: number;
        Metadata?: { sha256?: string };
      };
      if (Number(meta.ContentLength) === entry.bytes && meta.Metadata?.sha256 === entry.sha256) {
        alreadyPresent = true;
      }
    } catch {
      alreadyPresent = false;
    }

    if (alreadyPresent) {
      log(`skip   s3://${options.bucket}/${entry.key} (${entry.bytes} bytes)`);
      skipped += 1;
      continue;
    }

    log(`upload s3://${options.bucket}/${entry.key} (${entry.bytes} bytes)`);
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
      '--metadata',
      `sha256=${entry.sha256},bytes=${entry.bytes}`,
    ]);
    uploaded += 1;
  }

  return { uploaded, skipped };
};

const parseArgs = (argv: readonly string[]) => {
  let artifactDir = '';
  let bucket = process.env.R2_BUCKET || 'lean4-ide-releases';
  let endpoint = process.env.R2_ENDPOINT || '';
  let mode: 'eager' | 'on-demand' | undefined;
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
    } else if (arg === '--out-json' && next) {
      outJson = next;
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    }
  }
  return { artifactDir, bucket, endpoint, mode, outJson, dryRun };
};

const main = () => {
  const args = parseArgs(process.argv.slice(2));
  if (!args.artifactDir) {
    throw new Error('缺少必需参数 --artifact-dir <dir>');
  }
  const plan = buildPublishPlan({
    artifactDir: args.artifactDir,
    ...(args.mode ? { mode: args.mode } : {}),
  });
  if (!args.dryRun && !args.endpoint) {
    throw new Error('缺少 R2_ENDPOINT（可传 --dry-run 仅校验并生成清单片段）');
  }
  const result = uploadPlanToR2({
    entries: plan.uploadEntries,
    bucket: args.bucket,
    endpoint: args.endpoint || 'https://dry-run.invalid',
    dryRun: args.dryRun,
  });
  const snippet = `${JSON.stringify(plan.extension, null, 2)}\n`;
  if (args.outJson) {
    writeFileSync(args.outJson, snippet);
  }
  console.log(
    `publish-mathlib-r2 done: id=${plan.extension.id} mode=${plan.extension.mode} uploaded=${result.uploaded} skipped=${result.skipped}`,
  );
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
