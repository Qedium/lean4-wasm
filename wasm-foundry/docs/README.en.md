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

## Archived Experiments

| Document | Notes |
| --- | --- |
| [archive/WASM32-STACK-SPIKE.en.md](archive/WASM32-STACK-SPIKE.en.md) | Early wasm32 stack-depth and browser runtime experiments |
| [archive/WASM64-SPIKE-EXPERIMENTS.en.md](archive/WASM64-SPIKE-EXPERIMENTS.en.md) | Early wasm64 recursion-depth, `return_call`, and WHNF tail-call probe records |

## Related Entrypoints

- Toolchain overview: [../README.en.md](../README.en.md)
- Agent guidelines: [../AGENTS.en.md](../AGENTS.en.md)
- Organization governance: [Qedium/.github](https://github.com/Qedium/.github)
