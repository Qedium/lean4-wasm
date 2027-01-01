import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parseFlagMap } from './lib/cli.ts';
import {
  handleRemoteProbeError,
  headS3,
  isUploadedS3ObjectVerified,
  parseCurlProbeHeaders,
  parseOption,
  parseOnlyArgs,
  parseProbeTotal,
  probeRemote,
  resolveAssetSourcePath,
  resolveUploadBucket,
  runUploadCli,
} from './upload-assets.ts';
import {
  assertSafeAssetBasename,
  buildModelScopeCloneArgs,
  buildRangeProbes,
  readBooleanFlag,
  bytesEqual,
  describeAsset,
  hasRemoteBranchHead,
  parseCliArgs,
  readLocalSlice,
  removeTree,
  resolveModelScopeTargetRepo,
  runWithConcurrency,
  validateRequestedRoot,
  verifyRemote,
  verifyRemoteAsset,
  withRetry,
  selectModelScopeAssets,
  verifyModelScopeHeadAsset,
} from './upload-modelscope.ts';

const uploadModelScopeScript = fileURLToPath(new URL('./upload-modelscope.ts', import.meta.url));

describe('upload-assets', () => {
  it('parseOption 同时兼容 --flag=value（保留值内等号）与 --flag value', () => {
    expect(parseOption(['--endpoint=https://example.com?a=1&b=2'], '--endpoint')).toBe(
      'https://example.com?a=1&b=2',
    );
    expect(parseOption(['--bucket', 'lean-assets'], '--bucket')).toBe('lean-assets');
    expect(parseOption(['--dry-run'], '--bucket')).toBeUndefined();
  });

  it('handleRemoteProbeError 在非 s3 模式下记录失败并返回 true 以计入 failures', () => {
    const errors: string[] = [];
    const logger = { error: (msg: string) => errors.push(msg) };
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

  it('resolveUploadBucket 在 staging 路由且未设 staging secret（含空串）时回退默认 staging 桶', () => {
    const stagingRoute = {
      channel: 'staging' as const,
      ref: 'refs/heads/exp/test',
      branchSlug: 'exp-test',
    };
    const prodRoute = { channel: 'prod' as const, ref: 'refs/heads/main', branchSlug: null };

    expect(
      resolveUploadBucket({
        releaseRoute: stagingRoute,
        configuredBucket: 'lean4-ide-releases',
        env: {},
      }),
    ).toBe('lean4-ide-releases-staging');
    expect(
      resolveUploadBucket({
        releaseRoute: stagingRoute,
        configuredBucket: 'lean4-ide-releases',
        env: { R2_BUCKET_STAGING: '', R2_STAGING_BUCKET: 'custom-staging-bucket' },
      }),
    ).toBe('custom-staging-bucket');
    expect(
      resolveUploadBucket({
        releaseRoute: prodRoute,
        configuredBucket: 'lean4-ide-releases',
        env: { R2_BUCKET_STAGING: 'custom-staging-bucket' },
      }),
    ).toBe('lean4-ide-releases');
  });

  it('parseProbeTotal 与 parseCurlProbeHeaders 兼容 HTTP 200 Content-Length（含 0 字节）并拦截 404/500 与未知总量', () => {
    expect(parseProbeTotal({ contentRange: 'bytes 0-0/1234', contentLength: '1' })).toBe(1234);
    expect(parseProbeTotal({ contentRange: '', contentLength: '2048' })).toBe(2048);
    expect(parseProbeTotal({ contentRange: '', contentLength: '0' })).toBe(0);
    expect(parseProbeTotal({ contentRange: 'bytes 0-0/*', contentLength: '512' })).toBe(512);
    expect(() => parseProbeTotal({ contentRange: 'bytes 0-0/*', contentLength: '' })).toThrow(
      /missing valid total length/,
    );
    expect(() =>
      parseProbeTotal({ status: 206, contentRange: 'bytes 0-0/*', contentLength: '1' }),
    ).toThrow(/missing valid total length/);
    expect(
      parseProbeTotal({ status: 206, contentRange: 'bytes 0-0/512', contentLength: '1' }),
    ).toBe(512);
    expect(() =>
      parseCurlProbeHeaders(
        'HTTP/2 206\r\netag: "abc"\r\ncontent-range: bytes 0-0/*\r\ncontent-length: 1\r\n\r\n',
      ),
    ).toThrow(/HTTP 206 missing valid total length/);

    const ok200 = parseCurlProbeHeaders(
      'HTTP/2 200\r\netag: "abc123"\r\ncontent-length: 4096\r\n\r\n',
    );
    expect(ok200).toEqual({ etag: '"abc123"', contentRange: '', contentLength: '4096' });

    const redirectThen206 = parseCurlProbeHeaders(
      'HTTP/1.1 302 Found\r\nlocation: https://cdn.example/x\r\n\r\n' +
        'HTTP/2 206\r\netag: "def"\r\ncontent-range: bytes 0-0/99\r\n\r\n',
    );
    expect(redirectThen206).toEqual({
      etag: '"def"',
      contentRange: 'bytes 0-0/99',
      contentLength: '',
    });

    expect(() => parseCurlProbeHeaders('HTTP/2 404\r\ncontent-length: 146\r\n\r\n')).toThrow(
      /HTTP 404/,
    );
    expect(() => parseCurlProbeHeaders('HTTP/2 500\r\ncontent-length: 64\r\n\r\n')).toThrow(
      /HTTP 500/,
    );
    expect(() => parseCurlProbeHeaders('HTTP/2 200\r\netag: "abc"\r\n\r\n')).toThrow(
      /missing content-range and content-length/,
    );
  });

  it('resolveAssetSourcePath 允许合法子目录 asset.local 并拒绝路径遍历、绝对路径与空值', () => {
    const dirs = {
      root: '/tmp/foundry-root',
      outDir: '/tmp/foundry-root/out',
      extensionDir: '/tmp/foundry-root/ext',
    };
    expect(
      resolveAssetSourcePath(
        { name: 'runner-worker.js', local: 'scripts/assets/runner-worker.js' },
        dirs,
      ),
    ).toBe(resolve('/tmp/foundry-root/scripts/assets/runner-worker.js'));
    expect(resolveAssetSourcePath({ name: 'lean.wasm.gz.bin' }, dirs)).toBe(
      resolve('/tmp/foundry-root/out/lean.wasm.gz.bin'),
    );
    expect(resolveAssetSourcePath({ name: 'lean-std-00.pack.gz.bin', extension: true }, dirs)).toBe(
      resolve('/tmp/foundry-root/ext/lean-std-00.pack.gz.bin'),
    );

    for (const bad of ['../secret', '/etc/passwd', 'a/../b', 'sub\\..\\b', '', '.']) {
      expect(() => resolveAssetSourcePath({ name: 'x', local: bad }, dirs)).toThrow();
      expect(() => resolveAssetSourcePath({ name: bad }, dirs)).toThrow();
      expect(() => resolveAssetSourcePath({ name: bad, extension: true }, dirs)).toThrow();
    }
  });
});

describe('upload-modelscope', () => {
  it('selectModelScopeAssets 在未传 --extensions 且默认扩展目录不存在时仅选择核心资产', () => {
    const core = [{ name: 'lean.wasm.gz.bin' }];
    const ext = [{ name: 'lean-std-00.pack.gz.bin' }];
    expect(
      selectModelScopeAssets({
        coreAssets: core,
        extAssets: ext,
        extensionsOnly: false,
        coreOnly: false,
        hasExplicitExtDir: false,
        extDirExists: false,
      }),
    ).toEqual(core);
    expect(
      selectModelScopeAssets({
        coreAssets: core,
        extAssets: ext,
        extensionsOnly: false,
        coreOnly: false,
        hasExplicitExtDir: true,
        extDirExists: false,
      }),
    ).toEqual([...core, ...ext]);
    expect(
      selectModelScopeAssets({
        coreAssets: core,
        extAssets: ext,
        extensionsOnly: true,
        coreOnly: false,
        hasExplicitExtDir: false,
        extDirExists: false,
      }),
    ).toEqual(ext);
    expect(
      selectModelScopeAssets({
        coreAssets: core,
        extAssets: ext,
        extensionsOnly: false,
        coreOnly: true,
        hasExplicitExtDir: true,
        extDirExists: true,
      }),
    ).toEqual(core);
  });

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

  it('validateRequestedRoot 规范化合法路径并拦截前导斜杠、空段、.、.. 与空值', () => {
    expect(validateRequestedRoot(undefined)).toBeUndefined();
    expect(validateRequestedRoot('wasm-lean4/4.35.0-abc')).toBe('wasm-lean4/4.35.0-abc');
    expect(validateRequestedRoot('wasm-lean4/4.36.0/')).toBe('wasm-lean4/4.36.0');
    expect(validateRequestedRoot('  wasm-lean4/4.36.0///  ')).toBe('wasm-lean4/4.36.0');
    expect(validateRequestedRoot('wasm-lean4-staging\\foo')).toBe('wasm-lean4-staging/foo');
    expect(validateRequestedRoot('wasm-lean4/v..1')).toBe('wasm-lean4/v..1');

    expect(() => validateRequestedRoot('')).toThrow(/不能为空/);
    expect(() => validateRequestedRoot('   ')).toThrow(/不能为空/);
    expect(() => validateRequestedRoot('/wasm-lean4-staging/foo')).toThrow(/开头/);
    expect(() => validateRequestedRoot('/foo')).toThrow(/开头/);
    expect(() => validateRequestedRoot('\\foo')).toThrow(/开头/);
    expect(() => validateRequestedRoot('./wasm-lean4-staging/foo')).toThrow(/空段|"\."|路径遍历/);
    expect(() => validateRequestedRoot('a//b')).toThrow(/空段|"\."|路径遍历/);
    expect(() => validateRequestedRoot('..')).toThrow(/路径遍历/);
    expect(() => validateRequestedRoot('../outside')).toThrow(/路径遍历/);
    expect(() => validateRequestedRoot('wasm-lean4/../other')).toThrow(/路径遍历/);
    expect(() => validateRequestedRoot('wasm-lean4\\..\\other')).toThrow(/路径遍历/);
  });

  it('生产发布拦截裸 wasm-lean4-staging 与反斜杠变体 wasm-lean4-staging\\foo', () => {
    for (const rootArg of [
      'wasm-lean4-staging',
      'wasm-lean4-staging/',
      'wasm-lean4-staging\\foo',
    ]) {
      expect(() =>
        execFileSync(process.execPath, [uploadModelScopeScript, `--root=${rootArg}`, '--dry-run'], {
          env: {
            ...process.env,
            GITHUB_REF: 'refs/heads/main',
            MODELSCOPE_REPO: 'org/assets',
          },
          stdio: 'pipe',
          encoding: 'utf8',
        }),
      ).toThrow(/生产发布禁止使用 staging 前缀/);
    }
  });

  it('assertSafeAssetBasename 接受普通文件名并拦截路径分隔符、空字符串与点段', () => {
    expect(assertSafeAssetBasename('lean.wasm.zst')).toBe('lean.wasm.zst');
    expect(assertSafeAssetBasename('v..1.bin')).toBe('v..1.bin');
    for (const bad of ['', '.', '..', '../evil', 'sub/file.wasm', 'sub\\file.wasm']) {
      expect(() => assertSafeAssetBasename(bad)).toThrow(/资产文件名非法/);
    }
  });

  it('resolveModelScopeTargetRepo 在 staging 通道下按规范化名称拦截生产仓（含 --repo 与大小写/尾斜杠变体）', () => {
    const stagingRoute = {
      channel: 'staging' as const,
      keyRoot: 'wasm-lean4-staging/exp-test',
      branch: 'master',
      modelScopeRepo: 'HQZMSu/lean4-assets-staging',
    };
    expect(
      resolveModelScopeTargetRepo({
        releaseRoute: stagingRoute,
        configuredRepo: 'hqzmsu/lean4-assets/',
      }),
    ).toBe('HQZMSu/lean4-assets-staging');
    expect(
      resolveModelScopeTargetRepo({
        releaseRoute: stagingRoute,
        cliRepo: 'custom-org/staging-assets/',
      }),
    ).toBe('custom-org/staging-assets');
    expect(() =>
      resolveModelScopeTargetRepo({
        releaseRoute: stagingRoute,
        cliRepo: 'HQZMSu/lean4-assets',
      }),
    ).toThrow(/staging 发布禁止通过 --repo 写入生产仓库/);
    expect(() =>
      resolveModelScopeTargetRepo({
        releaseRoute: stagingRoute,
        cliRepo: '  hqzmsu/lean4-assets/// ',
      }),
    ).toThrow(/staging 发布禁止通过 --repo 写入生产仓库/);
    expect(() =>
      resolveModelScopeTargetRepo({
        releaseRoute: stagingRoute,
        stagingRepoEnv: 'HQZMSU/lean4-assets/',
      }),
    ).toThrow(/staging 发布禁止通过 MODELSCOPE_STAGING_REPO 写入生产仓库/);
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

  it('buildRangeProbes 计算首尾 16 字节探测范围并拦截非法字节数', () => {
    expect(buildRangeProbes(1024)).toEqual([
      { label: 'head', start: 0, end: 15, length: 16 },
      { label: 'tail', start: 1008, end: 1023, length: 16 },
    ]);
    expect(buildRangeProbes(10)).toEqual([
      { label: 'head', start: 0, end: 9, length: 10 },
      { label: 'tail', start: 0, end: 9, length: 10 },
    ]);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => buildRangeProbes(bad)).toThrow(/非法/);
    }
  });

  it('verifyRemoteAsset 对 ranged 资产同时校验首尾分片状态、Content-Range、长度、内容与 CORS', async () => {
    const payload = new Uint8Array(100);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i;
    const head = payload.slice(0, 16);
    const tail = payload.slice(84, 100);
    const asset = { name: 'lean.wasm.zst', bytes: 100, ranged: true };
    const url = 'https://cdn-lfs.modelscope.cn/datasets/org/repo/lean.wasm.zst';

    const makeResponse = (
      body: BodyInit,
      {
        status = 206,
        contentRange,
        cors = '*',
      }: { status?: number; contentRange?: string; cors?: string } = {},
    ) =>
      new Response(body, {
        status,
        headers: {
          ...(contentRange ? { 'content-range': contentRange } : {}),
          ...(cors ? { 'access-control-allow-origin': cors } : {}),
        },
      });

    const requestedRanges: string[] = [];
    const okFetch = vi.fn(async (_reqUrl, init) => {
      const range = init.headers.Range;
      requestedRanges.push(range);
      if (range === 'bytes=0-15') {
        return makeResponse(head, { contentRange: 'bytes 0-15/100' });
      }
      if (range === 'bytes=84-99') {
        return makeResponse(tail, { contentRange: 'bytes 84-99/100' });
      }
      throw new Error(`unexpected range: ${range}`);
    });
    await verifyRemoteAsset(asset, {
      url,
      fetchImpl: okFetch,
      expectedHead: head,
      expectedTail: tail,
    });
    expect(requestedRanges).toEqual(['bytes=0-15', 'bytes=84-99']);

    // 尾部 404 应报 not-ready（即使头部缺 CORS，也不能掩盖尾部未就绪）
    const tail404Fetch = vi.fn(async (_reqUrl, init) => {
      if (init.headers.Range === 'bytes=0-15') {
        return makeResponse(head, { contentRange: 'bytes 0-15/100', cors: '' });
      }
      return makeResponse(new Uint8Array(), { status: 404 });
    });
    await expect(
      verifyRemoteAsset(asset, {
        url,
        fetchImpl: tail404Fetch,
        expectedHead: head,
        expectedTail: tail,
      }),
    ).rejects.toMatchObject({ code: 'not-ready', message: expect.stringContaining('(tail)') });

    // 尾部 Content-Range 不符应报 not-ready
    const badRangeFetch = vi.fn(async (_reqUrl, init) => {
      if (init.headers.Range === 'bytes=0-15') {
        return makeResponse(head, { contentRange: 'bytes 0-15/100' });
      }
      return makeResponse(tail, { contentRange: 'bytes 84-99/101' });
    });
    await expect(verifyRemoteAsset(asset, { url, fetchImpl: badRangeFetch })).rejects.toMatchObject(
      { code: 'not-ready', message: expect.stringContaining('Content-Range') },
    );

    // 尾部字节长度不符应报 not-ready
    const shortTailFetch = vi.fn(async (_reqUrl, init) => {
      if (init.headers.Range === 'bytes=0-15') {
        return makeResponse(head, { contentRange: 'bytes 0-15/100' });
      }
      return makeResponse(tail.slice(0, 15), { contentRange: 'bytes 84-99/100' });
    });
    await expect(
      verifyRemoteAsset(asset, { url, fetchImpl: shortTailFetch }),
    ).rejects.toMatchObject({ code: 'not-ready', message: expect.stringContaining('分片长度') });

    // 尾部字节内容不符应报 not-ready
    const corruptedTail = tail.slice();
    corruptedTail[15] = (corruptedTail[15] ?? 0) ^ 0xff;
    const corruptFetch = vi.fn(async (_reqUrl, init) => {
      if (init.headers.Range === 'bytes=0-15') {
        return makeResponse(head, { contentRange: 'bytes 0-15/100' });
      }
      return makeResponse(corruptedTail, { contentRange: 'bytes 84-99/100' });
    });
    await expect(
      verifyRemoteAsset(asset, {
        url,
        fetchImpl: corruptFetch,
        expectedHead: head,
        expectedTail: tail,
      }),
    ).rejects.toMatchObject({ code: 'not-ready', message: expect.stringContaining('字节内容') });

    // 首尾分片均就绪且内容正确，但缺 CORS 时应报 cors
    const missingCorsFetch = vi.fn(async (_reqUrl, init) => {
      if (init.headers.Range === 'bytes=0-15') {
        return makeResponse(head, { contentRange: 'bytes 0-15/100' });
      }
      return makeResponse(tail, { contentRange: 'bytes 84-99/100', cors: '' });
    });
    await expect(
      verifyRemoteAsset(asset, {
        url,
        fetchImpl: missingCorsFetch,
        expectedHead: head,
        expectedTail: tail,
      }),
    ).rejects.toMatchObject({ code: 'cors', host: 'cdn-lfs.modelscope.cn' });
  });

  it('verifyModelScopeHeadAsset 对 LFS pointer 与非 LFS 二进制资产均强制 fail-closed 校验', () => {
    const rawBin = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x28, 0xb5, 0x2f, 0xfd]);
    const rawSha = createHash('sha256').update(rawBin).digest('hex');
    const asset = { name: 'lean-init.pack.zst.bin', bytes: rawBin.length, sha256: rawSha };

    const validPointer = Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${rawSha}\nsize ${rawBin.length}\n`,
      'utf8',
    );
    let capturedMaxBuffer = 0;
    expect(() =>
      verifyModelScopeHeadAsset({
        rootDir: 'wasm-lean4/4.36.0',
        asset,
        workDir: '/tmp/ms',
        execCmdBuffer: (_cmd, _args, opts) => {
          capturedMaxBuffer = opts.maxBuffer ?? 0;
          return validPointer;
        },
      }),
    ).not.toThrow();
    expect(capturedMaxBuffer).toBeGreaterThanOrEqual(asset.bytes + 1024);

    const badPointer = Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize ${rawBin.length}\n`,
      'utf8',
    );
    expect(() =>
      verifyModelScopeHeadAsset({
        rootDir: 'wasm-lean4/4.36.0',
        asset,
        workDir: '/tmp/ms',
        execCmdBuffer: () => badPointer,
      }),
    ).toThrow(/LFS pointer sha256/);

    expect(() =>
      verifyModelScopeHeadAsset({
        rootDir: 'wasm-lean4/4.36.0',
        asset,
        workDir: '/tmp/ms',
        execCmdBuffer: () => rawBin,
      }),
    ).not.toThrow();

    const corruptedBin = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x28, 0xb5, 0x2f, 0x00]);
    expect(() =>
      verifyModelScopeHeadAsset({
        rootDir: 'wasm-lean4/4.36.0',
        asset,
        workDir: '/tmp/ms',
        execCmdBuffer: () => corruptedBin,
      }),
    ).toThrow(/非 LFS 资产/);

    expect(() =>
      verifyModelScopeHeadAsset({
        rootDir: 'wasm-lean4/4.36.0',
        asset: { ...asset, bytes: -1 },
        workDir: '/tmp/ms',
        execCmdBuffer: () => rawBin,
      }),
    ).toThrow(/预期字节数非法/);
  });
});

