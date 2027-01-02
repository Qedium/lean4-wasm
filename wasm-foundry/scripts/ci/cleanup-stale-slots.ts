#!/usr/bin/env node
/**
 * 清理 Cloudflare R2 与 ModelScope 仓库中过期的不可变发布槽位（`wasm-lean4/<version>-<cacheKey>/`）。
 *
 * 保留策略（Fail-Safe）：
 *   1. 永远保护线上清单（`config/lean4-runtime.json`、`config/lean4-wasm64-runtime.json` 及任意 `config/*mathlib*.json`）引用的所有前缀；
 *   2. 每个通道/前缀族（wasm32 / wasm64 / mathlib / staging）额外保留最近 `keepSlots`（默认 2，最小 1）个版本化槽位作为回滚窗口；
 *   3. 未被线上清单引用的未知/旧格式前缀直接标记为 `stale`，不会挤占版本化回滚窗口；
 *   4. 默认 `dryRun = true`，除非显式传入 `--execute`，否则绝不删除任何远端对象或目录。
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';
import { buildAwsArgs, buildModelScopeCredentialHelper } from '../lib/publish-primitives.ts';
import {
  DEFAULT_MODELSCOPE_REPO,
  RELEASE_KEY_ROOT,
  STAGING_KEY_ROOT,
  type ReleaseManifestLike,
} from '../lib/release-paths.ts';

export type CleanupTarget = 'both' | 'r2' | 'modelscope';
export type SlotStatus = 'protected' | 'stale';
export type SlotReason = 'active-manifest' | 'rollback-window' | 'stale';

export interface DiscoveredSlotPrefix {
  readonly prefix: string;
  readonly lastModified?: string | Date;
  readonly objectCount?: number;
  readonly totalBytes?: number;
  readonly keys?: readonly string[];
}

export interface PlanSlotCleanupInput {
  readonly discoveredPrefixes: readonly (string | DiscoveredSlotPrefix)[];
  readonly protectedPrefixes: readonly string[];
  readonly keepSlots?: number;
}

export interface PlannedSlotEntry {
  readonly prefix: string;
  readonly family: string;
  readonly status: SlotStatus;
  readonly reason: SlotReason;
  readonly lastModified?: string;
  readonly objectCount: number;
  readonly totalBytes: number;
  readonly keys: readonly string[];
}

export interface SlotCleanupPlan {
  readonly keepSlots: number;
  readonly entries: readonly PlannedSlotEntry[];
  readonly protected: readonly PlannedSlotEntry[];
  readonly stale: readonly PlannedSlotEntry[];
  readonly reclaimableObjects: number;
  readonly reclaimableBytes: number;
}

export interface TargetCleanupReport {
  readonly target: 'r2' | 'modelscope';
  readonly location: string;
  readonly dryRun: boolean;
  readonly plan: SlotCleanupPlan;
  readonly deletedObjects: number;
  readonly deletedBytes: number;
}

export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
) => string;

const DEFAULT_KEEP_SLOTS = 2;
const DEFAULT_R2_BUCKET = 'lean4-ide-releases';
const S3_DELETE_BATCH_LIMIT = 1000;
const BYTES_PER_MIB = 1024 * 1024;
const VERSIONED_SLOT_RE = /^\d+\.\d+\.\d+-[A-Za-z0-9._-]+$/;

export const normalizeSlotPrefix = (raw: string): string =>
  raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');

/** 从对象键提取槽位前缀（例如 `wasm-lean4/4.36.0-z95e59062/lean.mjs` -> `wasm-lean4/4.36.0-z95e59062`）。 */
export const extractSlotPrefixFromKey = (key: string): string | undefined => {
  const clean = normalizeSlotPrefix(key);
  if (!clean) return undefined;
  const parts = clean.split('/');
  if (parts[0] === RELEASE_KEY_ROOT && parts.length >= 2 && parts[1]) {
    return `${RELEASE_KEY_ROOT}/${parts[1]}`;
  }
  if (parts[0] === STAGING_KEY_ROOT && parts.length >= 3 && parts[1] && parts[2]) {
    return `${STAGING_KEY_ROOT}/${parts[1]}/${parts[2]}`;
  }
  return undefined;
};

