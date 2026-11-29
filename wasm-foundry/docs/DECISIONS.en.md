<h3><a href="DECISIONS.md">简体中文</a> | English</h3>

**When to read this**: read before you need to understand "why the current runtime build and distribution chain is designed this way" or before changing patch/mirror architecture plans.
**Single source of truth**: architecture constraints live in [AGENTS.en.md](../AGENTS.en.md); Web IDE main-repository decisions live in [lean-init-ide DECISIONS](https://github.com/lean-online/lean-init-ide/blob/main/docs/DECISIONS.md).
**Maintenance boundary**: each ADR states only "decision / reason / rejected alternative" in three sentences; append a new number for each major decision.

# Architecture Decision Records (ADR)

## ADR-01: Use a flat directory layout for ModelScope mirrors {#adr-01}

- **Decision**: For the ModelScope dataset mirror ([scripts/upload-modelscope.mjs](../scripts/upload-modelscope.mjs) and the main repository's [asset-sources.mjs](https://github.com/lean-online/lean-init-ide/blob/main/src/asset-sources.mjs)), use a flat `<prefix>/<asset.name>` layout for both base assets and extension packages, instead of R2's subdirectory tree.
- **Reason**: ModelScope dataset repositories are mainly pulled via a single path; the frontend `addMirror` builds direct links from `${prefix}/${asset.name}`. Mixing in `extensions/<id>/` subdirectories causes upload/download path mismatches and 404s.
- **Rejected alternative**: Do not have the upload script write files verbatim by `asset.key` into ModelScope subdirectories with multiple `extensions/<id>/` levels while the frontend still assembles flat URLs.

## ADR-02: After modifying wasm64 sources, build `.olean` self-consistently from the same sources {#adr-02}

- **Decision**: Whenever a native commit to the soft fork changes signatures/exports in `.lean` kernel or tactic sources (such as `WHNF.lean` or `Simp/Main.lean`), compile `.olean` from the same sources (using `-DLEAN_GITHASH_OVERRIDE` to keep the official `LEAN_GITHASH` and `USE_GMP=ON`).
- **Reason**: It has been empirically proven that after parameter signature changes such as `simpLoop.visitPreContinue`, mixing in official unpatched `.olean` triggers link-symbol or runtime-structure mismatches.
- **Rejected alternative**: Do not use `continue-on-error: true` to mask failures such as `lake exe cache get` in order to skip the compilation step, and then stuff unpatched official `.olean` into extension packages.

## ADR-03: 5-layer behavioral consistency gate + dual independent mathematical checkers (official C++ and heterogeneous pure-Rust audit) {#adr-03}

- **Decision**: The soft fork's semantic correctness and ABI compatibility are jointly guaranteed by a "5-layer behavioral consistency gate + dual independent kernel re-check", split into two complementary CI pipelines ([native-consistency-gate.yml](../../.github/workflows/native-consistency-gate.yml) and [spike-wasm64.yml](../../.github/workflows/spike-wasm64.yml)):
  1. Layer 1 (full native regression): run the full official `tests/elab` and `tests/elab_fail` CTest suites (thousands of cases) on a Linux x86_64 Stage 1 native build.
  2. Layer 2 (deterministic differential fuzzing): [differential-fuzz.ts](../scripts/lib/differential-fuzz.ts) generates fixed-seed `Expr` DAG + `WHNF.Config` combinations (300 groups native / 48 groups wasm64) and compares them byte-for-byte against the unmodified official `bootLean`.
  3. Layer 3 (negative rejection and dual independent mathematical checkers): [wasm64-patch-equivalence.ts](../scripts/wasm64-patch-equivalence.ts) runs self-built counterexamples plus a sample of `tests/elab_fail` to ensure erroneous acceptance is strictly forbidden; [verify-dual-checkers.ts](../scripts/ci/verify-dual-checkers.ts) sends proof `.olean` produced by the candidate end to the first pass **official unmodified C++ kernel `leanchecker` (`--fresh` and `--from-export`)** and the second pass **heterogeneous pure-Rust independent kernel `leanexport` + `ammkrn/nanoda_lib` `nanoda_bin`** for cross-audit, and validates checker liveness with a `sorryAx` counterexample.
  4. Layer 4 (ABI static defense): [check-abi-diff.ts](../scripts/ci/check-abi-diff.ts) compares the `LEAN_EXPORT` symbols and all `$CGEN` cross-module references of changed `.lean` modules against baseline `v4.36.0` (pinning symbols such as `whnfCore_go` that upstream inlines).
  5. Layer 5 (explicit registration of intentional divergences): [divergences.ts](../scripts/lib/divergences.ts) and [DIVERGENCES.en.md](DIVERGENCES.en.md) are kept in two-way sync; only `DIV-001`, explicitly registered with dedicated boundary cases, may diverge from official behavior, and any other silent difference is blocked with a red light.
- **Reason**: A single-core wasm64 environment cannot cover thousands of tests and the full counterexample set, and modifying the C++ kernel alone cannot rule out common-mode vulnerabilities; using native Linux for the full test suite and C symbol audit, then re-checking key proofs with a Rust-rewritten third-party kernel, achieves a mathematically reliable closed loop under a zero-trust boundary.
- **Rejected alternative**: Do not remove the negative rejection set, delete the unregistered-difference interception, or declare a branch aligned before it passes both `leanchecker` and `nanoda_bin`.
