<h3><a href="WASM-ENGINE-OPTIMIZATION.md">简体中文</a> | English</h3>

# Three-Engine Wasm Compiler Optimization Guide (V8 / Firefox / Safari)

> Every number in this document comes from real `Qedium/lean4-wasm` artifacts (commit `933bcfde82`, Emscripten 6.0.0 / Clang 23) measured via [wasm-engine-audit.ts](../scripts/ci/wasm-engine-audit.ts) and [turbofan-func-ab.ts](../scripts/ci/turbofan-func-ab.ts).

## 1. Compiler Quirks Across the Three Engines

| Engine / Browser | Tiering Pipeline | Key Cliffs | Optimization Rules |
| :--- | :--- | :--- | :--- |
| **V8** (Chrome / Edge) | Liftoff (single-pass) → TurboFan (opt) | Large functions / dense `try` blocks trigger TurboFan register spills (`whnf_core`: `440 B` native frame, `463` stores + `1,895` loads, `70.5 KB` x64); Memory64 drops to explicit `cmp` when trap handling is unavailable | Outline cold paths and `buffer<expr>`, flatten `try` nesting, preserve `-mtail-call`; verify with `turbofan-func-ab.ts` |
| **SpiderMonkey** (Firefox) | Baseline → IonMonkey (opt) | Huge CFGs / tens of thousands of blocks risk Ion register-allocator compile cliffs; Memory64 may fall back to explicit bounds checks when guard pages cannot cover the range | Keep `>32 KB` / `>64 KB` and deeply nested function counts down; avoid bloating code size and `locals` |
| **JavaScriptCore** (Safari / iOS) | IPInt → BBQ (baseline) → OMG/B3 (opt) | Oversized functions can hit `webAssemblyBBQFallbackSize` and skip OMG optimization; iOS enforces tight executable-memory and stack limits; ARM64 NEON penalizes scalar↔vector crossings | Minimize `>64 KB` functions and `>1 KB` shadow-stack frames; monitor `simdLaneOps + extract/replace` ratio and `atomic` density |

## 2. Verified Browser Feature Matrix

| Feature | Chrome / Edge | Firefox | Safari / iOS Safari | Current Status |
| :--- | :--- | :--- | :--- | :--- |
| Memory64 | 133+ | 134+ | 18.2+ | **Enabled** (`-sMEMORY64=1`) |
| SIMD128 | 91+ | 89+ | 16.4+ | **Enabled** (`-msimd128`) |
| Tail Call (`return_call`) | 112+ | 121+ | 18.2+ | **Enabled** (`-mtail-call`, 54,229 sites) |
| Modern EH (`try_table` + `exnref`) | **137+** (2025-05) | **131+** (2024-10) | **18.4+** (2025-03) | **Pending evaluation**: current binary emits 100% legacy `try` (`0x06`) |

## 3. Empirical 3-Way Build Matrix: Why `main` Stays on `-O3`

Measured across all ~164k functions of `lean.wasm` on commit `933bcfde82`:

| Metric | **`-O3` (`base`, `main`)** | `-O2` (`o2-compact`) | `-O3 -flto=thin` (`thinlto`) |
| :--- | ---: | ---: | ---: |
| `lean.wasm` raw size | **137.71 MB** | 140.40 MB (+2.0%) | 145.97 MB (+6.0%) |
| `code` section bytes | **96.11 MB** | 98.76 MB (+2.8%) | 104.42 MB (+8.6%) |
| `direct call` | **1,873,581** | 2,103,781 (+12.3%) | 1,926,404 (+2.8%) |
| `return_call` (tail calls) | 54,229 | **56,701** | 46,174 (-14.9%) |
| `atomic` (`0xfe`) | **449,702** | 455,731 (+1.3%) | 517,876 (+15.2%) |
| `legacy try` (`0x06`) | **4,707** | 4,728 (+21) | 5,072 (+365) |
| Max `try` nesting | **51** | **51** | 78 (+52.9%) |
| Funcs `>16 KB` | **273** | 334 (+22.3%) | 322 (+17.9%) |
| Funcs `>64 KB` / `>100 KB` | **6 / 1** | 11 / 2 | 10 / 4 |
| `locals > 32` | **247** | 251 | 374 (+51.4%) |
| Scalar↔vector crossing ratio | 25.0% (1,457 / 5,825) | 25.5% (1,470 / 5,756) | **0.5%** (44 / 8,107) |

Conclusions:
- **Do not downgrade to `-O2`**: on Lean 4's scale, `-O2` bloats the code section by `+2.66 MB`, adds `230k` direct calls, increases `>16 KB` functions by `+22%`, and makes `infer_proj`, `is_def_eq_core`, and `reduce_nat` larger.
- **Do not enable global `-flto=thin`**: despite eliminating SIMD scalar-lane crossings, global ThinLTO inflates code size by `+8.3 MB`, adds `+68k` atomics, pushes `locals > 32` up `+51%`, drops `8,055` tail calls, and worsens max `try` nesting from `51` to `78`.

## 4. Identified Cliffs & Roadmap

1. **Stage A (top-8 static giant cleanup)**: `replace_fn` (`#204`), `whnf_core` (`#206`), `is_def_eq_core` (`#207`), `instantiate_*_fn::visit` + `infer_proj` + `lazy_delta_reduction_step` (`#208`), and flattening 49-deep `try` nesting in `reduce_nat` (`#210`).
2. **Stage B (dynamic profiling sprint, `#209`)**: capture real Mathlib `--cpu-prof` flamegraphs to attack high-frequency hot functions (especially the `449,702` pthread atomic refcount sites and `l_Lean_Meta_*`), verified with `turbofan-func-ab.ts`.
3. **Modern EH (`try_table` + `exnref`) evaluation**: `lean.wasm` currently emits `4,707` legacy `try` (`0` `try_table`). Once minimum supported browsers confirm Chrome 137+ / Firefox 131+ / Safari 18.4+ and full-library ABI compatibility (`libleancpp.a` / `libgmp.a` / `libuv.a`) is verified, run a dedicated experiment PR with `-sWASM_LEGACY_EXCEPTIONS=0`.

## 5. Reproduction Commands

```bash
# Single-binary 3-engine cliff audit
node scripts/ci/wasm-engine-audit.ts --wasm work/dist/lean.wasm

# A/B comparison across two binaries
node scripts/ci/wasm-engine-audit.ts --baseline base/lean.wasm --candidate cand/lean.wasm

# Symbolized single-function TurboFan x86-64 A/B comparison
node scripts/ci/turbofan-func-ab.ts --baseline base/lean.wasm --candidate cand/lean.wasm --match "whnf_core|is_def_eq_core|reduce_nat"
```
