#!/usr/bin/env bash
set -euo pipefail

verify_ir() {
  local lib="$1" module="$2" rel
  rel="$(printf '%s' "$module" | tr '.' '/')"
  if [ ! -f "$lib/$rel.ir" ]; then
    echo "::error::解包产物缺少 $rel.ir（解释器执行 initFn 会报 unknown declaration）"
    return 1
  fi
  echo "ok: $rel.ir"
}

verify_module() {
  local lib="$1" module="$2" rel
  rel="$(printf '%s' "$module" | tr '.' '/')"
  if [ ! -f "$lib/$rel.olean" ]; then
    echo "::error::解包产物缺少 $rel.olean（打包 roots 漏了 $module）"
    return 1
  fi
  if [ ! -f "$lib/$rel.olean.private" ]; then
    echo "::error::解包产物缺少 $rel.olean.private（私有声明会丢，initFn 会报 unknown declaration）"
    return 1
  fi
  echo "ok: $rel.olean (+ .olean.private)"
}

rm -rf work/verify-ext-std work/verify-ext-mathlib
node scripts/ci/unpack-packed-lib.ts \
  --indexes work/wasm64-runtime/lean-init-64.index.json,work/wasm64-runtime/lean-std-64.index.json \
  --chunks-dir work/wasm64-runtime \
  --out work/verify-ext-std
echo '--- verify-ext-std 顶层 ---'
find work/verify-ext-std -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort
verify_module work/verify-ext-std Std.Data.HashMap
verify_ir work/verify-ext-std Std.Data.HashMap
node scripts/wasm64-lsp-diagnostics.ts \
  --lean work/release-lsp/lean-lsp-adapted.mjs \
  --lib work/verify-ext-std \
  --module Std.Data.HashMap \
  --good-code 'example : (1 : Nat) + 1 = 2 := rfl' \
  --mode worker --timeout 180000 --idle-timeout 120000 --jobs 4

if [ -f work/wasm64-runtime/lean-mathlib-64.index.json ]; then
  node scripts/ci/unpack-packed-lib.ts \
    --indexes work/wasm64-runtime/lean-init-64.index.json,work/wasm64-runtime/lean-std-64.index.json,work/wasm64-runtime/lean-mathlib-64.index.json \
    --chunks-dir work/wasm64-runtime \
    --out work/verify-ext-mathlib
  echo '--- verify-ext-mathlib 顶层 ---'
  find work/verify-ext-mathlib -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort
  verify_module work/verify-ext-mathlib Mathlib.Tactic.Basic
  verify_module work/verify-ext-mathlib ImportGraph.Shake.DeclNeeds
  verify_ir work/verify-ext-mathlib Mathlib.Tactic.Basic
  verify_ir work/verify-ext-mathlib ImportGraph.Shake.DeclNeeds
  node scripts/wasm64-lsp-diagnostics.ts \
    --lean work/release-lsp/lean-lsp-adapted.mjs \
    --lib work/verify-ext-mathlib \
    --module Mathlib.Tactic.Basic \
    --doc Good.lean \
    --good-code $'import Mathlib.Order.Basic\nexample {α : Type} [Preorder α] {a b c : α} (h₁ : a ≤ b) (h₂ : b ≤ c) : a ≤ c := le_trans h₁ h₂' \
    --mode worker --timeout 600000 --idle-timeout 180000 --jobs 4
  node scripts/wasm64-lsp-diagnostics.ts \
    --lean work/release-lsp/lean-lsp-adapted.mjs \
    --lib work/verify-ext-mathlib \
    --module Mathlib.Tactic.Basic \
    --doc Bad.lean \
    --mode worker --timeout 600000 --idle-timeout 180000 --jobs 4
fi
rm -rf work/verify-ext-std work/verify-ext-mathlib
