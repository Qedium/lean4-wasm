<!-- PR Title: use English Conventional Commits, e.g. perf(wasm64): reduce initial thread pool memory footprint -->

<details>
<summary>简体中文</summary>

<!-- 用简体中文简述改了什么、为什么改、对运行时或构建链有什么影响，方便维护者快速审阅拍板 -->

</details>

## Summary

<!-- Describe what changed, why it matters, and any runtime/ABI impact in English. -->

## Related Issues / Discussions

<!-- Closes #12 / Part of #6 / Refs Qedium/lean-init-ide#74 -->

## Verification

<!-- Check `[x]` only for checks you actually ran; heavy C++/Emscripten/wasm-opt jobs run in GitHub Actions. -->

- [ ] `pnpm run format:check` (`wasm-foundry/`)
- [ ] `pnpm run lint` (`wasm-foundry/`)
- [ ] `pnpm run typecheck` (`wasm-foundry/`)
- [ ] `pnpm run verify:manifest` (`wasm-foundry/`)
- [ ] `pnpm run verify:docs` (`wasm-foundry/`)
- [ ] `pnpm run verify:narrative` (`wasm-foundry/`)
- [ ] `pnpm run test:coverage` (`wasm-foundry/`)
- [ ] Heavy C++ / wasm32 / wasm64 build & consistency gates delegated to GitHub Actions
