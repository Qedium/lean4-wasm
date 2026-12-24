/**
 * Zero-LLM L1/L2/L3 结构化 PR Diff 引擎（PR Diff Summary）：
 * - L1 (Foundry & Divergence Surface): `wasm-foundry/**`, `AGENTS.md`, `doc/**`
 * - L2 (Upstream / Wasm Runtime / TCB Boundary):
 *     - `impact:runtime`: `src/**`, `stage0/**`, `CMakeLists.txt`, `CMakePresets.json`, `flake.nix`, `lean-toolchain`
 *     - `impact:tcb`: `.github/workflows/**`, `.github/actions/**`, `.github/ci-routes.json`, `wasm-foundry/scripts/ci/**`
 * - L3 (Test & Code Health / Entropy): net files, net LOC, test files & assertion delta
 *
 * 输出结构化 `pr-diff-report.json` 与幂等 Markdown（含 `<!-- qedium-pr-diff-summary -->` 标记），
 * 并自动分配 `review:fast` / `review:standard` / `review:deep` 与 `impact:*` 标签。
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';

export const PR_DIFF_MARKER = '<!-- qedium-pr-diff-summary -->';
export const PR_DIFF_SCHEMA = 'qedium-pr-diff-v1';

export type ReviewLabel = 'review:fast' | 'review:standard' | 'review:deep';
export type ImpactLabel = 'impact:runtime' | 'impact:tcb';

export interface FileNumstat {
  readonly path: string;
  readonly oldPath?: string;
  readonly added: number;
  readonly deleted: number;
  readonly binary: boolean;
}

export interface PrDiffReport {
  readonly schema: typeof PR_DIFF_SCHEMA;
  readonly marker: typeof PR_DIFF_MARKER;
  readonly baseRef: string;
  readonly headRef: string;
  readonly l1: {
    readonly foundryFiles: readonly string[];
    readonly docsAndGovernanceFiles: readonly string[];
  };
  readonly l2: {
    readonly runtimeFiles: readonly string[];
    readonly tcbFiles: readonly string[];
  };
  readonly l3: {
    readonly filesChanged: number;
    readonly addedLines: number;
    readonly deletedLines: number;
    readonly netLines: number;
    readonly testFiles: readonly string[];
    readonly assertionsAdded: number;
    readonly assertionsRemoved: number;
    readonly assertionDelta: number;
  };
  readonly labels: {
    readonly review: ReviewLabel;
    readonly impact: readonly ImpactLabel[];
    readonly all: readonly (ReviewLabel | ImpactLabel)[];
  };
  readonly reasons: readonly string[];
}

const RUNTIME_EXACT = new Set([
  'CMakeLists.txt',
  'CMakePresets.json',
  'flake.nix',
  'lean-toolchain',
]);

const RUNTIME_PREFIXES = ['src/', 'stage0/'] as const;

const TCB_EXACT = new Set(['.github/ci-routes.json']);

const TCB_PREFIXES = [
  '.github/workflows/',
  '.github/actions/',
  'wasm-foundry/scripts/ci/',
] as const;

const ASSERTION_LINE_RE =
  /\b(?:expect|assert|assertEquals|assertStrictEqual|assertThrows|check_|toBe|toEqual|toThrow|toContain|toMatch)\s*\(|#guard\b/;

const TEST_FILE_RE = /(?:^tests\/|\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const DOC_FILE_RE = /(?:^(?:doc|docs)\/|^wasm-foundry\/docs\/|\.md$|^LICENSE|^LICENSES)/i;

const DEEP_CHURN_THRESHOLD = 800;
const FAST_CHURN_THRESHOLD = 120;

export const normalizePath = (raw: string): string =>
  raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

export const isTestFile = (path: string): boolean => TEST_FILE_RE.test(normalizePath(path));

export const isRuntimeFile = (path: string): boolean => {
  const norm = normalizePath(path);
  return RUNTIME_EXACT.has(norm) || RUNTIME_PREFIXES.some((prefix) => norm.startsWith(prefix));
};

export const isTcbFile = (path: string): boolean => {
  const norm = normalizePath(path);
  if (isTestFile(norm)) return false;
  return TCB_EXACT.has(norm) || TCB_PREFIXES.some((prefix) => norm.startsWith(prefix));
};

export const isFoundryFile = (path: string): boolean => {
  const norm = normalizePath(path);
  return norm.startsWith('wasm-foundry/');
};

export const isDocsOrGovernanceFile = (path: string): boolean => {
  const norm = normalizePath(path);
  return norm === 'AGENTS.md' || norm.startsWith('doc/') || DOC_FILE_RE.test(norm);
};

const unquoteGitPath = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return trimmed;
};

const normalizeCleanPath = (raw: string): string =>
  normalizePath(unquoteGitPath(raw)).replace(/\/+/g, '/').replace(/^\//, '');

/** 展开 git numstat 的重命名语法（`prefix{old => new}suffix` 或 `old => new`）。 */
export const expandNumstatRename = (
  pathRaw: string,
): { readonly path: string; readonly oldPath?: string } => {
  const braceMatch = /^(.*)\{([^{}]*) => ([^{}]*)\}(.*)$/.exec(pathRaw);
  if (braceMatch) {
    const [, prefix = '', oldMid = '', newMid = '', suffix = ''] = braceMatch;
    const oldPath = normalizeCleanPath(`${prefix}${oldMid}${suffix}`);
    const newPath = normalizeCleanPath(`${prefix}${newMid}${suffix}`);
    return oldPath && oldPath !== newPath ? { path: newPath, oldPath } : { path: newPath };
  }
  const arrowIndex = pathRaw.indexOf(' => ');
  if (arrowIndex !== -1) {
    const oldPath = normalizeCleanPath(pathRaw.slice(0, arrowIndex));
    const newPath = normalizeCleanPath(pathRaw.slice(arrowIndex + 4));
    return oldPath && oldPath !== newPath ? { path: newPath, oldPath } : { path: newPath };
  }
  return { path: normalizeCleanPath(pathRaw) };
};

