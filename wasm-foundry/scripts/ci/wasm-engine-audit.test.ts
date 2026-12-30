import { describe, expect, it } from 'vitest';
import { auditWasmForThreeEngines, formatEngineDiffMarkdown } from './wasm-engine-audit.ts';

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

const buildWasm = (funcName: string, body: number[]): Uint8Array => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const typeSec = encodeSection(1, [1, 0x60, 0, 0]);
  const funcSec = encodeSection(3, [1, 0]);
  const fnBody = [0, ...body, 0x0b];
  const codeSec = encodeSection(10, [1, ...encodeU32(fnBody.length), ...fnBody]);
  const fnNames = [1, ...encodeU32(0), ...encodeStr(funcName)];
  const nameSec = encodeSection(0, [
    ...encodeStr('name'),
    1,
    ...encodeU32(fnNames.length),
    ...fnNames,
  ]);
  return new Uint8Array([...magic, ...typeSec, ...funcSec, ...codeSec, ...nameSec]);
};

describe('wasm-engine-audit', () => {
  it('tracks legacy try nesting, tail calls, SIMD128 lane ops, atomics, and shadow stack', () => {
    // nested legacy try (depth 2), shadow-stack sub 512, atomic.fence, v128.load8_lane, return_call 0
    const body = [
      0x23,
      0x00, // global.get 0
      0x42,
      0x80,
      0x04, // i64.const 512
      0x7d, // i64.sub
      0x1a, // drop
      0x06,
      0x40, // try void (depth 1)
      0x06,
      0x40, // try void (depth 2)
      0xfe,
      0x03,
      0x00, // atomic.fence
      0x0b, // end try 2
      0x0b, // end try 1
      0xfd,
      0x54,
      0x00,
      0x00,
      0x00, // v128.load8_lane align=0 off=0 lane=0
      0x1a, // drop
      0x12,
      0x00, // return_call 0
    ];
    const report = auditWasmForThreeEngines(buildWasm('hot_fn', body));
    expect(report.totals.legacyTry).toBe(2);
    expect(report.totals.tryTable).toBe(0);
    expect(report.totals.maxTryNesting).toBe(2);
    expect(report.totals.atomicTotal).toBe(1);
    expect(report.totals.atomicFence).toBe(1);
    expect(report.totals.simdTotal).toBe(1);
    expect(report.totals.simdLaneOps).toBe(1);
    expect(report.totals.returnCall).toBe(1);
    expect(report.cliffs.spGt256).toBe(1);
    expect(report.simdScalarLaneRatio).toBe(100);
    expect(report.warnings.some((w) => w.includes('legacy'))).toBe(true);
  });

  it('rejects non-Wasm inputs cleanly', () => {
    expect(() => auditWasmForThreeEngines(new Uint8Array([0, 1, 2]))).toThrow(
      /not a valid WebAssembly binary/,
    );
  });

  it('formats A/B diff Markdown cleanly', () => {
    const base = auditWasmForThreeEngines(buildWasm('a', [0x06, 0x40, 0x0b]));
    const cand = auditWasmForThreeEngines(buildWasm('a', [0x01]));
    const md = formatEngineDiffMarkdown(base, cand);
    expect(md).toContain('Legacy `try` (`0x06`)');
    expect(md).toContain('1 → 0 (-1)');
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
      0x12,
      0x00, // return_call 0 (must still be decoded cleanly)
    ];
    const report = auditWasmForThreeEngines(buildWasm('eh_table_fn', body));
    expect(report.totals.tryTable).toBe(1);
    expect(report.totals.legacyTry).toBe(0);
    expect(report.totals.returnCall).toBe(1);

    const invalidBody = [0x1f, 0x40, 0x01, 0x04, 0x00, 0x0b];
    expect(() => auditWasmForThreeEngines(buildWasm('bad_eh', invalidBody))).toThrow(
      /Invalid try_table catch kind: 0x4/,
    );
  });
});
