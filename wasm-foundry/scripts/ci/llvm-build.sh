#!/usr/bin/env bash
set -euo pipefail

# 在 wasm-foundry 工作目录调用 wasm-llvm/producer/lean-browser/scripts/build.sh 的统一步骤。
if [ "$#" -lt 1 ]; then
  echo "Usage: llvm-build.sh <stage...>" >&2
  exit 2
fi

# shellcheck disable=SC1091
source emsdk/emsdk_env.sh
export EMSDK="$GITHUB_WORKSPACE/wasm-foundry/emsdk"
export WASM_LLVM_LEAN_SRC_DIR="$GITHUB_WORKSPACE"
export WASM_LLVM_LEAN_WORK_DIR="$GITHUB_WORKSPACE/wasm-foundry/work"
export WASM_LLVM_LEAN_JOBS="${WASM_LLVM_LEAN_JOBS:-3}"

if [ "${RESET_LEAN4_WORK_TREE:-0}" = "1" ] && [ -d "$WASM_LLVM_LEAN_WORK_DIR/lean4/.git" ]; then
  git -C "$WASM_LLVM_LEAN_WORK_DIR/lean4" reset --hard -q HEAD
  git -C "$WASM_LLVM_LEAN_WORK_DIR/lean4" clean -fdq
fi

cd wasm-llvm
for stage in "$@"; do
  bash producer/lean-browser/scripts/build.sh "$stage"
done
