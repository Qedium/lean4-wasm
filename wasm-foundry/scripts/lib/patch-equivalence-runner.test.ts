import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CERT_THEOREM_NAMES,
  REJECT_THEOREM_NAMES,
  buildCertificateProofCorpus,
  buildTamperedAxiomCorpus,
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
import {
  KNOWN_EXIT_TRAP_PATTERN,
  assertNegativeMatch,
  assertOutputsMatch,
  compareWithExitTrapTolerance,
  isKnownExitTrap,
  normalizeStdout,
  runEquivalenceSuite,
  withExitTrapTolerance,
  type EquivalenceRunners,
} from './patch-equivalence-runner.ts';

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const out = (overrides: Partial<RunOutput> = {}): RunOutput => ({
  status: 0,
  stdout: '',
  stderr: '',
  ...overrides,
});

const passReport: DualCheckerReport = {
  moduleName: 'CertProofs',
  leancheckerFreshPassed: true,
  leancheckerFromExportPassed: true,
  nanodaPassed: true,
  negativeAxiomRejected: true,
  externalCheckerPassed: true,
};

const copyName = (rel: string): string => rel.replace(/\//g, '_');

const createSuiteEnv = () => {
  const root = makeTempDir('equiv-runner-');
  const lean4Src = join(root, 'lean4-src');
  const bootLib = join(root, 'boot-lib');
  mkdirSync(bootLib, { recursive: true });
  for (const rel of [...CURATED_UPSTREAM_TESTS, ...CURATED_UPSTREAM_FAIL_TESTS]) {
    const filePath = join(lean4Src, rel);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `-- fixture ${rel}\n`);
  }
  const makeOptions = (overrides: Partial<EquivalenceOptions> = {}): EquivalenceOptions => ({
    bootLean: join(root, 'boot-lean'),
    bootLib,
    wasmLean: join(root, 'lean.mjs'),
    runLean: join(root, 'run-lean.mjs'),
    lean4Src,
    lspScript: join(root, 'lsp.ts'),
    fuzzSeed: 7,
    fuzzCases: 3,
    skipDeepStress: false,
    timeoutMs: 1234,
    ...overrides,
  });
  return { root, lean4Src, bootLib, makeOptions };
};

const silenceConsole = (): void => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
};

type SuiteState = {
  workDir: string;
  files: Map<string, string>;
  dualOptions: DualCheckerOptions | undefined;
};

