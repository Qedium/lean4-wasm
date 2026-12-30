import { CliError } from '../lib/cli.ts';
import { describe, expect, it } from 'vitest';
import {
  classifyVerificationPath,
  computeVerificationPlan,
  renderPlanOutputs,
  readGitPaths,
  renderVerificationPlan,
} from './plan-verification.ts';

describe('classifyVerificationPath', () => {
  it('文档与 .claude 协作指南只触发文档层', () => {
    expect(classifyVerificationPath('README.md')).toBe('docs');
    expect(classifyVerificationPath('wasm-foundry/docs/WASM64-SPIKE.md')).toBe('docs');
    expect(classifyVerificationPath('.claude/CLAUDE.md')).toBe('docs');
    expect(classifyVerificationPath('doc/dev/bootstrap.md')).toBe('docs');
  });

  it('工具链脚本、工作流与配置归 tooling', () => {
    expect(classifyVerificationPath('wasm-foundry/scripts/ci/cross-platform-diff.ts')).toBe(
      'tooling',
    );
    expect(classifyVerificationPath('.github/workflows/ci.yml')).toBe('tooling');
    expect(classifyVerificationPath('wasm-foundry/package.json')).toBe('tooling');
    expect(classifyVerificationPath('script/update-stage0')).toBe('tooling');
  });

  it('构建参数归 engine，C++ 适配层归 runtime，核心库归 lean-core', () => {
    expect(classifyVerificationPath('src/CMakeLists.txt')).toBe('engine');
    expect(classifyVerificationPath('CMakePresets.json')).toBe('engine');
    expect(classifyVerificationPath('src/runtime/io.cpp')).toBe('runtime');
    expect(classifyVerificationPath('src/kernel/replace_fn.cpp')).toBe('runtime');
    expect(classifyVerificationPath('src/include/lean/lean.h')).toBe('runtime');
    expect(classifyVerificationPath('tests/elab/simp.lean')).toBe('runtime');
    expect(classifyVerificationPath('src/Lean/Meta/WHNF.lean')).toBe('lean-core');
    expect(classifyVerificationPath('src/Init/Prelude.lean')).toBe('lean-core');
    expect(classifyVerificationPath('stage0/src/CMakeLists.txt')).toBe('lean-core');
  });

  it('src/ 下未归类文件按扩展名判断，未知路径按工具链处理', () => {
    expect(classifyVerificationPath('src/Some/New.lean')).toBe('lean-core');
    expect(classifyVerificationPath('src/Some/gadget.hpp')).toBe('runtime');
    expect(classifyVerificationPath('misc/notes.txt')).toBe('tooling');
    expect(classifyVerificationPath('./src\\runtime\\io.cpp')).toBe('runtime');
  });
});

