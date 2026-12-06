#!/usr/bin/env bash
set -euo pipefail

# 计算本次增量的验证分层计划并写入 GITHUB_OUTPUT / GITHUB_STEP_SUMMARY。
if [ "${EVENT_NAME:-}" = "schedule" ] || [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then
  node wasm-foundry/scripts/ci/plan-verification.ts \
    --assume-all --output "$GITHUB_OUTPUT" --summary "$GITHUB_STEP_SUMMARY"
  exit 0
fi

BASE_REF=""
if [ "${EVENT_NAME:-}" = "pull_request" ]; then
  BASE_REF="${PR_BASE_SHA:-}"
elif [ "${EVENT_NAME:-}" = "push" ] && [ "${PUSH_BEFORE:-}" != "0000000000000000000000000000000000000000" ]; then
  BASE_REF="${PUSH_BEFORE:-}"
fi

if [ -n "$BASE_REF" ] && ! git rev-parse --verify -q "${BASE_REF}^{commit}" > /dev/null; then
  git fetch --no-tags --filter=blob:none --depth=1 origin "$BASE_REF" || true
fi

if [ -n "$BASE_REF" ] && git rev-parse --verify -q "${BASE_REF}^{commit}" > /dev/null; then
  git diff --name-only "${BASE_REF}..HEAD" > "$RUNNER_TEMP/changed-paths.txt"
  node wasm-foundry/scripts/ci/plan-verification.ts \
    --paths-file "$RUNNER_TEMP/changed-paths.txt" \
    --output "$GITHUB_OUTPUT" --summary "$GITHUB_STEP_SUMMARY"
else
  node wasm-foundry/scripts/ci/plan-verification.ts \
    --assume-all --output "$GITHUB_OUTPUT" --summary "$GITHUB_STEP_SUMMARY"
fi
