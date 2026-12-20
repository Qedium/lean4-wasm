<!-- Qedium:fork-entry begin · 同步上游时保留本区块，冲突只需整体接受 -->

# lean4-wasm · Browser WebAssembly Runtime for Lean 4

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25445877.svg)](https://doi.org/10.5281/zenodo.25445877)

> **数学平权，零安装启动**：本仓库是 `leanprover/lean4`（`v4.36.0`）面向 WebAssembly 的 **ABI 兼容软 Fork**，为浏览器端定理证明 IDE [Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide) 提供可在浏览器中直接运行的 Lean 4 编译器与 LSP 运行时——打开网页即可书写并验证形式化数学证明，无需本地配置工具链。
>
> *An ABI-compatible WebAssembly soft fork of `leanprover/lean4` (`v4.36.0`) powering zero-install browser theorem proving in [Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide).*

## 为什么采用软 Fork（Why Soft Fork）

- **零分叉生态成本**：坚持与上游 `leanprover/lean4` v4.36.0 保持 **ABI 兼容**（通过 `-DLEAN_GITHASH_OVERRIDE` 锁定官方 `githash`，并由 `LEAN_EXPORT` 静态 ABI Diff 与双独立内核 `leanchecker` + Rust `nanoda_bin` 联合门禁担保），直接复用官方 64 位 `.olean` 生态与全量 **Mathlib 4**，而非维护一个孤立的方言分支。
- **最小化上游同步冲突**：仅在仓根 `src/` 保留 **5 个轻量原生补丁**，所有 WebAssembly 打包、差分一致性门禁与镜像发布工具链完全解耦在 [`wasm-foundry/`](wasm-foundry/README.md) 目录中。

## 核心原生改动摘要（5 Native Patches on `v4.36.0`）

1. **Emscripten 静态兼容**：补齐浏览器 / Wasm 编译与静态链接原语。
2. **`MEMORY64` + 64 MB 线程栈 + `LEAN_GITHASH_OVERRIDE` + 结构化诊断**：支持 64 位线性内存（8 GiB 上限）与大线程栈、锁定官方 `githash`，并将异常经 `[LEAN_WASM_ERR]` 输出至 `stderr` 以隔离 JSON-RPC `stdout`。
3. **显式堆工作栈（`src/kernel/replace_fn.cpp`、`src/Lean/Meta/WHNF.lean`、`src/Lean/Meta/Tactic/Simp/Main.lean`、`src/library/ir_interpreter.cpp`）**：以 3 组轻量补丁将热点深层递归与 `#eval` 解释器帧栈迁移至堆上显式工作栈，消除浏览器 Dedicated Worker ~1 MB 原生调用栈下的爆栈风险，所有有意语义边界登记在 [`DIVERGENCES.md`](wasm-foundry/docs/DIVERGENCES.md)。

## `wasm32` vs `wasm64` 产物对照

| 维度 | `wasm32`（生产默认） | `wasm64`（实验性 · 全量 Mathlib 路线） |
| --- | --- | --- |
| **定位与状态** | 主站默认生产运行时 | 独立构建链，按需承载全量 Mathlib 4 |
| **内存与架构** | 32-bit 线性内存（4 GiB 上限），`-DLEAN_WASM64=OFF` | 64-bit `MEMORY64=1`（8 GiB 上限）+ pthreads + `USE_GMP=ON` |
| **生态覆盖** | `Init` / `Std` / `Batteries` 与教学核心包 | 兼容官方 64 位 `.olean` 与全量 Mathlib 4（10,035 模块 / 130 分片） |
| **运行时清单** | [`wasm-foundry/config/lean4-runtime.json`](wasm-foundry/config/lean4-runtime.json) | [`wasm-foundry/config/lean4-wasm64-runtime.json`](wasm-foundry/config/lean4-wasm64-runtime.json) |
| **构建工作流** | [`.github/workflows/runtime-wasm32.yml`](.github/workflows/runtime-wasm32.yml) | [`.github/workflows/spike-wasm64.yml`](.github/workflows/spike-wasm64.yml) |

## 快速导航与协作分流（Quick Links & Triage）

- **工具链与构建文档**：[`wasm-foundry/README.md`](wasm-foundry/README.md)（简体中文） · [`wasm-foundry/README.en.md`](wasm-foundry/README.en.md)（English） · [`wasm-foundry/docs/README.md`](wasm-foundry/docs/README.md)（全量文档索引）
- **有意行为差异登记簿**：[`wasm-foundry/docs/DIVERGENCES.md`](wasm-foundry/docs/DIVERGENCES.md)（中文） · [`wasm-foundry/docs/DIVERGENCES.en.md`](wasm-foundry/docs/DIVERGENCES.en.md)（English）
- **WASM 运行时 / LSP / 构建链问题**：请提在本仓 [Issues](https://github.com/Qedium/lean4-wasm/issues)（选用「WASM 运行时 / LSP」或「构建链 / CI」模板）。
- **浏览器前端 IDE / 课程代码缺陷**：请提在 [Qedium/lean-init-ide Issues](https://github.com/Qedium/lean-init-ide/issues)。
- **开放讨论与社区协作**：统一在 [Qedium/lean-init-ide Discussions](https://github.com/Qedium/lean-init-ide/discussions) 进行（路线图 [#74](https://github.com/Qedium/lean-init-ide/discussions/74) · 多语言翻译 [#154](https://github.com/Qedium/lean-init-ide/discussions/154) · 教学法反馈 [#155](https://github.com/Qedium/lean-init-ide/discussions/155)）。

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
