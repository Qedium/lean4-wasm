// 打包实验性 wasm64 运行时交付目录（lean-lsp-adapted.mjs + lean-lsp.wasm.zst +
// 分片 zstd 64 位 Init 资产 + wasm64-runtime-manifest.json + SHA256SUMS），
// 供 Cloudflare R2（经主站 Pages Function /cdn/ 同源网关，浏览器唯一数据源）发布；
// GitHub Release 仅作可选归档与构建期参考（无 CORS 头，浏览器端无 Release 回退源）。
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { collectOleanManifest } from './ci/gen-olean-manifest.ts';
import {
  CliError,
  optionalString,
  parseArgs,
  requireNumber,
  requireString,
  runCli,
  type FlagSpec,
} from './lib/cli.ts';
import { computeRuntimeCacheKey } from './lib/cache-key.ts';
import { isMainModule } from './lib/entry.ts';
import { requireDir, requireFile } from './lib/fs-guards.ts';
import { LEAN_PIN } from './pin-lean.ts';
import { immutableReleasePrefix, normalizeReleasePath } from './lib/release-paths.ts';
import { packLibrary } from './pack-lean-lib.ts';
import type { Wasm64ExtensionEntry } from './package-wasm64-extensions.ts';

export interface Wasm64AssetEntry {
  readonly name: string;
  readonly key: string;
  readonly source: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly ranged?: true;
  readonly encoding?: 'zstd';
  readonly uncompressedBytes?: number;
  readonly uncompressedSha256?: string;
}

export interface Wasm64RuntimeManifest {
  readonly schemaVersion: 1;
  readonly experimental: true;
  readonly arch: 'wasm64';
  readonly leanVersion: string;
  readonly cacheKey: string;
  readonly runtime: string;
  readonly bucket: string;
  readonly primary: { readonly label: string; readonly baseUrl: string };
  readonly fallback: { readonly label: string; readonly baseUrl: string };
  readonly mirror?: {
    readonly label: string;
    readonly baseUrl: string;
    readonly prefix?: string;
  };
  readonly assets: readonly Wasm64AssetEntry[];
  readonly extensions?: readonly Wasm64ExtensionEntry[];
}

export interface PackageWasm64Options {
  readonly gluePath: string;
  readonly wasmPath: string;
  readonly wasmZstPath: string;
  readonly libDir: string;
  readonly outDir: string;
  readonly leanVersion?: string;
  readonly keyPrefix?: string;
  readonly ref?: string;
  readonly fallbackBaseUrl?: string;
  readonly mirrorBaseUrl?: string;
  readonly mirrorLabel?: string;
  readonly mirrorPrefix?: string;
  readonly bucket?: string;
  readonly level?: number;
  readonly chunkBytes?: number;
  /** package-wasm64-extensions.ts 产出的 extensions.json；存在时合并进清单。 */
  readonly extensionsPath?: string;
  /** 扩展包所在目录，默认取 extensionsPath 的目录。 */
  readonly extensionsDir?: string;
}

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