const extractSlotSegment = (rawPrefix: string): string => {
  const clean = normalizeSlotPrefix(rawPrefix);
  const parts = clean.split('/');
  if (parts[0] === RELEASE_KEY_ROOT && parts[1]) return parts[1];
  if (parts[0] === STAGING_KEY_ROOT && parts[2]) return parts[2];
  return parts[parts.length - 1] ?? '';
};

export const isVersionedSlotPrefix = (rawPrefix: string): boolean =>
  VERSIONED_SLOT_RE.test(extractSlotSegment(rawPrefix));

const WASM64_SLOT_TOKEN_RE = /(?:^|-)w(?:asm)?64(?:-|$)/;

const classifySlotKind = (slotSegment: string): 'wasm64' | 'mathlib' | 'wasm32' => {
  const slot = slotSegment.toLowerCase();
  if (WASM64_SLOT_TOKEN_RE.test(slot)) return 'wasm64';
  if (slot.includes('-mathlib')) return 'mathlib';
  return 'wasm32';
};

/** 按通道与架构/产物族分组，保证 wasm32、wasm64、mathlib 各自独立计算回滚窗口。 */
export const classifySlotFamily = (rawPrefix: string): string => {
  const clean = normalizeSlotPrefix(rawPrefix);
  const parts = clean.split('/');
  if (parts[0] === RELEASE_KEY_ROOT && parts[1]) {
    return `${RELEASE_KEY_ROOT}:${classifySlotKind(parts[1])}`;
  }
  if (parts[0] === STAGING_KEY_ROOT && parts[1] && parts[2]) {
    return `${STAGING_KEY_ROOT}:${parts[1]}:${classifySlotKind(parts[2])}`;
  }
  return parts[0] || 'other';
};

const toIsoTimestamp = (value?: string | Date): string | undefined => {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
};

const compareRecencyDesc = (
  a: { readonly prefix: string; readonly versioned: boolean; readonly lastModified?: string },
  b: { readonly prefix: string; readonly versioned: boolean; readonly lastModified?: string },
): number => {
  if (a.versioned !== b.versioned) return a.versioned ? -1 : 1;
  if (a.lastModified && b.lastModified) {
    const diff = Date.parse(b.lastModified) - Date.parse(a.lastModified);
    if (diff !== 0) return diff;
  } else if (a.lastModified && !b.lastModified) {
    return -1;
  } else if (!a.lastModified && b.lastModified) {
    return 1;
  }
  return b.prefix.localeCompare(a.prefix, 'en', { numeric: true });
};

/**
 * 纯函数槽位保留规划器：
 * - 永远保护 `protectedPrefixes`（线上清单引用，reason = `active-manifest`）；
 * - 每个 family 内按最近时间/版本降序保留前 `keepSlots`（默认 2，最小 1）个版本化槽位（reason = `rollback-window`）；
 * - 其余槽位（含未被线上清单引用的未知/旧格式前缀）标记为 `stale`（可安全回收）。
 */
