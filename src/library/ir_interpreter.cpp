/*
Copyright (c) 2019 Microsoft Corporation. All rights reserved.
Released under Apache 2.0 license as described in the file LICENSE.

Author: Sebastian Ullrich

A simple interpreter for evaluating λRC IR code.

Motivation
==========

Even with a JIT compiler, we still have a need for a simpler interpreter on platforms LLVM JIT does not support (i.e.
WebAssembly). Because this is mostly an edge case, we strive for simplicity instead of performance and thus reuse the
existing compiler IR instead of inventing something like a new bytecode format.

Implementation
==============

The interpreter mainly consists of a homogeneous stack of `value`s, which are either unboxed values or pointers to boxed
objects. The IR type system tells us which union member is active at any time. IR variables are mapped to stack
slots by adding the current base pointer to the variable index. Frame sizes are taken from the `DeclInfo` the IR
lowering computes for each declaration. Further stacks are used for storing join points and call
stack metadata. The interpreted IR is taken directly from the elab_environment. Whenever possible, we try to switch to native
code by checking for the mangled symbol via dlsym/GetProcAddress, which is also how we can call external functions
(which only works if the file declaring them has already been compiled). We always call the "boxed" versions of native
functions, which have a (relatively) homogeneous ABI that we can use without runtime code generation; see also
`call/lookup_symbol` below.

*/
#include <string>
#include <vector>
#include <shared_mutex>
#ifdef LEAN_WINDOWS
#include <windows.h>
#include <psapi.h>
#else
#include <dlfcn.h>
#endif
#include "library/ir_interpreter.h"
#include "runtime/flet.h"
#include "runtime/apply.h"
#include "runtime/interrupt.h"
#include "runtime/io.h"
#include "runtime/option_ref.h"
#include "runtime/array_ref.h"
#include "kernel/trace.h"
#include "library/constants.h"
#include "library/time_task.h"
#include "library/ir_types.h"
#include "library/init_attribute.h"
#include "util/nat.h"
#include "util/option_declarations.h"
#include "util/name_hash_map.h"

#ifndef LEAN_DEFAULT_INTERPRETER_PREFER_NATIVE
#define LEAN_DEFAULT_INTERPRETER_PREFER_NATIVE true
#endif

namespace lean {
namespace ir {
// C++ wrappers of Lean data types

typedef object_ref lit_val;
typedef object_ref ctor_info;

type to_type(object * obj) {
    if (!is_scalar(obj)) throw exception("unsupported IRType");
    else return static_cast<type>(unbox(obj));
}
type cnstr_get_type(object_ref const & o, unsigned i) { return to_type(cnstr_get(o.raw(), i)); }

bool arg_is_irrelevant(arg const & a) { return is_scalar(a.raw()); }
var_id const & arg_var_id(arg const & a) { lean_assert(!arg_is_irrelevant(a)); return cnstr_get_ref_t<var_id>(a, 0); }

enum class lit_val_kind { Num, Str };
lit_val_kind lit_val_tag(lit_val const & l) { return static_cast<lit_val_kind>(cnstr_tag(l.raw())); }
nat const & lit_val_num(lit_val const & l) { lean_assert(lit_val_tag(l) == lit_val_kind::Num); return cnstr_get_ref_t<nat>(l, 0); }
string_ref const & lit_val_str(lit_val const & l) { lean_assert(lit_val_tag(l) == lit_val_kind::Str); return cnstr_get_ref_t<string_ref>(l, 0); }

nat const & ctor_info_tag(ctor_info const & c) { return cnstr_get_ref_t<nat>(c, 1); }
nat const & ctor_info_size(ctor_info const & c) { return cnstr_get_ref_t<nat>(c, 2); }
nat const & ctor_info_usize(ctor_info const & c) { return cnstr_get_ref_t<nat>(c, 3); }
nat const & ctor_info_ssize(ctor_info const & c) { return cnstr_get_ref_t<nat>(c, 4); }

/* Return the only Bool scalar field in an object that has `num_obj_fields` object/usize fields */
static inline bool get_bool_field(object * o, unsigned num_obj_fields) {
    return cnstr_get_uint8(o, sizeof(void*)*num_obj_fields);
}

enum class expr_kind { Ctor, Reset, Reuse, Proj, UProj, SProj, FAp, PAp, Ap, Box, Unbox, Lit, IsShared, IsTaggedPtr };
expr_kind expr_tag(expr const & e) { return static_cast<expr_kind>(cnstr_tag(e.raw())); }
ctor_info const & expr_ctor_info(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Ctor); return cnstr_get_ref_t<ctor_info>(e, 0); }
array_ref<arg> const & expr_ctor_args(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Ctor); return cnstr_get_ref_t<array_ref<arg>>(e, 1); }
nat const & expr_reset_num_objs(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Reset); return cnstr_get_ref_t<nat>(e, 0); }
var_id const & expr_reset_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Reset); return cnstr_get_ref_t<var_id>(e, 1); }
var_id const & expr_reuse_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Reuse); return cnstr_get_ref_t<var_id>(e, 0); }
ctor_info const & expr_reuse_ctor(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Reuse); return cnstr_get_ref_t<ctor_info>(e, 1); }
bool expr_reuse_update_header(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Reuse); return get_bool_field(e.raw(), 3); }
array_ref<arg> const & expr_reuse_args(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Reuse); return cnstr_get_ref_t<array_ref<arg>>(e, 2); }
nat const & expr_proj_idx(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Proj); return cnstr_get_ref_t<nat>(e, 0); }
var_id const & expr_proj_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Proj); return cnstr_get_ref_t<var_id>(e, 1); }
nat const & expr_uproj_idx(expr const & e) { lean_assert(expr_tag(e) == expr_kind::UProj); return cnstr_get_ref_t<nat>(e, 0); }
var_id const & expr_uproj_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::UProj); return cnstr_get_ref_t<var_id>(e, 1); }
nat const & expr_sproj_idx(expr const & e) { lean_assert(expr_tag(e) == expr_kind::SProj); return cnstr_get_ref_t<nat>(e, 0); }
nat const & expr_sproj_offset(expr const & e) { lean_assert(expr_tag(e) == expr_kind::SProj); return cnstr_get_ref_t<nat>(e, 1); }
var_id const & expr_sproj_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::SProj); return cnstr_get_ref_t<var_id>(e, 2); }
fun_id const & expr_fap_fun(expr const & e) { lean_assert(expr_tag(e) == expr_kind::FAp); return cnstr_get_ref_t<fun_id>(e, 0); }
array_ref<arg> const & expr_fap_args(expr const & e) { lean_assert(expr_tag(e) == expr_kind::FAp); return cnstr_get_ref_t<array_ref<arg>>(e, 1); }
fun_id const & expr_pap_fun(expr const & e) { lean_assert(expr_tag(e) == expr_kind::PAp); return cnstr_get_ref_t<name>(e, 0); }
array_ref<arg> const & expr_pap_args(expr const & e) { lean_assert(expr_tag(e) == expr_kind::PAp); return cnstr_get_ref_t<array_ref<arg>>(e, 1); }
var_id const & expr_ap_fun(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Ap); return cnstr_get_ref_t<var_id>(e, 0); }
array_ref<arg> const & expr_ap_args(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Ap); return cnstr_get_ref_t<array_ref<arg>>(e, 1); }
type expr_box_type(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Box); return cnstr_get_type(e, 0); }
var_id const & expr_box_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Box); return cnstr_get_ref_t<var_id>(e, 1); }
var_id const & expr_unbox_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Unbox); return cnstr_get_ref_t<var_id>(e, 0); }
lit_val const & expr_lit_val(expr const & e) { lean_assert(expr_tag(e) == expr_kind::Lit); return cnstr_get_ref_t<lit_val>(e, 0); }
var_id const & expr_is_shared_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::IsShared); return cnstr_get_ref_t<var_id>(e, 0); }
var_id const & expr_is_tagged_ptr_obj(expr const & e) { lean_assert(expr_tag(e) == expr_kind::IsTaggedPtr); return cnstr_get_ref_t<var_id>(e, 0); }

typedef object_ref param;
var_id const & param_var(param const & p) { return cnstr_get_ref_t<var_id>(p, 0); }
bool param_borrow(param const & p) { return get_bool_field(p.raw(), 2); }
type param_type(param const & p) { return cnstr_get_type(p, 1); }

typedef object_ref alt_core;
enum class alt_core_kind { Ctor, Default };
alt_core_kind alt_core_tag(alt_core const & a) { return static_cast<alt_core_kind>(cnstr_tag(a.raw())); }
ctor_info const & alt_core_ctor_info(alt_core const & a) { lean_assert(alt_core_tag(a) == alt_core_kind::Ctor); return cnstr_get_ref_t<ctor_info>(a, 0); }
fn_body const & alt_core_ctor_cont(alt_core const & a) { lean_assert(alt_core_tag(a) == alt_core_kind::Ctor); return cnstr_get_ref_t<fn_body>(a, 1); }
fn_body const & alt_core_default_cont(alt_core const & a) { lean_assert(alt_core_tag(a) == alt_core_kind::Default); return cnstr_get_ref_t<fn_body>(a, 0); }

