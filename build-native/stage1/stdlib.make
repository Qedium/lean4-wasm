# LEAN_BASH: Makes the Bash shell used by the Lean build configurable.
# On Windows, when CMake/Make is spawned directly (e.g., VSCode's CMake Tools),
# it lacks a proper shell environment, so we need to manually point it to Bash.
LEAN_BASH ?= /usr/bin/env bash
SHELL := $(LEAN_BASH) -eo pipefail

# any absolute path to the stdlib breaks the Makefile
export LEAN_PATH=
ifeq "ON" "ON"
  export LEAN_CC=/usr/bin/cc
else
  export LEAN_CC=/usr/bin/ccache /usr/bin/cc
endif
export LEAN_ABORT_ON_PANIC=1

# Short aliases for verbose CMake variables
OUTLIB   := /workspace/build-native/stage1/lib/lean
OUTBIN   := /workspace/build-native/stage1/bin
OUTARC   := /workspace/build-native/stage1/lib/lean
SO       := .so
EXE      := 
LEANC_SH := "/workspace/build-native/stage1/leanc.sh"

# Common preamble for link targets
define link-preamble
@echo "[    ] Building $@"
# on Windows, must remove file before writing a new one (since the old one may be in use)
@rm -f $@
endef

# MORE_DEPS: rebuild the stdlib whenever the compiler has changed
# LEANC_DEPS: recompile the stdlib's C files whenever the runtime header has changed
LEANMAKE_OPTS=\
	LEAN="/workspace/wasm-foundry/work/lean-4.36.0-linux/bin/lean"\
	LEANC="/workspace/build-native/stage1/leanc.sh"\
	OUT="../build-native/stage1/lib"\
	LIB_OUT="../build-native/stage1/lib/lean"\
	OLEAN_OUT="../build-native/stage1/lib/lean"\
	BIN_OUT="/workspace/build-native/stage1/bin"\
	LEAN_OPTS+="  -Dinterpreter.prefer_native=false -Dpp.rawOnError=true"\
	LEANC_OPTS+=" -I/workspace/build-native/stage1/include -O3 -DNDEBUG"\
	LEAN_AR="/usr/bin/ar"\
	MORE_DEPS+="/workspace/wasm-foundry/work/lean-4.36.0-linux/bin/lean"\
	LEANC_DEPS+="/workspace/build-native/stage1/include/lean/lean.h"\
	\
	CMAKE_LIKE_OUTPUT=1

ifeq "1" "0"
  LEANMAKE_OPTS+=C_ONLY=1 C_OUT=/workspace/src/../stdlib/
endif

# These can be phony since the inner Makefile/Lake will have the correct dependencies and avoid rebuilds
.PHONY: Init Std Lean leanshared Lake libLake_shared lake lean LeanChecker leanchecker leanchecker-paranoid LeanIR LeanExport leanexport

ifeq "ON" "ON"

# build in parallel
Init:
	LEAN_GITHASH=f95900a15a8de37521c8860587c50d738a53346d /workspace/wasm-foundry/work/lean-4.36.0-linux/bin/lake build -f /workspace/build-native/stage1/lakefile.toml  $(LAKE_EXTRA_ARGS)

Std Lean LeanExport Lake Leanc LeanChecker LeanIR: Init

else

Init:
	@mkdir -p "../build-native/stage1/lib/lean/Lean" "../build-native/stage1/lib/lean/Lake" "../build-native/stage1/lib/lean/Std"
# Use `+` to use the Make jobserver with `leanmake` for parallelized builds
# Build `.olean/.o`s of downstream libraries as well for better parallelism
	+"/workspace/build-native/stage1/bin/leanmake" objs lib lib.export PKG=Init $(LEANMAKE_OPTS) \
	  EXTRA_SRC_ROOTS="Std Std.lean Lean Lean.lean LeanIR.lean"

Std: Init
	+"/workspace/build-native/stage1/bin/leanmake" lib lib.export PKG=Std $(LEANMAKE_OPTS)

Lean: Std
	+"/workspace/build-native/stage1/bin/leanmake" lib lib.export PKG=Lean $(LEANMAKE_OPTS)

