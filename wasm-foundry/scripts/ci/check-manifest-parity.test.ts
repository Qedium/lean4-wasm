import { describe, expect, it } from 'vitest';
import { compareManifestParity } from './check-manifest-parity.ts';

const baseManifest = () => ({
  schemaVersion: 1,
  arch: 'wasm64',
  cacheKey: 'w64-9a4c8e2e',
  assets: [
    {
      name: 'lean-lsp.wasm.zst',
      key: 'wasm-lean4/4.36.0-wasm64/lean-lsp.wasm.zst',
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

describe('check-manifest-parity', () => {
  it('ignores object key ordering when manifests are identical', () => {
    const reference = baseManifest();
    const target = {
      extensions: reference.extensions,
      assets: reference.assets,
      cacheKey: reference.cacheKey,
      arch: reference.arch,
      schemaVersion: reference.schemaVersion,
    };
    const result = compareManifestParity(reference, target);
    expect(result.ok).toBe(true);
    expect(result.diffs).toEqual([]);
    expect(result.extensionIds).toEqual(['std', 'mathlib-full']);
  });

  it('reports cacheKey, extensions, and assets drift', () => {
    const reference = baseManifest();
    const target = {
      ...baseManifest(),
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
    expect(result.diffs.some((diff) => diff.includes('mathlib-full'))).toBe(true);
  });
});
