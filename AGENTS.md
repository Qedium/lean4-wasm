# AGENTS.md · `Qedium/lean4-wasm` 仓库导航与硬约束

面向在本仓库工作的 AI Agent 与协作者。**本仓库是 `leanprover/lean4`（v4.36.0）面向 WebAssembly（`wasm32` / 实验性 `wasm64`）的软 Fork 与浏览器运行时构建链。**

- 上游 Lean C++ 编译与测试原语仍可参考 [.claude/CLAUDE.md](.claude/CLAUDE.md)。
- 浏览器应用、课程与 Monaco/LSP 前端在独立仓库 [Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide)；本仓只负责编译器运行时、扩展包打包、5 层行为一致性门禁与运行时清单输出。

---

## 1. 仓库地形与默认验证

| 区域 | 职责与核心路径 | 默认验证命令（在 `wasm-foundry/` 下执行） |
| --- | --- | --- |
| **软 Fork 内核与堆栈改造** | 仓根 `src/`（如 `src/kernel/replace_fn.cpp`、`src/Lean/Meta/WHNF.lean`、`src/Lean/Meta/Tactic/Simp/Main.lean`） | `pnpm run check:abi`、CI `CPP Gate` 与 `Consistency · 5-Layer Gate` |
| **打包、清单与发布工具链** | `wasm-foundry/scripts/*.ts` / `*.mjs`、`wasm-foundry/config/*.json` | `pnpm run format:check && pnpm run lint && pnpm run typecheck` |
| **文档与契约不变量** | `wasm-foundry/docs/*.md`（强制中英双语配对） | `pnpm run verify:manifest && pnpm run verify:docs && pnpm run verify:narrative` |
| **单元测试与覆盖率** | `wasm-foundry/scripts/**/*.test.*` | `pnpm run test:coverage` |

---

## 2. 不可退让的物理与工程红线

1. **包管理唯一用 `pnpm`（Node >= 24）**：所有工具链操作在 `wasm-foundry/` 下使用 `pnpm`，严禁 `npm` / `npx` / `yarn` 污染锁文件。
2. **默认分支与构建隔离**：默认主干为 `main`，绝不直接向 `main` 或 `master` 强推或跳过 PR；`wasm32` 与 `wasm64` 各自独立打包验证，禁止混用产物或未经确认修改无关目标架构。
3. **完整保留 6 类编译器产物（严禁剔除 `.olean.private`）**：打包与索引统计必须完整保留 `.olean`、`.olean.server`、`.olean.private`、`.ilean`、`.ir`、`.ir.sig`；缺失 `.olean.private` 或 `.ir` 会导致 `initFn` / `unknown declaration` 与编译加载失败。
4. **跨仓契约最小耦合**：两仓只通过版本化清单（`config/lean4-runtime.json`、`config/lean4-wasm64-runtime.json`）集成，见 [CONTRACT-SYNC](wasm-foundry/docs/CONTRACT-SYNC.md)；严禁在构建/发布脚本中硬编码绕过契约的跨仓胶水。
5. **双语文档同步**：`wasm-foundry/docs/` 下任何中文 `.md` 必须配对 `.en.md` 且首行互链同步（由 `verify:docs` 强制拦截），严禁残留旧组织名或过时声明（由 `verify:narrative` 强制拦截）。
6. **C++ 显式栈（Heap-Stack）内存安全红线**：改造 `src/` 中递归为堆上显式工作栈时必须遵守：
   - **禁止帧内裸持 `lean_object*`**：显式栈 `Frame` 与帧内状态严禁裸持 `lean_object*` 并散落手写 `lean_inc`/`lean_dec`，必须使用 RAII 封装或明确的所有权/异常展开守卫（如 `unwind_guard`）。
   - **强制索引访问帧**：所有帧访问一律按 `size_t` 索引进行，严禁跨 `push_back` / `emplace_back` / 容器扩容持有 `Frame*` 或 `Frame&`。
   - **硬深度与容量上限**：所有显式栈与延迟引用计数队列必须设置硬深度/容量上限（如 `c_max_eval_frames`、`c_max_pending_ref_ops`），越界时受控报错，防止线性内存无界增长。
