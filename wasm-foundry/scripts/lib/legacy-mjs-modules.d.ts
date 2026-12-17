// 运行时 .mjs 模块的共享类型声明（原 upload-config.d.mts 与 mathlib-loader.d.mts）。
declare module '*/upload-config.mjs' {
  export type UploadConfigCli = {
    profile?: string;
    endpoint?: string;
    bucket?: string;
  };

  export type UploadConfigInput = {
    s3: boolean;
    local: boolean;
    cli?: UploadConfigCli;
    env?: Record<string, string | undefined>;
    manifest?: { bucket?: string };
  };

  export type UploadConfig = {
    s3: boolean;
    local: boolean;
    profile?: string;
    endpoint?: string;
    bucket?: string;
  };

  export function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined;

  export function resolveUploadConfig(input: UploadConfigInput): UploadConfig;
}

declare module '*/mathlib-loader.mjs' {
  // 浏览器按需加载器的类型声明；实现见 mathlib-loader.mjs。
  export interface OnDemandModule {
    readonly chunk: string;
    readonly imports: readonly string[];
    readonly bytes: number;
    readonly depth: number;
  }

  export interface OnDemandChunk {
    readonly id: string;
    readonly modules: readonly string[];
    readonly bytes: number;
    readonly dependsOn: readonly string[];
  }

  export interface OnDemandIndexLike {
    readonly schema: 1;
    readonly modules: Record<string, OnDemandModule>;
    readonly chunks: readonly OnDemandChunk[];
  }

  export interface LoadPlan {
    readonly modules: readonly string[];
    readonly chunkIds: readonly string[];
    readonly missing: readonly string[];
  }

  export interface ChunkLoadProgress {
    readonly chunk: string;
    readonly loaded: number;
    readonly total: number;
    readonly modules: number;
  }

  export interface LoaderOptions {
    readonly fetchChunk: (chunk: OnDemandChunk) => Promise<Uint8Array | ArrayBuffer>;
    readonly onChunk?: (
      chunk: OnDemandChunk,
      data: Uint8Array | ArrayBuffer,
    ) => void | Promise<void>;
    readonly onProgress?: (progress: ChunkLoadProgress) => void;
  }

  export interface EnsureResult extends LoadPlan {
    readonly loadedChunks: readonly string[];
    readonly reusedChunks: number;
  }

  export interface MathlibLoader {
    ensure(imports: readonly string[], options?: { signal?: AbortSignal }): Promise<EnsureResult>;
    prefetch(imports: readonly string[]): Promise<EnsureResult>;
    plan(imports: readonly string[]): LoadPlan;
    stats(): { readonly loadedChunks: readonly string[] };
  }

  export const planModules: (index: OnDemandIndexLike, imports: readonly string[]) => LoadPlan;

  export const createMathlibLoader: (
    index: OnDemandIndexLike,
    options: LoaderOptions,
  ) => MathlibLoader;
}