const parseDiffGitHeader = (
  line: string,
): { readonly oldPath: string; readonly newPath: string } | null => {
  if (!line.startsWith('diff --git ')) return null;
  const rest = line.slice('diff --git '.length).trim();
  const quoted = /^"a\/((?:[^"\\]|\\.)*)"\s+"b\/((?:[^"\\]|\\.)*)"$/.exec(rest);
  if (quoted) {
    return {
      oldPath: normalizeCleanPath(`"${quoted[1] ?? ''}"`),
      newPath: normalizeCleanPath(`"${quoted[2] ?? ''}"`),
    };
  }
  const plain = /^a\/(.+?) b\/(.+)$/.exec(rest);
  if (plain) {
    return {
      oldPath: normalizeCleanPath(plain[1] ?? ''),
      newPath: normalizeCleanPath(plain[2] ?? ''),
    };
  }
  return null;
};

export const parseNumstat = (stdout: string): FileNumstat[] => {
  const stats: FileNumstat[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const addedRaw = parts[0] ?? '0';
    const deletedRaw = parts[1] ?? '0';
    const pathRaw = parts.slice(2).join('\t');
    const binary = addedRaw === '-' || deletedRaw === '-';
    const added = binary ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deleted = binary ? 0 : Number.parseInt(deletedRaw, 10) || 0;
    const expanded = expandNumstatRename(pathRaw);
    stats.push({
      path: expanded.path,
      ...(expanded.oldPath ? { oldPath: expanded.oldPath } : {}),
      added,
      deleted,
      binary,
    });
  }
  return stats;
};

export const countAssertionDelta = (
  unifiedDiff: string,
): {
  readonly assertionsAdded: number;
  readonly assertionsRemoved: number;
  readonly delta: number;
} => {
  let assertionsAdded = 0;
  let assertionsRemoved = 0;
  let inTestFile = false;

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const parsed = parseDiffGitHeader(line);
      inTestFile = parsed ? isTestFile(parsed.oldPath) || isTestFile(parsed.newPath) : false;
      continue;
    }
    if (!inTestFile) continue;
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
    if (line.startsWith('+')) {
      if (ASSERTION_LINE_RE.test(line.slice(1))) assertionsAdded += 1;
    } else if (line.startsWith('-')) {
      if (ASSERTION_LINE_RE.test(line.slice(1))) assertionsRemoved += 1;
    }
  }

  return {
    assertionsAdded,
    assertionsRemoved,
    delta: assertionsAdded - assertionsRemoved,
  };
};

const statAllPaths = (stat: FileNumstat): readonly string[] =>
  stat.oldPath && stat.oldPath !== stat.path ? [stat.oldPath, stat.path] : [stat.path];

