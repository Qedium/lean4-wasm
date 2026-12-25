import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPublishPlan,
  deriveModelScopePrefix,
  uploadPlanToModelScope,
  uploadPlanToR2,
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
