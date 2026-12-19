import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeRuntimeCacheKey } from './lib/cache-key.ts';
import {
  MAX_COMPRESSED_BYTES,
  validateAssetEntry,
  validateExtensionList,
  validateManifest,
} from './verify-manifest.mjs';

const root = resolve(import.meta.dirname, '..');
const sha = (char) => char.repeat(64);

const baseAsset = (overrides = {}) => ({
  name: 'lean.mjs',
  key: 'wasm-lean4/4.36.0/lean.mjs',
  source: 'lean.mjs',
  bytes: 123,
  sha256: sha('a'),
  contentType: 'text/javascript',
  ...overrides,
});

const makeWasm32 = (overrides = {}) => {
  const assets = overrides.assets ?? [baseAsset()];
  const extensions = overrides.extensions;
  const manifest = {
    schemaVersion: 1,
    arch: 'wasm32',
    leanVersion: '4.36.0',
    cacheKey: computeRuntimeCacheKey('wasm32', assets, extensions ?? []),
    runtime: 'Lean 4.36.0 Init',
    primary: { label: 'Pages', baseUrl: '/cdn/' },
    fallback: { label: 'GitHub release', baseUrl: 'https://example.com/release/' },
    mirror: {
      label: 'ModelScope',
      baseUrl: 'https://modelscope.cn/datasets/x/y/resolve/master/',
      prefix: 'wasm-lean4/4.36.0',
    },
    assets,
    ...overrides,
  };
  return manifest;
};

describe('verify-manifest', () => {
  it('仓库内两份正式清单通过校验', async () => {
    for (const [file, arch] of [
      ['config/lean4-runtime.json', 'wasm32'],
      ['config/lean4-wasm64-runtime.json', 'wasm64'],
    ]) {
      const manifest = JSON.parse(await readFile(resolve(root, file), 'utf8'));
      const errors = await validateManifest(manifest, { arch, rootDir: root });
      expect(errors).toEqual([]);
    }
  });

  it('拒绝 cacheKey 与资产不一致', async () => {
    const manifest = makeWasm32({ cacheKey: 'z00000000' });
    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: root });
    expect(errors.some((error) => error.includes('cacheKey'))).toBe(true);
  });

  it('兼容权威源仅基于顶层 assets 计算的 cacheKey', async () => {
    const assets = [baseAsset()];
    const extensions = [
      {
        id: 'ext',
        label: 'Ext',
        prefix: 'wasm-lean4/4.36.0/ext',
        requires: [],
        assets: [
          {
            name: 'ext.index.json',
            key: 'wasm-lean4/4.36.0/ext/ext.index.json',
            bytes: 10,
            sha256: sha('b'),
            contentType: 'application/json',
          },
        ],
      },
    ];
    const manifest = makeWasm32({
      assets,
      extensions,
      cacheKey: computeRuntimeCacheKey('wasm32', assets, []),
    });
    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: root });
    expect(errors).toEqual([]);
  });

  it('拒绝超过 25 MiB 压缩后上限的资产', async () => {
    const huge = baseAsset({ bytes: MAX_COMPRESSED_BYTES + 1 });
    const manifest = makeWasm32({ assets: [huge] });
    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: root });
    expect(errors.some((error) => error.includes('25 MiB'))).toBe(true);
  });

  it('校验 extension.mode、depIndexAsset 与 25 MiB 上限', () => {
    const errors = [];
    const record = (message) => errors.push(message);
    const keys = new Set(['wasm-lean4/4.36.0/lean.mjs']);
    const dep = {
      name: 'mathlib-ondemand-index.json.zst',
      key: 'wasm-lean4/4.36.0/extensions/mathlib-ondemand-index.json.zst',
      bytes: 10,
      sha256: sha('b'),
      contentType: 'application/octet-stream',
      encoding: 'zstd',
      uncompressedBytes: 20,
      uncompressedSha256: sha('c'),
    };
    validateExtensionList(
      [
        {
          id: 'mathlib-full',
          label: 'Mathlib',
          requires: [],
          mode: 'on-demand',
          depIndexAsset: dep,
          assets: [
            {
              name: 'lean-mathlib-full-64.index.json',
              key: 'wasm-lean4/4.36.0/extensions/lean-mathlib-full-64.index.json',
              bytes: 10,
              sha256: sha('d'),
              contentType: 'application/json',
            },
          ],
        },
      ],
      [...keys],
      record,
      { requirePrefix: false, prefixMustStartWithWasm: true },
    );
    expect(errors).toEqual([]);

    const badErrors = [];
    const badRecord = (message) => badErrors.push(message);
    validateExtensionList(
      [
        {
          id: 'mathlib-full',
          label: 'Mathlib',
          requires: [],
          mode: 'invalid',
          depIndexAsset: { ...dep, key: 'bad', sha256: 'nope' },
          assets: [
            {
              name: 'lean-mathlib-full-64.index.json',
              key: 'wasm-lean4/4.36.0/extensions/lean-mathlib-full-64.index.json',
              bytes: MAX_COMPRESSED_BYTES + 1,
              sha256: sha('d'),
              contentType: 'application/json',
            },
          ],
        },
      ],
      [],
      badRecord,
      { requirePrefix: false, prefixMustStartWithWasm: true },
    );
    expect(badErrors.some((error) => error.includes('.mode'))).toBe(true);
    expect(badErrors.some((error) => error.includes('depIndexAsset'))).toBe(true);
    expect(badErrors.some((error) => error.includes('25 MiB'))).toBe(true);
  });

  it('on-demand 扩展缺少 depIndexAsset 时失败', () => {
    const errors = [];
    validateExtensionList(
      [
        {
          id: 'mathlib-full',
          label: 'Mathlib',
          requires: [],
          mode: 'on-demand',
          assets: [
            {
              name: 'lean-mathlib-full-64.index.json',
              key: 'wasm-lean4/4.36.0/extensions/lean-mathlib-full-64.index.json',
              bytes: 10,
              sha256: sha('d'),
              contentType: 'application/json',
            },
          ],
        },
      ],
      [],
      (message) => errors.push(message),
      { requirePrefix: false, prefixMustStartWithWasm: true },
    );
    expect(errors.some((error) => error.includes('depIndexAsset'))).toBe(true);
  });

  it('validateAssetEntry 拒绝重复 key 与非法编码', () => {
    const errors = [];
    const keys = new Set(['wasm-lean4/4.36.0/lean.mjs']);
    validateAssetEntry(baseAsset(), 'assets[0]', (message) => errors.push(message), { keys });
    expect(errors.some((error) => error.includes('key 重复'))).toBe(true);

    const encodingErrors = [];
    validateAssetEntry(
      baseAsset({ key: 'wasm-lean4/4.36.0/other', encoding: 'brotli' }),
      'assets[1]',
      (message) => encodingErrors.push(message),
      { keys: new Set() },
    );
    expect(encodingErrors.some((error) => error.includes('encoding'))).toBe(true);
  });
});
