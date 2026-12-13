<h3>简体中文 | <a href="CONTRACT-SYNC.en.md">English</a></h3>

**何时读我**：需要把 wasm32 / wasm64 产物版本同步到主应用仓，或评估跨仓自动 PR 的权限与安全边界时。
**单一事实来源**：运行时契约是 `../config/lean4-runtime.json` 与 `../config/lean4-wasm64-runtime.json`；发布流程见 [WASM64-SPIKE.md](WASM64-SPIKE.md)。
**维护边界**：本文描述幂等清单同步脚本与可选自动同步机制，不改变 `runtime-wasm32.yml` / `spike-wasm64.yml` 的核心构建与发布门禁。

# 跨仓契约同步（工具与设计方案）

## 现行幂等同步脚本（`pnpm run sync:manifest`）

`wasm-foundry/scripts/sync-runtime-manifest.ts` 用于在发版后把候选清单幂等合并到本仓 `wasm-foundry/config/*.json` 或主应用仓 `Qedium/lean-init-ide/config/*.json`：

- **默认保留目标仓独立维护的 `extensions` 条目**（例如主仓中的 `mathlib-full`），同 `id` 扩展按源清单原地更新，新增 `id` 顺序追加。
- **跨架构保护**：校验 `arch` 一致，防止把 `wasm32` 清单误写入 `wasm64` 清单。
- **完全幂等与漂移检测**：支持 `--dry-run` 预览与 `--check` 漂移检测（存在差异时非零退出）；内容一致时不改写文件。

常用命令示例（在 `wasm-foundry/` 目录下执行）：

```bash
# 1. 将 wasm64 发版产物清单合并到本仓（自动保留已有扩展，必要时用 --drop-extension 清理旧扩展）
pnpm run sync:manifest -- \
  --source /path/to/wasm64-runtime-manifest.json \
  --target config/lean4-wasm64-runtime.json

# 2. 同步到主应用仓 lean-init-ide（自动保留主仓的 mathlib-full）
pnpm run sync:manifest -- \
  --source config/lean4-wasm64-runtime.json \
  --target ../../lean-init-ide/config/lean4-wasm64-runtime.json

# 3. 同步 wasm32 清单到主应用仓（排除本仓本地资产 runner-worker.js）
pnpm run sync:manifest -- \
  --source config/lean4-runtime.json \
  --target ../../lean-init-ide/config/lean4-runtime.json \
  --exclude-local-assets
```

## 目标

在 5 层一致性门禁通过、产物已发布到 R2 / 魔搭 / Release 之后，把本仓 `config/` 下的两份运行时清单同步到
`Qedium/lean-init-ide`，并通过 PR 让主应用仓维护者复核。**不自动合并，不绕过主仓门禁。**

## 非目标

- 不在现有发布 job 里内联写跨仓逻辑，避免发布链因目标仓权限或 API 波动变红。
- 不修改主仓的 `cacheKey` 策略、R2 网关或资产分片逻辑。
- 不允许来自 fork PR 的运行触达跨仓 Token。

## 触发方式

1. **手动**：新增独立 `contract-sync.yml`，`workflow_dispatch` 输入 `manifest`（wasm32 / wasm64 / both）与 `dry_run`（默认 `true`）。
2. **发布后可选**：由发布者在产物确认后手动触发；如后续需要自动化，可由 `workflow_run` 监听
   `Runtime · Lean wasm32` / `Runtime · Lean wasm64 gate` 的成功事件，但仍保持独立 workflow。

## 权限与凭据（最小权限）

| 项 | 建议值 |
| --- | --- |
| 凭据形式 | GitHub App（推荐）或 fine-grained PAT |
| 作用域 | 仅 `Qedium/lean-init-ide` 单仓 |
| 权限 | `Contents: Read and write`、`Pull requests: Read and write` |
| Secret | 本仓 Actions Secret `CONTRACT_SYNC_TOKEN` |
| 禁止 | 组织级 admin、`workflows` 写权限、对 fork PR 暴露 secret、`pull_request_target` 执行不可信代码 |

Workflow 自身保持 `permissions: contents: read`，仅在调用目标仓 API 的步骤注入 `CONTRACT_SYNC_TOKEN`。

## 同步流程

1. 读取本仓 `wasm-foundry/config/*.json`，校验 `cacheKey`、`baseUrl` 与资产清单一致。
2. 通过 GitHub Contents API 读取目标仓 `config/` 同名文件，并使用 `sync:manifest` 幂等合并；内容一致则直接退出，不产生空提交。
3. 在目标仓创建 `bot/contract-<manifest>-<cacheKey>` 分支，仅更新对应清单文件。
4. 以固定标题模板提 PR 到 `main`，正文附本仓发布 run、5 层门禁结果与 `cacheKey` 变更。
5. 主仓维护者按正常流程复核、跑 CI、合并；同步端不自动合并、不强制推送。

## 防回归

- `dry_run` 默认开启，先输出计划 diff。
- 目标仓文件内容未变化时不建分支。
- 只允许白名单文件：两份 `config/*.json`。
- 失败显式非零退出，禁止 `continue-on-error`。
