#!/usr/bin/env bash
set -euo pipefail

TAG="$(node -e 'import("./wasm-foundry/scripts/pin-lean.ts").then((m) => process.stdout.write("v" + m.resolveLeanPin().version))')"
if ! git rev-parse --verify -q "refs/tags/${TAG}" > /dev/null; then
  git fetch --no-tags --depth 1 origin "refs/tags/${TAG}:refs/tags/${TAG}"
fi
git rev-parse --verify -q "refs/tags/${TAG}" > /dev/null || {
  echo "::error::拿不到上游 tag ${TAG}"
  exit 1
}

BASE_REF=""
if [ "${EVENT_NAME:-}" = "pull_request" ]; then
  BASE_REF="${PR_BASE_SHA:-}"
elif [ "${EVENT_NAME:-}" = "push" ] && [ "${PUSH_BEFORE:-}" != "0000000000000000000000000000000000000000" ]; then
  BASE_REF="${PUSH_BEFORE:-}"
fi

if [ -n "$BASE_REF" ] && git rev-parse --verify -q "${BASE_REF}^{commit}" > /dev/null; then
  node wasm-foundry/scripts/ci/audit-upstream-diff.ts \
    --tag "$TAG" --base "$BASE_REF" --repo . \
    --summary "$GITHUB_STEP_SUMMARY" --output "$GITHUB_OUTPUT"
else
  node wasm-foundry/scripts/ci/audit-upstream-diff.ts \
    --tag "$TAG" --repo . \
    --summary "$GITHUB_STEP_SUMMARY" --output "$GITHUB_OUTPUT"
fi
