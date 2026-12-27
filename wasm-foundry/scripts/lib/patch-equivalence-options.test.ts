import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CliError } from './cli.ts';
import {
  DEFAULT_FUZZ_SEED,
  DEFAULT_NATIVE_FUZZ_CASES,
  DEFAULT_WASM_FUZZ_CASES,
} from './differential-fuzz.ts';
import { parseEquivalenceOptions } from './patch-equivalence-options.ts';

let fixtureRoot = '';
let bootLean = '';
let bootLib = '';
let wasmLean = '';
let runLean = '';
let candidateLean = '';
let candidateLib = '';
let lspGlue = '';
let lspScript = '';
let lean4Src = '';
let checker = '';
let leanexport = '';
let nanoda = '';

const requiredBase = (): string[] => [
  '--boot-lean',
  bootLean,
  '--boot-lib',
  bootLib,
  '--lean4-src',
  lean4Src,
];

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'equiv-options-'));
  const file = (name: string): string => {
    const path = join(fixtureRoot, name);
    writeFileSync(path, '// fixture\n');
    return path;
  };
  const dir = (name: string): string => {
    const path = join(fixtureRoot, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  bootLean = file('boot-lean');
  bootLib = dir('boot-lib');
  wasmLean = file('lean.mjs');
  runLean = file('run-lean.mjs');
  candidateLean = file('candidate-lean');
  candidateLib = dir('candidate-lib');
  lspGlue = file('lsp-glue.mjs');
  lspScript = file('lsp-script.ts');
  lean4Src = dir('lean4-src');
  checker = file('leanchecker');
  leanexport = file('leanexport');
  nanoda = file('nanoda');
});

