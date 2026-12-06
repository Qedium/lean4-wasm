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
  if (m.leanVersion === "build/release/stage1") {
    m.leanVersion = version;
    m.runtime = `Lean ${version} Init (wasm64 experimental)`;
    m.fallback = {
      label: "GitHub release",
      baseUrl: `https://github.com/Qedium/lean4-wasm/releases/download/runtime-v${version}-wasm64/`,
    };
    for (const a of m.assets) a.key = `wasm-lean4/${version}-wasm64/` + a.name;
    for (const e of m.extensions || []) {
      for (const a of e.assets) {
        a.key = a.key.replace(
          "wasm-lean4/build/release/stage1-wasm64/",
          `wasm-lean4/${version}-wasm64/`,
        );
      }
    }
  }
  if (!m.mirror) {
    m.mirror = {
      label: "魔搭镜像（国内）",
      baseUrl: "https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/",
      prefix: "wasm-lean4/" + m.leanVersion + "-wasm64",
    };
  }
  fs.writeFileSync(path, JSON.stringify(m, null, 2) + "\n");
  process.stdout.write(fs.readFileSync(path, "utf8"));
'
