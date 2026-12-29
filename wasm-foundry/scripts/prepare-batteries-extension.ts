#!/usr/bin/env node
/**
 * 为 wasm32 扩展包准备 Batteries 的「无 Lean 元编程」子集。
 *
 * Batteries 的 Tactic / Lean 相关模块依赖 Lean 编译器 oleans；wasm 运行时只有
 * Init + Std，没有 Lean。这个脚本用原生 Lean 的 --deps 计算依赖闭包，剔除任何
 * 间接依赖 Lean / Lake 的模块，只保留 Init + Std + Batteries 内部的模块。
 *
 * 输出：
 * - <out-src>/Batteries.lean：只 import 保留下来的模块
 * - <out-src>/Batteries/**：保留下来的源码副本
 * - <out-deps>：合并后的 deps.txt（保留 work/deps.txt 里的 Init/Std 行）
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseFlagMap } from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';

export interface BatteriesOptions {
  readonly batteries: string;
  readonly bootstrap: string;
  readonly work: string;
  readonly outSrc: string;
  readonly outDeps: string;
}

export const parseArgs = parseFlagMap;

export const resolveBatteriesOptions = (argv: readonly string[]): BatteriesOptions => {
  const args = parseArgs(argv);
  const rawBootstrap = args.get('bootstrap')?.trim() ?? '';
  if (!rawBootstrap) throw new Error('缺少 --bootstrap');
  const batteries = resolve(args.get('batteries') ?? 'work/batteries');
  const bootstrap = resolve(rawBootstrap);
  const work = resolve(args.get('work') ?? 'work');
  const outSrc = resolve(args.get('out-src') ?? join(work, 'batteries-filtered'));
  const outDeps = resolve(args.get('out-deps') ?? join(work, 'deps.txt'));
  return { batteries, bootstrap, work, outSrc, outDeps };
};

export const mergeDepsContent = (
  existingDeps: string,
  selected: ReadonlySet<string>,
  depsByModule: ReadonlyMap<string, readonly string[]>,
  allowed: (dep: string) => boolean,
): string => {
  const keptLines: string[] = [];
  const existingKeys = new Set<string>();
  const seenKeys = new Set<string>();
  if (existingDeps) {
    for (const line of existingDeps.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const key = trimmed.split(':')[0]?.trim();
      if (!key) continue;
      if (selected.has(key) || seenKeys.has(key)) continue;
      seenKeys.add(key);
      existingKeys.add(key);
      keptLines.push(line);
    }
  }
  const externalDeps = new Set<string>();
  for (const module of selected) {
    if (module === 'Batteries') continue;
    for (const dep of (depsByModule.get(module) ?? []).filter(allowed)) {
      if (!selected.has(dep) && !existingKeys.has(dep)) {
        externalDeps.add(dep);
      }
    }
  }
  const lines = [...keptLines];
  for (const dep of [...externalDeps].sort()) {
    lines.push(`${dep}:`);
  }
  for (const module of [...selected].sort()) {
    const deps =
      module === 'Batteries'
        ? [...selected].filter((name) => name !== 'Batteries')
        : (depsByModule.get(module) ?? []).filter(allowed);
    lines.push(`${module}: ${deps.join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
};

const main = (): void => {
  const { batteries, bootstrap, outSrc, outDeps } = resolveBatteriesOptions(process.argv.slice(2));

  const lean = join(bootstrap, 'bin', 'lean');
  const nativeLib = join(bootstrap, 'lib', 'lean');
  const moduleRoot = join(batteries, 'Batteries');
  if (!existsSync(moduleRoot)) throw new Error(`${moduleRoot} 不存在`);

  const walk = (dir: string, relative = 'Batteries'): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), child));
      else if (entry.isFile() && entry.name.endsWith('.lean')) {
        out.push(child.slice(0, -'.lean'.length));
      }
    }
    return out;
  };

  const modules = walk(moduleRoot);
  if (existsSync(join(batteries, 'Batteries.lean'))) modules.push('Batteries');
  modules.sort();

  const strip = (value: string): string => {
    let result = value.trim().replace(/\.olean$/, '');
    if (result.startsWith(`${nativeLib}/`)) result = result.slice(nativeLib.length + 1);
    if (result.startsWith(`${batteries}/`)) result = result.slice(batteries.length + 1);
    return result;
  };

  const depsByModule = new Map<string, string[]>();
  const failed: string[] = [];
  for (const module of modules) {
    try {
      const output = execFileSync(lean, ['--deps', `${module}.lean`], {
        cwd: batteries,
        env: { ...process.env, LEAN_PATH: `${nativeLib}:${batteries}` },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const deps = [
        ...new Set(
          output
            .split(/\r?\n/)
            .map(strip)
            .filter((dep) => dep && dep !== module),
        ),
      ];
      depsByModule.set(module, deps);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push(`${module}: ${message}`);
      depsByModule.set(module, ['Lean']);
    }
  }

  const allowed = (dep: string): boolean =>
    dep === 'Init' ||
    dep.startsWith('Init/') ||
    dep === 'Std' ||
    dep.startsWith('Std/') ||
    dep === 'Batteries' ||
    dep.startsWith('Batteries/');

  const selected = new Set<string>();
  const excluded: string[] = [];
  for (const module of modules) {
    const closure = new Set<string>();
    const stack: string[] = [module];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) continue;
      for (const dep of depsByModule.get(current) ?? []) {
        if (closure.has(dep)) continue;
        closure.add(dep);
        if (depsByModule.has(dep)) stack.push(dep);
      }
    }
    if ([...closure].every(allowed)) {
      selected.add(module);
    } else {
      excluded.push(module);
    }
  }

  // 原始 Batteries.lean 通常 import 了 Tactic/Lean 模块；用保留下来的模块重建一个根。
  // 注意两点：
  // 1. Lean 的 import 只接受点号分隔（Batteries.Classes.Cast），斜杠会被解析成
  //    `import Batteries` 加一个非法 token，导致去找不存在的 Batteries.olean。
  // 2. 4.35 的 Batteries 源文件全部是 `module` 文件，根也写成 module + public import，
  //    这样 writeModule 才会同时产出 .ir（build-oleans 与打包都要求它有 .ir）。
  selected.delete('Batteries');
  const rootImports = [...selected]
    .sort()
    .map((module) => `public import ${module.replaceAll('/', '.')}`);
  mkdirSync(outSrc, { recursive: true });
  writeFileSync(
    join(outSrc, 'Batteries.lean'),
    `module\n\n${rootImports.join('\n')}\n\n/- Lean-free Batteries subset for the browser runtime. -/\n`,
  );
  selected.add('Batteries');

  for (const module of selected) {
    if (module === 'Batteries') continue;
    const source = join(batteries, `${module}.lean`);
    const target = join(outSrc, `${module}.lean`);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }

  const existingDeps = existsSync(outDeps) ? readFileSync(outDeps, 'utf8').trimEnd() : '';
  writeFileSync(outDeps, mergeDepsContent(existingDeps, selected, depsByModule, allowed));

  console.log(
    `batteries: ${modules.length} modules, selected ${selected.size}, excluded ${excluded.length}`,
  );
  if (excluded.length > 0) {
    console.log(
      `batteries: excluded (Lean/Lake deps): ${excluded.slice(0, 12).join(', ')}${excluded.length > 12 ? ' ...' : ''}`,
    );
  }
  if (failed.length > 0) {
    console.log(`batteries: ${failed.length} modules failed --deps and were excluded`);
  }
  console.log(`batteries: filtered source -> ${outSrc}`);
  console.log(`batteries: deps -> ${outDeps}`);
};

if (isMainModule(import.meta.url, process.argv[1])) {
  main();
}
