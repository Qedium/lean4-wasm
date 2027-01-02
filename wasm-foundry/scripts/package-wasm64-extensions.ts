// 打包 wasm64 可选库（Std/Lean 核心、Mathlib 教学子集）：
// 每个扩展产出 <prefix>.index.json + <prefix>-XX.pack.zst.bin，并写出 extensions.json
// 供 package-wasm64-runtime.ts 合并进运行时清单。
//
// 与基础 Init 资产的区别：扩展包按 id 分目录（<keyPrefix>/<id>/），
// 浏览器加载器按 manifest.extensions[].assets 单独校验与挂载。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { collectOleanManifest } from './ci/gen-olean-manifest.ts';
import {
  CliError,
  parseArgs,
  requireNumber,
  requireString,
  runCli,
  type FlagSpec,
} from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import { requireDir, requireFile } from './lib/fs-guards.ts';
import { normalizeReleasePath } from './lib/release-paths.ts';
import { packLibrary } from './pack-lean-lib.ts';

export interface Wasm64ExtensionAsset {
  readonly name: string;
  readonly key: string;
  readonly source: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly encoding?: 'zstd';
  readonly uncompressedBytes?: number;
  readonly uncompressedSha256?: string;
}

export interface Wasm64ExtensionEntry {
  readonly id: string;
  readonly label: string;
  readonly requires: readonly string[];
  readonly assets: readonly Wasm64ExtensionAsset[];
}

interface SpecExtension {
  readonly id: string;
  readonly label: string;
  readonly requires?: readonly string[];
  readonly lib: string;
  /** 按目录根递归收集；与 modules 二选一。 */
  readonly roots?: readonly string[];
  /** 显式模块清单 JSON（string[]），用于只打包闭包新增部分。 */
  readonly modules?: string;
  readonly prefix: string;
}

interface SpecFile {
  readonly keyPrefix: string;
  readonly level?: number;
  readonly chunkBytes?: number;
  /** requires 允许引用本次未重新打包、但已发布的外部扩展。 */
  readonly knownExtensions?: readonly string[];
  readonly extensions: readonly SpecExtension[];
}

export interface PackageExtensionsOptions {
  readonly specPath: string;
  readonly outDir: string;
  readonly level?: number;
  readonly chunkBytes?: number;
}

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

const readSpec = (path: string): SpecFile => {
  const raw = JSON.parse(readFileSync(requireFile(path, 'spec'), 'utf8')) as Partial<SpecFile>;
  if (typeof raw.keyPrefix !== 'string' || raw.keyPrefix.trim() === '') {
    throw new CliError('扩展 spec 缺少 keyPrefix');
  }
  let normalizedKeyPrefix: string;
  try {
    normalizedKeyPrefix = normalizeReleasePath(raw.keyPrefix, {
      label: '扩展 spec keyPrefix',
      stripTrailingSlash: true,
    });
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
  const rawExtensions: unknown = raw.extensions;
  if (!raw.extensions || !Array.isArray(rawExtensions) || raw.extensions.length === 0) {
    throw new CliError('扩展 spec 的 extensions 不能为空');
  }
  const extensions: readonly SpecExtension[] = raw.extensions;
  const ids = new Set<string>();
  const prefixes = new Set<string>();
  for (const extension of extensions) {
    if (!extension || typeof extension !== 'object') throw new CliError('扩展条目必须是对象');
    const { id, label, lib, roots, prefix } = extension as Partial<SpecExtension>;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id)) {
      throw new CliError(`扩展 id 非法: ${String(id)}`);
    }
    if (ids.has(id)) throw new CliError(`扩展 id 重复: ${id}`);
    ids.add(id);
    if (typeof label !== 'string' || label.trim() === '')
      throw new CliError(`扩展 ${id} 缺少 label`);
    if (typeof lib !== 'string' || lib.trim() === '') throw new CliError(`扩展 ${id} 缺少 lib`);
    const hasRoots = Array.isArray(roots) && roots.length > 0;
    const hasModules = typeof extension.modules === 'string' && extension.modules.trim() !== '';
    if (!hasRoots && !hasModules) throw new CliError(`扩展 ${id} 需要 roots 或 modules`);
    if (hasRoots && hasModules) throw new CliError(`扩展 ${id} 不能同时指定 roots 与 modules`);
    if (typeof prefix !== 'string' || !/^[a-z][a-z0-9-]*$/.test(prefix)) {
      throw new CliError(`扩展 ${id} 的 prefix 非法: ${String(prefix)}`);
    }
    if (prefixes.has(prefix)) {
      throw new CliError(`扩展 ${id} 的 prefix 重复: ${prefix}`);
    }
    prefixes.add(prefix);
    const known = new Set([...extensions.map((item) => item.id), ...(raw.knownExtensions ?? [])]);
    for (const dependency of extension.requires ?? []) {
      if (!known.has(dependency)) {
        throw new CliError(`扩展 ${id} 依赖了未声明的 ${dependency}`);
      }
    }
  }
  return { ...(raw as SpecFile), keyPrefix: normalizedKeyPrefix };
};

const MODULE_ARTIFACT_SUFFIXES = [
  '.olean',
  '.olean.server',
  '.olean.private',
  '.ilean',
  '.ir',
  '.ir.sig',
] as const;

/**
 * 按显式模块清单收集编译产物：保留全部 6 类后缀，且要求 .olean 与 .olean.private 必须存在。
 * 显式清单用于闭包新增部分，避免把整个 Mathlib 目录（上万模块）误打进增量扩展。
 */
