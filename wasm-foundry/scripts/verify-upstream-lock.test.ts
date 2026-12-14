import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCK_PATH,
  isValidCommitSha,
  loadUpstreamLock,
  resolveUpstreamPackage,
  validateUpstreamLock,
  type GitRunner,
} from './verify-upstream-lock.ts';

const dirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const validManifest = () => ({
  schemaVersion: 1,
  expectedToolchain: 'leanprover/lean4:v4.36.0',
  packages: [
    {
      name: 'lean-techcore',
      repo: 'Qedium/lean-techcore',
      url: 'https://github.com/Qedium/lean-techcore.git',
      commit: '7638a0a496105087bdc5347fca365b6837738348',
      toolchain: 'leanprover/lean4:v4.36.0',
      packageType: 'lean-extension',
      lakePackage: 'TechCore',
      roots: ['TechCore'],
    },
  ],
});

describe('verify-upstream-lock', () => {
  it('仓库自带 config/upstream-packages.json 通过校验', () => {
    const manifest = loadUpstreamLock(DEFAULT_LOCK_PATH);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.expectedToolchain).toBe('leanprover/lean4:v4.36.0');
    const techcore = manifest.packages.find((pkg) => pkg.name === 'lean-techcore');
    expect(techcore).toBeDefined();
    expect(techcore?.repo).toBe('Qedium/lean-techcore');
    expect(isValidCommitSha(techcore?.commit ?? '')).toBe(true);
  });

  it('拒绝浮动引用、短 SHA 与非法 Commit 格式', () => {
    for (const bad of [
      'main',
      'master',
      'HEAD',
      'latest',
      'v4.36.0',
      '7638a0a',
      'refs/heads/main',
    ]) {
      expect(isValidCommitSha(bad)).toBe(false);
      const manifest = validManifest();
      manifest.packages[0]!.commit = bad;
      expect(() => validateUpstreamLock(manifest)).toThrow(/40 位/);
    }
  });

  it('拒绝 toolchain 不一致或浮动 toolchain', () => {
    const mismatch = validManifest();
    mismatch.packages[0]!.toolchain = 'leanprover/lean4:v4.35.0';
    expect(() => validateUpstreamLock(mismatch)).toThrow(/不一致/);

    const floating = validManifest();
    floating.expectedToolchain = 'leanprover/lean4:nightly';
    floating.packages[0]!.toolchain = 'leanprover/lean4:nightly';
    expect(() => validateUpstreamLock(floating)).toThrow(/浮动引用/);
  });

  it('支持 --local-path 本地路径覆盖并校验 lean-toolchain 一致性', () => {
    const localDir = makeTempDir('upstream-local-');
    writeFileSync(join(localDir, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n');

    const manifest = validateUpstreamLock(validManifest());
    const resolved = resolveUpstreamPackage(manifest.packages[0]!, { localPath: localDir });
    expect(resolved.sourceMode).toBe('local-override');
    expect(resolved.sourceDir).toBe(localDir);

    writeFileSync(join(localDir, 'lean-toolchain'), 'leanprover/lean4:v4.35.0\n');
    expect(() => resolveUpstreamPackage(manifest.packages[0]!, { localPath: localDir })).toThrow(
      /lean-toolchain 不匹配/,
    );
  });

  it('支持 --fetch 按锁定 Commit 检出并校验 HEAD 与 lean-toolchain', () => {
    const destDir = makeTempDir('upstream-fetch-');
    const pkg = validateUpstreamLock(validManifest()).packages[0]!;
    let headChecked = 0;

    const fakeGit: GitRunner = (args, cwd) => {
      if (args[0] === 'init') {
        mkdirSync(join(cwd!, '.git'), { recursive: true });
        return '';
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        headChecked += 1;
        if (headChecked === 1) throw new Error('no HEAD yet');
        return pkg.commit;
      }
      if (args[0] === 'checkout') {
        writeFileSync(join(cwd!, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n');
        return '';
      }
      return '';
    };

    const resolved = resolveUpstreamPackage(pkg, {
      fetch: true,
      destDir,
      git: fakeGit,
    });
    expect(resolved.sourceMode).toBe('fetched');
    expect(resolved.sourceDir).toBe(join(destDir, 'lean-techcore'));
  });

  it('CLI 支持 --json 与 --local-path 输出消费格式', () => {
    const localDir = makeTempDir('upstream-cli-');
    writeFileSync(join(localDir, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n');

    const stdout = execFileSync(
      process.execPath,
      [
        'scripts/verify-upstream-lock.ts',
        '--package',
        'lean-techcore',
        '--local-path',
        localDir,
        '--json',
      ],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    const parsed = JSON.parse(stdout) as {
      packages: Array<{ name: string; sourceMode: string; sourceDir: string }>;
    };
    expect(parsed.packages).toHaveLength(1);
    expect(parsed.packages[0]?.name).toBe('lean-techcore');
    expect(parsed.packages[0]?.sourceMode).toBe('local-override');
    expect(parsed.packages[0]?.sourceDir).toBe(localDir);
  });
});
