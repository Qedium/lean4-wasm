// 验证分层规划器（Issue #83 续）：把「本次改了什么」映射成「该跑哪一档门禁」。
//
// 目的不是再加一套白名单，而是避免两条极端：文档改动也重编 wasm64，或脚本改动漏跑
// 原生等价门禁。层级只用于决定 CI job / suite，不改变任何门禁的判定标准。
//
// 用法:
//   node scripts/ci/plan-verification.ts --paths-file changed.txt [--output "$GITHUB_OUTPUT"]
//   node scripts/ci/plan-verification.ts --base <sha> --repo . [--summary "$GITHUB_STEP_SUMMARY"]
//   node scripts/ci/plan-verification.ts --assume-all --json
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';

/** 严重度从低到高：lean-core 会波及官方预编译 .olean 与 Mathlib。 */
export type VerificationLayer = 'docs' | 'tooling' | 'engine' | 'runtime' | 'lean-core';

export type CrossDiffSuiteSelection = 'init' | 'extended' | 'mathlib';

export interface VerificationPlan {
  readonly layer: VerificationLayer;
  readonly layers: readonly VerificationLayer[];
  readonly static: boolean;
  readonly unitTests: boolean;
  readonly cppGate: boolean;
  readonly cppSanitizer: boolean;
  readonly abiDiff: boolean;
  readonly nativeElab: boolean;
  readonly nativeDiff: boolean;
  readonly wasm64Build: boolean;
  readonly wasm64Deep: boolean;
  readonly crossDiffSuites: readonly CrossDiffSuiteSelection[];
  readonly reasons: readonly string[];
}

const LAYER_RANK: Record<VerificationLayer, number> = {
  docs: 0,
  tooling: 1,
  engine: 2,
  runtime: 3,
  'lean-core': 4,
};

const DOC_PREFIXES = ['doc/', 'wasm-foundry/docs/', '.github/ISSUE_TEMPLATE/', '.claude/'] as const;
const DOC_EXACT = new Set([
  'AGENTS.md',
  'README.md',
  'CONTRIBUTING.md',
  'CODEOWNERS',
  'LICENSE',
  'LICENSES',
  'RELEASES.md',
  'wasm-foundry/README.md',
  'wasm-foundry/SECURITY.md',
  'wasm-foundry/AGENTS.md',
]);

const TOOLING_PREFIXES = [
  '.github/workflows/',
  '.github/actions/',
  'wasm-foundry/scripts/',
  'wasm-foundry/config/',
  'wasm-foundry/npm/',
  'script/',
] as const;
const TOOLING_EXACT = new Set([
  '.trae/hooks.json',
  '.gitattributes',
  '.gitignore',
  '.ignore',
  '.gitpod.yml',
  '.gitpod.Dockerfile',
  'wasm-foundry/package.json',
  'wasm-foundry/pnpm-lock.yaml',
  'wasm-foundry/tsconfig.json',
  'wasm-foundry/vitest.config.ts',
  'wasm-foundry/eslint.config.mjs',
]);

const ENGINE_EXACT = new Set([
  'CMakeLists.txt',
  'CMakePresets.json',
  'flake.nix',
  'flake.lock',
  'src/CMakeLists.txt',
  'src/githash.h.in',
  'src/lean.mk.in',
  'src/stdlib.make.in',
]);

const RUNTIME_PREFIXES = [
  'src/runtime/',
  'src/kernel/',
  'src/library/',
  'src/util/',
  'src/include/',
  'src/initialize/',
  'tests/',
] as const;

const LEAN_CORE_PREFIXES = [
  'src/Init/',
  'src/Std/',
  'src/Lean/',
  'src/lake/',
  'src/compiler/',
  'stage0/',
] as const;

