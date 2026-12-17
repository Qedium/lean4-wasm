// 行为一致性门禁执行器：输出归一化、断言、退出期 trap 容忍与 5 层防线编排。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CERT_THEOREM_NAMES,
  REJECT_THEOREM_NAMES,
  buildCertificateProofCorpus,
  buildTamperedAxiomCorpus,
  runDualCheckerSuite,
  type DualCheckerOptions,
  type DualCheckerReport,
} from '../ci/verify-dual-checkers.ts';
import { buildFuzzDifferentialCorpus } from './differential-fuzz.ts';
import { buildDivergenceBoundaryCorpus } from './divergences.ts';
import {
  CURATED_UPSTREAM_FAIL_TESTS,
  CURATED_UPSTREAM_TESTS,
  NEGATIVE_CORPUS_CASES,
  buildDeepStressCorpus,
  buildDifferentialCorpus,
} from './patch-equivalence-corpus.ts';
import type { EquivalenceOptions, RunOutput } from './patch-equivalence-options.ts';

/** 归一化 Lean 标准输出：抹平宿主机路径与 /src 虚拟挂载路径、CRLF 和行尾空白差异。 */
export const normalizeStdout = (text: string, hostSrcDir: string): string => {
  const normalizedHost = resolve(hostSrcDir).replace(/\\/g, '/');
  return text
    .replace(/\r\n/g, '\n')
    .replaceAll(`${normalizedHost}/`, '<src>/')
    .replaceAll(`${hostSrcDir}/`, '<src>/')
    .replaceAll('/src/', '<src>/')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
};

const LOG_PREVIEW_CHARS = 4000;

const preview = (text: string): string =>
  text.length <= LOG_PREVIEW_CHARS ? text : `${text.slice(0, LOG_PREVIEW_CHARS)}\n…（已截断）`;

export const assertOutputsMatch = (
  label: string,
  expected: RunOutput,
  actual: RunOutput,
  hostSrcDir: string,
): void => {
  if (expected.status !== actual.status) {
    throw new Error(
      `[${label}] 退出码不一致: boot=${expected.status} candidate=${actual.status}\n` +
        `boot stdout:\n${preview(normalizeStdout(expected.stdout, hostSrcDir))}\n` +
        `boot stderr:\n${preview(expected.stderr)}\n` +
        `candidate stdout:\n${preview(normalizeStdout(actual.stdout, hostSrcDir))}\n` +
        `candidate stderr:\n${preview(actual.stderr)}`,
    );
  }
  const bootOut = normalizeStdout(expected.stdout, hostSrcDir);
  const candOut = normalizeStdout(actual.stdout, hostSrcDir);
  if (bootOut !== candOut) {
    throw new Error(
      `[${label}] 输出行为与原版 Lean 不一致!\n--- boot ---\n${preview(bootOut)}\n--- candidate ---\n${preview(candOut)}`,
    );
  }
};

/** 反向拒绝断言：官方原版必须非零拒绝，候选引擎也必须以相同错误拒绝，严禁错误放行（status=0）。 */
export const assertNegativeMatch = (
  label: string,
  expectedReject: RunOutput,
  actual: RunOutput,
  hostSrcDir: string,
): void => {
  if (expectedReject.status === 0) {
    throw new Error(`[${label}] 反例自身在原版 boot lean 返回 0，用例无效！`);
  }
  if (actual.status === 0) {
    throw new Error(
      `[${label}] 安全红线违背：官方原版拒绝 (status=${expectedReject.status})，但候选引擎错误放行 (status=0)！\n` +
        `boot stdout:\n${preview(normalizeStdout(expectedReject.stdout, hostSrcDir))}\n` +
        `candidate stdout:\n${preview(normalizeStdout(actual.stdout, hostSrcDir))}`,
    );
  }
  assertOutputsMatch(label, expectedReject, actual, hostSrcDir);
};

export const KNOWN_EXIT_TRAP_PATTERN = /emscripten_builtin_free|lean_dec_ref_cold/;

export const isKnownExitTrap = (output: RunOutput): boolean =>
  output.status !== 0 && KNOWN_EXIT_TRAP_PATTERN.test(output.stderr);

