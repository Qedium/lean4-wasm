<h3><a href="DIVERGENCES.md">简体中文</a> | English</h3>

**When to read this**: read before submitting any patch to the soft fork that affects semantics or externally visible behavior, or before investigating a behavioral difference reported by the equivalence gate / native `tests/elab`.
**Single source of truth**: machine-checkable entries and dedicated boundary cases are defined by `INTENTIONAL_DIVERGENCES` in [scripts/lib/divergences.ts](../scripts/lib/divergences.ts); the document and code are enforced to stay in two-way sync by unit tests.
**Maintenance boundary**: only intentional divergences that have been fully justified as expected targets may be registered here; do not put unexplained bugs or runtime limitations into the intentional-divergence list.

# Intentional Divergences Registry

This repository follows the principle of **"zero silent divergence"**: any behavioral difference not explicitly registered in this file is treated as a severe bug in the 5-layer behavioral consistency gate and blocks CI.

## DIV-001: The simpLoop linear rewrite chain does not increase maxRecDepth at each step

- **Scope**: `src/Lean/Meta/Tactic/Simp/Main.lean` (Native Commit `531ae10b51`)
- **Mechanism**: The non-tail calls `.visit`, `visitPreContinue`, and `visitPostContinue` in the original `simpLoop` are replaced with a heap continuation state machine `simpLoopStep` (`.eval` / `.finish`) built on `List SimpLoopCont`, so that `withIncRecDepth` is executed only once at the `simpLoop` entry.
- **Official upstream behavior**: Each step of the linear rewrite chain recursively calls `simpLoop` and increments Lean's internal `recDepth`; when the number of rewrite steps exceeds `maxRecDepth`, even if `cfg.maxSteps` has not been reached, it reports `maximum recursion depth has been reached` first.
- **Soft fork behavior**: A single linear rewrite chain shares the entry depth count, allowing longer linear rewrites to complete within the browser's 1 MB native stack and a smaller `maxRecDepth`, while still being strictly bounded by `cfg.maxSteps` and `withIncRecDepth` on other recursion paths.
- **Dedicated boundary verification**: [scripts/wasm64-patch-equivalence.ts](../scripts/wasm64-patch-equivalence.ts) runs `DivergenceSimpRecDepth.lean` to verify: official `bootLean` must reject at `maxRecDepth 80` with a recursion-depth error, while the soft fork passes at `maxSteps := 500` and still triggers `` `simp` failed: maximum number of steps exceeded `` at `maxSteps := 10`.
- **Known impact on the full upstream regression**: In native `ctest`, a few tests rely on `simp` incrementing `recDepth` to intercept deliberately constructed looping rewrite theorems (current list in `expectedUpstreamTestDivergences`: `elab/simpLoopProtection.lean`, `elab/simpDiag.lean`) and may produce expected differences.

---

## Known runtime limitations (not intentional semantic divergences; do not add them to the list above)

The following are unresolved engineering limitations of the current Wasm64 runtime or browser host model; see [WASM64-SPIKE.en.md](WASM64-SPIKE.en.md) for details:

1. **Occasional heap-corruption trap during exit**: after a `wasm64` CLI process completes all computation, `emscripten_builtin_free` / `lean_dec_ref_cold` occasionally appears during exit (retry/warning is allowed only when `stdout` is byte-for-byte identical to official; never mask differences in the computation phase).
2. **`IO.Process.exit` exit code**: exiting inside a `wasm64` Worker via a non-cloneable exception makes the host return `1` (determined by the runtime process model; does not affect type checking or semantics).
3. **Interpreter heap-frame limit**: the `#eval` interpreter keeps non-tail recursion frames on the heap, with a per-evaluation explicit frame-stack cap of 1,048,576 frames and a deferred non-scalar tail-call ref-count op cap of 1,048,576 entries (`c_max_eval_frames` / `c_max_pending_ref_ops`). Exceeding either cap throws an explicit error (`interpreter: evaluation frame stack limit ... exceeded` / `interpreter: deferred tail-call reference-count ops limit ... exceeded`) instead of growing linear memory until OOM. Both caps are far above what official native code can reach on the same C++ stack and are resource boundaries rather than intentional semantic divergences; the change only touches `src/library/ir_interpreter.cpp` and no `.lean` source or `.olean` hash.
