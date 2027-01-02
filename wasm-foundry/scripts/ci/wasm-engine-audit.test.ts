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

const encodeU64 = (value: bigint): number[] => {
  const bytes: number[] = [];
  let v = value;
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    bytes.push(b);
  } while (v !== 0n);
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

  it('decodes unsigned u64 memarg offsets (including bit-6-set final LEB128 bytes) without sign extension', () => {
    const body = [
      // i32.load align=2 offset=0x40 (64 B — final byte 0x40 has bit 6 set; must NOT go negative)
      0x41,
      0x00,
      0x28,
      0x02,
      ...encodeU64(0x40n),
      0x1a,
      // i32.load align=2 offset=0x8000000 (128 MiB -> largeMemOffset1M)
      0x41,
      0x00,
      0x28,
      0x02,
      ...encodeU64(0x8000000n),
      0x1a,
      // i32.load align=2 offset=(1n << 62n) -> largeMemOffset4G
      0x41,
      0x00,
      0x28,
      0x02,
      ...encodeU64(1n << 62n),
      0x1a,
      // i32.load align=2 offset=0xffff_ffff_ffff_ffffn (max u64) -> largeMemOffset4G
      0x41,
      0x00,
      0x28,
      0x02,
      ...encodeU64(0xffff_ffff_ffff_ffffn),
      0x1a,
      // i64.const -1 (signed LEB128 0x7f) must continue decoding cleanly
      0x42,
      0x7f,
      0x1a,
    ];
    const report = auditWasmForThreeEngines(buildWasm('u64_memarg_fn', body));
    expect(report.totals.largeMemOffset1M).toBe(1);
    expect(report.totals.largeMemOffset4G).toBe(2);
  });

  it('rejects overflowing or overlong 10-byte LEB128 u64 memarg offsets', () => {
    const overflow10thByte = [
      0x41, 0x00, 0x28, 0x02, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02, 0x1a,
    ];
    expect(() => auditWasmForThreeEngines(buildWasm('bad_u64_overflow', overflow10thByte))).toThrow(
      /Invalid LEB128 u64/,
    );

    const overlong10thByte = [
      0x41, 0x00, 0x28, 0x02, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00,
      0x1a,
    ];
    expect(() => auditWasmForThreeEngines(buildWasm('bad_u64_overlong', overlong10thByte))).toThrow(
      /Invalid LEB128 u64/,
    );
  });

  it('parses Memory64 table and memory imports with u64 limits cleanly', () => {
    const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    const typeSec = encodeSection(1, [1, 0x60, 0, 0]);
    const importPayload = [
      3,
      // 1) Memory64 memory import: flags=0x05 (has max + memory64), min=1, max=(1n << 42n)
      ...encodeStr('env'),
      ...encodeStr('memory'),
      0x02,
      0x05,
      ...encodeU64(1n),
      ...encodeU64(1n << 42n),
      // 2) Table64 table import: funcref (0x70), flags=0x05, min=1, max=(1n << 40n)
      ...encodeStr('env'),
      ...encodeStr('tbl'),
      0x01,
      0x70,
      0x05,
      ...encodeU64(1n),
      ...encodeU64(1n << 40n),
      // 3) Function import after Memory64/Table64 entries to verify stream alignment
      ...encodeStr('env'),
      ...encodeStr('host_fn'),
      0x00,
      ...encodeU32(0),
    ];
    const importSec = encodeSection(2, importPayload);
    const funcSec = encodeSection(3, [1, 0]);
    const nestedTry = [...Array(16).fill([0x06, 0x40]).flat(), 0x12, 0x01, ...Array(16).fill(0x0b)];
    const fnBody = [0, ...nestedTry, 0x0b];
    const codeSec = encodeSection(10, [1, ...encodeU32(fnBody.length), ...fnBody]);
    const fnNames = [1, ...encodeU32(1), ...encodeStr('mem64_fn')];
    const nameSec = encodeSection(0, [
      ...encodeStr('name'),
      1,
      ...encodeU32(fnNames.length),
      ...fnNames,
    ]);
    const wasm = new Uint8Array([
      ...magic,
      ...typeSec,
      ...importSec,
      ...funcSec,
      ...codeSec,
      ...nameSec,
    ]);
    const report = auditWasmForThreeEngines(wasm);
    expect(report.totals.returnCall).toBe(1);
    expect(report.topByTryNest[0]?.index).toBe(1);
    expect(report.topByTryNest[0]?.name).toBe('mem64_fn');
  });
});

