import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPublishPlan,
  isS3NotFoundMessage,
  deriveModelScopePrefix,
  parseArgs,
  resolvePublishR2Bucket,
  uploadPlanToModelScope,
  uploadPlanToR2,
  verifyModelScopeHeadAsset,
  withExponentialBackoff,
} from './publish-mathlib-r2.ts';

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

describe('publish-mathlib-r2', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeArtifactDir = (includeOndemand: boolean) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'publish-mathlib-r2-'));
    tempDirs.push(dir);
    const packDir = path.join(dir, 'pack');
    mkdirSync(packDir, { recursive: true });

    const indexBytes = Buffer.from(JSON.stringify({ chunks: [], files: [] }));
    const chunkBytes = Buffer.from([1, 2, 3, 4, 5]);
    writeFileSync(path.join(packDir, 'lean-mathlib-full-64.index.json'), indexBytes);
    writeFileSync(path.join(packDir, 'lean-mathlib-full-64-00.pack.zst.bin'), chunkBytes);

    writeFileSync(
      path.join(packDir, 'extensions.json'),
      JSON.stringify([
        {
          id: 'mathlib-full',
          label: 'Mathlib 全量',
          requires: ['std'],
          assets: [
            {
              name: 'lean-mathlib-full-64.index.json',
              source: 'lean-mathlib-full-64.index.json',
              key: 'wasm-lean4/4.36.0-wasm64/extensions/lean-mathlib-full-64.index.json',
              bytes: indexBytes.byteLength,
              sha256: sha256(indexBytes),
              contentType: 'application/json',
            },
            {
              name: 'lean-mathlib-full-64-00.pack.zst.bin',
              source: 'lean-mathlib-full-64-00.pack.zst.bin',
              key: 'wasm-lean4/4.36.0-wasm64/extensions/lean-mathlib-full-64-00.pack.zst.bin',
              bytes: chunkBytes.byteLength,
              sha256: sha256(chunkBytes),
              contentType: 'application/octet-stream',
              encoding: 'zstd',
              uncompressedBytes: 100,
              uncompressedSha256: 'a'.repeat(64),
            },
          ],
        },
      ]),
    );

    if (includeOndemand) {
      const ondemandDir = path.join(dir, 'ondemand');
      mkdirSync(ondemandDir, { recursive: true });
      const raw = Buffer.from(JSON.stringify({ schema: 1, modules: {}, chunks: [] }));
      const zst = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 9, 9]);
      writeFileSync(path.join(ondemandDir, 'mathlib-ondemand-index.json'), raw);
      writeFileSync(path.join(ondemandDir, 'mathlib-ondemand-index.json.zst'), zst);
    }

    return dir;
  };

  it('校验分片并自动附带 ondemand depIndexAsset 生成 on-demand 清单片段', () => {
    const dir = makeArtifactDir(true);
    const plan = buildPublishPlan({ artifactDir: dir });

    expect(plan.extension.id).toBe('mathlib-full');
    expect(plan.extension.mode).toBe('on-demand');
    expect(plan.extension.depIndexAsset?.name).toBe('mathlib-ondemand-index.json.zst');
    expect(plan.keyPrefix).toMatch(/^wasm-lean4\/4\.36\.0-w64-[0-9a-f]{8}$/);
    expect(plan.extension.depIndexAsset?.key).toBe(
      `${plan.keyPrefix}/extensions/mathlib-ondemand-index.json.zst`,
    );
    expect(plan.extension.assets.every((asset) => asset.key.startsWith(`${plan.keyPrefix}/`))).toBe(
      true,
    );
    expect(plan.extension.assets[0]).not.toHaveProperty('source');
    expect(plan.uploadEntries).toHaveLength(3);
  });

  it('不含 ondemand 索引时默认输出 eager 模式，且拒绝损坏文件', () => {
    const dir = makeArtifactDir(false);
    const plan = buildPublishPlan({ artifactDir: dir });
    expect(plan.extension.mode).toBe('eager');
    expect(plan.extension.depIndexAsset).toBeUndefined();
    expect(plan.uploadEntries).toHaveLength(2);

    // 破坏文件内容触发 SHA-256 校验失败
    writeFileSync(
      path.join(dir, 'pack', 'lean-mathlib-full-64-00.pack.zst.bin'),
      Buffer.from([9, 9, 9, 9, 9]),
    );
    expect(() => buildPublishPlan({ artifactDir: dir })).toThrow(/SHA-256/);
  });

  it('幂等上传 R2：远端哈希一致时跳过，缺失时执行 put-object，支持 dry-run', () => {
    const dir = makeArtifactDir(false);
    const plan = buildPublishPlan({ artifactDir: dir });

    const dry = uploadPlanToR2({
      entries: plan.uploadEntries,
      bucket: 'lean4-ide-releases',
      endpoint: 'https://r2.example.test',
      dryRun: true,
      log: () => {},
    });
    expect(dry).toEqual({ uploaded: 0, skipped: 2 });

    const first = plan.uploadEntries[0]!;
    const second = plan.uploadEntries[1]!;
    const uploadedKeys = new Set<string>();
    const execAws = vi.fn((args: readonly string[]) => {
      const cmd = args[3];
      const keyIdx = args.indexOf('--key');
      const key = args[keyIdx + 1];
      if (cmd === 'head-object') {
        if (key === first.key) {
          return JSON.stringify({
            ContentLength: first.bytes,
            Metadata: { sha256: first.sha256 },
          });
        }
        if (key === second.key && uploadedKeys.has(second.key)) {
          return JSON.stringify({
            ContentLength: second.bytes,
            Metadata: { sha256: second.sha256 },
          });
        }
        throw new Error('404');
      }
      if (cmd === 'put-object' && key) {
        uploadedKeys.add(key);
      }
      return '';
    });

    const res = uploadPlanToR2({
      entries: plan.uploadEntries,
      bucket: 'lean4-ide-releases',
      endpoint: 'https://r2.example.test',
      execAws,
      log: () => {},
      retry: { sleep: () => {} },
    });
    expect(res).toEqual({ uploaded: 1, skipped: 1 });
    const expectedChecksum = Buffer.from(second.sha256, 'hex').toString('base64');
    expect(execAws).toHaveBeenCalledWith(
      expect.arrayContaining([
        'put-object',
        '--cache-control',
        '--checksum-sha256',
        expectedChecksum,
        '--if-none-match',
        '*',
      ]),
    );
    expect(uploadedKeys.has(second.key)).toBe(true);
  });

  it('withExponentialBackoff 对瞬时失败按指数退避重试，对 403 立即失败', () => {
    const delays: number[] = [];
    let attempts = 0;
    const value = withExponentialBackoff(
      'transient',
      () => {
        attempts += 1;
        if (attempts < 3) throw new Error('network timeout');
        return 'ok';
      },
      { attempts: 4, baseDelayMs: 100, maxDelayMs: 1000, sleep: (ms) => delays.push(ms) },
      () => {},
    );
    expect(value).toBe('ok');
    expect(attempts).toBe(3);
    expect(delays).toEqual([100, 200]);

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
  });

  it('S3 head-object 遇到非 404 错误（如鉴权或网络异常）时直接抛出而非静默覆盖', () => {
    const dir = makeArtifactDir(false);
    const plan = buildPublishPlan({ artifactDir: dir });

    const execAws = vi.fn(() => {
      throw new Error('An error occurred (403) when calling the HeadObject operation: Forbidden');
    });

    expect(() =>
      uploadPlanToR2({
        entries: plan.uploadEntries,
        bucket: 'lean4-ide-releases',
        endpoint: 'https://r2.example.test',
        execAws,
        log: () => {},
        retry: { sleep: () => {} },
      }),
    ).toThrow(/S3 head-object 失败.*403/);
  });

  it('推导出魔搭扁平前缀，并支持 dry-run 与 Git LFS 幂等推送', () => {
    const dir = makeArtifactDir(true);
    const plan = buildPublishPlan({ artifactDir: dir });
    expect(deriveModelScopePrefix(plan.extension.assets)).toBe(plan.keyPrefix);
    expect(
      deriveModelScopePrefix([
        {
          name: 'lean-mathlib-full-64.index.json',
          key: 'wasm-lean4/4.36.0-wasm64/extensions/mathlib-full/lean-mathlib-full-64.index.json',
          bytes: 1,
          sha256: 'a'.repeat(64),
          contentType: 'application/json',
        },
      ]),
    ).toBe('wasm-lean4/4.36.0-wasm64');

    const workDir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-work-'));
    tempDirs.push(workDir);

    const dry = uploadPlanToModelScope({
      entries: plan.uploadEntries,
      extensionId: plan.extension.id,
      repo: 'HQZMSu/lean4-assets',
      prefix: plan.keyPrefix,
      workDir,
      token: '',
      dryRun: true,
      log: () => {},
    });
    expect(dry).toEqual({ copied: 3, pushed: false });

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const execCmd = vi.fn((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      if (args.includes('clone')) {
        mkdirSync(workDir, { recursive: true });
      }
      if (args[0] === 'status')
        return `?? ${plan.keyPrefix}/extensions/lean-mathlib-full-64.index.json\n`;
      if (args[0] === 'show') {
        const refPath = args[1] ?? '';
        const entry = plan.uploadEntries.find(
          (item) => refPath === `HEAD:${plan.keyPrefix}/${item.name}`,
        );
        if (!entry) throw new Error(`unexpected git show target: ${refPath}`);
        return `version https://git-lfs.github.com/spec/v1\noid sha256:${entry.sha256}\nsize ${entry.bytes}\n`;
      }
      return '';
    });

    const pushed = uploadPlanToModelScope({
      entries: plan.uploadEntries,
      extensionId: plan.extension.id,
      repo: 'HQZMSu/lean4-assets',
      prefix: plan.keyPrefix,
      workDir,
      token: 'secret-token',
      execCmd,
      log: () => {},
      retry: { sleep: () => {} },
    });
    expect(pushed).toEqual({ copied: 3, pushed: true });
    expect(existsSync(path.join(workDir, plan.keyPrefix, 'mathlib-ondemand-index.json.zst'))).toBe(
      true,
    );
    expect(readFileSync(path.join(workDir, '.gitattributes'), 'utf8')).toContain(
      '*.zst filter=lfs',
    );
    expect(calls.some((c) => c.args[0] === 'push')).toBe(true);
  });

  it('拒绝原地覆盖已存在但字节或哈希不一致的不可变对象', () => {
    const dir = makeArtifactDir(false);
    const plan = buildPublishPlan({ artifactDir: dir });
    const putCalls: string[] = [];
    const execAws = vi.fn((args: readonly string[]) => {
      const cmd = args[3];
      const keyIdx = args.indexOf('--key');
      const key = args[keyIdx + 1] ?? '';
      if (cmd === 'head-object') {
        return JSON.stringify({ ContentLength: 1, Metadata: { sha256: 'f'.repeat(64) } });
      }
      if (cmd === 'put-object') putCalls.push(key);
      return '';
    });
    expect(() =>
      uploadPlanToR2({
        entries: plan.uploadEntries,
        bucket: 'lean4-ide-releases',
        endpoint: 'https://r2.example.test',
        execAws,
        log: () => {},
        retry: { sleep: () => {} },
      }),
    ).toThrow(/拒绝原地覆盖/);
    expect(putCalls).toEqual([]);
  });

  it('exp/* 分支路由到 staging 前缀，任意其它分支拒绝发布', () => {
    const dir = makeArtifactDir(false);
    const staging = buildPublishPlan({ artifactDir: dir, ref: 'refs/heads/exp/audit-53' });
    expect(staging.keyPrefix).toMatch(
      /^wasm-lean4-staging\/exp-audit-53\/4\.36\.0-w64-[0-9a-f]{8}$/,
    );
    expect(staging.uploadEntries.every((entry) => entry.key.startsWith(staging.keyPrefix))).toBe(
      true,
    );
    expect(() => buildPublishPlan({ artifactDir: dir, ref: 'refs/heads/feature/x' })).toThrow(
      /refs\/heads\/main/,
    );
    expect(() =>
      uploadPlanToR2({
        entries: staging.uploadEntries,
        bucket: 'staging-bucket',
        endpoint: 'https://r2.example.test',
        dryRun: true,
        ref: 'refs/heads/feature/x',
        log: () => {},
      }),
    ).toThrow(/refs\/heads\/main/);
  });

  it('resolvePublishR2Bucket 在 exp/* 未显式传 --bucket 时路由到 staging 桶，显式 --bucket 优先保留', () => {
    const parsedDefault = parseArgs(['--artifact-dir', '/tmp/a']);
    expect(parsedDefault.explicitBucket).toBe(false);
    expect(
      resolvePublishR2Bucket({
        ref: 'refs/heads/exp/audit-53',
        bucket: 'lean4-ide-releases',
        explicitBucket: false,
        env: {},
      }),
    ).toBe('lean4-ide-releases-staging');
    expect(
      resolvePublishR2Bucket({
        ref: 'refs/heads/exp/audit-53',
        bucket: 'lean4-ide-releases',
        explicitBucket: false,
        env: { R2_BUCKET_STAGING: '', R2_STAGING_BUCKET: 'alt-staging-bucket' },
      }),
    ).toBe('alt-staging-bucket');

    const parsedExplicit = parseArgs(['--artifact-dir', '/tmp/a', '--bucket', 'override-bucket']);
    expect(parsedExplicit.explicitBucket).toBe(true);
    expect(
      resolvePublishR2Bucket({
        ref: 'refs/heads/exp/audit-53',
        bucket: parsedExplicit.bucket,
        explicitBucket: parsedExplicit.explicitBucket,
        env: { R2_BUCKET_STAGING: 'alt-staging-bucket' },
      }),
    ).toBe('override-bucket');
  });

  it('buildPublishPlan 在扩展资产缺少 key 时保留 extension.id 生成 extensions/<id>/ 路径', () => {
    const dir = makeArtifactDir(false);
    const extPath = path.join(dir, 'pack', 'extensions.json');
    const original = JSON.parse(readFileSync(extPath, 'utf8')) as Array<{
      id: string;
      assets: Array<{ name: string; key?: string }>;
    }>;
    original[0]!.assets[0]!.key = '';
    writeFileSync(extPath, `${JSON.stringify(original, null, 2)}\n`);

    const plan = buildPublishPlan({ artifactDir: dir });
    expect(plan.extension.assets[0]!.key).toMatch(
      new RegExp(`^${plan.keyPrefix}/extensions/${original[0]!.id}/`),
    );
  });

  it('拒绝 asset.source / asset.name / prefix / entry.name 中的路径遍历', () => {
    const dir = makeArtifactDir(false);
    const extPath = path.join(dir, 'pack', 'extensions.json');
    const original = JSON.parse(readFileSync(extPath, 'utf8')) as Array<{
      id: string;
      assets: Array<{
        name: string;
        source?: string;
        key: string;
        bytes: number;
        sha256: string;
        contentType: string;
      }>;
    }>;

    // 1. asset.source 越界
    const badSource = structuredClone(original);
    badSource[0]!.assets[0]!.source = '../escape.bin';
    writeFileSync(extPath, JSON.stringify(badSource));
    expect(() => buildPublishPlan({ artifactDir: dir })).toThrow(/asset\.source/);

    // 2. asset.name 越界
    const badName = structuredClone(original);
    badName[0]!.assets[0]!.name = '../evil.bin';
    writeFileSync(extPath, JSON.stringify(badName));
    expect(() => buildPublishPlan({ artifactDir: dir })).toThrow(/asset\.name/);

    // 恢复正常 plan 测试 uploadPlanToModelScope 的 prefix 与 entry.name  containment
    writeFileSync(extPath, JSON.stringify(original));
    const plan = buildPublishPlan({ artifactDir: dir });
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-sec-'));
    tempDirs.push(workDir);
    const execCmd = vi.fn((_cmd: string, args: readonly string[]) => {
      if (args.includes('clone')) mkdirSync(workDir, { recursive: true });
      return '';
    });

    expect(() =>
      uploadPlanToModelScope({
        entries: plan.uploadEntries,
        extensionId: plan.extension.id,
        repo: 'HQZMSu/lean4-assets',
        prefix: '../escape-prefix',
        workDir,
        token: 'secret-token',
        execCmd,
        log: () => {},
        retry: { sleep: () => {} },
      }),
    ).toThrow(/prefix/);

    expect(() =>
      uploadPlanToModelScope({
        entries: [{ ...plan.uploadEntries[0]!, name: '../escape.bin' }],
        extensionId: plan.extension.id,
        repo: 'HQZMSu/lean4-assets',
        prefix: plan.keyPrefix,
        workDir,
        token: 'secret-token',
        execCmd,
        log: () => {},
        retry: { sleep: () => {} },
      }),
    ).toThrow(/entry\.name/);
  });
});

