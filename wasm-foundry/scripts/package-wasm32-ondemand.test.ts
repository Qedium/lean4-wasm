import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildOnDemandIndex, findChunkIndex } from './package-wasm32-ondemand.ts';

let work = '';

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'lean-ondemand-pkg-test-'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
});

describe('package-wasm32-ondemand', () => {
  it('findChunkIndex 正确匹配边界并在 chunks 为空或偏移越界时显式抛错', () => {
    const chunks = [
      { path: 'chunk-00.bin', offset: 0, uncompressedBytes: 10 },
      { path: 'chunk-01.bin', offset: 10, uncompressedBytes: 20 },
    ];
    expect(findChunkIndex(0, chunks)).toBe(0);
    expect(findChunkIndex(9, chunks)).toBe(0);
    expect(findChunkIndex(10, chunks)).toBe(1);
    expect(findChunkIndex(29, chunks)).toBe(1);

    expect(() => findChunkIndex(0, [])).toThrow(/chunks 不能为空/);
    expect(() => findChunkIndex(-1, chunks)).toThrow(/超出所有 chunk 范围/);
    expect(() => findChunkIndex(30, chunks)).toThrow(/超出所有 chunk 范围/);
  });

  it('indexSha256 排除 generatedAt，相同输入在不同时间戳下产出完全一致的哈希', () => {
    const srcDir = join(work, 'src');
    mkdirSync(join(srcDir, 'Foo'), { recursive: true });
    writeFileSync(join(srcDir, 'Foo.lean'), 'import Foo.Bar\n');
    writeFileSync(join(srcDir, 'Foo', 'Bar.lean'), 'import Init\n');

    const input = {
      srcDir,
      prefix: 'Foo',
      modules: ['Foo.olean', 'Foo/Bar.olean'],
      files: [
        { path: 'Foo.olean', offset: 0, bytes: 12 },
        { path: 'Foo/Bar.olean', offset: 12, bytes: 18 },
      ],
      chunks: [{ path: 'lean-foo-00.pack.gz.bin', offset: 0, uncompressedBytes: 30 }],
      chunkBytes: 64,
    };

    const idxA = buildOnDemandIndex({ ...input, generatedAt: '2026-01-01T00:00:00.000Z' });
    const idxB = buildOnDemandIndex({ ...input, generatedAt: '2026-12-21T05:00:00.000Z' });

    expect(idxA.generatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(idxB.generatedAt).toBe('2026-12-21T05:00:00.000Z');
    expect(idxA.indexSha256).toBe(idxB.indexSha256);
    expect(idxA.indexSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('buildOnDemandIndex 在 chunks 为空或模块偏移越界时显式抛错', () => {
    const srcDir = join(work, 'src');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'Foo.lean'), 'import Init\n');

    expect(() =>
      buildOnDemandIndex({
        srcDir,
        prefix: 'Foo',
        modules: ['Foo.olean'],
        files: [{ path: 'Foo.olean', offset: 0, bytes: 10 }],
        chunks: [],
      }),
    ).toThrow(/chunks 不能为空/);

    expect(() =>
      buildOnDemandIndex({
        srcDir,
        prefix: 'Foo',
        modules: ['Foo.olean'],
        files: [{ path: 'Foo.olean', offset: 100, bytes: 10 }],
        chunks: [{ path: 'lean-foo-00.pack.gz.bin', offset: 0, uncompressedBytes: 50 }],
      }),
    ).toThrow(/超出所有 chunk 范围/);
  });

  it('buildOnDemandIndex 在缺少 .lean 源文件时显式抛错并包含模块名与 srcDir', () => {
    const srcDir = join(work, 'missing-src');
    mkdirSync(srcDir, { recursive: true });

    expect(() =>
      buildOnDemandIndex({
        srcDir,
        prefix: 'Foo',
        modules: ['Foo.olean'],
        files: [{ path: 'Foo.olean', offset: 0, bytes: 10 }],
        chunks: [{ path: 'lean-foo-00.pack.gz.bin', offset: 0, uncompressedBytes: 10 }],
      }),
    ).toThrow(new RegExp(`Foo.*${srcDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  it('buildOnDemandIndex 在缺少 .olean 偏移信息时显式抛错而非默认到 chunk-0000', () => {
    const srcDir = join(work, 'missing-offset-src');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'Foo.lean'), 'import Init\n');

    expect(() =>
      buildOnDemandIndex({
        srcDir,
        prefix: 'Foo',
        modules: ['Foo.olean'],
        files: [{ path: 'Foo.ir', offset: 0, bytes: 10 }],
        chunks: [{ path: 'lean-foo-00.pack.gz.bin', offset: 0, uncompressedBytes: 10 }],
      }),
    ).toThrow(/Foo/);
  });

  it('buildOnDemandIndex 在 moduleNames 为空时显式抛错', () => {
    const srcDir = join(work, 'empty-src');
    mkdirSync(srcDir, { recursive: true });

    expect(() =>
      buildOnDemandIndex({
        srcDir,
        prefix: 'Foo',
        modules: [],
        files: [],
        chunks: [],
      }),
    ).toThrow(/模块列表为空/);
  });

  it('buildOnDemandIndex 对无根子库推导确定性零入度 roots，全环时回退到首模块', () => {
    const srcDir = join(work, 'rootless-src');
    mkdirSync(join(srcDir, 'Foo'), { recursive: true });
    writeFileSync(join(srcDir, 'Foo', 'Z.lean'), 'import Foo.B\n');
    writeFileSync(join(srcDir, 'Foo', 'A.lean'), 'import Foo.B\n');
    writeFileSync(join(srcDir, 'Foo', 'B.lean'), 'import Init\n');

    const rootless = buildOnDemandIndex({
      srcDir,
      prefix: 'Foo',
      modules: ['Foo/Z.olean', 'Foo/A.olean', 'Foo/B.olean'],
      files: [
        { path: 'Foo/A.olean', offset: 0, bytes: 10 },
        { path: 'Foo/B.olean', offset: 10, bytes: 10 },
        { path: 'Foo/Z.olean', offset: 20, bytes: 10 },
      ],
      chunks: [{ path: 'lean-foo-00.pack.gz.bin', offset: 0, uncompressedBytes: 30 }],
    });
    expect(rootless.roots).toEqual(['Foo.A', 'Foo.Z']);

    // 所有模块均处于环中（入度均 > 0）时，确定性回退到排序后的首模块
    writeFileSync(join(srcDir, 'Foo', 'A.lean'), 'import Foo.B\n');
    writeFileSync(join(srcDir, 'Foo', 'B.lean'), 'import Foo.A\n');
    const cyclic = buildOnDemandIndex({
      srcDir,
      prefix: 'Foo',
      modules: ['Foo/B.olean', 'Foo/A.olean'],
      files: [
        { path: 'Foo/A.olean', offset: 0, bytes: 10 },
        { path: 'Foo/B.olean', offset: 10, bytes: 10 },
      ],
      chunks: [{ path: 'lean-foo-00.pack.gz.bin', offset: 0, uncompressedBytes: 20 }],
    });
    expect(cyclic.roots).toEqual(['Foo.A']);
  });
});
