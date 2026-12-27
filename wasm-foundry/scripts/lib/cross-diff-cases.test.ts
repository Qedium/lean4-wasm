import { describe, expect, it } from 'vitest';
import { CROSS_DIFF_CORPUS, selectCrossDiffCases } from './cross-diff-cases.ts';
import type { CrossDiffCase, CrossDiffCategory, CrossDiffSuite } from './cross-diff-types.ts';

const VALID_SUITES: readonly CrossDiffSuite[] = ['init', 'extended', 'mathlib'];
const VALID_CATEGORIES: readonly CrossDiffCategory[] = [
  'core-proof',
  'recursion-stack',
  'memory-alloc',
  'multi-file',
  'error-diagnostic',
  'mathlib-tactic',
];

describe('CROSS_DIFF_CORPUS 不变量', () => {
  it('所有用例的 id 唯一且非空', () => {
    const ids = CROSS_DIFF_CORPUS.map((entry) => entry.id);
    for (const id of ids) {
      expect(id.trim()).not.toBe('');
    }
    expect(new Set(ids).size).toBe(CROSS_DIFF_CORPUS.length);
  });

  it('suite 与 category 均属于合法枚举', () => {
    for (const entry of CROSS_DIFF_CORPUS) {
      expect(VALID_SUITES).toContain(entry.suite);
      expect(VALID_CATEGORIES).toContain(entry.category);
      expect(entry.description.trim()).not.toBe('');
      expect(entry.fileName.trim()).not.toBe('');
    }
  });

  it('每个用例代码体非空，并可覆盖完整语料统计', () => {
    for (const entry of CROSS_DIFF_CORPUS) {
      expect(entry.code.trim()).not.toBe('');
    }
    expect(CROSS_DIFF_CORPUS).toHaveLength(37);

    const bySuite = new Map<string, number>();
    const byCategory = new Map<string, number>();
    for (const entry of CROSS_DIFF_CORPUS) {
      bySuite.set(entry.suite, (bySuite.get(entry.suite) ?? 0) + 1);
      byCategory.set(entry.category, (byCategory.get(entry.category) ?? 0) + 1);
    }
    expect(Object.fromEntries(bySuite)).toEqual({ init: 31, extended: 3, mathlib: 3 });
    expect(Object.fromEntries(byCategory)).toEqual({
      'core-proof': 10,
      'recursion-stack': 10,
      'memory-alloc': 5,
      'multi-file': 4,
      'error-diagnostic': 5,
      'mathlib-tactic': 3,
    });
  });

  it('辅助模块名与三斜线标记字段保持结构完整', () => {
    const helpers = CROSS_DIFF_CORPUS.flatMap((entry) =>
      entry.helperModules ? Object.entries(entry.helperModules) : [],
    );
    expect(helpers.length).toBeGreaterThan(0);
    for (const [name, code] of helpers) {
      expect(name.endsWith('.lean')).toBe(true);
      expect(code.trim()).not.toBe('');
    }
  });

  it('拒绝用例声明错误类别，正例不残留错误类别矛盾字段', () => {
    for (const entry of CROSS_DIFF_CORPUS) {
      if (entry.expectOk) {
        expect(entry.expectErrorCategory).toBeUndefined();
      } else {
        expect(entry.expectErrorCategory).toBeDefined();
      }
      if (entry.expectErrorLine !== undefined) {
        expect(Number.isInteger(entry.expectErrorLine)).toBe(true);
        expect(entry.expectErrorLine).toBeGreaterThan(0);
      }
      if (entry.expectOutputs !== undefined) {
        expect(entry.expectOutputs.length).toBeGreaterThan(0);
        for (const output of entry.expectOutputs) {
          expect(output.length).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe('selectCrossDiffCases', () => {
  it("suite='all' 返回完整语料且无丢失或重复", () => {
    const all = selectCrossDiffCases('all');
    expect(all).toHaveLength(CROSS_DIFF_CORPUS.length);
    expect(all.map((entry) => entry.id)).toEqual(CROSS_DIFF_CORPUS.map((entry) => entry.id));
    expect(new Set(all.map((entry) => entry.id)).size).toBe(CROSS_DIFF_CORPUS.length);
  });

  it("suite='init' 与 'extended' 返回精确子集", () => {
    const init = selectCrossDiffCases('init');
    const extended = selectCrossDiffCases('extended');

    expect(init).toHaveLength(31);
    expect(extended).toHaveLength(34);
    expect(init.every((entry) => entry.suite === 'init')).toBe(true);
    expect(extended.every((entry) => entry.suite !== 'mathlib')).toBe(true);
    expect(extended.some((entry) => entry.suite === 'extended')).toBe(true);
    expect(extended.some((entry) => entry.suite === 'mathlib')).toBe(false);

    const extendedIds = new Set(extended.map((entry) => entry.id));
    for (const entry of init) {
      expect(extendedIds.has(entry.id)).toBe(true);
    }
    const mathlib = CROSS_DIFF_CORPUS.filter((entry) => entry.suite === 'mathlib');
    expect(mathlib).toHaveLength(3);
    for (const entry of mathlib) {
      expect(extendedIds.has(entry.id)).toBe(false);
    }
  });

  it('按 filterIds 精确过滤并保持语料顺序', () => {
    const selected = selectCrossDiffCases('all', [
      'mathlib_ring_tactic',
      'init_gmp_pow2_100',
      'init_gmp_pow2_100',
    ]);
    expect(selected.map((entry) => entry.id)).toEqual(['init_gmp_pow2_100', 'mathlib_ring_tactic']);

    const emptyFilter = selectCrossDiffCases('init', []);
    expect(emptyFilter.map((entry) => entry.id)).toEqual(
      selectCrossDiffCases('init').map((entry) => entry.id),
    );
  });

  it('filterIds 不存在于所选 suite 时抛出包含缺失 id 的错误', () => {
    expect(() => selectCrossDiffCases('init', ['does_not_exist'])).toThrow(
      /未找到指定的跨端差分用例: does_not_exist/,
    );
    expect(() => selectCrossDiffCases('init', ['mathlib_ring_tactic'])).toThrow(
      /mathlib_ring_tactic/,
    );
    expect(() => selectCrossDiffCases('all', ['ghost_a', 'ghost_b'])).toThrow(/ghost_a, ghost_b/);
  });

  it('重复调用结果稳定且过滤结果数组互不共享可变引用', () => {
    const first = selectCrossDiffCases('init');
    const second = selectCrossDiffCases('init');
    expect(first.map((entry) => entry.id)).toEqual(second.map((entry) => entry.id));
    expect(first).not.toBe(second);

    const filtered = selectCrossDiffCases('init', ['init_platform_64bit']);
    expect(filtered).toHaveLength(1);
    (filtered as CrossDiffCase[]).pop();
    expect(selectCrossDiffCases('init', ['init_platform_64bit'])).toHaveLength(1);
    expect(CROSS_DIFF_CORPUS.some((entry) => entry.id === 'init_platform_64bit')).toBe(true);
  });
});
