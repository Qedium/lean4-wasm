/*
Copyright (c) 2013-2014 Microsoft Corporation. All rights reserved.
Released under Apache 2.0 license as described in the file LICENSE.

Author: Leonardo de Moura
*/
#include <cstdint>
#include <vector>
#include <memory>
#include <utility>
#include <unordered_map>
#include "kernel/replace_fn.h"
#include "util/alloc.h"

namespace lean {

class replace_rec_fn {
    struct key_hasher {
        std::size_t operator()(std::pair<lean_object *, unsigned> const & p) const {
            return hash((size_t)p.first >> 3, p.second);
        }
    };
    lean::unordered_map<std::pair<lean_object *, unsigned>, expr, key_hasher> m_cache;
    std::function<optional<expr>(expr const &, unsigned)> m_f;
    bool                                                  m_use_cache;

    expr save_result(lean_object * e_raw, unsigned offset, expr r, bool shared) {
        if (shared)
            m_cache.insert(mk_pair(mk_pair(e_raw, offset), r));
        return r;
    }

    // 与 replace_fn 相同的堆栈化后序遍历，额外携带 binder 深度 offset。
    //
    // `e` 以借用指针形式存放（根节点 `e0` 钉住整棵不可变输入 DAG），避免入栈时
    // 抬高引用计数而误触发 `is_likely_unshared` 失效；`c0`/`c1` 用默认零分配的
    // `object_ref`（`box(0)` 哨兵），最多只需暂存 2 个子节点（`Let` 第 3 个直接用 `*result`）。
    struct frame {
        lean_object * e;
        object_ref c0;
        object_ref c1;
        uint32_t offset;
        uint8_t flags; // bits [0..1]: state (0..3), bit 2: shared

        frame(lean_object * e, unsigned offset, bool shared) noexcept
            : e(e), offset(offset), flags(shared ? 4u : 0u) {}

        unsigned state() const noexcept { return flags & 3u; }
        bool shared() const noexcept { return (flags & 4u) != 0; }
        void set_state(unsigned s) noexcept { flags = static_cast<uint8_t>((flags & 4u) | (s & 3u)); }
    };
    static_assert(sizeof(frame) == (sizeof(void *) == 8 ? 32 : 20), "replace_rec_fn::frame layout");

    struct stack_guard {
        std::vector<frame> & stack;
        size_t base;
        ~stack_guard() {
            while (stack.size() > base)
                stack.pop_back();
        }
    };

    bool wants_cache(expr const & e) const { return m_use_cache && !is_likely_unshared(e); }