/** 这些脚本仅负责离线治理、文档/叙事校验、CI 防篡改或单测，绝不影响 wasm64 产物或运行时行为。 */
const NON_BUILD_TOOLING_EXACT = new Set([
  'wasm-foundry/scripts/verify-docs.mjs',
  'wasm-foundry/scripts/verify-narrative.mjs',
  'wasm-foundry/scripts/verify-manifest.mjs',
  'wasm-foundry/scripts/ci/check-anti-tamper.ts',
  'wasm-foundry/scripts/ci/check-pr-body.ts',
  'wasm-foundry/scripts/ci/sync-issue-checklist.ts',
  'wasm-foundry/scripts/ci/trae-hook-guard.mjs',
  'wasm-foundry/scripts/ci/plan-verification.ts',
  'wasm-foundry/scripts/ci/plan-step.sh',
  'wasm-foundry/scripts/ci/audit-upstream.sh',
  'wasm-foundry/scripts/ci/audit-upstream-diff.ts',
]);

const isUnitTestPath = (path: string): boolean => /\.test\.[cm]?[jt]sx?$/i.test(path);

/** 这些脚本自身就是原生差分 / 双检验器的实现，改动后要重跑原生门禁。 */
const NATIVE_DIFF_TOOLING =
  /(differential-fuzz|divergences|wasm64-patch-equivalence|verify-dual-checkers)/;
/** C++ ASan/UBSan 门禁脚本或语料改动后，重新跑一次 sanitizer 审计。 */
const CPP_SANITIZER_TOOLING = /(run-cpp-sanitizer-gate|cpp-memory-corpus)/;
/** 跨端差分语料 / 探针改动只需重跑 Chrome 侧 suite，不需要重建原生 Stage 1。 */
const CROSS_DIFF_TOOLING = /cross-diff/;

