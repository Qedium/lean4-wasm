import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  mergeDepsContent,
  parseArgs,
  resolveBatteriesOptions,
} from './prepare-batteries-extension.ts';

const script = resolve('scripts/prepare-batteries-extension.ts');

describe('prepare-batteries-extension', () => {
  it('parseArgs 使用 indexOf 保留参数值中的等号并兼容空格形式', () => {
    const args = parseArgs([
      '--bootstrap=/opt/lean=1',
      '--batteries',
      '/tmp/bat=v2',
      '--out-deps=work/deps=test.txt',
      '--flag',
    ]);
    expect(args.get('bootstrap')).toBe('/opt/lean=1');
    expect(args.get('batteries')).toBe('/tmp/bat=v2');
    expect(args.get('out-deps')).toBe('work/deps=test.txt');
    expect(args.get('flag')).toBe('true');
  });

  it('resolveBatteriesOptions 在缺少或空白 --bootstrap 时先抛错而非 resolve 成 cwd', () => {
    expect(() => resolveBatteriesOptions([])).toThrow('缺少 --bootstrap');
    expect(() => resolveBatteriesOptions(['--bootstrap='])).toThrow('缺少 --bootstrap');
    expect(() => resolveBatteriesOptions(['--bootstrap', '   '])).toThrow('缺少 --bootstrap');

    const resolved = resolveBatteriesOptions(['--bootstrap=/tmp/lean']);
    expect(resolved.bootstrap).toBe(resolve('/tmp/lean'));
  });

  it('mergeDepsContent 重复运行对已有 Batteries 与重复键去重，同时保留 Init/Std', () => {
    const allowed = (dep: string) =>
      dep === 'Init' ||
      dep.startsWith('Init/') ||
      dep === 'Std' ||
      dep.startsWith('Std/') ||
      dep === 'Batteries' ||
      dep.startsWith('Batteries/');
    const selected = new Set(['Batteries', 'Batteries/A', 'Batteries/B']);
    const depsByModule = new Map([
      ['Batteries/A', ['Init/Data', 'Std/Core', 'Lean/Meta']],
      ['Batteries/B', ['Batteries/A', 'Init/Data']],
    ]);

    const first = mergeDepsContent('Init/Data:\nInit/Data:\n', selected, depsByModule, allowed);
    const second = mergeDepsContent(first, selected, depsByModule, allowed);

    expect(second).toBe(first);
    const lines = second.trim().split('\n');
    expect(lines.filter((line) => line.startsWith('Batteries:'))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('Batteries/A:'))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('Batteries/B:'))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('Init/Data:'))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('Std/Core:'))).toHaveLength(1);
    expect(second).not.toContain('Lean/Meta');
  });

  it('CLI 缺少 --bootstrap 时以非零码退出', () => {
    expect(() =>
      execFileSync(process.execPath, [script], { cwd: process.cwd(), stdio: 'pipe' }),
    ).toThrow(/缺少 --bootstrap/);
  });
});
