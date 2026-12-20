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
CHUNK_BYTES="${EXTRA_EXT_CHUNK_BYTES:-50331648}"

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

  echo "==> [$id] preparing olean dir from $base_olean_dir -> $out_oleans"
  rm -rf "$out_oleans"
  mkdir -p "$out_oleans"
  cp -a "$base_olean_dir/." "$out_oleans/"

  echo "==> [$id] compiling ${prefix} oleans via build-oleans.mjs"
  set +e
  node "$BUILD_OLEANS" \
    "$LEAN_MJS" \
    "$WORK_DIR" \
    "$src_dir" \
    "$out_oleans" \
    3 "${roots[@]}"
  local status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    echo "--- diagnostic: $id failed (exit=$status) ---" >&2
    head -n 40 "$WORK_DIR/${prefix}.olean-fail.log" 2>/dev/null || true
    exit "$status"
  fi

  echo "==> [$id] packaging pack + schema=1 on-demand index -> $out_pack"
  mkdir -p "$out_pack"
  node scripts/package-runtime-extension.mjs \
    --oleans "$out_oleans" \
    --prefix "$prefix" \
    --name "$name" \
    --out "$out_pack" \
    --chunk-bytes "$CHUNK_BYTES" \
    --src "$src_dir" \
    --ondemand-out "$out_pack/${name}-ondemand-index.json"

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
