import { describe, expect, it } from 'vitest';
import {
  classifyDiagnostic,
  compareCrossPlatformResults,
  normalizeChromeLspResult,
  normalizeStdoutLines,
  parseNativeLeanOutput,
  renderDiffSummaryMarkdown,
} from './cross-diff-compare.ts';
import type {
  CaseComparison,
  CrossDiffCase,
  CrossSideResult,
  DiagnosticCategory,
} from './cross-diff-types.ts';

const makeCase = (overrides: Partial<CrossDiffCase> = {}): CrossDiffCase => ({
  id: 'unit_case',
  suite: 'init',
  category: 'core-proof',
  description: '单元测试夹具',
  fileName: 'Unit.lean',
  code: 'import Init\n#eval 1\n',
  expectOk: true,
  ...overrides,
});

const makeResult = (overrides: Partial<CrossSideResult> = {}): CrossSideResult => ({
  exitCode: 0,
  diagnostics: [],
  stdout: '',
  elapsedMs: 10,
  ...overrides,
});

describe('classifyDiagnostic', () => {
  it('非 error 级别原样返回 warning / info', () => {
    expect(classifyDiagnostic('warning', 'maximum recursion depth')).toBe('warning');
    expect(classifyDiagnostic('info', 'type mismatch')).toBe('info');
  });

  it.each<[string, DiagnosticCategory]>([
    ['maximum recursion depth has been reached', 'recursion-depth'],
    ['Stack overflow detected', 'recursion-depth'],
    ['`simp` failed: maximum number of steps exceeded', 'max-steps'],
    ['maximum number of heartbeats exceeded', 'max-steps'],
    ['unknown module prefix NonExistent', 'unknown-module'],
    ['unknown package Mathlib', 'unknown-module'],
    ["object file 'Foo.olean' does not exist", 'unknown-module'],
    ['invalid import Foo', 'unknown-module'],
    ['unknown identifier `foo`', 'unknown-identifier'],
    ['unknown constant `bar`', 'unknown-identifier'],
    ['unsolved goals\n⊢ False', 'unsolved-goals'],
    ['Type mismatch\nhas type Nat', 'type-mismatch'],
    ['failed to synthesize instance of HAdd', 'type-mismatch'],
    ['application type mismatch\nfoo', 'type-mismatch'],
    ["tactic 'rfl' failed, relation is not definitionally equal", 'type-mismatch'],
    ['universe level mismatch', 'type-mismatch'],
  ])('将 %j 归类为 %s', (message, expected) => {
    expect(classifyDiagnostic('error', message)).toBe(expected);
  });

  it('大小写不敏感并在未知错误消息上兜底为 other-error', () => {
    expect(classifyDiagnostic('error', 'UNKNOWN IDENTIFIER `Foo`')).toBe('unknown-identifier');
    expect(classifyDiagnostic('error', 'internal panic: unexpected state')).toBe('other-error');
    expect(classifyDiagnostic('error', '')).toBe('other-error');
  });
});

