import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  handleRemoteProbeError,
  isUploadedS3ObjectVerified,
  parseCurlProbeHeaders,
  parseOption,
  parseProbeTotal,
  resolveAssetSourcePath,
  resolveUploadBucket,
} from './upload-assets.ts';
import {
  assertSafeAssetBasename,
  buildModelScopeCloneArgs,
  buildRangeProbes,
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

  it('resolveUploadBucket 在 staging 路由且未设 staging secret（含空串）时回退默认 staging 桶', () => {
    const stagingRoute = { channel: 'staging', ref: 'refs/heads/exp/test', branchSlug: 'exp-test' };
    const prodRoute = { channel: 'prod', ref: 'refs/heads/main', branchSlug: null };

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
      channel: 'staging',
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

    const makeResponse = (body, { status = 206, contentRange, cors = '*' } = {}) =>
      new Response(body, {
        status,
        headers: {
          ...(contentRange ? { 'content-range': contentRange } : {}),
          ...(cors ? { 'access-control-allow-origin': cors } : {}),
        },
      });

    const requestedRanges = [];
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
    corruptedTail[15] ^= 0xff;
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
          capturedMaxBuffer = opts.maxBuffer;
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
    expect(describeAsset({ name: 'lean.wasm.gz.bin', uncompressedBytes: 1024 })).toContain('1,024');
    expect(describeAsset({ name: 'lean.mjs' })).toBe('Emscripten glue');
    expect(describeAsset({ name: 'lean-init.index.json' })).toBe('Init olean 分片索引');
    expect(describeAsset({ name: 'lean-init-00.pack.gz.bin' })).toBe('Init olean pack');
    expect(describeAsset({ name: 'producer-receipt.json' })).toBe('构建回执');
    expect(describeAsset({ name: 'runner-worker.js' })).toBe('Worker 入口');
    expect(describeAsset({ name: 'other.bin' })).toBe('');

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