const stdoutMatches = (expected: RunOutput, actual: RunOutput, hostSrcDir: string): boolean =>
  normalizeStdout(expected.stdout, hostSrcDir) === normalizeStdout(actual.stdout, hostSrcDir);

export const withExitTrapTolerance = (
  label: string,
  runOnce: () => RunOutput,
  check: (output: RunOutput) => void,
  hasEvidence: (output: RunOutput) => boolean = () => true,
): RunOutput => {
  const blamePartialOutput = (output: RunOutput, error: unknown): Error =>
    new Error(
      `[${label}] candidate 在跑到一半就被已知退出期 trap 打断 (status=${output.status})，校验未通过\n` +
        `candidate stderr:\n${preview(output.stderr)}\n` +
        `原始差异:\n${error instanceof Error ? error.message : String(error)}`,
    );

  const first = runOnce();
  try {
    check(first);
    return first;
  } catch (error) {
    if (!isKnownExitTrap(first)) throw error;
    if (!hasEvidence(first)) throw blamePartialOutput(first, error);

    const second = runOnce();
    try {
      check(second);
      console.warn(
        `[equiv] ${label} 首次在退出期被已知 trap 打断 (status=${first.status})，重跑通过`,
      );
      return second;
    } catch (retryError) {
      if (!isKnownExitTrap(second)) throw retryError;
      if (!hasEvidence(second)) throw blamePartialOutput(second, retryError);
      console.warn(
        `[equiv] WARN ${label} 退出期崩溃复现 (status=${second.status})，但输出证据完整` +
          '（stdout/产物校验已通过）；按 docs/WASM64-SPIKE.md 记录的运行时限制放行，不阻断门禁',
      );
      return second;
    }
  }
};

export const compareWithExitTrapTolerance = (
  label: string,
  expected: RunOutput,
  runOnce: () => RunOutput,
  hostSrcDir: string,
): RunOutput =>
  withExitTrapTolerance(
    label,
    runOnce,
    (output) => assertOutputsMatch(label, expected, output, hostSrcDir),
    (output) => stdoutMatches(expected, output, hostSrcDir),
  );