Leanc: Lean
ifneq "1" "0"
	+"/workspace/build-native/stage1/bin/leanmake" -C "/workspace/build-native/stage1/leanc" lib PKG=Leanc $(LEANMAKE_OPTS) OUT="$(OUTARC)" LIB_OUT="$(OUTARC)" OLEAN_OUT="$(OUTARC)"
endif

LeanExport: Lean
	+"/workspace/build-native/stage1/bin/leanmake" lib lib.export PKG=LeanExport $(LEANMAKE_OPTS) OUT="$(OUTARC)" LIB_OUT="$(OUTARC)" TEMP_OUT="../build-native/stage1/lib/temp" OLEAN_OUT="$(OUTARC)"

Lake: LeanExport
# lake is in its own subdirectory, so must adjust relative paths...
	+"/workspace/build-native/stage1/bin/leanmake" -C lake lib lib.export ../../build-native/stage1/lib/temp/LakeMain.o.export  PKG=Lake $(LEANMAKE_OPTS) OUT="../../build-native/stage1/lib" LIB_OUT="../../build-native/stage1/lib/lean" TEMP_OUT="../../build-native/stage1/lib/temp" OLEAN_OUT="../../build-native/stage1/lib/lean" EXTRA_SRC_ROOTS=LakeMain.lean

LeanChecker: Lake
	+"/workspace/build-native/stage1/bin/leanmake" lib PKG=LeanChecker $(LEANMAKE_OPTS) OUT="$(OUTARC)" LIB_OUT="$(OUTARC)" TEMP_OUT="../build-native/stage1/lib/temp" OLEAN_OUT="$(OUTARC)"

LeanIR: Lean
	+"/workspace/build-native/stage1/bin/leanmake" lib PKG=LeanIR $(LEANMAKE_OPTS) OUT="/workspace/build-native/stage1/lib/lean" LIB_OUT="/workspace/build-native/stage1/lib/lean" OLEAN_OUT="/workspace/build-native/stage1/lib/lean"

endif

../build-native/stage1/lib/temp/empty.c:
	touch $@

# the following targets are all invoked by separate `make` calls; see src/CMakeLists.txt

# Lake archive timestamps may be stale due to caching; use .trace files for rebuild decisions
ifeq "ON" "ON"
$(OUTLIB)/libInit_shared$(SO): ../build-native/stage1/lib/lean/libInit.a.export.trace ../build-native/stage1/lib/lean/libStd.a.export.trace
$(OUTLIB)/libleanshared$(SO): ../build-native/stage1/lib/lean/libLean.a.export.trace
$(OUTLIB)/libLake_shared$(SO): ../build-native/stage1/lib/lean/libLean.a.export.trace ../build-native/stage1/lib/lean/libLake.a.export.trace ../build-native/stage1/lib/lean/libLeanExport.a.export.trace
$(OUTBIN)/lake$(EXE): ../build-native/stage1/lib/temp/LakeMain.c.o.export.trace
$(OUTBIN)/leanc$(EXE): $(OUTARC)/libLeanc.a.trace
$(OUTBIN)/leanir$(EXE): $(OUTARC)/libLeanIR.a.trace
$(OUTBIN)/leanchecker$(EXE): $(OUTARC)/libLeanChecker.a.trace
$(OUTBIN)/leanchecker-paranoid$(EXE): $(OUTARC)/libLeanChecker.a.trace ../build-native/stage1/lib/lean/libInit.a.trace ../build-native/stage1/lib/lean/libStd.a.trace ../build-native/stage1/lib/lean/libLean.a.trace ../build-native/stage1/lib/lean/libLake.a.trace
$(OUTBIN)/leanexport$(EXE): $(OUTARC)/libLeanExport.a.trace
endif

# we specify the precise file names here to avoid rebuilds
$(OUTLIB)/libInit_shared$(SO): ../build-native/stage1/lib/lean/libInit.a.export ../build-native/stage1/lib/lean/libStd.a.export /workspace/build-native/stage1/runtime/libleanrt_initial-exec.a /workspace/build-native/stage1/lib/lean/libcadical.a ../build-native/stage1/lib/temp/empty.c
	$(link-preamble)
ifeq "Linux" "Windows"
	$(LEANC_SH) -shared -o $@ \
	  -Wl,--whole-archive /workspace/build-native/stage1/lib/lean/libInit.a.export /workspace/build-native/stage1/lib/lean/libStd.a.export /workspace/build-native/stage1/runtime/libleanrt_initial-exec.a -Wl,--no-whole-archive \
	  -Wl,--out-implib,/workspace/build-native/stage1/lib/lean/libInit_shared.dll.a  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG
