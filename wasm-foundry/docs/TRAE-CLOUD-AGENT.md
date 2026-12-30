<h3>简体中文 | <a href="TRAE-CLOUD-AGENT.en.md">English</a></h3>

# Trae 云端 Agent 连续领单执行指南

Trae 云端容器开局会自动加载根目录 [AGENTS.md](../../AGENTS.md)，但**不会执行本地桌面端可选的钩子脚本**。云端任务依赖本指南自律执行，并由 GitHub Actions CI、防篡改检查与 `pr-governance` 兜底。

## 1. 连续领单队列（GOV-01 §7）

1. **每单开工前先同步基线**：执行 `git fetch origin main`，从最新 `origin/main` 切出独立分支（使用组织自动合并白名单前缀：`fix/<topic>`、`feat/<topic>`、`docs/<topic>`、`chore/<topic>`、`refactor/<topic>`、`perf/<topic>`、`test/<topic>`，**严禁使用 `agent/` 前缀**，否则 `auto-merge` 会跳过），严禁在旧分支上叠加第二单。
2. **先查队列再认领**：用 `gh issue list` / `gh issue view` 检查目标 Issue；遇到以下情况**必须自动跳过**：
   - 带 `status:deferred` 标签；
   - 已有开放中的关联 PR；
   - 已有其他车道正在进行的 `status:in-progress` 认领；
   - 带 `review:deep`、`impact:tcb`、`human:architecture`、`needs-human-review` 等人工门禁标签，或需改动受防篡改保护路径且未获维护者明确授权。
3. **认领与范围锁**：认领单子时同步打上车道标签（`lane:agent-1..4`）与 `status:in-progress`；严格遵守 **1 Issue = 1 分支 = 1 PR**，严禁直推 `main`，严禁创建根目录 `TODO.md`。

## 2. 3.8 GB 沙箱红线与本地轻门禁

1. **严禁沙箱本地跑重活**：云端容器仅约 3.8 GB RAM，严禁本地执行 `wasm-opt` 处理大型 `lean*.wasm`、全量 Emscripten 编译/链接、全量 `.olean` 重编或全量 Clang ASan/UBSan 内核构建；重活一律推送交由 GitHub Actions runner 执行。
2. **软 Fork 与产物不变量**：保持上游 `leanprover/lean4` 差异最小化并登记 `DIV-ID`；打包与索引必须完整保留 6 类编译器产物（含 `.olean.private` 与 `.ir`）。
3. **提 PR 前必跑本地轻门禁**（在 `wasm-foundry/` 下执行）：
   ```bash
   pnpm --dir wasm-foundry run format:check
   pnpm --dir wasm-foundry run lint
   pnpm --dir wasm-foundry run typecheck
   pnpm --dir wasm-foundry run verify:docs
   pnpm --dir wasm-foundry run verify:narrative
   pnpm --dir wasm-foundry test
   ```
4. **双语 PR 格式**：
   - 英文单范围 Conventional Commits 标题（不要出现逗号或 `*`）；
   - 正文顶部放 `<details><summary>简体中文</summary>...</details>`，其后紧跟英文 `## Summary`、`Closes #<N>` 与勾选完成的 `## Verification` 复选框 `- [x]`。
5. **先开 Draft PR，CI 绿灯再转 Ready（Draft-PR-First）**：
   - 所有无法在 3.8 GB 沙箱本地完整验证的改动（尤其是内核 C++/Lean、Emscripten/Wasm 构建、ASan/UBSan、大规模回归或跨模块改动）**必须**先以 `gh pr create --draft` 开草稿 PR，将重型构建与全量测试交给 GitHub Actions runner 验证；
   - 在 Draft 状态下用 `gh pr checks` 跟踪远端 CI：若发现失败，直接在该草稿分支就地修复并推送，避免制造红灯噪音、误触自动合并或被 `ci-refresh-open-prs` 反复刷新；
   - 待必需 CI 检查全绿且无人工阻塞标签后再执行 `gh pr ready`，并在仓库允许时启用 `gh pr merge --auto --squash`；若需维护者人工审阅或卡在门禁标签，保持 Draft 并在汇报中写明阻塞原因。

## 3. 连续推进与停机条件

- **不要干完一单就停机**：当前 Draft PR 创建完成、本地轻门禁全绿且工作区干净后，不要原地干等长达 40–65 分钟的 Wasm/Sanitizer 远端 CI——立即切回最新 `origin/main` 认领下一张可用 Issue（除非用户本轮明确要求「单单停机」）；切勿在必需 CI 未变绿前提前将 Draft PR 转为 Ready。
- **何时停机汇报**：仅当指定队列已全部处理完毕（或剩余单子均被跳过/阻塞）时停机，并在停机前复查本轮打开的 Draft PR：已全绿的统一 `gh pr ready`（并按需开启 `--auto --squash`），仍在跑或失败的保持 Draft，最后输出每张单子的 PR 链接、状态（Ready / Draft）、跳过原因与本地门禁实跑结果。
