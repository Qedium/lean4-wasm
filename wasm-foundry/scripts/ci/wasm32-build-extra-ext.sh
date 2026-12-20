#!/usr/bin/env bash
set -euo pipefail

# Build wasm32 .olean packs + schema = 1 on-demand indices for extra extensions:
#   - init-real         (prefix: InitReal,     base oleans: work/olean32)
#   - teaching-tactics  (prefix: TeachTactics, base oleans: work/olean32)
#   - aesop             (prefix: Aesop,        base oleans: work/batteries-olean32)
#   - plausible         (prefix: Plausible,    base oleans: work/batteries-olean32)
#
# Usage:
#   bash scripts/ci/wasm32-build-extra-ext.sh [all|init-real|teaching-tactics|aesop|plausible ...]
#
# Optional env vars:
#   WORK_DIR              (default: $GITHUB_WORKSPACE/wasm-foundry/work or $(pwd)/work)
#   INIT_REAL_SRC         (default: $WORK_DIR/extra-src/init-real)
#   TEACH_TACTICS_SRC     (default: $WORK_DIR/extra-src/teaching-tactics)
#   AESOP_SRC             (default: $WORK_DIR/aesop)
#   PLAUSIBLE_SRC         (default: $WORK_DIR/plausible)
#   EXTRA_EXT_CHUNK_BYTES (default: 48 MiB)

WORK_DIR="${WORK_DIR:-${GITHUB_WORKSPACE:+$GITHUB_WORKSPACE/wasm-foundry/work}}"
WORK_DIR="${WORK_DIR:-$(pwd)/work}"
LEAN_MJS="${LEAN_MJS:-$WORK_DIR/dist/lean.mjs}"
BUILD_OLEANS="${BUILD_OLEANS:-wasm-llvm/producer/lean-browser/scripts/build-oleans.mjs}"
RUN_LEAN="${RUN_LEAN:-wasm-llvm/producer/lean-browser/scripts/run-lean.mjs}"
CHUNK_BYTES="${EXTRA_EXT_CHUNK_BYTES:-50331648}"
BOOT="${BOOT:-$(find "$WORK_DIR" -maxdepth 1 -type d -name 'lean-*-linux' -print -quit || true)}"

