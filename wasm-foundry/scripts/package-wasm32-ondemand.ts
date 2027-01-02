#!/usr/bin/env node
/**
 * 为 wasm32 扩展包生成 schema = 1 按需依赖索引（<name>-ondemand-index.json）。
 *
 * 与 Qedium/lean-init-ide `src/runtime/mathlib-on-demand.ts` 的 `MathlibDepIndex`
 * 及本仓 `scripts/mathlib-on-demand.ts` 的 `OnDemandIndex` 结构完全一致：
 * - schema: 1
 * - modules: Record<moduleName, { chunk, imports, bytes, depth }>
 * - chunks: Array<{ id, modules, bytes, dependsOn }>
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface PackFileEntry {
  readonly path: string;
  readonly offset: number;
  readonly bytes: number;
}

export interface PackChunkLike {
  readonly path: string;
  readonly offset: number;
  readonly uncompressedBytes: number;
}

export interface OnDemandModuleEntry {
  readonly chunk: string;
  readonly imports: string[];
  readonly bytes: number;
  readonly depth: number;
}

export interface OnDemandChunkEntry {
  readonly id: string;
  readonly modules: string[];
  readonly bytes: number;
  readonly dependsOn: string[];
}

export interface OnDemandIndexStats {
  readonly moduleCount: number;
  readonly edgeCount: number;
  readonly externalCount: number;
  readonly chunkCount: number;
  readonly totalBytes: number;
  readonly maxChunkBytes: number;
  readonly maxDepth: number;
  readonly bytesSource: 'artifacts';
}

export interface OnDemandIndex {
  readonly schema: 1;
  readonly mode: 'full';
  readonly roots: string[];
  readonly chunkBytes: number;
  readonly modules: Record<string, OnDemandModuleEntry>;
  readonly chunks: OnDemandChunkEntry[];
  readonly stats: OnDemandIndexStats;
  readonly generatedAt: string;
  readonly indexSha256: string;
}

export interface BuildOnDemandIndexOptions {
  readonly srcDir: string;
  readonly prefix: string;
  readonly modules: readonly string[];
  readonly files: readonly PackFileEntry[];
  readonly chunks: readonly PackChunkLike[];
  readonly chunkBytes?: number;
  readonly generatedAt?: string;
}

const ARTIFACT_SUFFIXES = [
  '.olean',
  '.olean.server',
  '.olean.private',
  '.ilean',
  '.ir',
  '.ir.sig',
] as const;

const IMPORT_LINE_RE =
  /^(?:(?:public|meta|private|nonrec)\s+)*import\s+(?:all\s+)?([A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*)$/;

/** 去除 Lean 单行注释与支持嵌套的块注释，保留换行符以便逐行匹配 import。 */
const stripLeanComments = (code: string): string => {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === '-' && next === '/') {
        blockDepth -= 1;
        i += 2;
        continue;
      }
      if (ch === '\n') out += '\n';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '-') {
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    out += ch ?? '';
    i += 1;
  }
  return out;
};

/** 提取 Lean 源文件头部 `import` 模块列表（遇到首个非 import/prelude/module 行停止）。 */
export const parseLeanImports = (code: string): string[] => {
  const cleaned = stripLeanComments(code);
  const imports: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (line === 'prelude' || line === 'module') continue;
    const match = IMPORT_LINE_RE.exec(line);
    if (!match?.[1]) break;
    const moduleName = match[1];
    if (!seen.has(moduleName)) {
      seen.add(moduleName);
      imports.push(moduleName);
    }
  }
  return imports;
};

/** 将相对 `.olean` 文件路径转换为 Lean 模块名（例如 `Aesop/A.olean` -> `Aesop.A`）。 */
export const oleanPathToModule = (relPath: string): string =>
  relPath
    .replace(/\\/g, '/')
    .replace(/\.olean$/, '')
    .replace(/\//g, '.');

/** 根据文件字节偏移定位所属 pack chunk 的索引；越界或 chunks 为空时显式抛错。 */
export const findChunkIndex = (offset: number, chunks: readonly PackChunkLike[]): number => {
  const rawChunks: unknown = chunks;
  if (!Array.isArray(rawChunks) || chunks.length === 0) {
    throw new Error(`无法定位偏移 ${offset}：chunks 不能为空`);
  }
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunk && offset >= chunk.offset && offset < chunk.offset + chunk.uncompressedBytes) {
      return i;
    }
  }
  throw new Error(`文件偏移 ${offset} 超出所有 chunk 范围（共 ${chunks.length} 个 chunk）`);
};

/** 计算模块到叶子节点的 longest dependency depth（环安全）。 */
const computeDepths = (
  moduleNames: readonly string[],
  importsMap: ReadonlyMap<string, readonly string[]>,
): Map<string, number> => {
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (name: string): number => {
    const cached = depths.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return 0;
    visiting.add(name);
    let maxChild = -1;
    for (const dep of importsMap.get(name) ?? []) {
      const childDepth = visit(dep);
      if (childDepth > maxChild) maxChild = childDepth;
    }
    visiting.delete(name);
    const depth = maxChild + 1;
    depths.set(name, depth);
    return depth;
  };
  for (const name of moduleNames) visit(name);
  return depths;
};

const resolveSourceFile = (srcDir: string, moduleName: string): string | undefined => {
  const stem = moduleName.replace(/\./g, '/');
  const direct = path.join(srcDir, `${stem}.lean`);
  if (existsSync(direct)) return direct;
  return undefined;
};

