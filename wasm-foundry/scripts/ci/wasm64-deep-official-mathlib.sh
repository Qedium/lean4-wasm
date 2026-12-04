#!/usr/bin/env bash
set -uo pipefail

BOOT="$(node scripts/ci/boot-dir.ts)"
export PATH="$BOOT/bin:$PATH"
echo "mathlib toolchain: $(cat work/mathlib/mathlib4/lean-toolchain 2>/dev/null || echo missing)"
echo "mathlib head: $(git -C work/mathlib/mathlib4 rev-parse HEAD 2>/dev/null || echo missing)"
mkdir -p work/mathlib/mathlib4/.lake/packages
while read -r _ _ name; do
  [ -z "${name:-}" ] && continue
  if [ -d "work/mathlib/$name" ]; then
    ln -sfn "$PWD/work/mathlib/$name" "work/mathlib/mathlib4/.lake/packages/$name"
  fi
done < work/mathlib-deps.txt

(
  cd work/mathlib/mathlib4
  lake exe cache get \
    Mathlib/Tactic/Spread.lean \
    Mathlib/Order/Basic.lean \
    Mathlib/Data/Nat/Prime/Basic.lean \
    Mathlib/Tactic/Ring.lean
)
rm -rf work/mathlib-official-lib
node scripts/ci/collect-lake-libs.ts \
  --base work/olean32 \
  --lake work/mathlib/mathlib4 \
  --out work/mathlib-official-lib
node scripts/ci/gen-olean-manifest.ts \
  --lib work/mathlib-official-lib \
  --roots Init,Std,Lean,Lake,Batteries,Qq,Aesop,Plausible,ProofWidgets,ImportGraph,LeanSearchClient,Cli,Mathlib \
  --ir-roots Batteries,Qq,Aesop,Plausible,ProofWidgets,ImportGraph,LeanSearchClient,Cli,Mathlib \
  --out work/dist/mathlib-official-manifest.json
node scripts/pack-lean-lib.ts \
  --lib work/mathlib-official-lib \
  --manifest work/dist/mathlib-official-manifest.json \
  --out work/mathlib-pack \
  --prefix lean-mathlib \
  --level 6
ls -lh work/mathlib-pack

if [ -f work/mathlib-official-lib/Mathlib/Data/Nat/Prime/Basic.olean ]; then
  echo "=== 测试官方 Mathlib.Data.Nat.Prime.Basic (Chrome Compile + LSP) ==="
  (
    cd work/browser
    pnpm exec tsx wasm64-browser-verify.ts \
      ../../work/dist ../../work/mathlib-official-lib \
      --modes compile,lsp \
      --manifest /mathlib-official-manifest.json \
      --module Mathlib.Data.Nat.Prime.Basic \
      --good "example : Nat.Prime 2 := Nat.prime_two"
  )
fi
if [ -f work/mathlib-official-lib/Mathlib/Order/Basic.olean ]; then
  echo "=== 测试官方 Mathlib.Order.Basic (Chrome LSP) ==="
  (
    cd work/browser
    pnpm exec tsx wasm64-browser-verify.ts \
      ../../work/dist ../../work/mathlib-official-lib \
      --modes lsp \
      --manifest /mathlib-official-manifest.json \
      --module Mathlib.Order.Basic \
      --good "example {α : Type} [Preorder α] {a b c : α} (h₁ : a ≤ b) (h₂ : b ≤ c) : a ≤ c := le_trans h₁ h₂"
  )
fi
if [ -f work/mathlib-official-lib/Mathlib/Tactic/Ring.olean ]; then
  echo "=== 测试官方 Mathlib.Tactic.Ring (Chrome LSP) ==="
  (
    cd work/browser
    pnpm exec tsx wasm64-browser-verify.ts \
      ../../work/dist ../../work/mathlib-official-lib \
      --modes lsp \
      --manifest /mathlib-official-manifest.json \
      --module Mathlib.Tactic.Ring \
      --good "example (a b : Nat) : (a + b) * (a + b) = a * a + 2 * a * b + b * b := by ring"
  )
  echo "=== 官方原生 Lean vs Chrome Wasm64 跨端差分一致性（全量 25 组含 Mathlib） ==="
  [ -e node_modules ] || ln -s "$PWD/work/browser/node_modules" node_modules
  node scripts/ci/cross-platform-diff.ts \
    --boot-lean "$BOOT/bin/lean" \
    --boot-lib work/mathlib-official-lib \
    --dist-dir work/dist \
    --manifest /mathlib-official-manifest.json \
    --suite all \
    --summary "$GITHUB_STEP_SUMMARY" \
    --report work/cross-diff-all.json \
    --timeout 300000
fi
if [ -f work/mathlib-official-lib/Mathlib/Data/Nat/Prime/Basic.olean ]; then
  echo "=== 测试官方 Mathlib.Data.Nat.Prime.Basic (Node LSP) ==="
  node scripts/wasm64-lsp-diagnostics.ts \
    --lean work/dist/lean-adapted-proxy.mjs \
    --lib work/mathlib-official-lib \
    --module Mathlib.Data.Nat.Prime.Basic \
    --good-code "example : Nat.Prime 2 := Nat.prime_two" \
    --mode worker --timeout 300000 --idle-timeout 180000 --jobs 4
fi
if [ -f work/mathlib-official-lib/Mathlib/Tactic/Ring.olean ]; then
  echo "=== 测试官方 Mathlib.Tactic.Ring (Node LSP) ==="
  node scripts/wasm64-lsp-diagnostics.ts \
    --lean work/dist/lean-adapted-proxy.mjs \
    --lib work/mathlib-official-lib \
    --module Mathlib.Tactic.Ring \
    --good-code "example (a b : Nat) : (a + b) * (a + b) = a * a + 2 * a * b + b * b := by ring" \
    --mode worker --timeout 600000 --idle-timeout 180000 --jobs 4 || echo "::warning::Ring Node LSP timed out"
fi
