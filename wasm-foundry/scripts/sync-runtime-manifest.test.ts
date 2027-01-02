import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { computeRuntimeCacheKey } from './lib/cache-key.ts';
import {
  mergeRuntimeManifest,
  syncRuntimeManifestFile,
  type RuntimeManifest,
} from './sync-runtime-manifest.ts';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'sync-runtime-manifest.ts');

const makeWasm64 = (
  cacheKey: string,
  extensions?: RuntimeManifest['extensions'],
): RuntimeManifest => ({
  schemaVersion: 1,
  experimental: true,
  arch: 'wasm64',
  leanVersion: '4.36.0',
  cacheKey,
  runtime: 'Lean 4.36.0 Init (wasm64 experimental)',
  assets: [
    {
      name: 'lean-lsp-adapted.mjs',
      key: 'wasm-lean4/4.36.0-wasm64/lean-lsp-adapted.mjs',
      bytes: 100,
      sha256: 'a'.repeat(64),
      contentType: 'text/javascript',
    },
  ],
  ...(extensions ? { extensions } : {}),
});

describe('sync-runtime-manifest', () => {
  it('更新同 id 扩展并保留目标仓独立维护的 mathlib-full 扩展', () => {
    const source = makeWasm64('w64-new00001', [
      {
        id: 'std',
        label: 'Std / Lean',
        requires: [],
        assets: [{ name: 'lean-std-64.index.json', key: 'wasm-lean4/4.36.0-wasm64/new-std.json' }],
      },
    ]);
    const target = makeWasm64('w64-old00000', [
      {
        id: 'std',
        label: 'Std / Lean',
        requires: [],
        assets: [{ name: 'lean-std-64.index.json', key: 'wasm-lean4/4.36.0-wasm64/old-std.json' }],
      },
      {
        id: 'mathlib-full',
        label: 'Mathlib 4',
        mode: 'on-demand',
        requires: ['std'],
        assets: [{ name: 'mathlib-full.index.json', key: 'wasm-lean4/4.36.0-wasm64/mf.json' }],
      },
    ]);

    const result = mergeRuntimeManifest(source, target);
    expect(result.changed).toBe(true);
    expect(result.oldCacheKey).toBe('w64-old00000');
    const expectedCacheKey = computeRuntimeCacheKey(
      'wasm64',
      result.manifest.assets,
      result.manifest.extensions,
    );
    expect(result.newCacheKey).toBe(expectedCacheKey);
    expect(result.newCacheKey).not.toBe('w64-new00001');
    expect(result.updatedExtensions).toEqual(['std']);
    expect(result.preservedExtensions).toEqual(['mathlib-full']);
    expect(result.addedExtensions).toEqual([]);
    expect(result.manifest.extensions?.map((ext) => ext.id)).toEqual(['std', 'mathlib-full']);
    expect(result.manifest.extensions?.[0]?.assets[0]?.key).toBe(
      `wasm-lean4/4.36.0-${result.newCacheKey}/new-std.json`,
    );
    expect(result.manifest.assets[0]?.key).toBe(
      `wasm-lean4/4.36.0-${result.newCacheKey}/lean-lsp-adapted.mjs`,
    );
    expect(result.manifest.extensions?.[1]?.mode).toBe('on-demand');

    // 再次合并应完全幂等
    const second = mergeRuntimeManifest(source, result.manifest);
    expect(second.changed).toBe(false);
    expect(second.newCacheKey).toBe(result.newCacheKey);
  });

  it('支持排除仓库本地资产与显式移除旧扩展', () => {
    const source: RuntimeManifest = {
      cacheKey: 'z-new',
      assets: [
        { name: 'lean.mjs', key: 'wasm-lean4/4.36.0/lean.mjs' },
        {
          name: 'runner-worker.js',
          key: 'wasm-lean4/4.36.0/runner-worker.js',
          local: 'scripts/assets/runner-worker.js',
        },
      ],
      extensions: [
        { id: 'std', assets: [{ name: 'lean-std.index.json', key: 'k/std' }] },
        { id: 'batteries', assets: [{ name: 'lean-batteries.index.json', key: 'k/bat' }] },
      ],
    };
    const target: RuntimeManifest = {
      cacheKey: 'z-old',
      assets: [{ name: 'lean.mjs', key: 'wasm-lean4/4.36.0/lean.mjs' }],
      extensions: [
        { id: 'std', assets: [{ name: 'lean-std.index.json', key: 'k/old-std' }] },
        { id: 'legacy', assets: [{ name: 'legacy.index.json', key: 'k/legacy' }] },
      ],
    };

    const result = mergeRuntimeManifest(source, target, {
      excludeLocalAssets: true,
      dropExtensions: ['legacy'],
    });
    expect(result.manifest.assets.map((a) => a.name)).toEqual(['lean.mjs']);
    expect(result.manifest.extensions?.map((e) => e.id)).toEqual(['std', 'batteries']);
    expect(result.droppedExtensions).toEqual(['legacy']);
    expect(result.addedExtensions).toEqual(['batteries']);
    // 裁剪本地资产后必须按实际发布资产重算 cacheKey，避免跨仓缓存键碰撞。
    expect(result.newCacheKey).toBe(
      computeRuntimeCacheKey('wasm32', result.manifest.assets, result.manifest.extensions),
    );
    expect(result.newCacheKey).not.toBe('z-new');
  });

  it('拒绝跨架构合并（wasm32 vs wasm64）', () => {
    const wasm32: RuntimeManifest = {
      cacheKey: 'z-1',
      assets: [{ name: 'lean.mjs', key: 'wasm-lean4/4.36.0/lean.mjs' }],
    };
    const wasm64 = makeWasm64('w64-1');
    expect(() => mergeRuntimeManifest(wasm32, wasm64)).toThrow(/架构不匹配/);
  });

  it('syncRuntimeManifestFile 支持 dryRun 与幂等写盘', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-manifest-'));
    try {
      const sourcePath = join(dir, 'source.json');
      const targetPath = join(dir, 'target.json');
      const source = makeWasm64('w64-next', [
        { id: 'std', assets: [{ name: 'std.index.json', key: 'k/std-next' }] },
      ]);
      const target = makeWasm64('w64-prev', [
        { id: 'std', assets: [{ name: 'std.index.json', key: 'k/std-prev' }] },
        { id: 'mathlib-full', assets: [{ name: 'mf.index.json', key: 'k/mf' }] },
      ]);
      writeFileSync(sourcePath, `${JSON.stringify(source, null, 2)}\n`);
      writeFileSync(targetPath, `${JSON.stringify(target, null, 2)}\n`);

      const dry = syncRuntimeManifestFile({ sourcePath, targetPath, dryRun: true });
      expect(dry.changed).toBe(true);
      expect(JSON.parse(readFileSync(targetPath, 'utf8')).cacheKey).toBe('w64-prev');

      const applied = syncRuntimeManifestFile({ sourcePath, targetPath });
      expect(applied.changed).toBe(true);
      const written = JSON.parse(readFileSync(targetPath, 'utf8')) as RuntimeManifest;
      expect(written.cacheKey).toBe(applied.newCacheKey);
      expect(written.cacheKey).not.toBe('w64-next');
      expect(written.extensions?.map((e) => e.id)).toEqual(['std', 'mathlib-full']);

      const noop = syncRuntimeManifestFile({ sourcePath, targetPath });
      expect(noop.changed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('staging 清单在缺少 ref 或 ref 为空字符串时 fail-closed 抛错，显式传入 exp/* ref 时保留 staging 前缀', () => {
    const stagingSource = {
      arch: 'wasm64',
      cacheKey: 'old-staging-key',
      mirror: { prefix: 'wasm-lean4-staging/exp-demo/4.36.0-old-staging-key' },
      assets: [
        {
          name: 'lean.wasm.zst',
          key: 'wasm-lean4-staging/exp-demo/4.36.0-old-staging-key/lean.wasm.zst',
          sha256: 'a'.repeat(64),
          bytes: 123,
        },
      ],
    };

    expect(() => mergeRuntimeManifest(stagingSource, undefined)).toThrow(/wasm-lean4-staging/);
    expect(() => mergeRuntimeManifest(stagingSource, undefined, { ref: '   ' })).toThrow(
      /wasm-lean4-staging/,
    );

    const merged = mergeRuntimeManifest(stagingSource, undefined, {
      ref: 'refs/heads/exp/demo',
    });
    expect(merged.manifest.assets[0]?.key).toBe(
      `wasm-lean4-staging/exp-demo/4.36.0-${merged.newCacheKey}/lean.wasm.zst`,
    );
    expect((merged.manifest.mirror as { prefix: string }).prefix).toBe(
      `wasm-lean4-staging/exp-demo/4.36.0-${merged.newCacheKey}`,
    );
  });

  it('扩展仅 depIndexAsset.key 携带 wasm-lean4-staging 前缀时同样在缺 ref 时 fail-closed', () => {
    const stagingDepIndexSource = {
      arch: 'wasm64',
      cacheKey: 'old-dep-key',
      assets: [
        {
          name: 'lean.wasm.zst',
          key: 'wasm-lean4/4.36.0-old-dep-key/lean.wasm.zst',
          sha256: 'a'.repeat(64),
          bytes: 123,
        },
      ],
      extensions: [
        {
          id: 'mathlib-full',
          arch: 'wasm64',
          mode: 'on-demand',
          assets: [
            {
              name: 'mathlib-full.index.json',
              key: 'wasm-lean4/4.36.0-old-dep-key/mathlib-full.index.json',
              sha256: 'b'.repeat(64),
              bytes: 456,
            },
          ],
          depIndexAsset: {
            name: 'mathlib-full.deps.json',
            key: 'wasm-lean4-staging/exp-demo/4.36.0-old-dep-key/mathlib-full.deps.json',
            sha256: 'c'.repeat(64),
            bytes: 789,
          },
        },
      ],
    };

    expect(() => mergeRuntimeManifest(stagingDepIndexSource, undefined)).toThrow(
      /wasm-lean4-staging/,
    );
  });

  it('带前导斜杠或首尾空白的 staging 前缀在缺 ref 时同样 fail-closed 拦截静默升生产', () => {
    const slashSource = {
      arch: 'wasm64',
      cacheKey: 'old-staging-slash',
      mirror: { prefix: '///wasm-lean4-staging/exp-demo/4.36.0-old-staging-slash' },
      assets: [
        {
          name: 'lean.wasm.zst',
          key: '  /wasm-lean4-staging/exp-demo/4.36.0-old-staging-slash/lean.wasm.zst  ',
          sha256: 'a'.repeat(64),
          bytes: 123,
        },
      ],
    };
    expect(() => mergeRuntimeManifest(slashSource, undefined)).toThrow(/wasm-lean4-staging/);
    expect(() => mergeRuntimeManifest(slashSource, undefined, { ref: '   ' })).toThrow(
      /wasm-lean4-staging/,
    );

    const spaceOnlyPrefix = {
      arch: 'wasm64',
      cacheKey: 'old-staging-space',
      mirror: { prefix: '  wasm-lean4-staging/exp-demo/4.36.0-old-staging-space  ' },
      assets: [
        {
          name: 'lean.wasm.zst',
          key: 'wasm-lean4/4.36.0-old-staging-space/lean.wasm.zst',
          sha256: 'a'.repeat(64),
          bytes: 123,
        },
      ],
    };
    expect(() => mergeRuntimeManifest(spaceOnlyPrefix, undefined)).toThrow(/wasm-lean4-staging/);
  });

  it('保留扩展的资产 key 发生漂移时准确报告 changed=true、不原地篡改入参且 --check 非零退出', () => {
    const source = makeWasm64('w64-base', [
      {
        id: 'std',
        label: 'Std / Lean',
        requires: [],
        assets: [
          {
            name: 'lean-std-64.index.json',
            key: 'wasm-lean4/4.36.0-w64-base/std.json',
            bytes: 120,
            sha256: 'b'.repeat(64),
          },
        ],
      },
    ]);
    const synced = mergeRuntimeManifest(
      source,
      makeWasm64('w64-base', [
        {
          id: 'std',
          label: 'Std / Lean',
          requires: [],
          assets: [
            {
              name: 'lean-std-64.index.json',
              key: 'wasm-lean4/4.36.0-w64-base/std.json',
              bytes: 120,
              sha256: 'b'.repeat(64),
            },
          ],
        },
        {
          id: 'mathlib-full',
          label: 'Mathlib 4',
          mode: 'on-demand',
          requires: ['std'],
          assets: [
            {
              name: 'mathlib-full.index.json',
              key: 'wasm-lean4/4.36.0-w64-base/mf.json',
              bytes: 240,
              sha256: 'c'.repeat(64),
            },
          ],
          depIndexAsset: {
            name: 'mathlib-full.deps.json',
            key: 'wasm-lean4/4.36.0-w64-base/mf.deps.json',
            bytes: 80,
            sha256: 'd'.repeat(64),
          },
        },
      ]),
    );

    // 构造仅保留扩展 key 漂移的目标清单（顶层 assets 与 cacheKey 均已匹配）
    const driftedTarget = structuredClone(synced.manifest) as unknown as {
      extensions: Array<{
        assets: Array<{ key: string }>;
        depIndexAsset?: { key: string };
      }>;
    };
    const originalAssetKey = 'wasm-lean4/stale-prefix/mf.json';
    const originalDepKey = 'wasm-lean4/stale-prefix/mf.deps.json';
    driftedTarget.extensions[1]!.assets[0]!.key = originalAssetKey;
    driftedTarget.extensions[1]!.depIndexAsset!.key = originalDepKey;

    const merged = mergeRuntimeManifest(source, driftedTarget);
    expect(merged.changed).toBe(true);
    // 调用方传入的 target 对象不得被原地修改
    expect(driftedTarget.extensions[1]!.assets[0]!.key).toBe(originalAssetKey);
    expect(driftedTarget.extensions[1]!.depIndexAsset!.key).toBe(originalDepKey);
    expect(merged.manifest.extensions?.[1]?.assets[0]?.key).toBe(
      `wasm-lean4/4.36.0-${merged.newCacheKey}/mf.json`,
    );

    const dir = mkdtempSync(join(tmpdir(), 'sync-manifest-drift-'));
    try {
      const sourcePath = join(dir, 'source.json');
      const targetPath = join(dir, 'target.json');
      writeFileSync(sourcePath, `${JSON.stringify(source, null, 2)}\n`);
      writeFileSync(targetPath, `${JSON.stringify(driftedTarget, null, 2)}\n`);

      const cli = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--source', sourcePath, '--target', targetPath, '--check'],
        {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_REF: 'refs/heads/main' },
        },
      );
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain('存在漂移');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
