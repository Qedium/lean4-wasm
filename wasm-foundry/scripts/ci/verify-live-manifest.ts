#!/usr/bin/env node
/**
 * 校验运行时清单（config/lean4-runtime.json / config/lean4-wasm64-runtime.json）中声明的每个资产
 * 在远端 ModelScope 镜像（及可选 R2 网关）上实际可访问（HTTP 200 且 Content-Length 与 bytes 一致）。
 *
 * 用于 PR 门禁：防止尚未发布的不可变路径提前合入清单，导致线上 404。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';
import { normalizeReleasePath, toModelScopeAssetName } from '../lib/release-paths.ts';

export interface ManifestAssetRecord {
  readonly name: string;
  readonly key: string;
  readonly bytes: number;
  readonly sha256?: string;
}

export interface ManifestExtensionRecord {
  readonly id?: string;
  readonly assets?: readonly ManifestAssetRecord[];
  readonly depIndexAsset?: ManifestAssetRecord;
}

export interface RuntimeManifestDocument {
  readonly arch?: string;
  readonly leanVersion?: string;
  readonly cacheKey?: string;
  readonly mirror?: {
    readonly label?: string;
    readonly baseUrl?: string;
    readonly prefix?: string;
  };
  readonly assets?: readonly ManifestAssetRecord[];
  readonly extensions?: readonly ManifestExtensionRecord[];
}

export type LiveAssetSource = 'modelscope' | 'r2';

export interface LiveAssetTarget {
  readonly manifestPath: string;
  readonly source: LiveAssetSource;
  readonly name: string;
  readonly key: string;
  readonly url: string;
  readonly expectedBytes: number;
}

export interface ExtractManifestUrlsOptions {
  readonly manifestPath?: string;
  readonly r2BaseUrl?: string;
  readonly includeMirror?: boolean;
}

export interface LiveProbeResult {
  readonly target: LiveAssetTarget;
  readonly ok: boolean;
  readonly status?: number;
  readonly contentLength?: number;
  readonly reason?: string;
}

export interface LiveVerifySummary {
  readonly ok: boolean;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly LiveProbeResult[];
  readonly failures: readonly LiveProbeResult[];
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Pick<Response, 'status' | 'ok' | 'headers'>>;

export interface VerifyLiveUrlsOptions {
  readonly fetchImpl?: FetchLike;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
}

const DEFAULT_MANIFESTS = [
  'config/lean4-runtime.json',
  'config/lean4-wasm64-runtime.json',
] as const;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 15_000;

const normalizeBaseUrl = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
};

const collectManifestAssets = (manifest: RuntimeManifestDocument): ManifestAssetRecord[] => {
  const items: ManifestAssetRecord[] = [];
  for (const asset of manifest.assets ?? []) {
    items.push(asset);
  }
  for (const extension of manifest.extensions ?? []) {
    for (const asset of extension.assets ?? []) {
      items.push(asset);
    }
    if (extension.depIndexAsset) {
      items.push(extension.depIndexAsset);
    }
  }
  return items;
};

/**
 * 从运行时清单提取需要做远端 HEAD 探测的 ModelScope（及可选 R2）资产 URL 列表。
 * ModelScope 仓库按 `<mirror.prefix>/<asset.name>` 扁平布局存放；R2 按完整 `asset.key` 存放。
 */
export const extractManifestAssetUrls = (
  manifest: RuntimeManifestDocument,
  options: ExtractManifestUrlsOptions = {},
): LiveAssetTarget[] => {
  const manifestPath = options.manifestPath ?? 'manifest.json';
  const includeMirror = options.includeMirror ?? true;
  const mirrorBaseUrl = includeMirror ? normalizeBaseUrl(manifest.mirror?.baseUrl ?? '') : '';
  const mirrorPrefix = normalizeReleasePath(manifest.mirror?.prefix ?? manifest.cacheKey ?? '', {
    label: `${manifestPath} mirror.prefix`,
    stripTrailingSlash: true,
    allowEmpty: true,
  });
  const r2BaseUrl = normalizeBaseUrl(options.r2BaseUrl ?? '');

  const targets: LiveAssetTarget[] = [];
  const seen = new Set<string>();

  const pushTarget = (target: LiveAssetTarget): void => {
    const dedupeKey = `${target.source}:${target.url}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    targets.push(target);
  };

  for (const asset of collectManifestAssets(manifest)) {
    let cleanKey: string;
    let cleanName: string;
    try {
      cleanKey = normalizeReleasePath(asset.key, { label: `${manifestPath} asset.key` });
      cleanName = normalizeReleasePath(asset.name, { label: `${manifestPath} asset.name` });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Invalid manifest asset entry in ${manifestPath}: name=${JSON.stringify(asset.name)}, key=${JSON.stringify(asset.key)} (${detail})`,
        { cause: error },
      );
    }

    if (mirrorBaseUrl) {
      const mirrorName = toModelScopeAssetName(cleanName);
      const mirrorPath = mirrorPrefix ? `${mirrorPrefix}/${mirrorName}` : cleanKey;
      pushTarget({
        manifestPath,
        source: 'modelscope',
        name: cleanName,
        key: cleanKey,
        url: new URL(mirrorPath, mirrorBaseUrl).href,
        expectedBytes: asset.bytes,
      });
    }

    if (r2BaseUrl) {
      pushTarget({
        manifestPath,
        source: 'r2',
        name: cleanName,
        key: cleanKey,
        url: new URL(cleanKey, r2BaseUrl).href,
        expectedBytes: asset.bytes,
      });
    }
  }

  return targets;
};