export const analyzePrDiff = (options: {
  readonly baseRef: string;
  readonly headRef: string;
  readonly numstats: readonly FileNumstat[];
  readonly unifiedDiff?: string;
}): PrDiffReport => {
  const sortedStats = [...options.numstats].sort((a, b) => a.path.localeCompare(b.path));
  const foundrySet = new Set<string>();
  const docsSet = new Set<string>();
  const runtimeSet = new Set<string>();
  const tcbSet = new Set<string>();
  const testSet = new Set<string>();

  let addedLines = 0;
  let deletedLines = 0;

  for (const stat of sortedStats) {
    addedLines += stat.added;
    deletedLines += stat.deleted;

    for (const candidate of statAllPaths(stat)) {
      if (isFoundryFile(candidate)) foundrySet.add(candidate);
      if (isDocsOrGovernanceFile(candidate)) docsSet.add(candidate);
      if (isRuntimeFile(candidate)) runtimeSet.add(candidate);
      if (isTcbFile(candidate)) tcbSet.add(candidate);
      if (isTestFile(candidate)) testSet.add(candidate);
    }
  }

  const foundryFiles = [...foundrySet].sort((a, b) => a.localeCompare(b));
  const docsAndGovernanceFiles = [...docsSet].sort((a, b) => a.localeCompare(b));
  const runtimeFiles = [...runtimeSet].sort((a, b) => a.localeCompare(b));
  const tcbFiles = [...tcbSet].sort((a, b) => a.localeCompare(b));
  const testFiles = [...testSet].sort((a, b) => a.localeCompare(b));

  const assertionStats = countAssertionDelta(options.unifiedDiff ?? '');
  const totalChurn = addedLines + deletedLines;
  const netLines = addedLines - deletedLines;

  const impact: ImpactLabel[] = [];
  if (runtimeFiles.length > 0) impact.push('impact:runtime');
  if (tcbFiles.length > 0) impact.push('impact:tcb');

  const reasons: string[] = [];
  let review: ReviewLabel = 'review:standard';

  const allDocsOrTests =
    sortedStats.length > 0 &&
    sortedStats.every((stat) =>
      statAllPaths(stat).every((p) => isDocsOrGovernanceFile(p) || isTestFile(p)),
    );

  if (impact.length > 0) {
    review = 'review:deep';
    reasons.push(`touches L2 boundary (${impact.join(', ')})`);
  }
  if (assertionStats.delta < 0) {
    review = 'review:deep';
    reasons.push(`net test assertion drop (${assertionStats.delta})`);
  }
  if (totalChurn >= DEEP_CHURN_THRESHOLD) {
    review = 'review:deep';
    reasons.push(`large diff churn (${totalChurn} lines >= ${DEEP_CHURN_THRESHOLD})`);
  }

  if (review !== 'review:deep') {
    if (allDocsOrTests && totalChurn <= FAST_CHURN_THRESHOLD * 4) {
      review = 'review:fast';
      reasons.push('docs/tests-only change with no L2 runtime/TCB impact');
    } else if (totalChurn <= FAST_CHURN_THRESHOLD && sortedStats.length <= 5) {
      review = 'review:fast';
      reasons.push(`small bounded change (${totalChurn} lines, ${sortedStats.length} files)`);
    } else {
      review = 'review:standard';
      reasons.push('standard wasm-foundry or tooling change');
    }
  }

  return {
    schema: PR_DIFF_SCHEMA,
    marker: PR_DIFF_MARKER,
    baseRef: options.baseRef,
    headRef: options.headRef,
    l1: {
      foundryFiles,
      docsAndGovernanceFiles,
    },
    l2: {
      runtimeFiles,
      tcbFiles,
    },
    l3: {
      filesChanged: sortedStats.length,
      addedLines,
      deletedLines,
      netLines,
      testFiles,
      assertionsAdded: assertionStats.assertionsAdded,
      assertionsRemoved: assertionStats.assertionsRemoved,
      assertionDelta: assertionStats.delta,
    },
    labels: {
      review,
      impact,
      all: [review, ...impact],
    },
    reasons,
  };
};

const code = (text: string): string => `\`${text}\``;

const formatFileSample = (files: readonly string[], limit = 8): string => {
  if (files.length === 0) return '_None_';
  const shown = files.slice(0, limit).map(code);
  if (files.length > limit) {
    shown.push(`_+${files.length - limit} more_`);
  }
  return shown.join(', ');
};

