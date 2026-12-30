import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isModuleFile,
  parseStaticImports,
  resolveExtraOptions,
  stripLeanComments,
  topoSortModules,
} from './prepare-extra-extension.ts';

const script = resolve('scripts/prepare-extra-extension.ts');
let work = '';

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'lean-extra-ext-test-'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
});

describe('prepare-extra-extension', () => {
  it('resolveExtraOptions 逐一校验全部必选参数，避免 resolve("") 变成 cwd 掩盖缺失', () => {
    const base = {
      src: '/tmp/src',
      prefix: 'Aesop',
      'out-src': '/tmp/out-src',
      'out-deps': '/tmp/deps.txt',
      'out-order': '/tmp/order.txt',
      'out-meta': '/tmp/meta.json',
    };
    for (const missing of ['src', 'prefix', 'out-src', 'out-deps', 'out-order', 'out-meta']) {
      const argv = Object.entries(base)
        .filter(([key]) => key !== missing)
        .map(([key, value]) => `--${key}=${value}`);
      expect(() => resolveExtraOptions(argv)).toThrow(/用法: prepare-extra-extension\.ts/);
    }
    const resolved = resolveExtraOptions(
      Object.entries(base).map(([key, value]) => `--${key}=${value}`),
    );
    expect(resolved.prefix).toBe('Aesop');
    expect(resolved.srcDir).toBe(resolve('/tmp/src'));
  });

  it('stripLeanComments 与 parseStaticImports 正确剥离单行/嵌套块注释并支持 nonrec 修饰符', () => {
    const sample = [
      'module',
      '-- import Fake.LineComment',
      '/- import Fake.BlockComment -/',
      '/- outer /- nested import Fake.Nested -/ import Fake.Outer -/',
      'public nonrec import Aesop.A -- trailing',
      'private meta import all Aesop.B',
      'prelude',
      'nonrec import Aesop.C',
      'import Init.Data.Nat',
      'def demo : String := "',
      'import Fake.InsideStringLiteral',
      '"',
      'import Fake.AfterBody',
    ].join('\n');
    expect(stripLeanComments(sample)).not.toContain('Fake.LineComment');
    expect(stripLeanComments(sample)).not.toContain('Fake.BlockComment');
    expect(stripLeanComments(sample)).not.toContain('Fake.Nested');

    const file = join(work, 'Sample.lean');
    writeFileSync(file, sample);
    expect(parseStaticImports(file)).toEqual(['Aesop/A', 'Aesop/B', 'Aesop/C', 'Init/Data/Nat']);
  });

  it('topoSortModules 在 DAG 上返回依赖优先顺序，在循环依赖时显式抛出环路径', () => {
    const dagSelected = new Set(['Ext', 'Ext/A', 'Ext/B']);
    const dagDeps = new Map([
      ['Ext', ['Ext/A', 'Ext/B']],
      ['Ext/A', ['Ext/B']],
      ['Ext/B', []],
    ]);
    expect(topoSortModules(dagSelected, dagDeps)).toEqual(['Ext/B', 'Ext/A', 'Ext']);

    const cycleSelected = new Set(['Ext/A', 'Ext/B']);
    const cycleDeps = new Map([
      ['Ext/A', ['Ext/B']],
      ['Ext/B', ['Ext/A']],
    ]);
    expect(() => topoSortModules(cycleSelected, cycleDeps)).toThrow(
      /检测到模块循环依赖: Ext\/A -> Ext\/B -> Ext\/A/,
    );
  });

  it('CLI 端到端在无 bootstrap 模式下生成依赖与拓扑顺序，遇到环时失败退出', () => {
    const srcDir = join(work, 'src');
    mkdirSync(join(srcDir, 'Demo'), { recursive: true });
    writeFileSync(
      join(srcDir, 'Demo.lean'),
      '/- import Lean.Compiler -/\nnonrec import Demo.A\nimport Init\n',
    );
    writeFileSync(join(srcDir, 'Demo', 'A.lean'), 'import Std\n');

    const outSrc = join(work, 'out-src');
    const outDeps = join(work, 'deps.txt');
    const outOrder = join(work, 'order.txt');
    const outMeta = join(work, 'meta.json');

    execFileSync(
      process.execPath,
      [
        script,
        `--src=${srcDir}`,
        '--prefix=Demo',
        `--out-src=${outSrc}`,
        `--out-deps=${outDeps}`,
        `--out-order=${outOrder}`,
        `--out-meta=${outMeta}`,
      ],
      { cwd: process.cwd(), stdio: 'pipe' },
    );

    expect(readFileSync(outOrder, 'utf8').trim().split('\n')).toEqual(['Demo/A', 'Demo']);
    const meta = JSON.parse(readFileSync(outMeta, 'utf8'));
    expect(meta).toMatchObject({ prefix: 'Demo', totalModules: 2, selectedCount: 2 });

    // 构造循环依赖应报错退出而非栈溢出
    writeFileSync(join(srcDir, 'Demo', 'A.lean'), 'import Demo\n');
    expect(() =>
      execFileSync(
        process.execPath,
        [
          script,
          `--src=${srcDir}`,
          '--prefix=Demo',
          `--out-src=${outSrc}`,
          `--out-deps=${outDeps}`,
          `--out-order=${outOrder}`,
          `--out-meta=${outMeta}`,
        ],
        { cwd: process.cwd(), stdio: 'pipe' },
      ),
    ).toThrow(/检测到模块循环依赖/);
  });

  it('isModuleFile 正确处理多行/嵌套块注释并忽略注释内的 module 关键字', () => {
    const write = (name: string, lines: string[]) => {
      const p = join(work, name);
      writeFileSync(p, lines.join('\n'));
      return p;
    };

    expect(
      isModuleFile(
        write('MultiLineHeader.lean', [
          '/-',
          'Copyright (c) 2026',
          'License: Apache-2.0',
          '-/',
          'module',
          'import Init',
        ]),
      ),
    ).toBe(true);

    expect(
      isModuleFile(
        write('NestedHeader.lean', [
          '/- outer comment',
          '/- nested comment -/',
          'still inside outer -/',
          'module -- trailing comment',
          'public import Init',
        ]),
      ),
    ).toBe(true);

    expect(
      isModuleFile(
        write('ModuleInLineComment.lean', ['-- module', '-- another comment', 'import Init']),
      ),
    ).toBe(false);

    expect(
      isModuleFile(write('ModuleInBlockComment.lean', ['/-', 'module', '-/', 'import Init'])),
    ).toBe(false);

    expect(
      isModuleFile(write('ModuleOnlyInComment.lean', ['/- outer /- module -/ -/', '-- module'])),
    ).toBe(false);

    expect(isModuleFile(write('RegularFile.lean', ['import Init', 'def x := 1']))).toBe(false);
  });
});
