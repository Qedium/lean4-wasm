<h3>简体中文 | <a href="WASM-ENGINE-OPTIMIZATION.en.md">English</a></h3>

# 三端 Wasm 编译器优化指南（V8 / Firefox / Safari）

> 本文所有数据均来自 `Qedium/lean4-wasm` 真实产物（提交 `933bcfde82`，Emscripten 6.0.0 / Clang 23）通过 [wasm-engine-audit.ts](../scripts/ci/wasm-engine-audit.ts) 与 [turbofan-func-ab.ts](../scripts/ci/turbofan-func-ab.ts) 实测得出，避免凭直觉调参。

## 1. 三端浏览器编译器“脾气”速查

| 引擎 / 浏览器 | 分层架构 | 核心编译与性能悬崖 | 对应的优化守则 |
| :--- | :--- | :--- | :--- |
| **V8**（Chrome / Edge） | Liftoff（单遍基线）→ TurboFan（优化） | 大函数/高 `try` 密度导致 TurboFan 寄存器溢出（`whnf_core` 实测 `440 B` 栈帧、`463` stores + `1,895` loads、`70.5 KB` x64）；Memory64 开启 trap handler 时免软件边界比较，关闭时退化为显式 `cmp` | 外提冷分支与 `buffer<expr>`、压平 `try` 嵌套、保持 `-mtail-call`；优先用 `turbofan-func-ab.ts` 做单函数 x64 验证 |
| **SpiderMonkey**（Firefox） | Baseline → IonMonkey（优化） | 超大 CFG / 数万基本块会触发 Ion 寄存器分配器的高耗时悬崖；Memory64 在难以依赖全量 guard page 时退化为显式边界检查 | 控制 `>32 KB` / `>64 KB` 与高嵌套函数数量；避免无谓增大代码段与 `locals` 数 |
| **JavaScriptCore**（Safari / iOS） | IPInt → BBQ（基线）→ OMG/B3（优化） | 大函数受 `webAssemblyBBQFallbackSize` 等阈值限制可能放弃 OMG 优化；iOS 可执行内存与线程栈严格受限，ARM64 NEON 对标量↔向量跨界敏感 | 严控 `>64 KB` 函数与大影子栈帧（`>1 KB`）；警惕高 `simdLaneOps + extract/replace` 占比与高 `atomic` 密度 |

## 2. 特性跨端基线矩阵

| 特性 | Chrome / Edge | Firefox | Safari / iOS Safari | 当前状态 |
| :--- | :--- | :--- | :--- | :--- |
| Memory64 | 133+ | 134+ | 18.2+ | **已启用**（`-sMEMORY64=1`） |
| SIMD128 | 91+ | 89+ | 16.4+ | **已启用**（`-msimd128`） |
| Tail Call（`return_call`） | 112+ | 121+ | 18.2+ | **已启用**（`-mtail-call`，实测 54,229 处） |
| 现代 EH（`try_table` + `exnref`） | **137+**（2025-05） | **131+**（2024-10） | **18.4+**（2025-03） | **待评估**：当前产物仍为 100% legacy `try`（`0x06`） |

## 3. 实测三路构建矩阵：为什么主线坚持 `-O3`

基于同一提交 `933bcfde82` 的全量 `lean.wasm`（约 16.4 万函数）实测对比：

| 指标 | **`-O3`（`base`，主线）** | `-O2`（`o2-compact`） | `-O3 -flto=thin`（`thinlto`） |
| :--- | ---: | ---: | ---: |
| `lean.wasm` 体积 | **137.71 MB** | 140.40 MB (+2.0%) | 145.97 MB (+6.0%) |
| `code` 段字节 | **96.11 MB** | 98.76 MB (+2.8%) | 104.42 MB (+8.6%) |
| `direct call` | **1,873,581** | 2,103,781 (+12.3%) | 1,926,402 (+2.8%) |
| `return_call`（尾调用） | 54,229 | **56,701** | 46,154 (-14.9%) |
| `atomic`（`0xfe`） | **449,702** | 455,731 (+1.3%) | 517,877 (+15.2%) |
| `legacy try`（`0x06`） | **4,707** | 4,728 (+21) | 5,082 (+375) |
| 最大 `try` 嵌套深度 | **51** | **51** | 62 (+21.6%) |
| `>16 KB` 函数数 | **273** | 334 (+22.3%) | 322 (+17.9%) |
| `>64 KB` / `>100 KB` | **6 / 1** | 11 / 2 | 10 / 4 |
| `locals > 32` | **247** | 251 | 374 (+51.4%) |
| 标量↔向量跨界占比 | 25.0% (1,457 / 5,825) | 25.5% (1,470 / 5,756) | **0.5%** (44 / 8,108) |

结论：
- **禁止降级 `-O2`**：在 Lean 4 规模下，`-O2` 反而膨胀 `+2.66 MB` 代码段并增加 `23 万` 次直接调用与 `+22%` 的 `>16 KB` 函数；逐函数对比 `infer_proj` / `is_def_eq_core` / `reduce_nat` 同样全部是 `-O3` 更小。
- **禁止盲开全局 `-flto=thin`**：虽然跨 TU 内联消除了 SIMD 标量跨界，但全局 ThinLTO 带来 `+8.3 MB` 代码膨胀、`+6.8 万` 原子操作、`+51%` 的 `locals > 32`、丢失 `8,055` 个尾调用并将最大 `try` 嵌套拉高到 `62`。

## 4. 已识别的三端核心悬崖与路线图

1. **阶段 A（静态前 8 大户清理）**：覆盖 `replace_fn`（`#204`）、`whnf_core`（`#206`）、`is_def_eq_core`（`#207`）、`instantiate_*_fn::visit` + `infer_proj` + `lazy_delta_reduction_step`（`#208`）以及消除 49 层嵌套 `try` 的 `reduce_nat`（`#210`）。
2. **阶段 B（动态采样持续冲刺，见 `#209`）**：使用真实 Mathlib `--cpu-prof` 火焰图定位高频小热点（尤其是 `449,702` 处 pthread 原子引用计数与 `l_Lean_Meta_*`），配合 `turbofan-func-ab.ts` 定点优化。
3. **现代 EH（`try_table` + `exnref`）专项评估**：当前 `lean.wasm` 仍有 `4,707` 处 legacy `try`（`0` 处 `try_table`）；待明确最低浏览器门槛覆盖 Chrome 137+ / Firefox 131+ / Safari 18.4+ 并验证全库（`libleancpp.a` / `libgmp.a` / `libuv.a`）ABI 一致性后，再单开实验 PR 评估 `-sWASM_LEGACY_EXCEPTIONS=0`。

## 5. 复现命令

```bash
# 三端悬崖体检（单包）
node scripts/ci/wasm-engine-audit.ts --wasm work/dist/lean.wasm

# 三端 A/B 对比（双包）
node scripts/ci/wasm-engine-audit.ts --baseline base/lean.wasm --candidate cand/lean.wasm

# 单函数符号化 TurboFan x86-64 反汇编对比
node scripts/ci/turbofan-func-ab.ts --baseline base/lean.wasm --candidate cand/lean.wasm --match "whnf_core|is_def_eq_core|reduce_nat"
```