    expr apply(expr const & e0, unsigned offset0) {
        // 线程局部 watermark 栈：支持 `m_f` 回调同线程重入 `replace()`，绝不调用 clear()。
        static thread_local std::vector<frame> tls_stack;
        if (tls_stack.capacity() < 32)
            tls_stack.reserve(32);
        const size_t base = tls_stack.size();
        stack_guard guard { tls_stack, base };

        bool root_shared = wants_cache(e0);
        tls_stack.emplace_back(e0.raw(), offset0, root_shared);
        optional<expr> result;

        auto push_child = [&](expr const & child_ref, unsigned offset) {
            bool child_shared = wants_cache(child_ref);
            tls_stack.emplace_back(child_ref.raw(), offset, child_shared);
        };

        while (tls_stack.size() > base) {
            size_t fi = tls_stack.size() - 1;
            lean_object * e_raw = tls_stack[fi].e;
            expr const & cur_e = TO_REF(expr, e_raw);
            unsigned offset = tls_stack[fi].offset;
            bool shared = tls_stack[fi].shared();

            if (tls_stack[fi].state() == 0) {
                if (shared) {
                    auto it = m_cache.find(mk_pair(e_raw, offset));
                    if (it != m_cache.end()) {
                        result = it->second;
                        tls_stack.pop_back();
                        continue;
                    }
                }

                if (optional<expr> r = m_f(cur_e, offset)) {
                    result = save_result(e_raw, offset, std::move(*r), shared);
                    tls_stack.pop_back();
                    continue;
                }

                switch (cur_e.kind()) {
                case expr_kind::Const: case expr_kind::Sort:
                case expr_kind::BVar:  case expr_kind::Lit:
                case expr_kind::MVar:  case expr_kind::FVar:
                    result = save_result(e_raw, offset, cur_e, shared);
                    tls_stack.pop_back();
                    break;
                case expr_kind::MData:
                    tls_stack[fi].set_state(1);
                    push_child(mdata_expr(cur_e), offset);
                    break;
                case expr_kind::Proj:
                    tls_stack[fi].set_state(1);
                    push_child(proj_expr(cur_e), offset);
                    break;
                case expr_kind::App:
                    tls_stack[fi].set_state(1);
                    push_child(app_fn(cur_e), offset);
                    break;
                case expr_kind::Pi: case expr_kind::Lambda:
                    tls_stack[fi].set_state(1);
                    push_child(binding_domain(cur_e), offset);
                    break;
                case expr_kind::Let:
                    tls_stack[fi].set_state(1);
                    push_child(let_type(cur_e), offset);
                    break;
                }
                continue;
            }

            lean_assert(result);
            switch (cur_e.kind()) {
            case expr_kind::MData: {
                expr new_e = update_mdata(cur_e, *result);
                result = save_result(e_raw, offset, std::move(new_e), shared);
                tls_stack.pop_back();
                break;
            }
            case expr_kind::Proj: {
                expr new_e = update_proj(cur_e, *result);
                result = save_result(e_raw, offset, std::move(new_e), shared);
                tls_stack.pop_back();
                break;
            }
            case expr_kind::App:
                if (tls_stack[fi].state() == 1) {
                    tls_stack[fi].c0 = std::move(*result);
                    tls_stack[fi].set_state(2);
                    push_child(app_arg(cur_e), offset);
                } else {
                    lean_object * c0_raw = tls_stack[fi].c0.raw();
                    expr new_e = update_app(cur_e, TO_REF(expr, c0_raw), *result);
                    result = save_result(e_raw, offset, std::move(new_e), shared);
                    tls_stack.pop_back();
                }
                break;
            case expr_kind::Pi: case expr_kind::Lambda:
                if (tls_stack[fi].state() == 1) {
                    tls_stack[fi].c0 = std::move(*result);
                    tls_stack[fi].set_state(2);
                    push_child(binding_body(cur_e), offset + 1);
                } else {
                    lean_object * c0_raw = tls_stack[fi].c0.raw();
                    expr new_e = update_binding(cur_e, TO_REF(expr, c0_raw), *result);
                    result = save_result(e_raw, offset, std::move(new_e), shared);
                    tls_stack.pop_back();
                }
                break;
            case expr_kind::Let:
                if (tls_stack[fi].state() == 1) {
                    tls_stack[fi].c0 = std::move(*result);
                    tls_stack[fi].set_state(2);
                    push_child(let_value(cur_e), offset);
                } else if (tls_stack[fi].state() == 2) {
                    tls_stack[fi].c1 = std::move(*result);
                    tls_stack[fi].set_state(3);
                    push_child(let_body(cur_e), offset + 1);
                } else {
                    lean_object * c0_raw = tls_stack[fi].c0.raw();
                    lean_object * c1_raw = tls_stack[fi].c1.raw();
                    expr new_e = update_let(cur_e, TO_REF(expr, c0_raw), TO_REF(expr, c1_raw), *result);
                    result = save_result(e_raw, offset, std::move(new_e), shared);
                    tls_stack.pop_back();
                }
                break;
            default:
                lean_unreachable();
            }
        }
        lean_assert(result);
        return std::move(*result);
    }
public:
    template<typename F>
    replace_rec_fn(F const & f, bool use_cache):m_f(f), m_use_cache(use_cache) {}

    expr operator()(expr const & e) { return apply(e, 0); }
};

expr replace(expr const & e, std::function<optional<expr>(expr const &, unsigned)> const & f, bool use_cache) {
    return replace_rec_fn(f, use_cache)(e);
}

class replace_fn {
    lean::unordered_map<lean_object *, expr> m_cache;
    lean_object * m_f;

    expr save_result(lean_object * e_raw, expr r, bool shared) {
        if (shared)
            m_cache.insert(mk_pair(e_raw, r));
        return r;
    }

    // wasm64 的浏览器 worker 只有约 1 MB 原生栈（Memory64 不会放大调用栈），
    // 递归遍历深表达式会直接爆栈。这里改用线程局部 watermark 显式堆栈做后序遍历：
    // 语义与递归版一致（先回调 f，再递归子节点），支持 `lean_apply_1` 同线程重入。
    // `e` 借用自被根节点钉住的不可变 DAG，不额外抬高引用计数；`c0`/`c1` 为零分配哨兵 `object_ref`。
    struct frame {
        lean_object * e;
        object_ref c0;
        object_ref c1;
        uint8_t flags; // bits [0..1]: state (0..3), bit 2: shared

        frame(lean_object * e, bool shared) noexcept
            : e(e), flags(shared ? 4u : 0u) {}

        unsigned state() const noexcept { return flags & 3u; }
        bool shared() const noexcept { return (flags & 4u) != 0; }
        void set_state(unsigned s) noexcept { flags = static_cast<uint8_t>((flags & 4u) | (s & 3u)); }
    };
    static_assert(sizeof(frame) == (sizeof(void *) == 8 ? 32 : 16), "replace_fn::frame layout");

    struct stack_guard {
        std::vector<frame> & stack;
        size_t base;
        ~stack_guard() {
            while (stack.size() > base)
                stack.pop_back();
        }
    };

