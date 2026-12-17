// 行为一致性门禁 v2（5 层防线 + 双独立数学检验器）：
// - 第 1 层（Curated 子集；全量由 native-consistency-gate.yml CTest 执行）：官方 tests/elab 与 tests/elab_fail 差分
// - 第 2 层：固定随机种子 Expr DAG + WHNF.Config 差分 Fuzzing（native 300 组 / wasm64 48 组）
// - 第 3 层：反向报错拒绝集（Negative Corpus，严格禁止候选端放行）+ 双独立检验器（C++ leanchecker + Rust nanoda_bin）
// - 第 4 层：由 scripts/ci/check-abi-diff.ts 独立执行 C 导出符号表 ABI Diff
// - 第 5 层：显式有意差异登记簿 DIV-001 专属边界验证（DivergenceSimpRecDepth.lean）
// - 平台压测：wasm64 CLI 与 LSP --worker 深栈（N=800..2000）与退出码回归
import { runCli } from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import { parseEquivalenceOptions } from './lib/patch-equivalence-options.ts';
import { runEquivalenceSuite } from './lib/patch-equivalence-runner.ts';

export * from './lib/patch-equivalence-options.ts';
export * from './lib/patch-equivalence-corpus.ts';
export * from './lib/patch-equivalence-runner.ts';

const main = (): void => {
  const options = parseEquivalenceOptions(process.argv.slice(2));
  runEquivalenceSuite(options);
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
