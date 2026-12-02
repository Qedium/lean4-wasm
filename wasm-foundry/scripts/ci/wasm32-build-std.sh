#!/usr/bin/env bash
set -euo pipefail

BOOT="$(find "$GITHUB_WORKSPACE/wasm-foundry/work" -maxdepth 1 -type d -name 'lean-*-linux' -print -quit)"
[ -n "$BOOT" ] || {
  echo '找不到 lean-*-linux 引导目录'
  exit 1
}
mkdir -p "$GITHUB_WORKSPACE/wasm-foundry/work/std-olean32"
cp -a "$GITHUB_WORKSPACE/wasm-foundry/work/olean32/Init" "$GITHUB_WORKSPACE/wasm-foundry/work/std-olean32/"
(
  cd "$GITHUB_WORKSPACE/src"
  (
    cd "$BOOT/lib/lean"
    find Init Std -name '*.olean' | sed 's/\.olean$//'
    printf 'Init\nStd\n'
  ) | LC_ALL=C sort > "$GITHUB_WORKSPACE/wasm-foundry/work/std-modules.txt"
  : > "$GITHUB_WORKSPACE/wasm-foundry/work/deps.txt"
  while read -r module; do
    deps="$(LEAN_PATH="$BOOT/lib/lean" "$BOOT/bin/lean" --deps "$module.lean" | sed "s#^$BOOT/lib/lean/##; s#\.olean\$##" | tr '\n' ' ')"
    printf '%s: %s\n' "$module" "$deps" >> "$GITHUB_WORKSPACE/wasm-foundry/work/deps.txt"
  done < "$GITHUB_WORKSPACE/wasm-foundry/work/std-modules.txt"
)
node wasm-llvm/producer/lean-browser/scripts/build-oleans.mjs \
  "$GITHUB_WORKSPACE/wasm-foundry/work/dist/lean.mjs" \
  "$GITHUB_WORKSPACE/wasm-foundry/work" \
  "$GITHUB_WORKSPACE/src" \
  "$GITHUB_WORKSPACE/wasm-foundry/work/std-olean32" \
  3 Init Std
find "$GITHUB_WORKSPACE/wasm-foundry/work/std-olean32/Std" -name '*.olean' | wc -l
