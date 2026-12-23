import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MANIFEST_TARGETS,
  checkManifestPairs,
  compareManifestParity,
} from './check-manifest-parity.ts';

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'manifest-parity-'));
  tempDirs.push(dir);
  return dir;
};

const writeJson = (root: string, relativePath: string, value: unknown): void => {
  const fullPath = join(root, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};

const writeRaw = (root: string, relativePath: string, text: string): void => {
  const fullPath = join(root, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, text, 'utf8');
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const baseWasm64Manifest = () => ({
  schemaVersion: 1,
  arch: 'wasm64',
  cacheKey: 'w64-9a4c8e2e',
  mirror: {
    label: 'ModelScope',
    baseUrl: 'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/',
    prefix: 'wasm-lean4/4.36.0-wasm64',
  },
  assets: [
    {
      name: 'lean-lsp.wasm.zst',
      key: 'wasm-lean4/4.36.0-wasm64/lean-lsp.wasm.zst',
      bytes: 11371062,
      sha256: 'a'.repeat(64),
    },
  ],
  extensions: [
    { id: 'std', label: 'Std', assets: [{ name: 'std.index.json', sha256: 'b'.repeat(64) }] },
    {
      id: 'mathlib-full',
      label: 'Mathlib Full',
      mode: 'on-demand',
      assets: [{ name: 'mathlib.index.json', sha256: 'c'.repeat(64) }],
    },
  ],
});

const baseWasm32Manifest = () => ({
  schemaVersion: 1,
  arch: 'wasm32',
  leanVersion: '4.36.0',
  cacheKey: 'z0d8db4f9',
  mirror: {
    label: 'ModelScope',
    baseUrl: 'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/',
    prefix: 'wasm-lean4/4.36.0-z0d8db4f9',
  },
  assets: [
    {
      name: 'lean.mjs',
      key: 'wasm-lean4/4.36.0-z0d8db4f9/lean.mjs',
      bytes: 109041,
      sha256: '1'.repeat(64),
    },
  ],
  extensions: [
    {
      id: 'init-real',
      label: 'InitReal',
      prefix: 'InitReal',
      mode: 'on-demand',
      assets: [
        {
          name: 'lean-init-real.index.json',
          key: 'wasm-lean4/4.36.0-z0d8db4f9/extensions/init-real/lean-init-real.index.json',
          bytes: 592,
          sha256: '2'.repeat(64),
        },
      ],
      depIndexAsset: {
        name: 'lean-init-real-ondemand-index.json',
        key: 'wasm-lean4/4.36.0-z0d8db4f9/extensions/init-real/lean-init-real-ondemand-index.json',
        bytes: 652,
        sha256: '3'.repeat(64),
      },
    },
  ],
});

describe('check-manifest-parity', () => {
  it('defaults to both wasm32 and wasm64 manifests', () => {
    expect(DEFAULT_MANIFEST_TARGETS).toEqual([
      { arch: 'wasm32', relativePath: 'config/lean4-runtime.json' },
      { arch: 'wasm64', relativePath: 'config/lean4-wasm64-runtime.json' },
    ]);
  });

  it('ignores object key ordering when manifests are identical', () => {
    const reference = baseWasm64Manifest();
    const target = {
      extensions: reference.extensions,
      assets: reference.assets,
      mirror: reference.mirror,
      cacheKey: reference.cacheKey,
      arch: reference.arch,
      schemaVersion: reference.schemaVersion,
    };
    const result = compareManifestParity(reference, target);
    expect(result.ok).toBe(true);
    expect(result.diffs).toEqual([]);
    expect(result.arch).toBe('wasm64');
    expect(result.prefix).toBe('wasm-lean4/4.36.0-wasm64');
    expect(result.extensionIds).toEqual(['std', 'mathlib-full']);
  });

  it('reports cacheKey, extensions, and assets drift', () => {
    const reference = baseWasm64Manifest();
    const target = {
      ...baseWasm64Manifest(),
      cacheKey: 'w64-daa8b4b1',
      assets: [],
      extensions: [
        reference.extensions[0],
        {
          id: 'mathlib',
          label: 'Mathlib',
          assets: [{ name: 'old.index.json', sha256: 'd'.repeat(64) }],
        },
      ],
    };
    const result = compareManifestParity(reference, target);
    expect(result.ok).toBe(false);
    expect(result.diffs.some((diff) => diff.includes('cacheKey'))).toBe(true);
    expect(result.diffs.some((diff) => diff.includes('assets'))).toBe(true);
    expect(result.diffs.some((diff) => diff.includes('lean-lsp.wasm.zst'))).toBe(true);
    expect(result.diffs.some((diff) => diff.includes('mathlib-full'))).toBe(true);
  });

  it('reports detailed wasm32 asset key, bytes, sha256, prefix, and extension drift', () => {
    const reference = baseWasm32Manifest();
    const firstExt = reference.extensions[0];
    if (!firstExt) throw new Error('expected first extension');
    const target = {
      ...baseWasm32Manifest(),
      mirror: {
        ...reference.mirror,
        prefix: 'wasm-lean4/4.36.0',
      },
      assets: [
        {
          name: 'lean.mjs',
          key: 'wasm-lean4/4.36.0/lean.mjs',
          bytes: 109042,
          sha256: '9'.repeat(64),
        },
      ],
      extensions: [
        {
          ...firstExt,
          depIndexAsset: {
            ...firstExt.depIndexAsset,
            sha256: '8'.repeat(64),
          },
        },
      ],
    };
    const result = compareManifestParity(reference, target);
    expect(result.ok).toBe(false);
    expect(result.diffs.some((diff) => diff.includes('mirror'))).toBe(true);
    expect(result.diffs.some((diff) => diff.includes('lean.mjs'))).toBe(true);
    expect(result.diffs.some((diff) => diff.includes('bytes'))).toBe(true);
    expect(result.diffs.some((diff) => diff.includes('sha256'))).toBe(true);
    expect(result.diffs.some((diff) => diff.includes('depIndexAsset'))).toBe(true);
  });

  it('fails closed on extra local asset by default and only ignores unpaired local assets when opted in', () => {
    const reference = baseWasm32Manifest();
    const targetWithLocal = {
      ...baseWasm32Manifest(),
      assets: [
        ...reference.assets,
        {
          name: 'runner-worker.js',
          key: 'wasm-lean4/4.36.0-z0d8db4f9/runner-worker.js',
          local: 'scripts/assets/runner-worker.js',
          bytes: 16049,
          sha256: '4'.repeat(64),
        },
      ],
    };

    const strict = compareManifestParity(reference, targetWithLocal);
    expect(strict.ok).toBe(false);
    expect(strict.diffs.some((diff) => diff.includes('runner-worker.js'))).toBe(true);

    const optedIn = compareManifestParity(reference, targetWithLocal, {
      excludeLocalAssets: true,
    });
    expect(optedIn.ok).toBe(true);

    // 同名资产不能通过添加 local 字段绕过哈希漂移校验。
    const shadowed = {
      ...baseWasm32Manifest(),
      assets: [
        {
          ...reference.assets[0],
          local: 'scripts/assets/lean.mjs',
          sha256: 'f'.repeat(64),
        },
      ],
    };
    const shadowCheck = compareManifestParity(reference, shadowed, {
      excludeLocalAssets: true,
    });
    expect(shadowCheck.ok).toBe(false);
    expect(shadowCheck.diffs.some((diff) => diff.includes('lean.mjs'))).toBe(true);
  });

  it('passes dual-arch directory check when both wasm32 and wasm64 match', () => {
    const refDir = makeTempDir();
    const tgtDir = makeTempDir();
    writeJson(refDir, 'config/lean4-runtime.json', baseWasm32Manifest());
    writeJson(tgtDir, 'config/lean4-runtime.json', baseWasm32Manifest());
    writeJson(refDir, 'config/lean4-wasm64-runtime.json', baseWasm64Manifest());
    writeJson(tgtDir, 'config/lean4-wasm64-runtime.json', baseWasm64Manifest());

    const results = checkManifestPairs(refDir, tgtDir);
    expect(results).toHaveLength(2);
    expect(results.every((entry) => entry.ok)).toBe(true);
    expect(results.map((entry) => entry.arch)).toEqual(['wasm32', 'wasm64']);
  });

  it('fails closed when only wasm32 drifts while wasm64 matches', () => {
    const refDir = makeTempDir();
    const tgtDir = makeTempDir();
    writeJson(refDir, 'config/lean4-runtime.json', baseWasm32Manifest());
    writeJson(tgtDir, 'config/lean4-runtime.json', {
      ...baseWasm32Manifest(),
      cacheKey: 'z95e59062',
    });
    writeJson(refDir, 'config/lean4-wasm64-runtime.json', baseWasm64Manifest());
    writeJson(tgtDir, 'config/lean4-wasm64-runtime.json', baseWasm64Manifest());

    const results = checkManifestPairs(refDir, tgtDir);
    const wasm32 = results.find((entry) => entry.arch === 'wasm32');
    const wasm64 = results.find((entry) => entry.arch === 'wasm64');
    expect(wasm32?.ok).toBe(false);
    expect(wasm32?.diffs.some((diff) => diff.includes('cacheKey'))).toBe(true);
    expect(wasm64?.ok).toBe(true);
  });

  it('fails closed when only wasm64 drifts while wasm32 matches', () => {
    const refDir = makeTempDir();
    const tgtDir = makeTempDir();
    writeJson(refDir, 'config/lean4-runtime.json', baseWasm32Manifest());
    writeJson(tgtDir, 'config/lean4-runtime.json', baseWasm32Manifest());
    writeJson(refDir, 'config/lean4-wasm64-runtime.json', baseWasm64Manifest());
    writeJson(tgtDir, 'config/lean4-wasm64-runtime.json', {
      ...baseWasm64Manifest(),
      cacheKey: 'w64-00000000',
    });

    const results = checkManifestPairs(refDir, tgtDir);
    expect(results.find((entry) => entry.arch === 'wasm32')?.ok).toBe(true);
    expect(results.find((entry) => entry.arch === 'wasm64')?.ok).toBe(false);
  });

  it('fails closed on missing file, invalid JSON, or mismatched arch', () => {
    const refDir = makeTempDir();
    const tgtDir = makeTempDir();
    writeJson(refDir, 'config/lean4-runtime.json', baseWasm32Manifest());
    writeJson(refDir, 'config/lean4-wasm64-runtime.json', baseWasm64Manifest());
    // 故意缺少目标 wasm32 文件，并让 wasm64 文件包含错误 arch。
    writeJson(tgtDir, 'config/lean4-wasm64-runtime.json', {
      ...baseWasm64Manifest(),
      arch: 'wasm32',
    });

    const missingAndArch = checkManifestPairs(refDir, tgtDir);
    expect(missingAndArch.find((entry) => entry.arch === 'wasm32')?.ok).toBe(false);
    expect(
      missingAndArch
        .find((entry) => entry.arch === 'wasm32')
        ?.diffs.some((d) => d.includes('不是文件')),
    ).toBe(true);
    expect(missingAndArch.find((entry) => entry.arch === 'wasm64')?.ok).toBe(false);
    expect(
      missingAndArch
        .find((entry) => entry.arch === 'wasm64')
        ?.diffs.some((d) => d.includes('target.arch')),
    ).toBe(true);

    writeRaw(tgtDir, 'config/lean4-runtime.json', '{not-json');
    const badJson = checkManifestPairs(refDir, tgtDir);
    expect(badJson.find((entry) => entry.arch === 'wasm32')?.ok).toBe(false);
    expect(
      badJson
        .find((entry) => entry.arch === 'wasm32')
        ?.diffs.some((d) => d.includes('JSON 解析失败')),
    ).toBe(true);
  });
});