describe('auditWasmForThreeEngines', () => {
  it('pops legacy try nesting on delegate (0x18) without a trailing end', () => {
    const sequentialDelegates = Array.from({ length: 16 }, () => [0x06, 0x40, 0x18, 0x00]).flat();
    const body = [...sequentialDelegates, 0x06, 0x40, 0x0b, 0x12, 0x00];
    const report = auditWasmForThreeEngines(buildWasm('seq_delegate_fn', body));
    expect(report.totals.legacyTry).toBe(17);
    expect(report.totals.maxTryNesting).toBe(1);
    expect(report.totals.maxNestingDepth).toBe(1);
    expect(report.totals.returnCall).toBe(1);
    expect(report.topByTryNest).toEqual([]);
    expect(report.warnings.some((w) => w.includes('Deep `try` nesting'))).toBe(false);
  });

  it('consumes multi-byte LEB128 catch (0x07) and delegate (0x18) immediates cleanly', () => {
    // 134 encodes as [0x86, 0x01]; 0x06 matches legacy `try` if not consumed as an immediate.
    const multiByteIdx = encodeU32(134);
    const body = [
      0x06,
      0x40, // try void
      0x07,
      ...multiByteIdx, // catch 134
      0x0b, // end
      0x06,
      0x40, // try void
      0x18,
      ...multiByteIdx, // delegate 134
      0x12,
      0x00, // return_call 0
    ];
    const report = auditWasmForThreeEngines(buildWasm('multibyte_eh_fn', body));
    expect(report.totals.legacyTry).toBe(2);
    expect(report.totals.maxTryNesting).toBe(1);
    expect(report.totals.maxNestingDepth).toBe(1);
    expect(report.totals.returnCall).toBe(1);
  });

  it('preserves block and try nesting depth across nested try, block, catch, catch_all, and delegate', () => {
    const body = [
      0x06,
      0x40, // outer try (nest=1, tryNest=1)
      0x02,
      0x40, // block (nest=2, tryNest=1)
      0x06,
      0x40, // inner try #1 (nest=3, tryNest=2)
      0x18,
      0x01, // delegate 1 (nest=2, tryNest=1)
      0x06,
      0x40, // inner try #2 (nest=3, tryNest=2)
      0x07,
      0x00, // catch 0 (nest=3, tryNest=2)
      0x19, // catch_all (nest=3, tryNest=2)
      0x0b, // end inner try #2 (nest=2, tryNest=1)
      0x0b, // end block (nest=1, tryNest=1)
      0x0b, // end outer try (nest=0, tryNest=0)
      0x06,
      0x40, // sibling try (nest=1, tryNest=1)
      0x0b, // end sibling try (nest=0, tryNest=0)
      0x12,
      0x00, // return_call 0
    ];
    const report = auditWasmForThreeEngines(buildWasm('nested_eh_fn', body));
    expect(report.totals.legacyTry).toBe(4);
    expect(report.totals.maxTryNesting).toBe(2);
    expect(report.totals.maxNestingDepth).toBe(3);
    expect(report.totals.returnCall).toBe(1);
  });

  it('counts only the "name" custom section payload in totals.nameBytes', () => {
    const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    const typeSec = encodeSection(1, [1, 0x60, 0, 0]);
    const funcSec = encodeSection(3, [1, 0]);
    const nestedTry = [...Array(16).fill([0x06, 0x40]).flat(), ...Array(16).fill(0x0b)];
    const fnBody = [0, ...nestedTry, 0x0b];
    const codeSec = encodeSection(10, [1, ...encodeU32(fnBody.length), ...fnBody]);

    const producersSec = encodeSection(0, [...encodeStr('producers'), 0x01, 0x02, 0x03, 0x04]);
    const debugSec = encodeSection(0, [...encodeStr('debug'), 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
    const prefixCollisionSec = encodeSection(0, [...encodeStr('name_extra'), 0x10, 0x20]);

    const fnNames = [1, ...encodeU32(0), ...encodeStr('target_fn')];
    const namePayload = [...encodeStr('name'), 1, ...encodeU32(fnNames.length), ...fnNames];
    const nameSec = encodeSection(0, namePayload);

    const wasm = new Uint8Array([
      ...magic,
      ...typeSec,
      ...funcSec,
      ...codeSec,
      ...producersSec,
      ...debugSec,
      ...prefixCollisionSec,
      ...nameSec,
    ]);
    const report = auditWasmForThreeEngines(wasm);
    expect(report.totals.nameBytes).toBe(namePayload.length);
    expect(report.topByTryNest[0]?.name).toBe('target_fn');
  });

  it('reports zero nameBytes when only non-"name" custom sections are present', () => {
    const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    const typeSec = encodeSection(1, [1, 0x60, 0, 0]);
    const funcSec = encodeSection(3, [1, 0]);
    const fnBody = [0, 0x01, 0x0b];
    const codeSec = encodeSection(10, [1, ...encodeU32(fnBody.length), ...fnBody]);
    const producersSec = encodeSection(0, [...encodeStr('producers'), 0x00]);
    const targetFeaturesSec = encodeSection(0, [...encodeStr('target_features'), 0x00]);

    const wasm = new Uint8Array([
      ...magic,
      ...typeSec,
      ...funcSec,
      ...codeSec,
      ...producersSec,
      ...targetFeaturesSec,
    ]);
    const report = auditWasmForThreeEngines(wasm);
    expect(report.totals.nameBytes).toBe(0);
  });
});
