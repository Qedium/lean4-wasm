import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, zstdDecompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = 'scripts/package-runtime-assets.mjs';
let work;
let artifact;

const run = () =>
  execFileSync(
    process.execPath,
    [
      script,
      `--artifact=${artifact}`,
      '--lean-version=9.9.9',
      '--revision=abc123',
      '--fallback-base=https://example.com/releases/download/runtime-v9.9.9/',
      `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
      '--ref=refs/heads/main',
    ],
    { cwd: process.cwd(), stdio: 'pipe' },
  );

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'lean-package-test-'));
  artifact = join(work, 'artifact');
  mkdirSync(artifact);
  writeFileSync(join(artifact, 'lean.wasm.gz'), gzipSync(Buffer.from('wasm-bytes')));
  writeFileSync(join(artifact, 'lean-init-00.pack.gz'), gzipSync(Buffer.from('pack-0')));
  writeFileSync(join(artifact, 'lean.mjs'), 'export {};');
  writeFileSync(join(artifact, 'lean-init.index.json'), '{"modules":[]}');
  writeFileSync(join(artifact, 'producer-receipt.json'), '{"schemaVersion":1}');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
});

describe('package-runtime-assets', () => {
  it('creates zstd assets, a candidate manifest and checksums', () => {
    run();

    const manifest = JSON.parse(readFileSync(join(artifact, 'runtime-manifest.json'), 'utf8'));
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.arch).toBe('wasm32');
    expect(manifest.leanVersion).toBe('9.9.9');
    expect(manifest.runtime).toBe('Lean 9.9.9 Init');
    expect(manifest.cacheKey).toMatch(/^z[0-9a-f]{8}$/);
    expect(manifest.mirror.prefix).toBe(`wasm-lean4/9.9.9-${manifest.cacheKey}`);
    expect(manifest.assets).toHaveLength(6);

    const assetManifest = JSON.parse(readFileSync(join(artifact, 'asset-manifest.json'), 'utf8'));
    expect(assetManifest).toMatchObject({
      schemaVersion: 1,
      arch: 'wasm32',
      leanVersion: '9.9.9',
      cacheKey: manifest.cacheKey,
    });

    const byName = (name) => manifest.assets.find((asset) => asset.name === name);
    const wasm = byName('lean.wasm.gz.bin');
    const runner = byName('runner-worker.js');
    if (!wasm || !runner) throw new Error('manifest missing expected asset');

    expect(wasm).toMatchObject({
      key: `wasm-lean4/9.9.9-${manifest.cacheKey}/lean.wasm.gz.bin`,
      source: 'lean.wasm.gz',
      encoding: 'zstd',
      ranged: true,
      contentType: 'application/octet-stream',
    });
    expect(zstdDecompressSync(readFileSync(join(artifact, 'lean.wasm.gz.bin'))).toString()).toBe(
      'wasm-bytes',
    );
    expect(runner.local).toBe('scripts/assets/runner-worker.js');

    const sums = readFileSync(join(artifact, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sums).toHaveLength(6);
    for (const asset of manifest.assets) {
      expect(sums.some((line) => line.endsWith(`  ${asset.name}`))).toBe(true);
    }
  });

  it('orders high-numbered packs before runner-worker.js without collision', () => {
    writeFileSync(join(artifact, 'lean-init-45.pack.gz'), gzipSync(Buffer.from('pack-45')));
    writeFileSync(join(artifact, 'lean-init-95.pack.gz'), gzipSync(Buffer.from('pack-95')));
    run();

    const manifest = JSON.parse(readFileSync(join(artifact, 'runtime-manifest.json'), 'utf8'));
    const names = manifest.assets.map((asset) => asset.name);
    const idx0 = names.indexOf('lean-init-00.pack.gz.bin');
    const idx45 = names.indexOf('lean-init-45.pack.gz.bin');
    const idx95 = names.indexOf('lean-init-95.pack.gz.bin');
    const idxRunner = names.indexOf('runner-worker.js');
    expect(idx0).toBeGreaterThan(-1);
    expect(idx0).toBeLessThan(idx45);
    expect(idx45).toBeLessThan(idx95);
    expect(idx95).toBeLessThan(idxRunner);
  });

  it('fails when --lean-version is omitted instead of falling back to 4.35.0', () => {
    let error;
    try {
      execFileSync(
        process.execPath,
        [
          script,
          `--artifact=${artifact}`,
          '--revision=abc123',
          `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
          '--ref=refs/heads/main',
        ],
        { cwd: process.cwd(), stdio: 'pipe' },
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeTruthy();
    expect(String(error?.stderr ?? error?.message ?? '')).toContain('--lean-version');
  });

  it('fails when a required asset is missing', () => {
    rmSync(join(artifact, 'lean.mjs'));

    let error;
    try {
      run();
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeTruthy();
    expect(String(error?.stderr ?? error?.message ?? '')).toContain('lean.mjs');
  });

  it('routes exp/* ref to staging prefix via --ref or GITHUB_REF', () => {
    execFileSync(
      process.execPath,
      [
        script,
        `--artifact=${artifact}`,
        '--lean-version=9.9.9',
        '--revision=abc123',
        `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
        '--ref=refs/heads/exp/audit-102',
      ],
      { cwd: process.cwd(), stdio: 'pipe' },
    );
    const staged = JSON.parse(readFileSync(join(artifact, 'runtime-manifest.json'), 'utf8'));
    expect(staged.mirror.prefix).toBe(`wasm-lean4-staging/exp-audit-102/9.9.9-${staged.cacheKey}`);
    expect(staged.assets[0].key.startsWith('wasm-lean4-staging/exp-audit-102/')).toBe(true);

    execFileSync(
      process.execPath,
      [
        script,
        `--artifact=${artifact}`,
        '--lean-version=9.9.9',
        '--revision=abc123',
        `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
      ],
      {
        cwd: process.cwd(),
        stdio: 'pipe',
        env: { ...process.env, GITHUB_REF: 'refs/heads/exp/env-102' },
      },
    );
    const envStaged = JSON.parse(readFileSync(join(artifact, 'runtime-manifest.json'), 'utf8'));
    expect(envStaged.mirror.prefix).toBe(
      `wasm-lean4-staging/exp-env-102/9.9.9-${envStaged.cacheKey}`,
    );
  });

  it('defaults to production prefix when --ref and GITHUB_REF are unset, and rejects untrusted refs', () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.GITHUB_REF;
    execFileSync(
      process.execPath,
      [
        script,
        `--artifact=${artifact}`,
        '--lean-version=9.9.9',
        '--revision=abc123',
        `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
      ],
      { cwd: process.cwd(), stdio: 'pipe', env: cleanEnv },
    );
    const localManifest = JSON.parse(readFileSync(join(artifact, 'runtime-manifest.json'), 'utf8'));
    expect(localManifest.mirror.prefix).toBe(`wasm-lean4/9.9.9-${localManifest.cacheKey}`);

    let error;
    try {
      execFileSync(
        process.execPath,
        [
          script,
          `--artifact=${artifact}`,
          '--lean-version=9.9.9',
          '--revision=abc123',
          `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
          '--ref=refs/heads/feature/untrusted',
        ],
        { cwd: process.cwd(), stdio: 'pipe', env: cleanEnv },
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeTruthy();
    expect(error.status).not.toBe(0);
    expect(String(error.stderr ?? error.message ?? '')).toContain('refs/heads/main');
  });

  it('normalizes trailing slash and rejects traversal or empty segments in explicit prefixes', () => {
    execFileSync(
      process.execPath,
      [
        script,
        `--artifact=${artifact}`,
        '--lean-version=9.9.9',
        '--revision=abc123',
        `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
        '--key-prefix=wasm-lean4/9.9.9-custom/',
        '--mirror-prefix=wasm-lean4/9.9.9-mirror/',
      ],
      { cwd: process.cwd(), stdio: 'pipe' },
    );
    const okManifest = JSON.parse(readFileSync(join(artifact, 'runtime-manifest.json'), 'utf8'));
    expect(okManifest.assets[0].key).toMatch(/^wasm-lean4\/9\.9\.9-custom\//);
    expect(okManifest.mirror.prefix).toBe('wasm-lean4/9.9.9-mirror');

    for (const [flag, bad] of [
      ['--key-prefix', 'wasm-lean4/../../escape'],
      ['--key-prefix', '/leading/slash'],
      ['--key-prefix', 'wasm-lean4//double'],
      ['--mirror-prefix', 'wasm-lean4/./dot'],
    ]) {
      let error;
      try {
        execFileSync(
          process.execPath,
          [
            script,
            `--artifact=${artifact}`,
            '--lean-version=9.9.9',
            '--revision=abc123',
            `--manifest-out=${join(artifact, 'runtime-manifest.json')}`,
            `${flag}=${bad}`,
          ],
          { cwd: process.cwd(), stdio: 'pipe' },
        );
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeTruthy();
    }
  });
});
