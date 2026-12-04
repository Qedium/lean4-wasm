#!/usr/bin/env bash
set -euo pipefail

# 校验软 Fork 的原生 wasm64 与显式工作栈改动仍在源码树中。
grep -q 'LEAN_GITHASH_OVERRIDE' "$GITHUB_WORKSPACE/src/CMakeLists.txt"
grep -q 'UINTPTR_MAX == UINT32_MAX' "$GITHUB_WORKSPACE/src/include/lean/lean.h"
grep -q 'whnfCoreStep' "$GITHUB_WORKSPACE/src/Lean/Meta/WHNF.lean"
grep -q 'wants_cache' "$GITHUB_WORKSPACE/src/kernel/replace_fn.cpp"
grep -q 'simpLoopStep' "$GITHUB_WORKSPACE/src/Lean/Meta/Tactic/Simp/Main.lean"
