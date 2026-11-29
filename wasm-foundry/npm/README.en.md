<h3><a href="README.md">简体中文</a> | English</h3>

# lean4-wasm64

A **true 64-bit WebAssembly** build of the Lean 4.36.0 frontend/elaborator (Emscripten `MEMORY64=1` + threads + GMP).

- Loads official 64-bit `Init` / `Std` / `Lean` oleans (GMP-encoded, flags=1)
- CLI compilation works (`lean -o Foo.olean Foo.lean`)
- LSP handshake works (`lean --server` responds to `initialize`)
- `didOpen → publishDiagnostics` is not yet available: `--worker` receives frames, but FileWorker's output channel does not produce output under wasm and needs an additional host adaptation layer

## Usage (Node)

```js
import { createLeanRuntime, callLean } from 'lean4-wasm64';
import { mkdirSync } from 'node:fs';

// libraryDir must be the official Lean 4.36.0 lib/lean (olean/ir/olean.server),
// e.g. extracted from a leanprover/lean4 Linux release archive.
const lean = await createLeanRuntime({ libraryDir: '/opt/lean/lib/lean', workDir: '/tmp/work' });
const code = callLean(lean, ['-j1', '-R', '/src', '-o', '/src/Foo.olean', '/src/Foo.lean']);
console.log('exit', code);
```

There is no NODEFS in the browser: use `createLean` directly (also exported by this package) and write the oleans into `/lean/lib/lean` in `preRun`. Also remember to add COOP/COEP to the page so that `SharedArrayBuffer` is available.

## Size

`lean.wasm` is distributed with zstd (`lean.wasm.zst`); the entry point decompresses it once and passes it to Emscripten as `wasmBinary`, without writing a temporary file. Requires Node ≥ 22.15 (zstd support in `node:zlib`).

| File | Raw | zstd |
| --- | --- | --- |
| `lean.wasm` (release, no debug symbols) | see the npm page | see the npm page |

Oleans are not shipped with the package: the official Init is 400 MB; obtain them from a Lean release or your own asset source.

## License

Lean itself is Apache-2.0; this build artifact also follows Apache-2.0. See the repository LICENSE for details.
