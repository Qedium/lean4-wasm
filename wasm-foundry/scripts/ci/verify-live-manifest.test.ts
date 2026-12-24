import { describe, expect, it, vi } from 'vitest';
import {
  extractManifestAssetUrls,
  formatLiveVerifyReport,
  verifyLiveManifestUrls,
  type FetchLike,
  type RuntimeManifestDocument,
} from './verify-live-manifest.ts';

const SAMPLE_MANIFEST: RuntimeManifestDocument = {
  arch: 'wasm32',
  leanVersion: '4.36.0',
  cacheKey: 'z95e59062',
  mirror: {
    label: 'ModelScope',
    baseUrl: 'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/',
    prefix: 'wasm-lean4/4.36.0-z95e59062',
  },
  assets: [
    {
      name: 'lean.mjs',
      key: 'wasm-lean4/4.36.0-z95e59062/lean.mjs',
      bytes: 109041,
    },
    {
      name: 'lean.wasm.gz.bin',
      key: 'wasm-lean4/4.36.0-z95e59062/lean.wasm.gz.bin',
      bytes: 10844344,
    },
  ],
  extensions: [
    {
      id: 'std',
      assets: [
        {
          name: 'lean-std.index.json',
          key: 'wasm-lean4/4.36.0-z95e59062/extensions/std/lean-std.index.json',
          bytes: 261456,
        },
      ],
      depIndexAsset: {
        name: 'lean-std.deps.json',
        key: 'wasm-lean4/4.36.0-z95e59062/extensions/std/lean-std.deps.json',
        bytes: 4096,
      },
    },
  ],
};

const mockResponse = (status: number, headers: Record<string, string> = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Headers(headers),
});

describe('extractManifestAssetUrls', () => {
  it('提取核心资产、扩展资产与 depIndexAsset 的 ModelScope URL', () => {
    const targets = extractManifestAssetUrls(SAMPLE_MANIFEST, {
      manifestPath: 'config/lean4-runtime.json',
    });

    expect(targets).toHaveLength(4);
    expect(targets.map((t) => t.url)).toEqual([
      'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/wasm-lean4/4.36.0-z95e59062/lean.mjs',
      'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/wasm-lean4/4.36.0-z95e59062/lean.wasm.gz.bin',
      'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/wasm-lean4/4.36.0-z95e59062/lean-std.index.json',
      'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/wasm-lean4/4.36.0-z95e59062/lean-std.deps.json',
    ]);
    expect(targets.every((t) => t.source === 'modelscope')).toBe(true);
  });

  it('传入 --r2-base-url 时同时生成按完整 key 寻址的 R2 探测目标', () => {
    const targets = extractManifestAssetUrls(SAMPLE_MANIFEST, {
      manifestPath: 'config/lean4-runtime.json',
      r2BaseUrl: 'https://criticalthinking.de5.net/cdn',
    });

    expect(targets).toHaveLength(8);
    const r2Targets = targets.filter((t) => t.source === 'r2');
    expect(r2Targets).toHaveLength(4);
    expect(r2Targets[2]?.url).toBe(
      'https://criticalthinking.de5.net/cdn/wasm-lean4/4.36.0-z95e59062/extensions/std/lean-std.index.json',
    );
  });

  it('资产条目 name 或 key 为空时抛错而不是静默跳过', () => {
    const emptyNameManifest: RuntimeManifestDocument = {
      ...SAMPLE_MANIFEST,
      assets: [
        {
          name: '   ',
          key: 'wasm-lean4/4.36.0-z95e59062/lean.mjs',
          bytes: 123,
        },
      ],
    };
    expect(() =>
      extractManifestAssetUrls(emptyNameManifest, {
        manifestPath: 'config/lean4-runtime.json',
      }),
    ).toThrow(/config\/lean4-runtime\.json.*" {3}".*wasm-lean4\/4\.36\.0-z95e59062\/lean\.mjs/);

    const emptyKeyManifest: RuntimeManifestDocument = {
      ...SAMPLE_MANIFEST,
      assets: [
        {
          name: 'lean.mjs',
          key: '///',
          bytes: 123,
        },
      ],
    };
    expect(() =>
      extractManifestAssetUrls(emptyKeyManifest, {
        manifestPath: 'config/lean4-wasm64-runtime.json',
      }),
    ).toThrow(/config\/lean4-wasm64-runtime\.json.*lean\.mjs.*"\/\/\/"/);
  });

  it('拒绝包含路径遍历、前导斜杠或空段的 key / name / mirror.prefix', () => {
    expect(() =>
      extractManifestAssetUrls({
        ...SAMPLE_MANIFEST,
        mirror: { ...SAMPLE_MANIFEST.mirror, prefix: '../wasm-lean4-staging' },
      }),
    ).toThrow(/路径遍历/);
    expect(() =>
      extractManifestAssetUrls({
        ...SAMPLE_MANIFEST,
        assets: [{ name: 'a.wasm', key: '/wasm-lean4/4.36.0/a.wasm', bytes: 1 }],
      }),
    ).toThrow(/开头/);
    expect(() =>
      extractManifestAssetUrls({
        ...SAMPLE_MANIFEST,
        assets: [{ name: 'a//b.wasm', key: 'wasm-lean4/4.36.0/a.wasm', bytes: 1 }],
      }),
    ).toThrow(/空段/);
  });
});

