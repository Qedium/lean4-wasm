// 跨端差分用例与比较结果的共享类型。
// `init` 套件在 smoke 阶段运行，可伺服的 olean 清单只含 Init，故只能 import Init；
// `extended` 依赖 Std/Lean olean，`mathlib` 额外依赖 Mathlib，二者都在 deep 的全量清单下运行。
export type CrossDiffSuite = 'init' | 'extended' | 'mathlib';

export type CrossDiffCategory =
  | 'core-proof'
  | 'recursion-stack'
  | 'memory-alloc'
  | 'multi-file'
  | 'error-diagnostic'
  | 'mathlib-tactic';

export type DiagnosticCategory =
  | 'type-mismatch'
  | 'unknown-identifier'
  | 'unsolved-goals'
  | 'unknown-module'
  | 'recursion-depth'
  | 'max-steps'
  | 'other-error'
  | 'warning'
  | 'info';

export interface CrossDiffCase {
  readonly id: string;
  readonly suite: CrossDiffSuite;
  readonly category: CrossDiffCategory;
  readonly description: string;
  readonly fileName: string;
  readonly code: string;
  readonly helperModules?: Readonly<Record<string, string>>;
  readonly expectOk: boolean;
  readonly expectErrorCategory?: DiagnosticCategory;
  readonly expectOutputs?: readonly string[];
  /** 双端归一化后的 stdout 必须逐行完全一致，用于身份 / 数值这类不该有任何格式漂移的输出。 */
  readonly expectExactStdout?: boolean;
  /** 错误诊断必须落在指定 1-based 行号（两端都要命中）。 */
  readonly expectErrorLine?: number;
}

export interface NormalizedDiagnostic {
  readonly severity: 'error' | 'warning' | 'info';
  readonly category: DiagnosticCategory;
  readonly message: string;
  readonly line?: number;
}

export interface CrossSideResult {
  readonly exitCode: number;
  readonly diagnostics: readonly NormalizedDiagnostic[];
  readonly stdout: string;
  readonly elapsedMs: number;
  readonly peakMemoryBytes?: number;
  readonly workerError?: string;
}

export interface CaseComparison {
  readonly id: string;
  readonly category: CrossDiffCategory;
  readonly suite: CrossDiffSuite;
  readonly ok: boolean;
  readonly mismatches: readonly string[];
  readonly native: CrossSideResult;
  readonly chrome: CrossSideResult;
}

export interface CrossDiffReport {
  readonly suite: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly cases: readonly CaseComparison[];
}
