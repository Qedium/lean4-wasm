#!/usr/bin/env bash
set -uo pipefail

if [ -f work/dist/lean-adapted-proxy.mjs ]; then
  GLUE=work/dist/lean-adapted-proxy.mjs
  JOBS=4
elif [ -f work/dist/lean-adapted.mjs ]; then
  GLUE=work/dist/lean-adapted.mjs
  JOBS=1
else
  GLUE=work/dist/lean.mjs
  JOBS=1
fi

diag() {
  local module="$1" timeout="$2"
  node scripts/wasm64-lsp-diagnostics.ts \
    --lean "$GLUE" --lib work/mathlib-lib \
    --module "$module" \
    --mode worker --timeout "$timeout" --idle-timeout 180000 --jobs "$JOBS"
}

if [ ! -f work/mathlib-slice.json ]; then
  echo "没有裁切结果，跳过"
  exit 0
fi

TARGET="$(node -e 'process.stdout.write(require("./work/mathlib-slice.json").target)')"
REL="$(printf '%s' "$TARGET" | tr '.' '/')"
if [ -f "work/mathlib-lib/$REL.olean" ]; then
  diag "$TARGET" 600000
else
  echo "::warning::$TARGET 没编完，跳过 Mathlib 诊断"
fi

if [ -f "work/mathlib-lib/Mathlib/Order/Basic.olean" ]; then
  node scripts/wasm64-lsp-diagnostics.ts \
    --lean "$GLUE" \
    --lib work/mathlib-lib \
    --module Mathlib.Order.Basic \
    --good-code "example {α : Type} [Preorder α] {a b c : α} (h₁ : a ≤ b) (h₂ : b ≤ c) : a ≤ c := le_trans h₁ h₂" \
    --mode worker --timeout 600000 --idle-timeout 180000 --jobs "$JOBS"
fi
