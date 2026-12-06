#!/usr/bin/env bash
set -euo pipefail

# 拉取指定版本的 wasm-llvm 并切到仓根 v4.36.0 软 Fork 源码（wasm32）。
git init -q wasm-llvm
git -C wasm-llvm remote add origin https://github.com/seo-rii/wasm-llvm.git
git -C wasm-llvm fetch -q --depth 1 origin "$WASM_LLVM_REV"
git -C wasm-llvm checkout -q FETCH_HEAD
bash scripts/patch-wasm32.sh "$GITHUB_WORKSPACE/wasm-foundry"
node "$GITHUB_WORKSPACE/wasm-foundry/scripts/pin-lean.ts" "$GITHUB_WORKSPACE/wasm-foundry"
if [ "${CHECK_GREP:-0}" = "1" ]; then
  grep -n -- '-O3\|WASM_LLVM_LEAN_SRC_DIR\|LEAN_GITHASH_OVERRIDE' wasm-llvm/producer/lean-browser/scripts/build.sh
fi
