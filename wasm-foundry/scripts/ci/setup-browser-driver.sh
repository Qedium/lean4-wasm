#!/usr/bin/env bash
set -euo pipefail

# 准备浏览器驱动（playwright-core/tsx/esbuild）并打包 wasm64 测试 harness。
MODE="${1:-full}"
corepack enable
corepack prepare pnpm@12.18.0 --activate

if [ "$MODE" = "harness-only" ]; then
  pnpm install --frozen-lockfile --prefer-offline
  mkdir -p work/harness-tools work/harness
  (
    cd work/harness-tools
    pnpm init > /dev/null
    pnpm pkg set type=module
    pnpm add esbuild --allow-build=esbuild
    pnpm exec esbuild ../../scripts/wasm64-browser-harness.ts --bundle --format=esm --outfile=../harness/harness.mjs
    pnpm exec esbuild ../../scripts/wasm64-lsp-browser-worker.ts --bundle --format=esm --outfile=../harness/lsp-worker.mjs
  )
  exit 0
fi

mkdir -p work/browser
cd work/browser
pnpm init > /dev/null
pnpm pkg set type=module
pnpm add playwright-core tsx esbuild --allow-build=esbuild
cp ../../scripts/wasm64-browser-verify.ts .
pnpm exec esbuild ../../scripts/wasm64-browser-harness.ts --bundle --format=esm --outfile=../../work/dist/harness.mjs
pnpm exec esbuild ../../scripts/wasm64-lsp-browser-worker.ts --bundle --format=esm --outfile=../../work/dist/lsp-worker.mjs