7. **门禁防篡改红线（Anti-Tamper）**：普通 PR 严禁擅自修改 `.github/workflows/**`、`AGENTS.md`、`.trae/hooks.json`、`wasm-foundry/vitest.config.ts`、`wasm-foundry/eslint.config.*`、原生/C++/文档校验脚本；确需升级门禁时，PR 必须由维护者打上 `allow-gate-edit` 标签。
8. **云端沙箱内存红线（轻活 vs 重活）**：云端 Trae 容器通常仅有约 **3.8 GB RAM**，严禁在沙箱本地执行 `wasm-opt` 处理大型 `lean*.wasm`、全量 Emscripten 编译/链接、全量 `.olean` 重编或全量 Clang ASan/UBSan 内核构建；重活一律 `git push` 交给 GitHub Actions runner 执行（详见第 3 节）。

---

## 3. 云端沙箱内存边界（轻活 vs 重活）

云端 Trae 沙箱（~3.8 GB RAM）曾因在本地对 119 MiB `lean-lsp.wasm` 运行 `wasm-opt -O3` 直接触发容器 OOM 失联。为避免容器崩死，严格区分以下两类工作：

| 分类 | 典型操作 | 执行策略 |
| --- | --- | --- |
| **重活（严禁沙箱本地执行）** | 1. 对 100+ MiB 的 `lean*.wasm` 执行 `wasm-opt`（峰值内存 6–10 GB，必 OOM；本地桌面端由 Hook 拦截，云端靠本规则自律）<br>2. 全量 Emscripten 编译/链接 `lean.wasm` / `lean-lsp.wasm`（如 `emcmake`、`emcc`/`em++` 链接完整产物、直接执行 `link-wasm64-release.sh` / `link-wasm64-lsp.sh`）<br>3. 全量重编 `Init` / `Std` / `Batteries` / `Mathlib` `.olean`<br>4. 全量 Clang ASan/UBSan 构建整个 Lean 内核（如 `stage1` / `stage2` 全量构建） | **严禁在 3.8 GB 云端沙箱本地运行**；一律改完源码/脚本后 `git push` 交给 GitHub Actions runner 执行 |
| **轻活（可在沙箱本地安全执行）** | 1. `wasm-foundry/` 下的 `format:check`、`lint`、`typecheck`、`verify:manifest`、`verify:docs`、`verify:narrative`、`test:coverage`、`actionlint` 等 TypeScript/JS 工具链与单测<br>2. `shellcheck`、`bash -n` 等脚本静态检查<br>3. 仅涉及单文件或极小隔离夹具（如小型 `.lean` / C++ 隔离夹具）的轻量验证 | 可在云端沙箱本地安全运行 |

> **高内存本地工作站例外**：若本机具备充足内存且确需运行重型构建，必须在启动进程时显式设置环境变量 `TRAE_HOOK_ALLOW_HEAVY_LOCAL=1` 以放行本地桌面端的 `PreToolUse` 拦截（命令行内联 `VAR=1 cmd` 前缀无法绕过；Trae 云端容器默认不执行桌面端 Hook，仍严禁本地跑重活）。

---

## 4. 实验流程规范（Experiment SOP）

开展体积摸底、按需分桶、性能优化等探索性工作时，必须遵守以下轻量规范：

1. **分支命名区分**：
   - `exp/<topic>`：一次性探针 / 体积摸底 / 可行性验证分支（默认不直接合入主干，只产出数据与结论）。
   - `feat/<topic>` / `agent/<topic>`：目标通过 PR Squash-merge 合入 `main` 的实现分支。