export const planSlotCleanup = (input: PlanSlotCleanupInput): SlotCleanupPlan => {
  const effectiveKeepSlots = Math.max(
    1,
    Number.isFinite(input.keepSlots)
      ? Math.floor(input.keepSlots ?? DEFAULT_KEEP_SLOTS)
      : DEFAULT_KEEP_SLOTS,
  );
  const protectedSet = new Set(input.protectedPrefixes.map(normalizeSlotPrefix).filter(Boolean));

  interface NormalizedSlot {
    prefix: string;
    family: string;
    versioned: boolean;
    lastModified?: string;
    objectCount: number;
    totalBytes: number;
    keys: string[];
  }

  const byPrefix = new Map<string, NormalizedSlot>();
  for (const raw of input.discoveredPrefixes) {
    const item: DiscoveredSlotPrefix = typeof raw === 'string' ? { prefix: raw } : raw;
    const prefix = normalizeSlotPrefix(item.prefix);
    if (!prefix) continue;
    const iso = toIsoTimestamp(item.lastModified);
    const existing = byPrefix.get(prefix);
    if (!existing) {
      byPrefix.set(prefix, {
        prefix,
        family: classifySlotFamily(prefix),
        versioned: isVersionedSlotPrefix(prefix),
        ...(iso === undefined ? {} : { lastModified: iso }),
        objectCount: item.objectCount ?? item.keys?.length ?? 0,
        totalBytes: item.totalBytes ?? 0,
        keys: [...(item.keys ?? [])],
      });
    } else {
      existing.objectCount += item.objectCount ?? item.keys?.length ?? 0;
      existing.totalBytes += item.totalBytes ?? 0;
      if (item.keys?.length) existing.keys.push(...item.keys);
      if (iso && (!existing.lastModified || Date.parse(iso) > Date.parse(existing.lastModified))) {
        existing.lastModified = iso;
      }
    }
  }

  const byFamily = new Map<string, NormalizedSlot[]>();
  for (const slot of byPrefix.values()) {
    const group = byFamily.get(slot.family) ?? [];
    group.push(slot);
    byFamily.set(slot.family, group);
  }

  const entries: PlannedSlotEntry[] = [];
  const sortedFamilies = [...byFamily.keys()].sort();
  for (const family of sortedFamilies) {
    const slots = byFamily.get(family) ?? [];
    slots.sort(compareRecencyDesc);
    let versionedIndex = 0;
    for (const slot of slots) {
      let status: SlotStatus;
      let reason: SlotReason;
      if (protectedSet.has(slot.prefix)) {
        status = 'protected';
        reason = 'active-manifest';
      } else if (slot.versioned && versionedIndex < effectiveKeepSlots) {
        status = 'protected';
        reason = 'rollback-window';
      } else {
        status = 'stale';
        reason = 'stale';
      }
      if (slot.versioned) versionedIndex += 1;
      entries.push({
        prefix: slot.prefix,
        family: slot.family,
        status,
        reason,
        ...(slot.lastModified === undefined ? {} : { lastModified: slot.lastModified }),
        objectCount: slot.objectCount,
        totalBytes: slot.totalBytes,
        keys: slot.keys,
      });
    }
  }

  const protectedEntries = entries.filter((entry) => entry.status === 'protected');
  const staleEntries = entries.filter((entry) => entry.status === 'stale');
  const reclaimableObjects = staleEntries.reduce((sum, entry) => sum + entry.objectCount, 0);
  const reclaimableBytes = staleEntries.reduce((sum, entry) => sum + entry.totalBytes, 0);

  return {
    keepSlots: effectiveKeepSlots,
    entries,
    protected: protectedEntries,
    stale: staleEntries,
    reclaimableObjects,
    reclaimableBytes,
  };
};

/** 从 `wasm-foundry/config/` 读取全部线上清单，提取受保护的槽位前缀集合。 */
export const collectProtectedPrefixesFromManifests = (configDir: string): string[] => {
  const candidates = new Set<string>(['lean4-runtime.json', 'lean4-wasm64-runtime.json']);
  if (existsSync(configDir)) {
    for (const entry of readdirSync(configDir)) {
      if (/mathlib.*\.json$/i.test(entry)) {
        candidates.add(entry);
      }
    }
  }

  const protectedPrefixes = new Set<string>();
  for (const filename of candidates) {
    const filePath = join(configDir, filename);
    if (!existsSync(filePath)) continue;
    const manifest = JSON.parse(readFileSync(filePath, 'utf8')) as ReleaseManifestLike;
    if (manifest.mirror?.prefix) {
      const normalized = normalizeSlotPrefix(manifest.mirror.prefix);
      if (normalized) protectedPrefixes.add(normalized);
    }
    const keys: Array<string | undefined> = [
      ...(manifest.assets ?? []).map((asset) => asset.key),
      ...(manifest.extensions ?? []).flatMap((ext) => [
        ...(ext.assets ?? []).map((asset) => asset.key),
        ext.depIndexAsset?.key,
      ]),
    ];
    for (const key of keys) {
      if (!key) continue;
      const slotPrefix = extractSlotPrefixFromKey(key);
      if (slotPrefix) protectedPrefixes.add(slotPrefix);
    }
  }
  return [...protectedPrefixes].sort();
};

