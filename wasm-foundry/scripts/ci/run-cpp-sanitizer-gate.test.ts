import { describe, expect, it } from 'vitest';
import { CPP_MEMORY_CORPUS } from '../lib/cpp-memory-corpus.ts';
import {
  evaluateSanitizerCaseOutput,
  renderSanitizerReportMarkdown,
  runSanitizerSuite,
} from './run-cpp-sanitizer-gate.ts';

describe('run-cpp-sanitizer-gate', () => {
  it('正常输出且无 Sanitizer 告警时判定 PASS', () => {
    const shared = CPP_MEMORY_CORPUS[0]!;
    const res = evaluateSanitizerCaseOutput(shared, {
      status: 0,
      stdout: 'shared=3400:3400:1600\n',
      stderr: '',
      elapsedMs: 120,
    });
    expect(res.ok).toBe(true);
    expect(res.findings).toEqual([]);
  });

  it('捕获 AddressSanitizer UAF 并附带修复提示，Markdown 摘要输出清晰', () => {
    const shared = CPP_MEMORY_CORPUS[0]!;
    const res = evaluateSanitizerCaseOutput(shared, {
      status: 1,
      stdout: '',
      stderr: '==1==ERROR: AddressSanitizer: heap-use-after-free',
      elapsedMs: 42,
    });
    expect(res.ok).toBe(false);
    expect(res.failureReason).toContain('ASan: heap-use-after-free');
    expect(res.failureReason).toContain('size_t');

    const md = renderSanitizerReportMarkdown({ total: 1, passed: 0, failed: 1, results: [res] });
    expect(md).toContain('rc_shared_deep_eval');
    expect(md).toContain('FAIL');
  });

  it('支持通过注入 execFn 离线运行整组语料并校验 ASan/UBSan 环境变量注入', () => {
    let seenAsan = '';
    const report = runSanitizerSuite(
      { lean: '/bin/lean', lib: '/lib/lean', timeoutMs: 1000, caseIds: ['unwind_heartbeat_abort'] },
      (_bin, _file, env) => {
        seenAsan = env.ASAN_OPTIONS ?? '';
        return {
          status: 1,
          stdout: '',
          stderr: 'error: (deterministic) timeout at whnf',
          elapsedMs: 15,
        };
      },
    );
    expect(seenAsan).toContain('detect_leaks=1');
    expect(report).toMatchObject({ total: 1, passed: 1, failed: 0 });
  });
});