const moduleBaseFromFile = (filePath: string): string | undefined => {
  const normalized = filePath.replace(/\\/g, '/');
  for (const suffix of ARTIFACT_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return normalized.slice(0, -suffix.length).replace(/\//g, '.');
    }
  }
  return undefined;
};

const sha256Hex = (data: string): string => createHash('sha256').update(data).digest('hex');

/**
 * 构建兼容 lean-init-ide `MathlibDepIndex` 与 lean4-wasm `OnDemandIndex` 的 schema = 1 索引。
 */
export const buildOnDemandIndex = ({
  srcDir,
  prefix,
  modules,
  files,
  chunks,
  chunkBytes = 48 * 1024 * 1024,
  generatedAt = new Date().toISOString(),
}: BuildOnDemandIndexOptions): OnDemandIndex => {
  const moduleNames = [...new Set(modules.map(oleanPathToModule))].sort();
  const moduleSet = new Set(moduleNames);

  const bytesByModule = new Map<string, number>();
  const oleanOffsetByModule = new Map<string, number>();
  for (const file of files) {
    const mod = moduleBaseFromFile(file.path);
    if (!mod || !moduleSet.has(mod)) continue;
    bytesByModule.set(mod, (bytesByModule.get(mod) ?? 0) + file.bytes);
    if (file.path.replace(/\\/g, '/').endsWith('.olean')) {
      oleanOffsetByModule.set(mod, file.offset);
    }
  }

  const importsMap = new Map<string, string[]>();
  let edgeCount = 0;
  let externalCount = 0;
  for (const mod of moduleNames) {
    const sourceFile = resolveSourceFile(srcDir, mod);
    if (!sourceFile) {
      throw new Error(`找不到模块 ${mod} 对应的 Lean 源文件（srcDir: ${srcDir}）`);
    }
    const rawImports = parseLeanImports(readFileSync(sourceFile, 'utf8'));
    const internal: string[] = [];
    for (const imp of rawImports) {
      if (moduleSet.has(imp) && imp !== mod) internal.push(imp);
      else if (!moduleSet.has(imp)) externalCount += 1;
    }
    internal.sort();
    importsMap.set(mod, internal);
    edgeCount += internal.length;
  }

  const depths = computeDepths(moduleNames, importsMap);
  const chunkIdForIndex = (i: number): string => `chunk-${String(i).padStart(4, '0')}`;
  const chunkModules: string[][] = chunks.map(() => []);
  const chunkOfModule = new Map<string, string>();
  const moduleEntries: Record<string, OnDemandModuleEntry> = {};

  for (const mod of moduleNames) {
    const offset = oleanOffsetByModule.get(mod);
    if (offset === undefined) {
      throw new Error(`缺少模块 ${mod} 的 .olean 偏移信息`);
    }
    const chunkIdx = findChunkIndex(offset, chunks);
    const chunkId = chunkIdForIndex(chunkIdx);
    chunkOfModule.set(mod, chunkId);
    chunkModules[chunkIdx]?.push(mod);
    moduleEntries[mod] = {
      chunk: chunkId,
      imports: importsMap.get(mod) ?? [],
      bytes: bytesByModule.get(mod) ?? 0,
      depth: depths.get(mod) ?? 0,
    };
  }

  const chunkEntries: OnDemandChunkEntry[] = chunks.map((chunk, i) => {
    const id = chunkIdForIndex(i);
    const mods = (chunkModules[i] ?? []).sort();
    const depSet = new Set<string>();
    for (const mod of mods) {
      for (const imp of importsMap.get(mod) ?? []) {
        const depChunk = chunkOfModule.get(imp);
        if (depChunk && depChunk !== id) depSet.add(depChunk);
      }
    }
    return {
      id,
      modules: mods,
      bytes: chunk.uncompressedBytes,
      dependsOn: [...depSet].sort(),
    };
  });

  if (moduleNames.length === 0) {
    throw new Error(`无法构建按需索引：模块列表为空（prefix: ${prefix}）`);
  }
  let roots: string[];
  if (moduleSet.has(prefix)) {
    roots = [prefix];
  } else {
    const importedByOther = new Set<string>();
    for (const mod of moduleNames) {
      for (const imp of importsMap.get(mod) ?? []) {
        if (moduleSet.has(imp) && imp !== mod) importedByOther.add(imp);
      }
    }
    const zeroInDegree = moduleNames.filter((mod) => !importedByOther.has(mod));
    roots = zeroInDegree.length > 0 ? zeroInDegree : moduleNames.slice(0, 1);
  }
  const totalBytes = chunkEntries.reduce((sum, entry) => sum + entry.bytes, 0);
  const maxChunkBytes = chunkEntries.reduce((max, entry) => Math.max(max, entry.bytes), 0);
  const maxDepth = moduleNames.reduce((max, mod) => Math.max(max, depths.get(mod) ?? 0), 0);

  const payloadForHash = {
    schema: 1 as const,
    mode: 'full' as const,
    roots,
    chunkBytes,
    modules: moduleEntries,
    chunks: chunkEntries,
    stats: {
      moduleCount: moduleNames.length,
      edgeCount,
      externalCount,
      chunkCount: chunkEntries.length,
      totalBytes,
      maxChunkBytes,
      maxDepth,
      bytesSource: 'artifacts' as const,
    },
  };
  const indexSha256 = sha256Hex(JSON.stringify(payloadForHash));
  return { ...payloadForHash, generatedAt, indexSha256 };
};