export const formatMiB = (bytes: number): string => (bytes / BYTES_PER_MIB).toFixed(2);

/** 生成可输出到 stdout 与 GITHUB_STEP_SUMMARY 的 Markdown 清理报告。 */
export const formatCleanupSummaryMarkdown = (reports: readonly TargetCleanupReport[]): string => {
  const lines: string[] = ['## Stale Slot Cleanup Summary', ''];
  for (const report of reports) {
    const modeLabel = report.dryRun ? 'DRY RUN (no deletions)' : 'EXECUTE (deletions applied)';
    lines.push(`### Target: \`${report.target}\` (\`${report.location}\`)`);
    lines.push('');
    lines.push(
      `- Mode: **${modeLabel}** · Keep slots per family: \`${report.plan.keepSlots}\` · Protected: \`${report.plan.protected.length}\` · Stale: \`${report.plan.stale.length}\``,
    );
    lines.push(
      `- Reclaimable: \`${report.plan.reclaimableObjects}\` objects (\`${formatMiB(report.plan.reclaimableBytes)} MiB\`)` +
        (report.dryRun
          ? ''
          : ` · Deleted: \`${report.deletedObjects}\` objects (\`${formatMiB(report.deletedBytes)} MiB\`)`),
    );
    lines.push('');

    if (report.plan.entries.length === 0) {
      lines.push('_No slot prefixes discovered under `wasm-lean4/`._');
      lines.push('');
      continue;
    }

    lines.push('| Prefix | Family | Status | Reason | Objects | Size (MiB) |');
    lines.push('| --- | --- | --- | --- | ---: | ---: |');
    for (const entry of report.plan.entries) {
      lines.push(
        `| \`${entry.prefix}\` | \`${entry.family}\` | **${entry.status}** | \`${entry.reason}\` | ${entry.objectCount} | ${formatMiB(entry.totalBytes)} |`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n')}`;
};

const defaultRun: CommandRunner = (cmd, args, options = {}) =>
  execFileSync(cmd, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

interface S3ListResponse {
  readonly Contents?: readonly {
    readonly Key?: string;
    readonly Size?: number;
    readonly LastModified?: string;
  }[];
  readonly IsTruncated?: boolean;
  readonly NextContinuationToken?: string;
}

/** 列出 R2 桶 `wasm-lean4/` 下全部槽位及其对象统计。 */
export const listR2SlotPrefixes = (options: {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region?: string;
  readonly runner?: CommandRunner;
}): DiscoveredSlotPrefix[] => {
  const runner = options.runner ?? defaultRun;
  const region = options.region ?? process.env.AWS_REGION ?? 'auto';
  const buckets = new Map<
    string,
    { objectCount: number; totalBytes: number; lastModified?: string; keys: string[] }
  >();

  let continuationToken: string | undefined;
  for (;;) {
    const argv = [
      's3api',
      'list-objects-v2',
      '--bucket',
      options.bucket,
      '--prefix',
      `${RELEASE_KEY_ROOT}/`,
      '--output',
      'json',
      ...(continuationToken ? ['--continuation-token', continuationToken] : []),
    ];
    const raw = runner('aws', buildAwsArgs(argv, { endpoint: options.endpoint, region }));
    const parsed = JSON.parse(raw || '{}') as S3ListResponse;
    for (const item of parsed.Contents ?? []) {
      if (!item.Key) continue;
      const slotPrefix = extractSlotPrefixFromKey(item.Key);
      if (!slotPrefix) continue;
      const acc = buckets.get(slotPrefix) ?? {
        objectCount: 0,
        totalBytes: 0,
        keys: [] as string[],
      };
      acc.objectCount += 1;
      acc.totalBytes += Number(item.Size ?? 0);
      acc.keys.push(item.Key);
      const iso = toIsoTimestamp(item.LastModified);
      if (iso && (!acc.lastModified || Date.parse(iso) > Date.parse(acc.lastModified))) {
        acc.lastModified = iso;
      }
      buckets.set(slotPrefix, acc);
    }
    if (!parsed.IsTruncated || !parsed.NextContinuationToken) break;
    continuationToken = parsed.NextContinuationToken;
  }

  return [...buckets.entries()].map(([prefix, stats]) => ({
    prefix,
    objectCount: stats.objectCount,
    totalBytes: stats.totalBytes,
    ...(stats.lastModified === undefined ? {} : { lastModified: stats.lastModified }),
    keys: stats.keys,
  }));
};

/** 按 S3 `delete-objects` 1000 条批量上限删除过期槽位对象。 */
export const deleteR2SlotPrefixes = (
  staleEntries: readonly PlannedSlotEntry[],
  options: {
    readonly bucket: string;
    readonly endpoint: string;
    readonly region?: string;
    readonly runner?: CommandRunner;
  },
): { readonly deletedObjects: number; readonly deletedBytes: number } => {
  const runner = options.runner ?? defaultRun;
  const region = options.region ?? process.env.AWS_REGION ?? 'auto';
  const allKeys = staleEntries.flatMap((entry) => entry.keys);
  const totalBytes = staleEntries.reduce((sum, entry) => sum + entry.totalBytes, 0);

  const deleteErrors: Array<{ key: string; code: string; message: string }> = [];

  for (let i = 0; i < allKeys.length; i += S3_DELETE_BATCH_LIMIT) {
    const batchNumber = Math.floor(i / S3_DELETE_BATCH_LIMIT) + 1;
    const chunk = allKeys.slice(i, i + S3_DELETE_BATCH_LIMIT);
    const payload = JSON.stringify({
      Objects: chunk.map((Key) => ({ Key })),
      Quiet: true,
    });
    const raw = runner(
      'aws',
      buildAwsArgs(
        [
          's3api',
          'delete-objects',
          '--bucket',
          options.bucket,
          '--delete',
          payload,
          '--output',
          'json',
        ],
        {
          endpoint: options.endpoint,
          region,
        },
      ),
    );
    if (raw.trim().length > 0) {
      interface S3DeleteResponse {
        readonly Errors?: ReadonlyArray<{
          readonly Key?: unknown;
          readonly Code?: unknown;
          readonly Message?: unknown;
        }>;
      }
      let parsed: S3DeleteResponse;
      try {
        parsed = JSON.parse(raw) as S3DeleteResponse;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `R2 delete-objects 批次 ${batchNumber}（${chunk.length} 个对象）返回非法 JSON：${detail}`,
          { cause: error },
        );
      }
      const rawErrors: unknown = parsed.Errors;
      if (parsed.Errors && Array.isArray(rawErrors)) {
        for (const entry of parsed.Errors) {
          deleteErrors.push({
            key: typeof entry.Key === 'string' && entry.Key ? entry.Key : '<unknown>',
            code: typeof entry.Code === 'string' && entry.Code ? entry.Code : 'UnknownError',
            message: typeof entry.Message === 'string' ? entry.Message : '',
          });
        }
      }
    }
  }

  if (deleteErrors.length > 0) {
    const summary = deleteErrors
      .map((err) => `${err.key} (${err.code}${err.message ? `: ${err.message}` : ''})`)
      .join('; ');
    throw new Error(`R2 delete-objects 部分删除失败（${deleteErrors.length} 个对象）：${summary}`);
  }

  return { deletedObjects: allKeys.length, deletedBytes: totalBytes };
};

const measureFileBytes = (filePath: string): number => {
  const stat = statSync(filePath);
  if (stat.size <= 512) {
    const text = readFileSync(filePath, 'utf8');
    if (text.startsWith('version https://git-lfs.github.com/spec/v1')) {
      const sizeMatch = /^size\s+(\d+)\s*$/m.exec(text);
      if (sizeMatch?.[1]) {
        const parsed = Number(sizeMatch[1]);
        if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
      }
    }
  }
  return stat.size;
};

const walkDirectoryStats = (dirPath: string): { objectCount: number; totalBytes: number } => {
  let objectCount = 0;
  let totalBytes = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        objectCount += 1;
        totalBytes += measureFileBytes(full);
      }
    }
  }
  return { objectCount, totalBytes };
};