const mockSuiteRunners = (
  events: string[],
  state: SuiteState,
  overrides: {
    boot?: (options: EquivalenceOptions, workDir: string, filePath: string) => RunOutput;
    candidate?: (options: EquivalenceOptions, workDir: string, relFile: string) => RunOutput;
    compile?: (
      options: EquivalenceOptions,
      workDir: string,
      relFile: string,
      outOleanRel: string,
    ) => RunOutput;
    lsp?: (options: EquivalenceOptions, deepCode: string) => RunOutput;
  } = {},
): EquivalenceRunners => {
  const divergence = buildDivergenceBoundaryCorpus();
  const negativeNames = new Set([
    ...NEGATIVE_CORPUS_CASES.map((entry) => entry.name),
    ...CURATED_UPSTREAM_FAIL_TESTS.map(copyName),
  ]);
  const recordWorkDir = (workDir: string): void => {
    if (state.workDir === '') state.workDir = workDir;
  };
  const defaultBoot = (
    _options: EquivalenceOptions,
    workDir: string,
    filePath: string,
  ): RunOutput => {
    recordWorkDir(workDir);
    const name = basename(filePath);
    events.push(`boot:${name}`);
    state.files.set(name, readFileSync(filePath, 'utf8'));
    if (name === divergence.name) {
      return out({ status: 1, stderr: 'error: maximum recursion depth has been reached' });
    }
    if (negativeNames.has(name)) return out({ status: 1 });
    return out({ stdout: `same:${name}` });
  };
  const defaultCandidate = (
    _options: EquivalenceOptions,
    workDir: string,
    relFile: string,
  ): RunOutput => {
    recordWorkDir(workDir);
    events.push(`candidate:${relFile}`);
    if (relFile === divergence.name) {
      return out({ stdout: divergence.expectedForkMarker });
    }
    if (relFile === 'DeepStress.lean') {
      state.files.set(relFile, readFileSync(join(workDir, relFile), 'utf8'));
      return out({ stdout: 'deep_stress_ok\n' });
    }
    if (relFile === 'Exit42.lean') return out({ status: 42 });
    if (negativeNames.has(relFile)) return out({ status: 1 });
    return out({ stdout: `same:${relFile}` });
  };
  const defaultCompile = (
    _options: EquivalenceOptions,
    workDir: string,
    relFile: string,
    outOleanRel: string,
  ): RunOutput => {
    recordWorkDir(workDir);
    events.push(`compile:${relFile}`);
    state.files.set(relFile, readFileSync(join(workDir, relFile), 'utf8'));
    writeFileSync(join(workDir, outOleanRel), 'olean');
    return out();
  };
  return {
    runBoot: overrides.boot ?? defaultBoot,
    runCandidate: overrides.candidate ?? defaultCandidate,
    compileOlean: overrides.compile ?? defaultCompile,
    runDualCheckers: (dualOptions) => {
      events.push('checkers');
      state.dualOptions = dualOptions;
      return passReport;
    },
    runLsp:
      overrides.lsp ??
      (() => {
        events.push('lsp');
        return out();
      }),
  };
};

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeStdout', () => {
  it('抹平宿主绝对路径、虚拟 /src 路径、CRLF 与行尾空白', () => {
    const normalized = normalizeStdout(
      '  /host/lean4/src/Foo.lean:3:0  \r\n\r\n/src/Bar.lean:7:1\t \nstays   spaced  \n',
      '/host/lean4/src',
    );
    expect(normalized).toBe('<src>/Foo.lean:3:0\n\n<src>/Bar.lean:7:1\nstays   spaced');
  });

  it('同时替换未解析的同类宿主路径并裁掉首尾空白', () => {
    const normalized = normalizeStdout('src/Inner.lean: file\n   src/Inner.lean: file   \n', 'src');
    expect(normalized).toBe('<src>/Inner.lean: file\n   <src>/Inner.lean: file');
  });

  it('空字符串与纯空白输入返回空字符串', () => {
    expect(normalizeStdout('', '/host')).toBe('');
    expect(normalizeStdout(' \r\n\t \n', '/host')).toBe('');
  });
});

describe('assertOutputsMatch', () => {
  it('退出码一致且归一化 stdout 一致时通过', () => {
    expect(() =>
      assertOutputsMatch(
        'case-ok',
        out({ stdout: '/host/src/A.lean:1: ok  \r\n' }),
        out({ stdout: '/src/A.lean:1: ok' }),
        '/host/src',
      ),
    ).not.toThrow();
  });

  it('退出码不一致时报错并包含双端退出码与归一化日志', () => {
    expect(() =>
      assertOutputsMatch(
        'case-status',
        out({ status: 1, stdout: '/host/src/A.lean', stderr: 'boot-err' }),
        out({ status: 0, stdout: '/src/A.lean', stderr: 'cand-err' }),
        '/host/src',
      ),
    ).toThrow(
      /\[case-status\] 退出码不一致: boot=1 candidate=0\nboot stdout:\n<src>\/A\.lean\nboot stderr:\nboot-err\ncandidate stdout:\n<src>\/A\.lean\ncandidate stderr:\ncand-err/,
    );
  });

  it('stdout 漂移时报行为不一致，并对超长日志截断预览', () => {
    expect(() =>
      assertOutputsMatch('case-out', out({ stdout: 'alpha' }), out({ stdout: 'beta' }), '/host'),
    ).toThrow(
      /\[case-out\] 输出行为与原版 Lean 不一致!\n--- boot ---\nalpha\n--- candidate ---\nbeta/,
    );

    const long = 'x'.repeat(4500);
    let caught = '';
    try {
      assertOutputsMatch(
        'case-long',
        out({ status: 1, stdout: long }),
        out({ status: 0, stdout: long }),
        '/host',
      );
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught).toContain('…（已截断）');
    expect(caught).not.toContain('x'.repeat(4100));
  });
});

