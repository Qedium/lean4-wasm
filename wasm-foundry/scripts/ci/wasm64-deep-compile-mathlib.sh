#!/usr/bin/env bash
set -uo pipefail

if [ ! -f work/mathlib-slice.json ]; then
  echo "没有裁切结果，跳过"
  exit 0
fi

# Init/Std/Lean 必须用官方 olean 覆盖，避免旧自建 Init 触发 incompatible header。
if [ ! -d work/mathlib-lib ]; then
  cp -a work/olean32 work/mathlib-lib
else
  cp -a work/olean32/. work/mathlib-lib/
fi
mkdir -p work/mathlib-log

node --input-type=module - <<'NODE'
import fs from 'node:fs';
const { modules } = JSON.parse(fs.readFileSync('work/mathlib-slice.json', 'utf8'));
const core = new Set(['Init', 'Std', 'Lean', 'Lake']);
const byPackage = new Map();
for (const module of modules) {
  const pkg = module.split('.')[0];
  if (!byPackage.has(pkg)) byPackage.set(pkg, []);
  byPackage.get(pkg).push(module);
}
const mixed = [];
for (const [pkg, list] of [...byPackage].sort(([a], [b]) => a.localeCompare(b))) {
  const hit = list.filter((m) =>
    fs.existsSync(`work/mathlib-lib/${m.replaceAll('.', '/')}.olean`),
  ).length;
  const state = hit === list.length ? 'cached' : hit === 0 ? 'rebuild' : 'MIXED';
  console.log(`${pkg}: ${hit}/${list.length} ${state}`);
  if (state === 'MIXED' && !core.has(pkg)) mixed.push(`work/mathlib-lib/${pkg}`);
}
fs.writeFileSync('work/mathlib-mixed-pkgs.txt', mixed.join('\n') + (mixed.length ? '\n' : ''));
if (mixed.length) console.log(`::warning::包内混编，整包重编: ${mixed.join(', ')}`);
NODE

if [ -s work/mathlib-mixed-pkgs.txt ]; then
  xargs -r rm -rf < work/mathlib-mixed-pkgs.txt
fi

RUN=wasm-llvm/producer/lean-browser/scripts/run-lean.mjs
node -e 'for (const m of require("./work/mathlib-slice.json").modules) console.log(m)' > work/mathlib-modules.txt
total=0
cached=0
fails=0
retried=0
while read -r mod; do
  rel="$(printf '%s' "$mod" | tr '.' '/')"
  total=$((total + 1))
  if [ -f "work/mathlib-lib/$rel.olean" ]; then
    cached=$((cached + 1))
    continue
  fi
  mkdir -p "work/mathlib-lib/$(dirname "$rel")"
  log="work/mathlib-log/$rel.log"
  mkdir -p "$(dirname "$log")"
  if timeout 20m node "$RUN" work/dist/lean.mjs work/mathlib-src work/mathlib-lib -- \
    -j1 -R /src -Dinterpreter.prefer_native=false -Dpp.rawOnError=true \
    -o "/lean/lib/lean/$rel.olean" "/src/$rel.lean" > "$log" 2>&1; then
    echo "ok $mod"
  elif timeout 20m node "$RUN" work/dist/lean.mjs work/mathlib-src work/mathlib-lib -- \
    -j1 -R /src -Dpp.rawOnError=true \
    -o "/lean/lib/lean/$rel.olean" "/src/$rel.lean" >> "$log" 2>&1; then
    echo "ok $mod (retry without prefer_native)"
    retried=$((retried + 1))
  else
    echo "FAIL $mod"
    tail -n 25 "$log"
    fails=$((fails + 1))
    if [ "$fails" -ge 3 ]; then
      echo "连续失败 3 个，停止"
      break
    fi
  fi
done < work/mathlib-modules.txt

echo "modules=$total cached=$cached retried=$retried fails=$fails"
echo "server oleans: $(find work/mathlib-lib -name '*.olean.server' | wc -l)"
echo "ir files: $(find work/mathlib-lib -name '*.ir' | wc -l)"
TARGET="$(node -e 'process.stdout.write(require("./work/mathlib-slice.json").target)')"
TREL="$(printf '%s' "$TARGET" | tr '.' '/')"
ls -l "work/mathlib-lib/$TREL".* 2>/dev/null || echo "目标 $TARGET 没有产物"
[ "$fails" -eq 0 ]
