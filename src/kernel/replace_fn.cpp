/*
Copyright (c) 2013-2014 Microsoft Corporation. All rights reserved.
Released under Apache 2.0 license as described in the file LICENSE.

Author: Leonardo de Moura
*/
#include <cstdint>
#include <vector>
#include <memory>
#include <utility>
#include "kernel/replace_fn.h"
#include "util/alloc.h"

namespace lean {
namespace {

#ifndef LEAN_NOINLINE
#if defined(__GNUC__) || defined(__clang__)
#define LEAN_NOINLINE __attribute__((noinline))
#else
#define LEAN_NOINLINE
#endif
#endif

#ifndef LEAN_COLD_NOINLINE
#if defined(__GNUC__) || defined(__clang__)
#define LEAN_COLD_NOINLINE __attribute__((noinline, cold))
#else
#define LEAN_COLD_NOINLINE
#endif
#endif

inline std::size_t mix_hash(std::size_t h) noexcept {
    if constexpr (sizeof(std::size_t) >= 8) {
        h ^= h >> 30;
        h *= static_cast<std::size_t>(0xbf58476d1ce4e5b9ULL);
        h ^= h >> 27;
        h *= static_cast<std::size_t>(0x94d049bb133111ebULL);
        h ^= h >> 31;
    } else {
        h ^= h >> 16;
        h *= static_cast<std::size_t>(0x7feb352dU);
        h ^= h >> 15;
        h *= static_cast<std::size_t>(0x846ca68bU);
        h ^= h >> 16;
    }
    return h;
}

template<bool WithOffset>
struct flat_cache_slot {
    lean_object * key = nullptr;
    object_ref val;
    unsigned offset = 0;

    bool matches(lean_object * k, unsigned off) const noexcept {
        return key == k && offset == off;
    }
    void set_key(lean_object * k, unsigned off) noexcept {
        offset = off;
        key = k;
    }
    static std::size_t compute_hash(lean_object * k, unsigned off) noexcept {
        return mix_hash(hash(reinterpret_cast<std::size_t>(k) >> 3, off));
    }
};

template<>
struct flat_cache_slot<false> {
    lean_object * key = nullptr;
    object_ref val;

    bool matches(lean_object * k, unsigned) const noexcept {
        return key == k;
    }
    void set_key(lean_object * k, unsigned) noexcept {
        key = k;
    }
    static std::size_t compute_hash(lean_object * k, unsigned) noexcept {
        return mix_hash(reinterpret_cast<std::size_t>(k) >> 3);
    }
};

template<bool WithOffset>
class flat_expr_cache {
    using slot = flat_cache_slot<WithOffset>;
    static constexpr std::size_t k_initial_capacity = 16;

    std::vector<slot, lean::allocator<slot>> m_slots;
    std::size_t m_size = 0;

    bool needs_grow() const noexcept {
        // Max load factor <= 0.7 (11/16 = 0.6875, 22/32 = 0.6875, ...).
        return m_size >= (m_slots.size() * 7) / 10;
    }

    LEAN_COLD_NOINLINE void rehash(std::size_t new_cap) {
        std::vector<slot, lean::allocator<slot>> new_slots(new_cap);
        const std::size_t mask = new_cap - 1;
        for (slot & s : m_slots) {
            if (s.key == nullptr)
                continue;
            unsigned off = 0;
            if constexpr (WithOffset)
                off = s.offset;
            std::size_t idx = slot::compute_hash(s.key, off) & mask;
            while (new_slots[idx].key != nullptr)
                idx = (idx + 1) & mask;
            new_slots[idx].val = std::move(s.val);
            new_slots[idx].set_key(s.key, off);
            s.key = nullptr;
        }
        m_slots.swap(new_slots);
    }

public:
    flat_expr_cache() noexcept = default;

    object_ref const * find(lean_object * key, unsigned offset = 0) const noexcept {
        if (m_slots.empty())
            return nullptr;
        const std::size_t mask = m_slots.size() - 1;
        std::size_t idx = slot::compute_hash(key, offset) & mask;
        for (;;) {
            slot const & s = m_slots[idx];
            if (s.key == nullptr)
                return nullptr;
            if (s.matches(key, offset))
                return &s.val;
            idx = (idx + 1) & mask;
        }
    }

