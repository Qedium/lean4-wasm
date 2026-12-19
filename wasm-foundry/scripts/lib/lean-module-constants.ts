// Mathlib 模块统计、打包与按需索引共用的常量，避免各脚本各自维护导致口径漂移。

/** 随基础运行时单独发布的根模块，不计入 Mathlib 扩展闭包或外部依赖。 */
export const CORE_ROOTS: ReadonlySet<string> = new Set(['Init', 'Std', 'Lean', 'Lake']);

/**
 * Lean 模块必须完整保留的六类编译产物（含 `.olean.private` / `.ir` / `.ir.sig`）。
 * 缺失 `.olean.private` 或 `.ir` 会导致 `initFn` / `unknown declaration` 与编译加载失败。
 */
export const ARTIFACT_SUFFIXES = [
  '.olean',
  '.olean.server',
  '.olean.private',
  '.ilean',
  '.ir',
  '.ir.sig',
] as const;
export type ArtifactSuffix = (typeof ARTIFACT_SUFFIXES)[number];

/** 每个模块内编译产物的稳定排序权重（与 `ARTIFACT_SUFFIXES` 顺序一致）。 */
export const SUFFIX_RANK: ReadonlyMap<string, number> = new Map(
  ARTIFACT_SUFFIXES.map((suffix, index) => [suffix, index]),
);

/**
 * Mathlib 分片/打包默认分块大小：48 MiB。
 * 与 `run-mathlib-full-pack.sh` 中 `CHUNK_BYTES` 保持一致，避免大包与按需索引口径分叉。
 */
export const DEFAULT_CHUNK_BYTES = 48 * 1024 * 1024;
