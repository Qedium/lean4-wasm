<h3><a href="TRAE-CLOUD-AGENT.md">简体中文</a> | English</h3>

# Trae Cloud Agent Continuous-Queue Playbook

Trae Cloud automatically loads root [AGENTS.md](../../AGENTS.md) at session start, but **does not execute desktop-only IDE hook scripts**. Cloud runs rely on this playbook for self-discipline, backed by GitHub Actions CI, anti-tamper checks, and `pr-governance`.

## 1. Continuous Multi-Issue Queue (GOV-01 §7)

1. **Sync fresh `origin/main` before every issue**: run `git fetch origin main` and branch cleanly from `origin/main` (using an org auto-merge allowlisted prefix such as `fix/<topic>`, `feat/<topic>`, `docs/<topic>`, `chore/<topic>`, `refactor/<topic>`, `perf/<topic>`, or `test/<topic>`; **never use `agent/`**, which `auto-merge` skips once a maintainer later marks the PR ready). Never stack a second issue onto a previous PR branch.
2. **Inspect and auto-skip ineligible issues**: check targets with `gh issue list` / `gh issue view` and automatically skip any issue that:
   - carries `status:deferred`;
   - already has an open PR;
   - already has an active `status:in-progress` claim on another lane;
   - carries human-gate labels (`review:deep`, `impact:tcb`, `human:architecture`, `needs-human-review`) or requires editing anti-tamper protected paths without explicit maintainer authorization.
3. **Claim and isolate scope**: apply your lane label (`lane:agent-1..4`) and `status:in-progress` before coding. Strictly follow **1 issue = 1 branch = 1 PR**, never push directly to `main`, and never create a root `TODO.md`.

## 2. 3.8 GB Sandbox Guardrails & Lightweight Local Gates

1. **No heavy local builds in cloud containers**: cloud containers have ~3.8 GB RAM; never run `wasm-opt` on large `lean*.wasm`, full Emscripten compiles/links, full `.olean` rebuilds, or full Clang ASan/UBSan kernel builds locally—push and delegate heavy builds to GitHub Actions runners.
2. **Soft-fork & artifact invariants**: keep upstream `leanprover/lean4` deltas minimal and tracked via `DIV-ID`; preserve all 6 compiler artifact suffixes (including `.olean.private` and `.ir`).
3. **Run lightweight local gates before pushing**:
   ```bash
   pnpm --dir wasm-foundry run format:check
   pnpm --dir wasm-foundry run lint
   pnpm --dir wasm-foundry run typecheck
   pnpm --dir wasm-foundry run verify:docs
   pnpm --dir wasm-foundry run verify:narrative
   pnpm --dir wasm-foundry test
   ```
4. **Bilingual PR format**:
   - Single-scope English Conventional Commits title (no commas or `*`);
   - Place `<details><summary>简体中文</summary>...</details>` before English `## Summary`, include `Closes #<N>`, and check off `- [x]` items in `## Verification`.
5. **Always-Draft, human-review-only**:
   - **Open every PR as Draft**: always use `gh pr create --draft` and **never run `gh pr ready` or `gh pr merge --auto --squash`** on your own (unless explicitly instructed by the maintainer in the current session);
   - Delegate heavy Wasm/Sanitizer/regression checks to GitHub Actions runners while in Draft and monitor via `gh pr checks`: if checks fail, push fixes in place on the Draft branch without noisy red PRs, bypassing human review, or churning `ci-refresh-open-prs`;
   - Even after all required checks turn green, **keep the PR in Draft** so the maintainer can review, mark Ready, and merge.

## 3. Queue Continuation & Stop Conditions

- **Do not stop idle after 1 PR**: once the Draft PR is open, lightweight local gates are green, and the working tree is clean, do not sit idle waiting on a 40–65 minute Wasm/Sanitizer CI run—immediately return to fresh `origin/main` and claim the next eligible issue (unless the user explicitly asked for single-PR mode).
- **When to stop and summarize**: stop only when the queue is drained or all remaining issues are skipped/blocked. Before reporting, re-check remote CI status for all Draft PRs opened in the run (leaving every PR in Draft), and report each Draft PR URL, CI status, skip reasons, and local gate results for maintainer review.