enum class fn_body_kind { VDecl, JDecl, Set, SetTag, USet, SSet, Inc, Dec, Del, Case, Ret, Jmp, Unreachable };
fn_body_kind fn_body_tag(fn_body const & a) { return is_scalar(a.raw()) ? static_cast<fn_body_kind>(unbox(a.raw())) : static_cast<fn_body_kind>(cnstr_tag(a.raw())); }
var_id const & fn_body_vdecl_var(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::VDecl); return cnstr_get_ref_t<var_id>(b, 0); }
type fn_body_vdecl_type(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::VDecl); return cnstr_get_type(b, 1); }
expr const & fn_body_vdecl_expr(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::VDecl); return cnstr_get_ref_t<expr>(b, 2); }
fn_body const & fn_body_vdecl_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::VDecl); return cnstr_get_ref_t<fn_body>(b, 3); }
jp_id const & fn_body_jdecl_id(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::JDecl); return cnstr_get_ref_t<jp_id>(b, 0); }
array_ref<param> const & fn_body_jdecl_params(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::JDecl); return cnstr_get_ref_t<array_ref<param>>(b, 1); }
fn_body const & fn_body_jdecl_body(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::JDecl); return cnstr_get_ref_t<fn_body>(b, 2); }
fn_body const & fn_body_jdecl_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::JDecl); return cnstr_get_ref_t<fn_body>(b, 3); }
var_id const & fn_body_set_var(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Set); return cnstr_get_ref_t<var_id>(b, 0); }
nat const & fn_body_set_idx(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Set); return cnstr_get_ref_t<nat>(b, 1); }
arg const & fn_body_set_arg(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Set); return cnstr_get_ref_t<arg>(b, 2); }
fn_body const & fn_body_set_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Set); return cnstr_get_ref_t<fn_body>(b, 3); }
var_id const & fn_body_set_tag_var(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SetTag); return cnstr_get_ref_t<var_id>(b, 0); }
nat const & fn_body_set_tag_cidx(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SetTag); return cnstr_get_ref_t<nat>(b, 1); }
fn_body const & fn_body_set_tag_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SetTag); return cnstr_get_ref_t<fn_body>(b, 2); }
var_id const & fn_body_uset_target(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::USet); return cnstr_get_ref_t<var_id>(b, 0); }
nat const & fn_body_uset_idx(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::USet); return cnstr_get_ref_t<nat>(b, 1); }
var_id const & fn_body_uset_source(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::USet); return cnstr_get_ref_t<var_id>(b, 2); }
fn_body const & fn_body_uset_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::USet); return cnstr_get_ref_t<fn_body>(b, 3); }
var_id const & fn_body_sset_target(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SSet); return cnstr_get_ref_t<var_id>(b, 0); }
nat const & fn_body_sset_idx(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SSet); return cnstr_get_ref_t<nat>(b, 1); }
nat const & fn_body_sset_offset(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SSet); return cnstr_get_ref_t<nat>(b, 2); }
var_id const & fn_body_sset_source(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SSet); return cnstr_get_ref_t<var_id>(b, 3); }
type fn_body_sset_type(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SSet); return cnstr_get_type(b, 4); }
fn_body const & fn_body_sset_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::SSet); return cnstr_get_ref_t<fn_body>(b, 5); }
var_id const & fn_body_inc_var(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Inc); return cnstr_get_ref_t<var_id>(b, 0); }
nat const & fn_body_inc_val(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Inc); return cnstr_get_ref_t<nat>(b, 1); }
fn_body const & fn_body_inc_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Inc); return cnstr_get_ref_t<fn_body>(b, 2); }
var_id const & fn_body_dec_var(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Dec); return cnstr_get_ref_t<var_id>(b, 0); }
nat const & fn_body_dec_val(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Dec); return cnstr_get_ref_t<nat>(b, 1); }
fn_body const & fn_body_dec_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Dec); return cnstr_get_ref_t<fn_body>(b, 2); }
var_id const & fn_body_del_var(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Del); return cnstr_get_ref_t<var_id>(b, 0); }
fn_body const & fn_body_del_cont(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Del); return cnstr_get_ref_t<fn_body>(b, 1); }
var_id const & fn_body_case_var(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Case); return cnstr_get_ref_t<var_id>(b, 1); }
type fn_body_case_var_type(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Case); return cnstr_get_type(b, 2); }
array_ref<alt_core> const & fn_body_case_alts(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Case); return cnstr_get_ref_t<array_ref<alt_core>>(b, 3); }
arg const & fn_body_ret_arg(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Ret); return cnstr_get_ref_t<arg>(b, 0); }
jp_id const & fn_body_jmp_jp(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Jmp); return cnstr_get_ref_t<jp_id>(b, 0); }
array_ref<arg> const & fn_body_jmp_args(fn_body const & b) { lean_assert(fn_body_tag(b) == fn_body_kind::Jmp); return cnstr_get_ref_t<array_ref<arg>>(b, 1); }

typedef object_ref decl;
enum class decl_kind { Fun, Extern };
decl_kind decl_tag(decl const & a) { return is_scalar(a.raw()) ? static_cast<decl_kind>(unbox(a.raw())) : static_cast<decl_kind>(cnstr_tag(a.raw())); }
fun_id const & decl_fun_id(decl const & b) { return cnstr_get_ref_t<fun_id>(b, 0); }
array_ref<param> const & decl_params(decl const & b) { return cnstr_get_ref_t<array_ref<param>>(b, 1); }
type decl_type(decl const & b) { return cnstr_get_type(b, 2); }
fn_body const & decl_fun_body(decl const & b) {
    if (decl_tag(b) != decl_kind::Fun) {
        throw exception(sstream() << "(interpreter) IR of declaration '" << decl_fun_id(b) << "' not available; this may point to a missing `meta` check in a metaprogram");
    }
    return cnstr_get_ref_t<fn_body>(b, 3);
}
object_ref const & decl_info(decl const & b) { lean_assert(decl_tag(b) == decl_kind::Fun); return cnstr_get_ref_t<object_ref>(b, 4); }
nat const & decl_max_jp(decl const & b) { return cnstr_get_ref_t<nat>(decl_info(b), 1); }
nat const & decl_max_var(decl const & b) { return cnstr_get_ref_t<nat>(decl_info(b), 2); }

extern "C" object * lean_ir_find_env_decl(object * env, object * n);
option_ref<decl> find_ir_decl(elab_environment const & env, name const & n) {
    return option_ref<decl>(lean_ir_find_env_decl(env.to_obj_arg(), n.to_obj_arg()));
}

extern "C" object * lean_ir_find_env_decl_boxed(object * env, object * n);
option_ref<decl> find_ir_decl_boxed(elab_environment const & env, name const & n) {
    return option_ref<decl>(lean_ir_find_env_decl_boxed(env.to_obj_arg(), n.to_obj_arg()));
}

extern "C" double lean_float_of_nat(lean_obj_arg a);
extern "C" float lean_float32_of_nat(lean_obj_arg a);

static name * g_interpreter_prefer_native = nullptr;
DEBUG_CODE(static name * g_interpreter_step = nullptr;)
DEBUG_CODE(static name * g_interpreter_call = nullptr;)

// constants (lacking native declarations) initialized by `lean_run_init`
// We can assume this variable is never written to and read from in parallel; see `enableInitializersExecution`.
static name_hash_map<object *> * g_init_globals;

// reuse the compiler's name mangling to compute native symbol names
/* getSymbolStem (env : Environment) (fn : Name) :  String */
extern "C" obj_res lean_get_symbol_stem(obj_arg env, obj_arg fn);
string_ref get_symbol_stem(elab_environment const & env, name const & fn) {
    return string_ref(lean_get_symbol_stem(env.to_obj_arg(), fn.to_obj_arg()));
}

extern "C" obj_res lean_mk_mangled_boxed_name(obj_arg str);

string_ref mk_mangled_boxed_name(string_ref const & str) {
    return string_ref(lean_mk_mangled_boxed_name(str.to_obj_arg()));
}

extern "C" object * lean_ir_format_fn_body_head(object * b);
std::string format_fn_body_head(fn_body const & b) {
    object_ref s(lean_ir_format_fn_body_head(b.to_obj_arg()));
    return string_to_std(s.raw());
}

static bool type_is_scalar(type t) {
    return t != type::Object && t != type::Tagged && t != type::TObject && t != type::Irrelevant
            && t != type::Void;
}

extern "C" object* lean_get_regular_init_fn_name_for(object* env, object* fn);
optional<name> get_regular_init_fn_name_for(elab_environment const & env, name const & n) {
    return to_optional<name>(lean_get_regular_init_fn_name_for(env.to_obj_arg(), n.to_obj_arg()));
}

extern "C" object* lean_get_export_name_for(object* env, object* fn);
optional<name> get_export_name_for(elab_environment const & env, name const & n) {
    return to_optional<name>(lean_get_export_name_for(env.to_obj_arg(), n.to_obj_arg()));
}

/** \brief Value stored in an interpreter variable slot */
union value {
    // NOTE: the IR type system guarantees that we always access the active union member
    uint64   m_num; // big enough for any unboxed integral type
    static_assert(sizeof(size_t) <= sizeof(uint64), "uint64 should be the largest unboxed type"); // NOLINT
    double   m_float;
    float    m_float32;
    object * m_obj;

    value() {}
    // too convenient to make explicit
    value(uint64 num): m_num(num) {}
    value(object * o): m_obj(o) {}

    // would overlap with `value(uint64)` as a constructor
    static value from_float(double f) {
        value v;
        v.m_float = f;
        return v;
    }

    static value from_float32(float f) {
        value v;
        v.m_float32 = f;
        return v;
    }
};

object * box_t(value v, type t) {
    switch (t) {
    case type::Float:   return box_float(v.m_float);
    case type::Float32: return box_float32(v.m_float32);
    case type::UInt8:   return box(v.m_num);
    case type::UInt16:  return box(v.m_num);
    case type::UInt32:  return box_uint32(v.m_num);
    case type::UInt64:  return box_uint64(v.m_num);
    case type::USize:   return box_size_t(v.m_num);
    case type::Object:
    case type::Tagged:
    case type::TObject:
    case type::Irrelevant:
    case type::Void:
        return v.m_obj;
    case type::Struct:
    case type::Union:
        throw exception("not implemented yet");
    }
    lean_unreachable();
}

value unbox_t(object * o, type t) {
    switch (t) {
    case type::Float:   return value::from_float(unbox_float(o));
    case type::Float32: return value::from_float32(unbox_float32(o));
    case type::UInt8:   return unbox(o);
    case type::UInt16:  return unbox(o);
    case type::UInt32:  return unbox_uint32(o);
    case type::UInt64:  return unbox_uint64(o);
    case type::USize:   return unbox_size_t(o);
    case type::Irrelevant:
    case type::Void:
    case type::Object:
    case type::Tagged:
    case type::TObject:
        break;
    case type::Struct:
    case type::Union:
        throw exception("not implemented yet");
    }
    lean_unreachable();
}

/** \pre Very simple debug output of arbitrary values, should be extended. */
void print_value(tout & ios, value const & v, type t) {
    if (t == type::Float) {
        ios << v.m_float;
    } else if (t == type::Float32) {
        ios << v.m_float32;
    } else if (type_is_scalar(t)) {
        ios << v.m_num;
    } else {
        if (is_scalar(v.m_obj)) {
            ios << unbox(v.m_obj);
        } else if (v.m_obj == nullptr) {
            ios << "0x0"; // confusingly printed as "0" by the default operator<<
        } else {
            // merely following the trace of object addresses is surprisingly helpful for debugging
            ios << v.m_obj;
        }
    }
}

void print_value(tout const & ios, value const & v, type t) {
  return print_value(const_cast<tout &>(ios), v, t);
}

#ifdef LEAN_EMSCRIPTEN
// wasm-llvm/lean-browser: statically linked browser builds have no dynamic symbol table,
// so the build generates a sorted table of every exported Lean symbol (see symtab generator).
extern "C" void * lean_emscripten_lookup_symbol(char const * sym);
#endif

