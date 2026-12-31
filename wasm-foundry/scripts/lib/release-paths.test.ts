import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyImmutableManifestKeys,
  classifyExistingObject,
  classifyExistingReleaseFile,
  deriveLeanVersionFromManifest,
  immutableReleasePrefix,
  isPreconditionFailed,
  isS3NotFoundError,
  isStagingReleasePath,
  normalizeReleasePath,
  orderAssetsPointerLast,
  parseLfsPointerSha256,
  releaseRefSlug,
  releaseRelativePath,
  resolveImmutableAssetKey,
  resolveModelScopeRepoForRoute,
  resolveR2BucketForRoute,
  resolveReleaseRoute,
  selectPrunableReleaseDirs,
} from './release-paths.ts';

const sha = 'a'.repeat(64);
const md5 = 'b'.repeat(32);

describe('release-paths: 不可变路径与分支路由', () => {
  it('main 生成 wasm-lean4/<version>-<cacheKey> 不可变前缀', () => {
    expect(
      immutableReleasePrefix({
        leanVersion: '4.36.0',
        cacheKey: 'z95e59062',
        ref: 'refs/heads/main',
      }),
    ).toBe('wasm-lean4/4.36.0-z95e59062');
  });

  it('exp/* 显式路由到独立 staging 前缀', () => {
    expect(releaseRefSlug('refs/heads/exp/audit-53')).toBe('exp-audit-53');
    expect(
      immutableReleasePrefix({
        leanVersion: '4.36.0',
        cacheKey: 'w64-daa8b4b1',
        ref: 'refs/heads/exp/audit-53',
      }),
    ).toBe('wasm-lean4-staging/exp-audit-53/4.36.0-w64-daa8b4b1');
    const route = resolveReleaseRoute('refs/heads/exp/audit-53');
    expect(route).toMatchObject({ channel: 'staging', branch: 'staging' });
    expect(resolveModelScopeRepoForRoute(route)).toBe('HQZMSu/lean4-assets-staging');
    expect(resolveR2BucketForRoute(route, { prodBucket: 'prod-bucket' })).toBe(
      'lean4-ide-releases-staging',
    );
  });

  it('拒绝任意非 main / 非 exp/* 分支写入生产路径', () => {
    for (const ref of [
      'refs/heads/feature/x',
      'refs/tags/runtime-v4.36.0',
      'refs/pull/53/merge',
      'refs/heads/exp/../main',
      'refs/heads/exp/',
    ]) {
      expect(() => resolveReleaseRoute(ref)).toThrow(/refs\/heads\/main/);
      expect(() =>
        immutableReleasePrefix({ leanVersion: '4.36.0', cacheKey: 'z95e59062', ref }),
      ).toThrow();
    }
    expect(resolveReleaseRoute('').channel).toBe('production');
  });

  it('兼容旧版 key 并保留 extensions 相对路径', () => {
    expect(releaseRelativePath('wasm-lean4/4.36.0/lean.mjs', 'lean.mjs')).toBe('lean.mjs');
    expect(releaseRelativePath('wasm-lean4/4.36.0-wasm64/extensions/std/lean-std.index.json')).toBe(
      'extensions/std/lean-std.index.json',
    );
    expect(
      releaseRelativePath(
        'wasm-lean4-staging/exp-audit-53/4.36.0-w64-12345678/extensions/mathlib/a.bin',
      ),
    ).toBe('extensions/mathlib/a.bin');
    expect(
      resolveImmutableAssetKey({
        key: 'wasm-lean4/4.36.0/extensions/std/lean-std-00.pack.gz.bin',
        name: 'lean-std-00.pack.gz.bin',
        prefix: 'wasm-lean4/4.36.0-z95e59062',
      }),
    ).toBe('wasm-lean4/4.36.0-z95e59062/extensions/std/lean-std-00.pack.gz.bin');
  });

  it('统一改写 manifest / extension / depIndexAsset 的 key 与 mirror.prefix', () => {
    const manifest = {
      leanVersion: '4.36.0',
      cacheKey: 'w64-daa8b4b1',
      mirror: {
        label: 'ModelScope',
        baseUrl: 'https://example.test/',
        prefix: 'wasm-lean4/4.36.0-wasm64',
      },
      assets: [{ name: 'lean-lsp.wasm.zst', key: 'wasm-lean4/4.36.0-wasm64/lean-lsp.wasm.zst' }],
      extensions: [
        {
          id: 'std',
          assets: [
            {
              name: 'lean-std.index.json',
              key: 'wasm-lean4/4.36.0-wasm64/extensions/std/lean-std.index.json',
            },
          ],
          depIndexAsset: {
            name: 'mathlib-ondemand-index.json.zst',
            key: 'wasm-lean4/4.36.0-wasm64/extensions/mathlib-ondemand-index.json.zst',
          },
        },
      ],
    };
    applyImmutableManifestKeys(manifest, 'wasm-lean4/4.36.0-w64-daa8b4b1');
    expect(manifest.mirror.prefix).toBe('wasm-lean4/4.36.0-w64-daa8b4b1');
    expect(manifest.assets[0]?.key).toBe('wasm-lean4/4.36.0-w64-daa8b4b1/lean-lsp.wasm.zst');
    expect(manifest.extensions[0]?.assets[0]?.key).toBe(
      'wasm-lean4/4.36.0-w64-daa8b4b1/extensions/std/lean-std.index.json',
    );
    expect(manifest.extensions[0]?.depIndexAsset?.key).toBe(
      'wasm-lean4/4.36.0-w64-daa8b4b1/extensions/mathlib-ondemand-index.json.zst',
    );
  });

  it('normalizeReleasePath 统一规范化发布路径并拒绝前导斜杠、空段、. 与 ..', () => {
    expect(normalizeReleasePath('wasm-lean4/4.36.0-z123')).toBe('wasm-lean4/4.36.0-z123');
    expect(normalizeReleasePath('wasm-lean4/v..1')).toBe('wasm-lean4/v..1');
    expect(normalizeReleasePath('wasm-lean4\\4.36.0\\a.bin')).toBe('wasm-lean4/4.36.0/a.bin');
    expect(normalizeReleasePath('  wasm-lean4/4.36.0///  ', { stripTrailingSlash: true })).toBe(
      'wasm-lean4/4.36.0',
    );
    expect(normalizeReleasePath('   ', { allowEmpty: true })).toBe('');

    for (const bad of [
      '',
      '   ',
      '/wasm-lean4/4.36.0',
      '\\wasm-lean4/4.36.0',
      './wasm-lean4/4.36.0',
      'wasm-lean4/./4.36.0',
      'wasm-lean4//4.36.0',
      'wasm-lean4/4.36.0/',
      '..',
      '../outside',
      'wasm-lean4/../other',
      'wasm-lean4\\..\\other',
    ]) {
      expect(() => normalizeReleasePath(bad)).toThrow();
    }

    expect(isStagingReleasePath('wasm-lean4-staging')).toBe(true);
    expect(isStagingReleasePath('wasm-lean4-staging/exp-a/4.36.0')).toBe(true);
    expect(isStagingReleasePath('wasm-lean4-staging-other/4.36.0')).toBe(false);
    expect(isStagingReleasePath('wasm-lean4/4.36.0')).toBe(false);

    expect(() =>
      resolveImmutableAssetKey({
        key: 'wasm-lean4/4.36.0/./lean.mjs',
        name: 'lean.mjs',
        prefix: 'wasm-lean4/4.36.0-z95e59062',
      }),
    ).toThrow();
    expect(() =>
      resolveImmutableAssetKey({
        name: 'a//b.bin',
        prefix: 'wasm-lean4/4.36.0-z95e59062',
      }),
    ).toThrow();
  });

  it('从清单推导 Lean 版本（优先 leanVersion，其次 key）', () => {
    expect(deriveLeanVersionFromManifest({ leanVersion: '4.36.0' })).toBe('4.36.0');
    expect(
      deriveLeanVersionFromManifest({
        assets: [{ name: 'x', key: 'wasm-lean4/4.36.0-wasm64/x' }],
      }),
    ).toBe('4.36.0');
    expect(deriveLeanVersionFromManifest({ runtime: 'Lean 4.36.0 Init' })).toBe('4.36.0');
  });
});

