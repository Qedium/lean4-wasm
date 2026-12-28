<h3><a href="WASM64-SPIKE.md">简体中文</a> | English</h3>

**When to read this**: read when modifying the experimental `wasm64` build chain, upgrading the Lean soft-fork baseline, adjusting the three explicit work-stack changes, or investigating differential-gate failures.
**Single source of truth**: version pin (bootstrap package & `LEAN_GITHASH_OVERRIDE`) in [pin-lean.ts](../scripts/pin-lean.ts); current architecture boundaries in [DECISIONS.en.md](DECISIONS.en.md#adr-02).
**Maintenance boundary**: only record the currently effective `wasm64` build and verification specifications; historical experiment probes and early debugging logs are archived in [WASM64-SPIKE-EXPERIMENTS.en.md](archive/WASM64-SPIKE-EXPERIMENTS.en.md).

# wasm64 runtime specification and upgrade SOP

The experimental `wasm64` (Emscripten `MEMORY64=1` + `USE_GMP=ON`, current link ceiling `-sMAXIMUM_MEMORY=17179869184` / 16 GiB) breaks the 4 GiB address-space limit to host full Mathlib 4 on demand (10,035 modules / 130 chunks). It runs on a separate build chain and [spike-wasm64.yml](../../.github/workflows/spike-wasm64.yml); the default production entry point of the main site remains `wasm32`.

## Soft-fork version pin and upgrade flow

This repository is maintained as a soft fork of upstream `leanprover/lean4` (current baseline **`v4.36.0`**, `611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9`); the bootstrap package and `LEAN_GITHASH_OVERRIDE` are uniquely defined by `LEAN_PIN` in [scripts/pin-lean.ts](../scripts/pin-lean.ts) (current default **4.36.0**):

- **Temporary verification**: pass `LEAN_PIN_VERSION` / `LEAN_PIN_COMMIT` / `LEAN_PIN_BOOTSTRAP_URL` / `LEAN_PIN_BOOTSTRAP_SHA256` together (missing any one is an error).
- **Formal upgrade**: `git rebase v4.37.0` the native commit stack on the soft-fork branch, and update `LEAN_PIN` so that CI cache keys `hashFiles(...)` are invalidated automatically; otherwise `stage_cgen` / `stage_objects` / Mathlib caches will mix mismatched binaries.

Upgrade order (must not be reversed):

1. `git rebase` the 5 native commits on `src/` at the repository root onto the target official tag.
2. Update `LEAN_PIN` in [scripts/pin-lean.ts](../scripts/pin-lean.ts) (version, official commit, Linux bootstrap package URL, and SHA-256).
3. **Build `.olean` from the same sources** (see [DECISIONS.en.md](DECISIONS.en.md) ADR-02): when `.lean` changes alter public or internal signatures, never mix them with unmodified official upstream `.olean`; builds pin the official `githash` via `-DLEAN_GITHASH_OVERRIDE="$LEAN_COMMIT"`.
4. After the full build and differential gates pass in Actions, sync the produced manifests to the main repository `Qedium/lean-init-ide`.

## Four current stack changes (promoted to native commits at the repository root)

The native call stack limit of a Chrome Dedicated Worker is about 1 MB; the following native commits turn hot recursion into explicit heap work stacks:

| Location | Effect and cache-key ownership |
| --- | --- |
| `../src/kernel/replace_fn.cpp` | Post-order iteration of `Expr.replace` (`wants_cache`); counted into the `runtime` cache key |
| `../src/Lean/Meta/WHNF.lean` | `whnfCoreStep` explicit work stack; counted into `cgen`/`objects` |
| `../src/Lean/Meta/Tactic/Simp/Main.lean` | `simpLoopStep` turns three non-tail calls into an explicit continuation stack; counted into `cgen`/`objects` |
| `../src/library/ir_interpreter.cpp` | The `#eval` bytecode/IR interpreter now uses an explicit heap `eval_frame` stack plus an iterative trampoline: ordinary Lean-to-Lean calls only push a frame and never grow the C++ stack; tail calls and `jmp` reuse the frame in place. C++ only, zero `.lean` changes, shared by `wasm32`/`wasm64`; counted into the `runtime` cache key |

## Differential and static gates

Locally, run only zero-build static checks and gate unit tests (inside `wasm-foundry/`):

```bash
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run test:coverage
```

### Cloud sandbox memory boundary (light vs. heavy work)

Cloud Trae sandboxes typically have only ~**3.8 GB RAM** (`wasm-opt -O3` on a 119 MiB `lean-lsp.wasm` peaks at 6–10 GB and immediately OOM-kills the container); the `PreToolUse` hook in `.trae/hooks.json` blocks these heavy commands automatically:

- **Heavy work (forbidden locally in cloud sandboxes; push to GitHub Actions runners)**:
  1. Running `wasm-opt` on 100+ MiB `lean*.wasm` binaries;
  2. Full Emscripten build/link of `lean.wasm` / `lean-lsp.wasm`;
  3. Full `.olean` rebuilds of `Init` / `Std` / `Batteries` / `Mathlib`;
  4. Full Clang ASan/UBSan builds of the entire Lean kernel.
- **Light work (safe to run locally in cloud sandboxes)**:
  1. The `wasm-foundry/` static checks, manifest/docs/narrative gates, `actionlint`, `shellcheck`, `bash -n`, and unit tests above;
  2. Lightweight verification on single files or tiny isolated fixtures.

The hard behavioral baseline in Actions is the **5-layer consistency gate + dual independent checkers** composed of [scripts/wasm64-patch-equivalence.ts](../scripts/wasm64-patch-equivalence.ts) and [native-consistency-gate.yml](../../.github/workflows/native-consistency-gate.yml) (full regression of official `tests/elab` + `tests/elab_fail`, fixed-seed `Expr`/WHNF fuzzing, negative error-rejection set, `leanchecker` + `leanexport` / Rust `nanoda_bin` dual-kernel cross-audit, C exported-symbol ABI diff, and the explicit registry in [DIVERGENCES.en.md](DIVERGENCES.en.md); see [DECISIONS.en.md](DECISIONS.en.md#adr-03)).

- **Tolerance boundary**: only the "known exit-time trap" (stderr matches `emscripten_builtin_free` / `lean_dec_ref_cold` and stdout/artifacts are byte-for-byte identical; only a reproducible rerun downgrades to a warning), the `IO.Process.exit` exit-code difference (known worker `DataCloneError` limitation), and intentional divergences explicitly registered with verified boundaries in [DIVERGENCES.en.md](DIVERGENCES.en.md) (such as `DIV-001`) are allowed.
- **Red line**: any unregistered behavioral difference, false acceptance of a negative case (`status=0`), ABI breakage of C public/cross-module symbols, rejection by the dual independent checkers, or stack overflow (`Maximum call stack size exceeded`) must fail immediately.
- **Deep non-tail recursion guard**: `rec_non_tail_12k`, `rec_non_tail_spine_12k`, and `rec_mutual_5k` cover 12,000-level non-tail recursion / structural folding and 5,000-level mutual tail calls (12,000 exceeds the old ~7,974-frame Worker overflow boundary); they require zero stack overflow in a Chromium Worker and line-by-line identical output with the official native CLI.

## Current browser-side key mechanisms and open items

- **Diagnostics and protocol isolation**: stdout is dedicated to JSON-RPC `Content-Length` frames; exceptions in `../src/util/shell.cpp` are written to stderr as `[LEAN_WASM_ERR]` (with `Module.ENV.LEAN_WASM_TRACE=1` support).
- **IPC ring buffer**: the main application repository's [lean-wasm64-supervisor.ts](https://github.com/Qedium/lean-init-ide/blob/main/src/lean-wasm64-supervisor.ts) manages a separate Worker process and a SharedArrayBuffer stdin ring buffer (under memory64, `struct iovec` has a 16-byte stride; `_fd_read` waits briefly for 1 ms and pumps `__emscripten_check_mailbox()`).
- **Current open items**: full browser integration testing of self-consistent `.olean` builds and on-demand extension-package loading is not yet complete; see [DECISIONS.en.md](DECISIONS.en.md).
