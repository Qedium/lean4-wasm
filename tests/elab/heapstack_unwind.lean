/-!
Regression coverage for the `#eval` heap-frame trampoline: an exception raised in the middle of
deep interpreted recursion must unwind the explicit frame/ref-op stacks cleanly, and evaluation
must continue normally afterwards.
-/

private def deepThrowIO : Nat → IO Nat
  | 0 => throw (IO.userError "heapstack_unwind_boom")
  | n + 1 => do
    let v ← deepThrowIO n
    pure (v + 1)

private def deepSafeSum : Nat → Nat
  | 0 => 0
  | n + 1 => 1 + deepSafeSum n

def checkUnwind : IO String := do
  let caught ← try
    let _ ← deepThrowIO 300
    pure "missed"
  catch e =>
    pure e.toString
  pure s!"{caught}:{deepSafeSum 400}"

#eval checkUnwind
