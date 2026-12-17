// 行为一致性门禁 CLI 参数、选项类型与解析。
import { resolve } from 'node:path';
import {
  CliError,
  optionalString,
  parseArgs,
  requireNumber,
  requireString,
  type FlagSpec,
} from './cli.ts';
import {
  DEFAULT_FUZZ_SEED,
  DEFAULT_NATIVE_FUZZ_CASES,
  DEFAULT_WASM_FUZZ_CASES,
} from './differential-fuzz.ts';
import { requireDir, requireFile } from './fs-guards.ts';

export interface EquivalenceOptions {
  readonly bootLean: string;
  readonly bootLib: string;
  readonly wasmLean?: string;
  readonly runLean?: string;
  readonly candidateLean?: string;
  readonly candidateLib?: string;
  readonly lspGlue?: string;
  readonly lean4Src: string;
  readonly lspScript: string;
  readonly fuzzSeed: number;
  readonly fuzzCases: number;
  readonly leanchecker?: string;
  readonly leanexport?: string;
  readonly nanoda?: string;
  readonly externalCheckerCmd?: string;
  readonly skipDeepStress: boolean;
  readonly timeoutMs: number;
}

export interface RunOutput {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const EQUIV_SPEC: Record<string, FlagSpec> = {
  'boot-lean': { kind: 'string', required: true, valueName: 'bin/lean' },
  'boot-lib': { kind: 'string', required: true, valueName: 'lib/lean' },
  'wasm-lean': { kind: 'string', valueName: 'lean.mjs' },
  'run-lean': { kind: 'string', valueName: 'run-lean.mjs' },
  'candidate-lean': { kind: 'string', valueName: 'native-fork/bin/lean' },
  'candidate-lib': { kind: 'string', valueName: 'native-fork/lib/lean' },
  'lsp-glue': { kind: 'string', valueName: 'lean-adapted-proxy.mjs' },
  'lean4-src': { kind: 'string', required: true, valueName: 'lean4Root' },
  'lsp-script': { kind: 'string', valueName: 'wasm64-lsp-diagnostics.ts' },
  'fuzz-seed': { kind: 'number', valueName: 'seed' },
  'fuzz-cases': { kind: 'number', valueName: 'n' },
  leanchecker: { kind: 'string', valueName: 'bin/leanchecker' },
  leanexport: { kind: 'string', valueName: 'bin/leanexport' },
  nanoda: { kind: 'string', valueName: 'bin/nanoda_bin' },
  'external-checker': { kind: 'string', valueName: 'cmd' },
  'skip-deep-stress': { kind: 'boolean' },
  timeout: { kind: 'number', valueName: 'ms' },
};

export const parseEquivalenceOptions = (argv: readonly string[]): EquivalenceOptions => {
  const parsed = parseArgs(argv, EQUIV_SPEC);
  const timeoutMs = parsed.flags.timeout === undefined ? 180_000 : requireNumber(parsed, 'timeout');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CliError(`--timeout 必须是正整数，收到 ${timeoutMs}`);
  }

  const wasmLean = optionalString(parsed, 'wasm-lean');
  const runLean = optionalString(parsed, 'run-lean');
  const candidateLean = optionalString(parsed, 'candidate-lean');
  const candidateLib = optionalString(parsed, 'candidate-lib');

  const hasWasmPair = wasmLean !== undefined && runLean !== undefined;
  const hasPartialWasm = (wasmLean !== undefined) !== (runLean !== undefined);
  if (hasPartialWasm) {
    throw new CliError('--wasm-lean 与 --run-lean 必须同时提供');
  }
  if (!hasWasmPair && candidateLean === undefined) {
    throw new CliError('必须提供 (--wasm-lean + --run-lean) 或 --candidate-lean 作为候选引擎');
  }

  const fuzzSeed =
    parsed.flags['fuzz-seed'] === undefined
      ? DEFAULT_FUZZ_SEED
      : requireNumber(parsed, 'fuzz-seed');
  if (!Number.isInteger(fuzzSeed)) {
    throw new CliError(`--fuzz-seed 必须是整数，收到 ${fuzzSeed}`);
  }

  const defaultFuzzCases =
    candidateLean !== undefined && !hasWasmPair
      ? DEFAULT_NATIVE_FUZZ_CASES
      : DEFAULT_WASM_FUZZ_CASES;
  const fuzzCases =
    parsed.flags['fuzz-cases'] === undefined
      ? defaultFuzzCases
      : requireNumber(parsed, 'fuzz-cases');
  if (!Number.isInteger(fuzzCases) || fuzzCases <= 0) {
    throw new CliError(`--fuzz-cases 必须是正整数，收到 ${fuzzCases}`);
  }

  const lspGlue = optionalString(parsed, 'lsp-glue');
  const lspScript =
    optionalString(parsed, 'lsp-script') ??
    resolve(import.meta.dirname, '..', 'wasm64-lsp-diagnostics.ts');
  const leanchecker = optionalString(parsed, 'leanchecker');
  const leanexport = optionalString(parsed, 'leanexport');
  const nanoda = optionalString(parsed, 'nanoda');
  const externalCheckerCmd = optionalString(parsed, 'external-checker');
  if (nanoda && !leanexport) {
    throw new CliError('启用 --nanoda 时必须同时提供 --leanexport');
  }

  return {
    bootLean: requireFile(requireString(parsed, 'boot-lean'), 'boot-lean'),
    bootLib: requireDir(requireString(parsed, 'boot-lib'), 'boot-lib'),
    ...(wasmLean === undefined ? {} : { wasmLean: requireFile(wasmLean, 'wasm-lean') }),
    ...(runLean === undefined ? {} : { runLean: requireFile(runLean, 'run-lean') }),
    ...(candidateLean === undefined
      ? {}
      : { candidateLean: requireFile(candidateLean, 'candidate-lean') }),
    ...(candidateLib === undefined
      ? {}
      : { candidateLib: requireDir(candidateLib, 'candidate-lib') }),
    ...(lspGlue === undefined ? {} : { lspGlue: requireFile(lspGlue, 'lsp-glue') }),
    lean4Src: requireDir(requireString(parsed, 'lean4-src'), 'lean4-src'),
    lspScript: requireFile(lspScript, 'lsp-script'),
    fuzzSeed,
    fuzzCases,
    ...(leanchecker === undefined ? {} : { leanchecker: requireFile(leanchecker, 'leanchecker') }),
    ...(leanexport === undefined ? {} : { leanexport: requireFile(leanexport, 'leanexport') }),
    ...(nanoda === undefined ? {} : { nanoda: requireFile(nanoda, 'nanoda') }),
    ...(externalCheckerCmd === undefined ? {} : { externalCheckerCmd }),
    skipDeepStress: Boolean(parsed.flags['skip-deep-stress']),
    timeoutMs,
  };
};