void * lookup_symbol_in_cur_exe(char const * sym) {
#if defined(LEAN_EMSCRIPTEN)
    return lean_emscripten_lookup_symbol(sym);
#elif defined(LEAN_WINDOWS)
    std::vector<HMODULE> hmods(128);
    DWORD bytes_needed;
    lean_always_assert(EnumProcessModules(GetCurrentProcess(), &hmods[0], hmods.size() * sizeof(HMODULE), &bytes_needed));
    unsigned num_mods = bytes_needed / sizeof(HMODULE);
    if (num_mods > hmods.size()) {
        hmods.resize(num_mods);
        lean_always_assert(EnumProcessModules(GetCurrentProcess(), &hmods[0], hmods.size() * sizeof(HMODULE), &bytes_needed));
    } else {
        hmods.resize(num_mods);
    }
    for (HMODULE hmod : hmods) {
        void * addr = reinterpret_cast<void *>(GetProcAddress(hmod, sym));
        if (addr) {
            return addr;
        }
    }
    return nullptr;
#else
    return dlsym(RTLD_DEFAULT, sym);
#endif
}

class interpreter;
LEAN_THREAD_PTR(interpreter, g_interpreter);

struct native_symbol_cache_entry {
    // symbol address; `nullptr` if function does not have native code
    void * m_addr;
    // true iff we chose the boxed version of a function where the IR uses the unboxed version
    bool m_boxed;
};

// Caches native symbol lookup successes _and_ failures; we assume no native code is loaded or
// unloaded after the interpreter is first invoked, so this can be a global cache.
name_hash_map<native_symbol_cache_entry> * g_native_symbol_cache;
std::shared_mutex * g_native_symbol_cache_mutex;

// Upper bound on the heap-allocated interpreter frame stack. Non-tail recursion grows this
// stack instead of the C++ stack, so we cap it to turn runaway recursion into a clear error
// instead of exhausting linear memory.
static constexpr size_t c_max_eval_frames = 1u << 20;
// Tail-call frame reuse defers ref-count ops until the whole tail chain unwinds; cap their
// number so an unbounded mutual-tail-recursion loop fails with a clear error instead of
// growing linear memory forever.
static constexpr size_t c_max_pending_ref_ops = 1u << 20;

class interpreter {
    // stack of IR variable slots
    std::vector<value> m_arg_stack;
    // stack of join points
    std::vector<fn_body const *> m_jp_stack;

    static inline uint32_t checked_u32_index(size_t v, char const * what) {
        if (v > UINT32_MAX) {
            throw exception(sstream() << "interpreter: " << what << " index (" << v << ") exceeds uint32_t limit");
        }
        return static_cast<uint32_t>(v);
    }

    /** \brief A reference-count operation deferred by tail-call frame reuse. */
    struct pending_ref_op {
        object * m_obj;
        uint32_t m_count;
        bool     m_inc;
    };
    static_assert(sizeof(pending_ref_op) == (sizeof(void *) == 8 ? 16 : 12), "pending_ref_op layout");

    /** \brief Explicit heap frame replacing one C++ recursion level of the old evaluator.
        `m_b` is the execution cursor *inside* the body, so a Lean-to-Lean call only pushes
        another `eval_frame` and resumes from `m_b` after the callee returns. */
    struct eval_frame {
        name m_fn;
        // current instruction node
        fn_body const * m_b;
        // entry node of `m_fn`, used to restart self tail recursion
        fn_body const * m_entry;
        // base pointers into the stacks above (narrowed to uint32_t with overflow guards)
        uint32_t m_arg_bp;
        uint32_t m_jp_bp;
        uint32_t m_result_slot;
        // tail-call ref ops owned by this frame (see `m_pending_ops`/`m_pending_segments`)
        uint32_t m_pending_ops_bp;
        uint32_t m_pending_segments_bp;
        // IR type of the result (14 enum values), only used for debug tracing on `Ret`
        uint8_t m_result_type;
        // where the frame result is delivered; `false` for interpreter entry frames
        bool m_has_result_slot;
        // `load` of a nullary constant: cache the result under the original (unchanged) name
        bool m_cache_result;
        bool m_cache_is_scalar;
    };
    static_assert(sizeof(eval_frame) == (sizeof(void *) == 8 ? 48 : 36), "eval_frame layout");

    std::vector<eval_frame> m_call_stack;
    // Reference-count ops produced by tail-call frame reuse, executed when the frame returns.
    std::vector<pending_ref_op> m_pending_ops;
    // Segment boundaries into `m_pending_ops`; one per reused tail call, so segments can be
    // replayed innermost-first while preserving the original order inside each segment.
    std::vector<uint32_t> m_pending_segments;
    elab_environment const & m_env;
    options const & m_opts;
    // if `false`, use IR code where possible
    bool m_prefer_native;
    struct constant_cache_entry {
      bool m_is_scalar;
      value m_val;
    };
    // caches values of nullary functions ("constants")
    name_hash_map<constant_cache_entry> m_constant_cache;
    struct symbol_cache_entry {
        // looking up IR from .oleans is slow enough to warrant its own cache; but as local IR can
        // be backtracked, this cache needs to be local as well.
        decl m_decl;
        native_symbol_cache_entry m_native;
    };
    // caches symbol lookup successes _and_ failures
    name_hash_map<symbol_cache_entry> m_symbol_cache;

    /** \brief Get current stack frame */
    inline eval_frame & get_frame() {
        return m_call_stack.back();
    }

    /** \brief Get reference to stack slot of IR variable (variables are 1-indexed) */
    static inline value & var_slot(eval_frame & f, size_t v, std::vector<value> & stack) {
        size_t i = f.m_arg_bp + v - 1;
        lean_assert(i < stack.size());
        return stack[i];
    }

    /** \brief Get reference to stack slot of IR variable */
    inline value & var(var_id const & v) {
        return var_slot(get_frame(), v.get_small_value(), m_arg_stack);
    }

    /** \brief Get reference to stack slot of a join point */
    inline fn_body const * & get_jp(jp_id const & j) {
        // join points are 1-indexed
        size_t i = get_frame().m_jp_bp + j.get_small_value() - 1;
        lean_assert(i < m_jp_stack.size());
        return m_jp_stack[i];
    }

public:
    template<class T>
    static inline T with_interpreter(elab_environment const & env, options const & opts, name const & fn, std::function<T(interpreter &)> const & f) {
        if (g_interpreter && is_eqp(g_interpreter->m_env, env) && is_eqp(g_interpreter->m_opts, opts)) {
            return f(*g_interpreter);
        } else {
            // We changed threads or the closure was stored and called in a different context.
            time_task t("interpretation", opts, fn);
            scope_trace_env scope_trace(env, opts);
            // the caches contain data from the Environment, so we cannot reuse them when changing it
            interpreter interp(env, opts);
            flet<interpreter *> fl(g_interpreter, &interp);
            return f(interp);
        }
    }

private:
    value eval_arg(arg const & a) {
        // an "irrelevant" argument is type- or proof-erased; we can use an arbitrary value for it
        return arg_is_irrelevant(a) ? box(0) : var(arg_var_id(a));
    }

    /** \brief Allocate constructor object with given tag and arguments */
    object * alloc_ctor(ctor_info const & i, array_ref<arg> const & args) {
        size_t tag = ctor_info_tag(i).get_small_value();
        // number of boxed object fields
        size_t size = ctor_info_size(i).get_small_value();
        // number of unboxed USize fields (whose byte size the IR is ignorant of)
        size_t usize = ctor_info_usize(i).get_small_value();
        // byte size of all other unboxed fields
        size_t ssize = ctor_info_ssize(i).get_small_value();
        if (size == 0 && usize == 0 && ssize == 0) {
            // a constructor without data is optimized to a tagged pointer
            return box(tag);
        } else {
            object *o = alloc_cnstr(tag, size, usize * sizeof(void *) + ssize);
            for (size_t i = 0; i < args.size(); i++) {
                cnstr_set(o, i, eval_arg(args[i]).m_obj);
            }
            return o;
        }
    }

    /** \brief Return closure pointing to interpreter stub taking interpreter data, declaration to be called, and partially
        applied arguments. */
    object * mk_stub_closure(decl const & d, unsigned n, object ** args) {
        unsigned cls_size = 3 + decl_params(d).size();
        object * cls = alloc_closure(get_stub(cls_size), cls_size, 3 + n);
        closure_set(cls, 0, m_env.to_obj_arg());
        closure_set(cls, 1, m_opts.to_obj_arg());
        closure_set(cls, 2, d.to_obj_arg());
        for (unsigned i = 0; i < n ; i++)
            closure_set(cls, 3 + i, args[i]);
        return cls;
    }

