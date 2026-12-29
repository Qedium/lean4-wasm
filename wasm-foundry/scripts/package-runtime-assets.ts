#!/usr/bin/env node
/**
 * 把 wasm-llvm package.mjs 的发布目录加工成 App 可直接分发的 zstd 资产与候选清单。
 *
 * - 所有 upstream *.gz 先解压，再以 zstd level 19 重压成 *.gz.bin，
 *   与 scripts/fetch-assets.ts 的生成参数保持一致。
 * - 生成 runtime-manifest.json，可作为 config/lean4-runtime.json 的候选版本。
 * - 生成 SHA256SUMS，覆盖目录内全部交付文件。
 *
 * 用法：
 *   node scripts/package-runtime-assets.ts \
 *     --artifact=work/artifact \
 *     --lean-version=4.36.0 \
 *     --revision=14ea5ecbc514b0c87338aebf8f2b567020be5750 \
 *     --key-prefix=wasm-lean4/4.36.0 \
 *     --mirror-prefix=wasm-lean4/4.36.0 \
 *     --fallback-base=https://github.com/OWNER/REPO/releases/download/runtime-v4.36.0/ \
 *     --manifest-out=work/artifact/runtime-manifest.json
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants as zlibConstants, gunzipSync, zstdCompressSync } from 'node:zlib';
import { computeRuntimeCacheKey } from './lib/cache-key.ts';
import { parseFlagMap } from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import { immutableReleasePrefix, normalizeReleasePath } from './lib/release-paths.ts';

interface RuntimeAssetEntry {
  name: string;
  key: string;
  source: string;
  bytes: number;
  sha256: string;
  contentType: string;
  local?: string;
  ranged?: true;
  encoding?: 'zstd';
  upstream?: string;
  upstreamBytes?: number;
  upstreamSha256?: string;
  uncompressedBytes?: number;
  uncompressedSha256?: string;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const packageRuntimeAssets = (
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): void => {
  const args = parseFlagMap(argv);

  const artifactDir = path.resolve(root, args.get('artifact') ?? 'work/artifact');
  const runnerPath = path.resolve(root, args.get('runner') ?? 'scripts/assets/runner-worker.js');
  const manifestOut = path.resolve(
    root,
    args.get('manifest-out') ?? path.join(artifactDir, 'runtime-manifest.json'),
  );

  const leanVersion = args.get('lean-version');
  if (!leanVersion || leanVersion.trim() === '') {
    throw new Error('缺少必需参数 --lean-version');
  }
  const revision = args.get('revision') ?? '14ea5ecbc514b0c87338aebf8f2b567020be5750';
  const bucket = args.get('bucket') ?? 'lean4-ide-releases';
  const rawKeyPrefix = args.get('key-prefix');
  const explicitKeyPrefix =
    rawKeyPrefix !== undefined
      ? normalizeReleasePath(rawKeyPrefix, { label: '--key-prefix', stripTrailingSlash: true })
      : undefined;
  const rawMirrorPrefix = args.get('mirror-prefix');
  const explicitMirrorPrefix =
    rawMirrorPrefix !== undefined
      ? normalizeReleasePath(rawMirrorPrefix, {
          label: '--mirror-prefix',
          stripTrailingSlash: true,
        })
      : undefined;
  const releaseRef = args.get('ref') ?? env.GITHUB_REF ?? '';
  const mirrorBase =
    args.get('mirror-base') ?? 'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/';
  const fallbackBase =
    args.get('fallback-base') ??
    `https://github.com/OWNER/REPO/releases/download/runtime-v${leanVersion}/`;

  const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
  const keyOf = (name: string): string =>
    explicitKeyPrefix ? `${explicitKeyPrefix}/${name}` : name;
  const contentTypeOf = (name: string): string => {
    if (name.endsWith('.mjs') || name.endsWith('.js')) return 'text/javascript';
    if (name.endsWith('.json')) return 'application/json';
    return 'application/octet-stream';
  };

  if (!existsSync(artifactDir)) {
    throw new Error(`artifact 目录不存在: ${artifactDir}`);
  }

  const entries = readdirSync(artifactDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);

  const required = ['lean.mjs', 'lean.wasm.gz', 'lean-init.index.json', 'producer-receipt.json'];
  for (const name of required) {
    if (!entries.includes(name)) throw new Error(`artifact 缺少 ${name}`);
  }
  if (!existsSync(runnerPath)) throw new Error(`缺少 runner-worker.js: ${runnerPath}`);

  const gzFiles = entries
    .filter((name) => name === 'lean.wasm.gz' || /^lean-init-\d+\.pack\.gz$/.test(name))
    .sort();
  const packs = gzFiles.filter((name) => /^lean-init-\d+\.pack\.gz$/.test(name));
  if (packs.length === 0) throw new Error('artifact 缺少 lean-init-*.pack.gz');

  const zstdAssets: RuntimeAssetEntry[] = gzFiles.map((upstreamName) => {
    const upstream = readFileSync(path.join(artifactDir, upstreamName));
    const raw = gunzipSync(upstream);
    const packed = zstdCompressSync(raw, {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 },
    });
    const name = `${upstreamName}.bin`;
    writeFileSync(path.join(artifactDir, name), packed);
    return {
      name,
      key: keyOf(name),
      source: upstreamName,
      bytes: packed.length,
      sha256: sha256(packed),
      contentType: 'application/octet-stream',
      ranged: true,
      encoding: 'zstd',
      upstream: upstreamName,
      upstreamBytes: upstream.length,
      upstreamSha256: sha256(upstream),
      uncompressedBytes: raw.length,
      uncompressedSha256: sha256(raw),
    };
  });

  const plainAssets: RuntimeAssetEntry[] = [
    'lean.mjs',
    'lean-init.index.json',
    'producer-receipt.json',
  ].map((name) => {
    const data = readFileSync(path.join(artifactDir, name));
    return {
      name,
      key: keyOf(name),
      source: name,
      bytes: data.length,
      sha256: sha256(data),
      contentType: contentTypeOf(name),
    };
  });

  const runnerData = readFileSync(runnerPath);
  copyFileSync(runnerPath, path.join(artifactDir, 'runner-worker.js'));
  const runnerAsset: RuntimeAssetEntry = {
    name: 'runner-worker.js',
    key: keyOf('runner-worker.js'),
    local: path.relative(root, runnerPath).split(path.sep).join('/'),
    source: 'runner-worker.js',
    bytes: runnerData.length,
    sha256: sha256(runnerData),
    contentType: 'text/javascript',
  };

  const orderOf = (name: string): readonly [number, number] => {
    if (name === 'producer-receipt.json') return [0, 0];
    if (name === 'lean.mjs') return [1, 0];
    if (name === 'lean.wasm.gz.bin') return [2, 0];
    if (name === 'lean-init.index.json') return [3, 0];
    const pack = name.match(/^lean-init-(\d+)\.pack\.gz\.bin$/);
    if (pack?.[1]) return [10, Number(pack[1])];
    if (name === 'runner-worker.js') return [100, 0];
    return [50, 0];
  };

  const assets = [...zstdAssets, ...plainAssets, runnerAsset].sort((left, right) => {
    const [lg, li] = orderOf(left.name);
    const [rg, ri] = orderOf(right.name);
    return lg - rg || li - ri || left.name.localeCompare(right.name);
  });

  const cacheKey = computeRuntimeCacheKey('wasm32', assets);
  const keyPrefix =
    explicitKeyPrefix ?? immutableReleasePrefix({ leanVersion, cacheKey, ref: releaseRef });
  const mirrorPrefix = explicitMirrorPrefix ?? keyPrefix;
  for (const asset of assets) asset.key = `${keyPrefix}/${asset.name}`;

  const manifest = {
    schemaVersion: 1,
    arch: 'wasm32',
    leanVersion,
    revision,
    cacheKey,
    runtime: `Lean ${leanVersion} Init`,
    bucket,
    primary: { label: 'Pages Functions (R2)', baseUrl: '/cdn/' },
    fallback: {
      label: fallbackBase.includes('/releases/download/') ? 'GitHub release' : 'GitHub raw',
      baseUrl: fallbackBase,
    },
    mirror: { label: 'ModelScope', baseUrl: mirrorBase, prefix: mirrorPrefix },
    assets,
  };

  writeFileSync(manifestOut, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    path.join(artifactDir, 'asset-manifest.json'),
    `${JSON.stringify({ schemaVersion: 1, arch: 'wasm32', leanVersion, revision, cacheKey, assets }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(artifactDir, 'SHA256SUMS'),
    `${assets.map((asset) => `${asset.sha256}  ${asset.name}`).join('\n')}\n`,
  );

  console.log(`runtime assets: ${assets.length} files (${packs.length} Init packs)`);
  for (const asset of assets) {
    console.log(
      `  ${asset.name.padEnd(28)} ${String(asset.bytes).padStart(10)} bytes  ` +
        `${asset.sha256.slice(0, 12)}  ${asset.encoding ?? 'raw'}`,
    );
  }
  console.log(`cacheKey: ${cacheKey}`);
  console.log(`manifest: ${path.relative(root, manifestOut)}`);
};

if (isMainModule(import.meta.url, process.argv[1])) {
  packageRuntimeAssets();
}
