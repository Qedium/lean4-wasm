/-!
Regression coverage for the `#eval` heap-frame trampoline: mutually recursive tail calls must
reuse one heap frame regardless of depth, while deep non-tail calls grow the explicit frame stack
instead of the C++/wasm call stack.
-/

mutual
  private def mutEven : Nat → Bool
    | 0 => true
    | n + 1 => mutOdd n

  private def mutOdd : Nat → Bool
    | 0 => false
    | n + 1 => mutEven n
end

private def deepNonTail : Nat → Nat
  | 0 => 0
  | n + 1 => 1 + deepNonTail n

#eval s!"mutual={mutEven 20000}:{mutOdd 20000}"
#eval deepNonTail 6000
