import { describe, expect, it } from 'vitest';
import {
  CURATED_UPSTREAM_FAIL_TESTS,
  CURATED_UPSTREAM_TESTS,
  NEGATIVE_CORPUS_CASES,
  buildDeepStressCorpus,
  buildDifferentialCorpus,
} from './patch-equivalence-corpus.ts';

describe('上游回归清单不变量', () => {
  it('正向清单非空、无重复且均为 tests/elab 下的 .lean 路径', () => {
    expect(CURATED_UPSTREAM_TESTS.length).toBeGreaterThan(0);
    for (const rel of CURATED_UPSTREAM_TESTS) {
      expect(rel.trim()).toBe(rel);
      expect(rel).not.toBe('');
      expect(rel.startsWith('tests/elab/')).toBe(true);
      expect(rel.endsWith('.lean')).toBe(true);
    }
    expect(new Set(CURATED_UPSTREAM_TESTS).size).toBe(CURATED_UPSTREAM_TESTS.length);
  });

  it('反向清单非空、无重复且均为 tests/elab_fail 下的 .lean 路径', () => {
    expect(CURATED_UPSTREAM_FAIL_TESTS.length).toBeGreaterThan(0);
    for (const rel of CURATED_UPSTREAM_FAIL_TESTS) {
      expect(rel.trim()).toBe(rel);
      expect(rel).not.toBe('');
      expect(rel.startsWith('tests/elab_fail/')).toBe(true);
      expect(rel.endsWith('.lean')).toBe(true);
    }
    expect(new Set(CURATED_UPSTREAM_FAIL_TESTS).size).toBe(CURATED_UPSTREAM_FAIL_TESTS.length);
  });

  it('正向与反向清单互不重叠', () => {
    const failSet = new Set<string>(CURATED_UPSTREAM_FAIL_TESTS);
    for (const rel of CURATED_UPSTREAM_TESTS) {
      expect(failSet.has(rel)).toBe(false);
    }
    const passBasenames = new Set(CURATED_UPSTREAM_TESTS.map((rel) => rel.split('/').at(-1)));
    for (const rel of CURATED_UPSTREAM_FAIL_TESTS) {
      expect(passBasenames.has(rel.split('/').at(-1))).toBe(false);
    }
  });
});

describe('NEGATIVE_CORPUS_CASES 不变量', () => {
  it('非空、name 唯一、结构完整且代码非空', () => {
    expect(NEGATIVE_CORPUS_CASES.length).toBeGreaterThan(0);
    const names = new Set(NEGATIVE_CORPUS_CASES.map((entry) => entry.name));
    expect(names.size).toBe(NEGATIVE_CORPUS_CASES.length);

    for (const entry of NEGATIVE_CORPUS_CASES) {
      expect(entry.name.trim()).toBe(entry.name);
      expect(entry.name.endsWith('.lean')).toBe(true);
      expect(entry.description.trim()).not.toBe('');
      expect(entry.code.trim()).not.toBe('');
      expect(entry.code).toMatch(/^import (Init|Lean)/);
    }
  });

  it('负向用例名与正/反向上游清单不冲突', () => {
    const curatedBasenames = new Set([
      ...CURATED_UPSTREAM_TESTS.map((rel) => rel.split('/').at(-1)),
      ...CURATED_UPSTREAM_FAIL_TESTS.map((rel) => rel.split('/').at(-1)),
    ]);
    for (const entry of NEGATIVE_CORPUS_CASES) {
      expect(curatedBasenames.has(entry.name)).toBe(false);
    }
  });
});

describe('buildDifferentialCorpus', () => {
  it('返回非空且重复调用字节一致的确定性 Lean 语料', () => {
    const first = buildDifferentialCorpus();
    const second = buildDifferentialCorpus();
    expect(first.length).toBeGreaterThan(0);
    expect(first).toBe(second);
    expect(typeof first).toBe('string');
  });

  it('包含 replace_fn / WHNF / Simp / trace 各段关键标记', () => {
    const corpus = buildDifferentialCorpus();
    expect(corpus).toContain('import Lean');
    expect(corpus).toContain('replace_eq_noop=');
    expect(corpus).toContain('replace_ptr_reuse=');
    expect(corpus).toContain('replace_changed=');
    expect(corpus).toContain('inst_hash=');
    expect(corpus).toContain('ptrEqExprUnsafe');
    expect(corpus).toContain('instantiateLevelParams');
    expect(corpus).toContain('proj_yes[');
    expect(corpus).toContain('proj_no=');
    expect(corpus).toContain('beta_false_nonlam=');
    expect(corpus).toContain('zeta_delta=');
    expect(corpus).toContain('zeta_unused=');
    expect(corpus).toContain('maxSteps := 4');
    expect(corpus).toContain('#guard_msgs in');
    expect(corpus).toContain('trace.Meta.whnf true');
    expect(corpus).toContain('lin_ok');
    expect(corpus).not.toContain('deep_stress_ok');
  });
});

describe('buildDeepStressCorpus', () => {
  it('返回非空且重复调用字节一致的确定性深栈语料', () => {
    const first = buildDeepStressCorpus();
    const second = buildDeepStressCorpus();
    expect(first.length).toBeGreaterThan(0);
    expect(first).toBe(second);
  });

  it('包含 replace_fn / WHNF / Simp 深栈压测关键片段', () => {
    const corpus = buildDeepStressCorpus();
    expect(corpus).toContain('import Lean');
    expect(corpus).toContain('mkDeepApp 2000');
    expect(corpus).toContain('deep_replace_ok');
    expect(corpus).toContain('maxRecDepth 8000');
    expect(corpus).toContain('deepLin 800');
    expect(corpus).toContain('nestedAdd 400');
    expect(corpus).toContain('deep_stress_ok');
    expect(corpus).not.toContain('replace_eq_noop=');
  });

  it('定向差分语料与深栈语料彼此独立', () => {
    expect(buildDifferentialCorpus()).not.toBe(buildDeepStressCorpus());
  });
});
