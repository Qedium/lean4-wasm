#!/usr/bin/env bash
# Shared wasm64 compile/link baseline profile (single source of truth for
# patch-wasm64.sh, link-wasm64-release.sh, and link-wasm64-lsp.sh).
#
# Per-target overrides are declared explicitly in each caller:
#   - patch-wasm64.sh (upstream build.sh smoke/base):
#       INITIAL_MEMORY=2147483648 (2 GiB), MALLOC="" (keeps upstream build.sh default dlmalloc),
#       PROXY_TO_PTHREAD=0
#   - link-wasm64-release.sh (CLI release):
#       INITIAL_MEMORY=536870912 (512 MiB), DEFAULT_PTHREAD_STACK_SIZE=67108864 (64 MiB),
#       PTHREAD_POOL_SIZE=8, MALLOC=mimalloc, PROXY_TO_PTHREAD=0
#   - link-wasm64-lsp.sh (browser/worker LSP):
#       INITIAL_MEMORY=268435456 (256 MiB), DEFAULT_PTHREAD_STACK_SIZE=33554432 (32 MiB),
#       PTHREAD_POOL_SIZE=16 (hard cap under adapt-glue.ts Patch 5), MALLOC=mimalloc,
#       PROXY_TO_PTHREAD=1

# Shared target/ABI & optimization flags (compile + link must both carry these).
# wasm64 targets modern browsers (Chrome 137+, Firefox 131+, Safari 18.4+) for standard EH
# (try_table + exnref) and extended-const, while wasm32 retains legacy compatibility.
# shellcheck disable=SC2034
WASM64_ARCH_FLAGS=(-sMEMORY64=1 -mtail-call -msimd128 -mextended-const -sWASM_LEGACY_EXCEPTIONS=0)
# shellcheck disable=SC2034
WASM64_OPT_LEVEL="-O3"
# shellcheck disable=SC2034
WASM64_DEBUG_FLAGS=(-sEXCEPTION_STACK_TRACES=1 --profiling-funcs)

# Shared memory/thread/runtime baseline defaults.
WASM64_ALLOW_MEMORY_GROWTH=1
WASM64_INITIAL_MEMORY=536870912            # 512 MiB baseline (CLI release default)
WASM64_MAXIMUM_MEMORY=17179869184          # 16 GiB ceiling (breaks 4 GiB wasm32 limit)
WASM64_STACK_SIZE=16777216                 # 16 MiB main stack
WASM64_DEFAULT_PTHREAD_STACK_SIZE=67108864 # 64 MiB pthread stack (base & CLI release default)
WASM64_PTHREAD_POOL_SIZE=8                 # 8 workers (base & CLI release default)
WASM64_MALLOC="mimalloc"                   # thread-local cache allocator (empty keeps upstream default)
WASM64_EXIT_RUNTIME=0                      # skip static destructors (avoid main-thread free lock)
WASM64_PROXY_TO_PTHREAD=0                  # 1 only for LSP variant
# Cap Binaryen wasm-opt single-caller inlining (default -1 = unlimited) to match
# -O3's flexibleInlineMaxSize=20 AST nodes. Wasm drops LLVM's `noinline` attribute,
# so without this cap `wasm-opt -O3` re-inlines large/cold single-caller outlined
# functions (e.g. whnf_core_app, whnf_core_reduce_rec, reduce_recursor, whnf_fvar,
# reduce_proj*) even in stripped release builds. LLVM -O3 inlining (e.g. replace_fn
# save_result/push_frame) and small Binaryen helpers (<= 20 nodes) stay enabled.
# Set to "" to fall back to Binaryen's default (-1).
WASM64_ONE_CALLER_INLINE_MAX_SIZE=20

# Populates WASM64_LINK_FLAGS from the currently configured WASM64_* values.
wasm64_build_link_flags() {
  WASM64_LINK_FLAGS=(
    -Wl,--gc-sections
    "-sALLOW_MEMORY_GROWTH=${WASM64_ALLOW_MEMORY_GROWTH}"
    "-sINITIAL_MEMORY=${WASM64_INITIAL_MEMORY}"
    "-sMAXIMUM_MEMORY=${WASM64_MAXIMUM_MEMORY}"
    "-sSTACK_SIZE=${WASM64_STACK_SIZE}"
    "-sDEFAULT_PTHREAD_STACK_SIZE=${WASM64_DEFAULT_PTHREAD_STACK_SIZE}"
    "-sPTHREAD_POOL_SIZE=${WASM64_PTHREAD_POOL_SIZE}"
  )
  if [ -n "${WASM64_MALLOC}" ]; then
    WASM64_LINK_FLAGS+=("-sMALLOC=${WASM64_MALLOC}")
  fi
  if [ -n "${WASM64_ONE_CALLER_INLINE_MAX_SIZE}" ]; then
    WASM64_LINK_FLAGS+=("-sBINARYEN_EXTRA_PASSES=--one-caller-inline-max-function-size=${WASM64_ONE_CALLER_INLINE_MAX_SIZE}")
  fi
  WASM64_LINK_FLAGS+=(
    -sMODULARIZE=1
    -sEXPORT_ES6=1
    -sEXPORT_NAME=createLean
    -sENVIRONMENT=web,worker,node
    -sINVOKE_RUN=0
    "-sEXIT_RUNTIME=${WASM64_EXIT_RUNTIME}"
    -sFORCE_FILESYSTEM=1
    -lnodefs.js
    -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV,NODEFS
  )
  if [ "${WASM64_PROXY_TO_PTHREAD}" = "1" ]; then
    WASM64_LINK_FLAGS+=("-sPROXY_TO_PTHREAD=1")
  fi
}
