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

# Shared target/ABI & optimization flags (compile + link must both carry -mtail-call and -msimd128).
# Every browser supporting Memory64 (Chrome 133+, Firefox 134+, Safari 18.2+) also supports Wasm SIMD128.
# shellcheck disable=SC2034
WASM64_ARCH_FLAGS=(-sMEMORY64=1 -mtail-call -msimd128)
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
