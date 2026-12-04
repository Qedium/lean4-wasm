#!/usr/bin/env bash
set -euo pipefail

DIV_REGEX="$(node -e 'import("./scripts/lib/divergences.ts").then((m) => process.stdout.write(m.buildUpstreamTestExcludeRegex()))')"
EXCLUDE_REGEX='elab/(async_.*|sync_.*|net_addr|networkInterfaces|openssl|handleLocking|task_iterators)'
if [ -n "$DIV_REGEX" ]; then
  EXCLUDE_REGEX="${EXCLUDE_REGEX}|${DIV_REGEX}"
fi
echo "CTest exclude regex: $EXCLUDE_REGEX"
ctest --test-dir "$GITHUB_WORKSPACE/build-native/stage1" \
  -j"$(nproc)" --output-on-failure --timeout 120 \
  -R '^(build_lean_header_snapshots\.sh|elab/|elab_fail/)' \
  -E "$EXCLUDE_REGEX"

if [ -n "$DIV_REGEX" ]; then
  echo "::group::观测已登记有意差异对上游用例的实际影响 ($DIV_REGEX)"
  ctest --test-dir "$GITHUB_WORKSPACE/build-native/stage1" \
    -j"$(nproc)" --output-on-failure --timeout 60 \
    -R "^(${DIV_REGEX})$" || true
  echo "::endgroup::"
fi
