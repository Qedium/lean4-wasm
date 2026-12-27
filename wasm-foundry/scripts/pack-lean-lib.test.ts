import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { CliError } from './lib/cli.ts';
import { packLibrary } from './pack-lean-lib.ts';

describe('packLibrary', () => {
  it('按分片大小切分并通过 zstd 往返无损还原跨片文件', () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-lean-lib-'));
    const libDir = join(root, 'lib');
    const outDir = join(root, 'out');
    mkdirSync(join(libDir, 'Mathlib', 'Order'), { recursive: true });
    writeFileSync(join(libDir, 'Init.olean'), Buffer.from('0123456789'));
    writeFileSync(join(libDir, 'Mathlib', 'Order', 'Basic.olean'), Buffer.from('abcdefghijkl'));

    const result = packLibrary({
      libDir,
      files: ['Init.olean', 'Mathlib/Order/Basic.olean'],
      outDir,
      prefix: 'lean-test',
      chunkBytes: 12,
    });

    expect(result.files).toBe(2);
    expect(result.rawBytes).toBe(22);
    expect(result.chunks).toHaveLength(2);

    const index = JSON.parse(readFileSync(join(outDir, 'lean-test.index.json'), 'utf8')) as {
      chunks: Array<{ path: string; offset: number; uncompressedBytes: number }>;
      files: Array<{ path: string; offset: number; bytes: number }>;
    };
    expect(index.chunks.map((c) => c.uncompressedBytes)).toEqual([12, 10]);

    const restoredChunks = result.receipts.map((receipt) => {
      const zst = readFileSync(join(outDir, receipt.name));
      expect(createHash('sha256').update(zst).digest('hex')).toBe(receipt.sha256);
      const raw = zstdDecompressSync(zst);
      expect(raw.byteLength).toBe(receipt.uncompressedBytes);
      expect(createHash('sha256').update(raw).digest('hex')).toBe(receipt.uncompressedSha256);
      return raw;
    });
    const full = Buffer.concat(restoredChunks);
    const basicEntry = index.files[1]!;
    expect(
      full.subarray(basicEntry.offset, basicEntry.offset + basicEntry.bytes).toString('utf8'),
    ).toBe('abcdefghijkl');
  });

  it('拒绝空清单或非法 chunkBytes', () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-lean-invalid-'));
    const libDir = join(root, 'lib');
    mkdirSync(libDir);
    expect(() => packLibrary({ libDir, files: [], outDir: join(root, 'out') })).toThrowError(
      CliError,
    );
    expect(() =>
      packLibrary({ libDir, files: ['Init.olean'], outDir: join(root, 'out'), chunkBytes: 0 }),
    ).toThrowError(CliError);
    expect(() =>
      packLibrary({ libDir, files: ['Init.olean'], outDir: join(root, 'out'), level: 99 }),
    ).toThrowError(CliError);
  });

  it('拒绝清单中的路径遍历段或绝对路径并抛出 CliError', () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-lean-traversal-'));
    const libDir = join(root, 'lib');
    mkdirSync(libDir);
    writeFileSync(join(root, 'secret.olean'), Buffer.from('top-secret'));
    writeFileSync(join(libDir, 'Init.olean'), Buffer.from('ok'));

    for (const badPath of ['../secret.olean', '/etc/passwd', 'Mathlib/../Init.olean', '']) {
      expect(() =>
        packLibrary({ libDir, files: [badPath], outDir: join(root, 'out') }),
      ).toThrowError(CliError);
    }
  });

  it('拒绝非法或包含路径遍历的 prefix 并在创建 outDir 前抛出 CliError', () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-lean-prefix-'));
    const libDir = join(root, 'lib');
    mkdirSync(libDir);
    writeFileSync(join(libDir, 'Init.olean'), Buffer.from('ok'));

    for (const badPrefix of ['../evil', 'a/b', 'a\\b', '.hidden', '', 'bad prefix', '-leading']) {
      const outDir = join(root, 'out-should-not-exist');
      expect(() =>
        packLibrary({ libDir, files: ['Init.olean'], outDir, prefix: badPrefix }),
      ).toThrowError(CliError);
      expect(existsSync(outDir)).toBe(false);
    }

    const okOutDir = join(root, 'out-ok');
    const okResult = packLibrary({
      libDir,
      files: ['Init.olean'],
      outDir: okOutDir,
      prefix: 'lean_v1.2-64',
    });
    expect(okResult.files).toBe(1);
    expect(existsSync(join(okOutDir, 'lean_v1.2-64.index.json'))).toBe(true);
    expect(existsSync(join(okOutDir, 'lean_v1.2-64-receipt.json'))).toBe(true);
  });
});
