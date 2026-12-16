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
| **重活（严禁沙箱本地执行）** | 1. 对 100+ MiB 的 `lean*.wasm` 执行 `wasm-opt`（峰值内存 6–10 GB，必 OOM；`PreToolUse` Hook 已自动拦截）<br>2. 全量 Emscripten 编译/链接 `lean.wasm` / `lean-lsp.wasm`（如 `emcmake`、`emcc`/`em++` 链接完整产物、直接执行 `link-wasm64-release.sh` / `link-wasm64-lsp.sh`）<br>3. 全量重编 `Init` / `Std` / `Batteries` / `Mathlib` `.olean`<br>4. 全量 Clang ASan/UBSan 构建整个 Lean 内核（如 `stage1` / `stage2` 全量构建） | **严禁在 3.8 GB 云端沙箱本地运行**；一律改完源码/脚本后 `git push` 交给 GitHub Actions runner 执行 |
| **轻活（可在沙箱本地安全执行）** | 1. `wasm-foundry/` 下的 `format:check`、`lint`、`typecheck`、`verify:manifest`、`verify:docs`、`verify:narrative`、`test:coverage`、`actionlint` 等 TypeScript/JS 工具链与单测<br>2. `shellcheck`、`bash -n` 等脚本静态检查<br>3. 仅涉及单文件或极小隔离夹具（如小型 `.lean` / C++ 隔离夹具）的轻量验证 | 可在云端沙箱本地安全运行 |

> **高内存本地工作站例外**：若本机具备充足内存且确需运行重型构建，必须在启动进程时显式设置环境变量 `TRAE_HOOK_ALLOW_HEAVY_LOCAL=1` 以放行 `.trae/hooks.json` 的 `PreToolUse` 拦截（命令行内联 `VAR=1 cmd` 前缀无法绕过）。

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

## 5. PR 协作与执行边界

- 从最新 `origin/main` 拉出 clean 分支，单一主题提交 PR，统一使用 **Squash and merge**，合并后自动删除源分支；**Agent 不得擅自代用户 merge PR**。
- **PR 描述防摆设规范**：提 PR 前必须如实填写「变更摘要」（说明改了什么、为什么改、影响范围），并按实际执行情况勾选「验证方式」复选框 `[x]`（未执行项保持 `[ ]`，严禁留空、保留模板占位注释或全空复选框；CI 静态门禁 `check:pr-body` 自动拦截）。
- **唯一进度真相源（严禁根目录 `TODO.md`）**：不再在仓库根目录创建或提交临时 `TODO.md`（`PreToolUse` Hook 自动拦截）。任务拆解与 `- [ ]` 进度看板一律维护在 **GitHub Issue / Discussion**；每个 PR 必须关联 `Part of #<id>` 或 `Closes #<id>`。阶段性推进时，**直接在 commit message 写入 `Check: #<Issue号> <关键词1>, <关键词2>`（或 `Done: <关键词>` 配合 `Refs: #<Issue号>`）**，push 后由 `.github/workflows/sync-issue-checklist.yml` 自动把对应 `- [ ]` 勾选为 `- [x]` 并附 commit 短 SHA（无需依赖 `gh` CLI；PR 描述仍正常勾选 `[x]`）。
- 交付前必须在 `wasm-foundry/` 实际运行静态检查与测试门禁（`format:check`、`lint`、`typecheck`、`verify:manifest`、`verify:docs`、`verify:narrative`、`test:coverage`）并如实报告结果。
- **Windows PowerShell 5.1 编码与转义避坑**：
  1. 严禁用 PowerShell 重定向（`>` / `Out-File` / `Set-Content`）写入含中文或 UTF-8 的文档/脚本（默认 CP936/BOM 极易乱码），一律使用文件编辑工具或 `node` 显式 `utf8` 写入；
  2. 输出含中文前先切换 UTF-8：`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`；
  3. 复杂引号、多行字符串或 JSON 解析（如 `gh api --jq`、JSON 传参）避免硬拼 Bash 风格引号，改用 `ConvertFrom-Json`、单引号 here-string（`@'...'@`）或独立 `.mjs` 脚本执行。

---

## 6. Doc Tavern v3（组织共用圆桌 + `lean4-wasm` 专属小圆桌）

本仓直接挂载 Qedium 组织级 **Doc Tavern v3** 对抗式评审控制面，**禁止在本仓复制底座角色提示词文件**（所有共用角色、动态路由与「无数据不发言」预检规程均以组织唯一真相源为准）：

- **组织底座与插件规范**：[Qedium/.github/governance/doc-tavern](https://github.com/Qedium/.github/tree/main/governance/doc-tavern) · 领域插件挂载清单见 [DOMAIN_PLUGINS.md](https://github.com/Qedium/.github/blob/main/governance/doc-tavern/DOMAIN_PLUGINS.md)。
- **`lean4-wasm` 专属小圆桌（Domain Plugins）**：在组织底座 `00` Dispatch Router 与 `07` Evidence Fact-Checker 之上，按需挂载以下 2 名领域评审员：
  1. **Wasm / Memory64 Compiler Veteran**：聚焦 `-O3` / 8 GiB `MEMORY64` 线性内存边界、线程栈上限、Emscripten 编译/链接参数及软 Fork ABI 兼容风险。
  2. **Artifact Chunking & Manifest Gatekeeper**：聚焦 `.olean`（含 `.olean.private` / `.ir` 等 6 类产物）分片策略、SHA-256 清单契约（`lean4-runtime.json` / `lean4-wasm64-runtime.json`）及跨仓向后兼容性。
- **公开只读评审归档**：每轮对抗式评审的链式思考与裁决纪要统一归档至组织公开只读讨论区 [Qedium/lean-init-ide · doc-tavern-文档酒馆](https://github.com/Qedium/lean-init-ide/discussions/categories/doc-tavern-文档酒馆)。
