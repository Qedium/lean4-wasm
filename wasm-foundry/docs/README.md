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
| [TRAE-CLOUD-AGENT.md](TRAE-CLOUD-AGENT.md) | Trae 云端 Agent 连续领单队列（GOV-01 §7）、3.8 GB 沙箱边界与本地轻门禁执行指南 |

## 现行工作流地图（`.github/workflows/`）

| 工作流 | 类别 | 核心职责 |
| --- | --- | --- |
| [ci.yml](../../.github/workflows/ci.yml) | 门禁 | `wasm-foundry` 静态检查（`actionlint`、依赖审计、格式/Lint/类型/清单/文档/叙事/上游锁定）与 Vitest 覆盖率（仅 `opened`/`synchronize`/`reopened`，避免打标并发取消） |
| [pr-governance.yml](../../.github/workflows/pr-governance.yml) | 门禁 | 零依赖秒级 PR 治理门禁（调用 `Qedium/.github` 共享 `pr-governance` Action），响应标签与正文变更 |
| [cpp-gate.yml](../../.github/workflows/cpp-gate.yml) | 门禁 | 软 Fork C++ 改动 ASan/UBSan 内存安全与 `clang-tidy` 门禁 |
| [native-consistency-gate.yml](../../.github/workflows/native-consistency-gate.yml) | 门禁 | 5 层行为一致性门禁原生侧与双独立内核复验 |
| [codeql.yml](../../.github/workflows/codeql.yml) | 安全 | CodeQL 静态安全分析 |
| [runtime-wasm32.yml](../../.github/workflows/runtime-wasm32.yml) | 发版 | wasm32 生产运行时构建（`.lean` 哈希缓存 + `finish`/`build-std`/`build-batteries` 并行拆分）与 R2/ModelScope/Release 发布 |
| [spike-wasm64.yml](../../.github/workflows/spike-wasm64.yml) | 发版/门禁 | wasm64 构建、5 层一致性门禁、`deep` 单次 release LSP 链接打包、`core-tactics` 扩展构建与发布 |
| [mathlib-full-pack.yml](../../.github/workflows/mathlib-full-pack.yml) | 扩展 | 全量 Mathlib 4（含 6 类产物与按需分块索引）打包 |
| [publish-mathlib-r2.yml](../../.github/workflows/publish-mathlib-r2.yml) | 发布 | 将 `mathlib-full` / `mathlib-core-tactics` 产物幂等发布至 R2 与魔搭镜像 |
| [mathlib-ondemand-plan.yml](../../.github/workflows/mathlib-ondemand-plan.yml) | 规划 | 仅基于 `.lean` 源码快速计算全量 Mathlib 依赖图与分块规划 |
| [modelscope.yml](../../.github/workflows/modelscope.yml) | 镜像运维 | 魔搭镜像独立校验、补传与旧版本目录清理（`--prune`） |
| [sync-issue-checklist.yml](../../.github/workflows/sync-issue-checklist.yml) | 协作 | 根据 commit message 的 `Check: #<id> <关键词>` 自动勾选 Issue 清单 |

> 已退役/收拢的历史工作流：`spike-mathlib-tactic-sizing.yml`（一次性摸底已完结，本地脚本仍保留在 `pnpm run measure:mathlib`）与 `mathlib-core-tactics-build.yml`（已收拢至 `spike-wasm64.yml` 的 `mode=core-tactics`）。

## 历史实验归档

| 文档 | 说明 |
| --- | --- |
| [archive/WASM32-STACK-SPIKE.md](archive/WASM32-STACK-SPIKE.md) | wasm32 栈深度与早期浏览器适配实验记录 |
| [archive/WASM64-SPIKE-EXPERIMENTS.md](archive/WASM64-SPIKE-EXPERIMENTS.md) | wasm64 早期递归深度、`return_call` 与 WHNF 尾调用探针实验记录 |
| [WASM-ENGINE-OPTIMIZATION.md](WASM-ENGINE-OPTIMIZATION.md) | V8 / Firefox / Safari 三端 Wasm 编译器悬崖实测与 `-O3` / `-O2` / ThinLTO 选型依据 |

## 相关入口

- 工具链总览：[../README.md](../README.md)
- Agent 协作约束：[../AGENTS.md](../AGENTS.md)
- 组织治理与协作规范：[Qedium/.github](https://github.com/Qedium/.github)
