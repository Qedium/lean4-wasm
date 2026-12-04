#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-all}"
if [ "$ACTION" = "prep" ] || [ "$ACTION" = "all" ]; then
  BOOT="$(find "$GITHUB_WORKSPACE/wasm-foundry/work" -maxdepth 1 -type d -name 'lean-*-linux' -print -quit)"
  [ -n "$BOOT" ] || {
    echo '找不到 lean-*-linux 引导目录'
    exit 1
  }
  mkdir -p work/batteries-olean32
  cp -a work/std-olean32/. work/batteries-olean32/
  node scripts/prepare-batteries-extension.mjs \
    --batteries work/batteries --bootstrap "$BOOT" \
    --work work --out-src work/batteries-filtered --out-deps work/deps.txt
fi

if [ "$ACTION" = "compile" ] || [ "$ACTION" = "all" ]; then
  set +e
  node wasm-llvm/producer/lean-browser/scripts/build-oleans.mjs \
    "$GITHUB_WORKSPACE/wasm-foundry/work/dist/lean.mjs" \
    "$GITHUB_WORKSPACE/wasm-foundry/work" \
    "$GITHUB_WORKSPACE/wasm-foundry/work/batteries-filtered" \
    "$GITHUB_WORKSPACE/wasm-foundry/work/batteries-olean32" \
    3 Init Std Batteries
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    echo '--- 诊断：生成的 Batteries.lean 前 8 行 ---'
    head -n 8 work/batteries-filtered/Batteries.lean
    echo '--- 诊断：outDir 根级文件 ---'
    find work/batteries-olean32 -maxdepth 1 -type f | head -n 15
    echo '--- 诊断：失败日志 ---'
    head -n 40 work/Batteries.olean-fail.log 2>/dev/null || true
    exit "$status"
  fi
  find "$GITHUB_WORKSPACE/wasm-foundry/work/batteries-olean32/Batteries" -name '*.olean' | wc -l
fi
