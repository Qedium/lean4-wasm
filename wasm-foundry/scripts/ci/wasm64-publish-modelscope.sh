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

if [ -z "${MODELSCOPE_TOKEN:-}" ]; then
  if [ "$ALLOW_SKIP" -eq 1 ]; then
    echo "::warning::未配置 MODELSCOPE_TOKEN，按 --allow-skip 跳过魔搭镜像上传"
    exit 0
  fi
  echo "::error::缺少 MODELSCOPE_TOKEN；仅显式 --allow-skip 允许跳过魔搭镜像上传" >&2
  exit 1
fi
# 分支硬门禁：仅 refs/heads/main 可写生产 ModelScope master，refs/heads/exp/* 路由到 staging 仓库/分支；其余分支直接失败。
# shellcheck disable=SC2016  # JS template literals are intentionally single-quoted.
node --input-type=module -e '
  import { resolveReleaseRoute } from "./scripts/lib/release-paths.ts";
  const route = resolveReleaseRoute(process.env.GITHUB_REF ?? "");
  console.log(`wasm64 ModelScope release route: channel=${route.channel} ref=${route.ref || "local"} branch=${route.branch}`);
'
command -v git-lfs >/dev/null || (sudo apt-get update && sudo apt-get install -y git-lfs)
# shellcheck disable=SC2016  # JS template literals are intentionally single-quoted.
node --input-type=module -e '
  import crypto from "node:crypto";
  import fs from "node:fs";
  import path from "node:path";
  import { execFileSync } from "node:child_process";
  import {
    DEFAULT_MODELSCOPE_REPO,
    DEFAULT_STAGING_MODELSCOPE_REPO,
    classifyExistingReleaseFile,
    immutableReleasePrefix,
    isPreconditionFailed,
    orderAssetsPointerLast,
    resolveImmutableAssetKey,
    resolveReleaseRoute,
  } from "./scripts/lib/release-paths.ts";

  const sleep = (ms) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const backoff = (attempt, baseMs = 500, maxMs = 8000) =>
    Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  const errorText = (error) => String(error?.stderr || error?.message || error);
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
  const repo =
    route.channel === "staging"
      ? process.env.MODELSCOPE_STAGING_REPO || DEFAULT_STAGING_MODELSCOPE_REPO
      : process.env.MODELSCOPE_REPO || manifest.mirror?.repo || DEFAULT_MODELSCOPE_REPO;
  const branch = route.branch;
  const user = "oauth2";
  const repoUrl = `https://www.modelscope.cn/datasets/${repo}.git`;
  const work = path.resolve("ms-repo");
  fs.rmSync(work, { recursive: true, force: true });
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" };
  const helper = `!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "${user}" "$MODELSCOPE_TOKEN"; }; f`;
  withRetry("modelscope clone", () => {
    execFileSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        `credential.helper=${helper}`,
        "clone",
        "--depth",
        "1",
        repoUrl,
        work,
      ],
      { stdio: "inherit", env },
    );
  });
  execFileSync("git", ["config", "user.name", "github-actions[bot]"], { cwd: work, env });
  execFileSync("git", ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], { cwd: work, env });
  execFileSync("git", ["config", "credential.helper", ""], { cwd: work, env });
  execFileSync("git", ["config", "--add", "credential.helper", helper], { cwd: work, env });
  execFileSync("git", ["checkout", "-B", branch], { cwd: work, env, stdio: "inherit" });
  withRetry("modelscope git-lfs install", () => {
    execFileSync("git", ["lfs", "install", "--local"], { cwd: work, env });
  });

  const attrPath = path.join(work, ".gitattributes");
  let attrs = fs.existsSync(attrPath) ? fs.readFileSync(attrPath, "utf8") : "";
  for (const rule of [
    "*.bin filter=lfs diff=lfs merge=lfs -text",
    "*.gz filter=lfs diff=lfs merge=lfs -text",
    "*.zst filter=lfs diff=lfs merge=lfs -text",
    "*.json filter=lfs diff=lfs merge=lfs -text",
    "*.wasm filter=lfs diff=lfs merge=lfs -text",
    "*.pack filter=lfs diff=lfs merge=lfs -text",
  ]) {
    if (!attrs.includes(rule)) attrs = `${attrs}${attrs && !attrs.endsWith("\n") ? "\n" : ""}${rule}\n`;
  }
  fs.writeFileSync(attrPath, attrs);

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
  const seenNames = new Set();
  for (const asset of allAssets) {
    if (seenNames.has(asset.name)) {
      throw new Error(`modelscope 扁平布局出现重名资产: ${asset.name}`);
    }
    seenNames.add(asset.name);
    const sourcePath = path.join("./runtime", asset.source || asset.name);
    const data = fs.readFileSync(sourcePath);
    if (data.byteLength !== asset.bytes) {
      throw new Error(`${asset.name} size mismatch: ${data.byteLength} != ${asset.bytes}`);
    }
    const localSha256 = crypto.createHash("sha256").update(data).digest("hex");
    if (localSha256 !== asset.sha256) {
      throw new Error(`${asset.name} sha256 mismatch: ${localSha256} != ${asset.sha256}`);
    }
    const target = path.join(work, prefix, asset.name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) {
      const raw = fs.readFileSync(target);
      const pointerText = raw.toString("utf8");
      const existing =
        pointerText.startsWith("version https://git-lfs.github.com/spec/v1")
          ? { pointerText }
          : { bytes: new Uint8Array(raw) };
      const verdict = classifyExistingReleaseFile(existing, {
        bytes: asset.bytes,
        sha256: asset.sha256,
      });
      if (verdict === "skip") continue;
      if (verdict === "conflict") {
        throw new Error(
          `${prefix}/${asset.name} 已存在且字节/哈希不一致，拒绝原地覆盖不可变对象；请更新 cacheKey 后发布`,
        );
      }
    }
    fs.copyFileSync(sourcePath, target);
  }
  if (fs.existsSync("./runtime/SHA256SUMS")) {
    fs.copyFileSync("./runtime/SHA256SUMS", path.join(work, prefix, "SHA256SUMS"));
  }

  withRetry("modelscope git add", () => {
    execFileSync("git", ["add", "-A"], { cwd: work, stdio: "inherit", env });
  });
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: work, encoding: "utf8", env });
  if (!status.trim()) {
    console.log(`modelscope: ${prefix} 已最新，无需提交`);
    process.exit(0);
  }
  withRetry("modelscope git commit", () => {
    execFileSync("git", ["commit", "-m", `assets: ${prefix} (${manifest.cacheKey})`], { cwd: work, stdio: "inherit", env });
  });
  withRetry("modelscope git push", () => {
    execFileSync("git", ["push", "origin", branch], { cwd: work, stdio: "inherit", env });
  });

  const localHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf8", env }).trim();
  const remoteHead = withRetry("modelscope remote verify", () => {
    const raw = execFileSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        `credential.helper=${helper}`,
        "ls-remote",
        "origin",
        `refs/heads/${branch}`,
      ],
      { cwd: work, encoding: "utf8", env },
    );
    const head = raw.trim().split(/\s+/)[0] || "";
    if (head !== localHead) {
      throw new Error(`远程 ${branch} HEAD ${head || "(空)"} != 本地 ${localHead}`);
    }
    return head;
  });
  for (const asset of allAssets) {
    const pointer = execFileSync("git", ["show", `HEAD:${prefix}/${asset.name}`], {
      cwd: work,
      encoding: "utf8",
      env,
    });
    if (pointer.startsWith("version https://git-lfs.github.com/spec/v1")) {
      if (!pointer.includes(`oid sha256:${asset.sha256}`)) {
        throw new Error(`${asset.name} LFS pointer sha256 与清单不一致`);
      }
    }
  }
  console.log(
    `modelscope: channel=${route.channel} repo=${repo} branch=${branch} uploaded ${prefix} (${allAssets.length} assets, head=${remoteHead.slice(0, 12)})`,
  );
'
