/**
 * 官方原生 `lean` vs Chrome `wasm64` 跨端差分一致性语料与规范化比较器（Issue #83 第二项）：
 *
 * 覆盖 34 组代表性样本：
 * - `core-proof`（10）：运行时身份（githash/version）、GMP 大整数、64 位平台字长、归纳证明、
 *   omega/decide、宇宙多态 Fin、Int 欧几里得除法、UInt 回绕、BitVec、Unicode 字符串；
 * - `recursion-stack`（7）：5 万层尾调用（-mtail-call）、simp 显式续延栈、WHNF let 链、
 *   DAG 共享 replace、超限拒绝、互递归、非尾结构递归；
 * - `memory-alloc`（5）：20 万元素数组、Std.HashMap、512KB 倍增字符串、3.2 万节点二叉树、排序；
 * - `multi-file`（4）：辅助模块 import、Std+Lean JSON 解析、缺失模块拒绝、菱形依赖；
 * - `error-diagnostic`（5）：类型不匹配、rfl 失败、未知标识符、未闭合目标、宇宙层级冲突；
 * - `mathlib-tactic`（3）：Mathlib.Order.Basic、Nat.Prime、Tactic.Ring。
 */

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

export const CROSS_DIFF_CORPUS: readonly CrossDiffCase[] = [
  // === core-proof (10) ===
  {
    id: 'init_runtime_identity',
    suite: 'init',
    category: 'core-proof',
    description: '运行时身份：官方 githash 与版本号在双端必须一致',
    fileName: 'CdRuntimeIdentity.lean',
    code: [
      'import Init',
      '',
      // githash 由 -DLEAN_GITHASH_OVERRIDE 锁定；版本三元组来自同一份 CMake 配置。
      // 这两者漂移意味着 wasm 产物不再对应官方 ABI 基线。
      '#eval Lean.githash',
      '#eval s!"{Lean.version.major}.{Lean.version.minor}.{Lean.version.patch}"',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['4.36'],
  },
  {
    id: 'init_gmp_pow2_100',
    suite: 'init',
    category: 'core-proof',
    description: 'GMP 任意精度大整数计算与内核 rfl 等价',
    fileName: 'CdGmpPow.lean',
    code: [
      'import Init',
      '',
      '#eval (2 ^ 100 : Nat)',
      'example : (2 ^ 100 : Nat) = 1267650600228229401496703205376 := rfl',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['1267650600228229401496703205376'],
  },
  {
    id: 'init_platform_64bit',
    suite: 'init',
    category: 'core-proof',
    description: '64 位平台字长一致为 64',
    fileName: 'CdPlatformBits.lean',
    code: [
      'import Init',
      '',
      // `System.Platform.numBits` 由 opaque extern 提供，不能靠 `rfl` 在两端同时证明。
      '#eval System.Platform.numBits',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['64'],
  },
  {
    id: 'init_inductive_nat_comm',
    suite: 'init',
    category: 'core-proof',
    description: '自然数归纳证明结合律与交换律',
    fileName: 'CdNatInd.lean',
    code: [
      'import Init',
      '',
      'theorem cd_add_comm (a b : Nat) : a + b = b + a := Nat.add_comm a b',
      'theorem cd_mul_distrib (a b c : Nat) : (a + b) * c = a * c + b * c := Nat.add_mul a b c',
      '#eval (List.range 10).foldl (· + ·) 0',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['45'],
  },
  {
    id: 'init_omega_decide',
    suite: 'init',
    category: 'core-proof',
    description: 'omega 与 decide 判定过程',
    fileName: 'CdOmegaDecide.lean',
    code: [
      'import Init',
      '',
      'example (x y : Nat) (h1 : 2 * x + y = 10) (h2 : x ≥ 3) : y ≤ 4 := by omega',
      'example : (∀ n ∈ [2, 4, 6, 8], n % 2 = 0) := by decide',
      '#eval IO.println "omega_ok"',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['omega_ok'],
  },
  {
    id: 'init_universe_poly_fin',
    suite: 'init',
    category: 'core-proof',
    description: '宇宙多态与依赖类型 Fin 求和证明',
    fileName: 'CdPolyFin.lean',
    code: [
      'import Init',
      '',
      'universe u',
      'def wrapId {α : Type u} (x : α) : List α := [x]',
      'example : (wrapId (42 : Nat)).length = 1 := rfl',
      'example (i : Fin 5) : i.val < 5 := i.isLt',
      '#eval (wrapId 7).head!',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['7'],
  },
  {
    id: 'init_int_division',
    suite: 'init',
    category: 'core-proof',
    description: 'Int 欧几里得除法 / 取模在双端逐行一致（含负数）',
    fileName: 'CdIntDivision.lean',
    code: [
      'import Init',
      '',
      '#eval (7 : Int) / (-2)',
      '#eval (7 : Int) % (-2)',
      '#eval (-7 : Int) / 2',
      '#eval (-7 : Int) % 2',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['-3'],
  },
  {
    id: 'init_uint_wrap',
    suite: 'init',
    category: 'core-proof',
    description: '固定宽度无符号整数回绕与移位（UInt8/32/64）',
    fileName: 'CdUintWrap.lean',
    code: [
      'import Init',
      '',
      '#eval (UInt8.ofNat 255 + 1)',
      '#eval (UInt32.ofNat 4294967295 + 1)',
      '#eval (UInt64.ofNat 18446744073709551615 + 1)',
      '#eval ((18446744073709551615 : UInt64) >>> 32)',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['4294967295'],
  },
  {
    id: 'init_bitvec_ops',
    suite: 'init',
    category: 'core-proof',
    description: 'BitVec 位运算、截断与移位在双端一致',
    fileName: 'CdBitVecOps.lean',
    code: [
      'import Init.Data.BitVec',
      '',
      '#eval (0xF0 : BitVec 8) &&& 0x0F',
      '#eval ((0x0F : BitVec 8) <<< 4)',
      '#eval (BitVec.ofNat 8 300)',
      '#eval (BitVec.ofNat 8 300).toNat',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['44'],
  },
  {
    id: 'init_unicode_string',
    suite: 'init',
    category: 'core-proof',
    description: 'UTF-8 码点计数与字节长度（含多字节字符）',
    fileName: 'CdUnicodeString.lean',
    code: [
      'import Init',
      '',
      '#eval "héllo🌍".length',
      '#eval "héllo🌍".utf8ByteSize',
      '#eval "héllo🌍".toList.length',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['10'],
  },

  // === recursion-stack (7) ===
  {
    id: 'rec_tailcall_50k',
    suite: 'init',
    category: 'recursion-stack',
    description: '50,000 层尾递归求值（验证 -mtail-call / Worker 栈）',
    fileName: 'CdTail50k.lean',
    code: [
      'import Init',
      '',
      'def sumAcc (n acc : Nat) : Nat :=',
      '  match n with',
      '  | 0 => acc',
      '  | k + 1 => sumAcc k (acc + k + 1)',
      '',
      '#eval sumAcc 50000 0',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['1250025000'],
  },
  {
    id: 'rec_simp_depth_600',
    suite: 'init',
    category: 'recursion-stack',
    description: '深层 simpLoopStep 显式续延栈归约（N=600）',
    fileName: 'CdSimp600.lean',
    code: [
      'import Init',
      '',
      'def stepDown : Nat → Nat',
      '  | 0 => 0',
      '  | n + 1 => stepDown n',
      '',
      'set_option maxRecDepth 4000 in',
      'example : stepDown 600 = 0 := by simp [stepDown]',
      '#eval stepDown 600',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['0'],
  },
  {
    id: 'rec_whnf_let_chain',
    suite: 'init',
    category: 'recursion-stack',
    description: '嵌套 let/zeta WHNF 归约一致性',
    fileName: 'CdWhnfLet.lean',
    code: [
      'import Init',
      '',
      'def nestedLet : Nat :=',
      '  let a := 1; let b := a + 2; let c := b + 3; let d := c + 4',
      '  let e := d + 5; let f := e + 6; let g := f + 7; let h := g + 8',
      '  h',
      '',
      'example : nestedLet = 36 := rfl',
      '#eval nestedLet',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['36'],
  },
  {
    id: 'rec_replace_shared_dag',
    suite: 'extended',
    category: 'recursion-stack',
    description: 'Expr.replace 共享 DAG 子树与层级实例化（验证 replace_fn.cpp）',
    fileName: 'CdReplaceDag.lean',
    code: [
      'import Lean',
      '',
      'open Lean in',
      '#eval show IO Unit from do',
      '  let zero := Expr.const ``Nat.zero []',
      '  let succZero := Expr.app (.const ``Nat.succ []) zero',
      '  let shared := Expr.app succZero succZero',
      '  let noop := shared.replace fun _ => none',
      '  let inst := (Expr.sort (.succ (.param `u))).instantiateLevelParams [`u] [.one]',
      '  IO.println s!"dag_ok={shared == noop && inst.isSort}"',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['dag_ok=true'],
  },
  {
    id: 'rec_max_rec_depth_reject',
    suite: 'init',
    category: 'recursion-stack',
    description: '线性 simp 重写链必须由 cfg.maxSteps 双端一致截断（DIV-001 资源边界）',
    fileName: 'CdRecDepthFail.lean',
    code: [
      'import Init',
      '',
      'def stepRec : Nat → Nat',
      '  | 0 => 0',
      '  | n + 1 => stepRec n',
      '',
      // 软 Fork 的 simpLoopStep 不再逐层递增 recDepth（DIV-001），
      // 这里验证两端的最终防线都是 cfg.maxSteps，而不是靠栈溢出/挂起截断。
      'example : stepRec 100 = 0 := by',
      '  simp (config := { maxSteps := 20 }) [stepRec]',
      '',
    ].join('\n'),
    expectOk: false,
    expectErrorCategory: 'max-steps',
  },
  {
    id: 'rec_mutual_10k',
    suite: 'init',
    category: 'recursion-stack',
    description: '互递归 even/odd 编译产物（_mutual 辅助函数）双端一致',
    fileName: 'CdMutual.lean',
    code: [
      'import Init',
      '',
      'mutual',
      '  def cdEven : Nat → Bool',
      '    | 0 => true',
      '    | n + 1 => cdOdd n',
      '  def cdOdd : Nat → Bool',
      '    | 0 => false',
      '    | n + 1 => cdEven n',
      'end',
      '',
      '#eval cdEven 10000',
      '#eval cdOdd 10000',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['true', 'false'],
  },
  // TEMP-EXPERIMENT-START
  ...([100, 200, 500, 1000, 1050, 1100, 1150, 1200, 1500, 1800, 2000, 3000, 5000, 10000, 20000, 50000] as const).map((n) => ({
    id: `tmp_mutual_${n}`,
    suite: 'init' as const,
    category: 'recursion-stack' as const,
    description: `实验: 互递归 ${n}`,
    fileName: `ExpMutual${n}.lean`,
    code: [
      'import Init',
      '',
      'mutual',
      '  def cdEven : Nat → Bool',
      '    | 0 => true',
      '    | n + 1 => cdOdd n',
      '  def cdOdd : Nat → Bool',
      '    | 0 => false',
      '    | n + 1 => cdEven n',
      'end',
      '',
      `#eval cdEven ${n}`,
      `#eval cdOdd ${n}`,
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['true', 'false'],
  })),
  ...([10000, 100000, 1000000] as const).map((n) => ({
    id: `tmp_loop_${n}`,
    suite: 'init' as const,
    category: 'recursion-stack' as const,
    description: `实验: 显式循环 ${n}`,
    fileName: `ExpLoop${n}.lean`,
    code: [
      'import Init',
      '',
      'def parityLoop (n : Nat) : Bool := Id.run do',
      '  let mut b := true',
      '  for _ in List.range n do',
      '    b := !b',
      '  return b',
      '',
      `#eval parityLoop ${n}`,
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['true'],
  })),
  ...([10000, 100000] as const).map((n) => ({
    id: `tmp_array_${n}`,
    suite: 'init' as const,
    category: 'recursion-stack' as const,
    description: `实验: 显式 Array 工作栈 ${n}`,
    fileName: `ExpArray${n}.lean`,
    code: [
      'import Init',
      '',
      'def parityArray (n : Nat) : Bool := Id.run do',
      '  let mut stack : Array Nat := #[]',
      '  for _ in List.range n do',
      '    stack := stack.push 0',
      '  let mut even := true',
      '  while stack.size > 0 do',
      '    stack := stack.pop',
      '    even := !even',
      '  return even',
      '',
      `#eval parityArray ${n}`,
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['true'],
  })),
  ...([100000, 1000000, 5000000] as const).map((n) => ({
    id: `tmp_selftail_${n}`,
    suite: 'init' as const,
    category: 'recursion-stack' as const,
    description: `实验: 自尾递归 ${n}`,
    fileName: `ExpSelfTail${n}.lean`,
    code: [
      'import Init',
      '',
      'def parityTail (n : Nat) (acc : Bool) : Bool :=',
      '  match n with',
      '  | 0 => acc',
      '  | k + 1 => parityTail k (!acc)',
      '',
      `#eval parityTail ${n} true`,
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['true'],
  })),
  // TEMP-EXPERIMENT-END
  {
    id: 'rec_non_tail_1k',
    suite: 'init',
    category: 'recursion-stack',
    description: '非尾结构递归 1,000 层（普通原生栈帧）双端一致',
    fileName: 'CdNonTail.lean',
    code: [
      'import Init',
      '',
      'def cdSumDown : Nat → Nat',
      '  | 0 => 0',
      '  | n + 1 => (n + 1) + cdSumDown n',
      '',
      '#eval cdSumDown 1000',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['500500'],
  },

  // === memory-alloc (5) ===
  {
    id: 'mem_array_fold_200k',
    suite: 'init',
    category: 'memory-alloc',
    description: '200,000 元素 Array 分配与折叠求和',
    fileName: 'CdArray200k.lean',
    code: ['import Init', '', '#eval (Array.range 200000).foldl (· + ·) 0', ''].join('\n'),
    expectOk: true,
    expectOutputs: ['19999900000'],
  },
  {
    id: 'mem_hashmap_10k',
    suite: 'extended',
    category: 'memory-alloc',
    description: 'Std.HashMap 10,000 键值插入与回查校验',
    fileName: 'CdHashMap10k.lean',
    code: [
      'import Std.Data.HashMap',
      '',
      '#eval show IO Unit from do',
      '  let mut m : Std.HashMap Nat Nat := {}',
      '  for i in [0:10000] do',
      '    m := m.insert i i',
      '  let mut sum := 0',
      '  for i in [0:10000] do',
      '    sum := sum + (m.getD i 0)',
      '  IO.println s!"hashmap_sum={sum}"',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['hashmap_sum=49995000'],
  },
  {
    id: 'mem_string_512k',
    suite: 'init',
    category: 'memory-alloc',
    description: '倍增构造 512 KiB 字符串与长度验证',
    fileName: 'CdString512k.lean',
    code: [
      'import Init',
      '',
      'def dupStr (s : String) : Nat → String',
      '  | 0 => s',
      '  | n + 1 => dupStr (s ++ s) n',
      '',
      '#eval (dupStr "ab" 18).length',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['524288'],
  },
  {
    id: 'mem_binary_tree_32k',
    suite: 'init',
    category: 'memory-alloc',
    description: '深度 15 满二叉树构造与节点计数（32,767 节点）',
    fileName: 'CdTree32k.lean',
    code: [
      'import Init',
      '',
      'inductive BTree where',
      '  | leaf : BTree',
      '  | node : BTree → BTree → BTree',
      '',
      'def mkTree : Nat → BTree',
      '  | 0 => .leaf',
      '  | n + 1 => let sub := mkTree n; .node sub sub',
      '',
      'def countNodes : BTree → Nat',
      '  | .leaf => 1',
      '  | .node l r => 1 + countNodes l + countNodes r',
      '',
      '#eval countNodes (mkTree 14)',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['32767'],
  },
  {
    id: 'mem_sort_200',
    suite: 'init',
    category: 'memory-alloc',
    description: 'List.mergeSort / Array.qsort 稳定性与顺序双端一致',
    fileName: 'CdSort200.lean',
    code: [
      'import Init',
      '',
      '#eval ((List.range 200).reverse.mergeSort (· ≤ ·)) == List.range 200',
      '#eval ((Array.range 200).reverse.qsort (· < ·)) == (Array.range 200)',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['true'],
  },

  // === multi-file (4) ===
  {
    id: 'multifile_import_helper',
    suite: 'init',
    category: 'multi-file',
    description: '跨文件预编译 .olean 导入与定理引用',
    fileName: 'CdMultiImport.lean',
    helperModules: {
      'CrossDiffHelper.lean': [
        'import Init',
        '',
        'namespace CrossDiffHelper',
        'def magic : Nat := 42',
        'theorem magic_eq : magic = 42 := rfl',
        'end CrossDiffHelper',
        '',
      ].join('\n'),
    },
    code: [
      'import CrossDiffHelper',
      '',
      'example : CrossDiffHelper.magic = 42 := CrossDiffHelper.magic_eq',
      '#eval CrossDiffHelper.magic',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['42'],
  },
  {
    id: 'multifile_std_lean_json',
    suite: 'extended',
    category: 'multi-file',
    description: '多模块交叉 import（Std.Data.HashMap + Lean.Data.Json）',
    fileName: 'CdStdLeanJson.lean',
    code: [
      'import Std.Data.HashMap',
      'import Lean.Data.Json',
      '',
      '#eval show IO Unit from do',
      '  match Lean.Json.parse "{\\"k\\":7}" with',
      '  | .ok j => IO.println j.compress',
      '  | .error e => IO.println e',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['{"k":7}'],
  },
  {
    id: 'multifile_missing_import_reject',
    suite: 'init',
    category: 'multi-file',
    description: '导入不存在模块必须在两端报缺失模块错误',
    fileName: 'CdMissingImport.lean',
    code: ['import NonExistent.CrossDiff.GhostModule', '', 'example : True := trivial', ''].join(
      '\n',
    ),
    expectOk: false,
    expectErrorCategory: 'unknown-module',
  },
  {
    id: 'multifile_diamond',
    suite: 'init',
    category: 'multi-file',
    description: '菱形依赖（Base ← Left/Right ← Main）的 .olean 装载与引用一致',
    fileName: 'CdDiamondMain.lean',
    helperModules: {
      'CrossDiffDiamondBase.lean': [
        'import Init',
        '',
        'namespace CrossDiffDiamond',
        'def base : Nat := 7',
        'theorem base_eq : base = 7 := rfl',
        'end CrossDiffDiamond',
        '',
      ].join('\n'),
      'CrossDiffDiamondLeft.lean': [
        'import Init',
        'import CrossDiffDiamondBase',
        '',
        'namespace CrossDiffDiamond',
        'def left : Nat := base + 1',
        'end CrossDiffDiamond',
        '',
      ].join('\n'),
      'CrossDiffDiamondRight.lean': [
        'import Init',
        'import CrossDiffDiamondBase',
        '',
        'namespace CrossDiffDiamond',
        'def right : Nat := base + 2',
        'end CrossDiffDiamond',
        '',
      ].join('\n'),
    },
    code: [
      'import Init',
      'import CrossDiffDiamondLeft',
      'import CrossDiffDiamondRight',
      '',
      '#eval CrossDiffDiamond.left + CrossDiffDiamond.right',
      '',
    ].join('\n'),
    expectOk: true,
    expectExactStdout: true,
    expectOutputs: ['17'],
  },

  // === error-diagnostic (5) ===
  {
    id: 'err_type_mismatch',
    suite: 'init',
    category: 'error-diagnostic',
    description: '基础类型不匹配诊断类别一致性',
    fileName: 'CdErrMismatch.lean',
    code: ['import Init', '', 'example : (1 : Nat) = "abc" := rfl', ''].join('\n'),
    expectOk: false,
    expectErrorCategory: 'type-mismatch',
    expectErrorLine: 3,
  },
  {
    id: 'err_rfl_false_eq',
    suite: 'init',
    category: 'error-diagnostic',
    description: '1 + 1 = 3 := rfl 非定义相等报错一致性',
    fileName: 'CdErrRflFalse.lean',
    code: ['import Init', '', 'example : 1 + 1 = 3 := rfl', ''].join('\n'),
    expectOk: false,
    expectErrorCategory: 'type-mismatch',
  },
  {
    id: 'err_unknown_identifier',
    suite: 'init',
    category: 'error-diagnostic',
    description: '未声明标识符诊断类别一致性',
    fileName: 'CdErrUnknownId.lean',
    // 关掉 autoImplicit，避免未知标识符被当作隐式变量而得到与预期无关的诊断。
    code: [
      'import Init',
      '',
      'set_option autoImplicit false in',
      '#check totallyUnknownCrossDiffSymbol',
      '',
    ].join('\n'),
    expectOk: false,
    expectErrorCategory: 'unknown-identifier',
  },
  {
    id: 'err_unsolved_goals',
    suite: 'init',
    category: 'error-diagnostic',
    description: '未闭合策略目标（unsolved goals）诊断一致性',
    fileName: 'CdErrUnsolvedGoals.lean',
    code: ['import Init', '', 'example (p q : Prop) : p → q := by intro _', ''].join('\n'),
    expectOk: false,
    expectErrorCategory: 'unsolved-goals',
  },
  {
    id: 'err_universe_mismatch',
    suite: 'init',
    category: 'error-diagnostic',
    description: '宇宙多态层级冲突诊断一致性',
    fileName: 'CdErrUniverse.lean',
    code: [
      'import Init',
      '',
      'universe u v',
      'example (α : Type u) (β : Type v) : α = β := rfl',
      '',
    ].join('\n'),
    expectOk: false,
    expectErrorCategory: 'type-mismatch',
  },

  // === mathlib-tactic (3) ===
  {
    id: 'mathlib_order_preorder',
    suite: 'mathlib',
    category: 'mathlib-tactic',
    description: 'Mathlib.Order.Basic Preorder 传递性证明',
    fileName: 'CdMathlibOrder.lean',
    code: [
      'import Mathlib.Order.Basic',
      '',
      'example {α : Type} [Preorder α] {a b c : α} (h1 : a ≤ b) (h2 : b ≤ c) : a ≤ c := le_trans h1 h2',
      '#eval IO.println "mathlib_order_ok"',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['mathlib_order_ok'],
  },
  {
    id: 'mathlib_nat_prime',
    suite: 'mathlib',
    category: 'mathlib-tactic',
    description: 'Mathlib.Data.Nat.Prime.Basic 素数定理调用',
    fileName: 'CdMathlibPrime.lean',
    code: [
      'import Mathlib.Data.Nat.Prime.Basic',
      '',
      'example : Nat.Prime 2 := Nat.prime_two',
      '#eval IO.println "mathlib_prime_ok"',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['mathlib_prime_ok'],
  },
  {
    id: 'mathlib_ring_tactic',
    suite: 'mathlib',
    category: 'mathlib-tactic',
    description: 'Mathlib.Tactic.Ring 代数展开策略证明',
    fileName: 'CdMathlibRing.lean',
    code: [
      'import Mathlib.Tactic.Ring',
      '',
      'example (a b : Nat) : (a + b) * (a + b) = a * a + 2 * a * b + b * b := by ring',
      '#eval IO.println "mathlib_ring_ok"',
      '',
    ].join('\n'),
    expectOk: true,
    expectOutputs: ['mathlib_ring_ok'],
  },
];

/** `extended` 表示 Init + Std/Lean 两个梯次，供没有 Mathlib 产物的缓存构建使用。 */
export type CrossDiffSelection = 'init' | 'extended' | 'all';

export const selectCrossDiffCases = (
  suite: CrossDiffSelection,
  filterIds?: readonly string[],
): readonly CrossDiffCase[] => {
  const bySuite =
    suite === 'all'
      ? CROSS_DIFF_CORPUS
      : suite === 'extended'
        ? CROSS_DIFF_CORPUS.filter((entry) => entry.suite !== 'mathlib')
        : CROSS_DIFF_CORPUS.filter((entry) => entry.suite === 'init');
  if (!filterIds || filterIds.length === 0) return bySuite;
  const want = new Set(filterIds);
  const selected = bySuite.filter((entry) => want.has(entry.id));
  if (selected.length !== want.size) {
    const missing = [...want].filter((id) => !selected.some((item) => item.id === id));
    throw new Error(`未找到指定的跨端差分用例: ${missing.join(', ')}`);
  }
  return selected;
};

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
