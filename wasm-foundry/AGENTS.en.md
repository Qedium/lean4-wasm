<h3><a href="AGENTS.md">简体中文</a> | English</h3>

# AGENTS.md · lean4-wasm (wasm-foundry) collaboration guide

This repository is the ABI-compatible soft fork of `leanprover/lean4` (current baseline `v4.36.0`) targeting WebAssembly:
- The repository root `src/` holds the promoted native commits for Emscripten / MEMORY64 / explicit work stacks;
- This `wasm-foundry/` directory hosts the entire WASM runtime build, differential-equivalence gates, deep-stack probes, and R2 / ModelScope mirror publishing toolchain, integrating with the main application repository [Qedium/lean-init-ide](https://github.com/Qedium/lean-init-ide).

## 1. Directory responsibilities

| Path | Responsibility | Key rules |
| --- | --- | --- |
| Repository root `src/` (relative to this directory: `../src/`) | Emscripten static builds, `MEMORY64` (only enabled with `-DLEAN_WASM64=ON`), `-DLEAN_GITHASH_OVERRIDE`, `replace_fn` / `whnfCoreStep` / `simpLoopStep` | Keep the native commit stack minimal and clean, do not modify upstream root documents, and keep future `git rebase` clean; wasm32 and wasm64 must share this single tree |
| `scripts/*.ts` / `scripts/ci/` / `scripts/lib/` | wasm64 builds, LSP glue adaptation, differential-equivalence gates, Mathlib slicing and packaging | Node 24 native type stripping (`erasableSyntaxOnly`); use `scripts/lib/cli.ts` for CLI parsing and `scripts/lib/fs-guards.ts` for path validation |
| `scripts/*.mjs` | wasm32 packaging (zstd level 19), extension packaging, R2 / ModelScope upload and manifest validation | Use `scripts/lib/manifest-sources.mjs` for source resolution and `scripts/lib/upload-config.mjs` for S3 parameter parsing |
| `scripts/patches/` | Incremental emscripten patches from the 4.35.0 era (historical) | Only used to rebuild historical `runtime-v4.35.0` assets; wasm32 / wasm64 now compile the soft-fork sources at the repository root directly (ADR-06), and the patches no longer participate in routine builds |
| `scripts/depth-probe/` | Emscripten recursion-depth and WHNF tail-call probes | Hand-written C/C++ is constrained by `.clang-format` / `.clang-tidy` / `scripts/check-cpp.sh` |
| `config/` | `lean4-runtime.json` and `lean4-wasm64-runtime.json` | After a release, sync the corresponding manifests in the main application repository `Qedium/lean-init-ide` (for wasm32 sync, re-run `pnpm run patch:lsp` in the main repository) |

## 2. Red lines

1. **Use `pnpm` exclusively for package management** (Node >= 24, run inside `wasm-foundry/`); `npm` / `npx` / `yarn` are forbidden; keep `scripts/assets/**` under the `.gitattributes` `-text` rule.
2. **No `continue-on-error: true` and no fake passes**: any asset validation, Release upload, or native anchor assertion failure must exit non-zero.
3. **ABI compatibility and self-consistent `.olean`** (see [docs/DECISIONS.en.md](docs/DECISIONS.en.md)): when changing `.lean` signatures, you must compile `.olean` from the same sources; CMake builds pin the official `githash` of the corresponding version via `-DLEAN_GITHASH_OVERRIDE`.
4. **Branches and PRs**: the default development branch is `wasm64-v4.36.0`; all workflows live in the repository root `.github/workflows/`.

## 3. Pre-submit verification (run inside `wasm-foundry/`)

```bash
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run verify:manifest
pnpm run verify:docs
pnpm run verify:narrative
pnpm run test:coverage
```
