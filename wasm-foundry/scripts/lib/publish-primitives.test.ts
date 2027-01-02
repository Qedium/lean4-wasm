import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildAwsArgs,
  buildModelScopeCredentialHelper,
  defaultShouldRetry,
  defaultSleep,
  isS3NotFoundMessage,
  ensureLfsGitattributes,
  isModelScopeOriginHost,
  LFS_ATTRIBUTE_RULES,
  sha256File,
  sha256Hex,
  withExponentialBackoff,
} from './publish-primitives.ts';

describe('withExponentialBackoff', () => {
  it('对瞬时失败按指数退避重试并返回结果', () => {
    const delays: number[] = [];
    let attempts = 0;
    const logs: string[] = [];
    const value = withExponentialBackoff(
      'upload',
      () => {
        attempts += 1;
        if (attempts < 3) throw new Error('network timeout');
        return 'ok';
      },
      { attempts: 4, baseDelayMs: 100, maxDelayMs: 1000, sleep: (ms) => delays.push(ms) },
      (line) => logs.push(line),
    );
    expect(value).toBe('ok');
    expect(attempts).toBe(3);
    expect(delays).toEqual([100, 200]);
    expect(logs).toHaveLength(2);
  });

  it('默认对 403 等不可重试错误立即抛出，自定义 shouldRetry 可覆盖判定', () => {
    let forbiddenAttempts = 0;
    expect(() =>
      withExponentialBackoff(
        'forbidden',
        () => {
          forbiddenAttempts += 1;
          throw new Error('An error occurred (403): Forbidden');
        },
        { attempts: 4, sleep: () => {} },
        () => {},
      ),
    ).toThrow(/403/);
    expect(forbiddenAttempts).toBe(1);

    let customAttempts = 0;
    expect(
      withExponentialBackoff(
        'custom',
        () => {
          customAttempts += 1;
          if (customAttempts < 2) throw new Error('403');
          return 'retried';
        },
        { attempts: 3, sleep: () => {}, shouldRetry: () => true },
        () => {},
      ),
    ).toBe('retried');
    expect(customAttempts).toBe(2);
    expect(() => defaultSleep(0)).not.toThrow();
  });
  it('defaultShouldRetry 仅对 HTTP/状态码上下文的 400/401/403/412 停止重试，不误伤毫秒数与字节数', () => {
    expect(defaultShouldRetry(new Error('HTTP 400 failed'))).toBe(false);
    expect(defaultShouldRetry(new Error('HTTP/1.1 403'))).toBe(false);
    expect(defaultShouldRetry(new Error('status code: 401'))).toBe(false);
    expect(defaultShouldRetry(new Error('An error occurred (412): PreconditionFailed'))).toBe(
      false,
    );
    expect(defaultShouldRetry(new Error('403'))).toBe(false);

    expect(defaultShouldRetry(new Error('HTTP 503 Service Unavailable after 400ms'))).toBe(true);
    expect(defaultShouldRetry(new Error('ECONNRESET after 403ms'))).toBe(true);
    expect(defaultShouldRetry(new Error('upload failed (412 bytes sent): EPIPE'))).toBe(true);

    expect(isS3NotFoundMessage('An error occurred (404) when calling HeadObject: Not Found')).toBe(
      true,
    );
    expect(isS3NotFoundMessage('socket hung up after 4040ms')).toBe(false);
    expect(isS3NotFoundMessage('request id: 9840412')).toBe(false);
    expect(
      isS3NotFoundMessage(
        'An error occurred (404) when calling HeadObject: Not Found (RequestId: abc-503-def)',
      ),
    ).toBe(true);
    expect(isS3NotFoundMessage('NoSuchKey after 500ms (512 bytes)')).toBe(true);
    expect(isS3NotFoundMessage('HTTP/1.1 503 Service Unavailable: Not Found')).toBe(false);
    expect(isS3NotFoundMessage('An error occurred (500): InternalError (Not Found)')).toBe(false);
    expect(isS3NotFoundMessage('500 InternalError: Not Found upstream gateway')).toBe(false);
    expect(isS3NotFoundMessage('503: Not Found')).toBe(false);
    expect(isS3NotFoundMessage('502')).toBe(false);
  });
});

describe('sha256Hex / sha256File', () => {
  it('输出标准 SHA-256 摘要并统计文件字节数', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex(new Uint8Array([1, 2, 3]))).toBe(
      '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81',
    );

    const dir = mkdtempSync(join(tmpdir(), 'publish-primitives-'));
    try {
      const file = join(dir, 'sample.bin');
      writeFileSync(file, Buffer.from('abc'));
      expect(sha256File(file)).toEqual({
        bytes: 3,
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildAwsArgs', () => {
  it('按 profile、endpoint、region 顺序拼接全局参数，缺省时不插入空标志', () => {
    expect(buildAwsArgs(['s3api', 'head-object'])).toEqual(['s3api', 'head-object']);
    expect(
      buildAwsArgs(['s3api', 'head-object'], {
        profile: 'lean-r2',
        endpoint: 'https://r2.example.test',
        region: 'auto',
      }),
    ).toEqual([
      '--profile',
      'lean-r2',
      '--endpoint-url',
      'https://r2.example.test',
      '--region',
      'auto',
      's3api',
      'head-object',
    ]);
    expect(
      buildAwsArgs(['s3api', 'list-objects-v2'], { endpoint: 'https://r2.example.test' }),
    ).toEqual(['--endpoint-url', 'https://r2.example.test', 's3api', 'list-objects-v2']);
  });
});

describe('buildModelScopeCredentialHelper / ensureLfsGitattributes', () => {
  it('生成只从环境变量读取 token 的 credential helper', () => {
    const helper = buildModelScopeCredentialHelper();
    expect(helper).toContain('"oauth2"');
    expect(helper).toContain('$MODELSCOPE_TOKEN');
    expect(helper).toContain('test "$1" = get');
    expect(buildModelScopeCredentialHelper('custom-user')).toContain('"custom-user"');
  });

  it('幂等补齐 .gitattributes 的 LFS 规则并保留已有内容', () => {
    const dir = mkdtempSync(join(tmpdir(), 'publish-lfs-'));
    try {
      const file = join(dir, '.gitattributes');
      writeFileSync(file, '*.txt text');
      ensureLfsGitattributes(file);
      const first = readFileSync(file, 'utf8');
      expect(first.startsWith('*.txt text\n')).toBe(true);
      for (const rule of LFS_ATTRIBUTE_RULES) {
        expect(first).toContain(`${rule}\n`);
      }
      ensureLfsGitattributes(file);
      expect(readFileSync(file, 'utf8')).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('isModelScopeOriginHost', () => {
  it('识别 ModelScope 主站并区分已跳转的 OSS CDN 域名', () => {
    expect(isModelScopeOriginHost('modelscope.cn')).toBe(true);
    expect(isModelScopeOriginHost('WWW.MODELSCOPE.CN')).toBe(true);
    expect(isModelScopeOriginHost(' modelscope.cn ')).toBe(true);
    expect(isModelScopeOriginHost('cdn-lfs-cn-1.modelscope.cn')).toBe(false);
    expect(isModelScopeOriginHost('example.com')).toBe(false);
    expect(isModelScopeOriginHost('')).toBe(false);
  });
});