2. **禁止新增自动触发重型编译的临时 Workflow**：
   - 严禁在 `.github/workflows/` 新建 `temp-*.yml` 后删除（会在 GitHub Actions 留下僵尸 workflow 条目），也严禁为实验分支开启 `on: push` 自动重编。
   - 重型实验统一挂载在现有工作流的 **`workflow_dispatch`**（指定实验分支 `ref` 手动触发），与 `concurrency` 对齐：**检查/实验可由新 run 取消旧 run（`cancel-in-progress: true`），`publish` / `schedule` / `modelscope` 严禁中途强杀（`cancel-in-progress: false`）**。
3. **生产隔离与产物留存**：
   - 实验验证阶段**严禁向生产 R2 / ModelScope 写入覆盖**；实验 CI 产物 `retention-days` 控制在 **3–7 天**。
4. **实验完结收口**：
   - 实验数据与结论（无论成功还是证伪，如“剔除 `.olean.private` 不可行”）需沉淀到对应 Issue 或文档；完结后 **7 天内清理远端 `exp/*` / `agent/*` 分支**。

---

## 5. PR 协作、4 车道并发与 Merge Queue 治理

- **主干合入与 Merge Queue 就绪**：从最新 `origin/main` 拉出 clean 分支，单一主题提交 PR，统一使用 **Squash and merge**（或通过 GitHub **Merge Queue** 自动排队合入），合并后自动删除源分支；**Agent 不得擅自代用户 merge PR**。核心门禁工作流（`.github/workflows/ci.yml`）已启用 `merge_group:` 触发，且 `concurrency.cancel-in-progress` 对 `merge_group` 恒为 `false`（禁止取消排队中的合入检验）；PR 专属步骤严格以 `if: github.event_name == 'pull_request'` 保护。
- **4 车道并行 Agent 协作（`lane:agent-1` .. `lane:agent-4`）**：多 Agent 并行推进时，每个任务独占一条逻辑车道标签（`lane:agent-1`、`lane:agent-2`、`lane:agent-3`、`lane:agent-4`）与独立 `git worktree` / 分支，避免跨车道文件踩踏与 CI 队列相互取消；同一车道内保持单一主题 PR。Trae 云端连续领单开工前必读 [TRAE-CLOUD-AGENT](wasm-foundry/docs/TRAE-CLOUD-AGENT.md)（默认按 GOV-01 §7 连续领单至队列清空，严禁新建 `TODO.md`，云端不执行本地桌面端 Hook，以文档自律与 CI 兜底为准）。
- **PR 描述防摆设与 `human:fast-track` 豁免**：提 PR 前必须如实填写双语「变更摘要」（中文折叠块置顶 + 英文 `## Summary`）并按实际执行情况勾选「验证方式」复选框 `[x]`（由 `pr-governance.yml` 调用 `Qedium/.github` 共享 `pr-governance` Action 自动拦截）。对于维护者发起的紧急/低摩擦人工小修，打上 **`human:fast-track`** 标签可干净豁免严格双语与复选框格式校验（不影响安全与单测门禁）。
- **零 LLM 结构化 PR Diff 机器人与评审标签（`review:*` / `impact:*`）**：每个 PR 自动运行两阶段最小 TCB 工作流（只读 `pr-diff-summary.yml` 产出 L1/L2/L3 报告产物 + 零 checkout `workflow_run` `pr-diff-comment.yml` 幂等更新 `<!-- qedium-pr-diff-summary -->` 置顶评论并同步受控标签）：
  - `review:fast`（纯文档/测试或小范围低风险改动）、`review:standard`（常规 `wasm-foundry` 工具链改动）、`review:deep`（触及 L2 运行时/TCB 边界、大体积变更或测试断言净减少，需深度审阅）。
  - `impact:runtime`（触及 `src/**`、`stage0/**`、`CMakeLists.txt`、`CMakePresets.json`、`flake.nix`、`lean-toolchain`）、`impact:tcb`（触及 `.github/workflows/**`、`.github/actions/**`、`.github/ci-routes.json`、`wasm-foundry/scripts/ci/**`）。
