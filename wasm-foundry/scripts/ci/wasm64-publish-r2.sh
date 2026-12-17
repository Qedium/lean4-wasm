#!/usr/bin/env bash
set -euo pipefail

ALLOW_SKIP=0
for arg in "$@"; do
  case "$arg" in
    --allow-skip) ALLOW_SKIP=1 ;;
    *)
      echo "::error::未知参数: $arg" >&2
      exit 2
      ;;
  esac
done

if [ -z "${R2_ENDPOINT:-}" ] || [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  if [ "$ALLOW_SKIP" -eq 1 ]; then
    echo "::warning::未配置 R2 secrets，按 --allow-skip 跳过 R2 上传"
    exit 0
  fi
  echo "::error::缺少 R2 secrets（R2_ENDPOINT / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY）；仅显式 --allow-skip 允许跳过" >&2
  exit 1
fi
command -v aws >/dev/null || (sudo apt-get update && sudo apt-get install -y awscli)
node -e '
  const crypto = require("crypto");
  const fs = require("fs");
  const path = require("path");
  const { execFileSync } = require("child_process");

  const sleep = (ms) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const backoff = (attempt, baseMs = 500, maxMs = 8000) =>
    Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const errorText = (error) => String(error?.stderr || error?.message || error);
  const isNotFound = (error) => /404|NoSuchKey|Not Found/i.test(errorText(error));
  const withRetry = (label, fn, { attempts = 5, baseMs = 500, maxMs = 8000 } = {}) => {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return fn();
      } catch (error) {
        lastError = error;
        if (attempt === attempts) break;
        const delay = backoff(attempt, baseMs, maxMs);
        console.warn(
          `${label} 第 ${attempt}/${attempts} 次失败：${errorText(error)}，${delay}ms 后重试`,
        );
        sleep(delay);
      }
    }
    throw lastError;
  };

  const manifest = JSON.parse(fs.readFileSync("./runtime/wasm64-runtime-manifest.json", "utf8"));
  const bucket = process.env.R2_BUCKET || manifest.bucket || "lean4-ide-releases";
  const endpoint = process.env.R2_ENDPOINT;
  const allAssets = [
    ...manifest.assets,
    ...(manifest.extensions || []).flatMap((extension) => [
      ...(extension.assets || []),
      ...(extension.depIndexAsset ? [extension.depIndexAsset] : []),
    ]),
  ];

  const headObject = (key) =>
    withRetry(`head ${key}`, () => {
      try {
        const head = execFileSync(
          "aws",
          [
            "--endpoint-url",
            endpoint,
            "s3api",
            "head-object",
            "--bucket",
            bucket,
            "--key",
            key,
            "--output",
            "json",
          ],
          { encoding: "utf8" },
        );
        return JSON.parse(head);
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
    });

  let uploaded = 0;
  let skipped = 0;
  for (const asset of allAssets) {
    const filePath = path.join("./runtime", asset.source || asset.name);
    const data = fs.readFileSync(filePath);
    if (data.byteLength !== asset.bytes) {
      throw new Error(`${asset.name} size mismatch: ${data.byteLength} != ${asset.bytes}`);
    }
    const localSha256 = crypto.createHash("sha256").update(data).digest("hex");
    if (localSha256 !== asset.sha256) {
      throw new Error(`${asset.name} sha256 mismatch: ${localSha256} != ${asset.sha256}`);
    }

    const existing = headObject(asset.key);
    if (
      existing &&
      Number(existing.ContentLength) === asset.bytes &&
      existing.Metadata?.sha256 === asset.sha256
    ) {
      console.log(`skip   s3://${bucket}/${asset.key} (${asset.bytes} bytes)`);
      skipped += 1;
      continue;
    }

    const checksumSha256 = Buffer.from(localSha256, "hex").toString("base64");
    console.log(`upload s3://${bucket}/${asset.key} (${asset.bytes} bytes)`);
    withRetry(`put ${asset.key}`, () => {
      execFileSync(
        "aws",
        [
          "--endpoint-url",
          endpoint,
          "s3api",
          "put-object",
          "--bucket",
          bucket,
          "--key",
          asset.key,
          "--body",
          filePath,
          "--content-type",
          asset.contentType,
          "--cache-control",
          "public,max-age=31536000,immutable",
          "--checksum-sha256",
          checksumSha256,
          "--metadata",
          `sha256=${asset.sha256},bytes=${asset.bytes}`,
        ],
        { stdio: "inherit" },
      );
    });
    uploaded += 1;

    let verified = false;
    let lastMeta = null;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      lastMeta = headObject(asset.key);
      if (
        lastMeta &&
        Number(lastMeta.ContentLength) === asset.bytes &&
        lastMeta.Metadata?.sha256 === asset.sha256
      ) {
        verified = true;
        break;
      }
      if (attempt < 5) sleep(backoff(attempt, 500, 8000));
    }
    if (!verified) {
      throw new Error(`${asset.key} 上传后远程校验失败: ${JSON.stringify(lastMeta)}`);
    }
    console.log(`verify s3://${bucket}/${asset.key} (${asset.bytes} bytes, sha256 ok)`);
  }
  console.log(`r2: uploaded ${uploaded}, skipped ${skipped}, total ${allAssets.length}`);
'