    /** \brief Evaluate a non-`FAp` expression to a value. Calls are handled by `eval_expr`. */
    value eval_expr_value(expr const & e, type t) {
        switch (expr_tag(e)) {
            case expr_kind::Ctor:
                return value { alloc_ctor(expr_ctor_info(e), expr_ctor_args(e)) };
            case expr_kind::Reset: { // release fields if unique reference in preparation for `Reuse` below
                object * o = var(expr_reset_obj(e)).m_obj;
                if (is_exclusive(o)) {
                    for (size_t i = 0; i < expr_reset_num_objs(e).get_small_value(); i++) {
                        cnstr_release(o, i);
                    }
                    return o;
                } else {
                    dec_ref(o);
                    return box(0);
                }
            }
            case expr_kind::Reuse: { // reuse dead allocation if possible
                object * o = var(expr_reuse_obj(e)).m_obj;
                // check if `Reset` above had a unique reference it consumed
                if (is_scalar(o)) {
                    // fall back to regular allocation
                    return alloc_ctor(expr_reuse_ctor(e), expr_reuse_args(e));
                } else {
                    // create new constructor object in-place
                    if (expr_reuse_update_header(e)) {
                        cnstr_set_tag(o, ctor_info_tag(expr_reuse_ctor(e)).get_small_value());
                    }
                    for (size_t i = 0; i < expr_reuse_args(e).size(); i++) {
                        cnstr_set(o, i, eval_arg(expr_reuse_args(e)[i]).m_obj);
                    }
                    return o;
                }
            }
            case expr_kind::Proj: // object field access
                return cnstr_get(var(expr_proj_obj(e)).m_obj, expr_proj_idx(e).get_small_value());
            case expr_kind::UProj: // USize field access
                return cnstr_get_usize(var(expr_uproj_obj(e)).m_obj, expr_uproj_idx(e).get_small_value());
            case expr_kind::SProj: { // other unboxed field access
                size_t offset = expr_sproj_idx(e).get_small_value() * sizeof(void *) +
                                expr_sproj_offset(e).get_small_value();
                object * o = var(expr_sproj_obj(e)).m_obj;
                switch (t) {
                    case type::Float: return value::from_float(cnstr_get_float(o, offset));
                    case type::Float32: return value::from_float32(cnstr_get_float32(o, offset));
                    case type::UInt8: return cnstr_get_uint8(o, offset);
                    case type::UInt16: return cnstr_get_uint16(o, offset);
                    case type::UInt32: return cnstr_get_uint32(o, offset);
                    case type::UInt64: return cnstr_get_uint64(o, offset);
                    case type::USize:
                    case type::Irrelevant:
                    case type::Void:
                    case type::Object:
                    case type::Tagged:
                    case type::TObject:
                    case type::Struct:
                    case type::Union:
                        break;
                }
                throw exception("invalid instruction");
            }
            case expr_kind::FAp: // handled by `eval_expr` before dispatching here
                break;
            case expr_kind::PAp: { // unsatured (partial) application of top-level function
                const symbol_cache_entry& sym = lookup_symbol(expr_pap_fun(e));
                if (sym.m_native.m_addr) {
                    // point closure directly at native symbol
                    object * cls = alloc_closure(sym.m_native.m_addr, decl_params(sym.m_decl).size(), expr_pap_args(e).size());
                    for (unsigned i = 0; i < expr_pap_args(e).size(); i++) {
                        closure_set(cls, i, eval_arg(expr_pap_args(e)[i]).m_obj);
                    }
                    return cls;
                } else {
                    // point closure at interpreter stub
                    small_obj_buf args(expr_pap_args(e).size());
                    for (size_t i = 0; i < expr_pap_args(e).size(); i++) {
                        args[i] = eval_arg(expr_pap_args(e)[i]).m_obj;
                    }
                    return mk_stub_closure(sym.m_decl, expr_pap_args(e).size(), args.data());
                }
            }
            case expr_kind::Ap: { // (saturated or unsatured) application of closure; mostly handled by runtime
                // Runtime boundary: `apply_n`/`lean_apply_*` may call a native function that re-enters
                // the interpreter through a stub closure. Each such activation crosses a C++ frame and
                // starts its own `run` segment via `stub_m`; this is intentional and distinct from the
                // fully iterative direct `FAp` path above.
                small_obj_buf args(expr_ap_args(e).size());
                for (size_t i = 0; i < expr_ap_args(e).size(); i++) {
                    args[i] = eval_arg(expr_ap_args(e)[i]).m_obj;
                }
                object * r = apply_n(var(expr_ap_fun(e)).m_obj, expr_ap_args(e).size(), args.data());
                return r;
            }
            case expr_kind::Box: // box unboxed value
                return box_t(var(expr_box_obj(e)).m_num, expr_box_type(e));
            case expr_kind::Unbox: // unbox boxed value
                return unbox_t(var(expr_unbox_obj(e)).m_obj, t);
            case expr_kind::Lit: // load numeric or string literal
                switch (lit_val_tag(expr_lit_val(e))) {
                    case lit_val_kind::Num: {
                        nat const & n = lit_val_num(expr_lit_val(e));
                        switch (t) {
                            case type::Float:
                                lean_inc(n.raw());
                                return value::from_float(lean_float_of_nat(n.raw()));
                            case type::Float32:
                                lean_inc(n.raw());
                                return value::from_float32(lean_float32_of_nat(n.raw()));
                            case type::UInt8:
                            case type::UInt16:
                            case type::UInt32:
                            case type::USize:
                                return lean_usize_of_nat(n.raw());
                            case type::UInt64:
                                return lean_uint64_of_nat(n.raw());
                            // `nat` literal
                            case type::Object:
                            case type::Tagged:
                            case type::TObject:
                                return n.to_obj_arg();
                            case type::Irrelevant:
                            case type::Void:
                                break;
                            case type::Union:
                            case type::Struct:
                                break;
                        }
                        throw exception("invalid instruction");
                    }
                    case lit_val_kind::Str:
                        return lit_val_str(expr_lit_val(e)).to_obj_arg();
                }
                break;
            case expr_kind::IsShared:
                return !is_exclusive(var(expr_is_shared_obj(e)).m_obj);
            case expr_kind::IsTaggedPtr:
                return !is_scalar(var(expr_is_tagged_ptr_obj(e)).m_obj);
        }
        throw exception(sstream() << "unexpected instruction kind " << static_cast<unsigned>(expr_tag(e)));
    }

    /** \brief Fast path for saturated `Ap` targeting an interpreter stub closure in the same
        environment/options. Pushes the callee frame directly onto `m_call_stack` instead of
        bouncing through `apply_n -> stub_k_aux -> stub_m_aux -> with_interpreter -> stub_m -> run`.
        Returns `true` if a frame was pushed, or `false` to fall back to `apply_n`. */
    bool begin_stub_ap(expr const & e, size_t dest_var) {
        object * cls = var(expr_ap_fun(e)).m_obj;
        if (is_scalar(cls) || !is_closure(cls) || !is_stub_fn(closure_fun(cls))) {
            return false;
        }
        unsigned fixed = closure_num_fixed(cls);
        unsigned arity = closure_arity(cls);
        size_t n = expr_ap_args(e).size();
        if (fixed < 3 || static_cast<size_t>(fixed) + n != arity) {
            return false;
        }
        object * raw_env = closure_get(cls, 0);
        object * raw_opts = closure_get(cls, 1);
        if (raw_env != m_env.raw() || raw_opts != m_opts.raw()) {
            return false;
        }
        object * raw_decl = closure_get(cls, 2);
        if (decl_tag(TO_REF(decl, raw_decl)) != decl_kind::Fun) {
            return false;
        }
        // Mirror `apply_exact` / `lean_apply_*` ownership rules: `cls` is consumed by `Ap`.
        // Fixed args 0..2 are (env, opts, decl); fixed args 3..fixed-1 and incoming `args`
        // are transferred (owned) to the callee frame.
        size_t old_size = m_arg_stack.size();
        bool excl = is_exclusive(cls);
        if (excl) {
            for (unsigned i = 3; i < fixed; i++) {
                m_arg_stack.push_back(closure_get(cls, i));
            }
            for (size_t i = 0; i < n; i++) {
                m_arg_stack.push_back(eval_arg(expr_ap_args(e)[i]).m_obj);
            }
            lean_free_object(cls);
            dec(raw_env);
            dec(raw_opts);
        } else {
            for (unsigned i = 3; i < fixed; i++) {
                object * a = closure_get(cls, i);
                inc(a);
                m_arg_stack.push_back(a);
            }
            for (size_t i = 0; i < n; i++) {
                m_arg_stack.push_back(eval_arg(expr_ap_args(e)[i]).m_obj);
            }
            inc(raw_decl);
            dec_ref(cls);
        }
        decl d(raw_decl);
        push_eval_frame(d, old_size, true, dest_var, type::TObject, false, false);
        // `eval_frame` keeps raw pointers `m_b`/`m_entry` into `d`'s body. If `d` is not already
        // pinned by `m_symbol_cache`, defer its `dec` until the callee frame returns (or unwinds).
        auto cached = m_symbol_cache.find(decl_fun_id(d));
        bool pinned = (cached != m_symbol_cache.end() && cached->second.m_decl.raw() == d.raw());
        if (!pinned) {
            if (m_pending_ops.size() >= c_max_pending_ref_ops) {
                throw exception(sstream() << "interpreter: deferred tail-call reference-count ops limit ("
                                          << c_max_pending_ref_ops << ") exceeded; call is too deep");
            }
            uint32_t ops_mark = checked_u32_index(m_pending_ops.size(), "pending_ops");
            m_pending_ops.push_back(pending_ref_op { raw_decl, 1, false });
            m_pending_segments.push_back(ops_mark);
            (void)d.steal();
        }
        return true;
    }

    /** \brief Evaluate `e` in the current (top) frame.
        Returns `true` and sets `out` when the value is immediately available. Returns `false`
        when evaluating a call/constant had to push a new frame; the value is then delivered
        into variable slot `dest_var` of the current frame when that frame returns, and the
        caller must let the trampoline (`run`) take over. */
    bool eval_expr(expr const & e, type t, size_t dest_var, value & out) {
        if (expr_tag(e) == expr_kind::FAp) {
            if (expr_fap_args(e).size()) {
                return begin_call(expr_fap_fun(e), expr_fap_args(e), dest_var, out);
            } else {
                // nullary function ("constant")
                return begin_load(expr_fap_fun(e), t, dest_var, out);
            }
        }
        if (expr_tag(e) == expr_kind::Ap && begin_stub_ap(e, dest_var)) {
            return false;
        }
        out = eval_expr_value(e, t);
        return true;
    }

    /** \brief Call `fn` with `args`, either synchronously (native code) or by pushing a frame.
        Returns `true` with `out` for the native path and `false` after pushing a frame. */
    struct small_obj_buf {
        static constexpr size_t c_inline_cap = 16;
        object * m_inline[c_inline_cap];
        std::vector<object *> m_heap;
        object ** m_data;
        explicit small_obj_buf(size_t n) {
            if (n <= c_inline_cap) {
                m_data = m_inline;
            } else {
                m_heap.resize(n);
                m_data = m_heap.data();
            }
        }
        small_obj_buf(small_obj_buf const &) = delete;
        small_obj_buf & operator=(small_obj_buf const &) = delete;
        object ** data() { return m_data; }
        object * & operator[](size_t i) { return m_data[i]; }
    };

    bool begin_call(name const & fn, array_ref<arg> const & args, size_t dest_var, value & out) {
        const symbol_cache_entry& e = lookup_symbol(fn);
        type t = decl_type(e.m_decl);
        if (e.m_native.m_addr) {
            small_obj_buf args2(args.size());
            for (size_t i = 0; i < args.size(); i++) {
                type pt = param_type(decl_params(e.m_decl)[i]);
                args2[i] = box_t(eval_arg(args[i]), pt);
                if (e.m_native.m_boxed && param_borrow(decl_params(e.m_decl)[i])) {
                    // A boxed wrapper would decrement borrowed parameters, so we compensate for
                    // the ownership the IR would have kept.
                    lean_assert(!type_is_scalar(pt));
                    inc(args2[i]);
                }
            }
            push_meta_frame(e.m_decl, m_arg_stack.size());
            lean_assert(!type_is_scalar(t) || e.m_native.m_boxed);
            object * o = curry(e.m_native.m_addr, args.size(), args2.data());
            if (type_is_scalar(t)) {
                // NOTE: this unboxing does not exist in the IR, so we should manually consume `o`
                out = unbox_t(o, t);
                lean_dec(o);
            } else {
                out = o;
            }
            pop_meta_frame(out, t);
            return true;
        }

        if (decl_tag(e.m_decl) == decl_kind::Extern) {
            throw_extern_without_native(fn);
        }
        // evaluate args in the caller frame, then push a callee frame
        size_t old_size = m_arg_stack.size();
        for (const auto & arg : args) {
            m_arg_stack.push_back(eval_arg(arg));
        }
        push_eval_frame(e.m_decl, old_size, true, dest_var, t, false, false);
        return false;
    }

