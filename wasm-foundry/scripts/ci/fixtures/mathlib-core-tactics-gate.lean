import Mathlib.Basic.Real.Basic
import Mathlib.Tactic.FieldSimp
import Mathlib.Tactic.Linarith
import Mathlib.Tactic.NormNum
import Mathlib.Tactic.Positivity
import Mathlib.Tactic.Ring
import Aesop

-- mathlib-core-tactics 解包挂载后的真实 Lean 4.36.0 战术门禁。
-- 每个 example 都必须零诊断通过；任何 import 缺失或 .olean.private 丢失都会在这里报错。
-- v4.36.0 把 Mathlib.Data.Real.Basic 标记为 deprecated，闭包里已包含推荐的
-- Mathlib.Basic.Real.Basic；门禁用新名字，避免把告警误判成失败。

example (a b : Int) : (a + b) ^ 2 = a ^ 2 + 2 * a * b + b ^ 2 := by ring

example (x y : Int) (h : x < y) : x ≤ y := by linarith
example (x y : Int) (h : x ^ 2 + y ^ 2 = 0) : x = 0 := by
  nlinarith [sq_nonneg x, sq_nonneg y]

example : (12345 : Nat) % 7 = 4 := by norm_num

example (n : Nat) : 0 < n ^ 2 + 1 := by positivity

example (a : Rat) (h : a ≠ 0) : a / a = 1 := by field_simp

example (P Q : Prop) (h : P ∧ Q) : Q := by aesop

-- 实数域 + linarith：与首页默认演示同型，验证 Mathlib.Data.Real.Basic 真的可编译。
example (x y : ℝ) (h : x < y) : x ≤ y := by linarith
