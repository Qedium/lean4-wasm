#!/usr/bin/env bash
# 链接发布用的 wasm64 Lean：去掉 --profiling-funcs 与 EXCEPTION_STACK_TRACES。
# 这两项是调试用的，会让 129MB 的 wasm 多出近一半体积、压缩率从 ~11x 掉到 ~6x。
# Issue #12 / B8：与 LSP 变体一样换用 mimalloc；链接步使用 emcc -O3（已按精确目标特性自动运行
# wasm-opt -O3），不再追加 `wasm-opt -O3 --all-features`，保护 Safari 27.3 Memory64 兼容性并避免 6–10 GB 峰值 CI 内存。
# 用法: bash scripts/link-wasm64-release.sh <repoRoot>   （需要已 source emsdk）
set -euo pipefail
ROOT="${1:?usage: link-wasm64-release.sh <repoRoot>}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/wasm64-linker-profile.sh
source "$SCRIPT_DIR/lib/wasm64-linker-profile.sh"

WORK="$ROOT/work"
BUILD="$WORK/build-wasm"
OBJ="$WORK/obj"
DIST="$WORK/release"
GMP="$WORK/gmp-install"
mkdir -p "$DIST"

# CLI release 显式声明相对 wasm64-linker-profile.sh 基线的目标参数（与基线一致）：
# - INITIAL_MEMORY=536870912 (512 MiB)
# - DEFAULT_PTHREAD_STACK_SIZE=67108864 (64 MiB)
# - PTHREAD_POOL_SIZE=8
# - MALLOC=mimalloc
# - PROXY_TO_PTHREAD=0（CLI main 跑在主 JS 线程，不经 pthread 代理）
WASM64_INITIAL_MEMORY=536870912
WASM64_DEFAULT_PTHREAD_STACK_SIZE=67108864
WASM64_PTHREAD_POOL_SIZE=8
WASM64_MALLOC="mimalloc"
WASM64_PROXY_TO_PTHREAD=0
wasm64_build_link_flags

emcc "${WASM64_ARCH_FLAGS[@]}" "$WASM64_OPT_LEVEL" -pthread -fwasm-exceptions @"$OBJ/objs.rsp" "$OBJ/symtab.o" \
  "$BUILD/lib/temp/libleanmain.a" "$BUILD/lib/temp/libleanshell.a" \
  "$BUILD/lib/lean/libleancpp.a" "$BUILD/lib/lean/libleanrt.a" "$GMP/lib/libgmp.a" \
  "$BUILD/libuv/src/libuv/libuv.a" \
  "${WASM64_LINK_FLAGS[@]}" \
  -o "$DIST/lean.mjs"

# emcc -O3 已按精确目标特性（Memory64、tail-call、SIMD128、wasm-exceptions）自动运行 wasm-opt -O3，
# 并经 wasm64-linker-profile.sh 注入 --one-caller-inline-max-function-size=20，防止单调用者
# LEAN_NOINLINE 大帧/冷路径函数在剥离 name section 的 release 产物里被重新吞回调用者
# （不关闭 LLVM 与小函数内联）。禁止再额外追加 `wasm-opt -O3 --all-features`。

# 可选的独立后链接尾调用栈指针提升 pass（Refs: #225）。设 WASM64_HOIST_SP=0 可关闭。
WASM64_HOIST_SP="${WASM64_HOIST_SP:-1}"
if [ "$WASM64_HOIST_SP" = "1" ]; then
  node "$SCRIPT_DIR/post-link-hoist-sp.ts" --in "$DIST/lean.wasm" --out "$DIST/lean.wasm"
fi

ls -l "$DIST/lean.mjs" "$DIST/lean.wasm"
# 发行用 zstd（整个仓库的资产都是 zstd）；比 gzip 小，解压也快。
zstd -19 -T0 -f -q "$DIST/lean.wasm" -o "$DIST/lean.wasm.zst"
ls -l "$DIST/lean.wasm.zst"
echo "lean.wasm.zst: $(( $(stat -c%s "$DIST/lean.wasm.zst") / 1048576 )) MB"
