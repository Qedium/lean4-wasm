import { describe, expect, it } from 'vitest';
import { isRetryableCrossDiffFailure } from './cross-diff-retry.ts';

describe('isRetryableCrossDiffFailure', () => {
  it('Worker 启动 / 页面断连等基础设施抖动可重试', () => {
    expect(isRetryableCrossDiffFailure('CdTree.lean: worker ready 超时')).toBe(true);
    expect(
      isRetryableCrossDiffFailure('CdX.lean: publishDiagnostics 120000ms 内没有任何消息或输出'),
    ).toBe(true);
    expect(isRetryableCrossDiffFailure('CdX.lean: worker error boom')).toBe(true);
    expect(isRetryableCrossDiffFailure('Chrome pageerror: crashed')).toBe(true);
    expect(isRetryableCrossDiffFailure('Target closed')).toBe(true);
    expect(isRetryableCrossDiffFailure('Execution context was destroyed')).toBe(true);
  });

  it('确定性语义失败不重试，避免把真实分歧拖成双倍耗时', () => {
    expect(isRetryableCrossDiffFailure('CdX.lean: lean exited with 2')).toBe(false);
    expect(isRetryableCrossDiffFailure('Good.lean 不该有诊断: []')).toBe(false);
    expect(isRetryableCrossDiffFailure('worker failure Maximum call stack size exceeded')).toBe(
      false,
    );
    expect(isRetryableCrossDiffFailure('worker failure RangeError: stack overflow')).toBe(false);
    expect(isRetryableCrossDiffFailure('匿名错误')).toBe(false);
  });
});