const probeSingleTarget = async (
  target: LiveAssetTarget,
  fetchImpl: FetchLike,
  timeoutMs: number,
): Promise<LiveProbeResult> => {
  try {
    const response = await fetchImpl(target.url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status !== 200) {
      return {
        target,
        ok: false,
        status: response.status,
        reason: `HTTP ${response.status}`,
      };
    }

    const rawLength = response.headers.get('content-length');
    if (rawLength !== null && rawLength.trim() !== '') {
      const parsedLength = Number(rawLength.trim());
      if (!Number.isSafeInteger(parsedLength) || parsedLength < 0) {
        return {
          target,
          ok: false,
          status: response.status,
          reason: `Invalid Content-Length header: ${JSON.stringify(rawLength)}`,
        };
      }
      if (parsedLength !== target.expectedBytes) {
        return {
          target,
          ok: false,
          status: response.status,
          contentLength: parsedLength,
          reason: `Content-Length mismatch: expected ${target.expectedBytes}, got ${parsedLength}`,
        };
      }
      return {
        target,
        ok: true,
        status: response.status,
        contentLength: parsedLength,
      };
    }

    return {
      target,
      ok: true,
      status: response.status,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      target,
      ok: false,
      reason: `Network error: ${message}`,
    };
  }
};

const runWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, Math.floor(limit)), items.length);
  let cursor = 0;
  const runners = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item, index);
    }
  });
  await Promise.all(runners);
  return results;
};

/** 并发对所有目标 URL 执行 HTTP HEAD 校验，返回聚合结果与失败清单。 */
export const verifyLiveManifestUrls = async (
  targets: readonly LiveAssetTarget[],
  options: VerifyLiveUrlsOptions = {},
): Promise<LiveVerifySummary> => {
  const fetchImpl: FetchLike = options.fetchImpl ?? globalThis.fetch;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const results = await runWithConcurrency(targets, concurrency, (target) =>
    probeSingleTarget(target, fetchImpl, timeoutMs),
  );
  const failures = results.filter((result) => !result.ok);
  const passed = results.length - failures.length;

  return {
    ok: failures.length === 0,
    total: results.length,
    passed,
    failed: failures.length,
    results,
    failures,
  };
};

export const formatLiveVerifyReport = (summary: LiveVerifySummary): string => {
  const lines: string[] = [
    `Live manifest HEAD verification: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`,
  ];
  if (summary.failures.length > 0) {
    lines.push('Failed assets:');
    for (const failure of summary.failures) {
      lines.push(
        `  - [${failure.target.source}] ${failure.target.manifestPath} :: ${failure.target.name} (${failure.reason ?? 'unknown error'}) -> ${failure.target.url}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
};

const SPEC: Record<string, FlagSpec> = {
  manifest: {
    kind: 'string',
    valueName: 'path[,path...]',
    description: '清单文件路径（可用逗号分隔多个，也支持位置参数）',
  },
  'r2-base-url': {
    kind: 'string',
    valueName: 'url',
    description: '可选：同时对 R2 公共/网关基地址执行 HEAD 探测',
  },
  concurrency: {
    kind: 'number',
    valueName: 'n',
    description: '并发探测上限（默认 6）',
  },
  'timeout-ms': {
    kind: 'number',
    valueName: 'ms',
    description: '单次 HEAD 请求超时毫秒数（默认 15000）',
  },
};

const foundryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const main = async (): Promise<void> => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const flagManifests = (optionalString(parsed, 'manifest') ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const manifestPaths =
    flagManifests.length > 0 || parsed.positionals.length > 0
      ? [...flagManifests, ...parsed.positionals]
      : [...DEFAULT_MANIFESTS];

  const r2BaseUrl = optionalString(parsed, 'r2-base-url') ?? process.env.R2_PUBLIC_BASE_URL;
  const concurrencyFlag = parsed.flags.concurrency;
  const timeoutFlag = parsed.flags['timeout-ms'];
  const concurrency =
    typeof concurrencyFlag === 'number' && concurrencyFlag >= 1
      ? Math.floor(concurrencyFlag)
      : DEFAULT_CONCURRENCY;
  const timeoutMs =
    typeof timeoutFlag === 'number' && timeoutFlag >= 100
      ? Math.floor(timeoutFlag)
      : DEFAULT_TIMEOUT_MS;

  const targets: LiveAssetTarget[] = [];
  for (const manifestArg of manifestPaths) {
    const absPath = resolve(foundryRoot, manifestArg);
    const raw = JSON.parse(readFileSync(absPath, 'utf8')) as RuntimeManifestDocument;
    targets.push(
      ...extractManifestAssetUrls(raw, {
        manifestPath: manifestArg,
        r2BaseUrl,
      }),
    );
  }

  if (targets.length === 0) {
    throw new CliError('未能从指定清单提取到任何可探测的远端资产 URL');
  }

  const summary = await verifyLiveManifestUrls(targets, { concurrency, timeoutMs });
  const report = formatLiveVerifyReport(summary);
  if (!summary.ok) {
    process.stderr.write(report);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(report);
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