    /** \brief Evaluate nullary function `fn`; see `load` for the synchronous variant. */
    bool begin_load(name const & fn, type t, size_t dest_var, value & out) {
        auto cached_entry = m_constant_cache.find(fn);
        if (cached_entry != m_constant_cache.end()) {
            out = cached_entry->second.m_val;
            return true;
        }
        auto o_entry = g_init_globals->find(fn);
        if (o_entry != g_init_globals->end()) {
            // persistent, so no `inc` needed
            auto o = o_entry->second;
            out = type_is_scalar(t) ? unbox_t(o, t) : value(o);
            return true;
        }

        const symbol_cache_entry& e = lookup_symbol(fn);
        if (e.m_native.m_addr) {
            out = load_native_constant(e, t);
            return true;
        }
        check_loadable_body(fn, e);
        push_eval_frame(e.m_decl, m_arg_stack.size(), true, dest_var, t, true, type_is_scalar(t));
        return false;
    }

    void throw_extern_without_native(name const & fn) {
        string_ref mangled = get_symbol_stem(m_env, fn);
        string_ref boxed_mangled = mk_mangled_boxed_name(mangled);
        throw exception(sstream() << "Could not find native implementation of external declaration '" << fn
                                  << "' (symbols '" << boxed_mangled.data() << "' or '" << mangled.data() << "').\n"
                                  << "For declarations from `Init`, `Std`, or `Lean`, you need to set `supportInterpreter := true` "
                                  << "in the relevant `lean_exe` statement in your `lakefile.lean`.");
    }

    value load_native_constant(symbol_cache_entry const & e, type t) {
        // we can assume that all native code has been initialized (see e.g. `evalConst`)
        // constants do not have boxed wrappers, but we'll survive
        switch (t) {
            case type::Float: return value::from_float(*static_cast<double *>(e.m_native.m_addr));
            case type::Float32: return value::from_float32(*static_cast<float *>(e.m_native.m_addr));
            case type::UInt8: return *static_cast<uint8 *>(e.m_native.m_addr);
            case type::UInt16: return *static_cast<uint16 *>(e.m_native.m_addr);
            case type::UInt32: return *static_cast<uint32 *>(e.m_native.m_addr);
            case type::UInt64: return *static_cast<uint64 *>(e.m_native.m_addr);
            case type::USize: return *static_cast<size_t *>(e.m_native.m_addr);
            case type::Object:
            case type::Tagged:
            case type::TObject:
            case type::Irrelevant:
            case type::Void:
                return *static_cast<object **>(e.m_native.m_addr);
            case type::Struct:
            case type::Union:
                throw exception("not implemented yet");
        }
        lean_unreachable();
    }

    void check_loadable_body(name const & fn, symbol_cache_entry const & e) {
        // no native code, so might be part of the current module
        if (get_regular_init_fn_name_for(m_env, fn)) {
            // We don't know whether `[init]` decls can be re-executed, so let's not.
            throw exception(sstream() << "cannot evaluate `[init]` declaration '" << fn << "' in the same module");
        }
        // `Unreachable` can be from `mkDummyExternDecl`, which may mean that we failed to run the
        // initializer, suggesting some incorrect `meta` phase setup. Let's make sure we give a
        // better signal than a segfault in that case.
        if (fn_body_tag(decl_fun_body(e.m_decl)) == fn_body_kind::Unreachable) {
            throw exception(sstream() << "interpreter: cannot evaluate '" << fn
                << "', its IR body is unreachable (likely a dummy extern from incorrect `meta` phase setup)");
        }
    }

    void check_system() {
        try {
            lean::check_system("interpreter");
        } catch (stack_space_exception & ex) {
            sstream ss;
            ss << ex.what() << "\n";
            ss << "interpreter stacktrace:\n";
            for (unsigned i = 0; i < m_call_stack.size(); i++) {
                ss << "#" << (i + 1) << " " << m_call_stack[m_call_stack.size() - i - 1].m_fn << "\n";
            }
            throw throwable(ss);
        }
    }

    /** \brief Drive the explicit frame stack until the frame at `base` returns.
        Frames above `base` were pushed by this invocation; frames below it belong to an
        enclosing interpreter entry (e.g. a native C++ function calling back into `#eval`). */
    value run(size_t base) {
        struct unwind_guard {
            interpreter & m_interp;
            size_t m_base;
            size_t m_arg_bp;
            size_t m_jp_bp;
            size_t m_pending_ops_bp;
            size_t m_pending_segments_bp;
            bool m_active;
            ~unwind_guard() {
                if (!m_active) return;
                // Drain deferred `Dec` ops from reused tail calls before truncating stacks so
                // objects owned by overwritten caller frames are not leaked on exception unwind.
                for (size_t s = m_interp.m_pending_segments.size(); s > m_pending_segments_bp; ) {
                    --s;
                    size_t start = m_interp.m_pending_segments[s];
                    size_t end = (s + 1 < m_interp.m_pending_segments.size())
                                     ? m_interp.m_pending_segments[s + 1]
                                     : m_interp.m_pending_ops.size();
                    for (size_t i = start; i < end; i++) {
                        pending_ref_op const & op = m_interp.m_pending_ops[i];
                        if (!op.m_inc) {
                            for (size_t k = 0; k < op.m_count; k++) {
                                dec(op.m_obj);
                            }
                        }
                    }
                }
                m_interp.m_pending_ops.resize(m_pending_ops_bp);
                m_interp.m_pending_segments.resize(m_pending_segments_bp);
                m_interp.m_arg_stack.resize(m_arg_bp);
                m_interp.m_jp_stack.resize(m_jp_bp);
                m_interp.m_call_stack.resize(m_base);
            }
        };
        value result { box(0) };
        if (m_call_stack.size() <= base) return result;
        eval_frame const & root = m_call_stack[base];
        unwind_guard guard {
            *this,
            base,
            root.m_arg_bp,
            root.m_jp_bp,
            root.m_pending_ops_bp,
            root.m_pending_segments_bp,
            true
        };
        while (m_call_stack.size() > base) {
            size_t fi = m_call_stack.size() - 1;
            eval_frame & f = m_call_stack[fi];
            fn_body const & b = *f.m_b;
            DEBUG_CODE(lean_trace(*g_interpreter_step,
                                  tout() << std::string(m_call_stack.size(), ' ') << format_fn_body_head(b) << "\n";);)
            switch (fn_body_tag(b)) {
                case fn_body_kind::VDecl: { // variable declaration
                    expr const & e = fn_body_vdecl_expr(b);
                    fn_body const & cont = fn_body_vdecl_cont(b);
                    var_id const & vdecl_var = fn_body_vdecl_var(b);
                    // self tail recursion: copy argument values to parameter slots and restart
                    if (expr_tag(e) == expr_kind::FAp && expr_fap_fun(e) == f.m_fn &&
                        fn_body_tag(cont) == fn_body_kind::Ret && !arg_is_irrelevant(fn_body_ret_arg(cont)) &&
                        arg_var_id(fn_body_ret_arg(cont)) == vdecl_var) {
                        array_ref<arg> const & args = expr_fap_args(e);
                        // argument and parameter slots may overlap, so first copy arguments to end of stack
                        size_t old_size = m_arg_stack.size();
                        for (const auto & arg : args) {
                            m_arg_stack.push_back(eval_arg(arg));
                        }
                        // now copy to parameter slots
                        for (size_t i = 0; i < args.size(); i++) {
                            m_arg_stack[f.m_arg_bp + i] = m_arg_stack[old_size + i];
                        }
                        m_arg_stack.resize(old_size);
                        f.m_b = f.m_entry;
                        check_system();
                        break;
                    }
                    // general tail call: reuse this frame in place and defer any ref-count ops
                    if (try_tail_reuse(e, cont, vdecl_var.get_small_value(), f)) {
                        break;
                    }
                    // ordinary evaluation; may push a callee frame
                    f.m_b = &cont;
                    value v;
                    bool have_value = eval_expr(e, fn_body_vdecl_type(b), vdecl_var.get_small_value(), v);
                    if (have_value) {
                        // NOTE: `var` must be called *after* `eval_expr` because the stack may get resized
                        // and invalidate the pointer
                        var(vdecl_var) = v;
                        DEBUG_CODE(lean_trace(*g_interpreter_step,
                                              tout() << std::string(m_call_stack.size(), ' ') << "=> x_";
                                              tout() << vdecl_var.get_small_value() << " = ";
                                              print_value(tout(), var(vdecl_var), fn_body_vdecl_type(b));
                                              tout() << "\n";);)
                    }
                    break;
                }
                case fn_body_kind::JDecl: { // join-point declaration; store in stack slot just like variables
                    get_jp(fn_body_jdecl_id(b)) = f.m_b;
                    f.m_b = &fn_body_jdecl_cont(b);
                    break;
                }
                case fn_body_kind::Set: { // set boxed field of unique reference
                    object * o = var(fn_body_set_var(b)).m_obj;
                    lean_assert(is_exclusive(o));
                    cnstr_set(o, fn_body_set_idx(b).get_small_value(), eval_arg(fn_body_set_arg(b)).m_obj);
                    f.m_b = &fn_body_set_cont(b);
                    break;
                }
                case fn_body_kind::SetTag: { // set constructor tag of unique reference
                    object * o = var(fn_body_set_tag_var(b)).m_obj;
                    lean_assert(is_exclusive(o));
                    cnstr_set_tag(o, fn_body_set_tag_cidx(b).get_small_value());
                    f.m_b = &fn_body_set_tag_cont(b);
                    break;
                }
                case fn_body_kind::USet: { // set USize field of unique reference
                    object * o = var(fn_body_uset_target(b)).m_obj;
                    lean_assert(is_exclusive(o));
                    cnstr_set_usize(o, fn_body_uset_idx(b).get_small_value(), var(fn_body_uset_source(b)).m_num);
                    f.m_b = &fn_body_uset_cont(b);
                    break;
                }
                case fn_body_kind::SSet: { // set other unboxed field of unique reference
                    object * o = var(fn_body_sset_target(b)).m_obj;
                    size_t offset = fn_body_sset_idx(b).get_small_value() * sizeof(void *) +
                                    fn_body_sset_offset(b).get_small_value();
                    value v = var(fn_body_sset_source(b));
                    lean_assert(is_exclusive(o));
                    switch (fn_body_sset_type(b)) {
                        case type::Float: cnstr_set_float(o, offset, v.m_float); break;
                        case type::Float32: cnstr_set_float32(o, offset, v.m_float32); break;
                        case type::UInt8: cnstr_set_uint8(o, offset, v.m_num); break;
                        case type::UInt16: cnstr_set_uint16(o, offset, v.m_num); break;
                        case type::UInt32: cnstr_set_uint32(o, offset, v.m_num); break;
                        case type::UInt64: cnstr_set_uint64(o, offset, v.m_num); break;
                        case type::USize:
                        case type::Irrelevant:
                        case type::Void:
                        case type::Object:
                        case type::Tagged:
                        case type::TObject:
                        case type::Struct:
                        case type::Union:
                            throw exception(sstream() << "invalid instruction");
                    }
                    f.m_b = &fn_body_sset_cont(b);
                    break;
                }
                case fn_body_kind::Inc: // increment reference counter
                    inc(var(fn_body_inc_var(b)).m_obj, fn_body_inc_val(b).get_small_value());
                    f.m_b = &fn_body_inc_cont(b);
                    break;
                case fn_body_kind::Dec: { // decrement reference counter
                    size_t n = fn_body_dec_val(b).get_small_value();
                    for (size_t i = 0; i < n; i++) {
                        dec(var(fn_body_dec_var(b)).m_obj);
                    }
                    f.m_b = &fn_body_dec_cont(b);
                    break;
                }
                case fn_body_kind::Del: // delete object of unique reference
                    lean_del_object(var(fn_body_del_var(b)).m_obj);
                    f.m_b = &fn_body_del_cont(b);
                    break;
                case fn_body_kind::Case: { // branch according to constructor tag
                    array_ref<alt_core> const & alts = fn_body_case_alts(b);
                    unsigned tag;
                    value v = var(fn_body_case_var(b));
                    if (type_is_scalar(fn_body_case_var_type(b))) {
                        tag = v.m_num;
                    } else {
                        tag = lean_obj_tag(v.m_obj);
                    }
                    for (alt_core const & a : alts) {
                        switch (alt_core_tag(a)) {
                            case alt_core_kind::Ctor:
                                if (tag == ctor_info_tag(alt_core_ctor_info(a)).get_small_value()) {
                                    f.m_b = &alt_core_ctor_cont(a);
                                    goto done;
                                }
                                break;
                            case alt_core_kind::Default:
                                f.m_b = &alt_core_default_cont(a);
                                goto done;
                        }
                    }
                    throw exception("incomplete case");
                    done: break;
                }
                case fn_body_kind::Ret: {
                    value r = eval_arg(fn_body_ret_arg(b));
                    // Deferred tail-call ref ops run before the result is delivered, replaying
                    // the original nested call order: innermost segment first, each in order.
                    for (size_t s = m_pending_segments.size(); s > f.m_pending_segments_bp; ) {
                        --s;
                        size_t start = m_pending_segments[s];
                        size_t end = (s + 1 < m_pending_segments.size()) ? m_pending_segments[s + 1]
                                                                        : m_pending_ops.size();
                        for (size_t i = start; i < end; i++) {
                            pending_ref_op const & op = m_pending_ops[i];
                            if (op.m_inc) {
                                inc(op.m_obj, op.m_count);
                            } else {
                                for (size_t k = 0; k < op.m_count; k++) {
                                    dec(op.m_obj);
                                }
                            }
                        }
                    }
                    m_pending_ops.resize(f.m_pending_ops_bp);
                    m_pending_segments.resize(f.m_pending_segments_bp);
                    if (f.m_cache_result) {
                        m_constant_cache.insert({ f.m_fn, constant_cache_entry { f.m_cache_is_scalar, r } });
                    }
                    bool is_root = fi == base;
                    lean_assert(is_root || f.m_has_result_slot);
                    size_t result_slot = f.m_result_slot;
                    DEBUG_CODE(type result_type = static_cast<type>(f.m_result_type);)
                    m_arg_stack.resize(f.m_arg_bp);
                    m_jp_stack.resize(f.m_jp_bp);
                    m_call_stack.pop_back();
                    DEBUG_CODE({
                        lean_trace(*g_interpreter_call,
                                   tout() << std::string(m_call_stack.size(), ' ')
                                          << "=> ";
                                   print_value(tout(), r, result_type);
                                   tout() << "\n";);
                    });
                    if (is_root) {
                        result = r;
                    } else {
                        var_slot(get_frame(), result_slot, m_arg_stack) = r;
                    }
                    break;
                }
                case fn_body_kind::Jmp: { // jump to join-point
                    fn_body const & jp = *get_jp(fn_body_jmp_jp(b));
                    lean_assert(fn_body_jdecl_params(jp).size() == fn_body_jmp_args(b).size());
                    for (size_t i = 0; i < fn_body_jdecl_params(jp).size(); i++) {
                        var(param_var(fn_body_jdecl_params(jp)[i])) = eval_arg(fn_body_jmp_args(b)[i]);
                    }
                    f.m_b = &fn_body_jdecl_body(jp);
                    break;
                }
                case fn_body_kind::Unreachable:
                    throw exception("unreachable code");
            }
        }
        guard.m_active = false;
        return result;
    }

