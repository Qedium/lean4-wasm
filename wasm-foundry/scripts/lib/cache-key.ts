import { createHash } from 'node:crypto';

export interface CacheKeyAsset {
  readonly name: string;
  readonly sha256?: string;
}

export interface CacheKeyExtension {
  readonly assets: readonly CacheKeyAsset[];
  readonly depIndexAsset?: CacheKeyAsset;
}

/** 按清单中实际发布的全部资产（含扩展资产与 depIndexAsset）计算 cacheKey。 */
export const computeRuntimeCacheKey = (
  arch: string,
  assets: readonly CacheKeyAsset[],
  extensions: readonly CacheKeyExtension[] = [],
): string => {
  const published = [
    ...assets,
    ...extensions.flatMap((extension) => [
      ...extension.assets,
      ...(extension.depIndexAsset ? [extension.depIndexAsset] : []),
    ]),
  ];
  const fingerprint = published.map((asset) => `${asset.name}:${asset.sha256}`).join('\n');
  const digest = createHash('sha256').update(fingerprint).digest('hex').slice(0, 8);
  return arch === 'wasm64' ? `w64-${digest}` : `z${digest}`;
};
