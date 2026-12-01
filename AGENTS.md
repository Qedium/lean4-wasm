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
2. **默认分支与构建隔离**：默认主干为 `wasm64-v4.36.0`，绝不直接向 `wasm64-v4.36.0` 或 `master` 强推或跳过 PR；`wasm32` 与 `wasm64` 各自独立打包验证，禁止混用产物或未经确认修改无关目标架构。
3. **完整保留 6 类编译器产物（严禁剔除 `.olean.private`）**：打包与索引统计必须完整保留 `.olean`、`.olean.server`、`.olean.private`、`.ilean`、`.ir`、`.ir.sig`；缺失 `.olean.private` 或 `.ir` 会导致 `initFn` / `unknown declaration` 与编译加载失败。
4. **跨仓契约最小耦合**：两仓只通过版本化清单（`config/lean4-runtime.json`、`config/lean4-wasm64-runtime.json`）集成，见 [CONTRACT-SYNC](wasm-foundry/docs/CONTRACT-SYNC.md)；严禁在构建/发布脚本中硬编码绕过契约的跨仓胶水。
5. **双语文档同步**：`wasm-foundry/docs/` 下任何中文 `.md` 必须配对 `.en.md` 且首行互链同步（由 `verify:docs` 强制拦截），严禁残留旧组织名或过时声明（由 `verify:narrative` 强制拦截）。
6. **C++ 显式栈（Heap-Stack）内存安全红线**：改造 `src/` 中递归为堆上显式工作栈时必须遵守：
   - **禁止帧内裸持 `lean_object*`**：显式栈 `Frame` 与帧内状态严禁裸持 `lean_object*` 并散落手写 `lean_inc`/`lean_dec`，必须使用 RAII 封装或明确的所有权/异常展开守卫（如 `unwind_guard`）。
   - **强制索引访问帧**：所有帧访问一律按 `size_t` 索引进行，严禁跨 `push_back` / `emplace_back` / 容器扩容持有 `Frame*` 或 `Frame&`。
   - **硬深度与容量上限**：所有显式栈与延迟引用计数队列必须设置硬深度/容量上限（如 `c_max_eval_frames`、`c_max_pending_ref_ops`），越界时受控报错，防止线性内存无界增长。
7. **门禁防篡改红线（Anti-Tamper）**：普通 PR 严禁擅自修改 `.github/workflows/**`、`AGENTS.md`、`.trae/hooks.json`、`wasm-foundry/vitest.config.ts`、`wasm-foundry/eslint.config.*`、原生/C++/文档校验脚本；确需升级门禁时，PR 必须由维护者打上 `allow-gate-edit` 标签。

---

## 3. 实验流程规范（Experiment SOP）

开展体积摸底、按需分桶、性能优化等探索性工作时，必须遵守以下轻量规范：

1. **分支命名区分**：
   - `exp/<topic>`：一次性探针 / 体积摸底 / 可行性验证分支（默认不直接合入主干，只产出数据与结论）。
   - `feat/<topic>` / `agent/<topic>`：目标通过 PR Squash-merge 合入 `wasm64-v4.36.0` 的实现分支。
2. **禁止新增自动触发重型编译的临时 Workflow**：
   - 严禁在 `.github/workflows/` 新建 `temp-*.yml` 后删除（会在 GitHub Actions 留下僵尸 workflow 条目），也严禁为实验分支开启 `on: push` 自动重编。
   - 重型实验统一挂载在现有工作流的 **`workflow_dispatch`**（指定实验分支 `ref` 手动触发），与 `concurrency` 对齐：**检查/实验可由新 run 取消旧 run（`cancel-in-progress: true`），`publish` / `schedule` / `modelscope` 严禁中途强杀（`cancel-in-progress: false`）**。
3. **生产隔离与产物留存**：
   - 实验验证阶段**严禁向生产 R2 / ModelScope 写入覆盖**；实验 CI 产物 `retention-days` 控制在 **3–7 天**。
4. **实验完结收口**：
   - 实验数据与结论（无论成功还是证伪，如“剔除 `.olean.private` 不可行”）需沉淀到对应 Issue 或文档；完结后 **7 天内清理远端 `exp/*` / `agent/*` 分支**。

---

## 4. PR 协作与执行边界

- 从最新 `origin/wasm64-v4.36.0` 拉出 clean 分支，单一主题提交 PR，统一使用 **Squash and merge**，合并后自动删除源分支；**Agent 不得擅自代用户 merge PR**。
- 交付前必须在 `wasm-foundry/` 实际运行静态检查与测试门禁（`format:check`、`lint`、`typecheck`、`verify:manifest`、`verify:docs`、`verify:narrative`、`test:coverage`）并如实报告结果。
