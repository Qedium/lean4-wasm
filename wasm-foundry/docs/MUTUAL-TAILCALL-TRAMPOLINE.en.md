<h3><a href="MUTUAL-TAILCALL-TRAMPOLINE.md">简体中文</a> | English</h3>

# Interpreter mutual-tail-call: explicit-stack redesign

- Status: implemented (`exp/ir-interpreter-heapstack`)
- Related failure: cross-diff corpus case `rec_mutual_10k`
- Current handling: `src/library/ir_interpreter.cpp` now uses an explicit heap `eval_frame` stack plus an iterative trampoline and implements the tail-call frame reuse from section 4 (including deferred `Inc`/`Dec`); the cross-diff corpus adds `rec_mutual_5k` as a long-term guard and keeps `rec_mutual_1k` as a small regression sample.
- Main file: `src/library/ir_interpreter.cpp`
- Target: wasm64 (Emscripten, ~32 MB worker thread stack) and wasm32 (shared implementation)

## 1. Problem and evidence

`rec_mutual_10k` returns `true/false` on official native Lean but throws in Chrome wasm64:

```
RangeError: Maximum call stack size exceeded
```

Locally reproduced cross-diff boundary:

| Mutual recursion depth | native | wasm64 worker |
| --- | --- | --- |
| 100 / 500 / 1000 | pass | pass |
| 2000 / 5000 / 8000 / 10000 | pass | stack overflow |

The self-tail-recursive `rec_tailcall_50k` (50000 deep) passes, so wasm can recurse deeply; mutual recursion simply takes a different path.

## 2. Current state: the interpreter already has half an explicit stack

The evaluator in `ir_interpreter.cpp` keeps its state in heap-allocated explicit containers:

- `m_arg_stack`: IR variable slots;
- `m_jp_stack`: join points;
- `m_call_stack`: call-frame metadata.

`eval_body` is a `while (true)` state machine with a dedicated fast path for **self tail recursion** (in the `fn_body_kind::VDecl` branch):

```cpp
// current implementation (simplified)
if (expr_tag(e) == expr_kind::FAp && expr_fap_fun(e) == get_frame().m_fn &&
    fn_body_tag(cont) == fn_body_kind::Ret && ...) {
  // copy new args into parameter slots, b = b0, continue the same loop
}
```

Mutual recursion does not match it. IR dumped with official Lean 4.36.0:

```lean
-- mutual cdEven / cdOdd
def cdEven ... :=
  ...
  let x_5 : tobj := Nat.sub x_1 x_4;
  let x_6 : u8 := cdOdd x_5;   -- callee is not the current function
  dec x_5;                     -- trailing dec after the call
  ret x_6

-- self tail recursion sumAcc
def sumAcc ... :=
  ...
  let x_9 : tobj := sumAcc x_6 x_8;
  ret x_9                      -- no trailing dec, hits the fast path
```

Two differences push mutual recursion into `eval_expr` → `call()` → `eval_decl_body()` **C++ recursion**:

