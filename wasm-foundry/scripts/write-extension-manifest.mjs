#!/usr/bin/env node
/**
 * 从构建产物目录生成 config/lean4-runtime.json 的 extensions 段。
 *
 * 用法：
 *   node scripts/write-extension-manifest.mjs --std work/extensions/std --batteries work/extensions/batteries
 *   node scripts/write-extension-manifest.mjs --std ... --batteries ... \
 *     --init-real work/extensions/init-real \
 *     --teaching-tactics work/extensions/teaching-tactics \
 *     --aesop work/extensions/aesop \
 *     --plausible work/extensions/plausible
 *
 * 每个目录里应包含 <name>.index.json 与若干 <name>-NN.pack.gz.bin；
 * 可选的 <name>-ondemand-index.json 会作为 `depIndexAsset` 写入并标记 `mode: 'on-demand'`。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRuntimeCacheKey } from './lib/cache-key.ts';
import { parseFlagMap } from './lib/cli.ts';
import { applyImmutableManifestKeys, immutableReleasePrefix } from './lib/release-paths.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = parseFlagMap(process.argv.slice(2));

const manifestPath = path.resolve(
  args.get('manifest') ?? path.join(root, 'config/lean4-runtime.json'),
);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

const dirOf = (name) =>
  args.get(name) ?? process.env[`LEAN_${name.toUpperCase().replace(/-/g, '_')}_DIR`] ?? '';

const version =
  (typeof manifest.leanVersion === 'string' && manifest.leanVersion.trim() !== ''
    ? manifest.leanVersion
    : undefined) ?? /(\d+\.\d+\.\d+)/.exec(manifest.mirror?.prefix ?? manifest.runtime ?? '')?.[1];
if (!version) throw new Error('无法从 leanVersion / mirror.prefix / runtime 推导 Lean 版本');
const keyPrefix = `wasm-lean4/${version}/extensions`;
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const toAsset = (dir, id, name) => {
  const fullPath = path.join(dir, name);
  return {
    name,
    key: `${keyPrefix}/${id}/${name}`,
    bytes: readFileSync(fullPath).length,
    sha256: sha256(fullPath),
    contentType: name.endsWith('.json') ? 'application/json' : 'application/octet-stream',
  };
};

const isOnDemandIndex = (name) => name.endsWith('-ondemand-index.json');

export const OPTIONAL_EXTENSION_SPECS = [
  { id: 'init-real', label: 'InitReal', prefix: 'InitReal', requires: [] },
  { id: 'teaching-tactics', label: 'Teaching Tactics', prefix: 'TeachTactics', requires: [] },
  { id: 'aesop', label: 'Aesop', prefix: 'Aesop', requires: ['std', 'batteries'] },
  { id: 'plausible', label: 'Plausible', prefix: 'Plausible', requires: ['std', 'batteries'] },
];

const verifyExtensionChunks = (dir, indexName) => {
  const resolvedDir = path.resolve(dir);
  const indexPath = path.join(resolvedDir, indexName);
  const indexData = JSON.parse(readFileSync(indexPath, 'utf8'));
  if (!indexData || typeof indexData !== 'object' || !Array.isArray(indexData.chunks)) {
    throw new Error(`${indexPath} 缺少有效的 chunks 数组`);
  }
  for (const chunk of indexData.chunks) {
    if (!chunk || typeof chunk.path !== 'string' || !chunk.path) {
      throw new Error(`${indexPath} 包含无效的 chunk.path: ${JSON.stringify(chunk?.path)}`);
    }
    const resolvedChunk = path.resolve(resolvedDir, chunk.path);
    const rel = path.relative(resolvedDir, resolvedChunk);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`${indexPath} chunk 路径越界: ${JSON.stringify(chunk.path)}`);
    }
    if (!existsSync(resolvedChunk)) {
      throw new Error(`${indexPath} 引用的 chunk 不存在: ${chunk.path}`);
    }
    const data = readFileSync(resolvedChunk);
    if (typeof chunk.bytes !== 'number' || data.length !== chunk.bytes) {
      throw new Error(
        `${indexPath} chunk ${chunk.path} 字节数不匹配: 实际 ${data.length}，索引声明 ${chunk.bytes}`,
      );
    }
    const actualSha = createHash('sha256').update(data).digest('hex');
    const expectedSha = typeof chunk.sha256 === 'string' ? chunk.sha256.toLowerCase() : '';
    if (!expectedSha || actualSha !== expectedSha) {
      throw new Error(
        `${indexPath} chunk ${chunk.path} SHA-256 不匹配: 实际 ${actualSha}，索引声明 ${expectedSha || '(缺失)'}`,
      );
    }
  }
};

const buildExtension = ({ id, label, prefix, requires, dir }) => {
  if (!dir) throw new Error(`缺少 --${id} 目录`);
  if (!existsSync(dir)) throw new Error(`${dir} 不存在`);
  const entries = readdirSync(dir).sort();
  const depIndexNames = entries.filter(isOnDemandIndex);
  if (depIndexNames.length > 1) {
    throw new Error(`${dir} 包含多个 *-ondemand-index.json: ${depIndexNames.join(', ')}`);
  }
  const depIndexName = depIndexNames[0];
  const names = entries.filter(
    (name) =>
      !isOnDemandIndex(name) && (name.endsWith('.index.json') || name.endsWith('.pack.gz.bin')),
  );
  const indexNames = names.filter((name) => name.endsWith('.index.json'));
  if (indexNames.length === 0) {
    throw new Error(`${dir} 里没有 .index.json`);
  }
  if (indexNames.length > 1) {
    throw new Error(`${dir} 包含多个 .index.json: ${indexNames.join(', ')}`);
  }
  verifyExtensionChunks(dir, indexNames[0]);
  const assets = names.map((name) => toAsset(dir, id, name));
  const extension = { id, label, prefix, requires, assets };
  if (depIndexName) {
    extension.mode = 'on-demand';
    extension.depIndexAsset = toAsset(dir, id, depIndexName);
  }
  return extension;
};

const extensions = [
  buildExtension({
    id: 'std',
    label: 'Std',
    prefix: 'Std',
    requires: [],
    dir: dirOf('std'),
  }),
  buildExtension({
    id: 'batteries',
    label: 'Batteries',
    prefix: 'Batteries',
    requires: ['std'],
    dir: dirOf('batteries'),
  }),
];

for (const spec of OPTIONAL_EXTENSION_SPECS) {
  const dir = dirOf(spec.id);
  if (!dir) continue;
  extensions.push(buildExtension({ ...spec, dir }));
}

const isStagingPath = (value) =>
  typeof value === 'string' && /^wasm-lean4-staging(?:\/|$)/.test(value.trim().replace(/^\/+/, ''));

const hasStagingManifestPaths = (data) => {
  if (isStagingPath(data?.mirror?.prefix)) return true;
  if (Array.isArray(data?.assets) && data.assets.some((asset) => isStagingPath(asset?.key))) {
    return true;
  }
  if (Array.isArray(data?.extensions)) {
    for (const ext of data.extensions) {
      if (isStagingPath(ext?.depIndexAsset?.key)) return true;
      if (Array.isArray(ext?.assets) && ext.assets.some((asset) => isStagingPath(asset?.key))) {
        return true;
      }
    }
  }
  return false;
};

const inputHasStaging = hasStagingManifestPaths(manifest);
const releaseRef = (args.get('ref') ?? process.env.GITHUB_REF ?? '').trim();
if (!releaseRef && inputHasStaging) {
  throw new Error(
    '检测到 manifest 包含 wasm-lean4-staging 路径，但未提供 --ref 或 GITHUB_REF；拒绝静默回退到 production 通道',
  );
}

manifest.extensions = extensions;

manifest.cacheKey = computeRuntimeCacheKey('wasm32', manifest.assets, manifest.extensions);
const releasePrefix = immutableReleasePrefix({
  leanVersion: version,
  cacheKey: manifest.cacheKey,
  ref: releaseRef,
});
applyImmutableManifestKeys(manifest, releasePrefix);

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
for (const extension of manifest.extensions) {
  const allBytes =
    extension.assets.reduce((sum, asset) => sum + asset.bytes, 0) +
    (extension.depIndexAsset?.bytes ?? 0);
  const modeTag = extension.mode ? ` [${extension.mode}]` : '';
  console.log(
    `${extension.id}${modeTag}: ${extension.assets.length} assets` +
      `${extension.depIndexAsset ? ' + depIndexAsset' : ''}, ${(allBytes / 1024 ** 2).toFixed(2)} MiB`,
  );
  for (const asset of extension.assets) {
    console.log(`  ${asset.key} ${asset.bytes} ${asset.sha256.slice(0, 12)}`);
  }
  if (extension.depIndexAsset) {
    const dep = extension.depIndexAsset;
    console.log(`  ${dep.key} ${dep.bytes} ${dep.sha256.slice(0, 12)} (depIndexAsset)`);
  }
}
