#!/usr/bin/env node
/**
 * 为 wasm32 可选扩展包准备依赖图与无 Lean 子集过滤结果。
 *
 * 支持两种源码形态：
 * - Lean 4 `module` 体系（如 Aesop / Plausible）：剔除依赖 Lean/Lake 的模块，
 *   输出可供 build-oleans.mjs 使用的过滤源码与带外部桩（Init/Std/Batteries）的 deps.txt。
 * - 传统非 `module` 教学包（如 InitReal / TeachTactics）：不强求 .ir 文件，
 *   输出拓扑编译顺序（order.txt）供 run-lean.mjs 逐个编译。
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
import { fileURLToPath } from 'node:url';

export const parseArgs = (argv) => {
  const args = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const separator = arg.indexOf('=');
    if (separator >= 0) {
      args.set(arg.slice(2, separator), arg.slice(separator + 1));
    } else if (argv[index + 1] && !argv[index + 1].startsWith('--')) {
      args.set(arg.slice(2), argv[index + 1]);
      index += 1;
    } else {
      args.set(arg.slice(2), 'true');
    }
  }
  return args;
};

export const resolveExtraOptions = (argv) => {
  const args = parseArgs(argv);
  const rawSrc = args.get('src')?.trim() ?? '';
  const prefix = (args.get('prefix') ?? '').trim().replace(/^\/+|\/+$/g, '');
  const rawOutSrc = args.get('out-src')?.trim() ?? '';
  const rawOutDeps = args.get('out-deps')?.trim() ?? '';
  const rawOutOrder = args.get('out-order')?.trim() ?? '';
  const rawOutMeta = args.get('out-meta')?.trim() ?? '';

  if (!rawSrc || !prefix || !rawOutSrc || !rawOutDeps || !rawOutOrder || !rawOutMeta) {
    throw new Error(
      '用法: prepare-extra-extension.mjs --src <dir> --prefix <Prefix> --out-src <dir> --out-deps <file> --out-order <file> --out-meta <file> [--bootstrap <dir>] [--extra-lean-path <dir>] [--allowed-prefixes a,b]',
    );
  }

  const allowedPrefixes = (args.get('allowed-prefixes') ?? `Init,Std,Batteries,${prefix}`)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return {
    srcDir: resolve(rawSrc),
    prefix,
    allowedPrefixes,
    bootstrap: args.get('bootstrap') ? resolve(args.get('bootstrap')) : '',
    extraLeanPath: args.get('extra-lean-path') ? resolve(args.get('extra-lean-path')) : '',
    outSrc: resolve(rawOutSrc),
    outDeps: resolve(rawOutDeps),
    outOrder: resolve(rawOutOrder),
    outMeta: resolve(rawOutMeta),
  };
};

/** 去除 Lean 单行注释与支持嵌套的块注释，保留换行符以便逐行匹配 import。 */
export const stripLeanComments = (code) => {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === '-' && next === '/') {
        blockDepth -= 1;
        i += 2;
        continue;
      }
      if (ch === '\n') out += '\n';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '-') {
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
};

const STATIC_IMPORT_RE =
  /^\s*(?:(?:public|private|meta|nonrec)\s+)*import\s+(?:all\s+)?([A-Za-z0-9_.']+)/;

export const parseStaticImports = (filePath) => {
  const text = stripLeanComments(readFileSync(filePath, 'utf8'));
  const deps = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(STATIC_IMPORT_RE);
    if (match) deps.add(match[1].replaceAll('.', '/'));
  }
  return [...deps];
};

export const topoSortModules = (selected, depsByModule) => {
  const order = [];
  const visited = new Set();
  const visiting = [];
  const visit = (module) => {
    if (visited.has(module)) return;
    const cycleStart = visiting.indexOf(module);
    if (cycleStart >= 0) {
      const cycle = [...visiting.slice(cycleStart), module].join(' -> ');
      throw new Error(`检测到模块循环依赖: ${cycle}`);
    }
    visiting.push(module);
    for (const dep of (depsByModule.get(module) ?? []).filter((d) => selected.has(d)).sort()) {
      visit(dep);
    }
    visiting.pop();
    visited.add(module);
    order.push(module);
  };
  for (const module of [...selected].sort()) {
    visit(module);
  }
  return order;
};

const isModuleFile = (filePath) => {
  const text = readFileSync(filePath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith('--') ||
      trimmed.startsWith('/-') ||
      trimmed.startsWith('-/')
    ) {
      continue;
    }
    return trimmed === 'module';
  }
  return false;
};

