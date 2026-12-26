import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliError } from './lib/cli.ts';
import { packageWasm64Extensions } from './package-wasm64-extensions.ts';
import { packageWasm64Runtime } from './package-wasm64-runtime.ts';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('packageWasm64Runtime', () => {
  it('产出实验性 wasm64 清单、SHA256SUMS 与校验后的分片资源', () => {
    const root = mkdtempSync(join(tmpdir(), 'pkg-w64-'));
    dirs.push(root);

    const gluePath = join(root, 'lean-lsp-adapted.mjs');
    const wasmPath = join(root, 'lean-lsp.wasm');
    const wasmZstPath = join(root, 'lean-lsp.wasm.zst');
    const libDir = join(root, 'lib');
    const outDir = join(root, 'out');

    mkdirSync(join(libDir, 'Init'), { recursive: true });
    writeFileSync(gluePath, 'export default function createLean() {}\n');
    writeFileSync(wasmPath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    writeFileSync(wasmZstPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02]));
    writeFileSync(join(libDir, 'Init.olean'), 'init-olean');
    writeFileSync(join(libDir, 'Init', 'Core.olean'), 'core-olean');

    const manifest = packageWasm64Runtime({
      gluePath,
      wasmPath,
      wasmZstPath,
      libDir,
      outDir,
      level: 1,
      chunkBytes: 16,
      ref: 'refs/heads/main',
    });

    expect(manifest.experimental).toBe(true);
    expect(manifest.arch).toBe('wasm64');
    expect(manifest.cacheKey).toMatch(/^w64-[0-9a-f]{8}$/);
    expect(manifest.mirror).toEqual({
      label: '魔搭镜像（国内）',
      baseUrl: 'https://modelscope.cn/datasets/HQZMSu/lean4-assets/resolve/master/',
      prefix: expect.stringMatching(/^wasm-lean4\/4\.36\.0-w64-[0-9a-f]{8}$/),
    });
    expect(manifest.assets.map((a) => a.name)).toEqual([
      'lean-lsp-adapted.mjs',
      'lean-lsp.wasm.zst',
      'lean-init-64.index.json',
      'lean-init-64-00.pack.zst.bin',
      'lean-init-64-01.pack.zst.bin',
    ]);

    const wasmEntry = manifest.assets.find((a) => a.name === 'lean-lsp.wasm.zst');
    expect(wasmEntry?.uncompressedBytes).toBe(8);
    expect(wasmEntry?.ranged).toBe(true);
    expect(wasmEntry?.encoding).toBe('zstd');

    const sums = readFileSync(join(outDir, 'SHA256SUMS'), 'utf8');
    expect(sums).toContain('lean-lsp.wasm.zst');
    expect(sums).toContain('lean-init-64.index.json');
  });
  it('合并扩展清单：复制扩展资产、校验哈希，并纳入实际发布资产 cacheKey', () => {
    const root = mkdtempSync(join(tmpdir(), 'pkg-w64-ext-'));
    dirs.push(root);

    const gluePath = join(root, 'lean-lsp-adapted.mjs');
    const wasmPath = join(root, 'lean-lsp.wasm');
    const wasmZstPath = join(root, 'lean-lsp.wasm.zst');
    const libDir = join(root, 'lib');
    const mathlibLib = join(root, 'mathlib-lib');
    const outDir = join(root, 'out');
    const extDir = join(root, 'ext');

    mkdirSync(join(libDir, 'Init'), { recursive: true });
    mkdirSync(join(mathlibLib, 'Mathlib', 'Order'), { recursive: true });
    writeFileSync(gluePath, 'export default function createLean() {}\n');
    writeFileSync(wasmPath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    writeFileSync(wasmZstPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02]));
    writeFileSync(join(libDir, 'Init.olean'), 'init-olean');
    writeFileSync(join(mathlibLib, 'Mathlib', 'Order', 'Basic.olean'), 'mathlib-olean');

    const specPath = join(extDir, 'spec.json');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      specPath,
      JSON.stringify({
        keyPrefix: 'wasm-lean4/4.36.0-rc2-wasm64/extensions',
        level: 1,
        extensions: [
          {
            id: 'mathlib',
            label: 'Mathlib 教学子集',
            requires: [],
            lib: mathlibLib,
            roots: ['Mathlib'],
            prefix: 'lean-mathlib-64',
          },
        ],
      }),
    );
    packageWasm64Extensions({ specPath, outDir: extDir, chunkBytes: 8 });

    const base = {
      gluePath,
      wasmPath,
      wasmZstPath,
      libDir,
      outDir,
      level: 1 as const,
      chunkBytes: 16,
      ref: 'refs/heads/main',
    };
    const plain = packageWasm64Runtime(base);
    const withExtensions = packageWasm64Runtime({
      ...base,
      extensionsPath: join(extDir, 'extensions.json'),
      extensionsDir: extDir,
    });

    expect(withExtensions.cacheKey).not.toBe(plain.cacheKey);
    expect(withExtensions.cacheKey).toMatch(/^w64-[0-9a-f]{8}$/);
    expect(withExtensions.extensions?.[0]?.id).toBe('mathlib');
    expect(readFileSync(join(outDir, 'lean-mathlib-64.index.json'), 'utf8')).toContain('Mathlib');
    const sums = readFileSync(join(outDir, 'SHA256SUMS'), 'utf8');
    expect(sums).toContain('lean-mathlib-64-00.pack.zst.bin');
  });

  it('拒绝扩展清单中的越界 asset.source / asset.name 路径并规范化同路径自拷贝判定', () => {
    const root = mkdtempSync(join(tmpdir(), 'pkg-wasm64-guard-'));
    dirs.push(root);
    const gluePath = join(root, 'lean-lsp-adapted.mjs');
    const wasmPath = join(root, 'lean-lsp.wasm');
    const wasmZstPath = join(root, 'lean-lsp.wasm.zst');
    const libDir = join(root, 'lib');
    const outDir = join(root, 'out');
    const extDir = join(root, 'ext');

    mkdirSync(join(libDir, 'Init'), { recursive: true });
    mkdirSync(extDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(gluePath, 'export default function createLean() {}\n');
    writeFileSync(wasmPath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    writeFileSync(wasmZstPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02]));
    writeFileSync(join(libDir, 'Init.olean'), 'init-olean');
    writeFileSync(join(root, 'secret.bin'), 'secret');
    const payload = Buffer.from('ok-data');
    writeFileSync(join(extDir, 'good.bin'), payload);
    const payloadSha = createHash('sha256').update(payload).digest('hex');

    const base = {
      gluePath,
      wasmPath,
      wasmZstPath,
      libDir,
      outDir,
      level: 1 as const,
      chunkBytes: 16,
      ref: 'refs/heads/main',
    };

    for (const [badSource, badName] of [
      ['../secret.bin', 'good.bin'],
      ['/etc/passwd', 'good.bin'],
      ['good.bin', '../escape.bin'],
      ['good.bin', '/tmp/escape.bin'],
    ] as const) {
      const badSpec = join(extDir, 'bad-extensions.json');
      writeFileSync(
        badSpec,
        JSON.stringify([
          {
            id: 'mathlib',
            label: 'Mathlib',
            requires: [],
            assets: [
              {
                name: badName,
                key: 'k',
                source: badSource,
                bytes: payload.byteLength,
                sha256: payloadSha,
                contentType: 'application/octet-stream',
              },
            ],
          },
        ]),
      );
      expect(() =>
        packageWasm64Runtime({ ...base, extensionsPath: badSpec, extensionsDir: extDir }),
      ).toThrowError(CliError);
    }

    const sameDirSpec = join(outDir, 'same-extensions.json');
    writeFileSync(join(outDir, 'same.bin'), payload);
    writeFileSync(
      sameDirSpec,
      JSON.stringify([
        {
          id: 'mathlib',
          label: 'Mathlib',
          requires: [],
          assets: [
            {
              name: 'same.bin',
              key: 'k',
              source: 'same.bin',
              bytes: payload.byteLength,
              sha256: payloadSha,
              contentType: 'application/octet-stream',
            },
          ],
        },
      ]),
    );
    const sameResult = packageWasm64Runtime({
      ...base,
      outDir,
      extensionsPath: sameDirSpec,
      extensionsDir: join(outDir, '.'),
    });
    expect(sameResult.extensions?.[0]?.id).toBe('mathlib');
  });

  it('routes exp/* ref to staging prefix, defaults unset ref to production, and rejects untrusted refs', () => {
    const root = mkdtempSync(join(tmpdir(), 'pkg-wasm64-ref-'));
    dirs.push(root);
    const gluePath = join(root, 'lean-lsp-adapted.mjs');
    const wasmPath = join(root, 'lean-lsp.wasm');
    const wasmZstPath = join(root, 'lean-lsp.wasm.zst');
    const libDir = join(root, 'lib');
    const outDir = join(root, 'out');
    mkdirSync(join(libDir, 'Init'), { recursive: true });
    writeFileSync(gluePath, 'export default function createLean() {}\n');
    writeFileSync(wasmPath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    writeFileSync(wasmZstPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x02]));
    writeFileSync(join(libDir, 'Init.olean'), 'init-olean');

    const base = {
      gluePath,
      wasmPath,
      wasmZstPath,
      libDir,
      outDir,
      leanVersion: '4.36.0',
      level: 1 as const,
      chunkBytes: 16,
    };
    const staged = packageWasm64Runtime({ ...base, ref: 'refs/heads/exp/smoke' });
    expect(staged.mirror?.prefix).toBe(`wasm-lean4-staging/exp-smoke/4.36.0-${staged.cacheKey}`);
    expect(staged.assets[0]?.key.startsWith('wasm-lean4-staging/exp-smoke/')).toBe(true);

    const localDefault = packageWasm64Runtime(base);
    expect(localDefault.mirror?.prefix).toBe(`wasm-lean4/4.36.0-${localDefault.cacheKey}`);

    expect(() => packageWasm64Runtime({ ...base, ref: 'refs/heads/feature/untrusted' })).toThrow(
      /ref/,
    );

    for (const badPrefix of ['wasm-lean4/../evil', '/leading', 'a//b', 'a\\..\\b', '   ']) {
      expect(() => packageWasm64Runtime({ ...base, keyPrefix: badPrefix })).toThrow();
      expect(() => packageWasm64Runtime({ ...base, mirrorPrefix: badPrefix })).toThrow();
    }
    const custom = packageWasm64Runtime({
      ...base,
      keyPrefix: 'wasm-lean4/custom/',
      mirrorPrefix: 'mirror/custom/',
    });
    expect(custom.assets[0]?.key).toBe('wasm-lean4/custom/lean-lsp-adapted.mjs');
    expect(custom.mirror?.prefix).toBe('mirror/custom');
  });
});
