#!/bin/sh
# Full-engine WebAssembly build (WASI preview 1), two variants:
#   wasm/tstt-simd128.wasm   SIMD128 (every engine since 2021)
#   wasm/tstt-relaxed.wasm   SIMD128 + relaxed SIMD int8 dot product (Chrome 114+, Firefox 145+, Node 22+; Safari: no)
# the same two variants as a library for the browser (WASI reactor: no main, exports the C API, see web/tstt-wasm.js):
#   web/wasm/tstt-lib-simd128.wasm, web/wasm/tstt-lib-relaxed.wasm
# and, for cross-origin isolated pages, threaded library builds (wasm32-wasip1-threads: shared memory, wasi-threads,
# the engine's pthread pool; driven by web/tstt-wasm.js + web/tstt-thread.js):
#   web/wasm/tstt-lib-simd128-mt.wasm, web/wasm/tstt-lib-relaxed-mt.wasm
# plus the same four library builds with the Cohere Transcribe 2 runtime (-DTSTT_COHERE, tstt_set_language /
# tstt_set_mode exported, threaded builds with a 2 GiB maximum memory). The page loads them only for the Cohere model,
# so the default download does not grow:
#   web/wasm/tstt-lib-cohere-{simd128,relaxed}.wasm, web/wasm/tstt-lib-cohere-{simd128,relaxed}-mt.wasm
# The CLI builds (wasm/tstt-*.wasm, not shipped to the browser) include Cohere too.
# plus the C kernel unit tests (tests/test_kernels.c) and the GEMM benchmark (tests/bench_gemm.c) for each variant.
# Run with Node (node:wasi):  node wasm/tstt.mjs [--relaxed|--simd128|--auto] -m models/ctc_small.q8.tstt file.wav ...
# The JS side picks a variant with WebAssembly.validate (--auto, the default): one .wasm cannot fall back at run time,
# because a module with an unknown instruction does not validate.
#
# Needs a clang with the wasm32 target, wasm-ld, and a WASI sysroot + compiler-rt builtins. On macOS:
#   brew install llvm@22 lld@22 wasi-libc wasi-runtimes
# The CLI builds and the plain library builds are single-threaded (TSTT_NO_THREADS). The -mt builds need the
# wasm32-wasip1-threads sysroot (brew's wasi-libc ships it) and the matching compiler-rt builtins.
set -e
cd "$(dirname "$0")/.."
B=$(command -v brew >/dev/null 2>&1 && brew --prefix || echo /opt/homebrew)
CC=${CC:-$B/opt/llvm@22/bin/clang}
LD=${WASM_LD:-$B/opt/lld@22/bin/wasm-ld}
SYSROOT=${WASI_SYSROOT:-$B/opt/wasi-libc/share/wasi-sysroot}
RT=${WASI_RT:-$B/opt/wasi-runtimes/share/wasi-runtimes/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a}
RT_MT=${WASI_RT_MT:-$B/opt/wasi-runtimes/share/wasi-runtimes/lib/wasm32-unknown-wasip1-threads/libclang_rt.builtins.a}
# -ffp-contract=off: with relaxed SIMD enabled, LLVM may lower a contracted a*b+c to f32x4.relaxed_madd, which is
# fused on some hosts and not on others; off keeps every float result identical on every engine and CPU.
F="--target=wasm32-wasip1 --sysroot=$SYSROOT -O2 -std=c99 -ffp-contract=off -ffunction-sections -fdata-sections -Wall -Wextra -Wno-unused-function -DTSTT_NO_THREADS"
L="-fuse-ld=$LD -Wl,--gc-sections -Wl,-z,stack-size=1048576 -Wl,--initial-memory=33554432 $RT"
SRC="src/frontend.c src/model.c src/wav.c src/dispatch.c src/threads.c"
O=build/wasm
mkdir -p $O web/wasm
# library exports: the public API used by web/tstt-wasm.js, plus malloc/free for the buffers it passes in
EXPORTS="malloc free tstt_load_from_memory_ex tstt_free tstt_transcribe tstt_info tstt_session_bytes tstt_set_threads tstt_get_threads"
LX="-mexec-model=reactor -Wl,--strip-all"
for e in $EXPORTS; do LX="$LX -Wl,--export=$e"; done
LXC="$LX -Wl,--export=tstt_set_language -Wl,--export=tstt_set_mode"
C=-DTSTT_COHERE
for v in simd128 relaxed; do
    case $v in simd128) S="-msimd128";; relaxed) S="-msimd128 -mrelaxed-simd";; esac
    $CC $F $S -c src/kernels.c -o $O/kernels_$v.o
    $CC $F -DTSTT_SCALAR -DTSTT_KNAME=tstt_kernels_scalar -c src/kernels.c -o $O/kernels_scalar.o
    $CC $F $S $C $L cli/main.c $SRC $O/kernels_$v.o -lm -o wasm/tstt-$v.wasm
    $CC $F $S $L $LX $SRC $O/kernels_$v.o -lm -o web/wasm/tstt-lib-$v.wasm
    $CC $F $S $C $L $LXC $SRC $O/kernels_$v.o -lm -o web/wasm/tstt-lib-cohere-$v.wasm
    $CC $F $S $L tests/test_kernels.c src/dispatch.c src/threads.c $O/kernels_$v.o $O/kernels_scalar.o -lm -o $O/test_kernels-$v.wasm
    $CC $F $S $L -DTSTT_BENCH_THREADS tests/bench_gemm.c src/dispatch.c src/threads.c $O/kernels_$v.o -lm -o $O/bench_gemm-$v.wasm
done
# Threaded library: imported shared memory (the JS side creates it: 32 MiB initial, 1 GiB maximum, web/tstt-wasm.js
# MT_PAGES; a shared memory needs a maximum, and every thread instance uses the same one), wasi-threads thread-spawn.
# The Cohere builds declare a 2 GiB maximum (MT_PAGES_COHERE): the 4-bit model is 257 MB and its weights are unpacked
# to int8 at load (about 720 MB of WASM memory in total). The default builds keep 1 GiB, because a shared memory
# reserves its maximum up front and mobile Safari refuses large reservations.
FT=$(echo "$F" | sed 's/wasm32-wasip1/wasm32-wasip1-threads/; s/ -DTSTT_NO_THREADS//')
LT0="-fuse-ld=$LD -Wl,--gc-sections -Wl,-z,stack-size=1048576 -Wl,--initial-memory=33554432 -Wl,--import-memory -Wl,--export-memory -Wl,--shared-memory $RT_MT"
LT="$LT0 -Wl,--max-memory=1073741824"
LTC="$LT0 -Wl,--max-memory=2147483648"
for v in simd128 relaxed; do
    case $v in simd128) S="-msimd128";; relaxed) S="-msimd128 -mrelaxed-simd";; esac
    $CC $FT -pthread $S -c src/kernels.c -o $O/kernels_$v-mt.o
    $CC $FT -pthread $S $LT $LX -Wl,--export=wasi_thread_start $SRC $O/kernels_$v-mt.o -lm -o web/wasm/tstt-lib-$v-mt.wasm
    $CC $FT -pthread $S $C $LTC $LXC -Wl,--export=wasi_thread_start $SRC $O/kernels_$v-mt.o -lm -o web/wasm/tstt-lib-cohere-$v-mt.wasm
done
ls -la wasm/*.wasm web/wasm/*.wasm
