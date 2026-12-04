#!/usr/bin/env bash
# 解包扩展闭环门禁：只挂载 Init/Std/Lean + 已发布 mathlib 基线 + 新 mathlib-core-tactics，
# 再用真实 Lean 4.36.0 wasm64 运行时编译 7 个高频战术用例。
# 禁止退化为“未过滤完整目录”，否则漏打模块也会绿灯（Issue #77 / #82）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

VERSION="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().version))')"
PACK="work/mathlib-core-tactics/pack"
GATE="work/mathlib-core-tactics/gate"
REL="https://github.com/Qedium/lean4-wasm/releases/download/runtime-v${VERSION}-wasm64"

test -f "$PACK/lean-mathlib-core-tactics-64.index.json" || {
  echo "::error::缺少 mathlib-core-tactics 打包产物，请先运行 run-mathlib-core-tactics.sh"
  exit 1
}
test -d work/olean32 || { echo "::error::缺少 work/olean32"; exit 1; }

mkdir -p "$GATE/assets"
curl -fL --retry 3 "$REL/lean-lsp-adapted.mjs" -o "$GATE/lean-lsp-adapted.mjs"
curl -fL --retry 3 "$REL/lean-lsp.wasm.zst" -o "$GATE/lean-lsp.wasm.zst"
node --input-type=module - <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
const gate = 'work/mathlib-core-tactics/gate';
writeFileSync(`${gate}/lean-lsp.wasm`, zstdDecompressSync(readFileSync(`${gate}/lean-lsp.wasm.zst`)));
NODE

# 已发布 mathlib 基线（189 模块）与它的分片：新扩展只提供相对基线的增量。
curl -fL --retry 3 "$REL/lean-mathlib-64.index.json" -o "$GATE/assets/lean-mathlib-64.index.json"
node --input-type=module - <<'NODE' > "$GATE/assets/chunks.txt"
import { readFileSync } from 'node:fs';
const index = JSON.parse(readFileSync('work/mathlib-core-tactics/gate/assets/lean-mathlib-64.index.json', 'utf8'));
for (const chunk of index.chunks) console.log(`${chunk.path}.bin`);
NODE
while read -r chunk; do
  [ -z "$chunk" ] && continue
  curl -fL --retry 3 "$REL/$chunk" -o "$GATE/assets/$chunk"
done < "$GATE/assets/chunks.txt"

rm -rf "${GATE:?}/lib"
mkdir -p "$GATE/lib"
cp -a work/olean32/. "$GATE/lib/"
node scripts/ci/unpack-packed-lib.ts \
  --indexes "$GATE/assets/lean-mathlib-64.index.json" \
  --chunks-dir "$GATE/assets" \
  --out "$GATE/lib"
node scripts/ci/unpack-packed-lib.ts \
  --indexes "$PACK/lean-mathlib-core-tactics-64.index.json" \
  --chunks-dir "$PACK" \
  --out "$GATE/lib"

# 先证明文件真的在解包产物里，再谈编译：缺 .olean.private / .ir 时错误要指向打包而不是战术本身。
for module in \
  Mathlib.Tactic.Ring \
  Mathlib.Tactic.Linarith \
  Mathlib.Tactic.NormNum \
  Mathlib.Tactic.Positivity \
  Mathlib.Tactic.FieldSimp \
  Mathlib.Data.Real.Basic \
  Mathlib.Basic.Real.Basic \
  Aesop; do
  rel="${module//./\/}"
  for suffix in .olean .olean.private .ir; do
    if [ ! -f "$GATE/lib/$rel$suffix" ]; then
      echo "::error::解包产物缺少 $rel$suffix"
      exit 1
    fi
  done
done
echo "ok: 战术 / 实数域根的解包产物齐全（.olean + .olean.private + .ir）"

LEAN_WASM_DIAG_DEBUG="${LEAN_WASM_DIAG_DEBUG:-1}" \
LEAN_WASM_TRACE="${LEAN_WASM_TRACE:-1}" \
LEAN_WASM_DIAG_TIMEOUT_MS="${LEAN_WASM_DIAG_TIMEOUT_MS:-1800000}" \
LEAN_STACK_SIZE_KB="${LEAN_STACK_SIZE_KB:-16384}" \
LEAN_MAIN_USE_THREAD="${LEAN_MAIN_USE_THREAD:-0}" \
node scripts/wasm64-lsp-diagnostics.ts \
  --lean "$GATE/lean-lsp-adapted.mjs" \
  --lib "$GATE/lib" \
  --doc Good.lean \
  --good-code="$(cat scripts/ci/fixtures/mathlib-core-tactics-gate.lean)" \
  --mode worker --timeout 1800000 --idle-timeout 300000 --jobs 4

echo "ok: mathlib-core-tactics 解包挂载后 7 个战术用例零诊断通过"
