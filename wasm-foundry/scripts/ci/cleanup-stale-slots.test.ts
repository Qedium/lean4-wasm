import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  classifySlotFamily,
  collectProtectedPrefixesFromManifests,
  deleteR2SlotPrefixes,
  extractSlotPrefixFromKey,
  formatCleanupSummaryMarkdown,
  listR2SlotPrefixes,
  planSlotCleanup,
  type CommandRunner,
  type PlannedSlotEntry,
} from './cleanup-stale-slots.ts';

describe('extractSlotPrefixFromKey & classifySlotFamily', () => {
  it('提取生产与 staging 槽位前缀并区分通道族', () => {
    expect(extractSlotPrefixFromKey('wasm-lean4/4.36.0-z95e59062/lean.mjs')).toBe(
      'wasm-lean4/4.36.0-z95e59062',
    );
    expect(extractSlotPrefixFromKey('wasm-lean4/4.36.0-w64-daa8b4b1/extensions/std/a.pack')).toBe(
      'wasm-lean4/4.36.0-w64-daa8b4b1',
    );
    expect(extractSlotPrefixFromKey('wasm-lean4-staging/exp-foo/4.36.0-w64-abc123/lean.mjs')).toBe(
      'wasm-lean4-staging/exp-foo/4.36.0-w64-abc123',
    );

    expect(classifySlotFamily('wasm-lean4/4.36.0')).toBe('wasm-lean4:wasm32');
    expect(classifySlotFamily('wasm-lean4/4.36.0-z95e59062')).toBe('wasm-lean4:wasm32');
    expect(classifySlotFamily('wasm-lean4/4.36.0-w64-daa8b4b1')).toBe('wasm-lean4:wasm64');
    expect(classifySlotFamily('wasm-lean4/4.36.0-wasm64')).toBe('wasm-lean4:wasm64');
    expect(classifySlotFamily('wasm-lean4/4.36.0-rc2-wasm64')).toBe('wasm-lean4:wasm64');
    expect(classifySlotFamily('wasm-lean4/4.36.0-wasm64-abc12345')).toBe('wasm-lean4:wasm64');
    expect(classifySlotFamily('wasm-lean4/4.36.0-mathlib-11223344')).toBe('wasm-lean4:mathlib');
    expect(classifySlotFamily('wasm-lean4-staging/exp-foo/4.36.0-wasm64')).toBe(
      'wasm-lean4-staging:exp-foo:wasm64',
    );
    expect(classifySlotFamily('wasm-lean4-staging/exp-foo/4.36.0-w64-abc123')).toBe(
      'wasm-lean4-staging:exp-foo:wasm64',
    );
    expect(classifySlotFamily('wasm-lean4-staging/exp-foo/4.36.0-z95e59062')).toBe(
      'wasm-lean4-staging:exp-foo:wasm32',
    );
  });
});

