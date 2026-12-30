import { composeUrl } from './lib/manifest-sources.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  gzipSync,
  zstdCompressSync,
  zstdDecompressSync,
  constants as zlibConstants,
} from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  fetchWithRetry,
  isValidAssetFile,
  resolveAssetList,
  resolveFetchTargetPath,
  resolveLocalAssetPath,
  resolvePrimaryOverride,
  toZstd,
  verifyAssetBytes,
} from './fetch-assets.ts';
import { sha256Hex } from './lib/publish-primitives.ts';

describe('fetch-assets', () => {
  it('verifyAssetBytes accepts matching bytes and SHA-256 and fails closed on mismatch', () => {
    const payload = Buffer.from('lean4-runtime-payload');
    const asset = {
      name: 'lean.mjs',
      bytes: payload.length,
      sha256: sha256Hex(payload),
    };

    expect(() => verifyAssetBytes(asset, payload)).not.toThrow();
    expect(() => verifyAssetBytes({ ...asset, bytes: payload.length + 1 }, payload)).toThrow(
      /verification failed/,
    );
    expect(() => verifyAssetBytes({ ...asset, sha256: '0'.repeat(64) }, payload)).toThrow(
      /verification failed/,
    );
  });

  it('isValidAssetFile validates existence, byte size, and SHA-256 digest', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fetch-assets-test-'));
    try {
      const payload = Buffer.from('cached-artifact');
      const file = path.join(dir, 'artifact.bin');
      const asset = {
        name: 'artifact.bin',
        bytes: payload.length,
        sha256: sha256Hex(payload),
      };

      expect(isValidAssetFile(file, asset)).toBe(false);

      writeFileSync(file, payload);
      expect(isValidAssetFile(file, asset)).toBe(true);
      expect(isValidAssetFile(file, { ...asset, bytes: payload.length + 1 })).toBe(false);
      expect(isValidAssetFile(file, { ...asset, sha256: 'f'.repeat(64) })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveAssetList includes extensions only when requested', () => {
    const manifestData = {
      assets: [{ name: 'lean.mjs' }],
      extensions: [{ id: 'std', assets: [{ name: 'std.pack.zst' }] }],
    };

    expect(resolveAssetList(manifestData)).toEqual([{ name: 'lean.mjs' }]);
    expect(resolveAssetList(manifestData, { includeExtensions: true })).toEqual([
      { name: 'lean.mjs' },
      { name: 'std.pack.zst' },
    ]);
    expect(
      resolveAssetList({ assets: [{ name: 'lean.mjs' }] }, { includeExtensions: true }),
    ).toEqual([{ name: 'lean.mjs' }]);
  });

  it('resolvePrimaryOverride respects LEAN_ASSET_BASE_URL and LEAN_ASSET_ORIGIN rules', () => {
    const relativeManifest = { primary: { baseUrl: '/cdn/wasm-lean4/' } };
    const absoluteManifest = { primary: { baseUrl: 'https://cdn.example/wasm-lean4/' } };

    expect(resolvePrimaryOverride(relativeManifest, {})).toBeUndefined();
    expect(
      resolvePrimaryOverride(relativeManifest, {
        LEAN_ASSET_ORIGIN: 'https://criticalthinking.de5.net',
      }),
    ).toBe('https://criticalthinking.de5.net/cdn/wasm-lean4/');
    expect(
      resolvePrimaryOverride(relativeManifest, {
        LEAN_ASSET_BASE_URL: 'https://override.example/assets/',
        LEAN_ASSET_ORIGIN: 'https://criticalthinking.de5.net',
      }),
    ).toBe('https://override.example/assets/');
    expect(
      resolvePrimaryOverride(absoluteManifest, {
        LEAN_ASSET_ORIGIN: 'https://criticalthinking.de5.net',
      }),
    ).toBeUndefined();
  });

  it('fetchWithRetry retries 429, 5xx, and network errors with linear backoff', async () => {
    const sleepImpl = vi.fn(async () => {});
    const logger = { warn: vi.fn() };
    const responses = [
      new Response('rate limited', { status: 429 }),
      new Response('server error', { status: 503 }),
      new Response('ok', { status: 200 }),
    ];
    const fetchImpl = vi.fn(async () => {
      const res = responses.shift();
      if (!res) throw new Error('unexpected fetch');
      return res;
    });

    const result = await fetchWithRetry('https://example.com/a.bin', {}, 3, {
      fetchImpl,
      sleepImpl,
      logger,
    });
    expect(result.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleepImpl).toHaveBeenNthCalledWith(1, 1000);
    expect(sleepImpl).toHaveBeenNthCalledWith(2, 2000);
    expect(logger.warn).toHaveBeenCalledTimes(2);

    const failSleep = vi.fn(async () => {});
    const networkFetch = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    await expect(
      fetchWithRetry('https://example.com/b.bin', {}, 2, {
        fetchImpl: networkFetch,
        sleepImpl: failSleep,
        logger: { warn: vi.fn() },
      }),
    ).rejects.toThrow('ECONNRESET');
    expect(networkFetch).toHaveBeenCalledTimes(2);
    expect(failSleep).toHaveBeenCalledTimes(1);
    expect(failSleep).toHaveBeenCalledWith(1000);
  });

  it('fetchWithRetry returns non-retryable 4xx responses without sleeping', async () => {
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => new Response('not found', { status: 404 }));

    const result = await fetchWithRetry('https://example.com/missing.bin', {}, 3, {
      fetchImpl,
      sleepImpl,
      logger: { warn: vi.fn() },
    });
    expect(result.status).toBe(404);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it('toZstd round-trips gzip to level-19 zstd and fails closed on hash mismatch', () => {
    const raw = Buffer.from('lean4-zstd-round-trip-'.repeat(32));
    const upstreamGz = gzipSync(raw);
    const expectedZstd = zstdCompressSync(raw, {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 },
    });
    const asset = {
      name: 'lean.wasm.gz.bin',
      uncompressedBytes: raw.length,
      uncompressedSha256: sha256Hex(raw),
      bytes: expectedZstd.length,
      sha256: sha256Hex(expectedZstd),
    };

    const converted = toZstd(asset, upstreamGz);
    expect(converted.equals(expectedZstd)).toBe(true);
    expect(zstdDecompressSync(converted).equals(raw)).toBe(true);

    expect(() => toZstd({ ...asset, uncompressedSha256: 'a'.repeat(64) }, upstreamGz)).toThrow(
      /解压后的字节数或 SHA-256 与清单不一致/,
    );
    expect(() => toZstd({ ...asset, sha256: 'b'.repeat(64) }, upstreamGz)).toThrow(
      /verification failed/,
    );
  });
});

describe('composeUrl fallback baseUrl normalization', () => {
  it('preserves the final path segment when fallback baseUrl lacks a trailing slash', () => {
    expect(
      composeUrl(
        'https://github.com/Qedium/lean4-wasm/releases/download/runtime-v4.36.0',
        'lean.wasm.gz.bin',
      ),
    ).toBe(
      'https://github.com/Qedium/lean4-wasm/releases/download/runtime-v4.36.0/lean.wasm.gz.bin',
    );
    expect(
      composeUrl(
        'https://github.com/Qedium/lean4-wasm/releases/download/runtime-v4.36.0/',
        'lean.wasm.gz.bin',
      ),
    ).toBe(
      'https://github.com/Qedium/lean4-wasm/releases/download/runtime-v4.36.0/lean.wasm.gz.bin',
    );
  });

  it('resolveFetchTargetPath accepts flat filenames and rejects traversal or nested paths', () => {
    const outDir = path.resolve('/tmp/lean-out');
    expect(resolveFetchTargetPath(outDir, 'lean.wasm.zst')).toBe(
      path.join(outDir, 'lean.wasm.zst'),
    );
    expect(() => resolveFetchTargetPath(outDir, '../escape.bin')).toThrow();
    expect(() => resolveFetchTargetPath(outDir, '/etc/passwd')).toThrow();
    expect(() => resolveFetchTargetPath(outDir, 'sub/lean.wasm')).toThrow(/单层文件名/);
    expect(() => resolveFetchTargetPath(outDir, 'a\\..\\b')).toThrow();
    expect(() => resolveFetchTargetPath(outDir, '')).toThrow();
  });

  it('resolveLocalAssetPath permits contained subdirectories and rejects escapes', () => {
    const rootDir = path.resolve('/tmp/lean-root');
    expect(resolveLocalAssetPath(rootDir, 'scripts/assets/runner-worker.js')).toBe(
      path.join(rootDir, 'scripts', 'assets', 'runner-worker.js'),
    );
    expect(() => resolveLocalAssetPath(rootDir, '../outside.js')).toThrow();
    expect(() => resolveLocalAssetPath(rootDir, '/etc/passwd')).toThrow();
    expect(() => resolveLocalAssetPath(rootDir, 'scripts/../../outside.js')).toThrow();
    expect(() => resolveLocalAssetPath(rootDir, 'scripts\\..\\outside.js')).toThrow();
    expect(() => resolveLocalAssetPath(rootDir, '')).toThrow();
  });
});
