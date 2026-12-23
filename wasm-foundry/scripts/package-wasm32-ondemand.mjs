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

const ARTIFACT_SUFFIXES = ['.olean', '.olean.server', '.olean.private', '.ilean', '.ir', '.ir.sig'];

const IMPORT_LINE_RE =
  /^(?:(?:public|meta|private|nonrec)\s+)*import\s+(?:all\s+)?([A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*)$/;

/** 去除 Lean 单行注释与支持嵌套的块注释，保留换行符以便逐行匹配 import。 */
const stripLeanComments = (code) => {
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
    out += ch;
    i += 1;
  }
  return out;
};

/** 提取 Lean 源文件头部 `import` 模块列表（遇到首个非 import/prelude/module 行停止）。 */
export const parseLeanImports = (code) => {
  const cleaned = stripLeanComments(code);
  const imports = [];
  const seen = new Set();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (line === 'prelude' || line === 'module') continue;
    const match = IMPORT_LINE_RE.exec(line);
    if (!match) break;
    const moduleName = match[1];
    if (!seen.has(moduleName)) {
      seen.add(moduleName);
      imports.push(moduleName);
    }
  }
  return imports;
};

/** 将相对 `.olean` 文件路径转换为 Lean 模块名（例如 `Aesop/A.olean` -> `Aesop.A`）。 */
export const oleanPathToModule = (relPath) =>
  relPath
    .replace(/\\/g, '/')
    .replace(/\.olean$/, '')
    .replace(/\//g, '.');

/** 根据文件字节偏移定位所属 pack chunk 的索引；越界或 chunks 为空时显式抛错。 */
export const findChunkIndex = (offset, chunks) => {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    throw new Error(`无法定位偏移 ${offset}：chunks 不能为空`);
  }
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (offset >= chunk.offset && offset < chunk.offset + chunk.uncompressedBytes) {
      return i;
    }
  }
  throw new Error(`文件偏移 ${offset} 超出所有 chunk 范围（共 ${chunks.length} 个 chunk）`);
};

/** 计算模块到叶子节点的 longest dependency depth（环安全）。 */
const computeDepths = (moduleNames, importsMap) => {
  const depths = new Map();
  const visiting = new Set();
  const visit = (name) => {
    if (depths.has(name)) return depths.get(name);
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

const resolveSourceFile = (srcDir, moduleName) => {
  const stem = moduleName.replace(/\./g, '/');
  const direct = path.join(srcDir, `${stem}.lean`);
  if (existsSync(direct)) return direct;
  return undefined;
};

const moduleBaseFromFile = (filePath) => {
  const normalized = filePath.replace(/\\/g, '/');
  for (const suffix of ARTIFACT_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return normalized.slice(0, -suffix.length).replace(/\//g, '.');
    }
  }
  return undefined;
};

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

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
}) => {
  const moduleNames = [...new Set(modules.map(oleanPathToModule))].sort();
  const moduleSet = new Set(moduleNames);

  const bytesByModule = new Map();
  const oleanOffsetByModule = new Map();
  for (const file of files) {
    const mod = moduleBaseFromFile(file.path);
    if (!mod || !moduleSet.has(mod)) continue;
    bytesByModule.set(mod, (bytesByModule.get(mod) ?? 0) + file.bytes);
    if (file.path.replace(/\\/g, '/').endsWith('.olean')) {
      oleanOffsetByModule.set(mod, file.offset);
    }
  }

  const importsMap = new Map();
  let edgeCount = 0;
  let externalCount = 0;
  for (const mod of moduleNames) {
    const sourceFile = resolveSourceFile(srcDir, mod);
    if (!sourceFile) {
      throw new Error(`找不到模块 ${mod} 对应的 Lean 源文件（srcDir: ${srcDir}）`);
    }
    const rawImports = parseLeanImports(readFileSync(sourceFile, 'utf8'));
    const internal = [];
    for (const imp of rawImports) {
      if (moduleSet.has(imp) && imp !== mod) internal.push(imp);
      else if (!moduleSet.has(imp)) externalCount += 1;
    }
    internal.sort();
    importsMap.set(mod, internal);
    edgeCount += internal.length;
  }

  const depths = computeDepths(moduleNames, importsMap);
  const chunkIdForIndex = (i) => `chunk-${String(i).padStart(4, '0')}`;
  const chunkModules = chunks.map(() => []);
  const chunkOfModule = new Map();
  const moduleEntries = {};

  for (const mod of moduleNames) {
    if (!oleanOffsetByModule.has(mod)) {
      throw new Error(`缺少模块 ${mod} 的 .olean 偏移信息`);
    }
    const offset = oleanOffsetByModule.get(mod);
    const chunkIdx = findChunkIndex(offset, chunks);
    const chunkId = chunkIdForIndex(chunkIdx);
    chunkOfModule.set(mod, chunkId);
    if (chunkModules[chunkIdx]) chunkModules[chunkIdx].push(mod);
    moduleEntries[mod] = {
      chunk: chunkId,
      imports: importsMap.get(mod) ?? [],
      bytes: bytesByModule.get(mod) ?? 0,
      depth: depths.get(mod) ?? 0,
    };
  }

  const chunkEntries = chunks.map((chunk, i) => {
    const id = chunkIdForIndex(i);
    const mods = chunkModules[i].sort();
    const depSet = new Set();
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
  let roots;
  if (moduleSet.has(prefix)) {
    roots = [prefix];
  } else {
    const importedByOther = new Set();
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
    schema: 1,
    mode: 'full',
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
      bytesSource: 'artifacts',
    },
  };
  const indexSha256 = sha256Hex(JSON.stringify(payloadForHash));
  return { ...payloadForHash, generatedAt, indexSha256 };
};