    expr apply(expr const & e0) {
        static thread_local std::vector<frame> tls_stack;
        if (tls_stack.capacity() < 32)
            tls_stack.reserve(32);
        const size_t base = tls_stack.size();
        stack_guard guard { tls_stack, base };

        bool root_shared = is_shared(e0);
        tls_stack.emplace_back(e0.raw(), root_shared);
        optional<expr> result;

        auto push_child = [&](expr const & child_ref) {
            bool child_shared = is_shared(child_ref);
            tls_stack.emplace_back(child_ref.raw(), child_shared);
        };

        while (tls_stack.size() > base) {
            size_t fi = tls_stack.size() - 1;
            lean_object * e_raw = tls_stack[fi].e;
            expr const & cur_e = TO_REF(expr, e_raw);
            bool shared = tls_stack[fi].shared();

            if (tls_stack[fi].state() == 0) {
                if (shared) {
                    auto it = m_cache.find(e_raw);
                    if (it != m_cache.end()) {
                        result = it->second;
                        tls_stack.pop_back();
                        continue;
                    }
                }

                lean_inc(e_raw);
                lean_inc_ref(m_f);
                lean_object * r = lean_apply_1(m_f, e_raw);
                if (!lean_is_scalar(r)) {
                    expr e_new(lean_ctor_get(r, 0), true);
                    lean_dec_ref(r);
                    result = save_result(e_raw, std::move(e_new), shared);
                    tls_stack.pop_back();
                    continue;
                }

                switch (cur_e.kind()) {
                case expr_kind::Const: case expr_kind::Sort:
                case expr_kind::BVar:  case expr_kind::Lit:
                case expr_kind::MVar:  case expr_kind::FVar:
                    result = save_result(e_raw, cur_e, shared);
                    tls_stack.pop_back();
                    break;
                case expr_kind::MData:
                    tls_stack[fi].set_state(1);
                    push_child(mdata_expr(cur_e));
                    break;
                case expr_kind::Proj:
                    tls_stack[fi].set_state(1);
                    push_child(proj_expr(cur_e));
                    break;
                case expr_kind::App:
                    tls_stack[fi].set_state(1);
                    push_child(app_fn(cur_e));
                    break;
                case expr_kind::Pi: case expr_kind::Lambda:
                    tls_stack[fi].set_state(1);
                    push_child(binding_domain(cur_e));
                    break;
                case expr_kind::Let:
                    tls_stack[fi].set_state(1);
                    push_child(let_type(cur_e));
                    break;
                }
                continue;
            }

            lean_assert(result);
            switch (cur_e.kind()) {
            case expr_kind::MData: {
                expr new_e = update_mdata(cur_e, *result);
                result = save_result(e_raw, std::move(new_e), shared);
                tls_stack.pop_back();
                break;
            }
            case expr_kind::Proj: {
                expr new_e = update_proj(cur_e, *result);
                result = save_result(e_raw, std::move(new_e), shared);
                tls_stack.pop_back();
                break;
            }
            case expr_kind::App:
                if (tls_stack[fi].state() == 1) {
                    tls_stack[fi].c0 = std::move(*result);
                    tls_stack[fi].set_state(2);
                    push_child(app_arg(cur_e));
                } else {
                    lean_object * c0_raw = tls_stack[fi].c0.raw();
                    expr new_e = update_app(cur_e, TO_REF(expr, c0_raw), *result);
                    result = save_result(e_raw, std::move(new_e), shared);
                    tls_stack.pop_back();
                }
                break;
            case expr_kind::Pi: case expr_kind::Lambda:
                if (tls_stack[fi].state() == 1) {
                    tls_stack[fi].c0 = std::move(*result);
                    tls_stack[fi].set_state(2);
                    push_child(binding_body(cur_e));
                } else {
                    lean_object * c0_raw = tls_stack[fi].c0.raw();
                    expr new_e = update_binding(cur_e, TO_REF(expr, c0_raw), *result);
                    result = save_result(e_raw, std::move(new_e), shared);
                    tls_stack.pop_back();
                }
                break;
            case expr_kind::Let:
                if (tls_stack[fi].state() == 1) {
                    tls_stack[fi].c0 = std::move(*result);
                    tls_stack[fi].set_state(2);
                    push_child(let_value(cur_e));
                } else if (tls_stack[fi].state() == 2) {
                    tls_stack[fi].c1 = std::move(*result);
                    tls_stack[fi].set_state(3);
                    push_child(let_body(cur_e));
                } else {
                    lean_object * c0_raw = tls_stack[fi].c0.raw();
                    lean_object * c1_raw = tls_stack[fi].c1.raw();
                    expr new_e = update_let(cur_e, TO_REF(expr, c0_raw), TO_REF(expr, c1_raw), *result);
                    result = save_result(e_raw, std::move(new_e), shared);
                    tls_stack.pop_back();
                }
                break;
            default:
                lean_unreachable();
            }
        }
        lean_assert(result);
        return std::move(*result);
    }
public:
    replace_fn(lean_object * f):m_f(f) {}
    expr operator()(expr const & e) { return apply(e); }
};

extern "C" LEAN_EXPORT obj_res lean_replace_expr(b_obj_arg f, b_obj_arg e) {
    expr r = replace_fn(f)(TO_REF(expr, e));
    return r.steal();
}
}
