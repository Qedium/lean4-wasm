#!/usr/bin/env bash
# 尽可能把 Mathlib 全量打进 wasm64 扩展包 mathlib-full：
#   1. 拉取官方 Lean 4.36.0 与 Mathlib v4.36.0 全量预编译缓存（含 Lake 依赖）；
#   2. 合并引导库与 Mathlib/依赖产物，枚举所有具备 .olean + .olean.private 的模块；
#   3. 按 48 MiB 分片做 zstd-19 打包（保留 .olean / .olean.server / .olean.private /
#      .ilean / .ir / .ir.sig 六类产物）；
#   4. 同时导出全量 import 图索引 mathlib-ondemand-index.json(.zst)。
# 只产出 workflow artifact，不覆盖 config、不上传 R2 / Release / ModelScope。
set -euo pipefail

# 默认分片 48 MiB，与 scripts/lib/lean-module-constants.ts 的 DEFAULT_CHUNK_BYTES 保持一致。
CHUNK_BYTES=50331648
export CHUNK_BYTES

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
mkdir -p work work/mathlib work/mathlib-full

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
while read -r url rev name; do
  [ -z "${name:-}" ] && continue
  dir="work/mathlib/$name"
  [ -d "$dir/.git" ] && continue
  git init -q "$dir"
  git -C "$dir" remote add origin "$url"
  git -C "$dir" fetch -q --depth 1 origin "$rev"
  git -C "$dir" checkout -q FETCH_HEAD
done < work/mathlib-deps.txt

mkdir -p work/mathlib/mathlib4/.lake/packages
while read -r _ _ name; do
  [ -z "${name:-}" ] && continue
  [ -d "work/mathlib/$name" ] && ln -sfn "$ROOT/work/mathlib/$name" "work/mathlib/mathlib4/.lake/packages/$name"
done < work/mathlib-deps.txt
(
  cd work/mathlib/mathlib4
  lean --version
  lake exe cache get
)
du -sh work/mathlib
df -h

BOOT="work/lean-${VERSION}-linux"
test -d "$BOOT/lib/lean" || { echo "::error::缺少引导包 $BOOT/lib/lean"; exit 1; }
rm -rf work/olean32 work/mathlib-official-lib
cp -a "$BOOT/lib/lean" work/olean32
node scripts/ci/collect-lake-libs.ts \
  --base work/olean32 \
  --lake work/mathlib/mathlib4 \
  --out work/mathlib-official-lib

# 全量模块清单：排除随运行时另发的 Init/Std/Lean 等根，保留 Mathlib 与所有依赖。
node scripts/ci/list-lib-modules.ts \
  --lib work/mathlib-official-lib \
  --out work/mathlib-full/modules.json

# 全量 import 图索引（真实 .olean 字节），供运行时按需补拉分块。
node scripts/mathlib-on-demand.ts \
  --mathlib-root work/mathlib \
  --lib work/mathlib-official-lib \
  --mode full \
  --chunk-bytes "$CHUNK_BYTES" \
  --out work/mathlib-full/ondemand

# 合并目录与各包 .lake 构建目录加起来接近 10 GB；打包前释放，避免 runner 磁盘打满。
rm -rf work/olean32
rm -rf work/mathlib/mathlib4/.lake/build
for pkg in work/mathlib/*; do
  if [ -d "$pkg/.lake/build" ]; then
    rm -rf "$pkg/.lake/build"
  fi
done
df -h

node --input-type=module - <<'NODE'
import fs from 'node:fs';
const spec = {
  keyPrefix: `wasm-lean4/${process.env.VERSION}-wasm64/extensions`,
  level: 19,
  chunkBytes: Number(process.env.CHUNK_BYTES),
  knownExtensions: ['std', 'mathlib'],
  extensions: [
    {
      id: 'mathlib-full',
      label: 'Mathlib 全量',
      requires: ['std'],
      lib: 'work/mathlib-official-lib',
      modules: 'work/mathlib-full/modules.json',
      prefix: 'lean-mathlib-full-64',
    },
  ],
};
fs.writeFileSync(
  'work/mathlib-full/spec.json',
  `${JSON.stringify(spec, null, 2)}\n`,
);
NODE

df -h
node scripts/package-wasm64-extensions.ts \
  --spec work/mathlib-full/spec.json \
  --out work/mathlib-full/pack
ls -lh work/mathlib-full/pack | head -20

# 快速完整性校验：索引中每个分片都存在且字节数与 receipt 一致。
node --input-type=module - <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const pack = 'work/mathlib-full/pack';
const extensions = JSON.parse(fs.readFileSync(path.join(pack, 'extensions.json'), 'utf8'));
for (const extension of extensions) {
  for (const asset of extension.assets) {
    const file = path.join(pack, asset.source);
    const stat = fs.statSync(file);
    if (stat.size !== asset.bytes) {
      throw new Error(`分片大小不一致: ${asset.source} ${stat.size} != ${asset.bytes}`);
    }
  }
}
console.log('ok: mathlib-full 分片完整性校验通过');
NODE

node --input-type=module - <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const packDir = 'work/mathlib-full/pack';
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
  chunks: chunks.length,
  suffixes: {
    olean: suffix('.olean'),
    oleanServer: suffix('.olean.server'),
    oleanPrivate: suffix('.olean.private'),
    ilean: suffix('.ilean'),
    ir: suffix('.ir'),
    irSig: suffix('.ir.sig'),
  },
};
fs.writeFileSync(
  'work/mathlib-full/manifest-summary.json',
  `${JSON.stringify(summary, null, 2)}\n`,
);
const lines = [
  '## mathlib-full 扩展包',
  '',
  `- 模块：${summary.modules}；文件：${summary.files}；原始 ${MiB(rawBytes)} MiB / zstd ${MiB(zstdBytes)} MiB。`,
  `- 后缀统计：${JSON.stringify(summary.suffixes)}。`,
  `- 索引 \`${indexAsset.name}\`：${indexAsset.bytes} B，SHA-256 \`${indexAsset.sha256}\`。`,
  `- 分片 ${chunks.length} 个，总 zstd ${MiB(zstdBytes)} MiB。`,
  '',
];
fs.writeFileSync('work/mathlib-full/manifest-summary.md', `${lines.join('\n')}\n`);
console.log(lines.join('\n'));
NODE

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    cat work/mathlib-full/manifest-summary.md
    [ -f work/mathlib-full/ondemand/summary.md ] && cat work/mathlib-full/ondemand/summary.md
  } >> "$GITHUB_STEP_SUMMARY"
fi