describe('verifyLiveManifestUrls', () => {
  it('所有资产返回 HTTP 200 且 Content-Length 一致时通过', async () => {
    const targets = extractManifestAssetUrls(SAMPLE_MANIFEST, {
      manifestPath: 'config/lean4-runtime.json',
    });
    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      const matched = targets.find((t) => t.url === url);
      return mockResponse(200, {
        'content-length': String(matched?.expectedBytes ?? 0),
      });
    });

    const summary = await verifyLiveManifestUrls(targets, {
      fetchImpl: fetchMock,
      concurrency: 2,
    });

    expect(summary.ok).toBe(true);
    expect(summary.total).toBe(4);
    expect(summary.passed).toBe(4);
    expect(summary.failed).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.method).toBe('HEAD');
      expect(init?.redirect).toBe('follow');
    }
  });

  it('远端未返回 Content-Length 但状态码为 200 时允许通过', async () => {
    const targets = extractManifestAssetUrls(SAMPLE_MANIFEST).slice(0, 1);
    const fetchMock = vi.fn<FetchLike>(async () => mockResponse(200));

    const summary = await verifyLiveManifestUrls(targets, { fetchImpl: fetchMock });

    expect(summary.ok).toBe(true);
    expect(summary.passed).toBe(1);
    expect(summary.results[0]?.contentLength).toBeUndefined();
  });

  it('遇到 404 时返回失败并列出缺失资产', async () => {
    const targets = extractManifestAssetUrls(SAMPLE_MANIFEST, {
      manifestPath: 'config/lean4-runtime.json',
    });
    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith('/lean.wasm.gz.bin')) {
        return mockResponse(404);
      }
      const matched = targets.find((t) => t.url === url);
      return mockResponse(200, { 'content-length': String(matched?.expectedBytes ?? 0) });
    });

    const summary = await verifyLiveManifestUrls(targets, { fetchImpl: fetchMock });

    expect(summary.ok).toBe(false);
    expect(summary.passed).toBe(3);
    expect(summary.failed).toBe(1);
    expect(summary.failures[0]?.status).toBe(404);
    expect(summary.failures[0]?.target.name).toBe('lean.wasm.gz.bin');
    expect(summary.failures[0]?.reason).toBe('HTTP 404');

    const report = formatLiveVerifyReport(summary);
    expect(report).toContain('3/4 passed, 1 failed');
    expect(report).toContain('lean.wasm.gz.bin');
    expect(report).toContain('HTTP 404');
  });

  it('遇到 Content-Length 与清单 bytes 不一致时返回失败', async () => {
    const targets = extractManifestAssetUrls(SAMPLE_MANIFEST, {
      manifestPath: 'config/lean4-runtime.json',
    }).slice(0, 2);
    const fetchMock = vi.fn<FetchLike>(async (input) => {
      const url = String(input);
      if (url.endsWith('/lean.mjs')) {
        return mockResponse(200, { 'content-length': '99999' });
      }
      return mockResponse(200, { 'content-length': '10844344' });
    });

    const summary = await verifyLiveManifestUrls(targets, { fetchImpl: fetchMock });

    expect(summary.ok).toBe(false);
    expect(summary.failed).toBe(1);
    expect(summary.failures[0]?.target.name).toBe('lean.mjs');
    expect(summary.failures[0]?.contentLength).toBe(99999);
    expect(summary.failures[0]?.reason).toContain('Content-Length mismatch');
    expect(summary.failures[0]?.reason).toContain('109041');
    expect(summary.failures[0]?.reason).toContain('99999');
  });

  it('遇到网络异常或超时时捕获并标记为失败', async () => {
    const targets = extractManifestAssetUrls(SAMPLE_MANIFEST).slice(0, 1);
    const fetchMock = vi.fn<FetchLike>(async () => {
      throw new Error('connect ETIMEDOUT');
    });

    const summary = await verifyLiveManifestUrls(targets, { fetchImpl: fetchMock });

    expect(summary.ok).toBe(false);
    expect(summary.failed).toBe(1);
    expect(summary.failures[0]?.reason).toContain('Network error: connect ETIMEDOUT');
  });
});