    /** \brief Try to reuse `f` in place for a tail call `e`.
        Matches a saturated `FAp` to interpreted code whose continuation is a linear chain of
        pure `Inc`/`Dec` nodes ending in `ret <result_var>`. The ref-count ops are deferred into
        a pending segment so the caller's argument slots can be overwritten safely. */
    bool try_tail_reuse(expr const & e, fn_body const & cont, size_t result_var, eval_frame & f) {
        // Cached constants must keep `m_fn` for their cache key; do not reuse their entry frame.
        if (f.m_cache_result) return false;
        if (expr_tag(e) != expr_kind::FAp) return false;
        array_ref<arg> const & args = expr_fap_args(e);
        if (args.size() == 0) return false;

        // Validate the continuation first so the common non-tail call skips the symbol lookup.
        size_t ops_mark = m_pending_ops.size();
        fn_body const * cur = &cont;
        bool matched = false;
        while (true) {
            fn_body_kind tag = fn_body_tag(*cur);
            if (tag == fn_body_kind::Ret) {
                arg const & r = fn_body_ret_arg(*cur);
                matched = !arg_is_irrelevant(r) && arg_var_id(r).get_small_value() == result_var;
                break;
            }
            if (tag != fn_body_kind::Inc && tag != fn_body_kind::Dec) {
                break;
            }
            bool is_inc = tag == fn_body_kind::Inc;
            var_id const & v = is_inc ? fn_body_inc_var(*cur) : fn_body_dec_var(*cur);
            if (v.get_small_value() == result_var) {
                // releasing the value we are about to return is not a safe tail call
                break;
            }
            nat const & n = is_inc ? fn_body_inc_val(*cur) : fn_body_dec_val(*cur);
            object * obj = var(v).m_obj;
            // Tagged scalars (`is_scalar`) make `inc`/`dec` a no-op; skipping them keeps
            // mutual tail recursion on small `Nat`/`Bool` strictly O(1) in heap frames/ops.
            if (!is_scalar(obj)) {
                size_t cnt = n.get_small_value();
                if (cnt > UINT32_MAX) {
                    m_pending_ops.resize(ops_mark);
                    return false;
                }
                if (m_pending_ops.size() >= c_max_pending_ref_ops) {
                    m_pending_ops.resize(ops_mark);
                    throw exception(sstream() << "interpreter: deferred tail-call reference-count ops limit ("
                                              << c_max_pending_ref_ops << ") exceeded; tail recursion is too long");
                }
                m_pending_ops.push_back(pending_ref_op { obj, static_cast<uint32_t>(cnt), is_inc });
            }
            cur = is_inc ? &fn_body_inc_cont(*cur) : &fn_body_dec_cont(*cur);
        }
        if (!matched) {
            m_pending_ops.resize(ops_mark);
            return false;
        }

        name const & fn = expr_fap_fun(e);
        const symbol_cache_entry & sym = lookup_symbol(fn);
        if (sym.m_native.m_addr || decl_tag(sym.m_decl) == decl_kind::Extern) {
            m_pending_ops.resize(ops_mark);
            return false;
        }
        decl const & d = sym.m_decl;
        if (decl_params(d).size() != args.size()) {
            m_pending_ops.resize(ops_mark);
            return false;
        }
        if (m_pending_ops.size() >= c_max_pending_ref_ops) {
            m_pending_ops.resize(ops_mark);
            throw exception(sstream() << "interpreter: deferred tail-call reference-count ops limit ("
                                      << c_max_pending_ref_ops << ") exceeded; tail recursion is too long");
        }

        bool has_ops = m_pending_ops.size() > ops_mark;
        // Arguments and pending objects are captured from the caller's still-live slots, so the
        // parameter slots may be overwritten afterwards.
        size_t old_size = m_arg_stack.size();
        for (arg const & a : args) {
            m_arg_stack.push_back(eval_arg(a));
        }
        for (size_t i = 0; i < args.size(); i++) {
            m_arg_stack[f.m_arg_bp + i] = m_arg_stack[old_size + i];
        }
        size_t new_arg_sz = static_cast<size_t>(f.m_arg_bp) + decl_max_var(d).get_small_value();
        size_t new_jp_sz = static_cast<size_t>(f.m_jp_bp) + decl_max_jp(d).get_small_value();
        (void)checked_u32_index(new_arg_sz, "arg_stack");
        (void)checked_u32_index(new_jp_sz, "jp_stack");
        m_arg_stack.resize(new_arg_sz);
        m_jp_stack.resize(new_jp_sz);
        if (has_ops) {
            m_pending_segments.push_back(checked_u32_index(ops_mark, "pending_ops"));
        }
        f.m_fn = decl_fun_id(d);
        f.m_entry = &decl_fun_body(d);
        f.m_b = f.m_entry;
        check_system();
        return true;
    }

    /** \brief Push a frame and run it to completion (interpreter entry point).
        `arg_bp` is the base of the arguments, which have usually already been pushed. */
    value eval_decl_body(decl const & d, size_t arg_bp, type result_type) {
        size_t base = m_call_stack.size();
        push_eval_frame(d, arg_bp, false, 0, result_type, false, false);
        return run(base);
    }

    /** \brief Push a metadata-only frame; used while calling native code so stack traces and
        debug output still see the native callee, without an IR execution cursor. */
    void push_meta_frame(decl const & d, size_t arg_bp) {
        DEBUG_CODE({
            lean_trace(*g_interpreter_call,
                       tout() << std::string(m_call_stack.size(), ' ')
                              << decl_fun_id(d);
                       for (size_t i = arg_bp; i < m_arg_stack.size(); i++) {
                           tout() << " "; print_value(tout(), m_arg_stack[i], param_type(decl_params(d)[i - arg_bp]));
                       }
                       tout() << "\n";);
        });
        uint32_t arg_bp_u32 = checked_u32_index(arg_bp, "arg_bp");
        uint32_t jp_bp_u32 = checked_u32_index(m_jp_stack.size(), "jp_bp");
        uint32_t pending_ops_bp_u32 = checked_u32_index(m_pending_ops.size(), "pending_ops_bp");
        uint32_t pending_segments_bp_u32 = checked_u32_index(m_pending_segments.size(), "pending_segments_bp");
        m_call_stack.emplace_back();
        eval_frame & f = m_call_stack.back();
        f.m_fn = decl_fun_id(d);
        f.m_b = nullptr;
        f.m_entry = nullptr;
        f.m_arg_bp = arg_bp_u32;
        f.m_jp_bp = jp_bp_u32;
        f.m_result_slot = 0;
        f.m_pending_ops_bp = pending_ops_bp_u32;
        f.m_pending_segments_bp = pending_segments_bp_u32;
        f.m_result_type = static_cast<uint8_t>(type::TObject);
        f.m_has_result_slot = false;
        f.m_cache_result = false;
        f.m_cache_is_scalar = false;
    }