describe('isUploadedS3ObjectVerified', () => {
  const asset = { key: 'v1/lean.wasm', bytes: 128, sha256: 'a'.repeat(64) };

  it('rejects present-but-mismatched sha256 even when ETag matches localMd5', () => {
    expect(
      isUploadedS3ObjectVerified(
        asset,
        { notFound: false, total: 128, sha256: 'b'.repeat(64), etag: 'deadbeef' },
        'deadbeef',
      ),
    ).toBe(false);
  });

  it('fails closed when both sha256 and etag are empty or localMd5 is empty', () => {
    expect(
      isUploadedS3ObjectVerified(asset, { notFound: false, total: 128, sha256: '', etag: '' }, ''),
    ).toBe(false);
    expect(
      isUploadedS3ObjectVerified(
        asset,
        { notFound: false, total: 128, sha256: '', etag: 'deadbeef' },
        'deadbeef',
      ),
    ).toBe(true);
    expect(
      isUploadedS3ObjectVerified(
        asset,
        { notFound: false, total: 128, sha256: 'a'.repeat(64), etag: '' },
        '',
      ),
    ).toBe(true);
  });

  it('hasRemoteBranchHead 与 buildModelScopeCloneArgs 精确识别远端目标分支并在存在时传 --branch', () => {
    const heads = [
      '1111111111111111111111111111111111111111\trefs/heads/master',
      '2222222222222222222222222222222222222222\trefs/heads/staging',
      '3333333333333333333333333333333333333333\trefs/heads/staging-old',
    ].join('\n');
    expect(hasRemoteBranchHead(heads, 'staging')).toBe(true);
    expect(hasRemoteBranchHead(heads, 'master')).toBe(true);
    expect(hasRemoteBranchHead(heads, 'stag')).toBe(false);
    expect(hasRemoteBranchHead('', 'staging')).toBe(false);

    const withBranch = buildModelScopeCloneArgs({
      credentialHelper: '/tmp/helper.sh',
      repoUrl: 'https://modelscope.cn/datasets/org/repo.git',
      work: '/tmp/work',
      repoBranch: 'staging',
      hasTargetBranch: true,
    });
    expect(withBranch).toContain('--branch');
    expect(withBranch[withBranch.indexOf('--branch') + 1]).toBe('staging');

    const withoutBranch = buildModelScopeCloneArgs({
      credentialHelper: '/tmp/helper.sh',
      repoUrl: 'https://modelscope.cn/datasets/org/repo.git',
      work: '/tmp/work',
      repoBranch: 'staging',
      hasTargetBranch: false,
    });
    expect(withoutBranch).not.toContain('--branch');
  });

  it('describeAsset / bytesEqual / readLocalSlice / removeTree / runWithConcurrency 覆盖本地与并发原语', async () => {
    const msEntry = (extra: { name: string; uncompressedBytes?: number }) => ({
      bytes: 0,
      sha256: '0'.repeat(64),
      ...extra,
    });
    expect(describeAsset(msEntry({ name: 'lean.wasm.gz.bin', uncompressedBytes: 1024 }))).toContain(
      '1,024',
    );
    expect(describeAsset(msEntry({ name: 'lean.mjs' }))).toBe('Emscripten glue');
    expect(describeAsset(msEntry({ name: 'lean-init.index.json' }))).toBe('Init olean 分片索引');
    expect(describeAsset(msEntry({ name: 'lean-init-00.pack.gz.bin' }))).toBe('Init olean pack');
    expect(describeAsset(msEntry({ name: 'producer-receipt.json' }))).toBe('构建回执');
    expect(describeAsset(msEntry({ name: 'runner-worker.js' }))).toBe('Worker 入口');
    expect(describeAsset(msEntry({ name: 'other.bin' }))).toBe('');

    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(bytesEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'ms-helpers-'));
    const file = join(dir, 'sample.bin');
    writeFileSync(file, Buffer.from('0123456789abcdef'));
    expect(Buffer.from(readLocalSlice(file, 2, 4)).toString()).toBe('2345');
    expect(() => readLocalSlice(file, 14, 8)).toThrow(/提前结束/);
    removeTree(dir);

    const results = await runWithConcurrency([10, 20, 30, 40], 2, async (v, i) => v + i);
    expect(results).toEqual([10, 21, 32, 43]);
  });

  it('verifyRemote 支持并发校验、主站缺 CORS 非严格模式降级告警以及严格模式快速失败', async () => {
    const payload = Buffer.from('lean-asset-body-bytes');
    const sha = createHash('sha256').update(payload).digest('hex');
    const asset = { name: 'lean.mjs', bytes: payload.length, sha256: sha, ranged: false };
    const sleepImpl = vi.fn(async () => {});

    // 200 + CORS 正常通过
    await verifyRemote({
      assets: [asset],
      attempts: 2,
      sleepImpl,
      urlResolver: (name) => `https://cdn-lfs.modelscope.cn/${name}`,
      fetchImpl: vi.fn(
        async () =>
          new Response(payload, {
            status: 200,
            headers: { 'access-control-allow-origin': '*' },
          }),
      ),
    });

    // 主站缺 CORS 在非严格模式下连续 3 次后降级放行（不抛错）
    const originNoCorsFetch = vi.fn(async () => {
      const resp = new Response(payload, { status: 200 });
      Object.defineProperty(resp, 'url', { value: 'https://modelscope.cn/datasets/a/b/lean.mjs' });
      return resp;
    });
    await verifyRemote({
      assets: [asset],
      attempts: 5,
      strict: false,
      sleepImpl,
      urlResolver: (name) => `https://modelscope.cn/datasets/a/b/${name}`,
      fetchImpl: originNoCorsFetch,
    });
    expect(originNoCorsFetch).toHaveBeenCalledTimes(3);

    // 严格模式下主站缺 CORS 快速失败
    await expect(
      verifyRemote({
        assets: [asset],
        attempts: 5,
        strict: true,
        sleepImpl,
        urlResolver: (name) => `https://modelscope.cn/datasets/a/b/${name}`,
        fetchImpl: vi.fn(async () => new Response(payload, { status: 200 })),
      }),
    ).rejects.toThrow(/1 个资产远端校验未通过/);

    // 503 重试耗尽后抛出 AggregateError
    await expect(
      verifyRemote({
        assets: [asset],
        attempts: 2,
        strict: false,
        sleepImpl,
        urlResolver: (name) => `https://cdn-lfs.modelscope.cn/${name}`,
        fetchImpl: vi.fn(async () => new Response('err', { status: 503 })),
      }),
    ).rejects.toThrow(/1 个资产远端校验未通过/);
  });
});

