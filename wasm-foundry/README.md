<h3>简体中文 | <a href="README.en.md">English</a></h3>

# lean4-wasm (`wasm-foundry`)

面向浏览器端 Lean IDE（[Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide)）的 **`leanprover/lean4` ABI 兼容软 Fork 与 WebAssembly 构建铸造厂**——把完整的 Lean 4 编译器、LSP 运行时与 Mathlib 4 生态以零安装方式带入浏览器。

## 架构分层

本仓库采用**双层解耦设计**，将上游源码改动与 WebAssembly 工程工具链严格隔离：

- **仓根 `src/`（ABI 兼容软 Fork）**：基于 `leanprover/lean4` `v4.36.0`（`611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9`）保留 5 个原生 Commit，涵盖 Emscripten 静态兼容、`MEMORY64` + 64 MB 线程栈 + `LEAN_GITHASH_OVERRIDE` + 结构化诊断，以及 `replace_fn` / `whnfCoreStep` / `simpLoopStep` / `ir_interpreter` 堆上显式工作栈改造。
- **`wasm-foundry/`（解耦构建与发布铸造厂）**：承接所有构建脚本、差分一致性门禁、扩展包打包与镜像发布逻辑，不污染上游构建树。
- **`Qedium/lean-init-ide`（独立主应用仓）**：仅负责前端编辑器、课程与边缘网关；两仓只通过版本化清单 `config/lean4-runtime.json` 与 `config/lean4-wasm64-runtime.json` 契约交接。

| 子系统 | 核心路径与职责 |
| --- | --- |
| **wasm32 生产构建与扩展发布** | [runtime-wasm32.yml](../.github/workflows/runtime-wasm32.yml)、`scripts/patch-wasm32.sh`、`scripts/package-runtime-*.mjs`、`scripts/upload-assets.mjs`、`scripts/upload-modelscope.mjs`、`scripts/assets/runner-worker.js` |
| **wasm64 构建链与 5 层一致性门禁** | [spike-wasm64.yml](../.github/workflows/spike-wasm64.yml)、[native-consistency-gate.yml](../.github/workflows/native-consistency-gate.yml)、`scripts/pin-lean.ts`、`scripts/wasm64-patch-equivalence.ts`、`scripts/ci/check-abi-diff.ts`、`scripts/ci/verify-dual-checkers.ts`、`scripts/ci/plan-verification.ts`、`scripts/package-wasm64-*.ts`、`npm/` |
| **C/C++ 门禁与递归深度探针** | [cpp-gate.yml](../.github/workflows/cpp-gate.yml)、`scripts/check-cpp.sh`、`scripts/depth-probe/` |
| **Mathlib 教学战术包与按需加载** | `scripts/ci/mathlib-core-tactics.ts`、`scripts/ci/measure-mathlib-tactics.ts`、`scripts/mathlib-on-demand.ts`、`scripts/assets/mathlib-loader.mjs`、[mathlib-ondemand-plan.yml](../.github/workflows/mathlib-ondemand-plan.yml) |

## 构建流水线与 5 层一致性门禁

所有软 Fork 改动必须通过多轨构建与 **5 层行为一致性门禁 + 双独立数学检验器** 后，才可产出版本化运行时清单并发布至边缘镜像：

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
    L5["L5: Intentional Divergences Registry (DIVERGENCES.md)"]
    L1 --> L2 --> L3 --> L4 --> L5
  end

  GATE --> G5
  W32 --> MANIFEST["Versioned Contracts (config/lean4-*.json)"]
  W64 --> MANIFEST
  L5 --> MANIFEST
  MANIFEST --> CDN["Cloudflare R2 & ModelScope -> Qedium/lean-init-ide"]
```

## 产物契约与发布配置

- **版本化清单契约**：[`config/lean4-runtime.json`](config/lean4-runtime.json)（`wasm32`）与 [`config/lean4-wasm64-runtime.json`](config/lean4-wasm64-runtime.json)（`wasm64`），由 `pnpm run verify:manifest` 强制校验资产完整性与 `cacheKey`。
- **完整保留 6 类编译器产物**：所有打包与索引统计必须完整保留 `.olean`、`.olean.server`、`.olean.private`、`.ilean`、`.ir`、`.ir.sig`，严禁裁剪 `.olean.private` 或 `.ir`。
- **发布所需的 GitHub Actions Secrets**：`R2_ENDPOINT`、`R2_BUCKET`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`MODELSCOPE_TOKEN`（可选 `NPM_TOKEN`）。

## 本地常用命令

在 `wasm-foundry/` 目录下执行（需要 Node >= 24 与 pnpm 12）：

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

> 重型 C++ / Emscripten / `wasm-opt` / 全量 `.olean` 编译任务由 GitHub Actions runner 承担；协作者与自动化 Agent 的完整执行边界见仓根 `AGENTS.md`。

## 核心文档索引

所有文档均强制中英双语配对，由 `pnpm run verify:docs` 与 `pnpm run verify:narrative` 自动校验：

| 文档 | 主题与内容 |
| --- | --- |
| [docs/README.md](docs/README.md) | `wasm-foundry` 完整文档索引与历史实验归档 |
| [docs/DECISIONS.md](docs/DECISIONS.md) | 架构决策记录（ADR）：wasm32 软 Fork 直编、wasm64 同源构建、5 层一致性门禁 |
| [docs/WASM64-SPIKE.md](docs/WASM64-SPIKE.md) | `wasm64`（Memory64 + pthreads）构建链、LSP 机制、增量验证分层与升级 SOP |
| [docs/DIVERGENCES.md](docs/DIVERGENCES.md) | 软 Fork 有意行为差异登记簿（与 `scripts/lib/divergences.ts` 双向同步） |
| [docs/CONTRACT-SYNC.md](docs/CONTRACT-SYNC.md) | 与主应用仓 `Qedium/lean-init-ide` 的跨仓契约同步方案 |
| [docs/MUTUAL-TAILCALL-TRAMPOLINE.md](docs/MUTUAL-TAILCALL-TRAMPOLINE.md) | 解释器互尾调用 trampoline 与显式堆工作栈设计 |
| [docs/ON-DEMAND.md](docs/ON-DEMAND.md) | 全量 Mathlib 4 按需加载分块规划与浏览器端加载器设计 |
| [docs/MATHLIB-PUBLISH.md](docs/MATHLIB-PUBLISH.md) | Mathlib 扩展包发布至 Cloudflare R2 与魔搭镜像的操作指南 |
