import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_SUFFIXES,
  CORE_ROOTS,
  DEFAULT_CHUNK_BYTES,
  SUFFIX_RANK,
} from './lean-module-constants.ts';

describe('CORE_ROOTS', () => {
  it('仅包含随基础运行时发布的 Init/Std/Lean/Lake 根', () => {
    expect([...CORE_ROOTS].sort()).toEqual(['Init', 'Lake', 'Lean', 'Std']);
  });
});

describe('ARTIFACT_SUFFIXES / SUFFIX_RANK', () => {
  it('保留全部六类编译产物且排序权重与声明顺序一致', () => {
    expect(ARTIFACT_SUFFIXES).toEqual([
      '.olean',
      '.olean.server',
      '.olean.private',
      '.ilean',
      '.ir',
      '.ir.sig',
    ]);
    expect(new Set(ARTIFACT_SUFFIXES).size).toBe(6);
    ARTIFACT_SUFFIXES.forEach((suffix, index) => {
      expect(SUFFIX_RANK.get(suffix)).toBe(index);
    });
    expect(SUFFIX_RANK.get('.unknown')).toBeUndefined();
  });
});

describe('DEFAULT_CHUNK_BYTES', () => {
  it('默认分片大小统一为 48 MiB', () => {
    expect(DEFAULT_CHUNK_BYTES).toBe(48 * 1024 * 1024);
    expect(DEFAULT_CHUNK_BYTES).toBe(50331648);
  });
});