else
# empty library on platforms without restrictive symbol limits; avoids costly indirections and troubles with cross-library exceptions
	$(LEANC_SH) -shared -o $@ ../build-native/stage1/lib/temp/empty.c  -Wl,-soname=libInit_shared.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG
endif

Init_shared: $(OUTLIB)/libInit_shared$(SO)

$(OUTLIB)/libleanshared$(SO): $(OUTLIB)/libInit_shared$(SO) ../build-native/stage1/lib/lean/libLean.a.export ../build-native/stage1/lib/lean/libleancpp.a /workspace/build-native/stage1/lib/lean/libcadical.a ../build-native/stage1/lib/temp/libleanshell.a ../build-native/stage1/lib/temp/libleaninitialize.a
	$(link-preamble)
ifeq "Linux" "Windows"
	@rm -f $(OUTLIB)/libleanshared_1$(SO)
	@rm -f $(OUTLIB)/libleanshared_2$(SO)
# initial DLL to avoid symbol limit: include leancpp except for `initialize.cpp`
	$(LEANC_SH) -shared -o $(OUTLIB)/libleanshared_1$(SO) \
	  -Wl,--start-group ../build-native/stage1/lib/lean/libLean.a.export -Wl,--whole-archive ../build-native/stage1/lib/temp/libleancpp_1.a -Wl,--no-whole-archive -Wl,--end-group -lInit_shared -Wl,--out-implib,../build-native/stage1/lib/lean/libleanshared_1.dll.a  -Wl,-soname=libleanshared.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG -Wl,-Map=../build-native/stage1/lib/temp/libleanshared_1.map
	echo -n "$(OUTLIB)/libleanshared_1$(SO) symbols: "
	nm $(OUTLIB)/libleanshared_1$(SO) --extern-only | wc -l
# now delete included symbols from libLean.a
	cp ../build-native/stage1/lib/lean/libLean.a.export ../build-native/stage1/lib/lean/diff.a
	sed -En 's/.*\s(\S*\.o\.export):.*/\1/p' ../build-native/stage1/lib/temp/libleanshared_1.map > ../build-native/stage1/lib/temp/diff.a.in
# can't use bundled llvm-ar before LLVM 16, https://github.com/llvm/llvm-project/issues/55023
	ar dP ../build-native/stage1/lib/lean/diff.a @../build-native/stage1/lib/temp/diff.a.in
	#"/usr/bin/ar" tP ../build-native/stage1/lib/lean/diff.a
# now again up to `Lean.Meta` and `Lean.Elab.Tactic.Conv`; the roots should be import-only modules
# as they are not deleted from `diff.a` below and so end up in `leanshared` as well
	$(LEANC_SH) -shared -o $(OUTLIB)/libleanshared_2$(SO) \
	  ../build-native/stage1/lib/lean/../temp/Lean/Meta.*o.export ../build-native/stage1/lib/lean/../temp/Lean/Elab/Tactic/Conv.*o.export ../build-native/stage1/lib/lean/diff.a -Wl,--no-whole-archive -lleanshared_1 -lInit_shared -Wl,--out-implib,../build-native/stage1/lib/lean/libleanshared_2.dll.a  -Wl,-soname=libleanshared.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG -Wl,-Map=../build-native/stage1/lib/temp/libleanshared_2.map
	echo -n "$(OUTLIB)/libleanshared_2$(SO) symbols: "
	nm $(OUTLIB)/libleanshared_2$(SO) --extern-only | wc -l
	sed -En 's/.*\s(\S*\.o\.export):.*/\1/p' ../build-native/stage1/lib/temp/libleanshared_2.map > ../build-native/stage1/lib/temp/diff.a.in
	ar dP ../build-native/stage1/lib/lean/diff.a @../build-native/stage1/lib/temp/diff.a.in
	#"/usr/bin/ar" tP ../build-native/stage1/lib/lean/diff.a
