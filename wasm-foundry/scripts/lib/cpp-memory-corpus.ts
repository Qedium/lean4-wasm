/**
 * C++ 显式栈与引用计数（ASan / UBSan / LSan）回归测试语料与诊断解析器：
 * - 专门覆盖共享对象 (`RC > 1`)、独占尾调用复用 (`RC == 1`)、深栈异常展开 (`unwind_guard`)、
 *   心跳上限中断 (`maxHeartbeats`)、内核后序替换 (`replace_fn.cpp`) 与反复执行内存稳定性；
 * - 提供弱模型友好的 Sanitizer 报错自解释修复提示与 Wasm 线性内存斜率评估纯函数。
 */

export type CppMemoryCategory =
  | 'rc-shared'
  | 'rc-exclusive'
  | 'unwind-throw'
  | 'unwind-heartbeat'
  | 'kernel-replace'
  | 'memory-stability';

export interface CppMemoryCase {
  readonly id: string;
  readonly category: CppMemoryCategory;
  readonly description: string;
  readonly fileName: string;
  readonly code: string;
  readonly expectOk: boolean;
  readonly expectStdoutContains?: readonly string[];
  readonly expectStderrPattern?: RegExp;
}

export interface SanitizerFinding {
  readonly tool: 'ASan' | 'LSan' | 'UBSan';
  readonly kind: string;
  readonly excerpt: string;
  readonly hint: string;
}

export interface MemoryStabilityReport {
  readonly ok: boolean;
  readonly baselineBytes: number;
  readonly peakBytes: number;
  readonly finalBytes: number;
  readonly growthPct: number;
  readonly reason?: string;
}

export const CPP_MEMORY_CORPUS: readonly CppMemoryCase[] = [
  {
    id: 'rc_shared_deep_eval',
    category: 'rc-shared',
    description: '共享对象 (RC > 1) 在非尾递归深栈求值期间保持完整且无 double-dec / UAF',
    fileName: 'SanRcShared.lean',
    code: [
      'import Init',
      '',
      'private def sharedSum : Nat → List Nat → Nat',
      '  | 0, xs => xs.length',
      '  | n + 1, xs => 1 + sharedSum n xs',
      '',
      'private def sharedList : List Nat := List.range 1600',
      '',
      '#eval s!"shared={sharedSum 1800 sharedList}:{sharedSum 1800 sharedList}:{sharedList.length}"',
      '',
    ].join('\n'),
    expectOk: true,
    expectStdoutContains: ['shared=3400:3400:1600'],
  },
  {
    id: 'rc_exclusive_tail_reuse',
    category: 'rc-exclusive',
    description: '独占对象 (RC == 1) 构造复用与延迟 ref-ops 队列深递归零 double-free',
    fileName: 'SanRcExclusive.lean',
    code: [
      'import Init',
      '',
      'private inductive MemTree where',
      '  | leaf : Nat → MemTree',
      '  | node : MemTree → MemTree → MemTree',
      '',
      'private def buildSkew : Nat → MemTree',
      '  | 0 => .leaf 1',
      '  | n + 1 => .node (.leaf (n + 1)) (buildSkew n)',
      '',
      'private def bumpTree : MemTree → MemTree',
      '  | .leaf k => .leaf (k + 1)',
      '  | .node l r => .node (bumpTree l) (bumpTree r)',
      '',
      'private def sumTree : MemTree → Nat',
      '  | .leaf k => k',
      '  | .node l r => sumTree l + sumTree r',
      '',
      '#eval s!"reuse={sumTree (bumpTree (buildSkew 1800))}"',
      '',
    ].join('\n'),
    expectOk: true,
    expectStdoutContains: ['reuse=1622702'],
  },
  {
    id: 'unwind_deep_throw',
    category: 'unwind-throw',
    description:
      '深递归中途抛出 IO 异常，确认显式栈与延迟队列被 unwind_guard 干净回滚且后续求值正常',
    fileName: 'SanUnwindThrow.lean',
    code: [
      'import Init',
      '',
      'private def deepThrowIO : Nat → IO Nat',
      '  | 0 => throw (IO.userError "unwind_probe_boom")',
      '  | n + 1 => do',
      '    let v ← deepThrowIO n',
      '    pure (v + 1)',
      '',
      'private def deepSafeSum : Nat → Nat',
      '  | 0 => 0',
      '  | n + 1 => 1 + deepSafeSum n',
      '',
      'def checkUnwind : IO String := do',
      '  let caught ← try',
      '    let _ ← deepThrowIO 1400',
      '    pure "missed"',
      '  catch e =>',
      '    pure e.toString',
      '  pure s!"{caught}:{deepSafeSum 1500}"',
      '',
      '#eval checkUnwind',
      '',
    ].join('\n'),
    expectOk: true,
    expectStdoutContains: ['unwind_probe_boom:1500'],
  },
  {
    id: 'unwind_heartbeat_abort',
    category: 'unwind-heartbeat',
    description: 'maxHeartbeats 超限时受控报错中止，Sanitizer 下零内存泄漏与栈破坏',
    fileName: 'SanHeartbeatAbort.lean',
    code: [
      'import Init',
      '',
      'private def spinNat : Nat → Nat',
      '  | 0 => 0',
      '  | n + 1 => spinNat n',
      '',
      'set_option maxHeartbeats 1 in',
      'theorem heartbeat_must_abort : spinNat 400 = 0 := by',
      '  simp [spinNat]',
      '',
    ].join('\n'),
    expectOk: false,
    expectStderrPattern: /deterministic|heartbeat|maximum/i,
  },
  {
    id: 'kernel_replace_dag_shared',
    category: 'kernel-replace',
    description: '高共享深 DAG 表达式实例化，覆盖 kernel/replace_fn.cpp 显式后序工作栈',
    fileName: 'SanKernelReplace.lean',
    code: [
      'import Init',
      '',
      'private def nestAdd (n : Nat) : Nat :=',
      '  Nat.rec (motive := fun _ => Nat) 0 (fun _ acc => acc + acc - acc + 1) n',
      '',
      '#eval s!"dag={nestAdd 600}"',
      'theorem dag_check : ∀ x : Nat, x + 0 = x := fun x => Nat.add_zero x',
      '',
    ].join('\n'),
    expectOk: true,
    expectStdoutContains: ['dag=600'],
  },
  {
    id: 'repeated_deep_eval_loop',
    category: 'memory-stability',
    description: '单进程连续执行 8 轮深递归构造与求值，检查 LSan 零累积泄漏',
    fileName: 'SanRepeatedLoop.lean',
    code: [
      'import Init',
      '',
      'private def foldDeep : Nat → Nat',
      '  | 0 => 0',
      '  | n + 1 => 1 + foldDeep n',
      '',
      '#eval List.map foldDeep [1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900]',
      '',
    ].join('\n'),
    expectOk: true,
    expectStdoutContains: ['[1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900]'],
  },
];