describe('upload-assets in-process flows', () => {
  const makeFixture = () => {
    const dir = mkdtempSync(join(tmpdir(), 'upload-assets-flow-'));
    const payload = Buffer.from('lean-wasm-runtime-payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const md5 = createHash('md5').update(payload).digest('hex');
    writeFileSync(join(dir, 'lean.mjs'), payload);
    const asset = {
      name: 'lean.mjs',
      key: 'wasm-lean4/4.36.0-abc/lean.mjs',
      bytes: payload.length,
      sha256,
      contentType: 'text/javascript',
    };
    const manifestData = {
      leanVersion: '4.36.0',
      cacheKey: 'abc',
      bucket: 'lean-bucket',
      primary: { label: 'R2', baseUrl: '/cdn/' },
      assets: [asset],
    };
    return { dir, payload, sha256, md5, asset, manifestData };
  };

  it('headS3 解析正常元数据、404 与异常错误', () => {
    const ok = headS3(
      { key: 'wasm-lean4/4.36.0-abc/lean.mjs' },
      {
        bucketName: 'b',
        awsImpl: () =>
          JSON.stringify({
            ETag: '"abcd1234-1"',
            ContentLength: 42,
            Metadata: { sha256: 'deadbeef' },
          }),
      },
    );
    expect(ok).toEqual({ etag: 'abcd1234', total: 42, sha256: 'deadbeef' });

    const missing = headS3(
      { key: 'wasm-lean4/4.36.0-abc/missing.mjs' },
      {
        bucketName: 'b',
        awsImpl: () => {
          throw new Error('An error occurred (404) when calling HeadObject: Not Found');
        },
      },
    );
    expect(missing).toEqual({ etag: '', total: 0, notFound: true });

    const err = headS3(
      { key: 'wasm-lean4/4.36.0-abc/err.mjs' },
      {
        bucketName: 'b',
        awsImpl: () => {
          throw new Error('AccessDenied');
        },
      },
    );
    expect(err.error).toContain('AccessDenied');

    const timeout4040 = headS3(
      { key: 'wasm-lean4/4.36.0-abc/timeout.mjs' },
      {
        bucketName: 'b',
        awsImpl: () => {
          throw new Error('socket hung up after 4040ms (request id: 9840412)');
        },
      },
    );
    expect(timeout4040.notFound).toBeUndefined();
    expect(timeout4040.error).toContain('4040ms');
  });

  it('probeRemote 支持 fetch 206、fetch 失败回退 curl、404 notFound 与非 404 抛出', async () => {
    const { asset, manifestData, md5, dir } = makeFixture();
    try {
      const sleepImpl = vi.fn(async () => {});
      const ok = await probeRemote(asset, 1, {
        manifestData,
        origin: 'https://example.test',
        sleepImpl,
        fetchImpl: vi.fn(
          async () =>
            new Response('', {
              status: 206,
              headers: {
                etag: `"${md5}-1"`,
                'content-range': `bytes 0-0/${asset.bytes}`,
              },
            }),
        ),
      });
      expect(ok).toEqual({ etag: md5, total: asset.bytes });

      const viaCurl = await probeRemote(asset, 1, {
        manifestData,
        origin: 'https://example.test',
        sleepImpl,
        fetchImpl: vi.fn(async () => {
          throw new Error('proxy required');
        }),
        runImpl: vi.fn(
          () => `HTTP/2 206\r\netag: "${md5}"\r\ncontent-range: bytes 0-0/${asset.bytes}\r\n`,
        ),
      });
      expect(viaCurl).toEqual({ etag: md5, total: asset.bytes });

      const notFound = await probeRemote(asset, 2, {
        manifestData,
        origin: 'https://example.test',
        sleepImpl,
        fetchImpl: vi.fn(async () => new Response('', { status: 404 })),
        runImpl: vi.fn(() => 'HTTP/2 404\r\n'),
      });
      expect(notFound).toEqual({ etag: '', total: 0, notFound: true });
      expect(sleepImpl).toHaveBeenCalledTimes(1);

      await expect(
        probeRemote(asset, 1, {
          manifestData,
          origin: 'https://example.test',
          sleepImpl,
          fetchImpl: vi.fn(async () => new Response('', { status: 503 })),
          runImpl: vi.fn(() => 'HTTP/2 503\r\n'),
        }),
      ).rejects.toThrow(/HTTP 503/);
    } finally {
      removeTree(dir);
    }
  });

  it('runUploadCli 覆盖 verify-only、S3 上传/并发竞争/冲突与 R2/local 上传路径', async () => {
    const { dir, asset, manifestData, sha256, md5 } = makeFixture();
    const logger = { log: vi.fn(), error: vi.fn() };
    const exitImpl = vi.fn();
    const baseOpts = {
      manifestData,
      rootDir: dir,
      outDirPath: dir,
      extensionDirPath: dir,
      onlyFilters: [],
      extensionsOnly: false,
      releasePrefixValue: 'wasm-lean4/4.36.0-abc',
      bucketName: 'lean-bucket',
      logger,
      exitImpl,
    };

    try {
      // 1. --only 未匹配抛错
      await expect(
        runUploadCli({ ...baseOpts, onlyFilters: ['non-existent.bin'] }),
      ).rejects.toThrow(/no manifest asset matches/);

      // 2. verify-only: 一致 / 404 / 探测异常
      const verifyOk = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        verifyOnlyMode: true,
        headS3Impl: () => ({ etag: md5, total: asset.bytes, sha256 }),
      });
      expect(verifyOk).toMatchObject({ skipped: 1, failures: 0 });

      const verify404 = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        verifyOnlyMode: true,
        headS3Impl: () => ({ etag: '', total: 0, notFound: true }),
      });
      expect(verify404.failures).toBe(1);

      const verifyMismatch = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        verifyOnlyMode: true,
        probeRemoteImpl: async () => ({ etag: 'wrong', total: asset.bytes }),
      });
      expect(verifyMismatch.failures).toBe(1);

      // 3. S3 dry-run + 真实上传 + 核验通过 + 核验失败 + 并发 If-None-Match 竞争
      const s3Dry = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        dryRunMode: true,
        headS3Impl: () => ({ etag: '', total: 0, notFound: true }),
        awsArgsImpl: (a) => [...a],
      });
      expect(s3Dry).toMatchObject({ uploaded: 0, failures: 0 });

      let headCalls = 0;
      const s3Ok = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        headS3Impl: () => {
          headCalls += 1;
          return headCalls === 1
            ? { etag: '', total: 0, notFound: true }
            : { etag: md5, total: asset.bytes, sha256 };
        },
        awsImpl: vi.fn(() => ''),
      });
      expect(s3Ok).toMatchObject({ uploaded: 1, verified: 1, failures: 0 });

      const s3RaceSkip = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        headS3Impl: vi
          .fn()
          .mockReturnValueOnce({ etag: '', total: 0, notFound: true })
          .mockReturnValueOnce({ etag: md5, total: asset.bytes, sha256 }),
        awsImpl: vi.fn(() => {
          throw new Error('An error occurred (PreconditionFailed) 412');
        }),
      });
      expect(s3RaceSkip).toMatchObject({ skipped: 1, failures: 0 });

      const s3Conflict = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        headS3Impl: () => ({ etag: 'other', total: asset.bytes + 1 }),
      });
      expect(s3Conflict.failures).toBe(1);

      // 4. R2 wrangler: dry-run / 正常上传 + probe 校验通过 / 校验失败 / 并发竞争 skip / local 模式
      const r2Dry = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        dryRunMode: true,
        probeRemoteImpl: async () => ({ etag: '', total: 0, notFound: true }),
      });
      expect(r2Dry.failures).toBe(0);

      const r2Ok = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        probeRemoteImpl: vi
          .fn()
          .mockResolvedValueOnce({ etag: '', total: 0, notFound: true })
          .mockResolvedValueOnce({ etag: md5, total: asset.bytes }),
        wranglerImpl: vi.fn(),
      });
      expect(r2Ok).toMatchObject({ uploaded: 1, verified: 1, failures: 0 });

      const r2RaceSkip = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        probeRemoteImpl: vi
          .fn()
          .mockResolvedValueOnce({ etag: '', total: 0, notFound: true })
          .mockResolvedValueOnce({ etag: md5, total: asset.bytes }),
        wranglerImpl: vi.fn(() => {
          throw new Error('wrangler conflict');
        }),
      });
      expect(r2RaceSkip).toMatchObject({ skipped: 1, failures: 0 });

      const r2Local = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        localMode: true,
        wranglerImpl: vi.fn(),
      });
      expect(r2Local).toMatchObject({ uploaded: 1, failures: 0 });

      // 5. skip unchanged (with forceUploadMode) + S3 post-verify failure + S3 race mismatch
      const s3Skip = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        forceUploadMode: true,
        headS3Impl: () => ({ etag: md5, total: asset.bytes, sha256 }),
      });
      expect(s3Skip).toMatchObject({ skipped: 1, failures: 0 });

      const s3VerifyFail = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        headS3Impl: vi
          .fn()
          .mockReturnValueOnce({ etag: '', total: 0, notFound: true })
          .mockReturnValueOnce({ etag: 'bad', total: asset.bytes }),
        awsImpl: vi.fn(() => ''),
      });
      expect(s3VerifyFail.failures).toBe(1);

      const s3RaceMismatch = await runUploadCli({
        ...baseOpts,
        s3Mode: true,
        headS3Impl: vi
          .fn()
          .mockReturnValueOnce({ etag: '', total: 0, notFound: true })
          .mockReturnValueOnce({ etag: 'different', total: asset.bytes + 2 }),
        awsImpl: vi.fn(() => {
          throw new Error('PreconditionFailed 412');
        }),
      });
      expect(s3RaceMismatch.failures).toBe(1);

      // 6. R2 probe error + post-upload probe failure + post-upload probe throw
      const r2ProbeErr = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        probeRemoteImpl: async () => {
          throw new Error('gateway down');
        },
      });
      expect(r2ProbeErr.failures).toBe(1);

      const r2AfterFail = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        probeRemoteImpl: vi
          .fn()
          .mockResolvedValueOnce({ etag: '', total: 0, notFound: true })
          .mockResolvedValueOnce({ etag: 'bad', total: asset.bytes }),
        wranglerImpl: vi.fn(),
      });
      expect(r2AfterFail.failures).toBe(1);

      const r2AfterThrow = await runUploadCli({
        ...baseOpts,
        s3Mode: false,
        probeRemoteImpl: vi
          .fn()
          .mockResolvedValueOnce({ etag: '', total: 0, notFound: true })
          .mockRejectedValueOnce(new Error('edge 502')),
        wranglerImpl: vi.fn(),
      });
      expect(r2AfterThrow.failures).toBe(1);

      // 7. 本地文件缺失与校验失败
      await expect(
        runUploadCli({
          ...baseOpts,
          manifestData: {
            ...manifestData,
            assets: [{ ...asset, name: 'missing.mjs', key: 'wasm-lean4/4.36.0-abc/missing.mjs' }],
          },
        }),
      ).rejects.toThrow(/missing/);

      await expect(
        runUploadCli({
          ...baseOpts,
          manifestData: {
            ...manifestData,
            assets: [{ ...asset, sha256: '0'.repeat(64) }],
          },
        }),
      ).rejects.toThrow(/failed local verification/);
    } finally {
      removeTree(dir);
    }
  });

  it('parseOption 与 parseOnlyArgs 不把后续 --flag 吞作参数值', () => {
    expect(parseOption(['--bucket', '--dry-run'], '--bucket')).toBeUndefined();
    expect(parseOption(['--bucket', 'my-bucket', '--dry-run'], '--bucket')).toBe('my-bucket');
    expect(parseOption(['--bucket=inline-bucket'], '--bucket')).toBe('inline-bucket');
    expect(
      parseOnlyArgs(['--only', '--dry-run', '--only', 'a.wasm', '--only=b.wasm', '--only']),
    ).toEqual(['a.wasm', 'b.wasm']);
  });

  it('readBooleanFlag 严格解析 --flag=false/0 与非法值，防止 --prune=false 触发删除', () => {
    expect(readBooleanFlag(parseFlagMap(['--prune']), 'prune')).toBe(true);
    expect(readBooleanFlag(parseFlagMap(['--prune=true']), 'prune')).toBe(true);
    expect(readBooleanFlag(parseFlagMap(['--prune=1']), 'prune')).toBe(true);
    expect(readBooleanFlag(parseFlagMap(['--prune=false']), 'prune')).toBe(false);
    expect(readBooleanFlag(parseFlagMap(['--prune', '0']), 'prune')).toBe(false);
    expect(readBooleanFlag(parseFlagMap([]), 'prune')).toBe(false);
    expect(() => readBooleanFlag(parseFlagMap(['--prune=yes']), 'prune')).toThrow(
      /布尔参数 --prune/,
    );
    expect(() => readBooleanFlag(parseFlagMap(['--prune=']), 'prune')).toThrow(/布尔参数 --prune/);
  });
});
