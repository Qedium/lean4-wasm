<h3><a href="WASM64-SPIKE-EXPERIMENTS.md">简体中文</a> | English</h3>

> **Historical archive notice**: This document preserves process logs from 2026-11-15 to 2026-11-18 covering `wasm64` build options, the `-mtail-call` audit, Chrome Worker recursion-depth probes (ASYNCIFY / JSPI / pthread / explicit work stack), and early troubleshooting, for audit and historical reference. **Do not treat this document as the current implementation or development standard**; for the current wasm64 architecture and upgrade specification, read [docs/WASM64-SPIKE.en.md](../WASM64-SPIKE.en.md) and [docs/DECISIONS.en.md](../DECISIONS.en.md).

# wasm64 early experiments and probe logs (archive)

## Early troubleshooting notes (v4.34.1 → v4.36.0-rc2)

1. **`LEAN_SCALAR_PTR_LITERAL` branches on the toolchain rather than pointer width**: under v4.34.1, static `Name` hashes were truncated to 32 bits, causing `unknown parser category 'level'`; this was backported from upstream PR #15816 via `scripts/ci/backport-wasm64.ts` (now branching on `UINTPTR_MAX == UINT32_MAX`).
2. **`-O0` frame bloat**: under `-O0`, the deep recursion of `getHeadInfo?` combined with `lean_alloc` overflows the stack immediately; after switching back to `-O2`, all 649 Init modules pass.
3. **Evolution of self-built vs official `.olean`**:
   - Early on, `-DUSE_GMP=OFF` (`flags=0`) could not read official GMP `.olean` (`flags=1`); after switching to `USE_GMP=ON`, official `Init/Std/Lean` `.olean` could be reused while signatures were unchanged.
   - Later, because the stack patches in `WHNF.lean` and `Simp/Main.lean` substantively changed function signatures (for example, the parameters of `simpLoop.visitPreContinue`), it was confirmed that `.olean` **must be built self-consistently from the same patched sources (same `LEAN_GITHASH` + `USE_GMP=ON`)** (see [ADR-03](../DECISIONS.en.md#adr-03)).
4. **Worker communication and memory-model details**:
   - Emscripten `Module.stdin` must return character codes byte by byte (returning a `Buffer` converts them to `\x00`);
   - Under Memory64, `struct iovec` is 16 bytes (8-byte base + 8-byte len), and `nread` is an 8-byte `size_t`;
   - For LSP `--worker -j4`, the concurrency thread count requires `-sPTHREAD_POOL_SIZE=48` and `-sDEFAULT_PTHREAD_STACK_SIZE=32MB`; `_fd_read` waits with a 1 ms `Atomics.wait` and pumps `__emscripten_check_mailbox()`;
   - `-sEXIT_RUNTIME=0` + `wasm_exit_exception` avoids a main-thread `Atomics.wait` deadlock during static destruction.

## `-mtail-call` audit (2026-11-17)

- Via `.github/workflows/depth-probe.yml` (`whnf-audit`), count `return_call` in the compiled `Lean.Meta.WHNF` output:
  - `lean_whnf` (1,024 lines): `return_call = 0`
  - `whnfEasyCases(whnfImp)` (7,117 lines): `return_call = 0`
  - `whnfEasyCases(whnfCore)` (8,026 lines): `return_call = 0`
  - `reduceRec___redArg` (5,458 lines): `return_call = 0`
- Adding `@[specialize]` to `reduceRec` / `reduceQuotRec` produces the same SHA-1 as the original. Conclusion: **the hot cycle is inherently non-tail-recursive; neither `-mtail-call` nor `@[specialize]` can flatten it**, so this was ruled out.

## Browser Worker recursion-depth probe (2026-11-17, HeadlessChrome 157 + emsdk 6.0.0)

| Configuration | Recursion ceiling | Conclusion |
| --- | --- | --- |
| Ordinary non-tail recursion | 7,974 frames | Worker native stack is about 1 MB |
| Mutual recursion + `-mtail-call` | ≥ 4,194,304 | Only effective in true tail position |
| Explicit heap work stack | ≥ 1,048,576 | Escapes the native-stack limit |
| ASYNCIFY (1 / 8 / 32 MB, yield every 64 frames) | 24,453–24,455 | Fixed ~3× ceiling and ~50% whole-program bloat |
| JSPI (already-resolved Promise) | 13,439 (`pending=0`) | Never truly suspends; invalid sample |
| JSPI (unresolved Promise, 64 frames per layer) | 17,258 | V8 has an independent ~984 kB stack-switching budget and does not reclaim the stack |
| Emscripten JSPI (8 MB / 1 MB linear stack) | 15,359 | Independent of linear-stack size |

Ruled-out routes: JSPI (still bound by the ~1 MB budget and incompatible with `-pthread`), ASYNCIFY (fixed 3× and too expensive), enlarging `--stack-size` / `@[specialize]`. The only fundamental fix is to explicitly heap-stack the kernel and Lean hot-loop continuations.