describe('assertNegativeMatch', () => {
  it('原版返回 0 时直接判定用例无效', () => {
    expect(() =>
      assertNegativeMatch('neg-invalid', out({ status: 0 }), out({ status: 1 }), '/host'),
    ).toThrow(/反例自身在原版 boot lean 返回 0，用例无效！/);
  });

  it('候选引擎错误放行时触发安全红线报错', () => {
    expect(() =>
      assertNegativeMatch(
        'neg-accept',
        out({ status: 1, stdout: 'boot' }),
        out({ status: 0, stdout: 'cand' }),
        '/host',
      ),
    ).toThrow(/安全红线违背：官方原版拒绝 \(status=1\)，但候选引擎错误放行 \(status=0\)/);
  });

  it('原版与候选均非零且输出一致时通过，输出不一致时复用差分报错', () => {
    expect(() =>
      assertNegativeMatch(
        'neg-ok',
        out({ status: 2, stderr: 'same' }),
        out({ status: 2, stderr: 'ignored' }),
        '/host',
      ),
    ).not.toThrow();

    expect(() =>
      assertNegativeMatch(
        'neg-diff',
        out({ status: 1, stdout: 'a' }),
        out({ status: 1, stdout: 'b' }),
        '/host',
      ),
    ).toThrow(/\[neg-diff\] 输出行为与原版 Lean 不一致!/);
  });
});

describe('isKnownExitTrap', () => {
  it('仅在退出码非零且 stderr 命中已知模式时返回 true', () => {
    expect(KNOWN_EXIT_TRAP_PATTERN.test('emscripten_builtin_free called')).toBe(true);
    expect(isKnownExitTrap(out({ status: 1, stderr: 'boom emscripten_builtin_free boom' }))).toBe(
      true,
    );
    expect(isKnownExitTrap(out({ status: 2, stderr: 'at lean_dec_ref_cold' }))).toBe(true);
    expect(isKnownExitTrap(out({ status: 0, stderr: 'emscripten_builtin_free' }))).toBe(false);
    expect(isKnownExitTrap(out({ status: 1, stderr: 'infinite recursion' }))).toBe(false);
  });
});