describe('computeVerificationPlan', () => {
  it('文档改动跳过所有重型门禁', () => {
    const plan = computeVerificationPlan([
      'README.md',
      'wasm-foundry/docs/DIVERGENCES.md',
      '.claude/CLAUDE.md',
    ]);
    expect(plan.layer).toBe('docs');
    expect(plan.static).toBe(true);
    expect(plan.unitTests).toBe(false);
    expect(plan.wasm64Build).toBe(false);
    expect(plan.nativeElab).toBe(false);
    expect(plan.crossDiffSuites).toEqual([]);
  });

  it('工具链改动跑单测与 wasm64 冒烟，但不跑原生全量回归', () => {
    const plan = computeVerificationPlan(['wasm-foundry/scripts/pack-lean-lib.ts']);
    expect(plan.layer).toBe('tooling');
    expect(plan.unitTests).toBe(true);
    expect(plan.wasm64Build).toBe(true);
    expect(plan.wasm64Deep).toBe(false);
    expect(plan.nativeElab).toBe(false);
    expect(plan.nativeDiff).toBe(false);
  });

  it('只改 workflow / 包元数据 / 单测或离线治理脚本时跑单测但不重编 wasm 产物', () => {
    const workflow = computeVerificationPlan(['.github/workflows/spike-wasm64.yml']);
    expect(workflow.layer).toBe('tooling');
    expect(workflow.unitTests).toBe(true);
    expect(workflow.wasm64Build).toBe(false);

    const pkg = computeVerificationPlan(['wasm-foundry/package.json']);
    expect(pkg.wasm64Build).toBe(false);

    const ciGov = computeVerificationPlan([
      'wasm-foundry/scripts/verify-narrative.ts',
      'wasm-foundry/scripts/ci/ci-router.ts',
      'wasm-foundry/scripts/ci/ci-router.test.ts',
      'wasm-foundry/scripts/sync-runtime-manifest.ts',
      'wasm-foundry/scripts/upload-assets.ts',
      'wasm-foundry/scripts/ci/wasm32-build-std.sh',
      'wasm-foundry/scripts/ci/wasm64-publish-r2.sh',
    ]);
    expect(ciGov.layer).toBe('tooling');
    expect(ciGov.unitTests).toBe(true);
    expect(ciGov.wasm64Build).toBe(false);
    expect(ciGov.nativeDiff).toBe(false);
    expect(ciGov.abiDiff).toBe(false);

    expect(computeVerificationPlan(['wasm-foundry/scripts/patch-wasm64.sh']).wasm64Build).toBe(
      true,
    );
    expect(
      computeVerificationPlan(['wasm-foundry/scripts/ci/wasm64-init-lsp.sh']).wasm64Build,
    ).toBe(true);
  });

  it('跨端语料改动只重跑 Chrome suite，不重建原生 Stage 1', () => {
    const plan = computeVerificationPlan(['wasm-foundry/scripts/lib/cross-diff-corpus.ts']);
    expect(plan.layer).toBe('tooling');
    expect(plan.nativeElab).toBe(false);
    expect(plan.nativeDiff).toBe(false);
    expect(plan.wasm64Build).toBe(true);
    expect(plan.crossDiffSuites).toEqual(['init', 'extended']);
  });

  it('跨端差分运行器自身改动重跑 init + extended suite，单测改动不触发 suite', () => {
    const plan = computeVerificationPlan(['wasm-foundry/scripts/ci/cross-platform-diff.ts']);
    expect(plan.layer).toBe('tooling');
    expect(plan.nativeElab).toBe(false);
    expect(plan.nativeDiff).toBe(false);
    expect(plan.wasm64Build).toBe(true);
    expect(plan.crossDiffSuites).toEqual(['init', 'extended']);

    const unitTest = computeVerificationPlan([
      'wasm-foundry/scripts/ci/cross-platform-diff.test.ts',
    ]);
    expect(unitTest.wasm64Build).toBe(false);
    expect(unitTest.crossDiffSuites).toEqual([]);
  });

  it('原生差分 / 双检验器脚本改动保留原生差分，但不跑跨端 suite', () => {
    const plan = computeVerificationPlan(['wasm-foundry/scripts/lib/differential-fuzz.ts']);
    expect(plan.layer).toBe('tooling');
    expect(plan.nativeElab).toBe(false);
    expect(plan.nativeDiff).toBe(true);
    expect(plan.crossDiffSuites).toEqual([]);
  });

  it('ABI Diff 脚本自身改动只保留 ABI 门禁，不重跑全量回归与跨端差分', () => {
    const plan = computeVerificationPlan(['wasm-foundry/scripts/ci/check-abi-diff.ts']);
    expect(plan.abiDiff).toBe(true);
    expect(plan.nativeElab).toBe(false);
    expect(plan.nativeDiff).toBe(false);
    expect(plan.crossDiffSuites).toEqual([]);
  });

  it('运行时 C++ 改动触发 ABI Diff、原生回归与 init 跨端差分，但不升级 deep', () => {
    const plan = computeVerificationPlan(['src/kernel/replace_fn.cpp']);
    expect(plan.layer).toBe('runtime');
    expect(plan.abiDiff).toBe(true);
    expect(plan.nativeElab).toBe(true);
    expect(plan.nativeDiff).toBe(true);
    expect(plan.wasm64Deep).toBe(false);
    expect(plan.crossDiffSuites).toEqual(['init']);
  });

  it('核心库改动升级 deep 并跑全部跨端 suite', () => {
    const plan = computeVerificationPlan(['src/Lean/Meta/WHNF.lean']);
    expect(plan.layer).toBe('lean-core');
    expect(plan.wasm64Deep).toBe(true);
    expect(plan.crossDiffSuites).toEqual(['init', 'extended', 'mathlib']);
    expect(plan.nativeElab).toBe(true);
  });

  it('只改构建参数时只跑 wasm64 冒烟', () => {
    const plan = computeVerificationPlan(['src/CMakeLists.txt']);
    expect(plan.layer).toBe('engine');
    expect(plan.wasm64Build).toBe(true);
    expect(plan.nativeElab).toBe(false);
    expect(plan.abiDiff).toBe(false);
  });

  it('混合改动取最高层，且 C/C++ 门禁只由手写 C++ 触发', () => {
    expect(computeVerificationPlan(['README.md', 'src/Init/Prelude.lean']).layer).toBe('lean-core');
    expect(computeVerificationPlan(['README.md', 'src/runtime/io.cpp']).layer).toBe('runtime');

    expect(computeVerificationPlan(['src/runtime/io.cpp']).cppGate).toBe(false);
    expect(computeVerificationPlan(['wasm-foundry/scripts/depth-probe/run.ts']).cppGate).toBe(
      false,
    );
    expect(
      computeVerificationPlan(['wasm-foundry/scripts/depth-probe/yield-rec.cpp']).cppGate,
    ).toBe(true);
    expect(computeVerificationPlan(['src/runtime/io.cpp']).cppSanitizer).toBe(true);
    expect(
      computeVerificationPlan(['wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts']).cppSanitizer,
    ).toBe(true);
    expect(computeVerificationPlan(['AGENTS.md']).layer).toBe('docs');
    expect(computeVerificationPlan(['.trae/hooks.json']).layer).toBe('tooling');
  });

  it('空改动与 --assume-all 走两个明确端点', () => {
    const empty = computeVerificationPlan([]);
    expect(empty.layer).toBe('docs');
    expect(empty.static).toBe(true);
    expect(empty.unitTests).toBe(false);

    const all = computeVerificationPlan([], { assumeAll: true });
    expect(all.layer).toBe('lean-core');
    expect(all.wasm64Deep).toBe(true);
    expect(all.crossDiffSuites).toEqual(['init', 'extended', 'mathlib']);
  });
});

