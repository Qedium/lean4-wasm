/-
Copyright (c) 2025 Lean FRO, LLC. All rights reserved.
Released under Apache 2.0 license as described in the file LICENSE.
Authors: Sebastian Graf
-/

module

prelude
public import Lean.Meta.InferType
import Lean.Meta.DecLevel
import Init.Omega

public section

namespace Lean.Meta

/--
Given types `tᵢ`, return the balanced binary product tree type over `t₁, t₂, …, tₙ`,
splitting at `mid = lo + (hi - lo) / 2` for `hi - lo ≥ 2`.
For `n = 0`, return `PUnit` with the given level + 1.
-/
def mkProdN (ts : Array Expr) (u : Level /- used as `Type u` -/) : MetaM Expr := do
  if ts.isEmpty then
    return mkConst ``PUnit [mkLevelSucc u]
  else
    return (← go 0 ts.size).1
where
  go (lo hi : Nat) : MetaM (Expr × Level) := do
    if hi - lo ≤ 1 then
      let ty := ts[lo]!
      return (ty, ← getDecLevel ty)
    else
      let mid := lo + (hi - lo) / 2
      let (lTy, lu) ← go lo mid
      let (rTy, ru) ← go mid hi
      return (mkApp2 (mkConst ``Prod [lu, ru]) lTy rTy, (mkLevelMax lu ru).normalize)
  termination_by hi - lo

/--
Given expressions `eᵢ`, return the balanced binary product tree `(e₁, e₂, …, eₙ)` and its type,
splitting at `mid = lo + (hi - lo) / 2` for `hi - lo ≥ 2`.
For `n = 0`, return `PUnit.unit` with the given level + 1.
-/
def mkProdMkN (es : Array Expr) (u : Level /- used as `Type u` -/) : MetaM (Expr × Expr) := do
  if es.isEmpty then
    return (mkConst ``PUnit.unit [mkLevelSucc u], mkConst ``PUnit [mkLevelSucc u])
  else
    let (e, ty, _) ← go 0 es.size
    return (e, ty)
where
  go (lo hi : Nat) : MetaM (Expr × Expr × Level) := do
    if hi - lo ≤ 1 then
      let e := es[lo]!
      let ty ← inferType e
      return (e, ty, ← getDecLevel ty)
    else
      let mid := lo + (hi - lo) / 2
      let (l, lTy, lu) ← go lo mid
      let (r, rTy, ru) ← go mid hi
      let tuple := mkApp4 (mkConst ``Prod.mk [lu, ru]) lTy rTy l r
      let tupleTy := mkApp2 (mkConst ``Prod [lu, ru]) lTy rTy
      return (tuple, tupleTy, (mkLevelMax lu ru).normalize)
  termination_by hi - lo

/-- Given a product `(e₁, e₂)` of type `t₁ × t₂`, return `(e₁, t₁, e₂, t₂)`. -/
def getProdFields (tuple tupleTy : Expr) : MetaM (Expr × Expr × Expr × Expr) := do
  let tupleTy ← instantiateMVarsIfMVarApp tupleTy
  let_expr c@Prod fstTy sndTy := tupleTy
    | throwError "Internal error: Expected Prod, got {tuple} of type {tupleTy}"
  let fst := mkApp3 (mkConst ``Prod.fst c.constLevels!) fstTy sndTy tuple
  let snd := mkApp3 (mkConst ``Prod.snd c.constLevels!) fstTy sndTy tuple
  return (fst, fstTy, snd, sndTy)
