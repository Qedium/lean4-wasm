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
# 分支硬门禁：仅 refs/heads/main 可写生产桶，refs/heads/exp/* 路由到独立 staging 前缀；其余分支直接失败。
# shellcheck disable=SC2016  # JS template literals are intentionally single-quoted.
node --input-type=module -e '
  import { resolveReleaseRoute } from "./scripts/lib/release-paths.ts";
  const route = resolveReleaseRoute(process.env.GITHUB_REF ?? "");
  console.log(`wasm64 R2 release route: channel=${route.channel} ref=${route.ref || "local"}`);
'
command -v aws >/dev/null || (sudo apt-get update && sudo apt-get install -y awscli)
# shellcheck disable=SC2016  # JS template literals are intentionally single-quoted.
node --input-type=module -e '
  import crypto from "node:crypto";
  import fs from "node:fs";
  import path from "node:path";
  import { execFileSync } from "node:child_process";
  import {
    classifyExistingObject,
    immutableReleasePrefix,
    isPreconditionFailed,
    isS3NotFoundError,
    orderAssetsPointerLast,
    resolveImmutableAssetKey,
    resolveReleaseRoute,
  } from "./scripts/lib/release-paths.ts";

  const sleep = (ms) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const backoff = (attempt, baseMs = 500, maxMs = 8000) =>
    Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const errorText = (error) => String(error?.stderr || error?.message || error);
  const isNotFound = (error) => isS3NotFoundError(error);
  const withRetry = (label, fn, { attempts = 5, baseMs = 500, maxMs = 8000 } = {}) => {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return fn();
      } catch (error) {
        lastError = error;
        if (attempt === attempts || isPreconditionFailed(error)) break;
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
  const releaseRef = process.env.GITHUB_REF ?? "";
  const route = resolveReleaseRoute(releaseRef);
  const prefix = immutableReleasePrefix({
    leanVersion: manifest.leanVersion,
    cacheKey: manifest.cacheKey,
    ref: releaseRef,
  });
  const configuredBucket = process.env.R2_BUCKET || manifest.bucket || "lean4-ide-releases";
  const bucket =
    route.channel === "staging"
      ? (process.env.R2_BUCKET_STAGING || process.env.R2_STAGING_BUCKET || configuredBucket)
      : configuredBucket;
  const endpoint = process.env.R2_ENDPOINT;
  const allAssets = orderAssetsPointerLast([
    ...manifest.assets.map((asset) => ({
      ...asset,
      key: resolveImmutableAssetKey({ key: asset.key, name: asset.name, prefix }),
    })),
    ...(manifest.extensions || []).flatMap((extension) =>
      [
        ...(extension.assets || []),
        ...(extension.depIndexAsset ? [extension.depIndexAsset] : []),
      ].map((asset) => ({
        ...asset,
        key: resolveImmutableAssetKey({
          key: asset.key,
          name: asset.name,
          id: extension.id,
          prefix,
        }),
      })),
    ),
  ]);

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
  const assess = (meta, asset) =>
    classifyExistingObject(
      meta
        ? {
            exists: true,
            bytes: Number(meta.ContentLength ?? 0),
            sha256: meta.Metadata?.sha256 ?? "",
            etag: meta.ETag ?? "",
          }
        : null,
      { bytes: asset.bytes, sha256: asset.sha256 },
    );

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
    const verdict = assess(existing, asset);
    if (verdict === "skip") {
      console.log(`skip   s3://${bucket}/${asset.key} (${asset.bytes} bytes)`);
      skipped += 1;
      continue;
    }
    if (verdict === "conflict") {
      throw new Error(
        `${asset.key} 已存在且字节/哈希不一致，拒绝原地覆盖不可变对象；请更新 cacheKey 后发布`,
      );
    }

    const checksumSha256 = Buffer.from(localSha256, "hex").toString("base64");
    console.log(`upload s3://${bucket}/${asset.key} (${asset.bytes} bytes)`);
    try {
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
            "--if-none-match",
            "*",
          ],
          { stdio: "inherit" },
        );
      });
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
      const raced = headObject(asset.key);
      if (assess(raced, asset) === "skip") {
        console.log(`skip   s3://${bucket}/${asset.key} (并发写入已存在且内容一致)`);
        skipped += 1;
        continue;
      }
      throw new Error(
        `${asset.key} 条件写入冲突（If-None-Match: *）：远端内容不一致，拒绝覆盖`,
      );
    }
    uploaded += 1;

    let verified = false;
    let lastMeta = null;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      lastMeta = headObject(asset.key);
      if (assess(lastMeta, asset) === "skip") {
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
  console.log(
    `r2: channel=${route.channel} prefix=${prefix} bucket=${bucket} uploaded ${uploaded}, skipped ${skipped}, total ${allAssets.length}`,
  );
'