export const renderPrDiffMarkdown = (report: PrDiffReport): string => {
  const signedNet = report.l3.netLines >= 0 ? `+${report.l3.netLines}` : `${report.l3.netLines}`;
  const signedAssert =
    report.l3.assertionDelta >= 0 ? `+${report.l3.assertionDelta}` : `${report.l3.assertionDelta}`;
  const labelBadges = report.labels.all.map(code).join(' ');

  return [
    PR_DIFF_MARKER,
    '<details>',
    '<summary>简体中文</summary>',
    '',
    '### PR 结构化变更雷达（零 LLM · L1 / L2 / L3）',
    '',
    `- **审阅档位与影响标签**：${labelBadges}`,
    `- **对比范围**：${code(report.baseRef)} .. ${code(report.headRef)}`,
    '',
    '| 层级 | 变更面 | 文件数 | 详情 |',
    '| --- | --- | ---: | --- |',
    `| **L1** | Foundry 工具链（${code('wasm-foundry/**')}） | ${report.l1.foundryFiles.length} | ${formatFileSample(report.l1.foundryFiles)} |`,
    `| **L1** | 文档与治理（${code('AGENTS.md')}、${code('doc/**')}、${code('*.md')}） | ${report.l1.docsAndGovernanceFiles.length} | ${formatFileSample(report.l1.docsAndGovernanceFiles)} |`,
    `| **L2** | 上游 / Wasm 运行时（${code('impact:runtime')}） | ${report.l2.runtimeFiles.length} | ${formatFileSample(report.l2.runtimeFiles)} |`,
    `| **L2** | CI / TCB 边界（${code('impact:tcb')}） | ${report.l2.tcbFiles.length} | ${formatFileSample(report.l2.tcbFiles)} |`,
    `| **L3** | 代码熵值与测试健康度 | ${report.l3.filesChanged} 个文件 | ${code(`+${report.l3.addedLines}`)} / ${code(`-${report.l3.deletedLines}`)}（净 ${code(signedNet)} 行），${report.l3.testFiles.length} 个测试文件，断言净变化 ${code(signedAssert)}（${code(`+${report.l3.assertionsAdded}`)} / ${code(`-${report.l3.assertionsRemoved}`)}） |`,
    '',
    '</details>',
    '',
    '## PR Diff Summary (Zero-LLM L1/L2/L3)',
    '',
    `- **Review Tier & Impact Labels**: ${labelBadges}`,
    `- **Classification Basis**: ${report.reasons.join('; ')}`,
    `- **Diff Bounds**: ${code(report.baseRef)} .. ${code(report.headRef)}`,
    '',
    '| Layer | Surface | Count | Details |',
    '| --- | --- | ---: | --- |',
    `| **L1** | Foundry (${code('wasm-foundry/**')}) | ${report.l1.foundryFiles.length} | ${formatFileSample(report.l1.foundryFiles)} |`,
    `| **L1** | Docs & Governance (${code('AGENTS.md')}, ${code('doc/**')}, ${code('*.md')}) | ${report.l1.docsAndGovernanceFiles.length} | ${formatFileSample(report.l1.docsAndGovernanceFiles)} |`,
    `| **L2** | Upstream / Wasm Runtime (${code('impact:runtime')}) | ${report.l2.runtimeFiles.length} | ${formatFileSample(report.l2.runtimeFiles)} |`,
    `| **L2** | CI / TCB Boundary (${code('impact:tcb')}) | ${report.l2.tcbFiles.length} | ${formatFileSample(report.l2.tcbFiles)} |`,
    `| **L3** | Entropy & Test Health | ${report.l3.filesChanged} files | ${code(`+${report.l3.addedLines}`)} / ${code(`-${report.l3.deletedLines}`)} (net ${code(signedNet)} LOC), ${report.l3.testFiles.length} test files, assertions ${code(signedAssert)} (${code(`+${report.l3.assertionsAdded}`)} / ${code(`-${report.l3.assertionsRemoved}`)}) |`,
    '',
  ].join('\n');
};

const SPEC: Record<string, FlagSpec> = {
  base: { kind: 'string', valueName: 'sha' },
  'base-ref': { kind: 'string', valueName: 'ref' },
  head: { kind: 'string', valueName: 'ref' },
  'head-ref': { kind: 'string', valueName: 'ref' },
  repo: { kind: 'string', valueName: 'dir' },
  'json-out': { kind: 'string', valueName: 'file' },
  'markdown-out': { kind: 'string', valueName: 'file' },
  markdown: { kind: 'boolean' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const repoDir = resolve(optionalString(parsed, 'repo') ?? process.cwd());
  const baseRef = optionalString(parsed, 'base') ?? optionalString(parsed, 'base-ref') ?? 'HEAD~1';
  const headRef = optionalString(parsed, 'head') ?? optionalString(parsed, 'head-ref') ?? 'HEAD';

  const numstatOut = execFileSync(
    'git',
    ['-C', repoDir, 'diff', '--numstat', `${baseRef}..${headRef}`],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const unifiedDiff = execFileSync(
    'git',
    ['-C', repoDir, 'diff', '--unified=0', `${baseRef}..${headRef}`],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );

  const report = analyzePrDiff({
    baseRef,
    headRef,
    numstats: parseNumstat(numstatOut),
    unifiedDiff,
  });

  const jsonOut = optionalString(parsed, 'json-out');
  if (jsonOut) {
    writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  const markdown = renderPrDiffMarkdown(report);
  const markdownOut = optionalString(parsed, 'markdown-out');
  if (markdownOut) {
    writeFileSync(markdownOut, markdown, 'utf8');
  }

  if (parsed.flags.markdown === true) {
    process.stdout.write(markdown);
  } else if (!jsonOut && !markdownOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