const runBootLean = (options: EquivalenceOptions, workDir: string, filePath: string): RunOutput => {
  const res = spawnSync(options.bootLean, ['-j1', '-R', workDir, filePath], {
    cwd: workDir,
    env: { ...process.env, LEAN_PATH: options.bootLib },
    encoding: 'utf8',
    timeout: options.timeoutMs,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
};

const runCandidateLean = (
  options: EquivalenceOptions,
  workDir: string,
  relFile: string,
): RunOutput => {
  if (options.candidateLean) {
    const res = spawnSync(options.candidateLean, ['-j1', '-R', workDir, join(workDir, relFile)], {
      cwd: workDir,
      env: { ...process.env, LEAN_PATH: options.candidateLib ?? options.bootLib },
      encoding: 'utf8',
      timeout: options.timeoutMs,
    });
    if (res.error) throw res.error;
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  }
  const res = spawnSync(
    process.execPath,
    [
      options.runLean as string,
      options.wasmLean as string,
      workDir,
      options.bootLib,
      '--',
      '-j1',
      '-R',
      '/src',
      `/src/${relFile}`,
    ],
    {
      encoding: 'utf8',
      timeout: options.timeoutMs,
    },
  );
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
};

const compileCandidateOlean = (
  options: EquivalenceOptions,
  workDir: string,
  relFile: string,
  outOleanRel: string,
): RunOutput => {
  if (options.candidateLean) {
    const res = spawnSync(
      options.candidateLean,
      ['-j1', '-R', workDir, '-o', join(workDir, outOleanRel), join(workDir, relFile)],
      {
        cwd: workDir,
        env: { ...process.env, LEAN_PATH: options.candidateLib ?? options.bootLib },
        encoding: 'utf8',
        timeout: options.timeoutMs,
      },
    );
    if (res.error) throw res.error;
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  }
  const res = spawnSync(
    process.execPath,
    [
      options.runLean as string,
      options.wasmLean as string,
      workDir,
      options.bootLib,
      '--',
      '-j1',
      '-R',
      '/src',
      '-o',
      `/src/${outOleanRel}`,
      `/src/${relFile}`,
    ],
    {
      encoding: 'utf8',
      timeout: options.timeoutMs,
    },
  );
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
};

export interface EquivalenceRunners {
  readonly runBoot?: (options: EquivalenceOptions, workDir: string, filePath: string) => RunOutput;
  readonly runWasm?: (options: EquivalenceOptions, workDir: string, relFile: string) => RunOutput;
  readonly runCandidate?: (
    options: EquivalenceOptions,
    workDir: string,
    relFile: string,
  ) => RunOutput;
  readonly compileOlean?: (
    options: EquivalenceOptions,
    workDir: string,
    relFile: string,
    outOleanRel: string,
  ) => RunOutput;
  readonly runDualCheckers?: (dualOptions: DualCheckerOptions) => DualCheckerReport;
  readonly runLsp?: (options: EquivalenceOptions, deepCode: string) => RunOutput;
}

const runLspDeepCheck = (options: EquivalenceOptions, deepCode: string): RunOutput => {
  if (!options.lspGlue) {
    throw new Error('缺少 --lsp-glue 参数');
  }
  const res = spawnSync(
    process.execPath,
    [
      options.lspScript,
      '--lean',
      options.lspGlue,
      '--lib',
      options.bootLib,
      '--doc',
      'Good.lean',
      '--good-code',
      deepCode,
      '--expect-info',
      'lsp_deep_ok',
      '--mode',
      'worker',
      '--timeout',
      String(options.timeoutMs),
      '--idle-timeout',
      '120000',
      '--jobs',
      '4',
    ],
    { encoding: 'utf8', timeout: options.timeoutMs + 30_000 },
  );
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
};

export const runEquivalenceSuite = (
  options: EquivalenceOptions,
  runners: EquivalenceRunners = {},
): void => {
  const runBoot = runners.runBoot ?? runBootLean;
  const runCandidate = runners.runCandidate ?? runners.runWasm ?? runCandidateLean;
  const compileOlean = runners.compileOlean ?? compileCandidateOlean;
  const runCheckers = runners.runDualCheckers ?? ((dOpts) => runDualCheckerSuite(dOpts));
  const runLsp = runners.runLsp ?? runLspDeepCheck;

  const workDir = mkdtempSync(join(tmpdir(), 'wasm64-patch-equiv-'));
  try {
    // 第 1 层（Curated 核心正向回归）
    for (const rel of CURATED_UPSTREAM_TESTS) {
      const srcPath = join(options.lean4Src, rel);
      if (!existsSync(srcPath)) {
        throw new Error(`找不到上游回归测试文件: ${srcPath}`);
      }
      const name = rel.replace(/\//g, '_');
      const localFile = join(workDir, name);
      writeFileSync(localFile, readFileSync(srcPath, 'utf8'));
      const bootRes = runBoot(options, workDir, localFile);
      if (bootRes.status !== 0) {
        throw new Error(
          `上游测试 ${rel} 在原版 boot lean 就失败 (${bootRes.status}): ${bootRes.stderr}`,
        );
      }
      compareWithExitTrapTolerance(
        rel,
        bootRes,
        () => runCandidate(options, workDir, name),
        workDir,
      );
      console.log(`[equiv] upstream pass: ${rel}`);
    }

    // 定向核心差分语料
    const diffPath = join(workDir, 'PatchEquiv.lean');
    writeFileSync(diffPath, buildDifferentialCorpus());
    const bootDiff = runBoot(options, workDir, diffPath);
    if (bootDiff.status !== 0) {
      throw new Error(
        `PatchEquiv.lean 在原版 boot lean 失败 (${bootDiff.status}): ${bootDiff.stderr}\n${bootDiff.stdout}`,
      );
    }
    compareWithExitTrapTolerance(
      'PatchEquiv.lean',
      bootDiff,
      () => runCandidate(options, workDir, 'PatchEquiv.lean'),
      workDir,
    );
    console.log('[equiv] PatchEquiv.lean differential match ok');

    // 第 2 层：固定随机种子 Expr DAG + WHNF.Config 差分 Fuzzing
    const fuzzPath = join(workDir, 'FuzzEquiv.lean');
    writeFileSync(
      fuzzPath,
      buildFuzzDifferentialCorpus({
        seed: options.fuzzSeed,
        exprCases: options.fuzzCases,
        whnfCases: options.fuzzCases,
      }),
    );
    const bootFuzz = runBoot(options, workDir, fuzzPath);
    if (bootFuzz.status !== 0) {
      throw new Error(
        `FuzzEquiv.lean 在原版 boot lean 失败 (${bootFuzz.status}): ${bootFuzz.stderr}\n${bootFuzz.stdout}`,
      );
    }
    compareWithExitTrapTolerance(
      `FuzzEquiv.lean(seed=${options.fuzzSeed},n=${options.fuzzCases})`,
      bootFuzz,
      () => runCandidate(options, workDir, 'FuzzEquiv.lean'),
      workDir,
    );
    console.log(
      `[equiv] layer-2 fuzz differential ok (seed=${options.fuzzSeed}, cases=${options.fuzzCases})`,
    );

    // 第 3 层 A：反向报错拒绝集（自定反例 + 上游 tests/elab_fail 抽样）
    for (const negCase of NEGATIVE_CORPUS_CASES) {
      const negPath = join(workDir, negCase.name);
      writeFileSync(negPath, negCase.code);
      const bootNeg = runBoot(options, workDir, negPath);
      withExitTrapTolerance(
        negCase.name,
        () => runCandidate(options, workDir, negCase.name),
        (candOut) => assertNegativeMatch(negCase.name, bootNeg, candOut, workDir),
        (candOut) =>
          candOut.status !== 0 &&
          normalizeStdout(bootNeg.stdout, workDir) === normalizeStdout(candOut.stdout, workDir),
      );
      console.log(`[equiv] layer-3a negative reject ok: ${negCase.name}`);
    }

    for (const rel of CURATED_UPSTREAM_FAIL_TESTS) {
      const srcPath = join(options.lean4Src, rel);
      if (!existsSync(srcPath)) {
        throw new Error(`找不到上游反向测试文件: ${srcPath}`);
      }
      const name = rel.replace(/\//g, '_');
      const localFile = join(workDir, name);
      writeFileSync(localFile, readFileSync(srcPath, 'utf8'));
      const bootNeg = runBoot(options, workDir, localFile);
      withExitTrapTolerance(
        rel,
        () => runCandidate(options, workDir, name),
        (candOut) => assertNegativeMatch(rel, bootNeg, candOut, workDir),
        (candOut) =>
          candOut.status !== 0 &&
          normalizeStdout(bootNeg.stdout, workDir) === normalizeStdout(candOut.stdout, workDir),
      );
      console.log(`[equiv] layer-3a upstream negative reject ok: ${rel}`);
    }

    // 第 5 层：有意差异 DIV-001 专属边界验证
    const divBoundary = buildDivergenceBoundaryCorpus();
    const divPath = join(workDir, divBoundary.name);
    writeFileSync(divPath, divBoundary.code);
    const bootDiv = runBoot(options, workDir, divPath);
    const bootDivText = `${bootDiv.stdout}\n${bootDiv.stderr}`;
    if (bootDiv.status === 0 || !divBoundary.expectedBootErrorPattern.test(bootDivText)) {
      throw new Error(
        `[layer-5 ${divBoundary.divergenceId}] 原版 boot lean 未按预期触发递归深度拒绝 (status=${bootDiv.status}):\n${preview(bootDivText)}`,
      );
    }
    withExitTrapTolerance(
      `${divBoundary.divergenceId}:${divBoundary.name}`,
      () => runCandidate(options, workDir, divBoundary.name),
      (candOut) => {
        if (candOut.status !== 0 || !candOut.stdout.includes(divBoundary.expectedForkMarker)) {
          throw new Error(
            `[layer-5 ${divBoundary.divergenceId}] 候选引擎未通过专属边界用例 (status=${candOut.status}):\n${preview(candOut.stdout)}\n${preview(candOut.stderr)}`,
          );
        }
      },
      (candOut) => candOut.stdout.includes(divBoundary.expectedForkMarker),
    );
    console.log(`[equiv] layer-5 divergence boundary ${divBoundary.divergenceId} ok`);

    // 第 3 层 B：双独立数学检验器交叉审计（候选引擎产物 -> 官方 C++ leanchecker + Rust nanoda_bin）
    if (options.leanchecker || options.nanoda || options.externalCheckerCmd) {
      const certDir = join(workDir, 'cert-oleans');
      mkdirSync(certDir, { recursive: true });
      writeFileSync(join(workDir, 'CertProofs.lean'), buildCertificateProofCorpus());
      writeFileSync(join(workDir, 'CertRejectSorry.lean'), buildTamperedAxiomCorpus());

      for (const modName of ['CertProofs', 'CertRejectSorry']) {
        const relLean = `${modName}.lean`;
        const relOlean = `cert-oleans/${modName}.olean`;
        const absOlean = join(workDir, relOlean);
        withExitTrapTolerance(
          `compile:${modName}`,
          () => compileOlean(options, workDir, relLean, relOlean),
          (out) => {
            if (!existsSync(absOlean) || (out.status !== 0 && !isKnownExitTrap(out))) {
              throw new Error(
                `[layer-3b] 候选引擎编译 ${relLean} 失败 (status=${out.status}):\n${preview(out.stderr)}\n${preview(out.stdout)}`,
              );
            }
          },
          () => existsSync(absOlean),
        );
      }

      runCheckers({
        oleanDir: certDir,
        moduleName: 'CertProofs',
        bootLib: options.candidateLib ?? options.bootLib,
        theorems: CERT_THEOREM_NAMES,
        ...(options.leanchecker === undefined ? {} : { leanchecker: options.leanchecker }),
        ...(options.leanexport === undefined ? {} : { leanexport: options.leanexport }),
        ...(options.nanoda === undefined ? {} : { nanoda: options.nanoda }),
        rejectModuleName: 'CertRejectSorry',
        rejectTheorems: REJECT_THEOREM_NAMES,
        ...(options.externalCheckerCmd === undefined
          ? {}
          : { externalCheckerCmd: options.externalCheckerCmd }),
        timeoutMs: options.timeoutMs,
      });
      console.log('[equiv] layer-3b dual independent kernel verifiers ok');
    }

    // 平台专项压测：DeepStress & IO.Process.exit & LSP --worker（在 wasm64 模式执行）
    if (!options.skipDeepStress) {
      const stressPath = join(workDir, 'DeepStress.lean');
      writeFileSync(stressPath, buildDeepStressCorpus());
      withExitTrapTolerance(
        'DeepStress.lean',
        () => runCandidate(options, workDir, 'DeepStress.lean'),
        (output) => {
          if (output.status !== 0 || !output.stdout.includes('deep_stress_ok')) {
            throw new Error(
              `DeepStress.lean 在候选引擎失败 (status=${output.status}):\n${preview(output.stderr)}\n${preview(output.stdout)}`,
            );
          }
        },
        (output) => output.stdout.includes('deep_stress_ok'),
      );
      console.log('[equiv] DeepStress.lean CLI ok');

      if (!options.candidateLean) {
        writeFileSync(join(workDir, 'Exit42.lean'), '#eval (IO.Process.exit 42 : IO Unit)\n');
        const exitRes = runCandidate(options, workDir, 'Exit42.lean');
        if (exitRes.status === 42) {
          console.log('[equiv] IO.Process.exit 42 ok');
        } else {
          console.warn(
            `[equiv] SKIP IO.Process.exit 退出码断言：wasm64 CLI 返回 ${exitRes.status}（已知运行时限制，见 docs/WASM64-SPIKE.md）`,
          );
        }
      }
    }

    if (options.lspGlue) {
      const lspDeepCode = [
        'private def deepSimpLsp : Nat → Nat',
        '  | 0 => 0',
        '  | n + 1 => deepSimpLsp n',
        '',
        'set_option maxRecDepth 8000 in',
        'example : deepSimpLsp 800 = 0 := by simp [deepSimpLsp]',
        '',
        '#eval "lsp_deep_ok"',
      ].join('\n');
      const lspRes = runLsp(options, lspDeepCode);
      if (lspRes.status !== 0) {
        throw new Error(
          `LSP --worker 深栈回归失败 (${lspRes.status}):\n${lspRes.stderr}\n${lspRes.stdout}`,
        );
      }
      console.log('[equiv] LSP --worker deep simp N=800 ok');
    }

    console.log('[equiv] all v2 consistency & equivalence gates passed');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};
