import { describe, expect, it } from 'vitest';
import {
  buildAbDeltas,
  formatAbMarkdown,
  parseTurbofanDisasm,
  parseWasmModuleStats,
} from './turbofan-func-ab.ts';

const encodeU32 = (value: number): number[] => {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return bytes;
};

const encodeStr = (s: string): number[] => {
  const raw = [...Buffer.from(s, 'utf8')];
  return [...encodeU32(raw.length), ...raw];
};

const encodeSection = (id: number, payload: number[]): number[] => [
  id,
  ...encodeU32(payload.length),
  ...payload,
];

const buildMinimalWasm = (options: {
  readonly funcName: string;
  readonly bodyBytes: number[];
}): Uint8Array => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // 1 type: () -> ()
  const typeSec = encodeSection(1, [1, 0x60, 0, 0]);
  // 1 defined function using type 0
  const funcSec = encodeSection(3, [1, 0]);
  // code body: 0 local groups + bodyBytes + end (0x0b)
  const fnBody = [0, ...options.bodyBytes, 0x0b];
  const codeSec = encodeSection(10, [1, ...encodeU32(fnBody.length), ...fnBody]);
  // name custom section (subsection 1 = function names)
  const fnNamePayload = [1, ...encodeU32(0), ...encodeStr(options.funcName)];
  const nameSub = [1, ...encodeU32(fnNamePayload.length), ...fnNamePayload];
  const nameSec = encodeSection(0, [...encodeStr('name'), ...nameSub]);
  return new Uint8Array([...magic, ...typeSec, ...funcSec, ...codeSec, ...nameSec]);
};

describe('turbofan-func-ab', () => {
  it('parses Wasm function size, try count, self recursion, and shadow-stack frame', () => {
    // global.get 0; i64.const 128 (0x80 0x01); i64.sub (0x7d); try empty; end; call 0
    const body = [
      0x23,
      0x00, // global.get 0
      0x42,
      0x80,
      0x01, // i64.const 128
      0x7d, // i64.sub
      0x1a, // drop
      0x06,
      0x40, // try void
      0x0b, // end
      0x10,
      0x00, // call 0 (self)
    ];
    const wasm = buildMinimalWasm({ funcName: 'whnf_core_stub', bodyBytes: body });
    const stats = parseWasmModuleStats(wasm, { demangle: false });
    expect(stats.size).toBe(1);
    const fn = stats.get(0);
    expect(fn).toBeDefined();
    expect(fn!.name).toBe('whnf_core_stub');
    expect(fn!.tryCount).toBe(1);
    expect(fn!.callCount).toBe(1);
    expect(fn!.selfCallCount).toBe(1);
    expect(fn!.shadowStackBytes).toBe(128);
  });

  it('rejects non-Wasm binaries cleanly', () => {
    expect(() => parseWasmModuleStats(new Uint8Array([1, 2, 3, 4]))).toThrow(
      /not a valid WebAssembly binary/,
    );
  });

  it('parses V8 TurboFan x86-64 metrics including frame size, stores, loads, and traps', () => {
    const sample = `
--- WebAssembly code ---
name: lean::type_checker::whnf_core(lean::expr const&, bool, bool)
index: 1605
kind: wasm function
compiler: TurboFan
Body (size = 74944 = 74912 + 32 padding)
Instructions (size = 70528)
0000011844ECD2C7     7  4881ecb8010000       REX.W subq rsp,0x1b8
0000011844ECD2D2    12  488945c8             REX.W movq [rbp-0x38],rax
0000011844ECD2D6    16  48895d98             REX.W movq [rbp-0x68],rbx
0000011844ECD344    84  488b45c8             REX.W movq rax,[rbp-0x38]
0000011844ECD350    90  49bcffff3f00         REX.W movq r12,0x3fffff
Protected instructions:
  0x1234 trap
  0x5678 trap

RelocInfo (size = 10)
--- End code ---
`;
    const parsed = parseTurbofanDisasm(sample);
    const m = parsed.get(1605);
    expect(m).toBeDefined();
    expect(m!.bodyBytes).toBe(74944);
    expect(m!.x64InstBytes).toBe(70528);
    expect(m!.stackFrameBytes).toBe(0x1b8);
    expect(m!.stackStores).toBe(2);
    expect(m!.stackLoads).toBe(1);
    expect(m!.stackMemOps).toBe(3);
    expect(m!.protectedTraps).toBe(2);
    expect(m!.explicitOobCmp).toBe(1);
  });

  it('builds symbol-based A/B deltas even when numeric indices shift', () => {
    const baseStats = parseWasmModuleStats(
      buildMinimalWasm({ funcName: 'lean_whnf', bodyBytes: [0x06, 0x40, 0x0b, 0x06, 0x40, 0x0b] }),
      { demangle: false },
    );
    const candStats = parseWasmModuleStats(
      buildMinimalWasm({ funcName: 'lean_whnf', bodyBytes: [0x01] }),
      { demangle: false },
    );
    const deltas = buildAbDeltas(baseStats, candStats, {
      match: /lean_whnf/,
    });
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.deltaTryCount).toBe(-2);
    const md = formatAbMarkdown(deltas);
    expect(md).toContain('lean_whnf');
    expect(md).toContain('2 → 0 (-2)');
  });

  it('decodes rethrow (0x09), delegate (0x18), and atomic.fence (0xfe 0x03) without losing sync', () => {
    const body = [
      0x06,
      0x40, // try void
      0x18,
      0x00, // delegate 0
      0x06,
      0x40, // try void
      0x07,
      0x00, // catch tag 0
      0xfe,
      0x03,
      0x00, // atomic.fence
      0x09,
      0x00, // rethrow 0
      0x0b, // end
      0x10,
      0x00, // call 0 (must still be decoded cleanly!)
    ];
    const stats = parseWasmModuleStats(buildMinimalWasm({ funcName: 'eh_fn', bodyBytes: body }), {
      demangle: false,
    });
    const fn = stats.get(0)!;
    expect(fn.tryCount).toBe(2);
    expect(fn.callCount).toBe(1);
    expect(fn.selfCallCount).toBe(1);
  });

  it('decodes try_table (0x1f) catch, catch_ref, catch_all, and catch_all_ref without losing sync', () => {
    const body = [
      0x1f,
      0x40, // try_table void
      0x04, // 4 catch clauses
      0x00,
      0x00,
      0x00, // catch tag=0 label=0
      0x01,
      0x00,
      0x00, // catch_ref tag=0 label=0
      0x02,
      0x00, // catch_all label=0
      0x03,
      0x00, // catch_all_ref label=0
      0x0b, // end try_table
      0x10,
      0x00, // call 0 (must still be decoded cleanly)
    ];
    const stats = parseWasmModuleStats(
      buildMinimalWasm({ funcName: 'eh_table_fn', bodyBytes: body }),
      { demangle: false },
    );
    const fn = stats.get(0)!;
    expect(fn.tryCount).toBe(1);
    expect(fn.callCount).toBe(1);
    expect(fn.selfCallCount).toBe(1);

    const invalidBody = [0x1f, 0x40, 0x01, 0x04, 0x00, 0x0b];
    expect(() =>
      parseWasmModuleStats(buildMinimalWasm({ funcName: 'bad_eh', bodyBytes: invalidBody }), {
        demangle: false,
      }),
    ).toThrow(/Invalid try_table catch kind: 0x4/);
  });
});
