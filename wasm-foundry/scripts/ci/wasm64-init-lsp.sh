#!/usr/bin/env bash
set -euo pipefail

if [ -f work/dist/lean-adapted-proxy.mjs ]; then
  GLUE=work/dist/lean-adapted-proxy.mjs
  JOBS=4
elif [ -f work/dist/lean-adapted.mjs ]; then
  GLUE=work/dist/lean-adapted.mjs
  JOBS=1
else
  echo "缺少 LSP 产物"
  exit 1
fi

echo "glue=$GLUE jobs=$JOBS"
: > work/init-lsp.log
diag() {
  node scripts/wasm64-lsp-diagnostics.ts \
    --lean "$GLUE" --lib work/olean32 \
    --mode worker --timeout 180000 --idle-timeout 120000 --jobs "$JOBS" \
    2>&1 | tee -a work/init-lsp.log
  return "${PIPESTATUS[0]}"
}

set +e
diag
status=$?
set -e
if [ "$status" -eq 3 ]; then
  echo "::warning::网络/缓存错误，重试一次（jobs=2）"
  JOBS=2
  set +e
  diag
  status=$?
  set -e
fi
if [ "$status" -ne 0 ]; then
  exit "$status"
fi

node scripts/wasm64-lsp-diagnostics.ts \
  --lean "$GLUE" --lib work/olean32 \
  --doc Good.lean \
  --good-code $'#eval System.Platform.numBits\n#eval IO.rand 1 10' \
  --expect-info 64 \
  --mode worker --timeout 180000 --idle-timeout 120000 --jobs "$JOBS" \
  2>&1 | tee -a work/init-lsp.log
