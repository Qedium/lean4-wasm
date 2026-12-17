// 跨端差分诊断解析、归一化、比较与 Markdown 汇总渲染。
import type {
  CaseComparison,
  CrossDiffCase,
  CrossDiffReport,
  CrossSideResult,
  DiagnosticCategory,
  NormalizedDiagnostic,
} from './cross-diff-types.ts';

export const classifyDiagnostic = (
  severity: 'error' | 'warning' | 'info',
  message: string,
): DiagnosticCategory => {
  if (severity !== 'error') return severity;
  const text = message.toLowerCase();
  if (/recursion depth|maximum recursion|stack overflow/.test(text)) return 'recursion-depth';
  if (/maximum number of steps|maximum number of heartbeats/.test(text)) return 'max-steps';
  if (/unknown module|unknown package|object file .* does not exist|invalid import/.test(text)) {
    return 'unknown-module';
  }
  if (/unknown identifier|unknown constant/.test(text)) return 'unknown-identifier';
  if (/unsolved goals/.test(text)) return 'unsolved-goals';
  if (
    /type mismatch|failed to synthesize|application type mismatch|tactic 'rfl' failed|is not definitionally equal|level|universe/.test(
      text,
    )
  ) {
    return 'type-mismatch';
  }
  return 'other-error';
};

// Lean 4.36 的错误头可能带机器可读代码：`error(lean.unknownIdentifier): ...`。
const LEAN_DIAG_HEADER = /^.+?:(\d+):(\d+): (error|warning|info)(?:\([^)]*\))?: (.*)$/;

/** 解析官方原生 `lean` CLI 的 stdout/stderr，分离诊断项与 #eval 输出。 */
export const parseNativeLeanOutput = (
  stdout: string,
  stderr: string,
  exitCode: number,
  elapsedMs: number,
): CrossSideResult => {
  const combined = `${stdout}\n${stderr}`.replace(/\r\n/g, '\n');
  const diagnostics: Array<{
    severity: 'error' | 'warning' | 'info';
    line: number;
    lines: string[];
  }> = [];
  const plainLines: string[] = [];

  for (const rawLine of combined.split('\n')) {
    const line = rawLine.trimEnd();
    const header = LEAN_DIAG_HEADER.exec(line);
    if (header) {
      const lineNo = Number(header[1]);
      const severity = header[3] as 'error' | 'warning' | 'info';
      const headMsg = header[4] ?? '';
      diagnostics.push({ severity, line: lineNo, lines: [headMsg] });
      continue;
    }
    const current = diagnostics.at(-1);
    // Lean 的错误正文既有缩进行，也有顶格的 `has type` / `but is expected to have type`。
    // 只对 error 吞掉顶格续行；warning / info 后仍可能跟普通 `#eval` 输出，不能误收。
    if (current && (line.startsWith('  ') || (current.severity === 'error' && line !== ''))) {
      current.lines.push(line.trim());
    } else if (line !== '') {
      plainLines.push(line);
    }
  }

  const normalized: NormalizedDiagnostic[] = diagnostics.map((item) => {
    const message = item.lines.join('\n').trim();
    return {
      severity: item.severity,
      category: classifyDiagnostic(item.severity, message),
      message,
      line: item.line,
    };
  });
  // 某些命令（如 `#check` 失败）可能不打印带 file:line:col 头的诊断；
  // 退出码非零却没有解析出 error 时，用原始输出兜底归类，避免把已知错误误判成“无”。
  if (exitCode !== 0 && !normalized.some((item) => item.severity === 'error')) {
    const fallbackCategory = classifyDiagnostic('error', combined);
    if (fallbackCategory !== 'other-error') {
      normalized.push({
        severity: 'error',
        category: fallbackCategory,
        message: combined.trim().slice(0, 500),
      });
    }
  }
  const infoText = normalized
    .filter((item) => item.severity === 'info')
    .map((item) => item.message);
  const fullStdout = [...plainLines, ...infoText].join('\n').trim();
  return {
    exitCode,
    diagnostics: normalized,
    stdout: fullStdout,
    elapsedMs,
  };
};

export interface RawChromeDiagnostic {
  readonly severity?: number;
  readonly message?: string;
  readonly range?: { readonly start?: { readonly line?: number } };
}

/** 归一化 Chrome wasm64 LSP worker 的 publishDiagnostics 结果。 */
export const normalizeChromeLspResult = (
  diagnostics: readonly RawChromeDiagnostic[],
  elapsedMs: number,
  peakMemoryBytes?: number,
  workerError?: string,
): CrossSideResult => {
  const normalized: NormalizedDiagnostic[] = diagnostics.map((diag) => {
    const severity: 'error' | 'warning' | 'info' =
      diag.severity === 2
        ? 'warning'
        : diag.severity === 3 || diag.severity === 4
          ? 'info'
          : 'error';
    const message = String(diag.message ?? '').trim();
    const zeroBasedLine = diag.range?.start?.line;
    return {
      severity,
      category: classifyDiagnostic(severity, message),
      message,
      ...(typeof zeroBasedLine === 'number' ? { line: zeroBasedLine + 1 } : {}),
    };
  });
  const hasError = normalized.some((item) => item.severity === 'error');
  const exitCode = workerError !== undefined || hasError ? 1 : 0;
  const stdout = normalized
    .filter((item) => item.severity === 'info')
    .map((item) => item.message)
    .join('\n')
    .trim();
  return {
    exitCode,
    diagnostics: normalized,
    stdout,
    elapsedMs,
    ...(peakMemoryBytes === undefined ? {} : { peakMemoryBytes }),
    ...(workerError === undefined ? {} : { workerError }),
  };
};

