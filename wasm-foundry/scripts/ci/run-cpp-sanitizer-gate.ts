/**
 * Linux 原生 Sanitizer（ASan + UBSan + LSan）C++ 显式栈安全门禁：
 * - 在启用 `-fsanitize=address,undefined` 构建的原生 Lean Stage 1 上运行 `CPP_MEMORY_CORPUS`；
 * - 强制开启 `detect_leaks=1` / `halt_on_error=1`，任何 UAF / double-free / 内存泄漏 / UB
 *   都会被拦截并附带中文可操作修复建议；
 * - 输出结构化 Markdown 摘要（`--summary`）与 JSON 报告（`--report`）。
 *
 * 用法：
 *   node scripts/ci/run-cpp-sanitizer-gate.ts \
 *     --lean build-asan/stage1/bin/lean --lib build-asan/stage1/lib/lean \
 *     [--cases id1,id2] [--timeout 120000] [--summary "$GITHUB_STEP_SUMMARY"] [--report report.json]
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CliError,
  optionalString,
  parseArgs,
  requireNumber,
  requireString,
  runCli,
  type FlagSpec,
} from '../lib/cli.ts';
import {
  CPP_MEMORY_CORPUS,
  parseSanitizerFindings,
  type CppMemoryCase,
  type SanitizerFinding,
} from '../lib/cpp-memory-corpus.ts';
import { isMainModule } from '../lib/entry.ts';
import { requireDir, requireFile } from '../lib/fs-guards.ts';

export interface SanitizerGateOptions {
  readonly lean: string;
  readonly lib: string;
  readonly caseIds?: readonly string[];
  readonly timeoutMs: number;
  readonly summaryPath?: string;
  readonly reportPath?: string;
}

export interface SanitizerCaseResult {
  readonly id: string;
  readonly category: CppMemoryCase['category'];
  readonly ok: boolean;
  readonly exitCode: number;
  readonly elapsedMs: number;
  readonly findings: readonly SanitizerFinding[];
  readonly failureReason?: string;
}

export interface SanitizerGateReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly SanitizerCaseResult[];
}

export type SanitizerExecFn = (
  leanBin: string,
  filePath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMs: number;
};

const SPEC: Record<string, FlagSpec> = {
  lean: { kind: 'string', required: true, valueName: 'bin/lean' },
  lib: { kind: 'string', required: true, valueName: 'lib/lean' },
  cases: { kind: 'string', valueName: 'id1,id2' },
  timeout: { kind: 'number', valueName: 'ms' },
  summary: { kind: 'string', valueName: 'file' },
  report: { kind: 'string', valueName: 'report.json' },
};

export const parseSanitizerGateOptions = (argv: readonly string[]): SanitizerGateOptions => {
  const parsed = parseArgs(argv, SPEC);
  const timeoutMs = parsed.flags.timeout === undefined ? 120_000 : requireNumber(parsed, 'timeout');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CliError(`--timeout 必须是正整数，收到 ${timeoutMs}`);
  }
  const casesRaw = optionalString(parsed, 'cases');
  const caseIds = casesRaw
    ? casesRaw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;
  const summaryPath = optionalString(parsed, 'summary');
  const reportPath = optionalString(parsed, 'report');

  return {
    lean: requireFile(requireString(parsed, 'lean'), 'lean'),
    lib: requireDir(requireString(parsed, 'lib'), 'lib'),
    ...(caseIds === undefined ? {} : { caseIds }),
    timeoutMs,
    ...(summaryPath === undefined ? {} : { summaryPath }),
    ...(reportPath === undefined ? {} : { reportPath }),
  };
};

const defaultExec: SanitizerExecFn = (leanBin, filePath, env, timeoutMs) => {
  const started = Date.now();
  const res = spawnSync(leanBin, [filePath], {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.error ? `${res.error.message}\n${res.stderr ?? ''}` : (res.stderr ?? ''),
    elapsedMs: Date.now() - started,
  };
};

export const evaluateSanitizerCaseOutput = (
  item: CppMemoryCase,
  output: {
    readonly status: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly elapsedMs: number;
  },
): SanitizerCaseResult => {
  const combined = `${output.stdout}\n${output.stderr}`;
  const findings = parseSanitizerFindings(combined);
  const reasons: string[] = [];

  if (findings.length > 0) {
    reasons.push(findings.map((f) => `${f.tool}: ${f.excerpt} (${f.hint})`).join('；'));
  }

  const succeeded = output.status === 0;
  if (item.expectOk && !succeeded) {
    reasons.push(`预期退出码 0，实际退出码 ${output.status}`);
  } else if (!item.expectOk && succeeded) {
    reasons.push('预期受控拒绝（非零退出），实际却返回 0');
  }

  for (const needle of item.expectStdoutContains ?? []) {
    if (!output.stdout.includes(needle)) {
      reasons.push(`stdout 未包含预期片段 \`${needle}\``);
    }
  }

  if (item.expectStderrPattern && !item.expectStderrPattern.test(combined)) {
    reasons.push(`输出未匹配预期报错正则 ${item.expectStderrPattern.source}`);
  }

  return {
    id: item.id,
    category: item.category,
    ok: reasons.length === 0,
    exitCode: output.status,
    elapsedMs: output.elapsedMs,
    findings,
    ...(reasons.length === 0 ? {} : { failureReason: reasons.join(' | ') }),
  };
};

export const runSanitizerSuite = (
  options: SanitizerGateOptions,
  execFn: SanitizerExecFn = defaultExec,
): SanitizerGateReport => {
  const selectedCases = options.caseIds
    ? CPP_MEMORY_CORPUS.filter((item) => options.caseIds!.includes(item.id))
    : CPP_MEMORY_CORPUS;

  if (selectedCases.length === 0) {
    throw new CliError('未匹配到任何 Sanitizer 回归用例');
  }

  const workDir = mkdtempSync(join(tmpdir(), 'lean-cpp-sanitizer-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LEAN_PATH: options.lib,
    ASAN_OPTIONS:
      'detect_leaks=1:halt_on_error=1:abort_on_error=0:strict_string_checks=1:detect_stack_use_after_return=1',
    UBSAN_OPTIONS: 'print_stacktrace=1:halt_on_error=1',
    LSAN_OPTIONS: 'max_leaks=10',
  };

  try {
    const results: SanitizerCaseResult[] = [];
    for (const item of selectedCases) {
      const filePath = join(workDir, item.fileName);
      writeFileSync(filePath, item.code, 'utf8');
      const output = execFn(options.lean, filePath, env, options.timeoutMs);
      results.push(evaluateSanitizerCaseOutput(item, output));
    }
    const passed = results.filter((r) => r.ok).length;
    return {
      total: results.length,
      passed,
      failed: results.length - passed,
      results,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};

export const renderSanitizerReportMarkdown = (report: SanitizerGateReport): string => {
  const lines = [
    '### C++ 显式栈内存安全门禁（ASan + UBSan + LSan）',
    '',
    `- 总计：**${report.total}** ｜ 通过：**${report.passed}** ｜ 失败：**${report.failed}**`,
    '',
    '| 用例 ID | 类别 | 状态 | 退出码 | 耗时 (ms) | 说明 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of report.results) {
    lines.push(
      `| \`${r.id}\` | \`${r.category}\` | ${r.ok ? 'PASS' : 'FAIL'} | ${r.exitCode} | ${r.elapsedMs} | ${r.failureReason ?? 'Zero ASan/UBSan/LSan findings'} |`,
    );
  }
  return `${lines.join('\n')}\n`;
};

const main = (): void => {
  const options = parseSanitizerGateOptions(process.argv.slice(2));
  const report = runSanitizerSuite(options);
  const md = renderSanitizerReportMarkdown(report);
  process.stdout.write(md);

  if (options.summaryPath) appendFileSync(options.summaryPath, `${md}\n`);
  if (options.reportPath) writeFileSync(options.reportPath, `${JSON.stringify(report, null, 2)}\n`);

  if (report.failed > 0) {
    throw new CliError(`C++ Sanitizer 门禁失败（${report.failed}/${report.total} 个用例未通过）`);
  }
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
