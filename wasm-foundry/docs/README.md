<h3>简体中文 | <a href="README.en.md">English</a></h3>

# `wasm-foundry` 文档索引

本目录维护 `Qedium/lean4-wasm` 软 Fork 与 WebAssembly 工具链的架构决策、有意差异登记簿、跨仓契约同步规范及关键实验归档。所有文档均为中英双语配对，受 `pnpm run verify:docs` 与 `pnpm run verify:narrative` 自动校验。

## 现行核心文档

| 文档 | 职责与适用场景 |
| --- | --- |
| [DECISIONS.md](DECISIONS.md) | 架构决策记录（ADR）：wasm32 软 Fork 直编、wasm64 路线、产物布局与门禁策略 |
| [WASM64-SPIKE.md](WASM64-SPIKE.md) | wasm64（Memory64 + pthreads）构建链、5 层行为一致性门禁、LSP 与升级 SOP |
| [DIVERGENCES.md](DIVERGENCES.md) | 软 Fork 有意行为差异登记簿（`DIV-ID` 与 `scripts/lib/divergences.ts` 双向强制一致） |
| [CONTRACT-SYNC.md](CONTRACT-SYNC.md) | 与主应用仓 `Qedium/lean-init-ide` 的运行时清单契约同步与发布校验流程 |
| [MUTUAL-TAILCALL-TRAMPOLINE.md](MUTUAL-TAILCALL-TRAMPOLINE.md) | 解释器互尾调用 trampoline 与显式工作栈改造设计 |
| [ON-DEMAND.md](ON-DEMAND.md) | 全量 Mathlib 按需加载分块规划、核心战术闭包摸底与浏览器端加载器设计 |
| [MATHLIB-PUBLISH.md](MATHLIB-PUBLISH.md) | Mathlib 扩展包发布至 Cloudflare R2 与魔搭镜像的操作指南（含 `gh` CLI 与网页端审批流程） |

## 历史实验归档

| 文档 | 说明 |
| --- | --- |
| [archive/WASM32-STACK-SPIKE.md](archive/WASM32-STACK-SPIKE.md) | wasm32 栈深度与早期浏览器适配实验记录 |
| [archive/WASM64-SPIKE-EXPERIMENTS.md](archive/WASM64-SPIKE-EXPERIMENTS.md) | wasm64 早期递归深度、`return_call` 与 WHNF 尾调用探针实验记录 |

## 相关入口

- 工具链总览：[../README.md](../README.md)
- Agent 协作约束：[../AGENTS.md](../AGENTS.md)
- 组织治理与协作规范：[Qedium/.github](https://github.com/Qedium/.github)