    void pop_meta_frame(value DEBUG_CODE(r), type DEBUG_CODE(t)) {
        eval_frame & f = get_frame();
        m_arg_stack.resize(f.m_arg_bp);
        m_jp_stack.resize(f.m_jp_bp);
        m_call_stack.pop_back();
        DEBUG_CODE({
            lean_trace(*g_interpreter_call,
                       tout() << std::string(m_call_stack.size(), ' ')
                              << "=> ";
                       print_value(tout(), r, t);
                       tout() << "\n";);
       });
    }

    /** \brief Push an interpreted frame. Arguments (if any) must already occupy
        `[arg_bp, m_arg_stack.size())`. If `has_result_slot`, the frame result is written into
        variable slot `result_slot` of the caller when the frame returns. */
    void push_eval_frame(decl const & d, size_t arg_bp, bool has_result_slot, size_t result_slot,
                         type result_type, bool cache_result, bool cache_is_scalar) {
        if (m_call_stack.size() >= c_max_eval_frames) {
            throw exception(sstream() << "interpreter: evaluation frame stack limit (" << c_max_eval_frames
                                      << ") exceeded; non-tail recursion is too deep");
        }
        DEBUG_CODE({
            lean_trace(*g_interpreter_call,
                       tout() << std::string(m_call_stack.size(), ' ')
                              << decl_fun_id(d);
                       for (size_t i = arg_bp; i < m_arg_stack.size(); i++) {
                           tout() << " "; print_value(tout(), m_arg_stack[i], param_type(decl_params(d)[i - arg_bp]));
                       }
                       tout() << "\n";);
        });
        size_t new_arg_sz = arg_bp + decl_max_var(d).get_small_value();
        size_t new_jp_sz = m_jp_stack.size() + decl_max_jp(d).get_small_value();
        (void)checked_u32_index(new_arg_sz, "arg_stack");
        (void)checked_u32_index(new_jp_sz, "jp_stack");
        uint32_t arg_bp_u32 = checked_u32_index(arg_bp, "arg_bp");
        uint32_t jp_bp_u32 = checked_u32_index(m_jp_stack.size(), "jp_bp");
        uint32_t result_slot_u32 = checked_u32_index(result_slot, "result_slot");
        uint32_t pending_ops_bp_u32 = checked_u32_index(m_pending_ops.size(), "pending_ops_bp");
        uint32_t pending_segments_bp_u32 = checked_u32_index(m_pending_segments.size(), "pending_segments_bp");
        m_call_stack.emplace_back();
        eval_frame & f = m_call_stack.back();
        f.m_fn = decl_fun_id(d);
        f.m_b = &decl_fun_body(d);
        f.m_entry = f.m_b;
        f.m_arg_bp = arg_bp_u32;
        f.m_jp_bp = jp_bp_u32;
        f.m_result_slot = result_slot_u32;
        f.m_pending_ops_bp = pending_ops_bp_u32;
        f.m_pending_segments_bp = pending_segments_bp_u32;
        f.m_result_type = static_cast<uint8_t>(result_type);
        f.m_has_result_slot = has_result_slot;
        f.m_cache_result = cache_result;
        f.m_cache_is_scalar = cache_is_scalar;
        m_arg_stack.resize(new_arg_sz);
        m_jp_stack.resize(new_jp_sz);
        check_system();
    }

    /** \brief Return cached lookup result for given unmangled function name in the current binary. */
    const symbol_cache_entry& lookup_symbol(name const & fn) {
        auto e = m_symbol_cache.find(fn);
        if (e != m_symbol_cache.end()) {
            return e->second;
        }
        std::shared_lock<std::shared_mutex> lock(*g_native_symbol_cache_mutex);
        auto ne = g_native_symbol_cache->find(fn);
        if (ne != g_native_symbol_cache->end()) {
            symbol_cache_entry e_new { get_decl(fn), ne->second };
            return m_symbol_cache.emplace(fn, std::move(e_new)).first->second;
        }
        lock.unlock();
        decl d = get_decl(fn);
        std::unique_lock<std::shared_mutex> unique_lock(*g_native_symbol_cache_mutex);
        ne = g_native_symbol_cache->find(fn);
        if (ne != g_native_symbol_cache->end()) {
            symbol_cache_entry e_new { std::move(d), ne->second };
            return m_symbol_cache.emplace(fn, std::move(e_new)).first->second;
        }
        symbol_cache_entry e_new { std::move(d), {nullptr, false} };
        if (m_prefer_native || decl_tag(e_new.m_decl) == decl_kind::Extern || has_init_attribute(m_env, fn)) {
            string_ref mangled = get_symbol_stem(m_env, fn);
            string_ref boxed_mangled = mk_mangled_boxed_name(mangled);
            // check for boxed version first
            if (void *p_boxed = lookup_symbol_in_cur_exe(boxed_mangled.data())) {
                e_new.m_native.m_addr = p_boxed;
                e_new.m_native.m_boxed = true;
            } else {
                // `@[export]` affects only the unboxed symbol name
                if (optional<name> n = get_export_name_for(m_env, fn)) {
                    mangled = n->get_string();
                }
                if (void *p = lookup_symbol_in_cur_exe(mangled.data())) {
                    // if there is no boxed version, there are no unboxed parameters, so use default version
                    e_new.m_native.m_addr = p;
                }
            }
        }
        g_native_symbol_cache->insert({ fn, e_new.m_native });
        return m_symbol_cache.emplace(fn, std::move(e_new)).first->second;
    }

    /** \brief Retrieve Lean declaration from elab_environment. */
    decl get_decl(name const & fn) {
        option_ref<decl> d = find_ir_decl(m_env, fn);
        if (!d) {
            throw exception(sstream() << "(interpreter) unknown declaration '" << fn << "'");
        }
        return d.get().value();
    }

    /** \brief Evaluate nullary function ("constant") synchronously (interpreter entry point). */
    value load(name const & fn, type t) {
        auto cached_entry = m_constant_cache.find(fn);
        if (cached_entry != m_constant_cache.end()) {
            return cached_entry->second.m_val;
        }
        auto o_entry = g_init_globals->find(fn);
        if (o_entry != g_init_globals->end()) {
            // persistent, so no `inc` needed
            auto o = o_entry->second;
            return type_is_scalar(t) ? unbox_t(o, t) : value(o);
        }

        const symbol_cache_entry& e = lookup_symbol(fn);
        if (e.m_native.m_addr) {
            return load_native_constant(e, t);
        }
        check_loadable_body(fn, e);
        value r = eval_decl_body(e.m_decl, m_arg_stack.size(), t);
        m_constant_cache.insert({ fn, constant_cache_entry { type_is_scalar(t), r } });
        return r;
    }

    // Closure stub invoked through `apply_n`/`lean_apply_*`. This is the C++ re-entry boundary:
    // the new frame segment starts at the current stack depth, so it can coexist with an enclosing
    // interpreted `run` without sharing its frames or pending ref ops.
    object * stub_m(object ** args) {
        decl d(args[2]);
        size_t old_size = m_arg_stack.size();
        for (size_t i = 0; i < decl_params(d).size(); i++) {
            m_arg_stack.push_back(args[3 + i]);
        }
        return eval_decl_body(d, old_size, type::TObject).m_obj;
    }

    // static closure stub
    static object * stub_m_aux(object ** args) {
        elab_environment env(args[0]);
        options opts(args[1]);
        return with_interpreter<object *>(env, opts, decl_fun_id(TO_REF(decl, args[2])), [&](interpreter & interp) {
            return interp.stub_m(args);
        });
    }