    LEAN_NOINLINE bool insert(lean_object * key, object_ref const & val, unsigned offset = 0) {
        lean_assert(key != nullptr);
        if (m_slots.empty()) {
            rehash(k_initial_capacity);
        } else {
            const std::size_t mask = m_slots.size() - 1;
            std::size_t idx = slot::compute_hash(key, offset) & mask;
            for (;;) {
                slot & s = m_slots[idx];
                if (s.key == nullptr)
                    break;
                if (s.matches(key, offset))
                    return false; // First-insert wins (matches unordered_map::insert).
                idx = (idx + 1) & mask;
            }
            if (needs_grow()) {
                rehash(m_slots.size() * 2);
            } else {
                slot & s = m_slots[idx];
                s.val = val;
                s.set_key(key, offset);
                ++m_size;
                return true;
            }
        }
        const std::size_t mask = m_slots.size() - 1;
        std::size_t idx = slot::compute_hash(key, offset) & mask;
        while (m_slots[idx].key != nullptr)
            idx = (idx + 1) & mask;
        m_slots[idx].val = val;
        m_slots[idx].set_key(key, offset);
        ++m_size;
        return true;
    }

    std::size_t size() const noexcept { return m_size; }
    std::size_t capacity() const noexcept { return m_slots.size(); }
    bool empty() const noexcept { return m_size == 0; }
};

} // namespace

class replace_rec_fn {
    flat_expr_cache<true>                                 m_cache;
    std::function<optional<expr>(expr const &, unsigned)> m_f;
    bool                                                  m_use_cache;

    LEAN_NOINLINE expr save_result(lean_object * e_raw, unsigned offset, expr r, bool shared) {
        if (shared)
            m_cache.insert(e_raw, r, offset);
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
        LEAN_NOINLINE ~stack_guard() {
            while (stack.size() > base)
                stack.pop_back();
        }
    };

    LEAN_COLD_NOINLINE static void reserve_stack(std::vector<frame> & stack) {
        stack.reserve(32);
    }

    LEAN_NOINLINE static void push_frame(std::vector<frame> & stack, lean_object * e_raw, unsigned offset, bool shared) {
        stack.emplace_back(e_raw, offset, shared);
    }

    bool wants_cache(expr const & e) const { return m_use_cache && !is_likely_unshared(e); }

    expr apply(expr const & e0, unsigned offset0) {
        // 线程局部 watermark 栈：支持 `m_f` 回调同线程重入 `replace()`，绝不调用 clear()。
        static thread_local std::vector<frame> tls_stack;
        if (LEAN_UNLIKELY(tls_stack.capacity() < 32))
            reserve_stack(tls_stack);
        const size_t base = tls_stack.size();
        stack_guard guard { tls_stack, base };

        bool root_shared = wants_cache(e0);
        push_frame(tls_stack, e0.raw(), offset0, root_shared);
        optional<expr> result;

        auto push_child = [&](expr const & child_ref, unsigned offset) {
            bool child_shared = wants_cache(child_ref);
            push_frame(tls_stack, child_ref.raw(), offset, child_shared);
        };

        while (tls_stack.size() > base) {
            size_t fi = tls_stack.size() - 1;
            lean_object * e_raw = tls_stack[fi].e;
            expr const & cur_e = TO_REF(expr, e_raw);
            unsigned offset = tls_stack[fi].offset;
            bool shared = tls_stack[fi].shared();

            if (tls_stack[fi].state() == 0) {
                if (shared) {
                    if (object_ref const * cached = m_cache.find(e_raw, offset)) {
                        lean_object * cached_raw = cached->raw();
                        result = TO_REF(expr, cached_raw);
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
    flat_expr_cache<false> m_cache;
    lean_object * m_f;

    LEAN_NOINLINE expr save_result(lean_object * e_raw, expr r, bool shared) {
        if (shared)
            m_cache.insert(e_raw, r);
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
        LEAN_NOINLINE ~stack_guard() {
            while (stack.size() > base)
                stack.pop_back();
        }
    };

    LEAN_COLD_NOINLINE static void reserve_stack(std::vector<frame> & stack) {
        stack.reserve(32);
    }

    LEAN_NOINLINE static void push_frame(std::vector<frame> & stack, lean_object * e_raw, bool shared) {
        stack.emplace_back(e_raw, shared);
    }

    expr apply(expr const & e0) {
        static thread_local std::vector<frame> tls_stack;
        if (LEAN_UNLIKELY(tls_stack.capacity() < 32))
            reserve_stack(tls_stack);
        const size_t base = tls_stack.size();
        stack_guard guard { tls_stack, base };

        bool root_shared = is_shared(e0);
        push_frame(tls_stack, e0.raw(), root_shared);
        optional<expr> result;

        auto push_child = [&](expr const & child_ref) {
            bool child_shared = is_shared(child_ref);
            push_frame(tls_stack, child_ref.raw(), child_shared);
        };

        while (tls_stack.size() > base) {
            size_t fi = tls_stack.size() - 1;
            lean_object * e_raw = tls_stack[fi].e;
            expr const & cur_e = TO_REF(expr, e_raw);
            bool shared = tls_stack[fi].shared();

            if (tls_stack[fi].state() == 0) {
                if (shared) {
                    if (object_ref const * cached = m_cache.find(e_raw)) {
                        lean_object * cached_raw = cached->raw();
                        result = TO_REF(expr, cached_raw);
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
