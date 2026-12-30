#!/usr/bin/env bash
# 链接一个 LSP 专用的 wasm 变体：-sPROXY_TO_PTHREAD=1。
#
# 为什么需要第二份产物：Lean 的 FileWorker 用 `Std.Channel.forAsync (prio := .dedicated)`
# 把 LSP 输出放到专用线程。默认构建里 main 跑在主 JS 线程上，harness 在主线程
# `Atomics.wait` 等 stdin 时，pthread 的消息永远泵不回来，publishDiagnostics 就出不来。
# PROXY_TO_PTHREAD 把 main 放到 pthread 上，主线程空出来泵消息。
#
# 用法: bash scripts/link-wasm64-lsp.sh <repoRoot> [--release]   （需要已 source emsdk）
# --release 会写到 work/release-lsp/，剥离 --profiling-funcs 与 EXCEPTION_STACK_TRACES，
# 并压出 lean-lsp.wasm.zst 供生产环境评估体积。
set -euo pipefail
ROOT="${1:?usage: link-wasm64-lsp.sh <repoRoot> [--release]}"
MODE="${2:-}"
if [ -n "$MODE" ] && [ "$MODE" != "--release" ]; then
  echo "unknown flag: $MODE" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/wasm64-linker-profile.sh
source "$SCRIPT_DIR/lib/wasm64-linker-profile.sh"

WORK="$ROOT/work"
BUILD="$WORK/build-wasm"
OBJ="$WORK/obj"
GMP="$WORK/gmp-install"

DEBUG_FLAGS=("${WASM64_DEBUG_FLAGS[@]}")
DIST="$WORK/dist"
if [ "$MODE" = "--release" ]; then
  DEBUG_FLAGS=()
  DIST="$WORK/release-lsp"
fi
mkdir -p "$DIST"

# 相对于 wasm64-linker-profile.sh 基线的 LSP 目标显式覆盖：
# - INITIAL_MEMORY=268435456 (256 MiB，基线 512 MiB)：与 wasm32 生产一致，按需扩展到 16 GiB，
#   小文件不再无谓提交 512 MiB 线性内存，前端也能真实观测到 memory.grow。
# - DEFAULT_PTHREAD_STACK_SIZE=33554432 (32 MiB，基线 64 MiB)：降低多 worker 驻留栈内存。
# - PTHREAD_POOL_SIZE=16 (基线 8)：与 wasm32 线上已验证的 16 对齐，避免 48 个预创建 Worker
#   占满槽位，同时为 LSP `-j4` 留出余量。注意：adapt-glue.ts 补丁 5 已改写 getNewWorker()，
#   池耗尽时会直接同步抛错（"Lean LSP exhausted its pthread pool (...)"）快速失败，
#   而不会按需新建线程——这里的 16 是适配后 LSP 运行时的硬上限。
# - MALLOC=mimalloc：多线程下 dlmalloc 的全局锁是分配热点，沿用带线程缓存的 mimalloc。
# - PROXY_TO_PTHREAD=1 (基线 0)：把 main 放到 pthread 上，空出主线程泵代理队列。
WASM64_INITIAL_MEMORY=268435456
WASM64_DEFAULT_PTHREAD_STACK_SIZE=33554432
WASM64_PTHREAD_POOL_SIZE=16
WASM64_MALLOC="mimalloc"
WASM64_PROXY_TO_PTHREAD=1
wasm64_build_link_flags

emcc "${WASM64_ARCH_FLAGS[@]}" "$WASM64_OPT_LEVEL" -pthread -fwasm-exceptions @"$OBJ/objs.rsp" "$OBJ/symtab.o" \
  "$BUILD/lib/temp/libleanmain.a" "$BUILD/lib/temp/libleanshell.a" \
  "$BUILD/lib/lean/libleancpp.a" "$BUILD/lib/lean/libleanrt.a" "$GMP/lib/libgmp.a" \
  "$BUILD/libuv/src/libuv/libuv.a" \
  "${WASM64_LINK_FLAGS[@]}" \
  "${DEBUG_FLAGS[@]}" \
  -o "$DIST/lean-lsp.mjs"

# emcc -O3 已按精确目标特性（Memory64、tail-call、SIMD128、wasm-exceptions）自动运行 wasm-opt -O3，
# 并经 wasm64-linker-profile.sh 注入 --one-caller-inline-max-function-size=20，防止单调用者
# LEAN_NOINLINE 大帧/冷路径函数在 release/debug 下被重新吞回调用者（不关闭 LLVM 与小函数内联）。
# 禁止再额外追加 `wasm-opt -O3 --all-features`：既重复耗费 6–10 GB 峰值 CI 内存，
# 也可能引入不兼容 Safari 27.3 Memory64 的 post-MVP 指令。

# 可选的独立后链接尾调用栈指针提升 pass（Refs: #225）。设 WASM64_HOIST_SP=0 可关闭。
WASM64_HOIST_SP="${WASM64_HOIST_SP:-1}"
if [ "$WASM64_HOIST_SP" = "1" ]; then
  node "$SCRIPT_DIR/post-link-hoist-sp.ts" --in "$DIST/lean-lsp.wasm" --out "$DIST/lean-lsp.wasm"
fi

ls -l "$DIST/lean-lsp.mjs" "$DIST/lean-lsp.wasm"
if [ "$MODE" = "--release" ]; then
  zstd -19 -T0 -f -q "$DIST/lean-lsp.wasm" -o "$DIST/lean-lsp.wasm.zst"
  ls -l "$DIST/lean-lsp.wasm.zst"
  echo "lean-lsp.wasm.zst: $(( $(stat -c%s "$DIST/lean-lsp.wasm.zst") / 1048576 )) MB"
fi