describe('parseNativeLeanOutput', () => {
  it('空输出且退出码为 0 时返回空诊断与空 stdout', () => {
    const result = parseNativeLeanOutput('', '', 0, 7);
    expect(result).toEqual({
      exitCode: 0,
      diagnostics: [],
      stdout: '',
      elapsedMs: 7,
    });
  });

  it('解析多行 error 诊断并保留顶格续行', () => {
    const stdout = [
      '/tmp/F.lean:3:22: error: Type mismatch',
      '  "abc"',
      'has type',
      '  String',
      'but is expected to have type',
      '  Nat',
      '',
    ].join('\n');
    const result = parseNativeLeanOutput(stdout, '', 1, 42);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      severity: 'error',
      category: 'type-mismatch',
      line: 3,
    });
    expect(result.diagnostics[0]?.message).toBe(
      ['Type mismatch', '"abc"', 'has type', 'String', 'but is expected to have type', 'Nat'].join(
        '\n',
      ),
    );
  });

  it('解析带机器可读代码的 error 头与 warning 诊断', () => {
    const result = parseNativeLeanOutput(
      [
        '/tmp/F.lean:4:7: error(lean.unknownIdentifier): Unknown identifier `x`',
        '/tmp/F.lean:8:0: warning: declaration uses `sorry`',
        '  note: continuing',
      ].join('\n'),
      '',
      1,
      5,
    );
    expect(result.diagnostics).toEqual([
      {
        severity: 'error',
        category: 'unknown-identifier',
        message: 'Unknown identifier `x`',
        line: 4,
      },
      {
        severity: 'warning',
        category: 'warning',
        message: 'declaration uses `sorry`\nnote: continuing',
        line: 8,
      },
    ]);
  });

  it('拆分 stderr 诊断与 #eval stdout，并分离 info 文本', () => {
    const result = parseNativeLeanOutput(
      '42',
      ['/tmp/F.lean:1:0: info: magic_ok', '/tmp/F.lean:2:0: error: unsolved goals'].join('\n'),
      1,
      9,
    );
    expect(result.stdout).toBe('42\nmagic_ok');
    expect(result.diagnostics.map((d) => d.severity)).toEqual(['info', 'error']);
    expect(result.diagnostics[1]?.category).toBe('unsolved-goals');
  });

  it('归一化 CRLF 行尾并正确切分诊断头', () => {
    const result = parseNativeLeanOutput(
      '',
      '/tmp/F.lean:6:1: error: unknown module Foo\r\n  detail line\r\n',
      1,
      3,
    );
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      severity: 'error',
      category: 'unknown-module',
      line: 6,
      message: 'unknown module Foo\ndetail line',
    });
  });

  it('exitCode 非零但无诊断头时用原始输出兜底归类', () => {
    const result = parseNativeLeanOutput("unknown identifier 'missing'\n", '', 1, 11);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      severity: 'error',
      category: 'unknown-identifier',
      message: "unknown identifier 'missing'",
    });
    expect(result.diagnostics[0]?.line).toBeUndefined();

    const unknown = parseNativeLeanOutput('something weird happened', '', 2, 11);
    expect(unknown.diagnostics).toEqual([]);
  });

  it('兜底诊断不覆盖已存在 error，且截断超长原始文本', () => {
    const already = parseNativeLeanOutput('/tmp/F.lean:2:0: error: type mismatch', '', 1, 1);
    expect(already.diagnostics).toHaveLength(1);

    const longText = `unknown identifier ${'x'.repeat(600)}`;
    const fallback = parseNativeLeanOutput(longText, '', 1, 1);
    expect(fallback.diagnostics).toHaveLength(1);
    expect(fallback.diagnostics[0]?.message).toHaveLength(500);
    expect(fallback.diagnostics[0]?.category).toBe('unknown-identifier');
  });
});

describe('normalizeChromeLspResult', () => {
  it('映射 severity、1-based 行号与 info stdout', () => {
    const result = normalizeChromeLspResult(
      [
        { severity: 1, message: 'unknown identifier `x`', range: { start: { line: 0 } } },
        { severity: 2, message: 'unused variable', range: { start: { line: 4 } } },
        { severity: 3, message: '64', range: { start: { line: 9 } } },
        { severity: 4, message: 'hint', range: { start: { line: 10 } } },
        { message: 'fallback error' },
      ],
      80,
      512 * 1024 * 1024,
    );
    expect(result.exitCode).toBe(1);
    expect(result.elapsedMs).toBe(80);
    expect(result.peakMemoryBytes).toBe(512 * 1024 * 1024);
    expect(result.workerError).toBeUndefined();
    expect(result.stdout).toBe('64\nhint');
    expect(result.diagnostics).toEqual([
      {
        severity: 'error',
        category: 'unknown-identifier',
        message: 'unknown identifier `x`',
        line: 1,
      },
      { severity: 'warning', category: 'warning', message: 'unused variable', line: 5 },
      { severity: 'info', category: 'info', message: '64', line: 10 },
      { severity: 'info', category: 'info', message: 'hint', line: 11 },
      { severity: 'error', category: 'other-error', message: 'fallback error' },
    ]);
  });

  it('无 error 时退出码为 0，缺失 severity/message 时使用安全默认值', () => {
    const result = normalizeChromeLspResult([{ message: '  spaced  ' }], 12);
    expect(result.exitCode).toBe(1);
    expect(result.diagnostics[0]).toEqual({
      severity: 'error',
      category: 'other-error',
      message: 'spaced',
    });

    const clean = normalizeChromeLspResult([{ severity: 3, message: '  42  ' }], 12);
    expect(clean.exitCode).toBe(0);
    expect(clean.stdout).toBe('42');
    expect(clean.peakMemoryBytes).toBeUndefined();
  });

  it('workerError 强制失败并透传错误信息', () => {
    const result = normalizeChromeLspResult([], 5, 1024, 'worker crashed');
    expect(result).toMatchObject({
      exitCode: 1,
      elapsedMs: 5,
      peakMemoryBytes: 1024,
      workerError: 'worker crashed',
      stdout: '',
      diagnostics: [],
    });
  });
});

