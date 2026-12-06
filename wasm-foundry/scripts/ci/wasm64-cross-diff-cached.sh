#!/usr/bin/env bash
set -euo pipefail

BOOT="$(bash scripts/ci/ensure-boot.sh "$GITHUB_WORKSPACE/wasm-foundry")"
WANT="${CROSS_DIFF_SUITES:-}"
case ",$WANT," in
  *,mathlib,*) WANT=all ;;
  *,extended,*) WANT=extended ;;
  *) WANT=init ;;
esac
AVAILABLE=init
if [ -f work/packed-runtime/lean-mathlib-64.index.json ]; then
  AVAILABLE=all
elif [ -f work/packed-runtime/lean-std-64.index.json ]; then
  AVAILABLE=extended
fi
if [ "$WANT" = "all" ] && [ "$AVAILABLE" = "all" ]; then
  SUITE=all
elif [ "$WANT" != "init" ] && [ "$AVAILABLE" != "init" ]; then
  SUITE=extended
else
  SUITE=init
fi

node scripts/ci/cross-platform-diff.ts \
  --boot-lean "$BOOT/bin/lean" \
  --boot-lib "$BOOT/lib/lean" \
  --packed-runtime work/packed-runtime \
  --harness-dir work/harness \
  --suite "$SUITE" \
  --summary "$GITHUB_STEP_SUMMARY" \
  --report work/cross-diff-cached.json \
  --timeout 300000