describe('release-paths: 防覆盖与回滚窗口', () => {
  it('缺失才上传，内容一致幂等跳过，字节/哈希不一致拒绝覆盖', () => {
    const expected = { bytes: 10, sha256: sha, md5 };
    expect(classifyExistingObject(null, expected)).toBe('upload');
    expect(classifyExistingObject({ notFound: true }, expected)).toBe('upload');
    expect(classifyExistingObject({ exists: true, bytes: 10, sha256: sha }, expected)).toBe('skip');
    expect(classifyExistingObject({ exists: true, bytes: 10, etag: `"${md5}-2"` }, expected)).toBe(
      'skip',
    );
    expect(classifyExistingObject({ exists: true, bytes: 11, sha256: sha }, expected)).toBe(
      'conflict',
    );
    expect(
      classifyExistingObject({ exists: true, bytes: 10, sha256: 'c'.repeat(64) }, expected),
    ).toBe('conflict');
  });

  it('识别 412 PreconditionFailed 条件写入冲突，不被 execFileSync --if-none-match 命令行误伤', () => {
    expect(isPreconditionFailed(new Error('HTTP 412 Precondition Failed'))).toBe(true);
    expect(isPreconditionFailed(new Error('PreconditionFailed'))).toBe(true);
    expect(isPreconditionFailed(new Error('network timeout'))).toBe(false);

    const slowDown = Object.assign(
      new Error(
        'Command failed: aws --endpoint-url https://r2.example s3api put-object --bucket b --key k --if-none-match *\nAn error occurred (503) when calling PutObject: SlowDown',
      ),
      { stderr: 'An error occurred (503) when calling PutObject: SlowDown\n' },
    );
    expect(isPreconditionFailed(slowDown)).toBe(false);

    const real412 = Object.assign(
      new Error(
        'Command failed: aws s3api put-object --bucket b --key k --if-none-match *\nAn error occurred (412) when calling the PutObject operation: PreconditionFailed',
      ),
      {
        stderr:
          'An error occurred (412) when calling the PutObject operation: PreconditionFailed\n',
      },
    );
    expect(isPreconditionFailed(real412)).toBe(true);
  });

  it('isS3NotFoundError 仅匹配真实 S3 404/NoSuchKey，不误判 5xx、RequestId 或 CLI 缺失', () => {
    expect(
      isS3NotFoundError(
        new Error('An error occurred (404) when calling the HeadObject operation: Not Found'),
      ),
    ).toBe(true);
    expect(isS3NotFoundError(new Error('NoSuchKey: object missing'))).toBe(true);
    expect(
      isS3NotFoundError(
        new Error(
          'An error occurred (503) when calling the HeadObject operation: Service Unavailable (RequestId: req-40499)',
        ),
      ),
    ).toBe(false);
    expect(isS3NotFoundError(new Error('aws: command not found'))).toBe(false);
    expect(
      isS3NotFoundError(
        new Error(
          'Command failed: aws s3api head-object --key wasm-lean4/4.36.0-w64-404abc/lean.wasm\nConnection timed out',
        ),
      ),
    ).toBe(false);
  });

  it('ModelScope 既有文件用 LFS pointer 或字节哈希核对，禁止原地覆盖', () => {
    const bytes = Buffer.from('payload');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const expected = { bytes: bytes.byteLength, sha256: digest };
    expect(classifyExistingReleaseFile(null, expected)).toBe('upload');
    expect(classifyExistingReleaseFile({ bytes: new Uint8Array(bytes) }, expected)).toBe('skip');
    expect(
      classifyExistingReleaseFile(
        {
          pointerText: `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize 7\n`,
        },
        expected,
      ),
    ).toBe('skip');
    expect(
      classifyExistingReleaseFile(
        {
          pointerText: `version https://git-lfs.github.com/spec/v1\noid sha256:${'f'.repeat(64)}\n`,
        },
        expected,
      ),
    ).toBe('conflict');
    expect(classifyExistingReleaseFile({ bytes: new Uint8Array([1]) }, expected)).toBe('conflict');
    expect(parseLfsPointerSha256(`oid sha256:${digest}`)).toBe(digest);
  });

  it('manifest / index / SHA256SUMS 排在数据分片之后上传', () => {
    const ordered = orderAssetsPointerLast([
      { name: 'lean-init.index.json' },
      { name: 'lean-init-00.pack.gz.bin' },
      { name: 'SHA256SUMS' },
      { name: 'mathlib-ondemand-index.json.zst' },
      { name: 'runner-worker.js' },
    ]);
    expect(ordered.map((asset) => asset.name)).toEqual([
      'lean-init-00.pack.gz.bin',
      'runner-worker.js',
      'lean-init.index.json',
      'SHA256SUMS',
      'mathlib-ondemand-index.json.zst',
    ]);
  });

  it('--prune 至少保留当前版本与 1 个历史回滚版本', () => {
    expect(
      selectPrunableReleaseDirs(
        ['4.36.0-z11111111', '4.36.0-z22222222', '4.36.0-z33333333', '4.36.0-z44444444'],
        '4.36.0-z44444444',
        1,
      ),
    ).toEqual(['4.36.0-z22222222', '4.36.0-z11111111']);
    expect(selectPrunableReleaseDirs(['4.36.0-z11111111'], '4.36.0-z11111111', 1)).toEqual([]);
  });

  it('--prune 按架构/产物族分桶，发布 wasm32 不删 wasm64/mathlib，保留 legacy SHA 清理语义', () => {
    expect(
      selectPrunableReleaseDirs(
        [
          '4.36.0-z11111111',
          '4.36.0-z22222222',
          '4.36.0-z33333333',
          '4.36.0-w64-9a4c8e2e',
          '4.36.0-wasm64',
          '4.36.0-mathlib-abcdef01',
        ],
        '4.36.0-z33333333',
        1,
      ),
    ).toEqual(['4.36.0-z11111111']);

    expect(
      selectPrunableReleaseDirs(
        ['4.36.0-w64-1', '4.36.0-w64-2', '4.36.0-w64-3', '4.36.0-z11111111'],
        '4.36.0-w64-3',
        1,
      ),
    ).toEqual(['4.36.0-w64-1']);

    expect(
      selectPrunableReleaseDirs(
        ['custom-dir', '4.36.0-z11111111', '4.36.0-z22222222'],
        'custom-dir',
        1,
      ),
    ).toEqual([]);

    expect(selectPrunableReleaseDirs(['aaa1111', 'bbb2222', 'ccc3333'], '', 1)).toEqual([
      'bbb2222',
      'aaa1111',
    ]);
  });
});