describe('normalizeStdoutLines', () => {
  it('忽略 CRLF、行尾空白与空行并保持顺序', () => {
    expect(normalizeStdoutLines('  first  \r\n\r\nsecond\t\n\n   \nthird')).toEqual([
      '  first',
      'second',
      'third',
    ]);
  });

  it('保留行首缩进且空字符串返回空数组', () => {
    expect(normalizeStdoutLines('  indented')).toEqual(['  indented']);
    expect(normalizeStdoutLines('')).toEqual([]);
    expect(normalizeStdoutLines('\r\n \n')).toEqual([]);
  });
});

describe('compareCrossPlatformResults', () => {
  it('双端一致样本判定通过并保留元数据', () => {
    const testCase = makeCase({ expectOutputs: ['42'], expectExactStdout: true });
    const native = makeResult({ stdout: '42\n' });
    const chrome = makeResult({ stdout: '42' });
    const compared = compareCrossPlatformResults(testCase, native, chrome);
    expect(compared).toEqual({
      id: 'unit_case',
      category: 'core-proof',
      suite: 'init',
      ok: true,
      mismatches: [],
      native,
      chrome,
    });
  });

  it('捕获 worker 异常、expectOk 偏离与双端放行不一致', () => {
    const testCase = makeCase({ expectOk: true });
    const native = makeResult({ exitCode: 1 });
    const chrome = makeResult({ exitCode: 1, workerError: 'boom' });
    const compared = compareCrossPlatformResults(testCase, native, chrome);
    expect(compared.ok).toBe(false);
    expect(compared.mismatches).toEqual([
      'Chrome worker 异常: boom',
      '原生 Lean 预期 expectOk=true，实际 exitCode=1',
    ]);
    expect(compared.mismatches.some((m) => m.includes('双端放行/拒绝不一致'))).toBe(false);

    const acceptReject = compareCrossPlatformResults(
      testCase,
      makeResult({ exitCode: 0 }),
      makeResult({ exitCode: 1 }),
    );
    expect(acceptReject.ok).toBe(false);
    expect(acceptReject.mismatches).toEqual([
      '双端放行/拒绝不一致: native.exitCode=0, chrome.exitCode=1',
    ]);
  });

  it('拒绝样本缺少预期错误类别或 error 行号时给出明确原因', () => {
    const testCase = makeCase({
      expectOk: false,
      expectErrorCategory: 'type-mismatch',
      expectErrorLine: 3,
    });
    const native = makeResult({
      exitCode: 1,
      diagnostics: [
        { severity: 'warning', category: 'warning', message: 'warn', line: 1 },
        { severity: 'error', category: 'other-error', message: 'err', line: 5 },
      ],
    });
    const chrome = makeResult({
      exitCode: 1,
      diagnostics: [{ severity: 'error', category: 'type-mismatch', message: 'mismatch', line: 2 }],
    });
    const compared = compareCrossPlatformResults(testCase, native, chrome);
    expect(compared.ok).toBe(false);
    expect(compared.mismatches).toEqual([
      '原生错误类别未包含 type-mismatch（实际: other-error）',
      '原生错误未落在第 3 行',
      'Chrome 错误未落在第 3 行',
    ]);

    const noCategory = compareCrossPlatformResults(
      { ...testCase, expectErrorCategory: 'unsolved-goals' },
      makeResult({ exitCode: 1, diagnostics: [] }),
      makeResult({ exitCode: 1, diagnostics: [] }),
    );
    expect(noCategory.mismatches).toContain('原生错误类别未包含 unsolved-goals（实际: 无）');
    expect(noCategory.mismatches).toContain('Chrome 错误类别未包含 unsolved-goals（实际: 无）');
  });

  it('缺少期待的输出片段或严格 stdout 漂移时判定失败', () => {
    const outputCase = makeCase({ expectOutputs: ['needle'] });
    const missing = compareCrossPlatformResults(
      outputCase,
      makeResult({ stdout: '' }),
      makeResult({ stdout: 'needle' }),
    );
    expect(missing.ok).toBe(false);
    expect(missing.mismatches).toEqual(['原生输出缺少关键片段: needle']);

    const strictCase = makeCase({ expectExactStdout: true });
    const drifted = compareCrossPlatformResults(
      strictCase,
      makeResult({ stdout: 'a\nb\n' }),
      makeResult({ stdout: 'a\nc' }),
    );
    expect(drifted.ok).toBe(false);
    expect(drifted.mismatches[0]).toContain('双端 stdout 非逐行一致');
  });

  it('expectErrorLine 在类别匹配时精确命中两端行号', () => {
    const testCase = makeCase({
      expectOk: false,
      expectErrorCategory: 'type-mismatch',
      expectErrorLine: 3,
    });
    const exact = compareCrossPlatformResults(
      testCase,
      makeResult({
        exitCode: 1,
        diagnostics: [{ severity: 'error', category: 'type-mismatch', message: 'e', line: 3 }],
      }),
      makeResult({
        exitCode: 1,
        diagnostics: [{ severity: 'error', category: 'type-mismatch', message: 'e', line: 3 }],
      }),
    );
    expect(exact.ok).toBe(true);
    expect(exact.mismatches).toEqual([]);
  });
});

