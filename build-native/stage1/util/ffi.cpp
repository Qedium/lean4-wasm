/*
Copyright (c) 2021 Sebastian Ullrich. All rights reserved.
Released under Apache 2.0 license as described in the file LICENSE.

Author: Sebastian Ullrich
*/

#include <lean/lean.h>
#include "runtime/string_ref.h"

namespace lean {
extern "C" LEAN_EXPORT object * lean_get_leanc_extra_flags(object *) {
    return lean_mk_string(" -fstack-clash-protection -ffp-contract=off -fdata-sections -ffunction-sections -fPIC -fvisibility=hidden");
}

extern "C" LEAN_EXPORT object * lean_get_leanc_internal_flags(object *) {
    return lean_mk_string("");
}

extern "C" LEAN_EXPORT object * lean_get_linker_flags(uint8 link_static) {
    return lean_mk_string(link_static ? "  -Wl,--start-group -lleancpp -lLean -Wl,--end-group -lStd -Wl,--start-group -lInit -lleanrt -Wl,--end-group -lcadical -lstdc++ -lLake -lLeanExport  -fuse-ld=lld /usr/lib/x86_64-linux-gnu/libgmp.so -L/usr/lib/x86_64-linux-gnu -luv -lpthread -ldl -lrt /usr/lib/x86_64-linux-gnu/libssl.so /usr/lib/x86_64-linux-gnu/libcrypto.so -Wl,--gc-sections -lm -ldl -pthread" : "  -lcadical -lstdc++ -Wl,--as-needed -lLake_shared -Wl,--no-as-needed -Wl,-Bsymbolic  -fuse-ld=lld /usr/lib/x86_64-linux-gnu/libgmp.so -L/usr/lib/x86_64-linux-gnu -luv -lpthread -ldl -lrt /usr/lib/x86_64-linux-gnu/libssl.so /usr/lib/x86_64-linux-gnu/libcrypto.so -Wl,--gc-sections -lm -ldl -pthread");
}

extern "C" LEAN_EXPORT object * lean_get_internal_linker_flags(object *) {
    return lean_mk_string("");
}
}
