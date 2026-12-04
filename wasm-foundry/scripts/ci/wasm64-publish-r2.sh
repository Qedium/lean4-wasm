#!/usr/bin/env bash
set -euo pipefail

if [ -z "${R2_ENDPOINT:-}" ] || [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  echo "::warning::未配置 R2 secrets，跳过 R2 上传"
  exit 0
fi
command -v aws >/dev/null || (sudo apt-get update && sudo apt-get install -y awscli)
node -e '
  const fs = require("fs");
  const path = require("path");
  const { execFileSync } = require("child_process");
  const manifest = JSON.parse(fs.readFileSync("./runtime/wasm64-runtime-manifest.json", "utf8"));
  const bucket = process.env.R2_BUCKET || manifest.bucket || "lean4-ide-releases";
  const endpoint = process.env.R2_ENDPOINT;
  const allAssets = [
    ...manifest.assets,
    ...(manifest.extensions || []).flatMap((extension) => extension.assets),
  ];
  for (const asset of allAssets) {
    const filePath = path.join("./runtime", asset.source);
    const stat = fs.statSync(filePath);
    if (stat.size !== asset.bytes) {
      throw new Error(`${asset.name} size mismatch: ${stat.size} != ${asset.bytes}`);
    }
    try {
      const head = execFileSync("aws", [
        "--endpoint-url", endpoint,
        "s3api", "head-object",
        "--bucket", bucket,
        "--key", asset.key,
        "--output", "json",
      ], { encoding: "utf8" });
      const meta = JSON.parse(head);
      if (Number(meta.ContentLength) === asset.bytes && meta.Metadata?.sha256 === asset.sha256) {
        console.log(`skip   s3://${bucket}/${asset.key} (${asset.bytes} bytes)`);
        continue;
      }
    } catch {}
    console.log(`upload s3://${bucket}/${asset.key} (${asset.bytes} bytes)`);
    execFileSync("aws", [
      "--endpoint-url", endpoint,
      "s3api", "put-object",
      "--bucket", bucket,
      "--key", asset.key,
      "--body", filePath,
      "--content-type", asset.contentType,
      "--cache-control", "public,max-age=31536000,immutable",
      "--metadata", `sha256=${asset.sha256},bytes=${asset.bytes}`,
    ], { stdio: "inherit" });
  }
'
