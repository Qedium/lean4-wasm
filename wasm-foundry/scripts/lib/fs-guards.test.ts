import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliError } from './cli.ts';
import { optionalDir, requireDir, requireFile } from './fs-guards.ts';

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-guards-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('fs-guards', () => {
  describe('requireDir', () => {
    it('returns the resolved absolute path for an existing directory', () => {
      const root = makeTempDir();
      const sub = join(root, 'nested');
      mkdirSync(sub);

      expect(requireDir(sub, 'outDir')).toBe(resolve(sub));
      expect(requireDir(join(sub, '.'), 'outDir')).toBe(resolve(sub));
    });

    it('throws CliError when path is empty or whitespace-only', () => {
      expect(() => requireDir('', 'outDir')).toThrow(CliError);
      expect(() => requireDir('', 'outDir')).toThrow('outDir 不能为空');
      expect(() => requireDir('   \t\n', 'outDir')).toThrow('outDir 不能为空');
    });

    it('throws CliError when path does not exist or points to a regular file', () => {
      const root = makeTempDir();
      const missing = join(root, 'missing-dir');
      const filePath = join(root, 'sample.txt');
      writeFileSync(filePath, 'ok\n');

      expect(() => requireDir(missing, 'srcDir')).toThrow(CliError);
      expect(() => requireDir(missing, 'srcDir')).toThrow(`srcDir 不是目录: ${resolve(missing)}`);
      expect(() => requireDir(filePath, 'srcDir')).toThrow(`srcDir 不是目录: ${resolve(filePath)}`);
    });
  });

  describe('requireFile', () => {
    it('returns the resolved absolute path for an existing regular file', () => {
      const root = makeTempDir();
      const filePath = join(root, 'manifest.json');
      writeFileSync(filePath, '{}\n');

      expect(requireFile(filePath, 'manifest')).toBe(resolve(filePath));
    });

    it('throws CliError when path is empty or whitespace-only', () => {
      expect(() => requireFile('', 'manifest')).toThrow(CliError);
      expect(() => requireFile('', 'manifest')).toThrow('manifest 不能为空');
      expect(() => requireFile('  ', 'manifest')).toThrow('manifest 不能为空');
    });

    it('throws CliError when path does not exist or points to a directory', () => {
      const root = makeTempDir();
      const missing = join(root, 'missing.json');

      expect(() => requireFile(missing, 'manifest')).toThrow(CliError);
      expect(() => requireFile(missing, 'manifest')).toThrow(
        `manifest 不是文件: ${resolve(missing)}`,
      );
      expect(() => requireFile(root, 'manifest')).toThrow(`manifest 不是文件: ${resolve(root)}`);
    });
  });

  describe('optionalDir', () => {
    it('returns undefined when path is undefined', () => {
      expect(optionalDir(undefined, 'cacheDir')).toBeUndefined();
    });

    it('returns the resolved absolute path for an existing directory', () => {
      const root = makeTempDir();
      expect(optionalDir(root, 'cacheDir')).toBe(resolve(root));
    });

    it('throws CliError on empty string, missing path, or regular file', () => {
      const root = makeTempDir();
      const missing = join(root, 'nope');
      const filePath = join(root, 'file.bin');
      writeFileSync(filePath, 'x');

      expect(() => optionalDir('', 'cacheDir')).toThrow('cacheDir 不能为空');
      expect(() => optionalDir(missing, 'cacheDir')).toThrow(
        `cacheDir 不是目录: ${resolve(missing)}`,
      );
      expect(() => optionalDir(filePath, 'cacheDir')).toThrow(
        `cacheDir 不是目录: ${resolve(filePath)}`,
      );
    });
  });
});
