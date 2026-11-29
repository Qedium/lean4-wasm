<h3><a href="WASM32-STACK-SPIKE.md">简体中文</a> | English</h3>

> **Historical archive notice**: This document records early experiments on wasm32 recursion depth and `-O3` compilation based on Lean 4.34.1 (archived from `docs/WASM32-STACK-SPIKE.md`). Production has migrated to the Lean 4.36.0 soft-fork source tree (ADR-06, see `.github/workflows/runtime-wasm32.yml`); the text below preserves historical measurements only and must not be used as a direct basis for the current implementation or development standards.

# wasm32 recursion depth and compilation-performance spike conclusions (historical archive)

Branch: `perf/wasm32-runtime` (historical experiment branch, never merged into main)
Workflow: 4.36 production workflow `.github/workflows/runtime-wasm32.yml` (4.34 / 4.35 historical workflows have been deleted)
Date: 2026-11-16

## Goals

1. Increase the usable recursion depth of Lean in the browser (deep recursion such as `simp [f]` no longer overflows the stack easily).
2. Rebuild the wasm32 runtime to improve startup and compilation performance.

## Conclusions

**Recursion depth is limited by the native stack (~1 MB) of the Chrome Web Worker, not by the wasm linear stack.**
Rebuilding the runtime, enlarging `-sSTACK_SIZE` / `-sDEFAULT_PTHREAD_STACK_SIZE`, or changing Lean's `-s` cannot break through; the default `maxRecDepth = 1000` is already close to the browser's safe upper limit, and raising it further turns the recoverable `maximum recursion depth has been reached` into a process crash.

## 4.35 production decisions established at the time

The official wasm32 runtime keeps only **`-O3`** and everything else at upstream defaults:

- `STACK_SIZE`: keep `16777216` (16 MB); it does not consume extra 32-bit linear memory.
- `DEFAULT_PTHREAD_STACK_SIZE` / `LEAN_DEFAULT_THREAD_STACK_SIZE`: keep the default 8 MB.
- `maxRecDepth`: keep 1000; do not bring the experimental 8000 into the production configuration.
- `replace_fn` / `replace_rec_fn`: keep the upstream implementation; do not apply the heap-stack patches.
- CI additionally packages zstd (Node level 19) and gzip, producing directly hostable `lean.mjs` / `lean.wasm.gz.bin`.

## Measurements (historical 4.34.1 samples)

### Recursion depth (playground + local gateway)

| Configuration | Result |
| --- | --- |
| Default maxRecDepth=1000 | N=500 passes; N=800 reports `maximum recursion depth` |
| maxRecDepth=8000, O3 runtime | N=1000 passes; N=1200 triggers `RuntimeError: unreachable`; N=1400 triggers `RangeError: Maximum call stack size exceeded` |
| maxRecDepth=8000, 8 MB Lean thread stack | N=1500 triggers `RangeError` |
| maxRecDepth=8000, 32 MB Lean thread stack | Same failure range as 8 MB; no substantial depth improvement |

### Compilation performance (Node CLI, same harness)

| Metric | Original runtime (O2) | O3 runtime | Change |
| --- | --- | --- | --- |
| Startup for `import Init` (median) | 16.5s | 8.5s | -48% |
| Total time for 500 `simp [f]` calls (depth 200) | 29.6s | 19.8s | -33% |
| Elaboration time of the above workload excluding startup | 13.1s | 11.3s | -14% |
| Raw `lean.wasm` bytes | 113,033,667 | 110,532,156 | -2.5 MB |
| `lean.wasm.gz.bin` (zstd 19) | 10,417,830 | 10,453,734 | +36 KB |

### replace_fn heap-stack experiment

- After converting the first layer `replace_fn::apply` and the second layer `replace_rec_fn::apply` to heap stacks, the third layer `Lean.Meta.reduceRec` → `instantiateLevelParams` still overflows at N=12000.
- That route later moved to `wasm64` with three heap continuation-stack patches and continued.
