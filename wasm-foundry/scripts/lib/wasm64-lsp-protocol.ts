// wasm64 LSP 探针共享协议常量与消息类型（诊断 CLI 与浏览器 harness 共用）。

// watchdogMain 解析 /etc/localtime，合成数据会被 forceExit，直接用宿主时区文件。
// 没有 tzdata（比如本地 Windows）时退回 SDK 内置的 123 字节 UTC TZif。
export const FALLBACK_TZIF = Uint8Array.from([
  84, 90, 105, 102, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 85, 84, 67, 0, 84, 90, 105,
  102, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 85, 84, 67, 0, 10, 85, 84, 67, 48, 10,
]);

// 与 SDK 的 LeanStdin 一致：16 字节控制区 + 环形负载。
export const RING_BYTES = 8 * 1024 * 1024 + 8192;

export const DEFAULT_GOOD_BODY = 'example : 1 + 1 = 2 := rfl\n';

export interface Diagnostic {
  readonly range?: { readonly start?: { readonly line?: number; readonly character?: number } };
  readonly severity?: number;
  readonly message?: string;
}

export interface LspMessage {
  readonly jsonrpc?: string;
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: {
    readonly capabilities?: unknown;
    readonly serverInfo?: { readonly name?: string };
  };
}