1. the callee differs from the current function;
2. a `dec` (releasing the borrowed argument's last owner) sits between the call and `ret`, so the "immediately followed by Ret" condition fails.

Each recursion level consumes a real native stack frame; the wasm64 worker has ~32 MB, exhausted at roughly 1000–2000 levels. Self tail recursion reuses the single `eval_body` loop and stays constant.

## 3. Goals and non-goals

Goals:

- make mutual **tail** calls consume no C++/wasm call stack;
- keep the interpreter's explicit-stack design, without new platform-specific stack settings;
- preserve non-tail calls, join points, exceptions, and reference counting;
- make `rec_mutual_10k` (and deeper, e.g. 100000) pass on wasm64 with minimal change.

Non-goals:

- do not fix **non-tail** deep recursion (that needs a general CPS/continuation redesign, see section 8);
- do not enlarge `DEFAULT_PTHREAD_STACK_SIZE` to mask the problem;
- do not weaken the corpus case.

## 4. Design: a tail-call trampoline inside `eval_body`

Generalize the self-tail fast path to "**tail call any interpreted function**", and defer the reference-count operations between the call and `ret` until the whole tail-call chain returns.

### 4.1 Match conditions (conservative)

In the `fn_body_kind::VDecl` branch, take the trampoline only when all hold:

1. `e` is `expr_kind::FAp` targeting an **interpreted** declaration (`lookup_symbol(fn).m_native.m_addr == nullptr`);
2. scanning `cont` forward, only `Dec` / `Inc` (pure refcount) nodes are allowed;
3. the scan ends at `Ret(r)`, and `r` is exactly the current `VDecl` variable;
4. no `JDecl` / `Jmp` / `Case` / `Set` or other control-flow/side-effect nodes in between.

Otherwise fall back to the existing `call()` recursion, with identical behavior.

### 4.2 Frame reuse

Once matched, do not `push_frame` + recurse:

1. evaluate all arguments while the old frame is still valid;
2. copy them into the callee's parameter slots;
3. replace `get_frame().m_fn` with the callee, resize `m_arg_stack` / `m_jp_stack` to the callee's `decl_max_var` / `decl_max_jp`;
4. set `b = decl_fun_body(callee)` and continue the outer `while (true)`;
5. call `check_system()` each iteration to keep heartbeats/interrupts working.

Because the same `eval_body` loop and the same `m_call_stack` slot are reused, the C++ stack depth of the whole chain is constant.

### 4.3 Deferred reference-count cleanup

`dec x_5` happens after the callee returns. The trampoline must not run it early, or it would free an object still borrowed by the callee.

Keep a **local** explicit cleanup stack (a heap-allocated `std::vector`) inside `eval_body`:

```cpp
struct PendingRefOp {
  object * obj;      // evaluated object pointer, kept alive
  unsigned count;    // number of dec/inc operations
  bool inc;          // true = inc, false = dec
};
std::vector<PendingRefOp> pending;
```

- before switching frames, evaluate each `Dec` / `Inc` in the `cont` chain to an object pointer and push it;
- before the final `Ret` returns, execute `pending` in **LIFO** order (innermost first), matching natural unwinding;
- `pending` is local to this `eval_body` invocation and never leaks into global state.

Objects are therefore freed later (when the whole chain returns), never earlier, which is safe; the extra memory is one pointer per pending op, linear in depth, i.e. the explicit-stack cost.

### 4.4 Pseudocode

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
          // 1) evaluate args (old frame still valid)
          // 2) record Dec/Inc in cont into pending
          // 3) switch the current frame to tc->fn, copy parameter slots
          // 4) b = decl_fun_body(tc->decl); check_system(); continue;
        }
        // original path...
      }
      case fn_body_kind::Ret: {
        value r = eval_arg(fn_body_ret_arg(b));
        run_pending_ref_ops(pending);   // LIFO
        return r;
      }
      // other branches unchanged
    }
  }
}
```

`run_pending_ref_ops` must run after the result value is copied/retained, so it never decrements the result itself; add an assertion since the matched `Ret` variable is the result and normally not in `pending`.

### 4.5 Fallback and switch

- any shape not matching 4.1 keeps the `call()` path;
- add an environment switch (e.g. `LEAN_INTERPRETER_NO_MUTUAL_TC=1`) for bisecting and rollback;
- keep the existing self-tail fast path; the trampoline only generalizes it.

## 5. Correctness notes

- **Ownership**: `pending` stores object pointers; evaluate them before switching frames and keep refcounts unchanged. Do not `resize` away objects still referenced by `pending`.
- **Join points**: reusing `m_jp_bp` is fine, but the matcher excludes `JDecl`/`Jmp` to avoid reusing jp slots across functions.
- **Exceptions/interrupts**: `check_system()` runs every iteration; the `stack_space_exception` catch site is unchanged.
- **Caches**: no new cache; the trampoline reuses `lookup_symbol`.
- **Debug tracing**: `g_interpreter_call` / `g_interpreter_step` indentation depends on `m_call_stack.size()`; the trampoline no longer grows it, so traces lose one level. Accept it or maintain a separate logical depth.
- **Native/stub closures**: `PAp`/`Ap` (closure calls) stay on the runtime `apply_n` path.

## 6. Verification plan

1. **Native semantics**: build native Lean with the official 4.36.0 bootstrap and add probes:
   ```lean
   #eval cdEven 100000
   #eval cdOdd 100001
   ```
   Check results, memory, and refcounts; run existing interpreter-related regressions.
2. **wasm64 cross-diff**: the CI `smoke` cross-diff must pass `rec_mutual_10k`; temporarily raise the probe depth to 100000 to confirm the C++ stack no longer grows with depth.
3. **Performance**: compare Chrome timings for `rec_tailcall_50k` and `rec_mutual_10k` to catch regressions.
4. **Regression**: `rec_non_tail_1k`, `rec_simp_depth_600`, `rec_max_rec_depth_reject`, and the error-diagnostic groups must still pass.

## 7. Risks and rollback

- Main risk: getting refcount lifetimes wrong (use-after-free or leaks). Mitigate with the conservative matcher, pure-refcount pending ops, assertions, and the environment switch.
- Only interpreted tail calls are affected; code generation and native output are unchanged.
- Final validation needs a wasm rebuild in CI; a native build only verifies semantics and regressions.

## 8. Alternatives and trade-offs

| Option | Pros | Why not |
| --- | --- | --- |
| Rewrite the case with an explicit heap work stack | Verifiable locally, smallest change | Stops covering deep mutual recursion |
| Raise `DEFAULT_PTHREAD_STACK_SIZE` | No interpreter change | Needs a wasm rebuild; memory grows with the pthread pool; still overflows at greater depth |
| Only raise harness `LEAN_STACK_SIZE_KB` | No source change | Measured ineffective (per-thread stack settings do not take effect under Emscripten) |
| Full CPS/continuation redesign | Handles arbitrarily deep non-tail recursion | Large, risky; solve the tail-call case first |

## 9. Implementation steps

1. add `match_tail_call` and `PendingRefOp`, extend `eval_body` in `src/library/ir_interpreter.cpp`;
2. add the environment switch and debug assertions;
3. native build + probes + regression suite;
4. rebuild wasm in CI, run `rec_mutual_10k` and the full init cross-diff;
5. optionally raise the depth of `rec_mutual_10k` or add a deeper case as a long-term guard for the trampoline.
