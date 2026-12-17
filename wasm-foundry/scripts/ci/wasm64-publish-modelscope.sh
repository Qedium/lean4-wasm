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
command -v git-lfs >/dev/null || (sudo apt-get update && sudo apt-get install -y git-lfs)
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
  const repo = process.env.MODELSCOPE_REPO || "HQZMSu/lean4-assets";
  const user = "oauth2";
  const repoUrl = `https://www.modelscope.cn/datasets/${repo}.git`;
  const prefix = manifest.mirror?.prefix || `wasm-lean4/${manifest.leanVersion}-wasm64`;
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

  const allAssets = [
    ...manifest.assets,
    ...(manifest.extensions || []).flatMap((extension) => [
      ...(extension.assets || []),
      ...(extension.depIndexAsset ? [extension.depIndexAsset] : []),
    ]),
  ];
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
    execFileSync("git", ["push", "origin", "master"], { cwd: work, stdio: "inherit", env });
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
        "refs/heads/master",
      ],
      { cwd: work, encoding: "utf8", env },
    );
    const head = raw.trim().split(/\s+/)[0] || "";
    if (head !== localHead) {
      throw new Error(`远程 master HEAD ${head || "(空)"} != 本地 ${localHead}`);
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
  console.log(`modelscope: uploaded ${prefix} (${allAssets.length} assets, head=${remoteHead.slice(0, 12)})`);
'
