/**
 * CI 防篡改门禁（Anti-Tamper Gate）：
 * 防止云端/本地 Agent 为图“过 CI”擅自放松工作流、C++/原生/文档门禁或删改 Trae 监工配置。
 *
 * 默认任何 Pull Request 修改受保护门禁路径均会红灯阻断；
 * 仅当仓库维护者显式添加 `allow-gate-edit` 标签时放行。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CliError, optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';

export const GATE_OVERRIDE_LABEL = 'allow-gate-edit';

export const PROTECTED_GATE_PREFIXES = ['.github/workflows/', '.github/actions/'] as const;

export const PROTECTED_GATE_EXACT = new Set([
  '.trae/hooks.json',
  'AGENTS.md',
  'wasm-foundry/vitest.config.ts',
  'wasm-foundry/eslint.config.mjs',
  'wasm-foundry/tsconfig.json',
  'wasm-foundry/scripts/check-cpp.sh',
  'wasm-foundry/scripts/verify-manifest.mjs',
  'wasm-foundry/scripts/verify-docs.mjs',
  'wasm-foundry/scripts/verify-narrative.mjs',
  'wasm-foundry/scripts/ci/check-anti-tamper.ts',
  'wasm-foundry/scripts/ci/check-pr-body.ts',
  'wasm-foundry/scripts/ci/sync-issue-checklist.ts',
  '.github/trae-hook-guard.json',
  'wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts',
  'wasm-foundry/scripts/ci/check-abi-diff.ts',
  'wasm-foundry/scripts/ci/verify-dual-checkers.ts',
  'wasm-foundry/scripts/ci/plan-verification.ts',
  'wasm-foundry/scripts/wasm64-patch-equivalence.ts',
  'wasm-foundry/scripts/lib/divergences.ts',
]);

export const normalizeRepoPath = (rawPath: string): string =>
  rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');

export const isProtectedGatePath = (rawPath: string): boolean => {
  const path = normalizeRepoPath(rawPath);
  if (!path) return false;
  // 任何新增或补充单元测试文件（*.test.ts / *.test.mjs 等）一律放行，绝不拦截外部贡献者补充测试。
  if (/\.test\.[cm]?[jt]sx?$/i.test(path)) return false;
  if (PROTECTED_GATE_EXACT.has(path)) return true;
  return PROTECTED_GATE_PREFIXES.some((prefix) => path.startsWith(prefix));
};

export interface AntiTamperVerdict {
  readonly ok: boolean;
  readonly bypassed: boolean;
  readonly protectedHits: readonly string[];
  readonly reason?: string;
}

export const evaluateAntiTamper = (options: {
  readonly changedPaths: readonly string[];
  readonly labels: readonly string[];
  readonly eventName: string;
}): AntiTamperVerdict => {
  const normalized = [
    ...new Set(options.changedPaths.map(normalizeRepoPath).filter(Boolean)),
  ].sort();
  const protectedHits = normalized.filter(isProtectedGatePath);
  if (options.eventName !== 'pull_request' || protectedHits.length === 0) {
    return { ok: true, bypassed: false, protectedHits };
  }

  const labelSet = new Set(options.labels.map((item) => item.trim().toLowerCase()));
  if (labelSet.has(GATE_OVERRIDE_LABEL)) {
    return { ok: true, bypassed: true, protectedHits };
  }

  const fileList = protectedHits.map((file) => `  - ${file}`).join('\n');
  const reason = [
    `[Anti-Tamper Review Required] This PR modifies protected CI/governance files that require maintainer approval (\`${GATE_OVERRIDE_LABEL}\` label):`,
    fileList,
    '',
    'Welcome! External contributors do not have permission to add repository labels themselves — here is what to do:',
    `1. If you intentionally updated CI/gate rules, no extra action is needed: a maintainer will review your changes and add the \`${GATE_OVERRIDE_LABEL}\` label so CI can proceed.`,
    '2. If this is a regular C++/WASM/runtime fix or test PR (ordinary `src/**`, `docs/**`, and `*.test.*` files are never blocked) and a protected file was touched by mistake, please restore it with `git checkout origin/main -- <files>` and fix the underlying source/test directly.',
    '',
    `[防篡改门禁提示] 受保护的 CI/门禁文件需由仓库维护者审阅并添加 \`${GATE_OVERRIDE_LABEL}\` 标签后放行（普通源码、文档与 \`*.test.*\` 单测不会被拦截）：`,
    `1. 若你是有意改进 CI/门禁规则的外部贡献者，请等待维护者审阅并代为打上 \`${GATE_OVERRIDE_LABEL}\` 标签即可；`,
    '2. 若为普通 C++/性能优化 PR（或自动化 Agent）误改了门禁文件，请用 `git checkout origin/main -- <上述文件>` 还原并直接修复源码问题。',
  ].join('\n');

  return { ok: false, bypassed: false, protectedHits, reason };
};

export const parseLabels = (rawJson: string): string[] => {
  const trimmed = rawJson.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(`--labels-json / PR_LABELS_JSON 不是合法 JSON: ${message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new CliError('--labels-json / PR_LABELS_JSON 必须是 JSON 数组');
  }
  return parsed.map((item) =>
    typeof item === 'string' ? item : String((item as { name?: unknown } | null)?.name ?? ''),
  );
};

const SPEC: Record<string, FlagSpec> = {
  base: { kind: 'string', valueName: 'sha' },
  repo: { kind: 'string', valueName: 'dir' },
  'paths-file': { kind: 'string', valueName: 'file' },
  'labels-json': { kind: 'string', valueName: 'json' },
  event: { kind: 'string', valueName: 'name' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const pathsFile = optionalString(parsed, 'paths-file');
  const base = optionalString(parsed, 'base');
  const repo = optionalString(parsed, 'repo') ?? process.cwd();
  const eventName =
    optionalString(parsed, 'event') ?? process.env.GITHUB_EVENT_NAME ?? 'pull_request';
  const labelsJson = optionalString(parsed, 'labels-json') ?? process.env.PR_LABELS_JSON ?? '[]';

  let changedPaths: string[];
  if (pathsFile) {
    changedPaths = readFileSync(pathsFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } else if (base) {
    const stdout = execFileSync('git', ['-C', repo, 'diff', '--name-only', `${base}..HEAD`], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    changedPaths = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } else {
    throw new CliError('必须提供 --paths-file 或 --base 之一（fail-closed）');
  }

  const verdict = evaluateAntiTamper({
    changedPaths,
    labels: parseLabels(labelsJson),
    eventName,
  });

  if (!verdict.ok) {
    process.stderr.write(`${verdict.reason}\n`);
    process.exit(1);
  }

  if (verdict.bypassed) {
    process.stdout.write(
      `Anti-Tamper Gate: 已检测到 \`${GATE_OVERRIDE_LABEL}\`，放行门禁变更（${verdict.protectedHits.length} 项）。\n`,
    );
    return;
  }

  process.stdout.write(
    `Anti-Tamper Gate: 通过（共检查 ${changedPaths.length} 个变更文件，未触碰受保护门禁）。\n`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
