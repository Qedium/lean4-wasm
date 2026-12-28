<h3><a href="ON-DEMAND.md">简体中文</a> | English</h3>

# On-demand loading and chunk planning for all of Mathlib

This document records the measurements and implementation behind "how much Mathlib does an
in-browser Lean need, and how to download only the part a proof currently uses". The planner lives in
[`scripts/mathlib-on-demand.ts`](../scripts/mathlib-on-demand.ts) and the runtime loader in
[`scripts/assets/mathlib-loader.mjs`](../scripts/assets/mathlib-loader.mjs).

## 1. Constraint: why wasm32 cannot load all of Mathlib

A Lean `.olean` stores declarations, proof terms, compile-time IR and language-server metadata. The
Lean FRO's [Optimizing Lean Libraries using the Module System](https://sebasti.a.nullri.ch/files/google2025.pdf)
reports a full Mathlib build of 4.5 GB on disk (270 MB compressed for transfer):

| Scope | Size |
| --- | ---: |
| public scope (visible to downstream imports) | 1.9 GB |
| IR for metaprogram execution (`.ir`) | 0.2 GB |
| LSP metadata (`.olean.server` / `.ilean`) | 0.1 GB |
| private scope (needed only when compiling the module itself) | 2.8 GB |

wasm32 linear memory is capped at 4 GiB (see the
[Memory64 proposal](https://github.com/WebAssembly/memory64/blob/main/proposals/memory64/Overview.md)).
Even the public scope alone nearly exhausts the address space before the Lean heap, stacks and code
segment are counted. Memory64 shipped in Chrome 133 / Edge 133
([Chrome Platform Status](https://chromestatus.com/feature/5070065734516736)); Firefox requires a
recent version and Safari is still in development. This fork therefore keeps **all of Mathlib** on
the experimental wasm64 line and the **undergraduate tactic closure** on the wasm32 production line.

## 2. Planning: cut the import graph into dependency-ordered chunks

`mathlib-on-demand.ts` only reads `.lean` sources, so it runs on a cheap runner without a Lean
toolchain:

1. [`mathlib-slice.ts`](../scripts/mathlib-slice.ts) indexes modules and the leading `import` /
   `public import` lines;
2. `selectModules` computes the multi-root transitive closure (`roots` mode) or takes everything
   (`full` mode);
3. `topologicalOrder` runs a post-order DFS, yielding dependencies first and recording each module's
   longest dependency depth;
4. `planChunks` greedily cuts chunks by byte budget. Post-order guarantees every dependency lies in
   the current or an earlier chunk, so `chunks[].dependsOn` is acyclic and the loader can simply
   follow chunk order;
5. the planner writes `mathlib-ondemand-index.json` (optionally `.zst`) plus `summary.md` /
   `summary.json`.

Index shape (schema = 1):

```json
{
  "schema": 1,
  "mode": "full",
  "chunkBytes": 33554432,
  "modules": {
    "Mathlib.Tactic.Ring": {
      "chunk": "chunk-0003",
      "bytes": 8192,
      "imports": ["Mathlib.Algebra.Basic"],
      "depth": 12
    }
  },
  "chunks": [
    { "id": "chunk-0000", "modules": ["..."], "bytes": 33554432, "dependsOn": [] }
  ],
  "stats": { "moduleCount": 8712, "chunkCount": 3, "maxDepth": 178 }
}
```

## 3. Measurements (Mathlib v4.36.0 sources)

Running the [`mathlib-ondemand-plan`](../../.github/workflows/mathlib-ondemand-plan.yml) workflow on
GitHub Actions (run [47124295531](https://github.com/Qedium/lean4-wasm/actions/runs/47124295531)),
which clones Mathlib v4.36.0 and its Lake dependencies:

- the full set (Mathlib plus Batteries / Aesop and other dependencies) has **10035** modules,
  **35677** internal import edges and a longest dependency chain of **184**;
- `.lean` sources total **101.54 MiB**; the full index JSON is **2.8 MiB** (**239 KiB** with zstd);
- at a 32 MiB chunk budget the library splits into **4** chunks (29.98 / 32.00 / 31.99 / 5.57 MiB)
  whose dependencies are strictly ordered;
- the teaching tactic closure (six tactics plus `Mathlib.Data.Real.Basic` and dependencies) has
  **1014** modules and **8.92 MiB** of sources; the index is **205 KiB** JSON / **23 KiB** zstd with
  a longest chain of **58**.

This matches the precompiled-artifact measurement of "189-module baseline + 832 new modules = 1021",
so source-graph planning can drive artifact packaging directly.

Scanning only the Mathlib library (without Batteries / Aesop dependencies):

| Chunk budget | Chunks | Max depth |
| ---: | ---: | ---: |
| 4 MiB | 24 | 178 |
| 8 MiB | 12 | 178 |
| 16 MiB | 6 | 178 |
| 32 MiB | 3 | 178 |

Source closures of individual tactic roots within the Mathlib library:

| Root | Closure modules |
| --- | ---: |
| `Mathlib.Tactic.Ring` | 476 |
| `Mathlib.Tactic.Linarith` | 566 |
| `Mathlib.Tactic.NormNum` | 544 |
| `Mathlib.Tactic.Positivity` | 655 |
| `Mathlib.Tactic.FieldSimp` | 470 |
| `Mathlib.Data.Real.Basic` | 529 |

The earlier `mathlib-core-tactics` package, measured against the official precompiled cache, added 832
modules over the 189-module baseline: 591.90 MiB raw and 122.39 MiB at zstd-19. The difference
between source closures and artifact closures comes from Batteries / Aesop and artifacts such as
`.olean.private`; both show that **the teaching subset is about a tenth of the full library**.

## 4. Runtime: fetch chunks for the current import closure

`mathlib-loader.mjs` is a dependency-free browser ES module:

```js
import { createMathlibLoader } from './assets/mathlib-loader.mjs';

const loader = createMathlibLoader(index, {
  async fetchChunk(chunk) {
    const response = await fetch(`/mathlib/${chunk.id}.zst`);
    return zstdDecompress(await response.arrayBuffer());
  },
  async onChunk(chunk, bytes) {
    // Unpack into the Emscripten MEMFS, e.g. /root/.elan/lib/lean/...
    await unpackIntoMemfs(chunk, bytes);
  },
});

await loader.ensure(['Mathlib.Tactic.Ring']);
// Only the chunks in the closure are downloaded; the rest stay remote.
```

- `plan(imports)` returns the closure modules, required chunks and missing modules without any
  network access;
- `ensure(imports)` loads chunks in index order, downloads each chunk once, and shares in-flight
  promises between concurrent calls;
- `prefetch(imports)` reuses the same cache so the frontend can warm chunks while the user types;
- `onProgress` reports `{ chunk, loaded, total, modules }`;
- an `AbortSignal` cancels long loads.

Together with the zstd chunks and SHA-256 index from
[`package-wasm64-extensions.ts`](../scripts/package-wasm64-extensions.ts), the Init/Std/Lean base
layer, the mathlib baseline, the teaching extension and the full-library chunks become composable
asset layers.

## 5. Relationship to wasm32 / wasm64

- **wasm32 production entry point**: targets universal compatibility and school computer labs with `Init` plus on-demand `Std` / `Batteries` (and planned lightweight teaching/verification libraries such as `Aesop`, `Plausible`, `Qq`, and `Duper`), avoiding the 4 GiB address-space limit. The `core-tactics` mode of `spike-wasm64` builds and gates the smaller tactic subset.
- **wasm64 experimental entry point**: Memory64 is linked with a **16 GiB** ceiling (`-sMAXIMUM_MEMORY=17179869184`), directly reusing official 64-bit precompiled caches to serve **full Mathlib 4 on demand (10,035 modules / 130 chunks)** (`mathlib-full`, published to Cloudflare R2 and ModelScope). Because the private scope is only needed when compiling a module itself, downstream on-demand sessions never need to fetch the full archive.

## 6. Reproduce and next steps

```bash
# Locally (inside wasm-foundry/)
node scripts/mathlib-on-demand.ts \
  --mathlib-root work/mathlib --mode full \
  --chunk-bytes 33554432 --out work/ondemand/full

# In the cloud: run the mathlib-ondemand-plan workflow manually; artifacts live for 7 days.
```

Cloud verification on this branch:

- [`wasm-foundry checks`](https://github.com/Qedium/lean4-wasm/actions/runs/47123885750): typecheck,
  lint, formatting, 242 unit tests with coverage thresholds, doc/manifest consistency and actionlint
  all pass;
- [`mathlib-ondemand-plan`](https://github.com/Qedium/lean4-wasm/actions/runs/47124295531): pulls all
  v4.36.0 sources and emits both the full and the tactic-closure indexes in under eight minutes,
  including `mathlib-ondemand-index.json(.zst)`.

Next steps:

1. Re-run the planner in CI against the official precompiled cache (`lake exe cache get`) to
   calibrate source bytes against real `.olean` bytes;
2. fold the module system (stable since Lean 4.27) public / private scopes into the chunk key,
   downloading only the public scope by default and private data on demand;
3. add content addressing and `Cache-Control: immutable` so repeat visits download nothing;
4. evaluate depth-based prefetching to avoid warming too many chunks at once.