const normalizePrefix = (raw: string, label: string): string => {
  try {
    return normalizeReleasePath(raw, { label, stripTrailingSlash: true });
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
};

export const packageWasm64Runtime = (options: PackageWasm64Options): Wasm64RuntimeManifest => {
  const glueFile = requireFile(options.gluePath, 'lean-lsp-adapted.mjs');
  const wasmFile = requireFile(options.wasmPath, 'lean-lsp.wasm');
  const wasmZstFile = requireFile(options.wasmZstPath, 'lean-lsp.wasm.zst');
  const libDir = requireDir(options.libDir, 'lib');
  const outDir = options.outDir;

  const leanVersion = options.leanVersion ?? LEAN_PIN.version;
  const explicitKeyPrefix =
    options.keyPrefix !== undefined ? normalizePrefix(options.keyPrefix, 'keyPrefix') : undefined;
  const keyPrefix = explicitKeyPrefix ?? `wasm-lean4/${leanVersion}-wasm64`;
  const bucket = options.bucket ?? 'lean4-ide-releases';
  const fallbackBaseUrl =
    options.fallbackBaseUrl ??
    `https://github.com/Qedium/lean4-wasm/releases/download/runtime-v${leanVersion}-wasm64/`;

  mkdirSync(outDir, { recursive: true });

  const glueName = 'lean-lsp-adapted.mjs';
  const wasmZstName = 'lean-lsp.wasm.zst';
  copyFileSync(glueFile, join(outDir, glueName));
  copyFileSync(wasmZstFile, join(outDir, wasmZstName));

  const glueBytes = readFileSync(glueFile);
  const wasmRawBytes = readFileSync(wasmFile);
  const wasmZstBytes = readFileSync(wasmZstFile);

  // 与 wasm32 对齐：Init 的 .ir / .ir.sig 也要打进基础包，否则解释器执行 initFn 时报
  // `(interpreter) unknown declaration`。
  const initFiles = collectOleanManifest(libDir, { roots: ['Init'], includeIr: true });
  if (initFiles.length === 0) {
    throw new CliError(`lib 目录缺少 Init olean: ${libDir}`);
  }

  const packResult = packLibrary({
    libDir,
    files: initFiles,
    outDir,
    prefix: 'lean-init-64',
    ...(options.chunkBytes === undefined ? {} : { chunkBytes: options.chunkBytes }),
    level: options.level ?? 19,
  });

  const indexName = 'lean-init-64.index.json';
  const indexBytes = readFileSync(join(outDir, indexName));

  let assets: Wasm64AssetEntry[] = [
    {
      name: glueName,
      key: `${keyPrefix}/${glueName}`,
      source: glueName,
      bytes: glueBytes.byteLength,
      sha256: sha256(glueBytes),
      contentType: 'text/javascript',
    },
    {
      name: wasmZstName,
      key: `${keyPrefix}/${wasmZstName}`,
      source: wasmZstName,
      bytes: wasmZstBytes.byteLength,
      sha256: sha256(wasmZstBytes),
      contentType: 'application/octet-stream',
      ranged: true,
      encoding: 'zstd',
      uncompressedBytes: wasmRawBytes.byteLength,
      uncompressedSha256: sha256(wasmRawBytes),
    },
    {
      name: indexName,
      key: `${keyPrefix}/${indexName}`,
      source: indexName,
      bytes: indexBytes.byteLength,
      sha256: sha256(indexBytes),
      contentType: 'application/json',
    },
    ...packResult.receipts.map((receipt): Wasm64AssetEntry => ({
      name: receipt.name,
      key: `${keyPrefix}/${receipt.name}`,
      source: receipt.name,
      bytes: receipt.bytes,
      sha256: receipt.sha256,
      contentType: 'application/octet-stream',
      ranged: true,
      encoding: 'zstd',
      uncompressedBytes: receipt.uncompressedBytes,
      uncompressedSha256: receipt.uncompressedSha256,
    })),
  ];

  let extensions: Wasm64ExtensionEntry[] | undefined;
  if (options.extensionsPath) {
    const specPath = requireFile(options.extensionsPath, 'extensions');
    const extDir = requireDir(options.extensionsDir ?? dirname(specPath), 'extensions dir');
    extensions = JSON.parse(readFileSync(specPath, 'utf8')) as Wasm64ExtensionEntry[];
    if (!Array.isArray(extensions) || extensions.length === 0) {
      throw new CliError(`扩展清单为空: ${specPath}`);
    }
    for (const extension of extensions) {
      if (!/^[a-z][a-z0-9-]*$/.test(extension.id)) {
        throw new CliError(`扩展 id 非法: ${extension.id}`);
      }
      const resolvedExtDir = resolve(extDir);
      const resolvedOutDir = resolve(outDir);
      const resolveContained = (rootDir: string, rawPath: string, label: string): string => {
        let clean: string;
        try {
          clean = normalizeReleasePath(rawPath, { label });
        } catch (error) {
          throw new CliError(error instanceof Error ? error.message : String(error));
        }
        const candidate = resolve(rootDir, clean);
        const rel = relative(rootDir, candidate);
        if (
          !rel ||
          rel === '..' ||
          rel.startsWith('../') ||
          rel.startsWith('..\\') ||
          isAbsolute(rel)
        ) {
          throw new CliError(`${label} 越界，必须位于根目录内: ${JSON.stringify(rawPath)}`);
        }
        return candidate;
      };
      for (const asset of extension.assets) {
        const sourceCandidate = resolveContained(
          resolvedExtDir,
          asset.source,
          `${extension.id} asset.source`,
        );
        const targetCandidate = resolveContained(
          resolvedOutDir,
          asset.name,
          `${extension.id} asset.name`,
        );
        const source = requireFile(sourceCandidate, `${extension.id}/${asset.name}`);
        const bytes = readFileSync(source);
        if (bytes.byteLength !== asset.bytes) {
          throw new CliError(
            `${extension.id}/${asset.name} 长度 ${bytes.byteLength} != 清单 ${asset.bytes}`,
          );
        }
        if (sha256(bytes) !== asset.sha256) {
          throw new CliError(`${extension.id}/${asset.name} SHA-256 与清单不一致`);
        }
        if (resolve(targetCandidate) !== resolve(source)) {
          mkdirSync(dirname(targetCandidate), { recursive: true });
          copyFileSync(source, targetCandidate);
        }
      }
    }
  }

  const cacheKey = computeRuntimeCacheKey('wasm64', assets, extensions ?? []);
  const finalKeyPrefix =
    explicitKeyPrefix ??
    immutableReleasePrefix({
      leanVersion,
      cacheKey,
      ...(options.ref === undefined ? {} : { ref: options.ref }),
    });
  assets = assets.map((asset) => ({ ...asset, key: `${finalKeyPrefix}/${asset.name}` }));
  if (extensions) {
    extensions = extensions.map((extension) => ({
      ...extension,
      assets: extension.assets.map((asset) => ({
        ...asset,
        key: `${finalKeyPrefix}/extensions/${extension.id}/${asset.name}`,
      })),
    }));
  }

  const mirrorBaseUrl =
    options.mirrorBaseUrl ?? 'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/';
  const mirrorLabel = options.mirrorLabel ?? '魔搭镜像（国内）';
  const mirrorPrefix =
    options.mirrorPrefix !== undefined
      ? normalizePrefix(options.mirrorPrefix, 'mirrorPrefix')
      : finalKeyPrefix;

  const manifest: Wasm64RuntimeManifest = {
    schemaVersion: 1,
    experimental: true,
    arch: 'wasm64',
    leanVersion,
    cacheKey,
    runtime: `Lean ${leanVersion} Init (wasm64 experimental)`,
    bucket,
    primary: { label: 'Pages Functions (R2)', baseUrl: '/cdn/' },
    fallback: { label: 'GitHub release', baseUrl: fallbackBaseUrl },
    ...(mirrorBaseUrl
      ? { mirror: { label: mirrorLabel, baseUrl: mirrorBaseUrl, prefix: mirrorPrefix } }
      : {}),
    assets,
    ...(extensions ? { extensions } : {}),
  };

  writeFileSync(
    join(outDir, 'wasm64-runtime-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  const allAssets = [...assets, ...(extensions?.flatMap((extension) => extension.assets) ?? [])];
  const checksumLines = allAssets.map((asset) => `${asset.sha256}  ${asset.name}`).join('\n');
  writeFileSync(join(outDir, 'SHA256SUMS'), `${checksumLines}\n`);

  return manifest;
};

const SPEC: Record<string, FlagSpec> = {
  glue: { kind: 'string', required: true, valueName: 'file' },
  wasm: { kind: 'string', required: true, valueName: 'file' },
  'wasm-zst': { kind: 'string', required: true, valueName: 'file' },
  lib: { kind: 'string', required: true, valueName: 'dir' },
  out: { kind: 'string', required: true, valueName: 'dir' },
  'lean-version': { kind: 'string', valueName: 'ver' },
  'key-prefix': { kind: 'string', valueName: 'prefix' },
  ref: { kind: 'string', valueName: 'git-ref' },
  'fallback-base': { kind: 'string', valueName: 'url' },
  'mirror-base': { kind: 'string', valueName: 'url' },
  'mirror-label': { kind: 'string', valueName: 'label' },
  'mirror-prefix': { kind: 'string', valueName: 'prefix' },
  bucket: { kind: 'string', valueName: 'name' },
  level: { kind: 'number', valueName: 'n' },
  extensions: { kind: 'string', valueName: 'file' },
  'extensions-dir': { kind: 'string', valueName: 'dir' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  if (parsed.positionals.length > 0) {
    throw new CliError(`多余位置参数: ${parsed.positionals.join(' ')}`);
  }
  const level = 'level' in parsed.flags ? requireNumber(parsed, 'level') : undefined;
  if (level !== undefined && (!Number.isInteger(level) || level < 1 || level > 22)) {
    throw new CliError(`--level 必须是 1..22 的整数，收到 ${level}`);
  }
  const leanVersion = optionalString(parsed, 'lean-version');
  const keyPrefix = optionalString(parsed, 'key-prefix');
  const ref = optionalString(parsed, 'ref');
  const fallbackBaseUrl = optionalString(parsed, 'fallback-base');
  const mirrorBaseUrl = optionalString(parsed, 'mirror-base');
  const mirrorLabel = optionalString(parsed, 'mirror-label');
  const mirrorPrefix = optionalString(parsed, 'mirror-prefix');
  const bucket = optionalString(parsed, 'bucket');
  const extensionsPath = optionalString(parsed, 'extensions');
  const extensionsDir = optionalString(parsed, 'extensions-dir');
  const manifest = packageWasm64Runtime({
    gluePath: requireString(parsed, 'glue'),
    wasmPath: requireString(parsed, 'wasm'),
    wasmZstPath: requireString(parsed, 'wasm-zst'),
    libDir: requireString(parsed, 'lib'),
    outDir: requireString(parsed, 'out'),
    ...(leanVersion === undefined ? {} : { leanVersion }),
    ...(keyPrefix === undefined ? {} : { keyPrefix }),
    ...(ref === undefined ? {} : { ref }),
    ...(fallbackBaseUrl === undefined ? {} : { fallbackBaseUrl }),
    ...(mirrorBaseUrl === undefined ? {} : { mirrorBaseUrl }),
    ...(mirrorLabel === undefined ? {} : { mirrorLabel }),
    ...(mirrorPrefix === undefined ? {} : { mirrorPrefix }),
    ...(bucket === undefined ? {} : { bucket }),
    ...(level === undefined ? {} : { level }),
    ...(extensionsPath === undefined ? {} : { extensionsPath }),
    ...(extensionsDir === undefined ? {} : { extensionsDir }),
  });
  console.log(
    `packaged ${manifest.assets.length} wasm64 assets (cacheKey=${manifest.cacheKey}) -> ${requireString(parsed, 'out')}`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
