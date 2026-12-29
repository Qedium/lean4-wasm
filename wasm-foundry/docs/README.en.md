<h3><a href="README.md">简体中文</a> | English</h3>

# `wasm-foundry` Documentation Index

This directory maintains the architectural decisions, intentional divergence registry, cross-repository runtime contract sync SOP, and historical experiment archives for `Qedium/lean4-wasm`. All documents are bilingual pairs enforced by `pnpm run verify:docs` and `pnpm run verify:narrative`.

## Active Documentation

| Document | Scope & When to Read |
| --- | --- |
| [DECISIONS.en.md](DECISIONS.en.md) | Architecture Decision Records (ADRs): wasm32 direct soft-fork build, wasm64 roadmap, asset layout, and CI gates |
| [WASM64-SPIKE.en.md](WASM64-SPIKE.en.md) | wasm64 (Memory64 + pthreads) build pipeline, 5-layer consistency gate, LSP validation, and upgrade SOP |
| [DIVERGENCES.en.md](DIVERGENCES.en.md) | Intentional divergence registry (`DIV-ID` bidirectionally enforced against `scripts/lib/divergences.ts`) |
| [CONTRACT-SYNC.en.md](CONTRACT-SYNC.en.md) | Runtime manifest contract sync and release handoff SOP with `Qedium/lean-init-ide` |
| [MUTUAL-TAILCALL-TRAMPOLINE.en.md](MUTUAL-TAILCALL-TRAMPOLINE.en.md) | Interpreter mutual tail-call trampoline and explicit heap work-stack design |
| [ON-DEMAND.en.md](ON-DEMAND.en.md) | Full Mathlib on-demand chunk planning, core-tactic closure sizing, and browser loader design |
| [MATHLIB-PUBLISH.en.md](MATHLIB-PUBLISH.en.md) | Runbook for publishing Mathlib extension artifacts to Cloudflare R2 and ModelScope (`gh` CLI & Web UI approval flow) |
| [TRAE-CLOUD-AGENT.en.md](TRAE-CLOUD-AGENT.en.md) | Trae Cloud continuous multi-issue queue playbook (GOV-01 §7), 3.8 GB sandbox guardrails, and lightweight local gates |

## Active Workflow Map (`.github/workflows/`)

| Workflow | Category | Responsibility |
| --- | --- | --- |
| [ci.yml](../../.github/workflows/ci.yml) | Gate | `wasm-foundry` static checks (`actionlint`, dependency audit, format/lint/typecheck/manifest/docs/narrative/upstream lock) and Vitest coverage (`opened`/`synchronize`/`reopened` only to avoid label-event cancellations) |
| [pr-governance.yml](../../.github/workflows/pr-governance.yml) | Gate | Lightweight zero-dependency PR governance gate (delegates to shared `Qedium/.github` `pr-governance` action) triggered on label and body edits |
| [cpp-gate.yml](../../.github/workflows/cpp-gate.yml) | Gate | Soft-fork C++ ASan/UBSan memory safety and `clang-tidy` gate |
| [native-consistency-gate.yml](../../.github/workflows/native-consistency-gate.yml) | Gate | Native side of the 5-layer behavioral consistency gate and dual independent kernel checks |
| [codeql.yml](../../.github/workflows/codeql.yml) | Security | CodeQL static security analysis |
| [runtime-wasm32.yml](../../.github/workflows/runtime-wasm32.yml) | Release | Production wasm32 runtime build (`.lean`-hash `.olean` caching + parallel `finish`/`build-std`/`build-batteries`) and R2/ModelScope/Release publishing |
| [spike-wasm64.yml](../../.github/workflows/spike-wasm64.yml) | Release/Gate | wasm64 build, 5-layer consistency gate, single-link `deep` release LSP packaging, `core-tactics` extension build, and publishing |
| [mathlib-full-pack.yml](../../.github/workflows/mathlib-full-pack.yml) | Extension | Full Mathlib 4 packaging (all 6 compiler artifact suffixes + on-demand chunk index) |
| [publish-mathlib-r2.yml](../../.github/workflows/publish-mathlib-r2.yml) | Publish | Idempotent publishing of `mathlib-full` / `mathlib-core-tactics` artifacts to R2 and ModelScope |
| [mathlib-ondemand-plan.yml](../../.github/workflows/mathlib-ondemand-plan.yml) | Planning | Source-only `.lean` import-graph and on-demand chunk planning for full Mathlib |
| [modelscope.yml](../../.github/workflows/modelscope.yml) | Mirror Ops | Standalone ModelScope mirror verification, sync, and legacy directory pruning (`--prune`) |
| [sync-issue-checklist.yml](../../.github/workflows/sync-issue-checklist.yml) | Collaboration | Automatically checks off Issue checklist items from `Check: #<id> <keyword>` commit trailers |

> Retired / consolidated workflows: `spike-mathlib-tactic-sizing.yml` (one-off sizing experiment completed; CLI remains available via `pnpm run measure:mathlib`) and `mathlib-core-tactics-build.yml` (consolidated into `spike-wasm64.yml` `mode=core-tactics`).

## Archived Experiments

| Document | Notes |
| --- | --- |
| [archive/WASM32-STACK-SPIKE.en.md](archive/WASM32-STACK-SPIKE.en.md) | Early wasm32 stack-depth and browser runtime experiments |
| [archive/WASM64-SPIKE-EXPERIMENTS.en.md](archive/WASM64-SPIKE-EXPERIMENTS.en.md) | Early wasm64 recursion-depth, `return_call`, and WHNF tail-call probe records |
| [WASM-ENGINE-OPTIMIZATION.en.md](WASM-ENGINE-OPTIMIZATION.en.md) | Empirical V8 / Firefox / Safari Wasm compiler-cliff guide and `-O3` / `-O2` / ThinLTO rationale |

## Related Entrypoints

- Toolchain overview: [../README.en.md](../README.en.md)
- Agent guidelines: [../AGENTS.en.md](../AGENTS.en.md)
- Organization governance: [Qedium/.github](https://github.com/Qedium/.github)