const SANITIZER_MATCHERS: readonly {
  readonly tool: SanitizerFinding['tool'];
  readonly pattern: RegExp;
  readonly kind: string;
  readonly hint: string;
}[] = [
  {
    tool: 'ASan',
    pattern: /AddressSanitizer:\s*([^\r\n]+)/i,
    kind: 'AddressSanitizer',
    hint: '检查显式栈 Frame 是否跨 vector::push_back/emplace_back 持有引用或裸指针（改用 size_t 索引），以及 try_tail_reuse / scalar tag 判定前是否误调 lean_dec。',
  },
  {
    tool: 'LSan',
    pattern: /(?:LeakSanitizer:\s*detected memory leaks|Direct leak of[^\r\n]+)/i,
    kind: 'LeakSanitizer',
    hint: '检查异常展开或提前 return 路径是否漏掉 unwind_guard / RAII 所有权释放，以及延迟 ref-ops 队列是否完整回滚。',
  },
  {
    tool: 'UBSan',
    pattern: /runtime error:\s*([^\r\n]+)/i,
    kind: 'UndefinedBehaviorSanitizer',
    hint: '检查有符号整数溢出、空指针解引用、未初始化变量或越界移位。',
  },
];

/** 从 ASan / UBSan / LSan 原始输出中抽取结构化缺陷与面向 Agent 的自解释修复建议。 */
export const parseSanitizerFindings = (stderr: string): SanitizerFinding[] => {
  const findings: SanitizerFinding[] = [];
  for (const matcher of SANITIZER_MATCHERS) {
    const match = matcher.pattern.exec(stderr);
    if (!match) continue;
    const excerpt = (match[1] ?? match[0]).trim().slice(0, 220);
    findings.push({
      tool: matcher.tool,
      kind: matcher.kind,
      excerpt,
      hint: matcher.hint,
    });
  }
  return findings;
};

/** 评估 Wasm / 原生堆在多轮连续执行后的线性增长斜率是否稳定（默认允许 <= 15% 波动）。 */
export const evaluateWasmMemoryStability = (
  samplesBytes: readonly number[],
  maxGrowthPct = 15,
): MemoryStabilityReport => {
  if (samplesBytes.length === 0) {
    return {
      ok: false,
      baselineBytes: 0,
      peakBytes: 0,
      finalBytes: 0,
      growthPct: 0,
      reason: '未采集到内存水位样本',
    };
  }
  // 取第 2 个样本（如有）作为热身基线，避免首次分配噪声掩盖后续持续泄漏。
  const baselineIndex = samplesBytes.length >= 3 ? 1 : 0;
  const baselineBytes = samplesBytes[baselineIndex] ?? 0;
  const peakBytes = Math.max(...samplesBytes);
  const finalBytes = samplesBytes[samplesBytes.length - 1] ?? 0;
  if (baselineBytes <= 0) {
    return {
      ok: false,
      baselineBytes,
      peakBytes,
      finalBytes,
      growthPct: 0,
      reason: `基线内存字节数异常（${baselineBytes}）`,
    };
  }
  const growthPct = Number((((finalBytes - baselineBytes) / baselineBytes) * 100).toFixed(2));
  if (growthPct > maxGrowthPct) {
    return {
      ok: false,
      baselineBytes,
      peakBytes,
      finalBytes,
      growthPct,
      reason: `连续执行后堆水位持续抬升 ${growthPct}%（基线 ${baselineBytes} -> 末轮 ${finalBytes}，阈值 <= ${maxGrowthPct}%）`,
    };
  }
  return { ok: true, baselineBytes, peakBytes, finalBytes, growthPct };
};
