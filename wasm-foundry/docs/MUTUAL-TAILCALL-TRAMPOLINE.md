<h3>简体中文 | <a href="MUTUAL-TAILCALL-TRAMPOLINE.en.md">English</a></h3>

# 解释器互递归尾调用：显式栈改造方案

- 状态：已实施（`exp/ir-interpreter-heapstack`）
- 关联失败：跨端差分语料 `rec_mutual_10k`
- 当前处理：`src/library/ir_interpreter.cpp` 已改为堆上显式 `eval_frame` 帧栈 + 迭代 trampoline，并把第 4 节的尾调用帧复用（含延迟 `Inc`/`Dec`）落地；跨端差分新增 `rec_mutual_5k` 作为长期护栏，原 `rec_mutual_1k` 保留为小样本回归。
- 主改文件：`src/library/ir_interpreter.cpp`
- 目标平台：wasm64（Emscripten，worker 线程栈约 32 MB）与 wasm32（共用同一实现）

## 1. 问题与证据

`rec_mutual_10k` 在官方原生 Lean 上正常返回 `true/false`，在 Chrome wasm64 里抛出：

```
RangeError: Maximum call stack size exceeded
```

本地用跨端差分复测后的边界：

| 互递归深度 | native | wasm64 worker |
| --- | --- | --- |
| 100 / 500 / 1000 | 通过 | 通过 |
| 2000 / 5000 / 8000 / 10000 | 通过 | 栈溢出 |

同样深度的**自尾递归** `rec_tailcall_50k`（50000 层）却可以通过，说明不是“wasm 不能深递归”，而是互递归走了另一条执行路径。

## 2. 现状：解释器已经有半套显式栈

`ir_interpreter.cpp` 的求值器本来就把状态放在堆上的显式容器里：

- `m_arg_stack`：IR 变量槽；
- `m_jp_stack`：join point；
- `m_call_stack`：调用帧元数据。

`eval_body` 是一个 `while (true)` 状态机，且对**自尾递归**有专门的快路径（`fn_body_kind::VDecl` 分支）：

```cpp
// 现有实现（简化）
if (expr_tag(e) == expr_kind::FAp && expr_fap_fun(e) == get_frame().m_fn &&
    fn_body_tag(cont) == fn_body_kind::Ret && ...) {
  // 把新参数拷到参数槽，b = b0，继续同一个循环
}
```

问题在于互递归命中不了这个条件。用官方 Lean 4.36.0 dump 出的 IR：

```lean
-- 互递归 cdEven / cdOdd
def cdEven ... :=
  ...
  let x_5 : tobj := Nat.sub x_1 x_4;
  let x_6 : u8 := cdOdd x_5;   -- 目标函数不是当前函数
  dec x_5;                     -- 调用之后还有尾随 dec
  ret x_6

-- 自尾递归 sumAcc
def sumAcc ... :=
  ...
  let x_9 : tobj := sumAcc x_6 x_8;
  ret x_9                      -- 没有尾随 dec，直接命中快路径
```

两个差异导致互递归落入 `eval_expr` → `call()` → `eval_decl_body()` 的 **C++ 递归**：

1. 被调用者不是当前函数；
2. 调用与 `ret` 之间夹着 `dec`（释放借用参数的最后一个所有者），不满足“紧跟 Ret”的条件。

每层递归消耗真实 native 栈；wasm64 worker 栈约 32 MB，因此约 1000–2000 层即耗尽。自尾递归因为复用了同一个 `eval_body` 循环，栈是常数。

## 3. 目标与非目标

目标：

- 让互递归的**尾调用**不再消耗 C++/wasm 调用栈；
- 保留现有解释器的显式栈设计，不引入新的平台相关栈配置；
- 不改变非尾调用、join point、异常与引用计数语义；
- 用最少改动让 `rec_mutual_10k`（以及更深，如 100000 层）在 wasm64 上通过。

非目标：