describe('planSlotCleanup', () => {
  it('即使 keepSlots=1 且线上清单指向较旧槽位，也绝不删除 active-manifest 槽位', () => {
    const plan = planSlotCleanup({
      discoveredPrefixes: [
        {
          prefix: 'wasm-lean4/4.37.0-newest',
          lastModified: '2026-12-18T10:00:00Z',
          objectCount: 10,
          totalBytes: 50 * 1024 * 1024,
        },
        {
          prefix: 'wasm-lean4/4.36.0-active',
          lastModified: '2026-12-15T10:00:00Z',
          objectCount: 10,
          totalBytes: 40 * 1024 * 1024,
        },
        {
          prefix: 'wasm-lean4/4.35.0-ancient',
          lastModified: '2026-12-01T10:00:00Z',
          objectCount: 8,
          totalBytes: 30 * 1024 * 1024,
        },
      ],
      protectedPrefixes: ['wasm-lean4/4.36.0-active'],
      keepSlots: 1,
    });

    expect(plan.keepSlots).toBe(1);
    const active = plan.entries.find((e) => e.prefix === 'wasm-lean4/4.36.0-active');
    const newest = plan.entries.find((e) => e.prefix === 'wasm-lean4/4.37.0-newest');
    const ancient = plan.entries.find((e) => e.prefix === 'wasm-lean4/4.35.0-ancient');

    expect(active?.status).toBe('protected');
    expect(active?.reason).toBe('active-manifest');
    expect(newest?.status).toBe('protected');
    expect(newest?.reason).toBe('rollback-window');
    expect(ancient?.status).toBe('stale');
    expect(ancient?.reason).toBe('stale');

    expect(plan.stale.map((e) => e.prefix)).toEqual(['wasm-lean4/4.35.0-ancient']);
    expect(plan.reclaimableObjects).toBe(8);
    expect(plan.reclaimableBytes).toBe(30 * 1024 * 1024);
  });

  it('默认 keepSlots=2 在每个通道族内保留当前槽位与前一个回滚槽位，标记更旧与未知前缀为 stale', () => {
    const plan = planSlotCleanup({
      discoveredPrefixes: [
        'wasm-lean4/4.36.0-z95e59062',
        'wasm-lean4/4.35.0-prev32',
        'wasm-lean4/4.34.0-old32',
        'wasm-lean4/legacy-unknown',
        'wasm-lean4/4.36.0-w64-daa8b4b1',
        'wasm-lean4/4.35.0-w64-prev64',
        'wasm-lean4/4.34.0-w64-old64',
      ],
      protectedPrefixes: ['wasm-lean4/4.36.0-z95e59062', 'wasm-lean4/4.36.0-w64-daa8b4b1'],
    });

    expect(plan.keepSlots).toBe(2);
    expect(plan.protected.map((e) => [e.prefix, e.reason])).toEqual([
      ['wasm-lean4/4.36.0-z95e59062', 'active-manifest'],
      ['wasm-lean4/4.35.0-prev32', 'rollback-window'],
      ['wasm-lean4/4.36.0-w64-daa8b4b1', 'active-manifest'],
      ['wasm-lean4/4.35.0-w64-prev64', 'rollback-window'],
    ]);
    expect(plan.stale.map((e) => e.prefix).sort()).toEqual([
      'wasm-lean4/4.34.0-old32',
      'wasm-lean4/4.34.0-w64-old64',
      'wasm-lean4/legacy-unknown',
    ]);
  });

  it('keepSlots 小于 1 时自动钳制为最小 1', () => {
    const plan = planSlotCleanup({
      discoveredPrefixes: ['wasm-lean4/4.36.0-a', 'wasm-lean4/4.35.0-b'],
      protectedPrefixes: [],
      keepSlots: 0,
    });
    expect(plan.keepSlots).toBe(1);
    expect(plan.protected).toHaveLength(1);
    expect(plan.stale).toHaveLength(1);
  });

  it('混合旧版 -wasm64 与不可变 -w64- 槽位时归入 wasm64 族，不挤占 wasm32 回滚窗口', () => {
    const plan = planSlotCleanup({
      discoveredPrefixes: [
        { prefix: 'wasm-lean4/4.36.0-z95e59062', lastModified: '2026-12-18T10:00:00Z' },
        { prefix: 'wasm-lean4/4.35.0-z11111111', lastModified: '2026-12-12T10:00:00Z' },
        { prefix: 'wasm-lean4/4.34.0-z00000000', lastModified: '2026-12-01T10:00:00Z' },
        { prefix: 'wasm-lean4/4.36.0', lastModified: '2026-12-16T10:00:00Z' },
        { prefix: 'wasm-lean4/4.36.0-w64-daa8b4b1', lastModified: '2026-12-18T12:00:00Z' },
        { prefix: 'wasm-lean4/4.36.0-wasm64', lastModified: '2026-12-17T12:00:00Z' },
        { prefix: 'wasm-lean4/4.36.0-rc2-wasm64', lastModified: '2026-12-14T12:00:00Z' },
      ],
      protectedPrefixes: ['wasm-lean4/4.36.0-z95e59062', 'wasm-lean4/4.36.0-w64-daa8b4b1'],
      keepSlots: 2,
    });

    const familyByPrefix = new Map(plan.entries.map((e) => [e.prefix, e.family]));
    expect(familyByPrefix.get('wasm-lean4/4.36.0-z95e59062')).toBe('wasm-lean4:wasm32');
    expect(familyByPrefix.get('wasm-lean4/4.36.0')).toBe('wasm-lean4:wasm32');
    expect(familyByPrefix.get('wasm-lean4/4.36.0-w64-daa8b4b1')).toBe('wasm-lean4:wasm64');
    expect(familyByPrefix.get('wasm-lean4/4.36.0-wasm64')).toBe('wasm-lean4:wasm64');
    expect(familyByPrefix.get('wasm-lean4/4.36.0-rc2-wasm64')).toBe('wasm-lean4:wasm64');

    expect(plan.protected.map((e) => [e.prefix, e.family, e.reason])).toEqual([
      ['wasm-lean4/4.36.0-z95e59062', 'wasm-lean4:wasm32', 'active-manifest'],
      ['wasm-lean4/4.35.0-z11111111', 'wasm-lean4:wasm32', 'rollback-window'],
      ['wasm-lean4/4.36.0-w64-daa8b4b1', 'wasm-lean4:wasm64', 'active-manifest'],
      ['wasm-lean4/4.36.0-wasm64', 'wasm-lean4:wasm64', 'rollback-window'],
    ]);
    expect(plan.stale.map((e) => e.prefix).sort()).toEqual([
      'wasm-lean4/4.34.0-z00000000',
      'wasm-lean4/4.36.0',
      'wasm-lean4/4.36.0-rc2-wasm64',
    ]);
  });
});

