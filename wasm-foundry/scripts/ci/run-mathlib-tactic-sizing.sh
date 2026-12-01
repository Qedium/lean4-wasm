#!/usr/bin/env bash
# 手动 workflow 的执行体：安装官方 Lean、拉取 Mathlib v4.36.0 预编译缓存，
# 再运行 measure-mathlib-tactics.ts。仅测量，不上传任何发布资产。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
mkdir -p work work/mathlib

PIN_URL="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().bootstrapUrl))')"
PIN_SHA="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().bootstrapSha256))')"

if [ ! -x work/lean-4.36.0-linux/bin/lake ]; then
  curl -fL --retry 3 --retry-delay 2 "$PIN_URL" -o work/lean-bootstrap.tar.zst
  echo "$PIN_SHA  work/lean-bootstrap.tar.zst" | sha256sum -c -
  rm -rf work/lean-bootstrap
  mkdir -p work/lean-bootstrap
  tar --zstd -xf work/lean-bootstrap.tar.zst -C work/lean-bootstrap
  BOOT_DIR="$(find work/lean-bootstrap -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  test -n "$BOOT_DIR"
  rm -rf work/lean-4.36.0-linux
  mv "$BOOT_DIR" work/lean-4.36.0-linux
  rm -rf work/lean-bootstrap work/lean-bootstrap.tar.zst
fi
export PATH="$ROOT/work/lean-4.36.0-linux/bin:$PATH"
lean --version
lake --version

VER="v$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().version))')"
if [ ! -d work/mathlib/mathlib4/.git ]; then
  git clone --depth 1 --branch "$VER" https://github.com/leanprover-community/mathlib4.git work/mathlib/mathlib4
fi
node scripts/mathlib-slice.ts deps work/mathlib/mathlib4 > work/mathlib-deps.txt
cat work/mathlib-deps.txt
while read -r url rev name; do
  [ -z "${name:-}" ] && continue
  dir="work/mathlib/$name"
  if [ -d "$dir/.git" ]; then continue; fi
  git init -q "$dir"
  git -C "$dir" remote add origin "$url"
  git -C "$dir" fetch -q --depth 1 origin "$rev"
  git -C "$dir" checkout -q FETCH_HEAD
done < work/mathlib-deps.txt

mkdir -p work/mathlib/mathlib4/.lake/packages
while read -r _ _ name; do
  [ -z "${name:-}" ] && continue
  if [ -d "work/mathlib/$name" ]; then
    ln -sfn "$ROOT/work/mathlib/$name" "work/mathlib/mathlib4/.lake/packages/$name"
  fi
done < work/mathlib-deps.txt
(
  cd work/mathlib/mathlib4
  lean --version
  lake exe cache get
)
du -sh work/mathlib
df -h

curl -fL --retry 3 -o work/lean-mathlib-64.index.json \
  "https://github.com/Qedium/lean4-wasm/releases/download/runtime-v4.36.0-wasm64/lean-mathlib-64.index.json"

node scripts/ci/measure-mathlib-tactics.ts \
  --mathlib-root work/mathlib \
  --mathlib-project work/mathlib/mathlib4 \
  --baseline-index work/lean-mathlib-64.index.json \
  --baseline-config config/lean4-wasm64-runtime.json \
  --out work/tactic-sizing
ls -lh work/tactic-sizing

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  cat work/tactic-sizing/summary.md >> "$GITHUB_STEP_SUMMARY"
fi