    // python3 -c 'for i in range(1,17): print(f"    static object * stub_{i}_aux(" + ", ".join([f"object * x_{j}" for j in range(1,i+1)]) + ") { object * args[] = { " + ", ".join([f"x_{j}" for j in range(1,i+1)]) + " }; return interpreter::stub_m_aux(args); }")'
    static object * stub_1_aux(object * x_1) { object * args[] = { x_1 }; return interpreter::stub_m_aux(args); }
    static object * stub_2_aux(object * x_1, object * x_2) { object * args[] = { x_1, x_2 }; return interpreter::stub_m_aux(args); }
    static object * stub_3_aux(object * x_1, object * x_2, object * x_3) { object * args[] = { x_1, x_2, x_3 }; return interpreter::stub_m_aux(args); }
    static object * stub_4_aux(object * x_1, object * x_2, object * x_3, object * x_4) { object * args[] = { x_1, x_2, x_3, x_4 }; return interpreter::stub_m_aux(args); }
    static object * stub_5_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5) { object * args[] = { x_1, x_2, x_3, x_4, x_5 }; return interpreter::stub_m_aux(args); }
    static object * stub_6_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6 }; return interpreter::stub_m_aux(args); }
    static object * stub_7_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7 }; return interpreter::stub_m_aux(args); }
    static object * stub_8_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8 }; return interpreter::stub_m_aux(args); }
    static object * stub_9_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9 }; return interpreter::stub_m_aux(args); }
    static object * stub_10_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9, object * x_10) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9, x_10 }; return interpreter::stub_m_aux(args); }
    static object * stub_11_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9, object * x_10, object * x_11) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9, x_10, x_11 }; return interpreter::stub_m_aux(args); }
    static object * stub_12_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9, object * x_10, object * x_11, object * x_12) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9, x_10, x_11, x_12 }; return interpreter::stub_m_aux(args); }
    static object * stub_13_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9, object * x_10, object * x_11, object * x_12, object * x_13) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9, x_10, x_11, x_12, x_13 }; return interpreter::stub_m_aux(args); }
    static object * stub_14_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9, object * x_10, object * x_11, object * x_12, object * x_13, object * x_14) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9, x_10, x_11, x_12, x_13, x_14 }; return interpreter::stub_m_aux(args); }
    static object * stub_15_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9, object * x_10, object * x_11, object * x_12, object * x_13, object * x_14, object * x_15) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9, x_10, x_11, x_12, x_13, x_14, x_15 }; return interpreter::stub_m_aux(args); }
    static object * stub_16_aux(object * x_1, object * x_2, object * x_3, object * x_4, object * x_5, object * x_6, object * x_7, object * x_8, object * x_9, object * x_10, object * x_11, object * x_12, object * x_13, object * x_14, object * x_15, object * x_16) { object * args[] = { x_1, x_2, x_3, x_4, x_5, x_6, x_7, x_8, x_9, x_10, x_11, x_12, x_13, x_14, x_15, x_16 }; return interpreter::stub_m_aux(args); }

    static bool is_stub_fn(void * fn) {
        return fn == reinterpret_cast<void *>(stub_m_aux)
            || fn == reinterpret_cast<void *>(stub_1_aux)
            || fn == reinterpret_cast<void *>(stub_2_aux)
            || fn == reinterpret_cast<void *>(stub_3_aux)
            || fn == reinterpret_cast<void *>(stub_4_aux)
            || fn == reinterpret_cast<void *>(stub_5_aux)
            || fn == reinterpret_cast<void *>(stub_6_aux)
            || fn == reinterpret_cast<void *>(stub_7_aux)
            || fn == reinterpret_cast<void *>(stub_8_aux)
            || fn == reinterpret_cast<void *>(stub_9_aux)
            || fn == reinterpret_cast<void *>(stub_10_aux)
            || fn == reinterpret_cast<void *>(stub_11_aux)
            || fn == reinterpret_cast<void *>(stub_12_aux)
            || fn == reinterpret_cast<void *>(stub_13_aux)
            || fn == reinterpret_cast<void *>(stub_14_aux)
            || fn == reinterpret_cast<void *>(stub_15_aux)
            || fn == reinterpret_cast<void *>(stub_16_aux);
    }

    void * get_stub(unsigned params) {
        switch (params) {
            case 0: lean_unreachable();
            case 1: return reinterpret_cast<void *>(stub_1_aux);
            case 2: return reinterpret_cast<void *>(stub_2_aux);
            case 3: return reinterpret_cast<void *>(stub_3_aux);
            case 4: return reinterpret_cast<void *>(stub_4_aux);
            case 5: return reinterpret_cast<void *>(stub_5_aux);
            case 6: return reinterpret_cast<void *>(stub_6_aux);
            case 7: return reinterpret_cast<void *>(stub_7_aux);
            case 8: return reinterpret_cast<void *>(stub_8_aux);
            case 9: return reinterpret_cast<void *>(stub_9_aux);
            case 10: return reinterpret_cast<void *>(stub_10_aux);
            case 11: return reinterpret_cast<void *>(stub_11_aux);
            case 12: return reinterpret_cast<void *>(stub_12_aux);
            case 13: return reinterpret_cast<void *>(stub_13_aux);
            case 14: return reinterpret_cast<void *>(stub_14_aux);
            case 15: return reinterpret_cast<void *>(stub_15_aux);
            case 16: return reinterpret_cast<void *>(stub_16_aux);
            default: return reinterpret_cast<void *>(stub_m_aux);
        }
    }
public:
    explicit interpreter(elab_environment const & env, options const & opts) : m_env(env), m_opts(opts) {
        m_prefer_native = opts.get_bool(*g_interpreter_prefer_native, LEAN_DEFAULT_INTERPRETER_PREFER_NATIVE);
        // The interpreter object is reused for the whole `#eval`, so keeping capacity here avoids
        // reallocating on every ordinary (shallow) nested call.
        m_arg_stack.reserve(64);
        m_jp_stack.reserve(16);
        m_call_stack.reserve(64);
        m_pending_ops.reserve(16);
        m_pending_segments.reserve(8);
    }

    interpreter(interpreter const &) = delete;

    ~interpreter() {
        for (auto& it: m_constant_cache) {
            auto e = it.second;
            if (!e.m_is_scalar) {
                dec(e.m_val.m_obj);
            }
        }
    }

    /** A variant of `call` designed for external uses.
     *  * takes (owned) `object *`s instead of `arg`s.
     *  * supports under- and over-application.
     *  * supports "calling" (evaluating) nullary constants. */
    object * call_boxed(name const & fn, unsigned n, object ** args) {
        const symbol_cache_entry& e = lookup_symbol(fn);
        unsigned arity = decl_params(e.m_decl).size();
        object * r;
        if (arity == 0) {
            type t = decl_type(e.m_decl);
            r = box_t(load(fn, t), t);
            if (!type_is_scalar(t)) {
                inc(r);
            }
        } else {
            // First allocate a closure with zero fixed parameters. This is slightly wasteful in the under-application
            // case, but simpler to handle.
            if (e.m_native.m_addr) {
                // `lookup_symbol` always prefers the boxed version for compiled functions, so nothing to do here
                r = alloc_closure(e.m_native.m_addr, arity, 0);
            } else {
                // `lookup_symbol` does not prefer the boxed version for interpreted functions, so check manually.
                decl d = e.m_decl;
                if (option_ref<decl> d_boxed = find_ir_decl_boxed(m_env, fn)) {
                    d = *d_boxed.get();
                }
                r = mk_stub_closure(d, 0, nullptr);
            }
        }
        if (n > 0) {
            r = apply_n(r, n, args);
        }
        return r;
    }

    uint32 run_main(list_ref<string_ref> const & args) {
        decl d = get_decl("main");
        array_ref<param> const & params = decl_params(d);
        buffer<object *> call_args;
        if (params.size() == 2) { // List String -> IO _
            call_args.push_back(args.to_obj_arg());
        } else { // IO _
            lean_assert(params.size() == 1);
        }
        object * w = io_mk_world();
        call_args.push_back(w);
        w = call_boxed("main", call_args.size(), &call_args[0]);
        if (io_result_is_ok(w)) {
            int ret = 0;
            lean::expr ret_ty = m_env.get("main").get_type();
            if (is_arrow(ret_ty)) {
                ret_ty = binding_body(ret_ty);
            }
            // `IO UInt32` or `IO (P)Unit`
            if (is_const(app_arg(ret_ty), get_uint32_name())) {
                ret = unbox_uint32(io_result_get_value(w));
            }
            dec_ref(w);
            return ret;
        } else {
            io_result_show_error(w);
            dec_ref(w);
            return 1;
        }
    }

    object * run_init(name const & decl, name const & init_decl) {
        try {
            object * args[] = { io_mk_world() };
            object * r = call_boxed(init_decl, 1, args);
            if (io_result_is_ok(r)) {
                object * o = io_result_get_value(r);
                mark_persistent(o);
                dec_ref(r);
                const symbol_cache_entry& e = lookup_symbol(decl);
                if (e.m_native.m_addr) {
                    *((object **)e.m_native.m_addr) = o;
                } else {
                    g_init_globals->insert({ decl, o });
                }
                return lean_io_result_mk_ok(box(0));
            } else {
                return r;
            }
        } catch (exception & ex) {
            return io_result_mk_error(ex.what());
        }
    }
};

extern "C" object * lean_decl_get_sorry_dep(object * env, object * n);

optional<name> get_sorry_dep(elab_environment const & env, name const & n) {
    return option_ref<name>(lean_decl_get_sorry_dep(env.to_obj_arg(), n.to_obj_arg())).get();
}

object * run_boxed(elab_environment const & env, options const & opts, name const & fn, unsigned n, object **args) {
    if (optional<name> decl_with_sorry = get_sorry_dep(env, fn)) {
        throw exception(sstream() << "cannot evaluate code because '" << *decl_with_sorry
            << "' uses 'sorry' and/or contains errors");
    }
    return interpreter::with_interpreter<object *>(env, opts, fn, [&](interpreter & interp) { return interp.call_boxed(fn, n, args); });
}

uint32 run_main(elab_environment const & env, options const & opts, list_ref<string_ref> const & args) {
    return interpreter::with_interpreter<uint32>(env, opts, "main", [&](interpreter & interp) { return interp.run_main(args); });
}

/* runMain (env : Environment) (opts : Options) (args : List String) : BaseIO UInt32 */
extern "C" LEAN_EXPORT uint32_t lean_eval_main(b_obj_arg env, b_obj_arg opts, b_obj_arg args) {
    uint32 ret = run_main(TO_REF(elab_environment, env), TO_REF(options, opts), TO_REF(list_ref<string_ref>, args));
    return ret;
}

extern "C" LEAN_EXPORT object * lean_eval_const(object * env, object * opts, object * c) {
    try {
        return mk_cnstr(1, run_boxed(TO_REF(elab_environment, env), TO_REF(options, opts), TO_REF(name, c), 0, 0)).steal();
    } catch (exception & ex) {
        return mk_cnstr(0, string_ref(ex.what())).steal();
    }
}

/* runModInitCore (sym : @& String) : IO Bool */
extern "C" LEAN_EXPORT obj_res lean_run_mod_init_core(b_obj_arg  sym) {
    if (void * init = lookup_symbol_in_cur_exe(string_cstr(sym))) {
        auto init_fn = reinterpret_cast<object *(*)(uint8_t)>(init);
        uint8_t builtin = 0;
        object * r = init_fn(builtin);
        if (io_result_is_ok(r)) {
            dec_ref(r);
            return lean_io_result_mk_ok(box(true));
        } else {
            return r;
        }
    } else {
        return lean_io_result_mk_ok(box(false));
    }
}

extern "C" LEAN_EXPORT object * lean_run_init(object * env, object * opts, object * decl, object * init_decl) {
    return interpreter::with_interpreter<object *>(TO_REF(elab_environment, env), TO_REF(options, opts), TO_REF(name, decl), [&](interpreter & interp) {
        return interp.run_init(TO_REF(name, decl), TO_REF(name, init_decl));
    });
}
}

void initialize_ir_interpreter() {
    ir::g_interpreter_prefer_native = new name({"interpreter", "prefer_native"});
    mark_persistent(ir::g_interpreter_prefer_native->raw());
    ir::g_init_globals = new name_hash_map<object *>();
    register_bool_option(*ir::g_interpreter_prefer_native, LEAN_DEFAULT_INTERPRETER_PREFER_NATIVE, "(interpreter) whether to use precompiled code where available");
    DEBUG_CODE({
        ir::g_interpreter_call = new name({"interpreter", "call"});
        mark_persistent(ir::g_interpreter_call->raw());
        register_trace_class(*ir::g_interpreter_call);
        ir::g_interpreter_step = new name({"interpreter", "step"});
        mark_persistent(ir::g_interpreter_step->raw());
        register_trace_class(*ir::g_interpreter_step);
    });
    ir::g_native_symbol_cache = new name_hash_map<ir::native_symbol_cache_entry>();
    ir::g_native_symbol_cache_mutex = new std::shared_mutex();
}

void finalize_ir_interpreter() {
    delete ir::g_native_symbol_cache_mutex;
    delete ir::g_native_symbol_cache;
    DEBUG_CODE({
        delete ir::g_interpreter_call;
        delete ir::g_interpreter_step;
    });
    delete ir::g_init_globals;
    delete ir::g_interpreter_prefer_native;
}
}
