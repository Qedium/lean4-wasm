import { describe, expect, it } from 'vitest';
import { computeRuntimeCacheKey, type CacheKeyAsset, type CacheKeyExtension } from './cache-key.ts';

const asset = (name: string, sha256?: string): CacheKeyAsset => ({
  name,
  ...(sha256 === undefined ? {} : { sha256 }),
});

describe('computeRuntimeCacheKey', () => {
  it('空资产与空扩展生成稳定的固定 digest 与前缀', () => {
    expect(computeRuntimeCacheKey('wasm32', [])).toBe('ze3b0c442');
    expect(computeRuntimeCacheKey('wasm64', [])).toBe('w64-e3b0c442');
    expect(computeRuntimeCacheKey('native', [])).toBe('ze3b0c442');
  });

  it('相同输入重复调用结果确定且保持格式', () => {
    const assets = [asset('a', '1'), asset('b', '2')];
    const first = computeRuntimeCacheKey('wasm32', assets);
    const second = computeRuntimeCacheKey('wasm32', assets);
    expect(first).toBe(second);
    expect(first).toBe('z2bc11e86');
    expect(computeRuntimeCacheKey('wasm64', assets)).toBe('w64-2bc11e86');
    expect(first).toMatch(/^z[0-9a-f]{8}$/);
    expect(computeRuntimeCacheKey('wasm64', assets)).toMatch(/^w64-[0-9a-f]{8}$/);
  });

  it('仅 wasm64 使用 w64- 前缀，其余架构共用 z 前缀且 digest 一致', () => {
    const assets = [asset('lean.wasm', 'abc')];
    for (const arch of ['wasm32', 'native', 'WASM64', '', 'wasm64 ']) {
      const key = computeRuntimeCacheKey(arch, assets);
      expect(key.startsWith('z')).toBe(true);
      expect(key.slice(1)).toHaveLength(8);
    }
    const wasm64Key = computeRuntimeCacheKey('wasm64', assets);
    const wasm32Key = computeRuntimeCacheKey('wasm32', assets);
    expect(wasm64Key.slice(4)).toBe(wasm32Key.slice(1));
  });

  it('资产顺序不同会生成不同 cacheKey', () => {
    const forward = computeRuntimeCacheKey('wasm32', [asset('a', '1'), asset('b', '2')]);
    const reversed = computeRuntimeCacheKey('wasm32', [asset('b', '2'), asset('a', '1')]);
    expect(forward).not.toBe(reversed);
  });

  it('缺失 sha256 与显式 undefined 等价，空字符串与之不同', () => {
    expect(computeRuntimeCacheKey('wasm32', [asset('a')])).toBe('zc55270a2');
    expect(computeRuntimeCacheKey('wasm32', [asset('a', undefined)])).toBe('zc55270a2');
    expect(computeRuntimeCacheKey('wasm32', [asset('a', '')])).toBe('zbfc622d4');
    expect(computeRuntimeCacheKey('wasm32', [asset('a')])).not.toBe(
      computeRuntimeCacheKey('wasm32', [asset('a', '')]),
    );
  });

  it('扩展资产与 depIndexAsset 按顺序完整纳入 fingerprint', () => {
    const core = [asset('lean.wasm', 'abc')];
    const extAssets = [asset('init.tar.zst', 'def')];
    const depIndex = asset('init-index.bin', 'ghi');
    const extensions: readonly CacheKeyExtension[] = [
      { assets: extAssets, depIndexAsset: depIndex },
    ];

    const withExtension = computeRuntimeCacheKey('wasm32', core, extensions);
    expect(withExtension).toBe('zf1e695a5');
    expect(withExtension).toBe(computeRuntimeCacheKey('wasm32', [...core, ...extAssets, depIndex]));

    expect(computeRuntimeCacheKey('wasm32', core)).not.toBe(withExtension);
    expect(computeRuntimeCacheKey('wasm32', core, [{ assets: extAssets }])).not.toBe(withExtension);
    expect(
      computeRuntimeCacheKey('wasm32', core, [{ assets: [], depIndexAsset: depIndex }]),
    ).not.toBe(computeRuntimeCacheKey('wasm32', core));
  });

  it('多个扩展的展开顺序与等价扁平资产列表一致', () => {
    const core = [asset('lean.wasm', 'abc')];
    const a = asset('a', '1');
    const b = asset('b', '2');
    const d = asset('dep', '3');
    const extensions: readonly CacheKeyExtension[] = [
      { assets: [a], depIndexAsset: d },
      { assets: [b] },
    ];
    const key = computeRuntimeCacheKey('wasm64', core, extensions);
    expect(key).toBe(computeRuntimeCacheKey('wasm64', [...core, a, d, b]));

    // depIndexAsset 紧跟所属扩展，变更扩展归属顺序会改变 fingerprint。
    const reordered: readonly CacheKeyExtension[] = [
      { assets: [b] },
      { assets: [a], depIndexAsset: d },
    ];
    expect(computeRuntimeCacheKey('wasm64', core, reordered)).not.toBe(key);

    // 只要展开顺序一致，拆分/合并扩展容器不改变 cacheKey。
    const merged: readonly CacheKeyExtension[] = [{ assets: [a, d, b] }];
    expect(computeRuntimeCacheKey('wasm64', core, merged)).toBe(key);
  });

  it('重复资产条目不会被去重，内容变化会改变 key', () => {
    const once = computeRuntimeCacheKey('wasm32', [asset('a', '1')]);
    const twice = computeRuntimeCacheKey('wasm32', [asset('a', '1'), asset('a', '1')]);
    expect(twice).not.toBe(once);

    const changedSha = computeRuntimeCacheKey('wasm32', [asset('a', '2')]);
    const changedName = computeRuntimeCacheKey('wasm32', [asset('b', '1')]);
    expect(changedSha).not.toBe(once);
    expect(changedName).not.toBe(once);
    expect(changedSha).not.toBe(changedName);
  });

  it('固定样本集合之间无 cacheKey 冲突且输入数组不被修改', () => {
    const assets = Object.freeze([asset('a', '1'), asset('b', '2')]) as readonly CacheKeyAsset[];
    const extensions = Object.freeze([
      Object.freeze({ assets: Object.freeze([asset('c', '3')]) }),
    ]) as readonly CacheKeyExtension[];
    const snapshot = JSON.stringify({ assets, extensions });

    const keys = [
      computeRuntimeCacheKey('wasm32', []),
      computeRuntimeCacheKey('wasm64', []),
      computeRuntimeCacheKey('wasm32', [asset('a', '1')]),
      computeRuntimeCacheKey('wasm32', [asset('a', '2')]),
      computeRuntimeCacheKey('wasm32', [asset('b', '1')]),
      computeRuntimeCacheKey('wasm32', assets),
      computeRuntimeCacheKey('wasm64', assets),
      computeRuntimeCacheKey('wasm32', assets, extensions),
      computeRuntimeCacheKey('wasm32', assets, [{ assets: [], depIndexAsset: asset('d', '4') }]),
      computeRuntimeCacheKey('wasm32', [asset('a', '1'), asset('a', '1')]),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect(key).toMatch(/^(?:z|w64-)[0-9a-f]{8}$/);
    }
    expect(JSON.stringify({ assets, extensions })).toBe(snapshot);
  });
});
