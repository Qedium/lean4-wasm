<!-- Qedium:fork-entry begin · 同步上游时保留本区块，冲突只需整体接受 -->
> **本仓是 `leanprover/lean4` 的 WebAssembly 软 Fork，为浏览器 IDE [Lean Init IDE](https://github.com/Qedium/lean-init-ide) 提供编译成 WebAssembly 的 Lean 运行时。**
>
> **Issues 分流契约**：WASM 运行时、LSP Worker、内存模型与构建链相关问题提在本仓 Issues；
> 前端 IDE、课程内容与 i18n 翻译问题提到 [`Qedium/lean-init-ide`](https://github.com/Qedium/lean-init-ide/issues)。
> 本 Fork 自己的构建、差分门禁与资产发布工具链说明在 [`wasm-foundry/README.md`](wasm-foundry/README.md)。
>
> This fork hosts the WebAssembly runtime for **Lean Init IDE**. **Issue triage**: file WASM runtime,
> LSP worker, memory-model, and build-chain issues in this repository; file frontend IDE, curriculum,
> and i18n issues in [`Qedium/lean-init-ide`](https://github.com/Qedium/lean-init-ide/issues).
> **Everything below this block is the upstream [`leanprover/lean4`](https://github.com/leanprover/lean4)
> README** and describes upstream Lean, not this fork; fork-specific build and publish docs live in
> [`wasm-foundry/`](wasm-foundry/README.md).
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
