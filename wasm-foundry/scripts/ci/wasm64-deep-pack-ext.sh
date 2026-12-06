#!/usr/bin/env bash
set -euo pipefail

VERSION="$(node -e 'import("./scripts/pin-lean.ts").then((m) => process.stdout.write(m.resolveLeanPin().version))')"
export VERSION
mkdir -p work/wasm64-ext
node --input-type=module - <<'NODE'
import fs from 'node:fs';
import { collectExtensionRoots } from './scripts/ci/unpack-packed-lib.ts';

const extensions = [
  {
    id: 'std',
    label: 'Std / Lean',
    requires: [],
    lib: 'work/olean32',
    roots: ['Std', 'Lean', 'Lake'],
    prefix: 'lean-std-64',
  },
];
if (fs.existsSync('work/mathlib-lib/Mathlib')) {
  const mathlibRoots = collectExtensionRoots('work/mathlib-lib');
  if (!mathlibRoots.includes('Mathlib')) {
    throw new Error('collectExtensionRoots 缺少 Mathlib');
  }
  extensions.push({
    id: 'mathlib',
    label: 'Mathlib',
    requires: ['std'],
    lib: 'work/mathlib-lib',
    roots: mathlibRoots,
    prefix: 'lean-mathlib-64',
  });
}
const keyPrefix = `wasm-lean4/${process.env.VERSION}-wasm64/extensions`;
fs.writeFileSync(
  'work/wasm64-ext/spec.json',
  `${JSON.stringify({ keyPrefix, level: 19, extensions }, null, 2)}\n`,
);
NODE

node scripts/package-wasm64-extensions.ts --spec work/wasm64-ext/spec.json --out work/wasm64-ext
ls -lh work/wasm64-ext
