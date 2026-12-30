import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const PATCH_WASM32 = join(SCRIPTS_DIR, 'patch-wasm32.sh');
const PATCH_WASM64 = join(SCRIPTS_DIR, 'patch-wasm64.sh');
const WASM64_PROFILE = join(SCRIPTS_DIR, 'lib', 'wasm64-linker-profile.sh');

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

const dirs: string[] = [];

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
    expect(patched).not.toContain('-msimd128');
    expect(patched).not.toContain('-mextended-const');
    expect(patched).not.toContain('-sWASM_LEGACY_EXCEPTIONS=0');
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
    expect(patched).toContain('-sEXIT_RUNTIME=0');
    const arch = '-sMEMORY64=1 -mtail-call -msimd128 -mextended-const -sWASM_LEGACY_EXCEPTIONS=0';
    expect(patched).toContain(`'-DCMAKE_C_FLAGS=${arch}'`);
    expect(patched).toContain(`'-DCMAKE_CXX_FLAGS=${arch}'`);
    expect(patched).toContain(`'-DCMAKE_EXE_LINKER_FLAGS=${arch}'`);
    expect(patched).toContain(`emcc ${arch} -c -O3`);
    expect(patched).toContain(`emcc ${arch} -O3 -pthread`);
    expect(patched).not.toContain('-sMALLOC=mimalloc');
    expect(patched).not.toContain('-sPROXY_TO_PTHREAD=1');
  });

  it('wasm64-linker-profile.sh supplies shared defaults and link-wasm64-*.sh reconcile flags and comments', () => {
    const profileScript = readFileSync(WASM64_PROFILE, 'utf8');
    const lspScript = readFileSync(join(SCRIPTS_DIR, 'link-wasm64-lsp.sh'), 'utf8');
    const releaseScript = readFileSync(join(SCRIPTS_DIR, 'link-wasm64-release.sh'), 'utf8');
    const patch64Script = readFileSync(PATCH_WASM64, 'utf8');

    expect(profileScript).toContain('WASM64_OPT_LEVEL="-O3"');
    for (const [name, src] of [
      ['link-wasm64-lsp.sh', lspScript],
      ['link-wasm64-release.sh', releaseScript],
      ['patch-wasm64.sh', patch64Script],
    ]) {
      expect(src, `${name} must source lib/wasm64-linker-profile.sh`).toContain(
        'lib/wasm64-linker-profile.sh',
      );
    }

    // Check comment reconciliation with adapt-glue.ts Patch 5 (fail-fast synchronous throw, no on-demand spawn).
    expect(lspScript).toContain('adapt-glue.ts');
    expect(lspScript).toContain('getNewWorker()');
    expect(lspScript).not.toContain('仍会按需创建新线程');

    const dumpFlags = (overrides: string) =>
      execFileSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          `source "$1"; ${overrides}; wasm64_build_link_flags; printf '%s\\n' "$WASM64_OPT_LEVEL" "\${WASM64_ARCH_FLAGS[@]}" "\${WASM64_LINK_FLAGS[@]}"`,
          '--',
          WASM64_PROFILE,
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split(/\r?\n/);

    const lspFlags = dumpFlags(
      'WASM64_INITIAL_MEMORY=268435456; WASM64_DEFAULT_PTHREAD_STACK_SIZE=33554432; WASM64_PTHREAD_POOL_SIZE=16; WASM64_MALLOC=mimalloc; WASM64_PROXY_TO_PTHREAD=1',
    );
    expect(lspFlags).toContain('-O3');
    expect(lspFlags).toContain('-sMEMORY64=1');
    expect(lspFlags).toContain('-mtail-call');
    expect(lspFlags).toContain('-msimd128');
    expect(lspFlags).toContain('-mextended-const');
    expect(lspFlags).toContain('-sWASM_LEGACY_EXCEPTIONS=0');
    expect(lspFlags).toContain('-sINITIAL_MEMORY=268435456');
    expect(lspFlags).toContain('-sMAXIMUM_MEMORY=17179869184');
    expect(lspFlags).toContain('-sDEFAULT_PTHREAD_STACK_SIZE=33554432');
    expect(lspFlags).toContain('-sPTHREAD_POOL_SIZE=16');
    expect(lspFlags).toContain('-sMALLOC=mimalloc');
    expect(lspFlags).toContain('-sBINARYEN_EXTRA_PASSES=--one-caller-inline-max-function-size=20');
    expect(lspFlags).toContain('-sPROXY_TO_PTHREAD=1');

    const releaseFlags = dumpFlags('WASM64_PROXY_TO_PTHREAD=0');
    expect(releaseFlags).toContain('-O3');
    expect(releaseFlags).toContain('-msimd128');
    expect(releaseFlags).toContain('-mextended-const');
    expect(releaseFlags).toContain('-sWASM_LEGACY_EXCEPTIONS=0');
    expect(releaseFlags).toContain('-sINITIAL_MEMORY=536870912');
    expect(releaseFlags).toContain('-sMAXIMUM_MEMORY=17179869184');
    expect(releaseFlags).toContain('-sDEFAULT_PTHREAD_STACK_SIZE=67108864');
    expect(releaseFlags).toContain('-sPTHREAD_POOL_SIZE=8');
    expect(releaseFlags).toContain('-sMALLOC=mimalloc');
    expect(releaseFlags).toContain(
      '-sBINARYEN_EXTRA_PASSES=--one-caller-inline-max-function-size=20',
    );
    expect(releaseFlags).not.toContain('-sPROXY_TO_PTHREAD=1');

    const baseFlags = dumpFlags(
      'WASM64_INITIAL_MEMORY=2147483648; WASM64_MALLOC=""; WASM64_ONE_CALLER_INLINE_MAX_SIZE=""',
    );
    expect(baseFlags).toContain('-msimd128');
    expect(baseFlags).toContain('-mextended-const');
    expect(baseFlags).toContain('-sWASM_LEGACY_EXCEPTIONS=0');
    expect(baseFlags).toContain('-sINITIAL_MEMORY=2147483648');
    expect(baseFlags).toContain('-sMAXIMUM_MEMORY=17179869184');
    expect(baseFlags.some((flag) => flag.startsWith('-sMALLOC='))).toBe(false);
    expect(baseFlags.some((flag) => flag.startsWith('-sBINARYEN_EXTRA_PASSES='))).toBe(false);
    expect(baseFlags).not.toContain('-sPROXY_TO_PTHREAD=1');
  });

  it('build-wasm64-gmp.sh compiles static GMP with -sMEMORY64=1, -msimd128, and -mextended-const', () => {
    const gmpScript = readFileSync(join(SCRIPTS_DIR, 'build-wasm64-gmp.sh'), 'utf8');
    expect(gmpScript).toContain('CFLAGS="-O2 -sMEMORY64=1 -msimd128 -mextended-const"');
  });

  it('link-wasm64-lsp.sh, link-wasm64-release.sh, and patch-wasm32.sh do not invoke wasm-opt with --all-features', () => {
    const lspScript = readFileSync(join(SCRIPTS_DIR, 'link-wasm64-lsp.sh'), 'utf8');
    const releaseScript = readFileSync(join(SCRIPTS_DIR, 'link-wasm64-release.sh'), 'utf8');
    const patch32Script = readFileSync(PATCH_WASM32, 'utf8');

    const activeLines = (src: string) =>
      src
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));

    const executableLines = (src: string) =>
      activeLines(src).filter((line) => !line.startsWith('echo '));

    for (const [name, src] of [
      ['link-wasm64-lsp.sh', lspScript],
      ['link-wasm64-release.sh', releaseScript],
      ['patch-wasm32.sh', patch32Script],
    ] as const) {
      const code = executableLines(src).join('\n');
      expect(code, `${name} must not invoke wasm-opt with --all-features`).not.toMatch(
        /wasm-opt[^\n]*--all-features/,
      );
    }

    expect(executableLines(lspScript).join('\n')).not.toContain('WASM_OPT');
    expect(executableLines(releaseScript).join('\n')).not.toContain('WASM_OPT');
    expect(activeLines(lspScript).join('\n')).toMatch(/emcc\s+[^\n]*(?:-O3|\$WASM64_OPT_LEVEL)/);
    expect(activeLines(releaseScript).join('\n')).toMatch(
      /emcc\s+[^\n]*(?:-O3|\$WASM64_OPT_LEVEL)/,
    );
  });
});
