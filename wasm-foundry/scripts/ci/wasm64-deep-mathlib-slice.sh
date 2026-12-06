#!/usr/bin/env bash
set -uo pipefail

if [ ! -d work/mathlib/mathlib4/.git ]; then
  BOOT="$(node scripts/ci/boot-dir.ts 2>/dev/null || true)"
  VER=""
  if [ -n "$BOOT" ]; then
    VER="v$(basename "$BOOT" | sed -E 's/^lean-([^-]+)-linux$/\1/')"
  fi
  if [ -z "$VER" ]; then
    VER="v$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().version))')"
  fi
  echo "lean version: $VER"
  if git ls-remote --tags https://github.com/leanprover-community/mathlib4.git "refs/tags/$VER" | grep -q .; then
    TAG="$VER"
  else
    echo "::warning::mathlib4 没有标签 $VER，回退 master（可能与 Lean 版本不匹配）"
    TAG=master
  fi
  git clone --depth 1 --branch "$TAG" https://github.com/leanprover-community/mathlib4.git work/mathlib/mathlib4
fi

node scripts/mathlib-slice.ts deps work/mathlib/mathlib4 > work/mathlib-deps.txt
cat work/mathlib-deps.txt
while read -r url rev name; do
  [ -z "${name:-}" ] && continue
  dir="work/mathlib/$name"
  [ -d "$dir/.git" ] && continue
  git init -q "$dir"
  git -C "$dir" remote add origin "$url"
  if git -C "$dir" fetch -q --depth 1 origin "$rev" && git -C "$dir" checkout -q FETCH_HEAD; then
    echo "dep ok $name"
  else
    echo "::warning::依赖 $name 拉取失败，编译时可能缺模块"
  fi
done < work/mathlib-deps.txt

node scripts/mathlib-slice.ts slice \
  --root work/mathlib \
  --union \
  --targets "Mathlib.Tactic.Spread" \
  --optional "Mathlib.Order.Notation,Mathlib.Order.Basic,Mathlib.Logic.Basic,Mathlib.Data.Nat.Defs" \
  --max 240 \
  --out work/mathlib-src \
  --manifest work/mathlib-slice.json
code=$?
if [ "$code" -eq 3 ]; then
  echo "::warning::闭包超过上限，跳过 Mathlib 编译"
  exit 0
fi
exit "$code"