afterAll(() => {
  if (fixtureRoot !== '') rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('parseEquivalenceOptions 默认值', () => {
  it('仅提供 --candidate-lean 时解析默认 fuzz 参数、超时与默认 LSP 脚本', () => {
    const options = parseEquivalenceOptions([...requiredBase(), '--candidate-lean', candidateLean]);
    expect(options).toEqual({
      bootLean: resolve(bootLean),
      bootLib: resolve(bootLib),
      candidateLean: resolve(candidateLean),
      lean4Src: resolve(lean4Src),
      lspScript: resolve(import.meta.dirname, '..', 'wasm64-lsp-diagnostics.ts'),
      fuzzSeed: DEFAULT_FUZZ_SEED,
      fuzzCases: DEFAULT_NATIVE_FUZZ_CASES,
      skipDeepStress: false,
      timeoutMs: 180_000,
    });
  });

  it('提供 wasm-lean + run-lean 时使用 wasm 默认 fuzz 用例数', () => {
    const options = parseEquivalenceOptions([
      ...requiredBase(),
      '--wasm-lean',
      wasmLean,
      '--run-lean',
      runLean,
    ]);
    expect(options.wasmLean).toBe(resolve(wasmLean));
    expect(options.runLean).toBe(resolve(runLean));
    expect(options.candidateLean).toBeUndefined();
    expect(options.fuzzCases).toBe(DEFAULT_WASM_FUZZ_CASES);
    expect(options.fuzzSeed).toBe(DEFAULT_FUZZ_SEED);
  });
});

describe('parseEquivalenceOptions 显式参数解析', () => {
  it('解析并归一化全部 CLI flag（含 --flag=value 写法）', () => {
    const options = parseEquivalenceOptions([
      `--boot-lean=${bootLean}`,
      '--boot-lib',
      bootLib,
      '--candidate-lean',
      candidateLean,
      '--candidate-lib',
      candidateLib,
      '--lsp-glue',
      lspGlue,
      '--lsp-script',
      lspScript,
      '--lean4-src',
      lean4Src,
      '--fuzz-seed',
      '77',
      '--fuzz-cases',
      '9',
      '--leanchecker',
      checker,
      '--leanexport',
      leanexport,
      '--nanoda',
      nanoda,
      '--external-checker',
      'external-check --flag',
      '--skip-deep-stress',
      '--timeout',
      '4500',
    ]);
    expect(options).toEqual({
      bootLean: resolve(bootLean),
      bootLib: resolve(bootLib),
      candidateLean: resolve(candidateLean),
      candidateLib: resolve(candidateLib),
      lspGlue: resolve(lspGlue),
      lean4Src: resolve(lean4Src),
      lspScript: resolve(lspScript),
      fuzzSeed: 77,
      fuzzCases: 9,
      leanchecker: resolve(checker),
      leanexport: resolve(leanexport),
      nanoda: resolve(nanoda),
      externalCheckerCmd: 'external-check --flag',
      skipDeepStress: true,
      timeoutMs: 4500,
    });
  });

  it('wasm 与 candidate 同时提供且显式布尔开关为 false 时保持预期行为', () => {
    const options = parseEquivalenceOptions([
      ...requiredBase(),
      '--wasm-lean',
      wasmLean,
      '--run-lean',
      runLean,
      '--candidate-lean',
      candidateLean,
    ]);
    expect(options.wasmLean).toBe(resolve(wasmLean));
    expect(options.runLean).toBe(resolve(runLean));
    expect(options.candidateLean).toBe(resolve(candidateLean));
    expect(options.fuzzCases).toBe(DEFAULT_WASM_FUZZ_CASES);
    expect(options.skipDeepStress).toBe(false);
  });

  it('支持最小正整数边界与负 fuzz-seed', () => {
    const options = parseEquivalenceOptions([
      ...requiredBase(),
      '--candidate-lean',
      candidateLean,
      '--fuzz-seed',
      '-1',
      '--fuzz-cases',
      '1',
      '--timeout',
      '1',
    ]);
    expect(options.fuzzSeed).toBe(-1);
    expect(options.fuzzCases).toBe(1);
    expect(options.timeoutMs).toBe(1);
  });
});

describe('parseEquivalenceOptions fail-closed 校验', () => {
  it('缺少必需参数或未知/重复参数时抛出 CliError', () => {
    expect(() => parseEquivalenceOptions(['--candidate-lean', candidateLean])).toThrow(CliError);
    expect(() => parseEquivalenceOptions(['--boot-lean', bootLean])).toThrow(/缺少必需参数/);
    expect(() =>
      parseEquivalenceOptions([
        ...requiredBase(),
        '--candidate-lean',
        candidateLean,
        '--nope',
        '1',
      ]),
    ).toThrowError(new CliError('未知参数 --nope'));
    expect(() =>
      parseEquivalenceOptions([
        ...requiredBase(),
        '--candidate-lean',
        candidateLean,
        '--timeout',
        '10',
        '--timeout',
        '20',
      ]),
    ).toThrow(/重复/);
  });

  it('缺少参数值或传入空字符串时拒绝', () => {
    expect(() =>
      parseEquivalenceOptions([...requiredBase(), '--candidate-lean', candidateLean, '--timeout']),
    ).toThrow(/需要一个数字/);
    expect(() =>
      parseEquivalenceOptions([
        ...requiredBase(),
        '--candidate-lean',
        candidateLean,
        '--lsp-glue',
        '',
      ]),
    ).toThrow(/不能为空字符串/);
  });

  it('wasm 参数必须成对提供且必须给出候选引擎', () => {
    expect(() =>
      parseEquivalenceOptions([...requiredBase(), '--wasm-lean', wasmLean]),
    ).toThrowError(new CliError('--wasm-lean 与 --run-lean 必须同时提供'));
    expect(() => parseEquivalenceOptions([...requiredBase(), '--run-lean', runLean])).toThrowError(
      new CliError('--wasm-lean 与 --run-lean 必须同时提供'),
    );
    expect(() => parseEquivalenceOptions(requiredBase())).toThrowError(
      new CliError('必须提供 (--wasm-lean + --run-lean) 或 --candidate-lean 作为候选引擎'),
    );
  });

  it('非法 timeout、fuzz-seed 与 fuzz-cases 数值必须报错', () => {
    const candidateArgs = [...requiredBase(), '--candidate-lean', candidateLean];
    expect(() => parseEquivalenceOptions([...candidateArgs, '--timeout', '0'])).toThrow(
      /--timeout 必须是正整数/,
    );
    expect(() => parseEquivalenceOptions([...candidateArgs, '--timeout', '-5'])).toThrow(
      /--timeout 必须是正整数/,
    );
    expect(() => parseEquivalenceOptions([...candidateArgs, '--timeout', '1.5'])).toThrow(
      /--timeout 必须是正整数/,
    );
    expect(() => parseEquivalenceOptions([...candidateArgs, '--timeout', 'abc'])).toThrow(
      /需要数字/,
    );

    expect(() => parseEquivalenceOptions([...candidateArgs, '--fuzz-seed', '2.5'])).toThrow(
      /--fuzz-seed 必须是整数/,
    );
    expect(() => parseEquivalenceOptions([...candidateArgs, '--fuzz-cases', '0'])).toThrow(
      /--fuzz-cases 必须是正整数/,
    );
    expect(() => parseEquivalenceOptions([...candidateArgs, '--fuzz-cases', '-1'])).toThrow(
      /--fuzz-cases 必须是正整数/,
    );
    expect(() => parseEquivalenceOptions([...candidateArgs, '--fuzz-cases', '2.5'])).toThrow(
      /--fuzz-cases 必须是正整数/,
    );
  });

  it('nanoda 必须与 leanexport 同时提供', () => {
    expect(() =>
      parseEquivalenceOptions([
        ...requiredBase(),
        '--candidate-lean',
        candidateLean,
        '--nanoda',
        nanoda,
      ]),
    ).toThrowError(new CliError('启用 --nanoda 时必须同时提供 --leanexport'));
  });

  it('布尔开关不接受等号赋值', () => {
    expect(() =>
      parseEquivalenceOptions([
        ...requiredBase(),
        '--candidate-lean',
        candidateLean,
        '--skip-deep-stress=1',
      ]),
    ).toThrow(/不接受值/);
  });

  it('路径类型不符或不存在时由 fs-guards 抛出明确错误', () => {
    expect(() =>
      parseEquivalenceOptions([
        '--boot-lean',
        bootLib,
        '--boot-lib',
        bootLib,
        '--lean4-src',
        lean4Src,
        '--candidate-lean',
        candidateLean,
      ]),
    ).toThrow(/boot-lean 不是文件/);
    expect(() =>
      parseEquivalenceOptions([
        '--boot-lean',
        bootLean,
        '--boot-lib',
        bootLean,
        '--lean4-src',
        lean4Src,
        '--candidate-lean',
        candidateLean,
      ]),
    ).toThrow(/boot-lib 不是目录/);
    expect(() =>
      parseEquivalenceOptions([
        '--boot-lean',
        bootLean,
        '--boot-lib',
        bootLib,
        '--lean4-src',
        join(fixtureRoot, 'missing-src'),
        '--candidate-lean',
        candidateLean,
      ]),
    ).toThrow(/lean4-src 不是目录/);
    expect(() =>
      parseEquivalenceOptions([
        ...requiredBase(),
        '--candidate-lean',
        join(fixtureRoot, 'missing-candidate'),
      ]),
    ).toThrow(/candidate-lean 不是文件/);
  });
});
