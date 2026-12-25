#!/usr/bin/env bash
# 构建 wasm64 可选扩展包 mathlib-core-tactics：
#   1. 拉取官方 Lean 4.36.0 与 Mathlib v4.36.0 全量预编译缓存；
#   2. 计算 6 大核心战术 + Mathlib.Data.Real.Basic 的静态 import 并集，减去已发布 189 模块基线；
#   3. 按现有扩展格式（zstd-19 / 48 MiB 分片 / SHA-256 索引）打包增量模块；
#   4. 导出全量依赖索引 mathlib-deps.json(.zst) 与 manifest 摘要。
# 只产出本地文件，不覆盖 config、不上传任何远端。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
mkdir -p work work/mathlib work/mathlib-core-tactics

PIN_URL="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().bootstrapUrl))')"
PIN_SHA="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().bootstrapSha256))')"
VERSION="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().version))')"
export VERSION

if [ ! -x "work/lean-${VERSION}-linux/bin/lake" ]; then
  curl -fL --retry 3 --retry-delay 2 "$PIN_URL" -o work/lean-bootstrap.tar.zst
  echo "$PIN_SHA  work/lean-bootstrap.tar.zst" | sha256sum -c -
  rm -rf work/lean-bootstrap
  mkdir -p work/lean-bootstrap
  tar --zstd -xf work/lean-bootstrap.tar.zst -C work/lean-bootstrap
  BOOT_DIR="$(find work/lean-bootstrap -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  test -n "$BOOT_DIR"
  rm -rf "work/lean-${VERSION}-linux"
  mv "$BOOT_DIR" "work/lean-${VERSION}-linux"
  rm -rf work/lean-bootstrap work/lean-bootstrap.tar.zst
fi
export PATH="$ROOT/work/lean-${VERSION}-linux/bin:$PATH"
lean --version
lake --version

VER="v$VERSION"
if [ ! -d work/mathlib/mathlib4/.git ]; then
  git clone --depth 1 --branch "$VER" https://github.com/leanprover-community/mathlib4.git work/mathlib/mathlib4
fi
node scripts/mathlib-slice.ts deps work/mathlib/mathlib4 > work/mathlib-deps.txt
cat work/mathlib-deps.txt
while read -r url rev name; do
  [ -z "${name:-}" ] && continue
  dir="work/mathlib/$name"
  if [ -d "$dir/.git" ]; then continue; fi
  git init -q "$dir"
  git -C "$dir" remote add origin "$url"
  git -C "$dir" fetch -q --depth 1 origin "$rev"
  git -C "$dir" checkout -q FETCH_HEAD
done < work/mathlib-deps.txt

mkdir -p work/mathlib/mathlib4/.lake/packages
while read -r _ _ name; do
  [ -z "${name:-}" ] && continue
  if [ -d "work/mathlib/$name" ]; then
    ln -sfn "$ROOT/work/mathlib/$name" "work/mathlib/mathlib4/.lake/packages/$name"
  fi
done < work/mathlib-deps.txt
(
  cd work/mathlib/mathlib4
  lean --version
  lake exe cache get
)
du -sh work/mathlib
df -h

# 官方 olean 缓存与引导 Init/Std/Lean 合并到一个目录，供显式模块清单直接取产物。
# 本任务不构建 wasm，也不克隆 wasm-llvm，故不能用 boot-dir.ts（它依赖 producer manifest）。
BOOT="work/lean-${VERSION}-linux"
test -d "$BOOT/lib/lean" || { echo "::error::缺少引导包 $BOOT/lib/lean"; exit 1; }
rm -rf work/olean32 work/mathlib-official-lib
cp -a "$BOOT/lib/lean" work/olean32
node scripts/ci/collect-lake-libs.ts \
  --base work/olean32 \
  --lake work/mathlib/mathlib4 \
  --out work/mathlib-official-lib

BASELINE_INDEX="work/lean-mathlib-64.index.json"
if [ ! -f "$BASELINE_INDEX" ]; then
  curl -fL --retry 3 -o "$BASELINE_INDEX" \
    "https://github.com/Qedium/lean4-wasm/releases/download/runtime-v${VERSION}-wasm64/lean-mathlib-64.index.json"
fi

node scripts/ci/mathlib-core-tactics.ts \
  --mathlib-root work/mathlib \
  --lib work/mathlib-official-lib \
  --baseline-index "$BASELINE_INDEX" \
  --baseline-config config/lean4-wasm64-runtime.json \
  --out work/mathlib-core-tactics \
  --expect-new-modules 832