describe('renderVerificationPlan / renderPlanOutputs', () => {
  it('Markdown 摘要列出每个门禁动作', () => {
    const md = renderVerificationPlan(computeVerificationPlan(['src/runtime/io.cpp']));
    expect(md).toContain('验证分层计划');
    expect(md).toContain('**runtime**');
    expect(md).toContain('| 原生全量回归 | 运行 |');
    expect(md).toContain('| wasm64 deep | 跳过 |');
    expect(md).toContain('init');
  });

  it('GITHUB_OUTPUT 键值稳定且布尔为 true/false', () => {
    const out = renderPlanOutputs(computeVerificationPlan(['src/Lean/Meta/WHNF.lean']));
    expect(out).toContain('layer=lean-core\n');
    expect(out).toContain('cpp_sanitizer=true\n');
    expect(out).toContain('native_elab=true\n');
    expect(out).toContain('wasm64_deep=true\n');
    expect(out).toContain('cross_diff_suites=init,extended,mathlib\n');

    const docs = renderPlanOutputs(computeVerificationPlan(['README.md']));
    expect(docs).toContain('unit_tests=false\n');
    expect(docs).toContain('cross_diff_suites=\n');
  });

  it('readGitPaths 拒绝空 --base、选项前缀、范围符与控制字符', () => {
    for (const badBase of ['', '--output=/tmp/evil', '-R', 'a..b', 'main branch', 'main\0HEAD']) {
      expect(() => readGitPaths(process.cwd(), badBase)).toThrow(CliError);
    }
  });
});
