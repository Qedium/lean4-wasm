import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const PATCH_WASM32 = join(SCRIPTS_DIR, 'patch-wasm32.sh');
const PATCH_WASM64 = join(SCRIPTS_DIR, 'patch-wasm64.sh');

const SAMPLE_BUILD_SH = `#!/usr/bin/env bash
SRC="$WORK/lean4"
stage_fetch() {
\techo "$PATCH_SHA  $PATCH" | sha256sum -c --quiet -
\t[ -z "$(git -C "$SRC" ls-files --others --exclude-standard)" ] || { echo "lean4 checkout has untracked files" >&2; exit 1; }
}
stage_build() {
\tcmake -DCMAKE_BUILD_TYPE=Release -DUSE_GMP=OFF
\temcc -c -O2 -I"$BUILD/include" foo.c
\temcc -O2 -pthread "$BUILD/lib/lean/libleanrt.a" \\
\t  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=268435456 \\
\t  -sDEFAULT_PTHREAD_STACK_SIZE=8388608 -sPTHREAD_POOL_SIZE=4 \\
\t  -sMODULARIZE=1 -sEXIT_RUNTIME=1 \\
\t  -o "$DIST/lean.mjs"
}
`;

const dirs = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const makeFixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'patch-scripts-test-'));
  dirs.push(root);
  const scriptDir = join(root, 'wasm-llvm', 'producer', 'lean-browser', 'scripts');
  mkdirSync(scriptDir, { recursive: true });
  const scriptPath = join(scriptDir, 'build.sh');
  writeFileSync(scriptPath, SAMPLE_BUILD_SH);
  return { root, scriptPath };
};

describe('patch-wasm32.sh & patch-wasm64.sh', () => {
  it('patch-wasm32.sh injects mimalloc and -O3 link without redundant wasm-opt --all-features', () => {
    const { root, scriptPath } = makeFixture();
    execFileSync('bash', [PATCH_WASM32, root], { stdio: 'pipe' });
    // Idempotency check
    execFileSync('bash', [PATCH_WASM32, root], { stdio: 'pipe' });

    const patched = readFileSync(scriptPath, 'utf8');
    expect(patched).toContain('-sMALLOC=mimalloc');
    expect(patched).toContain('emcc -c -O2');
    expect(patched).toContain('emcc -O3 -pthread');
    expect(patched).not.toContain('--all-features');
    expect(patched).not.toContain('wasm_opt');
    expect(patched).not.toContain('MEMORY64');
  });

  it('patch-wasm64.sh preserves proven wasm64 -O3 and 64 MiB stack settings idempotently', () => {
    const { root, scriptPath } = makeFixture();
    execFileSync('bash', [PATCH_WASM64, root], { stdio: 'pipe' });
    // Idempotency check
    execFileSync('bash', [PATCH_WASM64, root], { stdio: 'pipe' });

    const patched = readFileSync(scriptPath, 'utf8');
    expect(patched).toContain('-DLEAN_WASM64=ON');
    expect(patched).toContain('-sINITIAL_MEMORY=2147483648');
    expect(patched).toContain('-sDEFAULT_PTHREAD_STACK_SIZE=67108864');
    expect(patched).toContain('-sPTHREAD_POOL_SIZE=8');
    expect(patched).toContain('emcc -sMEMORY64=1 -mtail-call -c -O3');
    expect(patched).toContain('emcc -sMEMORY64=1 -mtail-call -O3 -pthread');
  });

  it('link-wasm64-lsp.sh, link-wasm64-release.sh, and patch-wasm32.sh do not invoke wasm-opt with --all-features', () => {
    const lspScript = readFileSync(join(SCRIPTS_DIR, 'link-wasm64-lsp.sh'), 'utf8');
    const releaseScript = readFileSync(join(SCRIPTS_DIR, 'link-wasm64-release.sh'), 'utf8');
    const patch32Script = readFileSync(PATCH_WASM32, 'utf8');

    const activeLines = (src) =>
      src
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));

    const executableLines = (src) => activeLines(src).filter((line) => !line.startsWith('echo '));

    for (const [name, src] of [
      ['link-wasm64-lsp.sh', lspScript],
      ['link-wasm64-release.sh', releaseScript],
      ['patch-wasm32.sh', patch32Script],
    ]) {
      const code = executableLines(src).join('\n');
      expect(code, `${name} must not invoke wasm-opt with --all-features`).not.toMatch(
        /wasm-opt[^\n]*--all-features/,
      );
    }

    expect(executableLines(lspScript).join('\n')).not.toContain('WASM_OPT');
    expect(executableLines(releaseScript).join('\n')).not.toContain('WASM_OPT');
    expect(activeLines(lspScript).join('\n')).toMatch(/emcc\s+[^\n]*-O3/);
    expect(activeLines(releaseScript).join('\n')).toMatch(/emcc\s+[^\n]*-O3/);
  });
});