describe('collectProtectedPrefixesFromManifests', () => {
  it('收集 runtime、wasm64 与 mathlib 清单中的所有受保护前缀', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cleanup-manifests-'));
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'lean4-runtime.json'),
        JSON.stringify({
          mirror: { prefix: 'wasm-lean4/4.36.0-z95e59062' },
          assets: [{ name: 'lean.mjs', key: 'wasm-lean4/4.36.0-z95e59062/lean.mjs' }],
        }),
      );
      writeFileSync(
        join(dir, 'lean4-wasm64-runtime.json'),
        JSON.stringify({
          mirror: { prefix: 'wasm-lean4/4.36.0-w64-daa8b4b1' },
          assets: [{ name: 'lean.mjs', key: 'wasm-lean4/4.36.0-w64-daa8b4b1/lean.mjs' }],
        }),
      );
      writeFileSync(
        join(dir, 'lean4-mathlib.json'),
        JSON.stringify({
          extensions: [
            {
              id: 'mathlib',
              assets: [
                {
                  name: 'mathlib.index.json',
                  key: 'wasm-lean4/4.36.0-mathlib-aa11bb22/extensions/mathlib/mathlib.index.json',
                },
              ],
            },
          ],
        }),
      );

      expect(collectProtectedPrefixesFromManifests(dir)).toEqual([
        'wasm-lean4/4.36.0-mathlib-aa11bb22',
        'wasm-lean4/4.36.0-w64-daa8b4b1',
        'wasm-lean4/4.36.0-z95e59062',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('formatCleanupSummaryMarkdown', () => {
  it('渲染包含受保护/过期槽位与可回收 MiB 的 Markdown 表格', () => {
    const plan = planSlotCleanup({
      discoveredPrefixes: [
        {
          prefix: 'wasm-lean4/4.36.0-cur',
          lastModified: '2026-12-18T00:00:00Z',
          objectCount: 5,
          totalBytes: 10 * 1024 * 1024,
        },
        {
          prefix: 'wasm-lean4/4.35.0-prev',
          lastModified: '2026-12-10T00:00:00Z',
          objectCount: 5,
          totalBytes: 10 * 1024 * 1024,
        },
        {
          prefix: 'wasm-lean4/4.34.0-stale',
          lastModified: '2026-12-01T00:00:00Z',
          objectCount: 4,
          totalBytes: 12 * 1024 * 1024,
        },
      ],
      protectedPrefixes: ['wasm-lean4/4.36.0-cur'],
      keepSlots: 2,
    });

    const md = formatCleanupSummaryMarkdown([
      {
        target: 'r2',
        location: 'lean4-ide-releases',
        dryRun: true,
        plan,
        deletedObjects: 0,
        deletedBytes: 0,
      },
    ]);

    expect(md).toContain('## Stale Slot Cleanup Summary');
    expect(md).toContain('DRY RUN (no deletions)');
    expect(md).toContain('`wasm-lean4/4.36.0-cur`');
    expect(md).toContain('`active-manifest`');
    expect(md).toContain('`rollback-window`');
    expect(md).toContain('`wasm-lean4/4.34.0-stale`');
    expect(md).toContain('12.00 MiB');
  });
});

describe('R2 list & batch delete helpers', () => {
  it('分页列出 R2 对象并按槽位聚合，再分批删除过期对象', () => {
    const calls: string[][] = [];
    const runner = vi.fn<CommandRunner>((_cmd, args) => {
      calls.push([...args]);
      if (args.includes('list-objects-v2') && !args.includes('--continuation-token')) {
        return JSON.stringify({
          IsTruncated: true,
          NextContinuationToken: 'tok-2',
          Contents: [
            {
              Key: 'wasm-lean4/4.36.0-cur/a.bin',
              Size: 1024,
              LastModified: '2026-12-18T00:00:00Z',
            },
          ],
        });
      }
      if (args.includes('list-objects-v2') && args.includes('tok-2')) {
        return JSON.stringify({
          IsTruncated: false,
          Contents: [
            {
              Key: 'wasm-lean4/4.34.0-old/b.bin',
              Size: 2048,
              LastModified: '2026-11-01T00:00:00Z',
            },
          ],
        });
      }
      return JSON.stringify({ Deleted: [{ Key: 'wasm-lean4/4.34.0-old/b.bin' }] });
    });

    const discovered = listR2SlotPrefixes({
      bucket: 'lean4-ide-releases',
      endpoint: 'https://example.r2.cloudflarestorage.com',
      runner,
    });
    expect(discovered).toHaveLength(2);

    const plan = planSlotCleanup({
      discoveredPrefixes: discovered,
      protectedPrefixes: ['wasm-lean4/4.36.0-cur'],
      keepSlots: 1,
    });
    expect(plan.stale).toHaveLength(1);

    const deleted = deleteR2SlotPrefixes(plan.stale, {
      bucket: 'lean4-ide-releases',
      endpoint: 'https://example.r2.cloudflarestorage.com',
      runner,
    });
    expect(deleted).toEqual({ deletedObjects: 1, deletedBytes: 2048 });
    const deleteCall = calls.find((args) => args.includes('delete-objects'));
    expect(deleteCall).toBeDefined();
    expect(deleteCall).toContain('--output');
    expect(deleteCall).toContain('json');
  });

  it('delete-objects 跨批次收集部分 Errors 且不中断健康批次，最终 fail-closed 抛错', () => {
    const keys = Array.from({ length: 1001 }, (_, idx) => `wasm-lean4/4.34.0-old/file-${idx}.bin`);
    const stale: PlannedSlotEntry[] = [
      {
        prefix: 'wasm-lean4/4.34.0-old',
        objectCount: keys.length,
        totalBytes: keys.length * 10,
        lastModified: '2026-11-01T00:00:00Z',
        keys,
        family: 'wasm32',
        status: 'stale',
        reason: 'stale',
      },
    ];
    let batchCount = 0;
    const runner = vi.fn<CommandRunner>(() => {
      batchCount += 1;
      if (batchCount === 1) {
        return JSON.stringify({
          Errors: [
            {
              Key: 'wasm-lean4/4.34.0-old/file-0.bin',
              Code: 'AccessDenied',
              Message: 'Denied',
            },
          ],
        });
      }
      return JSON.stringify({
        Errors: [
          {
            Key: 'wasm-lean4/4.34.0-old/file-1000.bin',
            Code: 'InternalError',
            Message: 'Retry later',
          },
        ],
      });
    });

    expect(() =>
      deleteR2SlotPrefixes(stale, {
        bucket: 'lean4-ide-releases',
        endpoint: 'https://example.r2.cloudflarestorage.com',
        runner,
      }),
    ).toThrow(/部分删除失败（2 个对象）.*file-0\.bin.*AccessDenied.*file-1000\.bin.*InternalError/);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('delete-objects 允许空 stdout，但遇到非法 JSON 时附带批次上下文抛错', () => {
    const stale: PlannedSlotEntry[] = [
      {
        prefix: 'wasm-lean4/4.34.0-old',
        objectCount: 1,
        totalBytes: 512,
        lastModified: '2026-11-01T00:00:00Z',
        keys: ['wasm-lean4/4.34.0-old/a.bin'],
        family: 'wasm32',
        status: 'stale',
        reason: 'stale',
      },
    ];
    const emptyRunner = vi.fn<CommandRunner>(() => '');
    expect(
      deleteR2SlotPrefixes(stale, {
        bucket: 'lean4-ide-releases',
        endpoint: 'https://example.r2.cloudflarestorage.com',
        runner: emptyRunner,
      }),
    ).toEqual({ deletedObjects: 1, deletedBytes: 512 });

    const brokenRunner = vi.fn<CommandRunner>(() => '{not-json');
    expect(() =>
      deleteR2SlotPrefixes(stale, {
        bucket: 'lean4-ide-releases',
        endpoint: 'https://example.r2.cloudflarestorage.com',
        runner: brokenRunner,
      }),
    ).toThrow(/批次 1（1 个对象）返回非法 JSON/);
  });
});
