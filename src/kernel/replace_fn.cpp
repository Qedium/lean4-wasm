/*
Copyright (c) 2013-2014 Microsoft Corporation. All rights reserved.
Released under Apache 2.0 license as described in the file LICENSE.

Author: Leonardo de Moura
*/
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

    expr save_result(expr const & e, unsigned offset, expr r, bool shared) {
        if (shared)
            m_cache.insert(mk_pair(mk_pair(e.raw(), offset), r));
        return r;
    }

    // 与 replace_fn 相同的堆栈化后序遍历，额外携带 binder 深度 offset。
    //
    // `shared` 必须在表达式被复制进 frame 之前算好：frame 自己持有的那份引用
    // 会把引用计数从 1 抬到 2。若沿用递归版在 apply 入口判断，每个节点都会被
    // 误判成共享，等于关掉 is_likely_unshared 的免缓存快路径。
    struct frame {
        expr e;
        unsigned offset;
        unsigned state;
        bool shared;
        // 用 optional 而不是 expr：expr 的默认构造会去建一个 dummy 常量。
        optional<expr> c0, c1, c2;
        frame(expr e, unsigned offset, bool shared)
            : e(std::move(e)), offset(offset), state(0), shared(shared) {}
    };

    bool wants_cache(expr const & e) const { return m_use_cache && !is_likely_unshared(e); }

    expr apply(expr const & e0, unsigned offset0) {
        std::vector<frame> stack;
        stack.reserve(32);
        bool root_shared = wants_cache(e0);
        stack.emplace_back(e0, offset0, root_shared);
        optional<expr> result;

        auto push_child = [&](expr const & child_ref, unsigned offset) {
            bool child_shared = wants_cache(child_ref);
            expr child = child_ref;
            stack.emplace_back(std::move(child), offset, child_shared);
        };

        while (!stack.empty()) {
            size_t fi = stack.size() - 1;
            if (stack[fi].state == 0) {
                if (stack[fi].shared) {
                    auto it = m_cache.find(mk_pair(stack[fi].e.raw(), stack[fi].offset));
                    if (it != m_cache.end()) {
                        result = it->second;
                        stack.pop_back();
                        continue;
                    }
                }

                if (optional<expr> r = m_f(stack[fi].e, stack[fi].offset)) {
                    result = save_result(stack[fi].e, stack[fi].offset, std::move(*r), stack[fi].shared);
                    stack.pop_back();
                    continue;
                }

                unsigned offset = stack[fi].offset;
                switch (stack[fi].e.kind()) {
                case expr_kind::Const: case expr_kind::Sort:
                case expr_kind::BVar:  case expr_kind::Lit:
                case expr_kind::MVar:  case expr_kind::FVar:
                    result = save_result(stack[fi].e, offset, stack[fi].e, stack[fi].shared);
                    stack.pop_back();
                    break;
                case expr_kind::MData:
                    stack[fi].state = 1;
                    push_child(mdata_expr(stack[fi].e), offset);
                    break;
                case expr_kind::Proj:
                    stack[fi].state = 1;
                    push_child(proj_expr(stack[fi].e), offset);
                    break;
                case expr_kind::App:
                    stack[fi].state = 1;
                    push_child(app_fn(stack[fi].e), offset);
                    break;
                case expr_kind::Pi: case expr_kind::Lambda:
                    stack[fi].state = 1;
                    push_child(binding_domain(stack[fi].e), offset);
                    break;
                case expr_kind::Let:
                    stack[fi].state = 1;
                    push_child(let_type(stack[fi].e), offset);
                    break;
                }
                continue;
            }

            lean_assert(result);
            unsigned offset = stack[fi].offset;
            switch (stack[fi].e.kind()) {
            case expr_kind::MData:
                stack[fi].c0 = *result;
                result = save_result(stack[fi].e, offset, update_mdata(stack[fi].e, *stack[fi].c0), stack[fi].shared);
                stack.pop_back();
                break;
            case expr_kind::Proj:
                stack[fi].c0 = *result;
                result = save_result(stack[fi].e, offset, update_proj(stack[fi].e, *stack[fi].c0), stack[fi].shared);
                stack.pop_back();
                break;
            case expr_kind::App:
                if (stack[fi].state == 1) {
                    stack[fi].c0 = *result;
                    stack[fi].state = 2;
                    push_child(app_arg(stack[fi].e), offset);
                } else {
                    stack[fi].c1 = *result;
                    result = save_result(stack[fi].e, offset, update_app(stack[fi].e, *stack[fi].c0, *stack[fi].c1), stack[fi].shared);
                    stack.pop_back();
                }
                break;
            case expr_kind::Pi: case expr_kind::Lambda:
                if (stack[fi].state == 1) {
                    stack[fi].c0 = *result;
                    stack[fi].state = 2;
                    push_child(binding_body(stack[fi].e), offset + 1);
                } else {
                    stack[fi].c1 = *result;
                    result = save_result(stack[fi].e, offset, update_binding(stack[fi].e, *stack[fi].c0, *stack[fi].c1), stack[fi].shared);
                    stack.pop_back();
                }
                break;
            case expr_kind::Let:
                if (stack[fi].state == 1) {
                    stack[fi].c0 = *result;
                    stack[fi].state = 2;
                    push_child(let_value(stack[fi].e), offset);
                } else if (stack[fi].state == 2) {
                    stack[fi].c1 = *result;
                    stack[fi].state = 3;
                    push_child(let_body(stack[fi].e), offset + 1);
                } else {
                    stack[fi].c2 = *result;
                    result = save_result(stack[fi].e, offset, update_let(stack[fi].e, *stack[fi].c0, *stack[fi].c1, *stack[fi].c2), stack[fi].shared);
                    stack.pop_back();
                }
                break;
            default:
                lean_unreachable();
            }
        }
        lean_assert(result);
        return *result;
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

    expr save_result(expr const & e, expr const & r, bool shared) {
        if (shared)
            m_cache.insert(mk_pair(e.raw(), r));
        return r;
    }

    // wasm64 的浏览器 worker 只有约 1 MB 原生栈（Memory64 不会放大调用栈），
    // 递归遍历深表达式会直接爆栈。这里改用显式堆栈做后序遍历：语义与递归版一致
    // （先回调 f，再递归子节点），但栈深度由堆承载，不再受 V8 原生栈限制。
    //
    // `shared` 必须在表达式被复制进 frame 之前算好：frame 自己持有的那份引用
    // 会把引用计数从 1 抬到 2。若沿用递归版在 apply 入口调用 is_shared，
    // 每个节点都会被误判成共享，导致整棵表达式树都写进 m_cache。
    struct frame {
        expr e;
        unsigned state;
        bool shared;
        // 用 optional 而不是 expr：expr 的默认构造会去建一个 dummy 常量。
        optional<expr> c0, c1, c2;
        frame(expr e, bool shared):e(std::move(e)), state(0), shared(shared) {}
    };

    expr apply(expr const & e0) {
        std::vector<frame> stack;
        stack.reserve(32);
        bool root_shared = is_shared(e0);
        stack.emplace_back(e0, root_shared);
        optional<expr> result;

        auto push_child = [&](expr const & child_ref) {
            bool child_shared = is_shared(child_ref);
            expr child = child_ref;
            stack.emplace_back(std::move(child), child_shared);
        };

        while (!stack.empty()) {
            size_t fi = stack.size() - 1;
            if (stack[fi].state == 0) {
                if (stack[fi].shared) {
                    auto it = m_cache.find(stack[fi].e.raw());
                    if (it != m_cache.end()) {
                        result = it->second;
                        stack.pop_back();
                        continue;
                    }
                }

                lean_inc(stack[fi].e.raw());
                lean_inc_ref(m_f);
                lean_object * r = lean_apply_1(m_f, stack[fi].e.raw());
                if (!lean_is_scalar(r)) {
                    expr e_new(lean_ctor_get(r, 0), true);
                    lean_dec_ref(r);
                    result = save_result(stack[fi].e, e_new, stack[fi].shared);
                    stack.pop_back();
                    continue;
                }

                switch (stack[fi].e.kind()) {
                case expr_kind::Const: case expr_kind::Sort:
                case expr_kind::BVar:  case expr_kind::Lit:
                case expr_kind::MVar:  case expr_kind::FVar:
                    result = save_result(stack[fi].e, stack[fi].e, stack[fi].shared);
                    stack.pop_back();
                    break;
                case expr_kind::MData:
                    stack[fi].state = 1;
                    push_child(mdata_expr(stack[fi].e));
                    break;
                case expr_kind::Proj:
                    stack[fi].state = 1;
                    push_child(proj_expr(stack[fi].e));
                    break;
                case expr_kind::App:
                    stack[fi].state = 1;
                    push_child(app_fn(stack[fi].e));
                    break;
                case expr_kind::Pi: case expr_kind::Lambda:
                    stack[fi].state = 1;
                    push_child(binding_domain(stack[fi].e));
                    break;
                case expr_kind::Let:
                    stack[fi].state = 1;
                    push_child(let_type(stack[fi].e));
                    break;
                }
                continue;
            }

            lean_assert(result);
            switch (stack[fi].e.kind()) {
            case expr_kind::MData:
                stack[fi].c0 = *result;
                result = save_result(stack[fi].e, update_mdata(stack[fi].e, *stack[fi].c0), stack[fi].shared);
                stack.pop_back();
                break;
            case expr_kind::Proj:
                stack[fi].c0 = *result;
                result = save_result(stack[fi].e, update_proj(stack[fi].e, *stack[fi].c0), stack[fi].shared);
                stack.pop_back();
                break;
            case expr_kind::App:
                if (stack[fi].state == 1) {
                    stack[fi].c0 = *result;
                    stack[fi].state = 2;
                    push_child(app_arg(stack[fi].e));
                } else {
                    stack[fi].c1 = *result;
                    result = save_result(stack[fi].e, update_app(stack[fi].e, *stack[fi].c0, *stack[fi].c1), stack[fi].shared);
                    stack.pop_back();
                }
                break;
            case expr_kind::Pi: case expr_kind::Lambda:
                if (stack[fi].state == 1) {
                    stack[fi].c0 = *result;
                    stack[fi].state = 2;
                    push_child(binding_body(stack[fi].e));
                } else {
                    stack[fi].c1 = *result;
                    result = save_result(stack[fi].e, update_binding(stack[fi].e, *stack[fi].c0, *stack[fi].c1), stack[fi].shared);
                    stack.pop_back();
                }
                break;
            case expr_kind::Let:
                if (stack[fi].state == 1) {
                    stack[fi].c0 = *result;
                    stack[fi].state = 2;
                    push_child(let_value(stack[fi].e));
                } else if (stack[fi].state == 2) {
                    stack[fi].c1 = *result;
                    stack[fi].state = 3;
                    push_child(let_body(stack[fi].e));
                } else {
                    stack[fi].c2 = *result;
                    result = save_result(stack[fi].e, update_let(stack[fi].e, *stack[fi].c0, *stack[fi].c1, *stack[fi].c2), stack[fi].shared);
                    stack.pop_back();
                }
                break;
            default:
                lean_unreachable();
            }
        }
        lean_assert(result);
        return *result;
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
