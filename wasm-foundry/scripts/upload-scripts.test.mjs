import { describe, expect, it, vi } from 'vitest';
import { handleRemoteProbeError, parseOption } from './upload-assets.mjs';
import { parseCliArgs, validateRequestedRoot, withRetry } from './upload-modelscope.mjs';

describe('upload-assets', () => {
  it('parseOption 同时兼容 --flag=value（保留值内等号）与 --flag value', () => {
    expect(parseOption(['--endpoint=https://example.com?a=1&b=2'], '--endpoint')).toBe(
      'https://example.com?a=1&b=2',
    );
    expect(parseOption(['--bucket', 'lean-assets'], '--bucket')).toBe('lean-assets');
    expect(parseOption(['--dry-run'], '--bucket')).toBeUndefined();
  });

  it('handleRemoteProbeError 在非 s3 模式下记录失败并返回 true 以计入 failures', () => {
    const errors = [];
    const logger = { error: (msg) => errors.push(msg) };
    const asset = { key: 'wasm-lean4/v1/lean.wasm.gz.bin' };

    expect(handleRemoteProbeError(asset, null, { s3: false, logger })).toBe(false);
    expect(handleRemoteProbeError(asset, { notFound: true }, { s3: false, logger })).toBe(false);
    expect(handleRemoteProbeError(asset, { error: 'HTTP 502' }, { s3: false, logger })).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('HTTP 502');
    expect(() =>
      handleRemoteProbeError(asset, { error: 'HTTP 403' }, { s3: true, logger }),
    ).toThrow(/S3 探测失败/);
  });
});

describe('upload-modelscope', () => {
  it('parseCliArgs 使用 indexOf 避免值内含等号时被截断', () => {
    const args = parseCliArgs([
      '--root=wasm-lean4/v=1=prod',
      '--repo=org/assets',
      '--type',
      'dataset',
      '--dry-run',
    ]);
    expect(args.get('root')).toBe('wasm-lean4/v=1=prod');
    expect(args.get('repo')).toBe('org/assets');
    expect(args.get('type')).toBe('dataset');
    expect(args.get('dry-run')).toBe('true');
  });

  it('validateRequestedRoot 拦截包含 .. 的路径遍历段并放行合法路径', () => {
    expect(validateRequestedRoot(undefined)).toBeUndefined();
    expect(validateRequestedRoot('wasm-lean4/4.35.0-abc')).toBe('wasm-lean4/4.35.0-abc');
    expect(validateRequestedRoot('wasm-lean4/v..1')).toBe('wasm-lean4/v..1');

    expect(() => validateRequestedRoot('..')).toThrow(/路径遍历/);
    expect(() => validateRequestedRoot('../outside')).toThrow(/路径遍历/);
    expect(() => validateRequestedRoot('wasm-lean4/../other')).toThrow(/路径遍历/);
    expect(() => validateRequestedRoot('wasm-lean4\\..\\other')).toThrow(/路径遍历/);
  });

  it('withRetry 复用 defaultShouldRetry，不对 400/401/403 盲重试，对临时错误退避重试', () => {
    const sleep = vi.fn();
    for (const status of ['400', '401', '403']) {
      let calls = 0;
      expect(() =>
        withRetry(
          'push',
          () => {
            calls += 1;
            throw new Error(`HTTP ${status} failed`);
          },
          { attempts: 5, baseMs: 1, maxMs: 5, sleep },
        ),
      ).toThrow(status);
      expect(calls).toBe(1);
    }

    let transientCalls = 0;
    const result = withRetry(
      'ls-remote',
      () => {
        transientCalls += 1;
        if (transientCalls < 3) throw new Error('HTTP 503 Service Unavailable');
        return 'ok';
      },
      { attempts: 5, baseMs: 1, maxMs: 5, sleep },
    );
    expect(result).toBe('ok');
    expect(transientCalls).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});
