/-!
Regression coverage for the `#eval` heap-frame trampoline: shared objects (`RC > 1`) must stay
alive across deep non-tail interpreted recursion and repeated constant loads, while exclusive
(`RC == 1`) constructor reuse plus deferred tail-call ref ops must not double-free.
-/

private def sharedList : List Nat := List.range 512

private def sharedSum : Nat → List Nat → Nat
  | 0, xs => xs.length
  | n + 1, xs => 1 + sharedSum n xs

private inductive MemTree where
  | leaf : Nat → MemTree
  | node : MemTree → MemTree → MemTree

private def buildSkew : Nat → MemTree
  | 0 => .leaf 1
  | n + 1 => .node (.leaf (n + 1)) (buildSkew n)

private def bumpTree : MemTree → MemTree
  | .leaf k => .leaf (k + 1)
  | .node l r => .node (bumpTree l) (bumpTree r)

private def sumTree : MemTree → Nat
  | .leaf k => k
  | .node l r => sumTree l + sumTree r

#eval s!"shared={sharedSum 700 sharedList}:{sharedSum 700 sharedList}:{sharedList.length}"
#eval s!"reuse={sumTree (bumpTree (buildSkew 300))}"