- 不解决**非尾**深递归的栈消耗（那需要更通用的 CPS/continuation 改造，见第 8 节）；
- 不改链接期 `DEFAULT_PTHREAD_STACK_SIZE`，不靠放大线程栈掩盖问题；
- 不改语料深度来绕开（`rec_mutual_10k` 应保持原样）。

## 4. 方案：在 `eval_body` 内做尾调用 trampoline

核心思路：把自尾递归快路径推广到“**尾调用任意解释器函数**”，并把调用与 `ret` 之间的引用计数操作延迟到整条尾调用链返回时执行。

### 4.1 匹配条件（保守，只接管可证明安全的形态）

在 `fn_body_kind::VDecl` 分支命中以下全部条件时，走 trampoline：

1. `e` 是 `expr_kind::FAp`，目标是**解释执行**的声明（`lookup_symbol(fn).m_native.m_addr == nullptr`）；
2. 从 `cont` 开始向后扫描，只允许出现 `Dec` / `Inc` 这类纯引用计数节点；
3. 扫描终点必须是 `Ret(r)`，且 `r` 就是当前 `VDecl` 变量（结果原样返回）；
4. 中间没有 `JDecl` / `Jmp` / `Case` / `Set` 等带控制流或副作用的节点。

任一条件不满足，继续走原来的 `call()` 递归路径，行为完全不变。

### 4.2 帧复用

命中后不再 `push_frame` + 递归：

1. 在当前帧里先求值全部实参（此时旧局部变量仍有效）；
2. 把实参拷贝到新函数的参数槽；
3. 将 `get_frame().m_fn` 换成被调用函数，调整 `m_arg_stack` / `m_jp_stack` 到新函数的 `decl_max_var` / `decl_max_jp`；
4. `b = decl_fun_body(callee)`，继续外层 `while (true)`；
5. 每轮继续调用 `check_system()`，保持心跳/中断语义。

由于复用同一个 `eval_body` 循环和同一个 `m_call_stack` 槽位，整条尾调用链的 C++ 栈深度为常数。

### 4.3 延迟引用计数清理

`dec x_5` 在原语义里发生在被调用者返回之后。trampoline 不能提前执行它，否则会释放仍被借用参数引用的对象。

做法：在 `eval_body` 内部维护一个**局部**的显式清理栈（`std::vector`，存储在堆上）：

```cpp
struct PendingRefOp {
  object * obj;      // 已求值的对象指针，保证生命周期
  unsigned count;    // dec/inc 的数量
  bool inc;          // true = inc, false = dec
};
std::vector<PendingRefOp> pending;
```

- 切换帧之前，把 `cont` 链上的 `Dec` / `Inc` 逐个求值成对象指针并压入 `pending`；
- 在最终 `Ret` 返回结果前，按 **LIFO**（最内层先）顺序执行 `pending`，对应自然展开顺序；
- `pending` 的生命周期只覆盖本次 `eval_body` 调用，不污染全局状态。

这样对象会晚一点释放（直到整条尾调用链返回），但不会提前释放，语义安全；额外内存是每个待释放对象的指针，规模与递归深度线性，属于“显式栈”开销。

### 4.4 伪代码

```cpp
value eval_body(fn_body const & b0) {
  std::vector<PendingRefOp> pending;
  std::reference_wrapper<fn_body const> b(b0);
  while (true) {
    switch (fn_body_tag(b)) {
      case fn_body_kind::VDecl: {
        expr const & e = fn_body_vdecl_expr(b);
        fn_body const & cont = fn_body_vdecl_cont(b);
        if (auto tc = match_tail_call(e, cont, fn_body_vdecl_var(b))) {
          // 1) 求值实参（旧帧仍有效）
          // 2) 记录 cont 链上的 Dec/Inc 到 pending
          // 3) 切换当前帧到 tc->fn，拷贝参数槽
          // 4) b = decl_fun_body(tc->decl); check_system(); continue;
        }
        // 原路径...
      }
      case fn_body_kind::Ret: {
        value r = eval_arg(fn_body_ret_arg(b));
        run_pending_ref_ops(pending);   // LIFO
        return r;
      }
      // 其余分支不变
    }
  }
}
```

