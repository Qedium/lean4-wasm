// 浏览器运行时按需加载器：只根据目标 import 拉取依赖分块，并把解压后的数据交给宿主机落盘。
//
// 索引由 scripts/mathlib-on-demand.ts 生成（schema = 1）：
//   modules[module] = { chunk, imports, bytes, depth }
//   chunks[i]       = { id, modules, bytes, dependsOn }
// 规划器保证 `dependsOn` 只指向更早的分块，因此按分块数组顺序加载即可满足依赖。
//
// 用法：
//   const loader = createMathlibLoader(index, { fetchChunk, onChunk });
//   await loader.ensure(['Mathlib.Tactic.Ring']);
//   // onChunk 里把 bytes 写入 MEMFS 的 .olean/.ir 路径，再调用 Lean 的 importModules。

const chunkIndex = (id) => {
  const match = /^chunk-(\d+)$/.exec(id);
  return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
};

export const planModules = (index, imports) => {
  const selected = new Set();
  const missing = new Set();
  const stack = [...imports];
  while (stack.length > 0) {
    const module = stack.pop();
    if (selected.has(module)) continue;
    if (!Object.hasOwn(index.modules, module)) {
      missing.add(module);
      continue;
    }
    const entry = index.modules[module];
    selected.add(module);
    for (const imported of entry.imports) {
      if (!selected.has(imported)) stack.push(imported);
    }
  }
  const chunkIds = [...new Set([...selected].map((module) => index.modules[module].chunk))];
  chunkIds.sort((a, b) => chunkIndex(a) - chunkIndex(b));
  return { modules: [...selected].sort(), chunkIds, missing: [...missing].sort() };
};

export const createMathlibLoader = (index, options = {}) => {
  if (index?.schema !== 1) throw new Error('不支持的 mathlib 按需索引 schema');
  const { fetchChunk, onChunk, onProgress } = options;
  if (typeof fetchChunk !== 'function') throw new Error('createMathlibLoader 需要 fetchChunk');
  const chunks = new Map(index.chunks.map((chunk) => [chunk.id, chunk]));
  const loaded = new Set();
  const inflight = new Map();

  const chunkById = (id) => {
    const chunk = chunks.get(id);
    if (chunk === undefined) throw new Error(`索引缺少分块 ${id}`);
    return chunk;
  };

  const loadChunk = async (id) => {
    if (loaded.has(id)) return { id, reused: true };
    const pending = inflight.get(id);
    if (pending !== undefined) {
      await pending;
      return { id, reused: true };
    }
    const chunk = chunkById(id);
    const promise = (async () => {
      const data = await fetchChunk(chunk);
      if (typeof onChunk === 'function') await onChunk(chunk, data);
      loaded.add(id);
    })();
    inflight.set(id, promise);
    try {
      await promise;
    } finally {
      inflight.delete(id);
    }
    return { id, reused: false };
  };

  const ensure = async (imports, { signal } = {}) => {
    const plan = planModules(index, imports);
    const loadedNow = [];
    for (const id of plan.chunkIds) {
      if (signal?.aborted) throw new Error('mathlib 按需加载已取消');
      const result = await loadChunk(id);
      if (!result.reused) loadedNow.push(id);
      if (typeof onProgress === 'function') {
        onProgress({
          chunk: id,
          loaded: loadedNow.length,
          total: plan.chunkIds.length,
          modules: plan.modules.length,
        });
      }
    }
    return { ...plan, loadedChunks: loadedNow, reusedChunks: plan.chunkIds.length - loadedNow.length };
  };

  // 预取与 ensure 共用同一份 in-flight 缓存；重复调用不会产生并发重复下载。
  const prefetch = (imports) => ensure(imports);

  const stats = () => ({ loadedChunks: [...loaded].sort((a, b) => chunkIndex(a) - chunkIndex(b)) });

  return { ensure, prefetch, plan: (imports) => planModules(index, imports), stats };
};
