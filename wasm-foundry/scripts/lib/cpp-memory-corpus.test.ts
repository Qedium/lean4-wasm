import { describe, expect, it } from 'vitest';
import {
  CPP_MEMORY_CORPUS,
  evaluateWasmMemoryStability,
  parseSanitizerFindings,
} from './cpp-memory-corpus.ts';

describe('C++ 显式栈内存安全回归语料与 Sanitizer 解析器', () => {
  it('语料覆盖 6 类必检场景且文件名全部唯一', () => {
    expect(CPP_MEMORY_CORPUS).toHaveLength(6);
    const categories = new Set(CPP_MEMORY_CORPUS.map((item) => item.category));
    expect(categories).toEqual(
      new Set([
        'rc-shared',
        'rc-exclusive',
        'unwind-throw',
        'unwind-heartbeat',
        'kernel-replace',
        'memory-stability',
      ]),
    );
    expect(new Set(CPP_MEMORY_CORPUS.map((item) => item.fileName)).size).toBe(
      CPP_MEMORY_CORPUS.length,
    );
  });

  it('从 ASan / LSan / UBSan 报错中精准提取缺陷与自解释修复建议', () => {
    const rawStderr = [
      '==42==ERROR: AddressSanitizer: heap-use-after-free on address 0x606000012340',
      '==42==ERROR: LeakSanitizer: detected memory leaks',
      'src/library/ir_interpreter.cpp:412:9: runtime error: signed integer overflow: 2147483647 + 1',
    ].join('\n');

    const findings = parseSanitizerFindings(rawStderr);
    expect(findings.map((f) => f.tool)).toEqual(['ASan', 'LSan', 'UBSan']);
    expect(findings[0]?.hint).toContain('size_t');
    expect(findings[1]?.hint).toContain('unwind_guard');
    expect(findings[2]?.hint).toContain('溢出');
    expect(parseSanitizerFindings('all clean')).toEqual([]);
  });

  it('评估多次深执行后的内存水位斜率（稳定放行、单调膨胀拦截）', () => {
    const stable = evaluateWasmMemoryStability([
      32_000_000, 48_000_000, 49_000_000, 48_500_000, 49_200_000,
    ]);
    expect(stable.ok).toBe(true);
    expect(stable.growthPct).toBeLessThan(15);

    const leaking = evaluateWasmMemoryStability([32_000_000, 40_000_000, 52_000_000, 68_000_000]);
    expect(leaking.ok).toBe(false);
    expect(leaking.growthPct).toBeGreaterThan(15);
    expect(leaking.reason).toContain('持续抬升');
  });
});
