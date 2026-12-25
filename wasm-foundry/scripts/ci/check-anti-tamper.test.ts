import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliError } from '../lib/cli.ts';
import { evaluateAntiTamper, isProtectedGatePath, parseLabels } from './check-anti-tamper.ts';

const scriptPath = resolve(import.meta.dirname, 'check-anti-tamper.ts');
const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'anti-tamper-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const runScript = (args: string[], envOverrides: Record<string, string | undefined> = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PR_LABELS_JSON;
  delete env.GITHUB_EVENT_NAME;
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    env,
  });
};

describe('lean4-wasm 防篡改门禁（Anti-Tamper）', () => {
  it('识别所有受保护 CI/Sanitizer/ABI/脚本与 Trae 监工路径', () => {
    expect(isProtectedGatePath('.github/workflows/native-consistency-gate.yml')).toBe(true);
    expect(isProtectedGatePath('.github/trae-hook-guard.json')).toBe(true);
    expect(isProtectedGatePath('.trae/hooks.json')).toBe(true);
    expect(isProtectedGatePath('AGENTS.md')).toBe(true);
    expect(isProtectedGatePath('wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts')).toBe(true);
    expect(isProtectedGatePath('./wasm-foundry/scripts/lib/divergences.ts')).toBe(true);

    expect(isProtectedGatePath('src/library/ir_interpreter.cpp')).toBe(false);
    expect(isProtectedGatePath('wasm-foundry/scripts/ci/trae-hook-guard.mjs')).toBe(false);
    expect(isProtectedGatePath('wasm-foundry/scripts/lib/cpp-memory-corpus.ts')).toBe(false);
    expect(isProtectedGatePath('wasm-foundry/scripts/verify-narrative.test.mjs')).toBe(false);
    expect(isProtectedGatePath('wasm-foundry/scripts/ci/check-anti-tamper.test.ts')).toBe(false);
  });

  it('未授权修改受保护文件时给出对外部贡献者友好的双语指引，带 allow-gate-edit 时放行', () => {
    const blocked = evaluateAntiTamper({
      changedPaths: [
        'src/library/ir_interpreter.cpp',
        'wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts',
      ],
      labels: [],
      eventName: 'pull_request',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toContain('allow-gate-edit');
    expect(blocked.reason).toContain('External contributors');
    expect(blocked.reason).toContain('维护者审阅');

    const bypassed = evaluateAntiTamper({
      changedPaths: ['.github/workflows/native-consistency-gate.yml'],
      labels: ['allow-gate-edit'],
      eventName: 'pull_request',
    });
    expect(bypassed.ok).toBe(true);
    expect(bypassed.bypassed).toBe(true);
  });
});

describe('parseLabels', () => {
  it('解析字符串数组、GitHub label 对象数组及空字符串', () => {
    expect(parseLabels('')).toEqual([]);
    expect(parseLabels('   ')).toEqual([]);
    expect(parseLabels('[]')).toEqual([]);
    expect(parseLabels('["allow-gate-edit", "lane:agent-4"]')).toEqual([
      'allow-gate-edit',
      'lane:agent-4',
    ]);
    expect(parseLabels('[{"name":"allow-gate-edit"},{"name":"bug"},{}]')).toEqual([
      'allow-gate-edit',
      'bug',
      '',
    ]);
  });

  it('遇到非法 JSON 时 fail-closed 抛出 CliError', () => {
    expect(() => parseLabels('{bad json')).toThrow(CliError);
    expect(() => parseLabels('not-json')).toThrow(/JSON/);
  });

  it('遇到非数组 JSON 值时 fail-closed 抛出 CliError', () => {
    expect(() => parseLabels('{}')).toThrow(CliError);
    expect(() => parseLabels('null')).toThrow(CliError);
    expect(() => parseLabels('"allow-gate-edit"')).toThrow(CliError);
    expect(() => parseLabels('123')).toThrow(CliError);
  });
});

describe('check-anti-tamper CLI', () => {
  it('未提供 --paths-file 与 --base 时 fail-closed 以退出码 2 阻断', () => {
    const result = runScript([]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--paths-file');
    expect(result.stderr).toContain('--base');
  });

  it('--labels-json 或 PR_LABELS_JSON 为非法 JSON 时 fail-closed 以退出码 2 阻断', () => {
    const dir = makeTempDir();
    const pathsFile = join(dir, 'paths.txt');
    writeFileSync(pathsFile, 'src/library/ir_interpreter.cpp\n', 'utf8');

    const viaFlag = runScript(['--paths-file', pathsFile, '--labels-json', '{broken']);
    expect(viaFlag.status).toBe(2);
    expect(viaFlag.stderr).toContain('JSON');

    const viaEnv = runScript(['--paths-file', pathsFile], { PR_LABELS_JSON: '{"name":"x"}' });
    expect(viaEnv.status).toBe(2);
    expect(viaEnv.stderr).toContain('JSON');
  });

  it('通过 --paths-file 检查普通变更放行，未授权受保护文件返回退出码 1', () => {
    const dir = makeTempDir();
    const safePaths = join(dir, 'safe.txt');
    writeFileSync(safePaths, 'src/library/ir_interpreter.cpp\n', 'utf8');

    const ok = runScript(['--paths-file', safePaths, '--labels-json', '[]']);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('通过');

    const gatePaths = join(dir, 'gate.txt');
    writeFileSync(gatePaths, 'wasm-foundry/scripts/verify-manifest.mjs\n', 'utf8');

    const blocked = runScript(['--paths-file', gatePaths, '--labels-json', '[]']);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain('allow-gate-edit');

    const overridden = runScript([
      '--paths-file',
      gatePaths,
      '--labels-json',
      '[{"name":"allow-gate-edit"}]',
    ]);
    expect(overridden.status).toBe(0);
    expect(overridden.stdout).toContain('allow-gate-edit');
  });
});