- **显式 Fail-Closed CI 路由清单**：`.github/ci-routes.json`（schema `qedium-ci-routes-v1`）与 `wasm-foundry/scripts/ci/ci-router.ts` 定义 `foundry_static`、`foundry_test`、`cpp_wasm`、`docs_only` 车道；`push` / `merge_group` / `workflow_dispatch`、命中 `always_full_paths`、未知顶层路径或缺失 diff 边界时严格 fail-closed 回退全量执行。
- **唯一进度真相源（严禁根目录 `TODO.md`）**：不再在仓库根目录创建或提交临时 `TODO.md`（本地桌面端由 Hook 自动拦截，云端靠自律与 CI 兜底）。任务拆解与 `- [ ]` 进度看板一律维护在 **GitHub Issue / Discussion**；每个 PR 必须关联 `Part of #<id>` 或 `Closes #<id>`。阶段性推进时，**直接在 commit message 写入 `Check: #<Issue号> <关键词1>, <关键词2>`（或 `Done: <关键词>` 配合 `Refs: #<Issue号>`）**，push 后由 `.github/workflows/sync-issue-checklist.yml` 自动把对应 `- [ ]` 勾选为 `- [x]` 并附 commit 短 SHA（无需依赖 `gh` CLI；PR 描述仍正常勾选 `[x]`）。
- 交付前必须在 `wasm-foundry/` 实际运行静态检查与测试门禁（`format:check`、`lint`、`typecheck`、`verify:manifest`、`verify:docs`、`verify:narrative`、`verify:upstream`、`test:coverage`）并如实报告结果。
- **Windows PowerShell 5.1 编码与转义避坑**：
  1. 严禁用 PowerShell 重定向（`>` / `Out-File` / `Set-Content`）写入含中文或 UTF-8 的文档/脚本（默认 CP936/BOM 极易乱码），一律使用文件编辑工具或 `node` 显式 `utf8` 写入；
  2. 输出含中文前先切换 UTF-8：`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`；
  3. 复杂引号、多行字符串或 JSON 解析（如 `gh api --jq`、JSON 传参）避免硬拼 Bash 风格引号，改用 `ConvertFrom-Json`、单引号 here-string（`@'...'@`）或独立 `.mjs` 脚本执行。

---

## 6. Doc Tavern v5.0（组织通用内核 + Qedium 领域专家包 `D1`–`D6`）

本仓直接挂载 Qedium 组织级 **Doc Tavern v5.0** 对抗式评审控制面，**禁止在本仓复制角色提示词文件**（所有通用角色 `00`–`12` 与 Qedium 领域专家 `D1`–`D6` 均以组织唯一真相源为准）：

- **组织指针与领域专家包**：[Qedium/.github/governance/doc-tavern/README.md](https://github.com/Qedium/.github/blob/main/governance/doc-tavern/README.md) · 领域专家包见 [tavern-experts.md](https://github.com/Qedium/.github/blob/main/.github/tavern-experts.md)（`D1`–`D6`）。
- **`lean4-wasm` 关联领域专家**：在通用内核 `00` Dispatch Router、`07` Fact-Checker 与 `12` 联合议会之上，重点协同 **`D5` Cross-Repo Wasm Artifact & Mirror Pipeline Auditor**（涵盖 Lean/Emscripten 工具链锁定、含 `.olean.private` / `.ir` 等 6 类产物的 `.olean` 分片策略、SHA-256 清单契约 `lean4-runtime.json` / `lean4-wasm64-runtime.json`、`cacheKey` 失效与双端镜像一致性）及 **`D2` Web Worker, LSP & Browser Storage State-Machine Auditor**。
- **本地仓库归档**：每轮对抗式评审的裁决与夜间接力台账统一归档至 `Qedium/lean-init-ide` 的 [`docs/governance/doc-tavern/INDEX.md`](https://github.com/Qedium/lean-init-ide/blob/main/docs/governance/doc-tavern/INDEX.md)，**严禁再向 GitHub Discussions 发布机器日志或酒馆帖**。