const main = () => {
  const {
    srcDir,
    prefix,
    allowedPrefixes,
    bootstrap,
    extraLeanPath,
    outSrc,
    outDeps,
    outOrder,
    outMeta,
  } = resolveExtraOptions(process.argv.slice(2));

  const walk = (dir, relative) => {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), child));
      else if (entry.isFile() && entry.name.endsWith('.lean')) {
        out.push(child.slice(0, -'.lean'.length));
      }
    }
    return out;
  };

  const modules = [];
  if (existsSync(join(srcDir, prefix))) {
    modules.push(...walk(join(srcDir, prefix), prefix));
  }
  if (existsSync(join(srcDir, `${prefix}.lean`))) {
    modules.push(prefix);
  }
  modules.sort();

  const isAllowed = (dep) =>
    allowedPrefixes.some((root) => dep === root || dep.startsWith(`${root}/`));

  const leanBin = bootstrap ? join(bootstrap, 'bin', 'lean') : '';
  const nativeLib = bootstrap ? join(bootstrap, 'lib', 'lean') : '';
  const stripDep = (value) => {
    let result = value.trim().replace(/\.olean$/, '');
    if (nativeLib && result.startsWith(`${nativeLib}/`))
      result = result.slice(nativeLib.length + 1);
    if (extraLeanPath && result.startsWith(`${extraLeanPath}/`)) {
      result = result.slice(extraLeanPath.length + 1);
    }
    if (result.startsWith(`${srcDir}/`)) result = result.slice(srcDir.length + 1);
    return result;
  };

  const depsByModule = new Map();
  const failed = [];
  for (const module of modules) {
    const filePath = join(srcDir, `${module}.lean`);
    if (leanBin && existsSync(leanBin)) {
      try {
        const leanPathParts = [nativeLib, extraLeanPath, srcDir].filter(Boolean);
        const output = execFileSync(leanBin, ['--deps', `${module}.lean`], {
          cwd: srcDir,
          env: { ...process.env, LEAN_PATH: leanPathParts.join(':') },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const deps = [
          ...new Set(
            output
              .split(/\r?\n/)
              .map(stripDep)
              .filter((dep) => dep && dep !== module),
          ),
        ];
        depsByModule.set(module, deps);
      } catch (error) {
        failed.push(`${module}: ${error.message}`);
        depsByModule.set(module, ['Lean']);
      }
    } else {
      depsByModule.set(module, parseStaticImports(filePath));
    }
  }

  const selected = new Set();
  const excluded = [];
  for (const module of modules) {
    const closure = new Set();
    const stack = [module];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const dep of depsByModule.get(current) ?? []) {
        if (closure.has(dep)) continue;
        closure.add(dep);
        if (depsByModule.has(dep)) stack.push(dep);
      }
    }
    if ([...closure].every(isAllowed)) {
      selected.add(module);
    } else {
      excluded.push(module);
    }
  }

  // 拓扑排序（确保被依赖的模块先编译）
  const order = topoSortModules(selected, depsByModule);

  const allModuleSystem =
    selected.size > 0 &&
    [...selected].every((module) => isModuleFile(join(srcDir, `${module}.lean`)));

  mkdirSync(outSrc, { recursive: true });
  for (const module of selected) {
    const source = join(srcDir, `${module}.lean`);
    const target = join(outSrc, `${module}.lean`);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }

  const externalDeps = new Set();
  for (const module of selected) {
    for (const dep of (depsByModule.get(module) ?? []).filter(isAllowed)) {
      if (!selected.has(dep)) externalDeps.add(dep);
    }
  }

  const depLines = [];
  for (const dep of [...externalDeps].sort()) {
    depLines.push(`${dep}:`);
  }
  for (const module of [...selected].sort()) {
    const deps = (depsByModule.get(module) ?? []).filter(isAllowed);
    depLines.push(`${module}: ${deps.join(' ')}`);
  }
  mkdirSync(dirname(outDeps), { recursive: true });
  writeFileSync(outDeps, `${depLines.join('\n')}\n`);

  mkdirSync(dirname(outOrder), { recursive: true });
  writeFileSync(outOrder, `${order.join('\n')}${order.length > 0 ? '\n' : ''}`);

  const meta = {
    prefix,
    totalModules: modules.length,
    selectedCount: selected.size,
    excludedCount: excluded.length,
    failedCount: failed.length,
    usesModuleSystem: allModuleSystem,
  };
  mkdirSync(dirname(outMeta), { recursive: true });
  writeFileSync(outMeta, `${JSON.stringify(meta, null, 2)}\n`);

  console.log(
    `${prefix}: ${modules.length} modules, selected ${selected.size}, excluded ${excluded.length}, moduleSystem=${allModuleSystem}`,
  );
  if (excluded.length > 0) {
    console.log(
      `${prefix}: excluded (Lean/Lake deps): ${excluded.slice(0, 12).join(', ')}${excluded.length > 12 ? ' ...' : ''}`,
    );
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