describe('renderDiffSummaryMarkdown', () => {
  const okCase = makeCase({ id: 'ok_case', suite: 'init', category: 'core-proof' });
  const failCase = makeCase({
    id: 'bad_case',
    suite: 'extended',
    category: 'error-diagnostic',
    expectOk: false,
    expectErrorCategory: 'type-mismatch',
  });
  const passed = compareCrossPlatformResults(
    okCase,
    makeResult({ stdout: '1', elapsedMs: 12 }),
    makeResult({ stdout: '1', elapsedMs: 34, peakMemoryBytes: 1024 * 1024 * 2 }),
  );
  const failed = compareCrossPlatformResults(
    failCase,
    makeResult({ exitCode: 0, elapsedMs: 56 }),
    makeResult({ exitCode: 0, elapsedMs: 78 }),
  );

  it('渲染标题、统计与 PASS/FAIL 表格行', () => {
    const markdown = renderDiffSummaryMarkdown({
      suite: 'init',
      total: 2,
      passed: 1,
      failed: 1,
      cases: [passed, failed],
    });
    expect(markdown.endsWith('\n')).toBe(true);
    expect(markdown).toContain('suite=init');
    expect(markdown).toContain('共 **2** 组，通过 **1** 组，失败 **1** 组。');
    expect(markdown).toContain('| 用例 | 类别 | 原生 (ms) | Chrome (ms) | 峰值内存 | 状态 |');
    expect(markdown).toContain('| `ok_case` | core-proof | 12 | 34 | 2 MiB | PASS |');
    expect(markdown).toContain('| `bad_case` | error-diagnostic | 56 | 78 | - | FAIL: ');
  });

  it('将失败差异以分号拼接且缺失峰值内存显示为短横线', () => {
    const emptyReport = renderDiffSummaryMarkdown({
      suite: 'all',
      total: 0,
      passed: 0,
      failed: 0,
      cases: [],
    });
    expect(emptyReport).toContain('共 **0** 组，通过 **0** 组，失败 **0** 组。');
    expect(emptyReport).not.toContain('FAIL');

    const cases: CaseComparison[] = [failed];
    const rendered = renderDiffSummaryMarkdown({
      suite: 'all',
      total: 1,
      passed: 0,
      failed: 1,
      cases,
    });
    expect(rendered).toContain('FAIL: 原生 Lean 预期 expectOk=false，实际 exitCode=0');
    expect(rendered).toContain('| - | FAIL');
  });
});