`run_pending_ref_ops` 要放在返回值被复制/保持之后再执行，避免把结果对象本身 dec 掉（匹配条件里 `Ret` 的变量就是结果，通常不在 pending 中；实现时再加断言）。

### 4.5 回退与开关

- 任何不满足 4.1 条件的形状，原样走 `call()`；
- 建议加一个环境变量开关（如 `LEAN_INTERPRETER_NO_MUTUAL_TC=1`）用于线上 bisect 和回滚；
- 保留现有自尾递归快路径，trampoline 只是它的泛化。

## 5. 正确性要点

- **所有权**：pending 里存的是对象指针，必须在切换帧前求值并保持引用计数不变；不能在切换帧时顺手 `resize` 掉仍被 pending 引用的对象。
- **join point**：`m_jp_bp` 复用当前帧基准即可，但匹配条件已排除 `JDecl`/`Jmp`，避免跨函数复用 jp 槽。
- **异常/中断**：`check_system()` 每轮执行；`stack_space_exception` 的 catch 位置不变。
- **常量缓存/符号缓存**：只影响调用解析，trampoline 复用 `lookup_symbol`，不加新缓存。
- **debug trace**：`g_interpreter_call` / `g_interpreter_step` 的缩进依赖 `m_call_stack.size()`；trampoline 不再增长这个栈，trace 会少一层缩进，需要接受或额外维护逻辑深度。
- **native 与 stub 闭包**：`PAp`/`Ap`（闭包调用）不走此路径，仍由运行时 `apply_n` 处理。

## 6. 验证计划

1. **原生语义**：用官方 4.36.0 引导包构建一份原生 Lean，添加临时探针：
   ```lean
   #eval cdEven 100000
   #eval cdOdd 100001
   ```
   确认结果、内存与引用计数无异常；同时跑 `tests/` 中与解释器相关的回归。
2. **wasm64 跨端**：CI 的 `smoke` 跨端差分应让 `rec_mutual_10k` 通过；可临时把深度探针扩到 100000，确认 C++ 栈不再随深度增长。
3. **性能**：对比 `rec_tailcall_50k`、`rec_mutual_10k` 的 Chrome 耗时，确认 trampoline 没有明显回退。
4. **回归**：`rec_non_tail_1k`、`rec_simp_depth_600`、`rec_max_rec_depth_reject`、错误诊断组全部仍通过。

## 7. 风险与回滚

- 主要风险是引用计数生命周期写错，导致 use-after-free 或泄漏。缓解：保守匹配、pending 只做纯 refcount 操作、加调试断言、提供环境变量开关。
- 改动只影响解释执行的尾调用，编译产物与 native 代码生成不变。
- 需要在 CI 重编 wasm 才能最终验证；原生构建只能先验证语义与回归。

## 8. 备选方案与取舍

| 方案 | 优点 | 不采用的原因 |
| --- | --- | --- |
| 用例改成堆上显式工作栈 | 本地立刻可验证，改动最小 | 不再覆盖深互递归，削弱该用例的意图 |
| 调大 `DEFAULT_PTHREAD_STACK_SIZE` | 不动解释器 | 需重编 wasm；内存开销随 pthread pool 线性放大；更深仍会溢出 |
| 仅加大 harness 的 `LEAN_STACK_SIZE_KB` | 零源码改动 | 已实测无效（Emscripten 下 per-thread stack 设置不生效） |
| 完整 CPS / continuation 改造 | 可解决任意深非尾递归 | 改动面大、风险高，先解决尾调用这一具体问题 |

## 9. 落地步骤

1. 在 `src/library/ir_interpreter.cpp` 增加 `match_tail_call` 与 `PendingRefOp`，扩展 `eval_body`；
2. 加环境变量开关与调试断言；
3. 原生构建 + 探针 + 回归测试；
4. CI 重编 wasm，跑 `rec_mutual_10k` 与全量 init 跨端差分；
5. 可选：把 `rec_mutual_10k` 的深度提升或新增更深用例，作为 trampoline 的长期护栏。
