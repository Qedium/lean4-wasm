import { describe, expect, it } from 'vitest';
import {
  analyzePrDiff,
  countAssertionDelta,
  parseNumstat,
  PR_DIFF_MARKER,
  PR_DIFF_SCHEMA,
  renderPrDiffMarkdown,
} from './pr-diff-summary.ts';

describe('Zero-LLM L1/L2/L3 PR Diff 引擎（pr-diff-summary）', () => {
  it('纯文档或小范围单测变更自动归类为 review:fast 且无 impact 标签', () => {
    const report = analyzePrDiff({
      baseRef: 'base123',
      headRef: 'head456',
      numstats: [
        { path: 'AGENTS.md', added: 20, deleted: 5, binary: false },
        { path: 'doc/dev/index.md', added: 10, deleted: 0, binary: false },
      ],
      unifiedDiff: '',
    });

    expect(report.schema).toBe(PR_DIFF_SCHEMA);
    expect(report.labels.review).toBe('review:fast');
    expect(report.labels.impact).toEqual([]);
    expect(report.labels.all).toEqual(['review:fast']);
    expect(report.l1.docsAndGovernanceFiles).toEqual(['AGENTS.md', 'doc/dev/index.md']);
    expect(report.l3.netLines).toBe(25);
  });

  it('触及 src/ 或 CMakeLists.txt 等运行时边界自动标记 impact:runtime 与 review:deep', () => {
    const report = analyzePrDiff({
      baseRef: 'base123',
      headRef: 'head456',
      numstats: [
        { path: 'src/kernel/replace_fn.cpp', added: 42, deleted: 12, binary: false },
        { path: 'lean-toolchain', added: 1, deleted: 1, binary: false },
      ],
    });

    expect(report.labels.review).toBe('review:deep');
    expect(report.labels.impact).toEqual(['impact:runtime']);
    expect(report.l2.runtimeFiles).toEqual(['lean-toolchain', 'src/kernel/replace_fn.cpp']);
  });

  it('触及 .github/workflows/ 或 wasm-foundry/scripts/ci/ 非测试脚本标记 impact:tcb', () => {
    const report = analyzePrDiff({
      baseRef: 'base123',
      headRef: 'head456',
      numstats: [
        { path: '.github/workflows/ci.yml', added: 5, deleted: 1, binary: false },
        { path: 'wasm-foundry/scripts/ci/ci-router.ts', added: 120, deleted: 0, binary: false },
        {
          path: 'wasm-foundry/scripts/ci/ci-router.test.ts',
          added: 80,
          deleted: 0,
          binary: false,
        },
      ],
    });

    expect(report.labels.review).toBe('review:deep');
    expect(report.labels.impact).toEqual(['impact:tcb']);
    // 单元测试文件不计入 TCB 边界
    expect(report.l2.tcbFiles).toEqual([
      '.github/workflows/ci.yml',
      'wasm-foundry/scripts/ci/ci-router.ts',
    ]);
    expect(report.l3.testFiles).toEqual(['wasm-foundry/scripts/ci/ci-router.test.ts']);
  });

  it('中等规模普通 wasm-foundry 脚本变更归类为 review:standard', () => {
    const report = analyzePrDiff({
      baseRef: 'base123',
      headRef: 'head456',
      numstats: [
        { path: 'wasm-foundry/scripts/pack-lean-lib.ts', added: 180, deleted: 40, binary: false },
      ],
    });

    expect(report.labels.review).toBe('review:standard');
    expect(report.labels.impact).toEqual([]);
  });

  it('统计测试断言增减，净删断言会升级为 review:deep', () => {
    const diff = [
      'diff --git a/wasm-foundry/scripts/ci/check-pr-body.test.ts b/wasm-foundry/scripts/ci/check-pr-body.test.ts',
      '--- a/wasm-foundry/scripts/ci/check-pr-body.test.ts',
      '+++ b/wasm-foundry/scripts/ci/check-pr-body.test.ts',
      '-    expect(res.ok).toBe(false);',
      '-    expect(res.errors.length).toBe(1);',
      '+    expect(res.ok).toBe(true);',
    ].join('\n');

    const delta = countAssertionDelta(diff);
    expect(delta).toEqual({ assertionsAdded: 1, assertionsRemoved: 2, delta: -1 });

    const report = analyzePrDiff({
      baseRef: 'base123',
      headRef: 'head456',
      numstats: [
        {
          path: 'wasm-foundry/scripts/ci/check-pr-body.test.ts',
          added: 1,
          deleted: 2,
          binary: false,
        },
      ],
      unifiedDiff: diff,
    });
    expect(report.labels.review).toBe('review:deep');
    expect(report.l3.assertionDelta).toBe(-1);
  });

  it('parseNumstat 正确解析文本与二进制行，且 renderPrDiffMarkdown 包含 sticky 标记', () => {
    const parsed = parseNumstat('12\t3\tAGENTS.md\n-\t-\timages/logo.png\n');
    expect(parsed).toEqual([
      { path: 'AGENTS.md', added: 12, deleted: 3, binary: false },
      { path: 'images/logo.png', added: 0, deleted: 0, binary: true },
    ]);

    const report = analyzePrDiff({
      baseRef: 'abc1234',
      headRef: 'def5678',
      numstats: parsed,
    });
    const md = renderPrDiffMarkdown(report);
    expect(md).toContain(PR_DIFF_MARKER);
    expect(md).toContain('`review:fast`');
    expect(md).toContain('`AGENTS.md`');
  });

  it('展开 git 花括号与箭头重命名并同时分类旧/新路径，且不重复计入 churn', () => {
    const parsed = parseNumstat(
      '5\t12\t{src => doc}/legacy-note.md\n3\t8\twasm-foundry/scripts/ci/ci-router.ts => doc/old-router.md\n',
    );
    expect(parsed).toEqual([
      {
        path: 'doc/legacy-note.md',
        oldPath: 'src/legacy-note.md',
        added: 5,
        deleted: 12,
        binary: false,
      },
      {
        path: 'doc/old-router.md',
        oldPath: 'wasm-foundry/scripts/ci/ci-router.ts',
        added: 3,
        deleted: 8,
        binary: false,
      },
    ]);

    const report = analyzePrDiff({
      baseRef: 'base123',
      headRef: 'head456',
      numstats: parsed,
    });
    expect(report.l3.filesChanged).toBe(2);
    expect(report.l3.addedLines).toBe(8);
    expect(report.l3.deletedLines).toBe(20);
    expect(report.l2.runtimeFiles).toEqual(['src/legacy-note.md']);
    expect(report.l2.tcbFiles).toEqual(['wasm-foundry/scripts/ci/ci-router.ts']);
    expect(report.labels.impact).toEqual(['impact:runtime', 'impact:tcb']);
    expect(report.labels.review).toBe('review:deep');
  });

  it('countAssertionDelta 识别重命名出测试文件及带引号空格路径中的断言删除', () => {
    const diff = [
      'diff --git a/wasm-foundry/scripts/ci/ci-router.test.ts b/doc/old-test.md',
      '--- a/wasm-foundry/scripts/ci/ci-router.test.ts',
      '+++ b/doc/old-test.md',
      '-    expect(ok).toBe(true);',
      'diff --git "a/tests/my suite.test.ts" "b/tests/my suite.test.ts"',
      '--- "a/tests/my suite.test.ts"',
      '+++ "b/tests/my suite.test.ts"',
      '-    expect(a).toEqual(b);',
    ].join('\n');

    expect(countAssertionDelta(diff)).toEqual({
      assertionsAdded: 0,
      assertionsRemoved: 2,
      delta: -2,
    });
  });
});