/** stdout 归一化为非空行：忽略行尾空白与空行，但保留顺序，供逐行精确比对。 */
export const normalizeStdoutLines = (stdout: string): string[] =>
  stdout
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '');

/** 对比原生 Lean 与 Chrome wasm64 对同一样本的退出语义、核心输出与关键诊断类别。 */
export const compareCrossPlatformResults = (
  testCase: CrossDiffCase,
  native: CrossSideResult,
  chrome: CrossSideResult,
): CaseComparison => {
  const mismatches: string[] = [];
  if (chrome.workerError !== undefined) {
    mismatches.push(`Chrome worker 异常: ${chrome.workerError}`);
  }
  const nativeOk = native.exitCode === 0;
  const chromeOk = chrome.exitCode === 0;
  if (nativeOk !== testCase.expectOk) {
    mismatches.push(
      `原生 Lean 预期 expectOk=${String(testCase.expectOk)}，实际 exitCode=${native.exitCode}`,
    );
  }
  if (nativeOk !== chromeOk) {
    mismatches.push(
      `双端放行/拒绝不一致: native.exitCode=${native.exitCode}, chrome.exitCode=${chrome.exitCode}`,
    );
  }

  if (!testCase.expectOk && testCase.expectErrorCategory) {
    const nativeErrs = new Set(
      native.diagnostics.filter((d) => d.severity === 'error').map((d) => d.category),
    );
    const chromeErrs = new Set(
      chrome.diagnostics.filter((d) => d.severity === 'error').map((d) => d.category),
    );
    if (!nativeErrs.has(testCase.expectErrorCategory)) {
      mismatches.push(
        `原生错误类别未包含 ${testCase.expectErrorCategory}（实际: ${[...nativeErrs].join(',') || '无'}）`,
      );
    }
    if (!chromeErrs.has(testCase.expectErrorCategory)) {
      mismatches.push(
        `Chrome 错误类别未包含 ${testCase.expectErrorCategory}（实际: ${[...chromeErrs].join(',') || '无'}）`,
      );
    }
  }

  for (const expected of testCase.expectOutputs ?? []) {
    if (!native.stdout.includes(expected)) {
      mismatches.push(`原生输出缺少关键片段: ${expected}`);
    }
    if (!chrome.stdout.includes(expected)) {
      mismatches.push(`Chrome LSP info 缺少关键片段: ${expected}`);
    }
  }

  if (testCase.expectExactStdout === true) {
    const nativeLines = normalizeStdoutLines(native.stdout);
    const chromeLines = normalizeStdoutLines(chrome.stdout);
    if (nativeLines.join('\n') !== chromeLines.join('\n')) {
      mismatches.push(
        `双端 stdout 非逐行一致: native=${JSON.stringify(nativeLines)} chrome=${JSON.stringify(chromeLines)}`,
      );
    }
  }

  if (testCase.expectErrorLine !== undefined) {
    const hasLine = (result: CrossSideResult): boolean =>
      result.diagnostics.some(
        (diag) =>
          diag.severity === 'error' &&
          diag.line === testCase.expectErrorLine &&
          (testCase.expectErrorCategory === undefined ||
            diag.category === testCase.expectErrorCategory),
      );
    if (!hasLine(native)) {
      mismatches.push(`原生错误未落在第 ${testCase.expectErrorLine} 行`);
    }
    if (!hasLine(chrome)) {
      mismatches.push(`Chrome 错误未落在第 ${testCase.expectErrorLine} 行`);
    }
  }

  return {
    id: testCase.id,
    category: testCase.category,
    suite: testCase.suite,
    ok: mismatches.length === 0,
    mismatches,
    native,
    chrome,
  };
};

export const renderDiffSummaryMarkdown = (report: CrossDiffReport): string => {
  const lines: string[] = [];
  lines.push(`### 官方原生 Lean vs Chrome Wasm64 跨端差分（suite=${report.suite}）`);
  lines.push('');
  lines.push(
    `共 **${report.total}** 组，通过 **${report.passed}** 组，失败 **${report.failed}** 组。`,
  );
  lines.push('');
  lines.push('| 用例 | 类别 | 原生 (ms) | Chrome (ms) | 峰值内存 | 状态 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const entry of report.cases) {
    const mem =
      typeof entry.chrome.peakMemoryBytes === 'number'
        ? `${Math.round(entry.chrome.peakMemoryBytes / (1024 * 1024))} MiB`
        : '-';
    const status = entry.ok ? 'PASS' : `FAIL: ${entry.mismatches.join('; ')}`;
    lines.push(
      `| \`${entry.id}\` | ${entry.category} | ${entry.native.elapsedMs} | ${entry.chrome.elapsedMs} | ${mem} | ${status} |`,
    );
  }
  return `${lines.join('\n')}\n`;
};
