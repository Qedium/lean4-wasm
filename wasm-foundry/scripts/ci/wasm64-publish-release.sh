#!/usr/bin/env bash
set -euo pipefail

VERSION="$(node -e 'process.stdout.write(require("./runtime/wasm64-runtime-manifest.json").leanVersion)')"
TAG="runtime-v${VERSION}-wasm64"
REPO="$GITHUB_REPOSITORY"
TARGET_SHA="$GITHUB_SHA"
if [ -n "${SOURCE_RUN_ID:-}" ]; then
  TARGET_SHA="$(gh api "repos/${REPO}/actions/runs/${SOURCE_RUN_ID}" --jq .head_sha)"
fi
if ! gh release view "$TAG" -R "$REPO" >/dev/null 2>&1; then
  gh release create "$TAG" \
    -R "$REPO" \
    --target "$TARGET_SHA" \
    --prerelease \
    --latest=false \
    --title "Lean ${VERSION} wasm64 experimental runtime" \
    --notes "Experimental wasm64 (Memory64) runtime + 64-bit Init oleans. Opt-in trial only; do not use in production."
else
  gh release edit "$TAG" -R "$REPO" --prerelease --latest=false
fi

shopt -s nullglob
FILES=()
if [ -d runtime/release-stage ]; then
  (cd runtime/release-stage && sha256sum -c SHA256SUMS)
  for f in runtime/release-stage/*; do
    [ -f "$f" ] && FILES+=("$f")
  done
else
  for f in runtime/* runtime/extensions/*/*; do
    [ -f "$f" ] && FILES+=("$f")
  done
fi
[ "${#FILES[@]}" -gt 0 ] || {
  echo "未找到可上传的 Release 文件"
  exit 1
}
gh release upload "$TAG" -R "$REPO" "${FILES[@]}" --clobber
