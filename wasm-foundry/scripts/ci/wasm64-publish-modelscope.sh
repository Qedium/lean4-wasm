#!/usr/bin/env bash
set -euo pipefail

if [ -z "${MODELSCOPE_TOKEN:-}" ]; then
  echo "::warning::未配置 MODELSCOPE_TOKEN，跳过魔搭镜像上传"
  exit 0
fi
command -v git-lfs >/dev/null || (sudo apt-get update && sudo apt-get install -y git-lfs)
node -e '
  const crypto = require("crypto");
  const fs = require("fs");
  const path = require("path");
  const { execFileSync } = require("child_process");
  const manifest = JSON.parse(fs.readFileSync("./runtime/wasm64-runtime-manifest.json", "utf8"));
  const repo = process.env.MODELSCOPE_REPO || "HQZMSu/lean4-assets";
  const user = "oauth2";
  const repoUrl = `https://www.modelscope.cn/datasets/${repo}.git`;
  const prefix = manifest.mirror?.prefix || `wasm-lean4/${manifest.leanVersion}-wasm64`;
  const work = path.resolve("ms-repo");
  fs.rmSync(work, { recursive: true, force: true });
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" };
  const helper = `!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "${user}" "$MODELSCOPE_TOKEN"; }; f`;
  execFileSync("git", ["-c", "credential.helper=", "-c", `credential.helper=${helper}`, "clone", "--depth", "1", repoUrl, work], { stdio: "inherit", env });
  execFileSync("git", ["config", "user.name", "github-actions[bot]"], { cwd: work, env });
  execFileSync("git", ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], { cwd: work, env });
  execFileSync("git", ["config", "credential.helper", ""], { cwd: work, env });
  execFileSync("git", ["config", "--add", "credential.helper", helper], { cwd: work, env });
  execFileSync("git", ["lfs", "install", "--local"], { cwd: work, env });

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
    ...(manifest.extensions || []).flatMap((extension) => extension.assets),
  ];
  const seenNames = new Set();
  for (const asset of allAssets) {
    if (seenNames.has(asset.name)) {
      throw new Error(`modelscope 扁平布局出现重名资产: ${asset.name}`);
    }
    seenNames.add(asset.name);
    const sourcePath = path.join("./runtime", asset.source);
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

  execFileSync("git", ["add", "-A"], { cwd: work, stdio: "inherit", env });
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: work, encoding: "utf8", env });
  if (!status.trim()) {
    console.log(`modelscope: ${prefix} 已最新，无需提交`);
    process.exit(0);
  }
  execFileSync("git", ["commit", "-m", `assets: ${prefix} (${manifest.cacheKey})`], { cwd: work, stdio: "inherit", env });
  execFileSync("git", ["push", "origin", "master"], { cwd: work, stdio: "inherit", env });
  console.log(`modelscope: uploaded ${prefix} (${manifest.assets.length} assets)`);
'