build_one() {
  local id="$1"
  local prefix="$2"
  local name="$3"
  local src_dir="$4"
  local base_olean_dir="$5"
  shift 5
  local roots=("$@")

  if [ ! -d "$src_dir" ]; then
    echo "error: missing source dir for $id: $src_dir" >&2
    exit 1
  fi
  if [ ! -d "$base_olean_dir" ]; then
    echo "error: missing base olean dir for $id: $base_olean_dir" >&2
    exit 1
  fi
  if [ ! -f "$LEAN_MJS" ]; then
    echo "error: missing wasm32 runtime launcher: $LEAN_MJS" >&2
    exit 1
  fi

  local out_oleans="$WORK_DIR/${id}-olean32"
  local out_pack="$WORK_DIR/extensions/${id}"
  local prep_dir="$WORK_DIR/extra-prep/${id}"
  local prep_src="$prep_dir/src"
  local prep_deps="$prep_dir/deps.txt"
  local prep_order="$prep_dir/order.txt"
  local prep_meta="$prep_dir/meta.json"
  local allowed_csv
  allowed_csv="$(IFS=,; echo "${roots[*]}")"

  echo "==> [$id] preparing deps & Lean-free subset from $src_dir"
  rm -rf "$prep_dir"
  local prep_args=(
    scripts/prepare-extra-extension.mjs
    --src "$src_dir"
    --prefix "$prefix"
    --allowed-prefixes "$allowed_csv"
    --out-src "$prep_src"
    --out-deps "$prep_deps"
    --out-order "$prep_order"
    --out-meta "$prep_meta"
  )
  if [ -n "$BOOT" ] && [ -x "$BOOT/bin/lean" ]; then
    prep_args+=(--bootstrap "$BOOT")
  fi
  if [ -d "$base_olean_dir" ]; then
    prep_args+=(--extra-lean-path "$base_olean_dir")
  fi
  node "${prep_args[@]}"

  local selected_count uses_module_system
  selected_count="$(node -e "const m=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(m.selectedCount);" "$prep_meta")"
  uses_module_system="$(node -e "const m=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(m.usesModuleSystem ? 'true' : 'false');" "$prep_meta")"

  if [ "$selected_count" -eq 0 ]; then
    echo "::warning::[$id] 无可用于 wasm32 的无 Lean 子集模块（全部依赖 Lean/Lake 元编程），跳过该扩展打包"
    return 0
  fi

  echo "==> [$id] preparing olean dir from $base_olean_dir -> $out_oleans"
  rm -rf "$out_oleans"
  mkdir -p "$out_oleans"
  cp -a "$base_olean_dir/." "$out_oleans/"

  if [ "$uses_module_system" = "true" ]; then
    cp "$prep_deps" "$WORK_DIR/deps.txt"
    echo "==> [$id] compiling ${prefix} oleans via build-oleans.mjs"
    set +e
    node "$BUILD_OLEANS" \
      "$LEAN_MJS" \
      "$WORK_DIR" \
      "$prep_src" \
      "$out_oleans" \
      3 "${roots[@]}"
    local status=$?
    set -e
    if [ "$status" -ne 0 ]; then
      echo "--- diagnostic: $id failed (exit=$status) ---" >&2
      head -n 40 "$WORK_DIR/${prefix}.olean-fail.log" 2>/dev/null || true
      exit "$status"
    fi
  else
    echo "==> [$id] compiling non-module ${prefix} oleans via run-lean.mjs (topological order)"
    while IFS= read -r mod; do
      [ -n "$mod" ] || continue
      mkdir -p "$(dirname "$out_oleans/$mod.olean")"
      echo "  compiling $mod.lean ..."
      node --stack-size=4000 "$RUN_LEAN" \
        "$LEAN_MJS" \
        "$prep_src" \
        "$out_oleans" \
        -- \
        -j1 -R /src -Dinterpreter.prefer_native=false -Dpp.rawOnError=true \
        -o "/lean/lib/lean/${mod}.olean" \
        "/src/${mod}.lean"
      test -s "$out_oleans/${mod}.olean" || {
        echo "error: failed to produce $out_oleans/${mod}.olean" >&2
        exit 1
      }
    done < "$prep_order"
  fi

  echo "==> [$id] packaging pack + schema=1 on-demand index -> $out_pack"
  mkdir -p "$out_pack"
  local pkg_args=(
    scripts/package-runtime-extension.mjs
    --oleans "$out_oleans"
    --prefix "$prefix"
    --name "$name"
    --out "$out_pack"
    --chunk-bytes "$CHUNK_BYTES"
    --src "$prep_src"
    --ondemand-out "$out_pack/${name}-ondemand-index.json"
  )
  if [ "$uses_module_system" != "true" ]; then
    pkg_args+=(--allow-missing-ir)
  fi
  node "${pkg_args[@]}"

  ls -lh "$out_pack"
}

run_target() {
  local target="$1"
  case "$target" in
    init-real)
      build_one init-real InitReal lean-init-real \
        "${INIT_REAL_SRC:-$WORK_DIR/extra-src/init-real}" \
        "$WORK_DIR/olean32" \
        Init InitReal
      ;;
    teaching-tactics)
      build_one teaching-tactics TeachTactics lean-teaching-tactics \
        "${TEACH_TACTICS_SRC:-$WORK_DIR/extra-src/teaching-tactics}" \
        "$WORK_DIR/olean32" \
        Init TeachTactics
      ;;
    aesop)
      build_one aesop Aesop lean-aesop \
        "${AESOP_SRC:-$WORK_DIR/aesop}" \
        "$WORK_DIR/batteries-olean32" \
        Init Std Batteries Aesop
      ;;
    plausible)
      build_one plausible Plausible lean-plausible \
        "${PLAUSIBLE_SRC:-$WORK_DIR/plausible}" \
        "$WORK_DIR/batteries-olean32" \
        Init Std Batteries Plausible
      ;;
    all)
      run_target init-real
      run_target teaching-tactics
      run_target aesop
      run_target plausible
      ;;
    *)
      echo "error: unknown target '$target' (expected: all|init-real|teaching-tactics|aesop|plausible)" >&2
      exit 1
      ;;
  esac
}

if [ "$#" -eq 0 ]; then
  run_target all
else
  for target in "$@"; do
    run_target "$target"
  done
fi
