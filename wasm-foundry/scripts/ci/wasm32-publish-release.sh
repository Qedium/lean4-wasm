#!/usr/bin/env bash
set -euo pipefail

TAG="runtime-v${LEAN_VERSION}"
if ! gh release view "$TAG" >/dev/null 2>&1; then
  gh release create "$TAG" \
    --target "$GITHUB_SHA" \
    --latest=false \
    --title "Lean ${LEAN_VERSION} wasm32 runtime" \
    --notes "wasm32 runtime + Init oleans, packaged by GitHub Actions."
fi
if [ "$PUBLISH_SCOPE" = "all" ]; then
  gh release upload "$TAG" \
    work/artifact/lean.mjs \
    work/artifact/producer-receipt.json \
    work/artifact/lean-init.index.json \
    work/artifact/*.gz \
    work/artifact/*.gz.bin \
    work/artifact/runtime-manifest.json \
    work/artifact/SHA256SUMS \
    scripts/assets/runner-worker.js \
    --clobber
fi
if [ -d work/extensions/upload ] && ls work/extensions/upload/lean-* >/dev/null 2>&1; then
  gh release upload "$TAG" work/extensions/upload/lean-* --clobber
fi
