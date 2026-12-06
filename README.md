<!-- Qedium:fork-entry begin · 同步上游时保留本区块，冲突只需整体接受 -->
> **本仓是 `leanprover/lean4` 的 WebAssembly 软 Fork，为浏览器 IDE [Lean Init IDE](https://github.com/Qedium/lean-init-ide) 提供编译成 WebAssembly 的 Lean 运行时。**
>
> **协作分流**：WASM 运行时、LSP Worker、内存与构建链问题请提在本仓 [Issues](https://github.com/Qedium/lean4-wasm/issues)，
> 并选「WASM 运行时 / LSP」或「构建链 / CI」模板；可复现的前端 IDE / 课程代码缺陷请提在
> [Qedium/lean-init-ide Issues](https://github.com/Qedium/lean-init-ide/issues)；
> 开放讨论、排期路线图（[#74](https://github.com/Qedium/lean-init-ide/discussions/74)）、多语言翻译认领（[#154](https://github.com/Qedium/lean-init-ide/discussions/154)）与课程教学法反馈（[#155](https://github.com/Qedium/lean-init-ide/discussions/155)）统一在 [Qedium/lean-init-ide Discussions](https://github.com/Qedium/lean-init-ide/discussions) 进行。
> 本 Fork 自己的构建、差分门禁与资产发布工具链说明在 [`wasm-foundry/README.md`](wasm-foundry/README.md)。
>
> **Triage**: WASM runtime, LSP worker, memory and build-chain issues belong in this repository's
> [Issues](https://github.com/Qedium/lean4-wasm/issues) using the "WASM runtime / LSP" or "Build chain / CI"
> template; reproducible frontend IDE and lesson bugs belong in
> [`lean-init-ide` Issues](https://github.com/Qedium/lean-init-ide/issues). Open discussions,
> roadmap ([Discussion #74](https://github.com/Qedium/lean-init-ide/discussions/74)),
> community i18n ([Discussion #154](https://github.com/Qedium/lean-init-ide/discussions/154)), and
> lesson pedagogy review ([Discussion #155](https://github.com/Qedium/lean-init-ide/discussions/155)) live in
> [Qedium/lean-init-ide Discussions](https://github.com/Qedium/lean-init-ide/discussions). **Everything below this block is the
> upstream [`leanprover/lean4`](https://github.com/leanprover/lean4) README** and describes upstream Lean, not this
> fork; fork-specific build and publish docs live in [`wasm-foundry/`](wasm-foundry/README.md).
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