const normalizeModuleRelPath = (module: string): string => {
  if (module.length === 0 || /[\s/\\\0]/.test(module)) {
    throw new CliError(`非法模块名: ${JSON.stringify(module)}`);
  }
  const segments = module.split('.');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new CliError(`非法模块名: ${JSON.stringify(module)}`);
  }
  return segments.join('/');
};

export const collectModuleArtifacts = (libDir: string, modules: readonly string[]): string[] => {
  const libRoot = resolve(libDir);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const module of modules) {
    const rel = normalizeModuleRelPath(module);
    if (seen.has(rel)) throw new CliError(`模块清单重复: ${module}`);
    seen.add(rel);
    const oleanPath = resolve(libRoot, `${rel}.olean`);
    const relCheck = relative(libRoot, oleanPath);
    if (relCheck === '' || relCheck.startsWith('..') || isAbsolute(relCheck)) {
      throw new CliError(`模块路径越界: ${module}`);
    }
    for (const suffix of MODULE_ARTIFACT_SUFFIXES) {
      const file = join(libRoot, `${rel}${suffix}`);
      if (existsSync(file)) out.push(`${rel}${suffix}`);
    }
    if (!existsSync(oleanPath)) {
      throw new CliError(`模块缺少 .olean: ${module}`);
    }
    if (!existsSync(join(libRoot, `${rel}.olean.private`))) {
      throw new CliError(`模块缺少 .olean.private（私有声明会丢）: ${module}`);
    }
  }
  return out.sort();
};

const readModuleList = (path: string): string[] => {
  const parsed = JSON.parse(readFileSync(requireFile(path, 'modules'), 'utf8')) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new CliError(`模块清单必须是字符串数组: ${path}`);
  }
  if (parsed.length === 0) throw new CliError(`模块清单为空: ${path}`);
  return parsed as string[];
};

export const packageWasm64Extensions = (
  options: PackageExtensionsOptions,
): Wasm64ExtensionEntry[] => {
  const spec = readSpec(options.specPath);
  const outDir = options.outDir;
  mkdirSync(outDir, { recursive: true });
  const keyPrefix = spec.keyPrefix;
  const level = options.level ?? spec.level ?? 19;
  const chunkBytes = options.chunkBytes ?? spec.chunkBytes;
  if (!Number.isInteger(level) || level < 1 || level > 22) {
    throw new CliError(`扩展压缩级别必须是 1..22，收到 ${level}`);
  }

  const extensions = spec.extensions.map((extension) => {
    const libDir = requireDir(extension.lib, `扩展 ${extension.id} 的 lib`);
    // includeIr 必须开：initFn 由 IR 解释器执行，没有 .ir / .ir.sig 时会抛
    // `(interpreter) unknown declaration ...`（wasm32 的 package-runtime-extension.mjs
    // 一直带这两个后缀，wasm64 之前漏了）。
    const files =
      extension.modules === undefined
        ? collectOleanManifest(libDir, { roots: extension.roots ?? [], includeIr: true })
        : collectModuleArtifacts(libDir, readModuleList(extension.modules));
    if (files.length === 0) {
      throw new CliError(
        `扩展 ${extension.id} 在 ${libDir} 的 roots=${(extension.roots ?? []).join(',')} / modules=${extension.modules ?? ''} 下没有 olean`,
      );
    }
    const packed = packLibrary({
      libDir,
      files,
      outDir,
      prefix: extension.prefix,
      ...(chunkBytes === undefined ? {} : { chunkBytes }),
      level,
    });
    const indexName = `${extension.prefix}.index.json`;
    const indexBytes = readFileSync(join(outDir, indexName));
    const assets: Wasm64ExtensionAsset[] = [
      {
        name: indexName,
        key: `${keyPrefix}/${extension.id}/${indexName}`,
        source: indexName,
        bytes: indexBytes.byteLength,
        sha256: sha256(indexBytes),
        contentType: 'application/json',
      },
      ...packed.receipts.map((receipt): Wasm64ExtensionAsset => ({
        name: receipt.name,
        key: `${keyPrefix}/${extension.id}/${receipt.name}`,
        source: receipt.name,
        bytes: receipt.bytes,
        sha256: receipt.sha256,
        contentType: 'application/octet-stream',
        encoding: 'zstd',
        uncompressedBytes: receipt.uncompressedBytes,
        uncompressedSha256: receipt.uncompressedSha256,
      })),
    ];
    const mb = (n: number): string => (n / (1024 * 1024)).toFixed(2);
    console.log(
      `extension ${extension.id}: ${packed.files} files, ${packed.chunks.length} chunks, raw=${mb(
        packed.rawBytes,
      )} MiB, zstd=${mb(packed.compressedBytes)} MiB`,
    );
    return {
      id: extension.id,
      label: extension.label,
      requires: extension.requires ?? [],
      assets,
    };
  });
  writeFileSync(join(outDir, 'extensions.json'), `${JSON.stringify(extensions, null, 2)}\n`);
  return extensions;
};

const SPEC: Record<string, FlagSpec> = {
  spec: { kind: 'string', required: true, valueName: 'file' },
  out: { kind: 'string', required: true, valueName: 'dir' },
  level: { kind: 'number', valueName: '1..22' },
  'chunk-bytes': { kind: 'number', valueName: 'N' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const level = parsed.flags.level === undefined ? undefined : requireNumber(parsed, 'level');
  const chunkBytes =
    parsed.flags['chunk-bytes'] === undefined ? undefined : requireNumber(parsed, 'chunk-bytes');
  const extensions = packageWasm64Extensions({
    specPath: requireString(parsed, 'spec'),
    outDir: requireString(parsed, 'out'),
    ...(level === undefined ? {} : { level }),
    ...(chunkBytes === undefined ? {} : { chunkBytes }),
  });
  console.log(`packaged ${extensions.length} wasm64 extensions`);
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
