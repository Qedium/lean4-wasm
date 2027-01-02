import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAssetsEnv, resolveAssetsEnvFile } from './assets-env.ts';

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'assets-env-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveAssetsEnvFile', () => {
  it('prefers ASSETS_ENV_FILE when set', () => {
    expect(resolveAssetsEnvFile({ ASSETS_ENV_FILE: '/custom/assets.env' })).toBe(
      '/custom/assets.env',
    );
  });

  it('defaults to ~/.config/lean-init/assets.env', () => {
    const resolved = resolveAssetsEnvFile({});
    expect(resolved).toMatch(/\.config[\\/]+lean-init[\\/]+assets\.env$/);
  });
});

describe('loadAssetsEnv', () => {
  it('returns 0 when the env file does not exist', () => {
    const env = {};
    expect(loadAssetsEnv(join(makeTempDir(), 'missing.env'), env)).toBe(0);
    expect(env).toEqual({});
  });

  it('parses unquoted and quoted KEY=VALUE pairs while respecting existing env', () => {
    const file = join(makeTempDir(), 'assets.env');
    writeFileSync(
      file,
      [
        '# comment line',
        '',
        'R2_ENDPOINT="https://example.r2.cloudflarestorage.com"',
        "MODELSCOPE_TOKEN='ms-token-123'",
        'AWS_PROFILE=lean-r2',
        'EMPTY_VAR=""',
        "EMPTY_SINGLE=''",
        'lower_ignored=nope',
        'EXISTING_KEY=from-file',
        'INTENTIONAL_EMPTY=from-file',
      ].join('\n'),
    );
    const env: Record<string, string | undefined> = {
      EXISTING_KEY: 'already-set',
      INTENTIONAL_EMPTY: '',
    };
    const loaded = loadAssetsEnv(file, env);
    expect(loaded).toBe(3);
    expect(env).toEqual({
      EXISTING_KEY: 'already-set',
      INTENTIONAL_EMPTY: '',
      R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      MODELSCOPE_TOKEN: 'ms-token-123',
      AWS_PROFILE: 'lean-r2',
    });
  });

  it('preserves unmatched and mismatched outer quotes verbatim', () => {
    const file = join(makeTempDir(), 'assets.env');
    writeFileSync(
      file,
      [
        'LEADING_DOUBLE="foo',
        'TRAILING_DOUBLE=foo"',
        'MISMATCH_DQ_SQ="abc\'',
        'MISMATCH_SQ_DQ=\'abc"',
        'SINGLE_QUOTE_CHAR="',
      ].join('\n'),
    );
    const env: Record<string, string | undefined> = {};
    const loaded = loadAssetsEnv(file, env);
    expect(loaded).toBe(5);
    expect(env).toEqual({
      LEADING_DOUBLE: '"foo',
      TRAILING_DOUBLE: 'foo"',
      MISMATCH_DQ_SQ: '"abc\'',
      MISMATCH_SQ_DQ: '\'abc"',
      SINGLE_QUOTE_CHAR: '"',
    });
  });
});