# now include `Lean` and the diff library in `leanshared`
	$(LEANC_SH) -shared -o $@ \
	  -Wl,--whole-archive ../build-native/stage1/lib/lean/diff.a ../build-native/stage1/lib/temp/libleanshell.a ../build-native/stage1/lib/temp/libleaninitialize.a -Wl,--no-whole-archive -lleanshared_2 -lleanshared_1 -lInit_shared -Wl,--out-implib,../build-native/stage1/lib/lean/libleanshared.dll.a  -Wl,-soname=libleanshared.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG
	echo -n "$(OUTLIB)/libleanshared$(SO) symbols: "
	nm $(OUTLIB)/libleanshared$(SO) --extern-only | wc -l
	rm ../build-native/stage1/lib/lean/diff.a
else
# create empty library on platforms without restrictive symbol limits; avoids costly indirections and troubles with cross-library exceptions
	$(LEANC_SH) -shared -o $(OUTLIB)/libleanshared_1$(SO) ../build-native/stage1/lib/temp/empty.c  -Wl,-soname=libleanshared_1.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG
	$(LEANC_SH) -shared -o $(OUTLIB)/libleanshared_2$(SO) ../build-native/stage1/lib/temp/empty.c  -Wl,-soname=libleanshared_2.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG
ifeq "Linux" "Darwin"
	$(LEANC_SH) -shared -o $@ \
	  ../build-native/stage1/lib/temp/Lean.*o.export -Wl,-force_load,../build-native/stage1/lib/temp/libleanshell.a -lInit -lStd -lLean -lleancpp /workspace/build-native/stage1/runtime/libleanrt_initial-exec.a  -Wl,-soname=libleanshared.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG
else
	$(LEANC_SH) -shared -o $@ \
	  -Wl,--whole-archive ../build-native/stage1/lib/temp/Lean.*o.export ../build-native/stage1/lib/temp/libleanshell.a -Wl,--no-whole-archive -Wl,--start-group -lInit -lStd -lLean -lleancpp -Wl,--end-group /workspace/build-native/stage1/runtime/libleanrt_initial-exec.a  -Wl,-soname=libleanshared.so  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG
endif
endif
ifeq "OFF" "ON"
ifeq "Linux" "Linux"
# We only strip like this on Linux for now as our other platforms already seem to exclude the
# unexported symbols by default
	strip --strip-unneeded $@
endif
endif

leanshared: $(OUTLIB)/libleanshared$(SO)

$(OUTLIB)/libLake_shared$(SO): $(OUTLIB)/libInit_shared$(SO) $(OUTLIB)/libleanshared_2$(SO) $(OUTLIB)/libleanshared_1$(SO) $(OUTLIB)/libleanshared$(SO) ../build-native/stage1/lib/lean/libLean.a.export ../build-native/stage1/lib/lean/libLake.a.export ../build-native/stage1/lib/lean/libLeanExport.a.export
	$(link-preamble)
	$(LEANC_SH) -shared -o $@ \
	   -Wl,--whole-archive /workspace/build-native/stage1/lib/lean/libLake.a.export -Wl,--no-whole-archive /workspace/build-native/stage1/lib/lean/libLeanExport.a.export -Wl,-soname=libLake_shared.so -lleanshared -lleanshared_2 -lleanshared_1 -lInit_shared  -lcadical -lstdc++ -Wl,-Bsymbolic -Wl,-rpath=\$$ORIGIN/..:\$$ORIGIN  -I/workspace/build-native/stage1/include -O3 -DNDEBUG

libLake_shared: $(OUTLIB)/libLake_shared$(SO)

$(OUTBIN)/lake$(EXE): ../build-native/stage1/lib/temp/LakeMain.*o.export $(OUTLIB)/libLake_shared$(SO)
	$(link-preamble)
	$(LEANC_SH) $< -lLake_shared  -lstdc++ -Wl,-rpath=\$$ORIGIN/../lib:\$$ORIGIN/../lib/lean  -rdynamic -lInit_shared -lleanshared_2 -lleanshared_1 -lleanshared  -I/workspace/build-native/stage1/include -O3 -DNDEBUG -o $@

lake: $(OUTBIN)/lake$(EXE)

$(OUTBIN)/lean$(EXE): $(OUTLIB)/libInit_shared$(SO) $(OUTLIB)/libleanshared_2$(SO) $(OUTLIB)/libleanshared_1$(SO) $(OUTLIB)/libleanshared$(SO) ../build-native/stage1/lib/temp/libleanmain.a
	$(link-preamble)
	$(LEANC_SH) ../build-native/stage1/lib/temp/libleanmain.a  -lstdc++ -Wl,-rpath=\$$ORIGIN/../lib:\$$ORIGIN/../lib/lean  -rdynamic -lInit_shared -lleanshared_2 -lleanshared_1 -lleanshared   -I/workspace/build-native/stage1/include -O3 -DNDEBUG -o $@

