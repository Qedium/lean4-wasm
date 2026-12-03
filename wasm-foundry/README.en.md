<h3><a href="README.md">简体中文</a> | English</h3>

# lean4-wasm (`wasm-foundry`)

The **ABI-compatible soft fork of `leanprover/lean4` and its WebAssembly build foundry** for the browser-side Lean IDE ([Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide)):

- **Repository root `src/`**: based on `leanprover/lean4` `v4.36.0` (`611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9`) with 5 native commits covering Emscripten static compatibility, `MEMORY64` + `64MB` thread stack + `LEAN_GITHASH_OVERRIDE` + structured diagnostics, and explicit heap work stacks in `replace_fn` / `whnfCoreStep` / `simpLoopStep`.
- **`wasm-foundry/` directory**: hosts the entire build, test, and publishing toolchain decoupled from the upstream Lean sources.

## Layout and responsibilities

- **wasm32 4.36.0 production build and extension publishing** (ADR-06: build the soft fork at the repository root directly, `-DLEAN_WASM64` defaults to OFF): `../.github/workflows/runtime-wasm32.yml`, `scripts/patch-wasm32.sh`, `scripts/package-runtime-assets.mjs`, `scripts/package-runtime-extension.mjs`, `scripts/upload-assets.mjs`, `scripts/upload-modelscope.mjs`, `scripts/assets/runner-worker.js`
- **wasm64 build chain and 5-layer consistency gate**: `../.github/workflows/spike-wasm64.yml`, `../.github/workflows/native-consistency-gate.yml`, `scripts/pin-lean.ts` (default `4.36.0`), `scripts/wasm64-patch-equivalence.ts`, `scripts/ci/check-abi-diff.ts`, `scripts/ci/verify-dual-checkers.ts`, [docs/DIVERGENCES.en.md](docs/DIVERGENCES.en.md), `scripts/package-wasm64-*.ts`, `npm/`
- **C/C++ gate and recursion-depth probes**: `../.github/workflows/cpp-gate.yml`, `scripts/check-cpp.sh`, `../.github/workflows/depth-probe.yml`, `scripts/depth-probe/`
- **Mathlib teaching tactic pack and on-demand loading**: `../.github/workflows/spike-wasm64.yml` (`core-tactics` mode), `scripts/ci/mathlib-core-tactics.ts`, `scripts/ci/measure-mathlib-tactics.ts`, `scripts/mathlib-on-demand.ts`, `scripts/assets/mathlib-loader.mjs`, [docs/ON-DEMAND.en.md](docs/ON-DEMAND.en.md), `../.github/workflows/mathlib-ondemand-plan.yml`
- **Main application repository (`Qedium/lean-init-ide`)**: only hosts the frontend app and edge gateway; the two repositories hand off via the `config/lean4-runtime.json` and `config/lean4-wasm64-runtime.json` contracts.

## Common local commands (run inside `wasm-foundry/`)

Requires Node >= 24 and pnpm 12:

```bash
pnpm install
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run verify:manifest
pnpm run verify:docs
pnpm run verify:narrative
pnpm run test:coverage
pnpm run plan:ondemand -- --mathlib-root work/mathlib --mode full --out work/ondemand
```

- **Cloud sandbox memory boundary (light vs. heavy work)**: the `pnpm run ...` checks above are **lightweight checks** safe for ~**3.8 GB RAM** cloud sandboxes. **Heavy tasks** (`wasm-opt` on 100+ MiB `lean*.wasm`, full Emscripten build/link of `lean*.wasm`, full `.olean` rebuilds of `Init`/`Std`/`Batteries`/`Mathlib`, or full Clang ASan/UBSan builds of the Lean kernel) must never run locally in low-memory sandboxes; always push and let GitHub Actions runners execute them (see repository root `AGENTS.md`).
- Upgrade and build SOPs: [docs/WASM64-SPIKE.en.md](docs/WASM64-SPIKE.en.md) and [docs/DECISIONS.en.md](docs/DECISIONS.en.md).
- GitHub Actions secrets required for publishing assets: `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `MODELSCOPE_TOKEN` (optional `NPM_TOKEN`).
