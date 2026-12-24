import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packLibrary } from '../pack-lean-lib.ts';
import { collectExtensionRoots, unpackPackedLib } from './unpack-packed-lib.ts';

const dirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'unpack-packed-lib-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('collectExtensionRoots', () => {
  it('excludes Init/Std/Lean/Lake and preserves Mathlib plus transitive Lake roots like Batteries and Qq', () => {
    const libDir = makeTempDir();
    for (const rel of [
      'Init.olean',
      'Init/Prelude.olean',
      'Std/Data/HashMap.olean',
      'Lean/CoreM.olean',
      'Lake.olean',
      'Batteries.olean',
      'Batteries/Control/ForInStep.olean',
      'Qq/Macro.olean',
      'Mathlib.olean',
      'Mathlib/Tactic/Basic.olean',
    ]) {
      const full = join(libDir, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, rel);
    }

    expect(collectExtensionRoots(libDir)).toEqual(['Batteries', 'Mathlib', 'Qq']);
  });
});

describe('unpackPackedLib', () => {
  it('round-trips chunked zstd packs back to the exact file tree', () => {
    const src = makeTempDir();
    const packedDir = makeTempDir();
    const unpackedDir = makeTempDir();

    const files = ['Batteries/Basic.olean', 'Mathlib/Tactic/Basic.olean', 'Mathlib.olean'];
    for (const rel of files) {
      const full = join(src, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, `payload:${rel}`);
    }

    packLibrary({
      libDir: src,
      files,
      outDir: packedDir,
      prefix: 'lean-mathlib-64',
      chunkBytes: 32,
      level: 1,
    });

    const result = unpackPackedLib({
      indexPath: join(packedDir, 'lean-mathlib-64.index.json'),
      outDir: unpackedDir,
    });

    expect(result.files).toBe(3);
    for (const rel of files) {
      expect(readFileSync(join(unpackedDir, rel), 'utf8')).toBe(`payload:${rel}`);
    }
  });

  it('rejects path traversal in chunk.path and entry.path as well as invalid offsets', () => {
    const src = makeTempDir();
    const packedDir = makeTempDir();
    const outDir = makeTempDir();
    writeFileSync(join(src, 'Mathlib.olean'), 'payload');
    packLibrary({
      libDir: src,
      files: ['Mathlib.olean'],
      outDir: packedDir,
      prefix: 'lean-mathlib-64',
      chunkBytes: 32,
      level: 1,
    });
    const indexPath = join(packedDir, 'lean-mathlib-64.index.json');
    const validIndex = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      chunks: Array<{ path: string; uncompressedBytes: number }>;
      files: Array<{ path: string; offset: number; bytes: number }>;
    };

    // 1. chunk.path traversal
    const badChunkIndex = join(packedDir, 'bad-chunk.index.json');
    writeFileSync(
      badChunkIndex,
      JSON.stringify({
        ...validIndex,
        chunks: [{ ...validIndex.chunks[0]!, path: '../escape.pack' }],
      }),
    );
    expect(() => unpackPackedLib({ indexPath: badChunkIndex, outDir })).toThrow(/chunk\.path/);

    // 2. entry.path traversal & null byte
    for (const badPath of ['../outside.olean', 'Mathlib\0.olean', '/abs/path.olean']) {
      const badEntryIndex = join(packedDir, 'bad-entry.index.json');
      writeFileSync(
        badEntryIndex,
        JSON.stringify({
          ...validIndex,
          files: [{ ...validIndex.files[0]!, path: badPath }],
        }),
      );
      expect(() => unpackPackedLib({ indexPath: badEntryIndex, outDir })).toThrow(/entry\.path/);
    }

    // 3. negative / non-integer / out-of-bounds offsets
    for (const badSlice of [
      { offset: -1, bytes: 2 },
      { offset: 0, bytes: -1 },
      { offset: 0.5, bytes: 2 },
      { offset: 5, bytes: 10 },
    ]) {
      const badOffsetIndex = join(packedDir, 'bad-offset.index.json');
      writeFileSync(
        badOffsetIndex,
        JSON.stringify({
          ...validIndex,
          files: [{ ...validIndex.files[0]!, ...badSlice }],
        }),
      );
      expect(() => unpackPackedLib({ indexPath: badOffsetIndex, outDir })).toThrow(/文件偏移越界/);
    }
  });
});