lean: $(OUTBIN)/lean$(EXE)

$(OUTBIN)/leanc$(EXE): $(OUTARC)/libLeanc.a
	$(link-preamble)
	$(LEANC_SH) $<  -lstdc++ -Wl,-rpath=\$$ORIGIN/../lib:\$$ORIGIN/../lib/lean  -rdynamic -lInit_shared -lleanshared_2 -lleanshared_1 -lleanshared   -I/workspace/build-native/stage1/include -O3 -DNDEBUG -o $@

leanc: $(OUTBIN)/leanc$(EXE)

# `leanir` never elaborates Lean source and is started once per module, so it gets the minimal
# `lean_initialize`, selected by a shim linked ahead of `libleanshared`; see `initialize_minimal_shim` in
# `src/initialize/CMakeLists.txt`. `LeanIR.lean` imports what its own initializer must cover.
$(OUTBIN)/leanir$(EXE): $(OUTARC)/libLeanIR.a $(OUTARC)/libinitialize_minimal_shim.a
	@echo "[    ] Building $@"
# on Windows, must remove file before writing a new one (since the old one may be in use)
	@rm -f $@
	"/workspace/build-native/stage1/leanc.sh" $< $(OUTARC)/libinitialize_minimal_shim.a  -lstdc++ -Wl,-rpath=\$$ORIGIN/../lib:\$$ORIGIN/../lib/lean  -rdynamic -lInit_shared -lleanshared_2 -lleanshared_1 -lleanshared  -o $@

leanir: $(OUTBIN)/leanir$(EXE)

$(OUTBIN)/leanexport$(EXE): $(OUTARC)/libLeanExport.a
	$(link-preamble)
	$(LEANC_SH) $<  -lstdc++ -Wl,-rpath=\$$ORIGIN/../lib:\$$ORIGIN/../lib/lean  -rdynamic -lInit_shared -lleanshared_2 -lleanshared_1 -lleanshared   -I/workspace/build-native/stage1/include -O3 -DNDEBUG -o $@

leanexport: $(OUTBIN)/leanexport$(EXE)

$(OUTBIN)/leanchecker$(EXE): $(OUTARC)/libLeanChecker.a $(OUTLIB)/libLake_shared$(SO)
	$(link-preamble)
	$(LEANC_SH) $< -lLake_shared  -lstdc++ -Wl,-rpath=\$$ORIGIN/../lib:\$$ORIGIN/../lib/lean  -rdynamic -lInit_shared -lleanshared_2 -lleanshared_1 -lleanshared   -I/workspace/build-native/stage1/include -O3 -DNDEBUG -o $@

leanchecker: $(OUTBIN)/leanchecker$(EXE)

# Statically linked so that it gets its own mimalloc; see `LEANCHECKER_PARANOID_LINKER_FLAGS`.
# Stripped because static linking makes it two orders of magnitude larger than the other binaries
# and it neither runs the interpreter nor exports anything.
$(OUTBIN)/leanchecker-paranoid$(EXE): $(OUTARC)/libLeanChecker.a $(OUTARC)/libmimalloc_paranoid.a $(OUTARC)/libinitialize_minimal.a
	$(link-preamble)
	$(LEANC_SH) $<  -lstdc++ -Wl,-rpath=\$$ORIGIN/../lib:\$$ORIGIN/../lib/lean -lmimalloc_paranoid -linitialize_minimal   -Wl,--start-group -lleancpp -lLean -Wl,--end-group -lStd -Wl,--start-group -lInit -lleanrt -Wl,--end-group -lcadical -lstdc++ -lLake -lLeanExport  -I/workspace/build-native/stage1/include -O3 -DNDEBUG -o $@
	"/usr/bin/strip" $@
# Double-check we've linked against the correct mimalloc; it would be sad if a build system change
# were to silently disturb this.
	@grep -q "corrupted free list entry" $@

leanchecker-paranoid: $(OUTBIN)/leanchecker-paranoid$(EXE)
