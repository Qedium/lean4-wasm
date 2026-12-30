#!/usr/bin/env node
/**
 * 把扩展库（Std / Batteries）的 wasm32 oleans 打成独立 pack。
 *
 * 格式与 wasm-llvm 的 lean-init-*.pack 一致，但只收录指定模块前缀：
 * - <name>-00.pack.gz, ...
 * - <name>.index.json（root=/lean/lib/lean、chunks、files）
 *
 * 客户端可以在 Init 启动之后按需下载、挂载和释放这些 pack。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { parseFlagMap } from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import {
  buildOnDemandIndex,
  type PackChunkLike,
  type PackFileEntry,
} from './package-wasm32-ondemand.ts';

interface ExtensionPackChunk extends PackChunkLike {
  readonly encoding: 'zstd';
  readonly uncompressedSha256: string;
  readonly bytes: number;
  readonly sha256: string;
}

export const packageRuntimeExtension = (argv: readonly string[] = process.argv.slice(2)): void => {
  const args = parseFlagMap(argv);

  const oleanDir = path.resolve(args.get('oleans') ?? 'work/olean32');
  const outDir = path.resolve(args.get('out') ?? 'work/extensions');
  const prefix = (args.get('prefix') ?? 'Std').replace(/^\/+|\/+$/g, '');
  const name = args.get('name') ?? `lean-${prefix.toLowerCase()}`;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || name.includes('..')) {
    throw new Error(
      `无效的 --name 值: ${JSON.stringify(name)}（仅允许以字母/数字开头，且不含路径分隔符或 ..）`,
    );
  }
  const assertContainedInOutDir = (targetPath: string, label: string): string => {
    const rel = path.relative(outDir, targetPath).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      throw new Error(`${label} 越出输出目录边界: ${targetPath}`);
    }
    return targetPath;
  };
  const rawChunkBytes = args.get('chunk-bytes');
  const chunkBytes = rawChunkBytes === undefined ? 48 * 1024 * 1024 : Number(rawChunkBytes);
  if (
    (rawChunkBytes !== undefined && !/^\d+$/.test(rawChunkBytes)) ||
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes <= 0
  ) {
    throw new Error(
      `无效的 --chunk-bytes 值: ${JSON.stringify(rawChunkBytes)}（必须为正安全整数）`,
    );
  }
  const allowMissingIr = args.get('allow-missing-ir') === 'true';
  const srcArg = args.get('src');
  const srcDir = srcArg ? path.resolve(srcArg) : '';
  const onDemandOutArg = args.get('ondemand-out');
  const onDemandOutPath = onDemandOutArg
    ? path.resolve(onDemandOutArg)
    : path.join(outDir, `${name}-ondemand-index.json`);
  const extensions = ['.olean', '.olean.server', '.olean.private', '.ir', '.ir.sig'] as const;
  const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

  const walk = (rootDir: string, relative = ''): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(path.join(rootDir, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) out.push(...walk(rootDir, child));
      else if (entry.isFile()) out.push(child);
    }
    return out;
  };

  // 前缀匹配同时覆盖根模块本身：<prefix>/... 以及 <prefix>.olean / .ir / .ir.sig 等。
  const underPrefix = (file: string): boolean =>
    file === prefix || file.startsWith(`${prefix}/`) || file.startsWith(`${prefix}.`);
  const files = walk(oleanDir)
    .filter((file) => underPrefix(file) && extensions.some((ext) => file.endsWith(ext)))
    .sort();
  const modules = files.filter((file) => file.endsWith('.olean'));
  if (modules.length === 0) {
    throw new Error(`${oleanDir} 下没有 ${prefix} 的 .olean`);
  }
  if (!allowMissingIr) {
    for (const module of modules) {
      if (!files.includes(module.replace(/\.olean$/, '.ir'))) {
        throw new Error(`${module} 缺少对应的 .ir`);
      }
    }
  }

  const entries: PackFileEntry[] = [];
  const parts: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const bytes = readFileSync(path.join(oleanDir, file));
    entries.push({ path: file, offset, bytes: bytes.length });
    parts.push(bytes);
    offset += bytes.length;
  }
  const pack = Buffer.concat(parts, offset);

  mkdirSync(outDir, { recursive: true });
  const chunks: ExtensionPackChunk[] = [];
  for (let start = 0, index = 0; start < pack.length; start += chunkBytes, index += 1) {
    const raw = pack.subarray(start, Math.min(pack.length, start + chunkBytes));
    const chunkName = `${name}-${String(index).padStart(2, '0')}.pack.gz.bin`;
    const compressed = zstdCompressSync(raw, {
      params: { [constants.ZSTD_c_compressionLevel]: 19 },
    });
    writeFileSync(assertContainedInOutDir(path.join(outDir, chunkName), 'chunk'), compressed);
    chunks.push({
      path: chunkName,
      encoding: 'zstd',
      offset: start,
      uncompressedBytes: raw.length,
      uncompressedSha256: sha256(raw),
      bytes: compressed.length,
      sha256: sha256(compressed),
    });
  }

  const index = {
    schemaVersion: 1,
    root: '/lean/lib/lean',
    modules: modules.length,
    totalBytes: pack.length,
    sha256: sha256(pack),
    chunks,
    files: entries,
  };
  const indexBytes = Buffer.from(`${JSON.stringify(index, null, '\t')}\n`);
  writeFileSync(
    assertContainedInOutDir(path.join(outDir, `${name}.index.json`), 'index'),
    indexBytes,
  );

  const sums = [`${sha256(indexBytes)}  ${name}.index.json`];
  for (const chunk of chunks) sums.push(`${chunk.sha256}  ${chunk.path}`);

  let onDemandSummary = '';
  if (srcDir) {
    const onDemandIndex = buildOnDemandIndex({
      srcDir,
      prefix,
      modules,
      files: entries,
      chunks,
      chunkBytes,
    });
    const onDemandBytes = Buffer.from(`${JSON.stringify(onDemandIndex, null, '\t')}\n`);
    mkdirSync(path.dirname(onDemandOutPath), { recursive: true });
    writeFileSync(onDemandOutPath, onDemandBytes);
    const relOnDemand = path.relative(outDir, onDemandOutPath).replace(/\\/g, '/');
    if (
      relOnDemand !== '' &&
      relOnDemand !== '..' &&
      !relOnDemand.startsWith('../') &&
      !path.isAbsolute(relOnDemand)
    ) {
      sums.push(`${sha256(onDemandBytes)}  ${relOnDemand}`);
    }
    onDemandSummary = `, ondemand=${onDemandIndex.stats.edgeCount} edges`;
  }

  writeFileSync(path.join(outDir, 'SHA256SUMS'), `${sums.join('\n')}\n`);

  console.log(
    `${name}: ${modules.length} modules, ${(pack.length / 1024 / 1024).toFixed(2)} MiB raw, ` +
      `${chunks.length} chunks, ${(indexBytes.length / 1024).toFixed(1)} KiB index${onDemandSummary}`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) {
  packageRuntimeExtension();
}
