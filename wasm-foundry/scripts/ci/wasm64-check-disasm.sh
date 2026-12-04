#!/usr/bin/env bash
set -euo pipefail

# 反汇编 work/dist/lean.wasm，确认 return_call、whnfCoreStep 与 simpLoopStep 已编入。
# shellcheck disable=SC1091
source emsdk/emsdk_env.sh
DIS="$(command -v wasm-dis || printf '%s\n' "$EMSDK/upstream/bin/wasm-dis")"
test -x "$DIS" || {
  echo "找不到 wasm-dis，无法校验"
  exit 1
}
WAT="$("$DIS" work/dist/lean.wasm)"
total="$(printf '%s\n' "$WAT" | grep -c 'return_call' || true)"
whnf="$(printf '%s\n' "$WAT" | grep -c 'whnfCoreStep' || true)"
simp="$(printf '%s\n' "$WAT" | grep -c 'simpLoopStep' || true)"
echo "lean.wasm return_call: $total, whnfCoreStep: $whnf, simpLoopStep: $simp"
test "${total:-0}" -gt 0
test "${whnf:-0}" -gt 0
test "${simp:-0}" -gt 0
