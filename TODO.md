# exp/ir-interpreter-heapstack · #eval 堆帧 trampoline 加固清单

依据 `AGENTS.md` 第 2.6 条「C++ 显式栈（Heap-Stack）内存安全红线」，对
`src/library/ir_interpreter.cpp` 的堆帧 trampoline 做审计与加固。

- [ ] 1. 审计：显式栈帧 / 延迟 ref-op 队列中的裸 `lean_object*` 与手写 `inc`/`dec`
- [ ] 2. 修复：延迟 ref-op 改为 RAII 持有（`object_ref`），异常与回滚路径不再泄漏/悬空
- [ ] 3. 修复：帧访问统一 `size_t` 下标，消除 `push_back`/`emplace_back` 后的 `Frame&` 悬空
- [ ] 4. 修复：显式栈硬上限（帧数、变量槽、join-point 槽、延迟 ref-op 队列）
- [ ] 5. 测试：RC 共享 / 独占尾重用 / 异常展开的 Lean 回归用例
- [ ] 6. 本地验证：`format:check` / `lint` / `typecheck` / `test:coverage`
- [ ] 7. 本地验证：Clang ASan/UBSan/LSan 原生 Stage 1 + C++ 显式栈语料
- [ ] 8. 本地验证：5 层行为一致性门禁相关子集（原生全量回归 + 交叉差分）
- [ ] 9. 推送并跟踪 PR CI 全绿
