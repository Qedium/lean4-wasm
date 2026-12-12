<h3><a href="README.md">简体中文</a> | English</h3>

# lean4-wasm (`wasm-foundry`)

The **ABI-compatible soft fork of `leanprover/lean4` and its WebAssembly build foundry** for the browser-side Lean IDE ([Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide))—bringing the full Lean 4 compiler, LSP runtime, and Mathlib 4 ecosystem to the browser with zero local setup.

## Architecture Layers

This repository uses a **two-layer decoupled layout** that keeps upstream Lean source patches isolated from the WebAssembly engineering toolchain:

- **Repository root `src/` (ABI-compatible soft fork)**: based on `leanprover/lean4` `v4.36.0` (`611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9`) with 5 native commits covering Emscripten static compatibility, `MEMORY64` + 64 MB thread stack + `LEAN_GITHASH_OVERRIDE` + structured diagnostics, and explicit heap work stacks in `replace_fn` / `whnfCoreStep` / `simpLoopStep` / `ir_interpreter`.
- **`wasm-foundry/` (decoupled build & publish foundry)**: hosts all build scripts, differential consistency gates, extension packagers, and mirror publishers without polluting the upstream build tree.
- **`Qedium/lean-init-ide` (main application repo)**: hosts only the browser frontend, lessons, and edge gateway; the two repositories hand off strictly through versioned contracts `config/lean4-runtime.json` and `config/lean4-wasm64-runtime.json`.

| Subsystem | Key Paths & Responsibilities |
| --- | --- |
| **wasm32 production build & extension publishing** | [runtime-wasm32.yml](../.github/workflows/runtime-wasm32.yml), `scripts/patch-wasm32.sh`, `scripts/package-runtime-*.mjs`, `scripts/upload-assets.mjs`, `scripts/upload-modelscope.mjs`, `scripts/assets/runner-worker.js` |
| **wasm64 build chain & 5-layer consistency gate** | [spike-wasm64.yml](../.github/workflows/spike-wasm64.yml), [native-consistency-gate.yml](../.github/workflows/native-consistency-gate.yml), `scripts/pin-lean.ts`, `scripts/wasm64-patch-equivalence.ts`, `scripts/ci/check-abi-diff.ts`, `scripts/ci/verify-dual-checkers.ts`, `scripts/ci/plan-verification.ts`, `scripts/package-wasm64-*.ts`, `npm/` |
| **C/C++ gate & recursion-depth probes** | [cpp-gate.yml](../.github/workflows/cpp-gate.yml), `scripts/check-cpp.sh`, `scripts/depth-probe/` |
| **Mathlib teaching tactic pack & on-demand loader** | `scripts/ci/mathlib-core-tactics.ts`, `scripts/ci/measure-mathlib-tactics.ts`, `scripts/mathlib-on-demand.ts`, `scripts/assets/mathlib-loader.mjs`, [mathlib-ondemand-plan.yml](../.github/workflows/mathlib-ondemand-plan.yml) |

## Build Pipeline & 5-Layer Consistency Gate

Every soft-fork change passes multi-track builds and the **5-layer behavioral consistency gate + dual independent proof checkers** before versioned runtime manifests are published to edge mirrors:

```mermaid
flowchart LR
  SRC["leanprover/lean4 v4.36.0 + 5 Native Patches (src/)"]
  SRC --> W32["wasm32 Track (runtime-wasm32.yml)"]
  SRC --> W64["wasm64 Track (spike-wasm64.yml)"]
  SRC --> GATE["5-Layer Consistency Gate (native-consistency-gate.yml)"]

  subgraph G5["5-Layer Consistency Gate"]
    L1["L1: Native tests/elab & elab_fail"]
    L2["L2: Deterministic Expr/WHNF Fuzzing"]
    L3["L3: Negative Rejection + Dual Checkers (leanchecker C++ & nanoda_bin Rust)"]
    L4["L4: LEAN_EXPORT & $CGEN Static ABI Diff"]
    L5["L5: Intentional Divergences Registry (DIVERGENCES.en.md)"]
    L1 --> L2 --> L3 --> L4 --> L5
  end

  GATE --> G5
  W32 --> MANIFEST["Versioned Contracts (config/lean4-*.json)"]
  W64 --> MANIFEST
  L5 --> MANIFEST
  MANIFEST --> CDN["Cloudflare R2 & ModelScope -> Qedium/lean-init-ide"]
```

## Artifact Contracts & Publishing

- **Versioned manifest contracts**: [`config/lean4-runtime.json`](config/lean4-runtime.json) (`wasm32`) and [`config/lean4-wasm64-runtime.json`](config/lean4-wasm64-runtime.json) (`wasm64`), validated for asset integrity and `cacheKey` consistency by `pnpm run verify:manifest`.
- **Full 6-artifact retention**: packaging and indexing must retain all six compiler artifact types—`.olean`, `.olean.server`, `.olean.private`, `.ilean`, `.ir`, and `.ir.sig`—never stripping `.olean.private` or `.ir`.
- **GitHub Actions secrets for publishing**: `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `MODELSCOPE_TOKEN` (optional `NPM_TOKEN`).

## Common Local Commands

Run inside `wasm-foundry/` (requires Node >= 24 and pnpm 12):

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

> Heavy C++ / Emscripten / `wasm-opt` / full `.olean` compilation jobs run on GitHub Actions runners; see repository root `AGENTS.md` for full contributor and automation execution boundaries.

## Core Documentation Index

All documentation files enforce 1:1 Chinese/English pairing via `pnpm run verify:docs` and `pnpm run verify:narrative`:

| Document | Scope & Contents |
| --- | --- |
| [docs/README.en.md](docs/README.en.md) | Complete `wasm-foundry` documentation index and experiment archive |
| [docs/DECISIONS.en.md](docs/DECISIONS.en.md) | Architecture Decision Records (ADRs): wasm32 direct soft-fork build, wasm64 same-source `.olean`, 5-layer gate |
| [docs/WASM64-SPIKE.en.md](docs/WASM64-SPIKE.en.md) | `wasm64` (Memory64 + pthreads) build chain, LSP architecture, incremental verification tiers, and upgrade SOP |
| [docs/DIVERGENCES.en.md](docs/DIVERGENCES.en.md) | Intentional behavioral divergences registry (synced bidirectionally with `scripts/lib/divergences.ts`) |
| [docs/CONTRACT-SYNC.en.md](docs/CONTRACT-SYNC.en.md) | Cross-repository runtime contract sync workflow with `Qedium/lean-init-ide` |
| [docs/MUTUAL-TAILCALL-TRAMPOLINE.en.md](docs/MUTUAL-TAILCALL-TRAMPOLINE.en.md) | Interpreter mutual-tailcall trampoline and explicit heap work-stack design |
| [docs/ON-DEMAND.en.md](docs/ON-DEMAND.en.md) | Full Mathlib 4 on-demand sharding plan and browser loader design |
| [docs/MATHLIB-PUBLISH.en.md](docs/MATHLIB-PUBLISH.en.md) | Guide for publishing Mathlib extension packs to Cloudflare R2 and ModelScope |
