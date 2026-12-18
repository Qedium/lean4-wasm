#!/usr/bin/env bash
set -euo pipefail

LEAN_PIN_VERSION="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().version))')"
export LEAN_PIN_VERSION
# shellcheck disable=SC2016  # JS template literals are intentionally single-quoted.
node --input-type=module -e '
  import fs from "node:fs";
  import { applyImmutableManifestKeys, immutableReleasePrefix, resolveReleaseRoute } from "./scripts/lib/release-paths.ts";

  const path = "./runtime/wasm64-runtime-manifest.json";
  const version = process.env.LEAN_PIN_VERSION;
  if (!version) throw new Error("LEAN_PIN_VERSION 为空");
  const route = resolveReleaseRoute(process.env.GITHUB_REF ?? "");
  const m = JSON.parse(fs.readFileSync(path, "utf8"));
  if (typeof m.cacheKey !== "string" || !m.cacheKey.trim()) {
    throw new Error("wasm64 清单缺少 cacheKey，无法生成不可变发布路径");
  }
  m.schemaVersion ??= 1;
  m.arch ??= "wasm64";
  m.experimental ??= true;
  m.leanVersion = version;
  m.runtime = `Lean ${version} Init (wasm64 experimental)`;
  m.fallback = {
    label: "GitHub release",
    baseUrl: `https://github.com/Qedium/lean4-wasm/releases/download/runtime-v${version}-wasm64/`,
  };
  const prefix = immutableReleasePrefix({
    leanVersion: version,
    cacheKey: m.cacheKey,
    ref: process.env.GITHUB_REF ?? "",
  });
  applyImmutableManifestKeys(m, prefix);
  m.mirror = {
    label: m.mirror?.label || "魔搭镜像（国内）",
    baseUrl:
      m.mirror?.baseUrl || "https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/",
    prefix,
  };
  fs.writeFileSync(path, JSON.stringify(m, null, 2) + "\n");
  console.log(`wasm64 release route: channel=${route.channel} ref=${route.ref || "local"} prefix=${prefix}`);
  process.stdout.write(fs.readFileSync(path, "utf8"));
'
