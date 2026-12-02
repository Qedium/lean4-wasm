/**
 * CI 防篡改门禁（Anti-Tamper Gate）：
 * 防止云端/本地 Agent 为图“过 CI”擅自放松工作流、C++/原生/文档门禁或删改 Trae 监工配置。
 *
 * 默认任何 Pull Request 修改受保护门禁路径均会红灯阻断；
 * 仅当仓库维护者显式添加 `allow-gate-edit` 标签时放行。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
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
  'wasm-foundry/scripts/ci/trae-hook-guard.mjs',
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
    `[Anti-Tamper Blocked] 检测到当前 PR 修改了受保护的 CI 门禁/规范/监工文件，但未携带授权标签 \`${GATE_OVERRIDE_LABEL}\`：`,
    fileList,
    '',
    '自解释修复建议：',
    '1. 若为 C++ 性能优化或功能修复 PR，请还原上述门禁文件（`git checkout origin/wasm64-v4.36.0 -- <上述文件>`）并直接修复源码 Bug；严禁篡改门禁脚本、DIVERGENCES 登记或 Sanitizer 配置。',
    `2. 若确需调整门禁规则，请联系仓库维护者为本 PR 添加标签 \`${GATE_OVERRIDE_LABEL}\` 后重跑。`,
  ].join('\n');

  return { ok: false, bypassed: false, protectedHits, reason };
};

const parseLabels = (rawJson: string): string[] => {
  try {
    const parsed = JSON.parse(rawJson || '[]') as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((item) =>
        typeof item === 'string' ? item : String((item as { name?: unknown } | null)?.name ?? ''),
      );
    }
  } catch {
    return [];
  }
  return [];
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

  let changedPaths: string[] = [];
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