describe('withExitTrapTolerance', () => {
  const trap = out({ status: 1, stderr: 'RuntimeError: emscripten_builtin_free', stdout: 'ok' });
  const ok = out({ status: 0, stdout: 'ok' });

  it('首次检查通过时不重试', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runOnce = vi.fn(() => ok);
    const check = vi.fn();
    expect(withExitTrapTolerance('pass', runOnce, check)).toBe(ok);
    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('非已知 trap 的失败直接抛出原错误且不重试', () => {
    const runOnce = vi.fn(() => out({ status: 0, stdout: 'bad' }));
    const boom = new Error('plain mismatch');
    expect(() =>
      withExitTrapTolerance('plain', runOnce, () => {
        throw boom;
      }),
    ).toThrow(boom);
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it('首次 trap 但证据缺失时立即报半途中断错误，不进入重试', () => {
    const runOnce = vi.fn(() => trap);
    expect(() =>
      withExitTrapTolerance(
        'no-evidence',
        runOnce,
        () => {
          throw new Error('diff');
        },
        () => false,
      ),
    ).toThrow(
      /\[no-evidence\] candidate 在跑到一半就被已知退出期 trap 打断 \(status=1\)，校验未通过[\s\S]*原始差异:\ndiff/,
    );
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it('首次 trap 有证据且重跑通过时返回重跑结果并告警', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runOnce = vi.fn().mockReturnValueOnce(trap).mockReturnValueOnce(ok);
    const check = vi.fn((output: RunOutput) => {
      if (output.status !== 0) throw new Error('status mismatch');
    });
    expect(withExitTrapTolerance('retry-ok', runOnce, check)).toBe(ok);
    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('首次在退出期被已知 trap 打断'));
  });

  it('重跑出现非 trap 失败时抛出重跑错误', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runOnce = vi
      .fn()
      .mockReturnValueOnce(trap)
      .mockReturnValueOnce(out({ status: 0, stdout: 'wrong' }));
    const retryBoom = new Error('retry mismatch');
    expect(() =>
      withExitTrapTolerance('retry-fail', runOnce, (output) => {
        if (output.status !== 0) throw new Error('first failure');
        throw retryBoom;
      }),
    ).toThrow(retryBoom);
    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('两次均 trap 且证据完整时告警放行，证据缺失时报错', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runBothTrap = vi.fn(() => trap);
    const check = (): void => {
      throw new Error('diff');
    };
    expect(withExitTrapTolerance('double-trap-ok', runBothTrap, check)).toBe(trap);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('退出期崩溃复现 (status=1)'));
    expect(runBothTrap).toHaveBeenCalledTimes(2);

    const runBothTrapNoEvidence = vi.fn(() => trap);
    expect(() =>
      withExitTrapTolerance('double-trap-bad', runBothTrapNoEvidence, check, () => false),
    ).toThrow(/\[double-trap-bad\] candidate 在跑到一半就被已知退出期 trap 打断/);
    expect(runBothTrapNoEvidence).toHaveBeenCalledTimes(1);
  });
});

describe('compareWithExitTrapTolerance', () => {
  it('输出一致时直接通过，不触发重试', () => {
    const runOnce = vi.fn(() => out({ stdout: '/src/A.lean ok' }));
    const result = compareWithExitTrapTolerance(
      'cmp-ok',
      out({ stdout: '/host/src/A.lean ok' }),
      runOnce,
      '/host/src',
    );
    expect(result.stdout).toBe('/src/A.lean ok');
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it('首次 trap 但 stdout 证据一致时重跑通过', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const trap = out({ status: 1, stdout: '/src/A.lean ok', stderr: 'lean_dec_ref_cold' });
    const runOnce = vi
      .fn()
      .mockReturnValueOnce(trap)
      .mockReturnValueOnce(out({ stdout: '/src/A.lean ok' }));
    const result = compareWithExitTrapTolerance(
      'cmp-retry',
      out({ stdout: '/host/src/A.lean ok' }),
      runOnce,
      '/host/src',
    );
    expect(result.status).toBe(0);
    expect(runOnce).toHaveBeenCalledTimes(2);
  });

  it('首次 trap 但 stdout 不一致时判定半途中断', () => {
    const trap = out({ status: 1, stdout: 'partial', stderr: 'emscripten_builtin_free' });
    const runOnce = vi.fn(() => trap);
    expect(() =>
      compareWithExitTrapTolerance(
        'cmp-partial',
        out({ stdout: 'expected' }),
        runOnce,
        '/host/src',
      ),
    ).toThrow(/candidate 在跑到一半就被已知退出期 trap 打断/);
    expect(runOnce).toHaveBeenCalledTimes(1);
  });
});

describe('runEquivalenceSuite（注入 mock runners）', () => {
  it('按 5 层顺序执行、写入全部产物并清理工作目录', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = createSuiteEnv();
    const events: string[] = [];
    const state = {
      workDir: '',
      files: new Map<string, string>(),
      dualOptions: undefined as DualCheckerOptions | undefined,
    };
    let capturedLspCode = '';
    const runners = mockSuiteRunners(events, state, {
      lsp: (_options, deepCode) => {
        events.push('lsp');
        capturedLspCode = deepCode;
        return out();
      },
    });
    const options = env.makeOptions({
      lspGlue: '/fake/glue.mjs',
      candidateLib: '/fake/candidate-lib',
      leanchecker: '/fake/leanchecker',
      leanexport: '/fake/leanexport',
      nanoda: '/fake/nanoda',
      externalCheckerCmd: 'ext --check',
    });

    runEquivalenceSuite(options, runners);

    const divergence = buildDivergenceBoundaryCorpus();
    const firstCurated = copyName(CURATED_UPSTREAM_TESTS[0] ?? '');
    expect(events.slice(0, 2)).toEqual([`boot:${firstCurated}`, `candidate:${firstCurated}`]);

    const indexOf = (event: string): number => {
      const index = events.indexOf(event);
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    };
    const ordered = [
      `boot:${firstCurated}`,
      `boot:${CURATED_UPSTREAM_TESTS.map(copyName).at(-1)}`,
      'boot:PatchEquiv.lean',
      'candidate:PatchEquiv.lean',
      'boot:FuzzEquiv.lean',
      'candidate:FuzzEquiv.lean',
      `boot:${NEGATIVE_CORPUS_CASES[0]?.name}`,
      `boot:${CURATED_UPSTREAM_FAIL_TESTS.map(copyName).at(-1)}`,
      `boot:${divergence.name}`,
      `candidate:${divergence.name}`,
      'compile:CertProofs.lean',
      'compile:CertRejectSorry.lean',
      'checkers',
      'candidate:DeepStress.lean',
      'candidate:Exit42.lean',
      'lsp',
    ];
    const positions = ordered.map(indexOf);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    expect(events.filter((e) => e.startsWith('boot:'))).toHaveLength(17);
    expect(events.filter((e) => e.startsWith('candidate:'))).toHaveLength(19);
    expect(events.filter((e) => e.startsWith('compile:'))).toHaveLength(2);
    expect(events.filter((e) => e === 'checkers')).toHaveLength(1);
    expect(events.filter((e) => e === 'lsp')).toHaveLength(1);

    expect(state.files.get('PatchEquiv.lean')).toBe(buildDifferentialCorpus());
    expect(state.files.get('FuzzEquiv.lean')).toBe(
      buildFuzzDifferentialCorpus({ seed: 7, exprCases: 3, whnfCases: 3 }),
    );
    expect(state.files.get('DeepStress.lean')).toBe(buildDeepStressCorpus());
    expect(state.files.get('CertProofs.lean')).toBe(buildCertificateProofCorpus());
    expect(state.files.get('CertRejectSorry.lean')).toBe(buildTamperedAxiomCorpus());

    for (const rel of CURATED_UPSTREAM_TESTS) {
      expect(state.files.get(copyName(rel))).toBe(readFileSync(join(env.lean4Src, rel), 'utf8'));
    }

    expect(state.dualOptions).toMatchObject({
      oleanDir: join(state.workDir, 'cert-oleans'),
      moduleName: 'CertProofs',
      bootLib: '/fake/candidate-lib',
      theorems: CERT_THEOREM_NAMES,
      rejectModuleName: 'CertRejectSorry',
      rejectTheorems: REJECT_THEOREM_NAMES,
      leanchecker: '/fake/leanchecker',
      leanexport: '/fake/leanexport',
      nanoda: '/fake/nanoda',
      externalCheckerCmd: 'ext --check',
      timeoutMs: 1234,
    });

    expect(capturedLspCode).toContain('deepSimpLsp 800 = 0');
    expect(capturedLspCode).toContain('set_option maxRecDepth 8000 in');
    expect(capturedLspCode).toContain('#eval "lsp_deep_ok"');

    expect(existsSync(state.workDir)).toBe(false);
  });

  it('skipDeepStress 跳过压测与 LSP，且原生候选模式跳过 IO.Process.exit 断言', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = createSuiteEnv();
    const events: string[] = [];
    const state = {
      workDir: '',
      files: new Map<string, string>(),
      dualOptions: undefined as DualCheckerOptions | undefined,
    };
    runEquivalenceSuite(env.makeOptions({ skipDeepStress: true }), mockSuiteRunners(events, state));
    expect(events.some((event) => event.includes('DeepStress'))).toBe(false);
    expect(events.some((event) => event.includes('Exit42'))).toBe(false);
    expect(events.some((event) => event === 'lsp')).toBe(false);
    expect(events.filter((event) => event.startsWith('candidate:'))).toHaveLength(17);

    const nativeEvents: string[] = [];
    runEquivalenceSuite(
      env.makeOptions({ candidateLean: '/fake/fork/lean', lspGlue: '/fake/glue.mjs' }),
      mockSuiteRunners(nativeEvents, state, {
        lsp: () => {
          nativeEvents.push('lsp');
          return out();
        },
      }),
    );
    expect(nativeEvents).toContain('candidate:DeepStress.lean');
    expect(nativeEvents).not.toContain('candidate:Exit42.lean');
    expect(nativeEvents).toContain('lsp');
  });

  it('缺少上游回归测试文件时立即失败且不调用 runner', () => {
    const env = createSuiteEnv();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const removed = CURATED_UPSTREAM_TESTS[0] ?? '';
    rmSync(join(env.lean4Src, removed));
    const boot = vi.fn(() => out());
    const events: string[] = [];
    const state = {
      workDir: '',
      files: new Map<string, string>(),
      dualOptions: undefined as DualCheckerOptions | undefined,
    };
    expect(() =>
      runEquivalenceSuite(env.makeOptions(), mockSuiteRunners(events, state, { boot })),
    ).toThrow(`找不到上游回归测试文件: ${join(env.lean4Src, removed)}`);
    expect(boot).not.toHaveBeenCalled();
  });

  it('上游正向测试在原版 boot lean 失败时报错', () => {
    const env = createSuiteEnv();
    const events: string[] = [];
    const state = {
      workDir: '',
      files: new Map<string, string>(),
      dualOptions: undefined as DualCheckerOptions | undefined,
    };
    const candidate = vi.fn(() => out());
    let calls = 0;
    const boot = (): RunOutput => {
      calls += 1;
      return out({ status: 1, stderr: 'boot broke' });
    };
    expect(() =>
      runEquivalenceSuite(env.makeOptions(), mockSuiteRunners(events, state, { boot, candidate })),
    ).toThrow(/上游测试 .* 在原版 boot lean 就失败 \(1\): boot broke/);
    expect(calls).toBe(1);
    expect(candidate).not.toHaveBeenCalled();
  });

  it('PatchEquiv 在原版 boot lean 失败时停止执行', () => {
    silenceConsole();
    const env = createSuiteEnv();
    const events: string[] = [];
    const state = {
      workDir: '',
      files: new Map<string, string>(),
      dualOptions: undefined as DualCheckerOptions | undefined,
    };
    const defaultRunners = mockSuiteRunners(events, state);
    const baseBoot = defaultRunners.runBoot as (
      options: EquivalenceOptions,
      workDir: string,
      filePath: string,
    ) => RunOutput;
    const baseCandidate = defaultRunners.runCandidate as (
      options: EquivalenceOptions,
      workDir: string,
      relFile: string,
    ) => RunOutput;
    const candidateCalls: string[] = [];
    const runners: EquivalenceRunners = {
      ...defaultRunners,
      runBoot: (options, workDir, filePath) => {
        if (basename(filePath) === 'PatchEquiv.lean') {
          events.push('boot:PatchEquiv.lean');
          return out({ status: 1, stderr: 'diff-fail' });
        }
        return baseBoot(options, workDir, filePath);
      },
      runCandidate: (options, workDir, relFile) => {
        candidateCalls.push(relFile);
        return baseCandidate(options, workDir, relFile);
      },
    };
    expect(() => runEquivalenceSuite(env.makeOptions(), runners)).toThrow(
      /PatchEquiv.lean 在原版 boot lean 失败 \(1\): diff-fail/,
    );
    expect(candidateCalls).toEqual(CURATED_UPSTREAM_TESTS.map(copyName));
    expect(candidateCalls).not.toContain('PatchEquiv.lean');
  });

  it('FuzzEquiv 在原版 boot lean 失败时停止执行', () => {
    silenceConsole();
    const env = createSuiteEnv();
    const events: string[] = [];
    const state = {
      workDir: '',
      files: new Map<string, string>(),
      dualOptions: undefined as DualCheckerOptions | undefined,
    };
    const defaultRunners = mockSuiteRunners(events, state);
    const baseBoot = defaultRunners.runBoot as (
      options: EquivalenceOptions,
      workDir: string,
      filePath: string,
    ) => RunOutput;
    const runners: EquivalenceRunners = {
      ...defaultRunners,
      runBoot: (options, workDir, filePath) => {
        if (basename(filePath) === 'FuzzEquiv.lean') {
          events.push('boot:FuzzEquiv.lean');
          return out({ status: 1, stderr: 'fuzz-fail' });
        }
        return baseBoot(options, workDir, filePath);
      },
    };
    expect(() => runEquivalenceSuite(env.makeOptions(), runners)).toThrow(
      /FuzzEquiv.lean 在原版 boot lean 失败 \(1\): fuzz-fail/,
    );
  });

  it('DIV-001 边界在原版未按预期拒绝或候选缺少标记时失败', () => {
    silenceConsole();
    const env = createSuiteEnv();
    const divergence = buildDivergenceBoundaryCorpus();
    const makeRunners = (
      bootDiv: () => RunOutput,
      candDiv?: () => RunOutput,
    ): EquivalenceRunners => {
      const events: string[] = [];
      const state = {
        workDir: '',
        files: new Map<string, string>(),
        dualOptions: undefined as DualCheckerOptions | undefined,
      };
      const defaults = mockSuiteRunners(events, state);
      const baseBoot = defaults.runBoot as (
        options: EquivalenceOptions,
        workDir: string,
        filePath: string,
      ) => RunOutput;
      const baseCand = defaults.runCandidate as (
        options: EquivalenceOptions,
        workDir: string,
        relFile: string,
      ) => RunOutput;
      return {
        ...defaults,
        runBoot: (options, workDir, filePath) =>
          basename(filePath) === divergence.name ? bootDiv() : baseBoot(options, workDir, filePath),
        runCandidate:
          candDiv === undefined
            ? baseCand
            : (options, workDir, relFile) =>
                relFile === divergence.name ? candDiv() : baseCand(options, workDir, relFile),
      };
    };

    expect(() =>
      runEquivalenceSuite(
        env.makeOptions(),
        makeRunners(() => out({ status: 0, stdout: 'no error' })),
      ),
    ).toThrow(/原版 boot lean 未按预期触发递归深度拒绝 \(status=0\)/);

    expect(() =>
      runEquivalenceSuite(
        env.makeOptions(),
        makeRunners(() => out({ status: 1, stderr: 'unrelated failure' })),
      ),
    ).toThrow(/原版 boot lean 未按预期触发递归深度拒绝 \(status=1\)/);

    expect(() =>
      runEquivalenceSuite(
        env.makeOptions(),
        makeRunners(
          () => out({ status: 1, stderr: 'maximum recursion depth has been reached' }),
          () => out({ status: 0, stdout: 'wrong marker' }),
        ),
      ),
    ).toThrow(/候选引擎未通过专属边界用例 \(status=0\)/);
  });

  it('负向用例原版放行或候选错误放行时失败', () => {
    silenceConsole();
    const env = createSuiteEnv();
    const firstNegative = NEGATIVE_CORPUS_CASES[0]?.name ?? '';
    const makeRunners = (
      bootStatusForNeg: number,
      candStatusForNeg: number,
    ): EquivalenceRunners => {
      const events: string[] = [];
      const state = {
        workDir: '',
        files: new Map<string, string>(),
        dualOptions: undefined as DualCheckerOptions | undefined,
      };
      const defaults = mockSuiteRunners(events, state);
      const baseBoot = defaults.runBoot as (
        options: EquivalenceOptions,
        workDir: string,
        filePath: string,
      ) => RunOutput;
      const baseCand = defaults.runCandidate as (
        options: EquivalenceOptions,
        workDir: string,
        relFile: string,
      ) => RunOutput;
      return {
        ...defaults,
        runBoot: (options, workDir, filePath) =>
          basename(filePath) === firstNegative
            ? out({ status: bootStatusForNeg })
            : baseBoot(options, workDir, filePath),
        runCandidate: (options, workDir, relFile) =>
          relFile === firstNegative
            ? out({ status: candStatusForNeg })
            : baseCand(options, workDir, relFile),
      };
    };

    expect(() => runEquivalenceSuite(env.makeOptions(), makeRunners(0, 1))).toThrow(
      /反例自身在原版 boot lean 返回 0，用例无效！/,
    );
    expect(() => runEquivalenceSuite(env.makeOptions(), makeRunners(1, 0))).toThrow(
      /安全红线违背：官方原版拒绝 \(status=1\)，但候选引擎错误放行 \(status=0\)/,
    );
  });

  it('DeepStress 缺少标记、LSP 失败与产物缺失路径分别报错', () => {
    silenceConsole();
    const env = createSuiteEnv();
    const makeState = () => ({
      workDir: '',
      files: new Map<string, string>(),
      dualOptions: undefined as DualCheckerOptions | undefined,
    });

    const deepEvents: string[] = [];
    const deepDefaults = mockSuiteRunners(deepEvents, makeState());
    const deepBaseCand = deepDefaults.runCandidate as (
      options: EquivalenceOptions,
      workDir: string,
      relFile: string,
    ) => RunOutput;
    expect(() =>
      runEquivalenceSuite(env.makeOptions(), {
        ...deepDefaults,
        runCandidate: (options, workDir, relFile) =>
          relFile === 'DeepStress.lean'
            ? out({ status: 0, stdout: 'no marker' })
            : deepBaseCand(options, workDir, relFile),
      }),
    ).toThrow(/DeepStress.lean 在候选引擎失败 \(status=0\)/);

    const lspEvents: string[] = [];
    const lspDefaults = mockSuiteRunners(lspEvents, makeState(), {
      lsp: () => out({ status: 2, stderr: 'lsp bad' }),
    });
    expect(() =>
      runEquivalenceSuite(
        env.makeOptions({ skipDeepStress: true, lspGlue: '/fake/glue.mjs' }),
        lspDefaults,
      ),
    ).toThrow(/LSP --worker 深栈回归失败 \(2\):\nlsp bad/);

    const compileEvents: string[] = [];
    const state = makeState();
    const compileDefaults = mockSuiteRunners(compileEvents, state);
    expect(() =>
      runEquivalenceSuite(env.makeOptions({ leanchecker: '/fake/leanchecker' }), {
        ...compileDefaults,
        compileOlean: (_options, workDir, relFile) => {
          state.workDir = workDir;
          compileEvents.push(`compile:${relFile}`);
          return out({ status: 1, stderr: 'compile broke' });
        },
      }),
    ).toThrow(/\[layer-3b\] 候选引擎编译 CertProofs.lean 失败 \(status=1\):\ncompile broke/);
    expect(state.dualOptions).toBeUndefined();
  });
});