const normalizePath = (path: string): string =>
  path.trim().replace(/\\/g, '/').replace(/^\.\//, '');

const isCppSource = (path: string): boolean => /\.(?:c|cc|cpp|cxx|h|hh|hpp)$/.test(path);

export const classifyVerificationPath = (rawPath: string): VerificationLayer => {
  const path = normalizePath(rawPath);
  if (path === '') return 'docs';
  if (DOC_EXACT.has(path) || DOC_PREFIXES.some((prefix) => path.startsWith(prefix))) return 'docs';
  if (isCppSource(path) && path.startsWith('wasm-foundry/scripts/')) return 'tooling';
  if (TOOLING_EXACT.has(path) || TOOLING_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return 'tooling';
  }
  if (LEAN_CORE_PREFIXES.some((prefix) => path.startsWith(prefix))) return 'lean-core';
  if (RUNTIME_PREFIXES.some((prefix) => path.startsWith(prefix))) return 'runtime';
  if (ENGINE_EXACT.has(path) || path.endsWith('CMakeLists.txt')) return 'engine';
  if (path.startsWith('src/')) {
    // src/ 下未归类的 `.lean` 视作核心库；其余头文件 / C++ 视作运行时适配层。
    return path.endsWith('.lean') ? 'lean-core' : isCppSource(path) ? 'runtime' : 'engine';
  }
  // 未知路径按工具链处理：跑静态与单测，但不擅自重编 wasm。
  return 'tooling';
};

const maxLayer = (layers: readonly VerificationLayer[]): VerificationLayer =>
  layers.reduce<VerificationLayer>(
    (acc, layer) => (LAYER_RANK[layer] > LAYER_RANK[acc] ? layer : acc),
    'docs',
  );

export const computeVerificationPlan = (
  changedPaths: readonly string[],
  options: { readonly assumeAll?: boolean } = {},
): VerificationPlan => {
  if (options.assumeAll === true) {
    return {
      layer: 'lean-core',
      layers: ['lean-core'],
      static: true,
      unitTests: true,
      cppGate: true,
      cppSanitizer: true,
      abiDiff: true,
      nativeElab: true,
      nativeDiff: true,
      wasm64Build: true,
      wasm64Deep: true,
      crossDiffSuites: ['init', 'extended', 'mathlib'],
      reasons: ['手动 / 定时触发：按最高档全量验证'],
    };
  }

  const paths = changedPaths.map(normalizePath).filter((path) => path !== '');
  if (paths.length === 0) {
    return {
      layer: 'docs',
      layers: [],
      static: true,
      unitTests: false,
      cppGate: false,
      cppSanitizer: false,
      abiDiff: false,
      nativeElab: false,
      nativeDiff: false,
      wasm64Build: false,
      wasm64Deep: false,
      crossDiffSuites: [],
      reasons: ['没有检测到改动文件：只保留静态检查'],
    };
  }

  const layers = [...new Set(paths.map(classifyVerificationPath))].sort(
    (a, b) => LAYER_RANK[b] - LAYER_RANK[a],
  );
  const layer = maxLayer(layers);
  const reasons: string[] = [];

  const hasRuntime = layer === 'runtime' || layer === 'lean-core';
  const hasLeanCore = layer === 'lean-core';
  const toolingPaths = paths.filter((path) => classifyVerificationPath(path) === 'tooling');
  const nativeDiffTooling = toolingPaths.some((path) => NATIVE_DIFF_TOOLING.test(path));
  const cppSanitizerTooling = toolingPaths.some((path) => CPP_SANITIZER_TOOLING.test(path));
  const crossDiffTooling = toolingPaths.some((path) => CROSS_DIFF_TOOLING.test(path));
  const abiTooling = toolingPaths.some((path) => /check-abi-diff/.test(path));

  if (hasLeanCore) {
    reasons.push(
      '触及 src/Init、src/Std、src/Lean 或 tests：需要原生全量回归与 deep Mathlib 实弹门禁',
    );
  } else if (hasRuntime) {
    reasons.push('触及 C++ 运行时 / Emscripten 适配层：需要原生差分与 wasm64 冒烟');
  } else if (layer === 'engine') {
    reasons.push('只改构建参数：wasm64 冒烟足以覆盖');
  } else if (layer === 'tooling') {
    reasons.push('只改 wasm-foundry 工具链：跑单测与轻量冒烟');
  } else {
    reasons.push('只有文档改动：跳过重编译与浏览器门禁');
  }
  if (nativeDiffTooling) {
    reasons.push('原生差分 / 双检验器脚本自身有改动：保留原生差分审计');
  }
  if (cppSanitizerTooling) {
    reasons.push('C++ Sanitizer 门禁脚本或语料有改动：触发 Clang ASan/UBSan 复测');
  }
  if (crossDiffTooling) {
    reasons.push('跨端差分语料 / 探针有改动：重跑 Chrome 侧 init + extended suite');
  }

  // 纯 workflow、包元数据、单测与离线治理/文档校验脚本不改变 wasm 产物，没必要重跑 20+ 分钟构建；
  // 探针、打包、patch 与 config 清单则会影响产物，必须重编。
  const toolingAffectsBuild = toolingPaths.some(
    (path) =>
      !isUnitTestPath(path) &&
      !NON_BUILD_TOOLING_EXACT.has(path) &&
      (path.startsWith('wasm-foundry/scripts/') ||
        path.startsWith('wasm-foundry/config/') ||
        path.startsWith('script/')),
  );
  if (layer === 'tooling' && !toolingAffectsBuild) {
    reasons.push('只改 workflow / 包元数据 / 单测或离线治理脚本：不重编 wasm 产物');
  }

  return {
    layer,
    layers,
    static: true,
    unitTests: layer !== 'docs',
    cppGate: paths.some((path) => isCppSource(path) && path.startsWith('wasm-foundry/scripts/')),
    cppSanitizer: hasRuntime || cppSanitizerTooling,
    abiDiff: hasRuntime || abiTooling,
    nativeElab: hasRuntime,
    nativeDiff: hasRuntime || nativeDiffTooling,
    // 工具链脚本改动了探针 / 打包 / patch 逻辑时仍要重编一次 wasm 产物。
    wasm64Build: layer !== 'docs' && (layer !== 'tooling' || toolingAffectsBuild),
    wasm64Deep: hasLeanCore,
    crossDiffSuites: hasLeanCore
      ? ['init', 'extended', 'mathlib']
      : hasRuntime
        ? ['init']
        : crossDiffTooling
          ? ['init', 'extended']
          : [],
    reasons,
  };
};

export const renderVerificationPlan = (plan: VerificationPlan): string => {
  const yesNo = (value: boolean): string => (value ? '运行' : '跳过');
  const lines: string[] = [];
  lines.push('### 验证分层计划');
  lines.push('');
  lines.push(
    `- 最高层：**${plan.layer}**${plan.layers.length > 1 ? `（涉及 ${plan.layers.join(' / ')}）` : ''}`,
  );
  for (const reason of plan.reasons) lines.push(`- ${reason}`);
  lines.push('');
  lines.push('| 门禁 | 动作 |');
  lines.push('| --- | --- |');
  lines.push(`| 静态检查 | ${yesNo(plan.static)} |`);
  lines.push(`| 单元测试 | ${yesNo(plan.unitTests)} |`);
  lines.push(`| C/C++ 门禁 | ${yesNo(plan.cppGate)} |`);
  lines.push(`| C++ ASan/UBSan 门禁 | ${yesNo(plan.cppSanitizer)} |`);
  lines.push(`| C ABI Diff | ${yesNo(plan.abiDiff)} |`);
  lines.push(`| 原生全量回归 | ${yesNo(plan.nativeElab)} |`);
  lines.push(`| 原生差分 / 双检验器 | ${yesNo(plan.nativeDiff)} |`);
  lines.push(`| wasm64 构建 | ${yesNo(plan.wasm64Build)} |`);
  lines.push(`| wasm64 deep | ${yesNo(plan.wasm64Deep)} |`);
  lines.push(
    `| 跨端差分 suite | ${plan.crossDiffSuites.length === 0 ? '跳过' : plan.crossDiffSuites.join(', ')} |`,
  );
  return `${lines.join('\n')}\n`;
};

export const renderPlanOutputs = (plan: VerificationPlan): string =>
  [
    `layer=${plan.layer}`,
    `layers=${plan.layers.join(',')}`,
    `static=${String(plan.static)}`,
    `unit_tests=${String(plan.unitTests)}`,
    `cpp_gate=${String(plan.cppGate)}`,
    `cpp_sanitizer=${String(plan.cppSanitizer)}`,
    `abi_diff=${String(plan.abiDiff)}`,
    `native_elab=${String(plan.nativeElab)}`,
    `native_diff=${String(plan.nativeDiff)}`,
    `wasm64_build=${String(plan.wasm64Build)}`,
    `wasm64_deep=${String(plan.wasm64Deep)}`,
    `cross_diff_suites=${plan.crossDiffSuites.join(',')}`,
  ].join('\n') + '\n';

const readPathsFile = (path: string): string[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

const readGitPaths = (repo: string, base: string): string[] => {
  // PR / push 的 base..HEAD 都是本分支增量；三点与两点在这里等价（CI 不在 base 上提交）。
  const stdout = execFileSync('git', ['-C', repo, 'diff', '--name-only', `${base}..HEAD`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
};

const SPEC: Record<string, FlagSpec> = {
  'paths-file': { kind: 'string', valueName: 'file' },
  paths: { kind: 'string', valueName: 'a,b' },
  base: { kind: 'string', valueName: 'sha' },
  repo: { kind: 'string', valueName: 'dir' },
  'assume-all': { kind: 'boolean' },
  output: { kind: 'string', valueName: 'file' },
  summary: { kind: 'string', valueName: 'file' },
  json: { kind: 'boolean' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const assumeAll = parsed.flags['assume-all'] === true;
  let paths: string[] = [];
  const pathsFile = optionalString(parsed, 'paths-file');
  const inlinePaths = optionalString(parsed, 'paths');
  const base = optionalString(parsed, 'base');
  const repo = optionalString(parsed, 'repo') ?? process.cwd();

  if (pathsFile !== undefined) paths = readPathsFile(pathsFile);
  if (inlinePaths !== undefined) {
    paths = paths.concat(
      inlinePaths
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    );
  }
  if (base !== undefined) paths = paths.concat(readGitPaths(repo, base));

  const plan = computeVerificationPlan(paths, { assumeAll });
  process.stdout.write(renderVerificationPlan(plan));

  const output = optionalString(parsed, 'output');
  if (output !== undefined) appendFileSync(output, renderPlanOutputs(plan));
  const summary = optionalString(parsed, 'summary');
  if (summary !== undefined) appendFileSync(summary, renderVerificationPlan(plan));
  if (parsed.flags.json === true) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  }
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