cat work/mathlib-core-tactics/summary.md

# 复用现有扩展打包脚本：显式模块清单只打闭包增量，requires 指向已发布的 std / mathlib。
node --input-type=module - <<'NODE'
import fs from 'node:fs';
const keyPrefix = `wasm-lean4/${process.env.VERSION}-wasm64/extensions`;
const spec = {
  keyPrefix,
  level: 19,
  knownExtensions: ['std', 'mathlib'],
  extensions: [
    {
      id: 'mathlib-core-tactics',
      label: 'Mathlib 核心战术 + 实数域',
      requires: ['std', 'mathlib'],
      lib: 'work/mathlib-official-lib',
      modules: 'work/mathlib-core-tactics/modules.json',
      prefix: 'lean-mathlib-core-tactics-64',
    },
  ],
};
fs.writeFileSync(
  'work/mathlib-core-tactics/spec.json',
  `${JSON.stringify(spec, null, 2)}\n`,
);
NODE
node scripts/package-wasm64-extensions.ts \
  --spec work/mathlib-core-tactics/spec.json \
  --out work/mathlib-core-tactics/pack
ls -lh work/mathlib-core-tactics work/mathlib-core-tactics/pack

# manifest 摘要：文件清单、总解压 / zstd 体积、索引与分片 SHA-256。
node --input-type=module - <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const packDir = 'work/mathlib-core-tactics/pack';
const [extension] = JSON.parse(fs.readFileSync(path.join(packDir, 'extensions.json'), 'utf8'));
const indexAsset = extension.assets[0];
const index = JSON.parse(fs.readFileSync(path.join(packDir, indexAsset.source), 'utf8'));
const chunks = extension.assets.slice(1);
const rawBytes = chunks.reduce((sum, asset) => sum + (asset.uncompressedBytes ?? 0), 0);
const zstdBytes = chunks.reduce((sum, asset) => sum + asset.bytes, 0);
const files = index.files.map((file) => file.path);
const suffix = (name) => files.filter((file) => file.endsWith(name)).length;
const MiB = (n) => (n / 1048576).toFixed(2);

const summary = {
  id: extension.id,
  label: extension.label,
  requires: extension.requires,
  modules: files.filter((file) => file.endsWith('.olean')).length,
  files: files.length,
  rawBytes,
  zstdBytes,
  index: { name: indexAsset.name, bytes: indexAsset.bytes, sha256: indexAsset.sha256 },
  chunks: chunks.map((asset) => ({
    name: asset.name,
    bytes: asset.bytes,
    sha256: asset.sha256,
    uncompressedBytes: asset.uncompressedBytes,
    uncompressedSha256: asset.uncompressedSha256,
  })),
  suffixes: {
    olean: suffix('.olean'),
    oleanServer: suffix('.olean.server'),
    oleanPrivate: suffix('.olean.private'),
    ilean: suffix('.ilean'),
    ir: suffix('.ir'),
    irSig: suffix('.ir.sig'),
  },
  deps: JSON.parse(fs.readFileSync('work/mathlib-core-tactics/summary.json', 'utf8')),
};
fs.writeFileSync(
  'work/mathlib-core-tactics/manifest-summary.json',
  `${JSON.stringify(summary, null, 2)}\n`,
);

const lines = [
  '## mathlib-core-tactics manifest',
  '',
  `- 模块：${summary.modules}；文件：${summary.files}；原始 ${MiB(rawBytes)} MiB / zstd ${MiB(zstdBytes)} MiB。`,
  `- 后缀统计：${JSON.stringify(summary.suffixes)}。`,
  `- 索引 \`${indexAsset.name}\`：${indexAsset.bytes} B，SHA-256 \`${indexAsset.sha256}\`。`,
  `- 分片 ${chunks.length} 个，总 zstd ${MiB(zstdBytes)} MiB。`,
  `- 全量依赖索引 \`mathlib-deps.json.zst\`：${MiB(summary.deps.depsZstdBytes)} MiB。`,
  '',
];
fs.writeFileSync('work/mathlib-core-tactics/manifest-summary.md', `${lines.join('\n')}\n`);
console.log(lines.join('\n'));
NODE

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  cat work/mathlib-core-tactics/summary.md >> "$GITHUB_STEP_SUMMARY"
  cat work/mathlib-core-tactics/manifest-summary.md >> "$GITHUB_STEP_SUMMARY"
fi