describe('verifyModelScopeHeadAsset', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeGitRepoWithBlob = (prefix: string, name: string, content: Buffer) => {
    const repoDir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-git-'));
    tempDirs.push(repoDir);
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir });
    const filePath = path.join(repoDir, prefix, name);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
    execFileSync('git', ['add', '--', `${prefix}/${name}`], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'add asset'], { cwd: repoDir });
    return repoDir;
  };

  it('校验真实 git HEAD 中的非 LFS 非 UTF-8 二进制资产：摘要一致通过，损坏或篡改 fail-closed', () => {
    const prefix = 'wasm-lean4/4.36.0-w64-deadbeef';
    const name = 'blob.bin';
    // 包含多段非法 UTF-8 字节序列（0x80..0xff），若经 UTF-8 解码会被替换为 EF BF BD
    const binary = Buffer.from([
      0x28, 0xb5, 0x2f, 0xfd, 0x80, 0x81, 0xc0, 0xc1, 0xfe, 0xff, 0x00, 0x9f,
    ]);
    const repoDir = makeGitRepoWithBlob(prefix, name, binary);
    const validDigest = sha256(binary);

    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: validDigest },
        workDir: repoDir,
      }),
    ).not.toThrow();

    // 篡改期望哈希（模拟资产损坏/摘要不匹配）必须 fail-closed
    const badDigest = sha256(Buffer.from([...binary.subarray(0, -1), 0x9e]));
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: badDigest },
        workDir: repoDir,
      }),
    ).toThrow(/非 LFS 资产字节数或 SHA-256 与清单不一致/);

    // 字节数不匹配必须 fail-closed
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength + 1, sha256: validDigest },
        workDir: repoDir,
      }),
    ).toThrow(/非 LFS 资产字节数或 SHA-256 与清单不一致/);
  });

  it('非 LFS 二进制资产若以 UTF-8 字符串解码会因替换字符导致 fail-closed，而 LFS 指针仍按 oid 校验', () => {
    const prefix = 'wasm-lean4/4.36.0-w64-deadbeef';
    const name = 'chunk.pack.zst.bin';
    const binary = Buffer.from([0x80, 0x82, 0xff, 0xfe, 0xc0, 0xaf]);
    const digest = sha256(binary);

    // 原始 Buffer 返回值：一致通过、损坏抛错
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: digest },
        workDir: os.tmpdir(),
        execCmdBuffer: () => binary,
      }),
    ).not.toThrow();

    const corrupted = Buffer.from([0x80, 0x82, 0xff, 0xfe, 0xc0, 0xae]);
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: digest },
        workDir: os.tmpdir(),
        execCmdBuffer: () => corrupted,
      }),
    ).toThrow(/非 LFS 资产/);

    // 含非法 UTF-8 字节但误用 UTF-8 解码的 Buffer 必须 fail-closed
    const utf8Corrupted = Buffer.from(binary.toString('utf8'), 'utf8');
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: digest },
        workDir: os.tmpdir(),
        execCmdBuffer: () => utf8Corrupted,
      }),
    ).toThrow(/非 LFS 资产/);

    // 含伪造 LFS pointer 头但带有非 ASCII 字节（>=0x80）的二进制资产不得误判为 LFS pointer
    const fakeHeaderBinary = Buffer.concat([
      Buffer.from(
        `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${binary.byteLength}\n`,
      ),
      Buffer.from([0x80, 0xff]),
    ]);
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: digest },
        workDir: os.tmpdir(),
        execCmdBuffer: () => fakeHeaderBinary,
      }),
    ).toThrow(/非 LFS 资产/);

    // 空输出必须 fail-closed（不再静默跳过）
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: digest },
        workDir: os.tmpdir(),
        execCmdBuffer: () => Buffer.alloc(0),
      }),
    ).toThrow(/非 LFS 资产/);

    // LFS pointer 合法通过，oid 不一致抛错
    const validPointer = Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${binary.byteLength}\n`,
    );
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: digest },
        workDir: os.tmpdir(),
        execCmdBuffer: () => validPointer,
      }),
    ).not.toThrow();

    const wrongPointer = Buffer.from(
      `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize ${binary.byteLength}\n`,
    );
    expect(() =>
      verifyModelScopeHeadAsset({
        prefix,
        entry: { name, bytes: binary.byteLength, sha256: digest },
        workDir: os.tmpdir(),
        execCmdBuffer: () => wrongPointer,
      }),
    ).toThrow(/LFS pointer sha256 与清单不一致/);
  });

  it('uploadPlanToModelScope 通过 execCmdBuffer 校验非 LFS 非 UTF-8 资产并拒绝空或损坏输出', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-nonlfs-'));
    tempDirs.push(dir);
    const packDir = path.join(dir, 'pack');
    mkdirSync(packDir, { recursive: true });

    const binary = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x90, 0xa0, 0xfe, 0xff]);
    const digest = sha256(binary);
    writeFileSync(path.join(packDir, 'payload.bin'), binary);
    writeFileSync(
      path.join(packDir, 'extensions.json'),
      JSON.stringify([
        {
          id: 'mathlib-full',
          label: 'Mathlib 全量',
          requires: ['std'],
          assets: [
            {
              name: 'payload.bin',
              source: 'payload.bin',
              key: 'wasm-lean4/4.36.0-wasm64/extensions/payload.bin',
              bytes: binary.byteLength,
              sha256: digest,
              contentType: 'application/octet-stream',
            },
          ],
        },
      ]),
    );

    const plan = buildPublishPlan({ artifactDir: dir });
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-nonlfs-work-'));
    tempDirs.push(workDir);
    const execCmd = vi.fn((_cmd: string, args: readonly string[]) => {
      if (args.includes('clone')) mkdirSync(workDir, { recursive: true });
      if (args[0] === 'status') return `?? ${plan.keyPrefix}/payload.bin\n`;
      return '';
    });

    // 通过 execCmdBuffer 返回原始字节 -> 校验通过
    expect(
      uploadPlanToModelScope({
        entries: plan.uploadEntries,
        extensionId: plan.extension.id,
        repo: 'HQZMSu/lean4-assets',
        prefix: plan.keyPrefix,
        workDir,
        token: 'secret-token',
        execCmd,
        execCmdBuffer: () => binary,
        log: () => {},
        retry: { sleep: () => {} },
      }),
    ).toEqual({ copied: 1, pushed: true });

    // 未提供 execCmdBuffer 且 execCmd 对 git show 返回空串 -> fail-closed
    expect(() =>
      uploadPlanToModelScope({
        entries: plan.uploadEntries,
        extensionId: plan.extension.id,
        repo: 'HQZMSu/lean4-assets',
        prefix: plan.keyPrefix,
        workDir,
        token: 'secret-token',
        execCmd,
        log: () => {},
        retry: { sleep: () => {} },
      }),
    ).toThrow(/非 LFS 资产/);

    // execCmdBuffer 返回损坏的非 UTF-8 字节 -> fail-closed
    const badBinary = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x90, 0xa0, 0xfe, 0x00]);
    expect(() =>
      uploadPlanToModelScope({
        entries: plan.uploadEntries,
        extensionId: plan.extension.id,
        repo: 'HQZMSu/lean4-assets',
        prefix: plan.keyPrefix,
        workDir,
        token: 'secret-token',
        execCmd,
        execCmdBuffer: () => badBinary,
        log: () => {},
        retry: { sleep: () => {} },
      }),
    ).toThrow(/非 LFS 资产/);
  });

  it('parseArgs 对未知参数、多余位置参数、缺值以及非法 --mode/--target 严格 fail-closed', () => {
    const ok = parseArgs([
      '--artifact-dir',
      '/tmp/a',
      '--mode',
      'on-demand',
      '--target',
      'modelscope',
      '--dry-run',
    ]);
    expect(ok.mode).toBe('on-demand');
    expect(ok.target).toBe('modelscope');
    expect(ok.dryRun).toBe(true);

    expect(() => parseArgs(['--artifact-dir', '/tmp/a', '--dry-runn'])).toThrow(/未知参数/);
    expect(() => parseArgs(['--artifact-dir', '/tmp/a', 'stray-positional'])).toThrow(/位置参数/);
    expect(() => parseArgs(['--artifact-dir', '/tmp/a', '--bucket'])).toThrow(/需要一个值/);
    expect(() => parseArgs(['--artifact-dir', '/tmp/a', '--bucket', ''])).toThrow(/不能为空字符串/);
    expect(() => parseArgs(['--artifact-dir', '/tmp/a', '--mode', 'lazy'])).toThrow(/--mode/);
    expect(() => parseArgs(['--artifact-dir', '/tmp/a', '--target', 'modelscpoe'])).toThrow(
      /--target/,
    );
  });

  it('isS3NotFoundMessage 仅放行明确 404/NoSuchKey，拒绝 5xx 与含 404 子串的 RequestId/端口', () => {
    expect(isS3NotFoundMessage('404')).toBe(true);
    expect(isS3NotFoundMessage('  404  ')).toBe(true);
    expect(isS3NotFoundMessage('An error occurred (404) when calling HeadObject: Not Found')).toBe(
      true,
    );
    expect(isS3NotFoundMessage('HTTP status: 404')).toBe(true);
    expect(isS3NotFoundMessage('NoSuchKey: The specified key does not exist')).toBe(true);

    // 5xx 或 RequestId / 端口号中碰巧出现 404 不得被误判为对象不存在
    expect(isS3NotFoundMessage('HTTP 503 Service Unavailable (RequestId: 170404992)')).toBe(false);
    expect(isS3NotFoundMessage('500 InternalError: Not Found upstream gateway')).toBe(false);
    expect(isS3NotFoundMessage('connect ECONNREFUSED 127.0.0.1:4040')).toBe(false);
    expect(isS3NotFoundMessage('RequestId: 170404992 timed out')).toBe(false);

    // 集成验证：uploadPlanToR2 在 head-object 返回 503 + RequestId 含 404 时 fail-closed 抛错而不静默覆盖上传
    const dir = mkdtempSync(path.join(os.tmpdir(), 'publish-r2-503-'));
    tempDirs.push(dir);
    const packDir = path.join(dir, 'pack');
    mkdirSync(packDir, { recursive: true });
    const bytes = Buffer.from('immutable-pack-bytes');
    const digest = sha256(bytes);
    writeFileSync(path.join(packDir, 'demo.bin'), bytes);
    writeFileSync(
      path.join(packDir, 'extensions.json'),
      JSON.stringify([
        {
          id: 'mathlib-full',
          label: 'Mathlib 全量',
          requires: ['std'],
          assets: [
            {
              name: 'demo.bin',
              source: 'demo.bin',
              key: 'wasm-lean4/4.36.0-wasm64/extensions/demo.bin',
              bytes: bytes.byteLength,
              sha256: digest,
              contentType: 'application/octet-stream',
            },
          ],
        },
      ]),
    );
    const plan = buildPublishPlan({ artifactDir: dir });
    const awsCalls: string[][] = [];
    expect(() =>
      uploadPlanToR2({
        entries: plan.uploadEntries,
        bucket: 'qedium-assets',
        endpoint: 'https://r2.example.invalid',
        execAws: (args) => {
          awsCalls.push([...args]);
          throw new Error('HTTP 503 Service Unavailable (RequestId: 170404992)');
        },
        log: () => {},
        retry: { attempts: 1, sleep: () => {} },
      }),
    ).toThrow(/S3 head-object 失败/);
    expect(awsCalls.every((args) => args.includes('head-object'))).toBe(true);
  });

  it('verifyModelScopeHeadAsset 与 uploadPlanToModelScope 对带尾斜杠 prefix 归一化后再拼 git show', () => {
    const binary = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    const digest = sha256(binary);
    const seenSpecs: string[] = [];
    verifyModelScopeHeadAsset({
      prefix: 'wasm-lean4/4.36.0-wasm64/',
      entry: { name: 'demo.bin', bytes: binary.byteLength, sha256: digest },
      workDir: os.tmpdir(),
      execCmdBuffer: (_cmd, args) => {
        seenSpecs.push(args[1] ?? '');
        return binary;
      },
    });
    expect(seenSpecs).toEqual(['HEAD:wasm-lean4/4.36.0-wasm64/demo.bin']);

    // dry-run 日志也使用归一化后的 prefix，不出现双斜杠
    const logs: string[] = [];
    uploadPlanToModelScope({
      entries: [
        {
          name: 'demo.bin',
          filePath: path.join(os.tmpdir(), 'demo.bin'),
          key: 'wasm-lean4/4.36.0-wasm64/demo.bin',
          bytes: binary.byteLength,
          sha256: digest,
          contentType: 'application/octet-stream',
        },
      ],
      extensionId: 'mathlib-full',
      repo: 'HQZMSu/lean4-assets',
      prefix: 'wasm-lean4/4.36.0-wasm64/',
      workDir: os.tmpdir(),
      token: '',
      dryRun: true,
      log: (line) => logs.push(line),
    });
    expect(logs[0]).toContain('modelscope://HQZMSu/lean4-assets/wasm-lean4/4.36.0-wasm64/demo.bin');
    expect(logs[0]).not.toContain('//demo.bin');
  });

  it('远端 staging 分支已存在时直接 clone --branch staging 并跳过 checkout -B', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-staging-exists-'));
    tempDirs.push(dir);
    const binary = Buffer.from([0x10, 0x20, 0x30, 0x40]);
    const digest = sha256(binary);
    const filePath = path.join(dir, 'demo.bin');
    writeFileSync(filePath, binary);
    const workDir = path.join(dir, 'work');
    const calls: string[][] = [];

    const execCmd = vi.fn((_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args.includes('ls-remote') && args.includes('--heads')) {
        return 'deadbeef00000000000000000000000000000000\trefs/heads/staging\n';
      }
      if (args.includes('clone')) {
        mkdirSync(workDir, { recursive: true });
      }
      if (args[0] === 'status') return '?? wasm-lean4-staging/demo.bin\n';
      return '';
    });

    const res = uploadPlanToModelScope({
      entries: [
        {
          name: 'demo.bin',
          filePath,
          key: 'wasm-lean4-staging/demo.bin',
          bytes: binary.byteLength,
          sha256: digest,
          contentType: 'application/octet-stream',
        },
      ],
      extensionId: 'mathlib-full',
      repo: 'HQZMSu/lean4-assets-staging',
      prefix: 'wasm-lean4-staging',
      workDir,
      token: 'secret-token',
      branch: 'staging',
      execCmd,
      execCmdBuffer: () => binary,
      log: () => {},
      retry: { attempts: 1, sleep: () => {} },
    });

    expect(res).toEqual({ copied: 1, pushed: true });
    const lsRemoteCall = calls.find(
      (args) => args.includes('ls-remote') && args.includes('--heads'),
    );
    expect(lsRemoteCall).toBeDefined();
    expect(lsRemoteCall).toContain('credential.helper=');
    expect(lsRemoteCall).toContain('refs/heads/staging');

    const cloneCall = calls.find((args) => args.includes('clone'));
    expect(cloneCall).toBeDefined();
    const branchIdx = cloneCall!.indexOf('--branch');
    expect(branchIdx).toBeGreaterThan(-1);
    expect(cloneCall![branchIdx + 1]).toBe('staging');

    expect(calls.some((args) => args[0] === 'checkout' && args[1] === '-B')).toBe(false);
  });

  it('远端 staging 分支不存在时 clone 默认分支并执行 checkout -B staging', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-staging-missing-'));
    tempDirs.push(dir);
    const binary = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const digest = sha256(binary);
    const filePath = path.join(dir, 'demo.bin');
    writeFileSync(filePath, binary);
    const workDir = path.join(dir, 'work');
    const calls: string[][] = [];

    const execCmd = vi.fn((_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args.includes('ls-remote') && args.includes('--heads')) {
        return '';
      }
      if (args.includes('clone')) {
        mkdirSync(workDir, { recursive: true });
      }
      if (args[0] === 'status') return '?? wasm-lean4-staging/demo.bin\n';
      return '';
    });

    const res = uploadPlanToModelScope({
      entries: [
        {
          name: 'demo.bin',
          filePath,
          key: 'wasm-lean4-staging/demo.bin',
          bytes: binary.byteLength,
          sha256: digest,
          contentType: 'application/octet-stream',
        },
      ],
      extensionId: 'mathlib-full',
      repo: 'HQZMSu/lean4-assets-staging',
      prefix: 'wasm-lean4-staging',
      workDir,
      token: 'secret-token',
      branch: 'staging',
      execCmd,
      execCmdBuffer: () => binary,
      log: () => {},
      retry: { attempts: 1, sleep: () => {} },
    });

    expect(res).toEqual({ copied: 1, pushed: true });
    const cloneCall = calls.find((args) => args.includes('clone'));
    expect(cloneCall).toBeDefined();
    expect(cloneCall).not.toContain('--branch');

    expect(
      calls.some((args) => args[0] === 'checkout' && args[1] === '-B' && args[2] === 'staging'),
    ).toBe(true);
  });

  it('ls-remote 遇到鉴权或网络错误时直接抛错 fail-closed，不回退到 checkout -B', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'publish-ms-staging-err-'));
    tempDirs.push(dir);
    const binary = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
    const digest = sha256(binary);
    const filePath = path.join(dir, 'demo.bin');
    writeFileSync(filePath, binary);
    const workDir = path.join(dir, 'work');
    const calls: string[][] = [];

    const execCmd = vi.fn((_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args.includes('ls-remote') && args.includes('--heads')) {
        throw new Error('fatal: Authentication failed for https://www.modelscope.cn/ (403)');
      }
      if (args.includes('clone')) {
        mkdirSync(workDir, { recursive: true });
      }
      return '';
    });

    expect(() =>
      uploadPlanToModelScope({
        entries: [
          {
            name: 'demo.bin',
            filePath,
            key: 'wasm-lean4-staging/demo.bin',
            bytes: binary.byteLength,
            sha256: digest,
            contentType: 'application/octet-stream',
          },
        ],
        extensionId: 'mathlib-full',
        repo: 'HQZMSu/lean4-assets-staging',
        prefix: 'wasm-lean4-staging',
        workDir,
        token: 'secret-token',
        branch: 'staging',
        execCmd,
        execCmdBuffer: () => binary,
        log: () => {},
        retry: { attempts: 2, sleep: () => {} },
      }),
    ).toThrow(/Authentication failed.*403/);

    expect(calls.some((args) => args.includes('clone'))).toBe(false);
    expect(calls.some((args) => args[0] === 'checkout')).toBe(false);
  });
});