const runModelScopeCleanup = (options: {
  readonly repo: string;
  readonly repoType: string;
  readonly branch: string;
  readonly token: string;
  readonly protectedPrefixes: readonly string[];
  readonly keepSlots: number;
  readonly dryRun: boolean;
  readonly runner?: CommandRunner;
}): TargetCleanupReport => {
  const runner = options.runner ?? defaultRun;
  const repoPrefix = options.repoType === 'model' ? 'models' : 'datasets';
  const repoUrl = `https://www.modelscope.cn/${repoPrefix}/${options.repo}.git`;
  const credentialHelper = buildModelScopeCredentialHelper();
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    MODELSCOPE_TOKEN: options.token,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
  };

  const work = mkdtempSync(join(tmpdir(), 'modelscope-cleanup-'));
  try {
    const cloneArgs = [
      ...(options.token
        ? ['-c', 'credential.helper=', '-c', `credential.helper=${credentialHelper}`]
        : []),
      'clone',
      '--depth',
      '1',
      '--branch',
      options.branch,
      repoUrl,
      work,
    ];
    runner('git', cloneArgs, { env: gitEnv });

    const releaseDir = join(work, RELEASE_KEY_ROOT);
    const discovered: DiscoveredSlotPrefix[] = [];
    if (existsSync(releaseDir)) {
      for (const entry of readdirSync(releaseDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === '.git') continue;
        const slotPath = join(releaseDir, entry.name);
        const prefix = `${RELEASE_KEY_ROOT}/${entry.name}`;
        const stats = walkDirectoryStats(slotPath);
        let lastModified: string | undefined;
        try {
          const gitDate = runner('git', ['log', '-1', '--format=%cI', '--', prefix], {
            cwd: work,
            env: gitEnv,
          }).trim();
          if (gitDate) lastModified = gitDate;
        } catch {
          // 浅克隆可能无法获取部分历史提交时间，回退到前缀自然排序。
        }
        discovered.push({
          prefix,
          objectCount: stats.objectCount,
          totalBytes: stats.totalBytes,
          ...(lastModified === undefined ? {} : { lastModified }),
        });
      }
    }

    const plan = planSlotCleanup({
      discoveredPrefixes: discovered,
      protectedPrefixes: options.protectedPrefixes,
      keepSlots: options.keepSlots,
    });

    let deletedObjects = 0;
    let deletedBytes = 0;
    if (!options.dryRun && plan.stale.length > 0) {
      if (!options.token) {
        throw new CliError('执行 ModelScope 清理需要设置 MODELSCOPE_TOKEN');
      }
      runner('git', ['config', 'user.name', 'github-actions[bot]'], { cwd: work, env: gitEnv });
      runner(
        'git',
        ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'],
        {
          cwd: work,
          env: gitEnv,
        },
      );
      runner('git', ['config', 'credential.helper', ''], { cwd: work, env: gitEnv });
      runner('git', ['config', '--add', 'credential.helper', credentialHelper], {
        cwd: work,
        env: gitEnv,
      });

      for (const stale of plan.stale) {
        rmSync(join(work, stale.prefix), { recursive: true, force: true });
        deletedObjects += stale.objectCount;
        deletedBytes += stale.totalBytes;
      }

      runner('git', ['add', '-A'], { cwd: work, env: gitEnv });
      const status = runner('git', ['status', '--porcelain'], { cwd: work, env: gitEnv }).trim();
      if (status) {
        runner(
          'git',
          [
            'commit',
            '-m',
            `chore(assets): prune ${plan.stale.length} stale slot(s) (${plan.stale.map((s) => s.prefix).join(', ')})`,
          ],
          { cwd: work, env: gitEnv },
        );
        runner('git', ['push', 'origin', options.branch], { cwd: work, env: gitEnv });
      }
    }

    return {
      target: 'modelscope',
      location: `${repoPrefix}/${options.repo}@${options.branch}`,
      dryRun: options.dryRun,
      plan,
      deletedObjects,
      deletedBytes,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

const SPEC: Record<string, FlagSpec> = {
  target: {
    kind: 'string',
    valueName: 'both|r2|modelscope',
    description: '清理目标（默认 both）',
  },
  'keep-slots': {
    kind: 'number',
    valueName: 'n',
    description: '每个前缀族保留的最近槽位数（默认 2，最小 1）',
  },
  execute: {
    kind: 'boolean',
    description: '显式执行删除（未传时默认 dry-run，不删除任何远端数据）',
  },
  'r2-bucket': {
    kind: 'string',
    valueName: 'bucket',
    description: 'R2 桶名（默认读取 R2_BUCKET 或 lean4-ide-releases）',
  },
  'r2-endpoint': {
    kind: 'string',
    valueName: 'url',
    description: 'R2 S3 Endpoint（默认读取 R2_ENDPOINT）',
  },
  'modelscope-repo': {
    kind: 'string',
    valueName: 'ns/name',
    description: 'ModelScope 仓库（默认读取 MODELSCOPE_REPO 或 HQZMSu/lean4-assets）',
  },
  'config-dir': {
    kind: 'string',
    valueName: 'dir',
    description: '运行时清单目录（默认 wasm-foundry/config）',
  },
};

const foundryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const rawTarget = (optionalString(parsed, 'target') ?? 'both').trim().toLowerCase();
  if (rawTarget !== 'both' && rawTarget !== 'r2' && rawTarget !== 'modelscope') {
    throw new CliError(`--target 只能是 both、r2 或 modelscope，收到 ${rawTarget}`);
  }
  const target: CleanupTarget = rawTarget;

  const keepSlotsFlag = parsed.flags['keep-slots'];
  const keepSlots =
    typeof keepSlotsFlag === 'number' ? Math.max(1, Math.floor(keepSlotsFlag)) : DEFAULT_KEEP_SLOTS;
  const dryRun = parsed.flags.execute !== true;

  const configDir = resolve(foundryRoot, optionalString(parsed, 'config-dir') ?? 'config');
  const protectedPrefixes = collectProtectedPrefixesFromManifests(configDir);
  if (protectedPrefixes.length === 0) {
    throw new CliError(`未能从 ${configDir} 解析到任何受保护的线上清单前缀，拒绝执行清理`);
  }

  const reports: TargetCleanupReport[] = [];

  if (target === 'both' || target === 'r2') {
    const bucket = (
      optionalString(parsed, 'r2-bucket') ??
      process.env.R2_BUCKET ??
      DEFAULT_R2_BUCKET
    ).trim();
    const endpoint = (
      optionalString(parsed, 'r2-endpoint') ??
      process.env.R2_ENDPOINT ??
      ''
    ).trim();
    if (!endpoint) {
      throw new CliError('R2 清理需要提供 --r2-endpoint 或环境变量 R2_ENDPOINT');
    }
    const discovered = listR2SlotPrefixes({ bucket, endpoint });
    const plan = planSlotCleanup({
      discoveredPrefixes: discovered,
      protectedPrefixes,
      keepSlots,
    });
    let deletedObjects = 0;
    let deletedBytes = 0;
    if (!dryRun && plan.stale.length > 0) {
      const result = deleteR2SlotPrefixes(plan.stale, { bucket, endpoint });
      deletedObjects = result.deletedObjects;
      deletedBytes = result.deletedBytes;
    }
    reports.push({
      target: 'r2',
      location: bucket,
      dryRun,
      plan,
      deletedObjects,
      deletedBytes,
    });
  }

  if (target === 'both' || target === 'modelscope') {
    const repo = (
      optionalString(parsed, 'modelscope-repo') ??
      process.env.MODELSCOPE_REPO ??
      DEFAULT_MODELSCOPE_REPO
    ).trim();
    const repoType = (process.env.MODELSCOPE_REPO_TYPE ?? 'dataset').trim();
    const token = (process.env.MODELSCOPE_TOKEN ?? '').trim();
    reports.push(
      runModelScopeCleanup({
        repo,
        repoType,
        branch: 'master',
        token,
        protectedPrefixes,
        keepSlots,
        dryRun,
      }),
    );
  }

  const markdown = formatCleanupSummaryMarkdown(reports);
  process.stdout.write(`${markdown}\n`);
  const summaryFile = process.env.GITHUB_STEP_SUMMARY?.trim();
  if (summaryFile) {
    appendFileSync(summaryFile, `${markdown}\n`, 'utf8');
  }
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
