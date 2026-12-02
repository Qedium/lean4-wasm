#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-native}"
BUILD_DIR="$GITHUB_WORKSPACE/build-$MODE"

if [ "${CACHE_HIT:-}" = "true" ] && [ -x "$BUILD_DIR/stage1/bin/lean" ]; then
  if [ "$MODE" != "native" ] || [ -f "$BUILD_DIR/stage1/CTestTestfile.cmake" ]; then
    echo "命中 $MODE Stage 1 缓存，跳过重编。"
    "$BUILD_DIR/stage1/bin/lean" --version
    exit 0
  fi
fi

ccache -M 4G
if [ "$MODE" = "asan" ]; then
  cmake -S "$GITHUB_WORKSPACE" -B "$BUILD_DIR" \
    -G "Unix Makefiles" \
    -DCMAKE_C_COMPILER=clang \
    -DCMAKE_CXX_COMPILER=clang++ \
    -DSTAGE1_PREV_STAGE="$BOOT_DIR" \
    -DLEAN_GITHASH_OVERRIDE="$BOOT_COMMIT" \
    -DWFAIL=OFF \
    -DSTRIP_BINARIES=OFF \
    -DUSE_GMP=ON \
    -DUSE_MIMALLOC=OFF \
    -DBSYMBOLIC=OFF \
    -DCUSTOM_ALLOCATORS=OFF \
    -DLLVM=OFF \
    -DLEAN_EXTRA_CXX_FLAGS="-g3 -fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=undefined -DLEAN_DEFAULT_THREAD_STACK_SIZE=16*1024*1024" \
    -DLEANC_EXTRA_CC_FLAGS="-g3 -fsanitize=address,undefined" \
    -DLEAN_EXTRA_LINKER_FLAGS="-fsanitize=address,undefined -fsanitize-link-c++-runtime -fuse-ld=lld"
else
  cmake -S "$GITHUB_WORKSPACE" -B "$BUILD_DIR" \
    -G "Unix Makefiles" \
    -DSTAGE1_PREV_STAGE="$BOOT_DIR" \
    -DLEAN_GITHASH_OVERRIDE="$BOOT_COMMIT" \
    -DLEAN_HEADER_SNAPSHOTS=ON \
    -DWFAIL=OFF \
    -DSTRIP_BINARIES=OFF \
    -DUSE_GMP=ON \
    -DUSE_MIMALLOC=OFF \
    -DLLVM=OFF
fi
cmake --build "$BUILD_DIR" --target stage1 -j"$(nproc)"
ccache -s || true
"$BUILD_DIR/stage1/bin/lean" --version
