#!/usr/bin/env bash
set -euo pipefail

LEAN_PIN_VERSION="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().version))')"
export LEAN_PIN_VERSION
node -e '
  const fs = require("fs");
  const path = "./runtime/wasm64-runtime-manifest.json";
  const version = process.env.LEAN_PIN_VERSION;
  if (!version) throw new Error("LEAN_PIN_VERSION 为空");
  const m = JSON.parse(fs.readFileSync(path, "utf8"));
  const prefix = `wasm-lean4/${version}-wasm64`;
  const rewriteKey = (key, name) => {
    if (typeof key === "string") {
      const extensionIndex = key.indexOf("/extensions/");
      if (extensionIndex >= 0) {
        return `${prefix}/${key.slice(extensionIndex + 1)}`;
      }
    }
    if (typeof name === "string" && name) return `${prefix}/${name}`;
    throw new Error("资产缺少 key 与 name");
  };
  m.schemaVersion ??= 1;
  m.arch ??= "wasm64";
  m.experimental ??= true;
  m.leanVersion = version;
  m.runtime = `Lean ${version} Init (wasm64 experimental)`;
  m.fallback = {
    label: "GitHub release",
    baseUrl: `https://github.com/Qedium/lean4-wasm/releases/download/runtime-v${version}-wasm64/`,
  };
  for (const asset of m.assets || []) asset.key = rewriteKey(asset.key, asset.name);
  for (const extension of m.extensions || []) {
    for (const asset of extension.assets || []) asset.key = rewriteKey(asset.key, asset.name);
    if (extension.depIndexAsset) {
      extension.depIndexAsset.key = rewriteKey(
        extension.depIndexAsset.key,
        extension.depIndexAsset.name,
      );
    }
  }
  m.mirror = {
    label: m.mirror?.label || "魔搭镜像（国内）",
    baseUrl:
      m.mirror?.baseUrl || "https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/",
    prefix,
  };
  fs.writeFileSync(path, JSON.stringify(m, null, 2) + "\n");
  process.stdout.write(fs.readFileSync(path, "utf8"));
'
