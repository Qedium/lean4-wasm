<!-- Qedium:fork-entry begin -->

# lean4-wasm · Browser WebAssembly Runtime for Lean 4

Docs: [简体中文](wasm-foundry/README.md) | [English](wasm-foundry/README.en.md) · Browser IDE: [Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide)

[![DOI](https://img.shields.io/badge/DOI-10.5281%2Fzenodo.25445877-blue)](https://doi.org/10.5281/zenodo.25445877)

> An ABI-compatible WebAssembly soft fork of `leanprover/lean4` (`v4.36.0`) powering the browser Lean 4 compiler and LSP runtime in [Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide).

## Why a Soft Fork

- **Zero ecosystem fork cost**: Preserves ABI compatibility with upstream `leanprover/lean4` `v4.36.0` (pinning the official `githash` via `-DLEAN_GITHASH_OVERRIDE`, guarded by static `LEAN_EXPORT` ABI diffing and dual independent checkers `leanchecker` + Rust `nanoda_bin`) to reuse official 64-bit `.olean` artifacts and full **Mathlib 4**.
- **Minimal upstream merge surface**: Keeps only **5 lightweight native patches** under root `src/`. All WebAssembly packaging, differential consistency gates, and mirror publishing live in [`wasm-foundry/`](wasm-foundry/README.en.md).

## Native Patches on `v4.36.0` (5 Patches in 3 Groups)

1. **Emscripten static compatibility (1 patch)**: Adds browser/Wasm compilation and static-linking primitives.
2. **`MEMORY64`, 64 MB thread stack, `LEAN_GITHASH_OVERRIDE`, and structured diagnostics (1 patch)**: Enables 64-bit linear memory (up to 8 GiB) with large thread stacks, pins the official `githash`, and routes exceptions via `[LEAN_WASM_ERR]` on `stderr` to keep JSON-RPC `stdout` clean.
3. **Explicit heap work stacks (3 patches)**: Moves deep recursion hotspots and the `#eval` interpreter frame stack to explicit heap work stacks in `src/kernel/replace_fn.cpp`, `src/Lean/Meta/WHNF.lean`, `src/Lean/Meta/Tactic/Simp/Main.lean`, and `src/library/ir_interpreter.cpp` to prevent stack overflows in browser Dedicated Workers (~1 MB native stack). Intentional semantic boundaries are recorded in [`DIVERGENCES.en.md`](wasm-foundry/docs/DIVERGENCES.en.md).

## `wasm32` vs `wasm64` Artifacts

| Dimension | `wasm32` (Production Default) | `wasm64` (Experimental · Full Mathlib) |
| --- | --- | --- |
| **Role & Status** | Default production runtime | Separate build chain targeting full Mathlib 4 |
| **Memory & Architecture** | 32-bit linear memory (4 GiB limit), `-DLEAN_WASM64=OFF` | 64-bit `MEMORY64=1` (8 GiB limit) + pthreads + `USE_GMP=ON` |
| **Ecosystem Coverage** | `Init`, `Std`, `Batteries`, `InitReal`, `Teaching Tactics`, `Aesop`, `Plausible` (last 4 on-demand) | Official 64-bit `.olean` & full Mathlib 4 (10,035 modules / 130 shards) |
| **Runtime Manifest** | [`wasm-foundry/config/lean4-runtime.json`](wasm-foundry/config/lean4-runtime.json) | [`wasm-foundry/config/lean4-wasm64-runtime.json`](wasm-foundry/config/lean4-wasm64-runtime.json) |
| **Build Workflow** | [`.github/workflows/runtime-wasm32.yml`](.github/workflows/runtime-wasm32.yml) | [`.github/workflows/spike-wasm64.yml`](.github/workflows/spike-wasm64.yml) |

## Quick Links & Issue Triage

- **Build & foundry docs**: [`wasm-foundry/README.en.md`](wasm-foundry/README.en.md) (English) · [`wasm-foundry/README.md`](wasm-foundry/README.md) (简体中文) · [`wasm-foundry/docs/README.en.md`](wasm-foundry/docs/README.en.md) (full index)
- **Intentional divergences**: [`wasm-foundry/docs/DIVERGENCES.en.md`](wasm-foundry/docs/DIVERGENCES.en.md) (English) · [`wasm-foundry/docs/DIVERGENCES.md`](wasm-foundry/docs/DIVERGENCES.md) (简体中文)
- **WASM runtime / LSP / build-chain bugs**: Open an issue in [Qedium/lean4-wasm Issues](https://github.com/Qedium/lean4-wasm/issues).
- **Browser IDE / lesson bugs**: Open an issue in [Qedium/lean-init-ide Issues](https://github.com/Qedium/lean-init-ide/issues).
- **Community discussions**: Use [Qedium/lean-init-ide Discussions](https://github.com/Qedium/lean-init-ide/discussions) (Roadmap [#74](https://github.com/Qedium/lean-init-ide/discussions/74) · Localization [#154](https://github.com/Qedium/lean-init-ide/discussions/154) · Pedagogy [#155](https://github.com/Qedium/lean-init-ide/discussions/155)).

> Below this block is the unmodified upstream [`leanprover/lean4`](https://github.com/leanprover/lean4) README (describing upstream native Lean 4, not this WebAssembly fork).

<!-- Qedium:fork-entry end -->

This is the repository for **Lean 4**.

# About

- [Quickstart](https://lean-lang.org/install/)
- [Homepage](https://lean-lang.org)
- [Theorem Proving Tutorial](https://lean-lang.org/theorem_proving_in_lean4/)
- [Functional Programming in Lean](https://lean-lang.org/functional_programming_in_lean/)
- [Documentation Overview](https://lean-lang.org/learn/)
- [Language Reference](https://lean-lang.org/doc/reference/latest/)
- [Release notes](RELEASES.md) starting at v4.0.0-m3
- [Examples](https://lean-lang.org/examples/)
- [External Contribution Guidelines](CONTRIBUTING.md)

# Installation

See [Install Lean](https://lean-lang.org/install/).

# Contributing

Please read our [Contribution Guidelines](CONTRIBUTING.md) first.

# Building from Source

See [Building Lean](doc/make/index.md).
