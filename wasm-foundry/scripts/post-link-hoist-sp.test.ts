import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hoistShadowStackSp } from './post-link-hoist-sp.ts';

const I32 = 0x7f;
const I64 = 0x7e;

const uleb = (value: number): number[] => {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
};

const sleb = (value: number): number[] => {
  const out: number[] = [];
  let v = value | 0;
  while (true) {
    let b = v & 0x7f;
    v >>= 7;
    const done = (v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0);
    if (!done) b |= 0x80;
    out.push(b);
    if (done) return out;
  }
};

const sleb64 = (value: bigint): number[] => {
  const out: number[] = [];
  let v = value;
  while (true) {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    const done = (v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0);
    if (!done) b |= 0x80;
    out.push(b);
    if (done) return out;
  }
};

const section = (id: number, payload: number[]): number[] => [
  id,
  ...uleb(payload.length),
  ...payload,
];

const strBytes = (s: string): number[] => {
  const encoded = Buffer.from(s, 'utf8');
  return [...uleb(encoded.length), ...encoded];
};

const funcType = (params: number[], results: number[]): number[] => [
  0x60,
  ...uleb(params.length),
  ...params,
  ...uleb(results.length),
  ...results,
];

const funcBody = (locals: Array<[number, number]>, code: number[]): number[] => {
  const body: number[] = [...uleb(locals.length)];
  for (const [count, type] of locals) {
    body.push(...uleb(count), type);
  }
  body.push(...code, 0x0b);
  return [...uleb(body.length), ...body];
};

const buildModule = (opts: {
  types: number[][];
  functions: number[];
  memory64?: boolean;
  spType: 'i32' | 'i64';
  spInit: number;
  exports: Array<[string, number, number]>;
  bodies: number[][];
}): Uint8Array => {
  const spValType = opts.spType === 'i64' ? I64 : I32;
  const initExpr =
    opts.spType === 'i64'
      ? [0x42, ...sleb64(BigInt(opts.spInit)), 0x0b]
      : [0x41, ...sleb(opts.spInit), 0x0b];
  const memEntry = opts.memory64 ? [0x04, 0x01] : [0x00, 0x01];

  const typePayload = [...uleb(opts.types.length), ...opts.types.flat()];
  const funcPayload = [
    ...uleb(opts.functions.length),
    ...opts.functions.map((t) => uleb(t)).flat(),
  ];
  const memPayload = [...uleb(1), ...memEntry];
  const globalPayload = [...uleb(1), spValType, 0x01, ...initExpr];
  const exportPayload = [
    ...uleb(opts.exports.length),
    ...opts.exports.flatMap(([name, kind, idx]) => [...strBytes(name), kind, ...uleb(idx)]),
  ];
  const codePayload = [...uleb(opts.bodies.length), ...opts.bodies.flat()];

  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(1, typePayload),
    ...section(3, funcPayload),
    ...section(5, memPayload),
    ...section(6, globalPayload),
    ...section(7, exportPayload),
    ...section(10, codePayload),
  ]);
};

const countOpcode = (wasm: Uint8Array, targetOp: number): number => {
  // Scan only Code section payloads for a given opcode in our small synthetic test modules.
  let pos = 8;
  while (pos < wasm.length) {
    const id = wasm[pos++]!;
    let size = 0;
    let shift = 0;
    while (true) {
      const b = wasm[pos++]!;
      size |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    if (id === 10) {
      let count = 0;
      for (let i = pos; i < pos + size; i++) {
        if (wasm[i] === targetOp) count++;
      }
      return count;
    }
    pos += size;
  }
  return 0;
};

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

describe('post-link-hoist-sp', () => {
  it('hoists SP restore and rewrites tail call to return_call for Wasm32 (and preserves runtime semantics)', async () => {
    // func 0: (i32) -> i32  { return arg0 + 7; }
    // func 1: (i32) -> i32  { sp -= 16; fp = sp; *(i32*)fp = arg0 + 1; r = func0(*(i32*)fp); sp = fp + 16; return r; }
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [
        ['entry', 0, 1],
        ['sp', 3, 0],
      ],
      bodies: [
        funcBody([], [0x20, 0x00, 0x41, 0x07, 0x6a]),
        funcBody(
          [[1, I32]], // local 1 = fp
          [
            0x23,
            0x00, // global.get $sp
            0x41,
            0x10, // i32.const 16
            0x6b, // i32.sub
            0x22,
            0x01, // local.tee $fp
            0x24,
            0x00, // global.set $sp
            // *(i32*)fp = arg0 + 1
            0x20,
            0x01, // local.get $fp
            0x20,
            0x00, // local.get $arg0
            0x41,
            0x01, // i32.const 1
            0x6a, // i32.add
            0x36,
            0x02,
            0x00, // i32.store align=4 offset=0
            // arg = *(i32*)fp
            0x20,
            0x01, // local.get $fp
            0x28,
            0x02,
            0x00, // i32.load align=4 offset=0
            0x10,
            0x00, // call func 0
            // epilogue SP restore
            0x20,
            0x01, // local.get $fp
            0x41,
            0x10, // i32.const 16
            0x6a, // i32.add
            0x24,
            0x00, // global.set $sp
          ],
        ),
      ],
    });

    expect(WebAssembly.validate(toBufferSource(wasm))).toBe(true);
    const res = hoistShadowStackSp(wasm);
    expect(res.spGlobalIndex).toBe(0);
    expect(res.spType).toBe('i32');
    expect(res.stats.rewrittenFunctions).toBe(1);
    expect(res.stats.hoistedTailCalls).toBe(1);
    expect(WebAssembly.validate(toBufferSource(res.bytes))).toBe(true);
    expect(countOpcode(res.bytes, 0x12)).toBeGreaterThanOrEqual(1);

    const beforeMod = await WebAssembly.instantiate(toBufferSource(wasm));
    const afterMod = await WebAssembly.instantiate(toBufferSource(res.bytes));
    const beforeEntry = beforeMod.instance.exports.entry as (x: number) => number;
    const afterEntry = afterMod.instance.exports.entry as (x: number) => number;
    const beforeSp = beforeMod.instance.exports.sp as WebAssembly.Global;
    const afterSp = afterMod.instance.exports.sp as WebAssembly.Global;

    expect(afterEntry(34)).toBe(beforeEntry(34));
    expect(afterEntry(34)).toBe(42);
    expect(afterSp.value).toBe(beforeSp.value);
    expect(afterSp.value).toBe(1024);

    // Idempotency check
    const res2 = hoistShadowStackSp(res.bytes);
    expect(res2.stats.hoistedTailCalls).toBe(0);
    expect(Buffer.from(res2.bytes).equals(Buffer.from(res.bytes))).toBe(true);
  });

  it('hoists SP restore for Wasm64 (i64 SP, memory64, Pattern B prologue, local.set $ret wrap)', () => {
    // func 0: (i64) -> i64
    // func 1: (i64) -> i64 with Pattern B prologue and local.set $ret around SP restore + return
    const wasm = buildModule({
      types: [funcType([I64], [I64])],
      functions: [0, 0],
      memory64: true,
      spType: 'i64',
      spInit: 4096,
      exports: [['entry', 0, 1]],
      bodies: [
        funcBody([], [0x20, 0x00, 0x42, 0x01, 0x7c]),
        funcBody(
          [[2, I64]], // local 1 = fp, local 2 = ret
          [
            0x23,
            0x00, // global.get $sp
            0x42,
            0x20, // i64.const 32
            0x7d, // i64.sub
            0x21,
            0x01, // local.set $fp
            0x20,
            0x01, // local.get $fp
            0x24,
            0x00, // global.set $sp
            // arg = *(i64*)(fp + 8)
            0x20,
            0x01, // local.get $fp
            0x42,
            0x08, // i64.const 8
            0x7c, // i64.add
            0x29,
            0x03,
            0x00, // i64.load align=8 offset=0
            0x10,
            0x00, // call func 0
            0x21,
            0x02, // local.set $ret
            0x23,
            0x00, // global.get $sp
            0x42,
            0x20, // i64.const 32
            0x7c, // i64.add
            0x24,
            0x00, // global.set $sp
            0x20,
            0x02, // local.get $ret
            0x0f, // return
          ],
        ),
      ],
    });

    expect(WebAssembly.validate(toBufferSource(wasm))).toBe(true);
    const res = hoistShadowStackSp(wasm);
    expect(res.spGlobalIndex).toBe(0);
    expect(res.spType).toBe('i64');
    expect(res.stats.rewrittenFunctions).toBe(1);
    expect(res.stats.hoistedTailCalls).toBe(1);
    expect(WebAssembly.validate(toBufferSource(res.bytes))).toBe(true);

    // Idempotency check
    const res2 = hoistShadowStackSp(res.bytes);
    expect(res2.stats.hoistedTailCalls).toBe(0);
    expect(Buffer.from(res2.bytes).equals(Buffer.from(res.bytes))).toBe(true);
  });

  it('conservatively skips functions where $fp escapes as a call argument', () => {
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [['entry', 0, 1]],
      bodies: [
        funcBody([], [0x20, 0x00]),
        funcBody(
          [[1, I32]],
          [
            0x23,
            0x00, // global.get $sp
            0x41,
            0x10, // i32.const 16
            0x6b, // i32.sub
            0x22,
            0x01, // local.tee $fp
            0x24,
            0x00, // global.set $sp
            0x20,
            0x01, // local.get $fp (escapes!)
            0x10,
            0x00, // call func 0
            0x20,
            0x01, // local.get $fp
            0x41,
            0x10, // i32.const 16
            0x6a, // i32.add
            0x24,
            0x00, // global.set $sp
          ],
        ),
      ],
    });

    const res = hoistShadowStackSp(wasm);
    expect(res.stats.hoistedTailCalls).toBe(0);
    expect(res.stats.skippedEscapingFp).toBe(1);
    expect(Buffer.from(res.bytes).equals(Buffer.from(wasm))).toBe(true);
  });

  it('conservatively skips functions where global.get $sp escapes as a call argument or stored value', () => {
    const escapeViaCall = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [['entry', 0, 1]],
      bodies: [
        funcBody([], [0x20, 0x00]),
        funcBody(
          [[1, I32]],
          [
            0x23,
            0x00, // global.get $sp
            0x41,
            0x10, // i32.const 16
            0x6b, // i32.sub
            0x22,
            0x01, // local.tee $fp
            0x24,
            0x00, // global.set $sp
            0x23,
            0x00, // global.get $sp (aliases $fp, escapes as call arg!)
            0x10,
            0x00, // call func 0
            0x20,
            0x01, // local.get $fp
            0x41,
            0x10, // i32.const 16
            0x6a, // i32.add
            0x24,
            0x00, // global.set $sp
          ],
        ),
      ],
    });

    const callRes = hoistShadowStackSp(escapeViaCall);
    expect(callRes.stats.hoistedTailCalls).toBe(0);
    expect(callRes.stats.skippedEscapingFp).toBe(1);
    expect(Buffer.from(callRes.bytes).equals(Buffer.from(escapeViaCall))).toBe(true);

    const escapeViaStore = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [['entry', 0, 1]],
      bodies: [
        funcBody([], [0x20, 0x00]),
        funcBody(
          [[1, I32]],
          [
            0x23,
            0x00, // global.get $sp
            0x41,
            0x10, // i32.const 16
            0x6b, // i32.sub
            0x22,
            0x01, // local.tee $fp
            0x24,
            0x00, // global.set $sp
            0x20,
            0x01, // local.get $fp (store base)
            0x23,
            0x00, // global.get $sp (stored as value — escapes!)
            0x36,
            0x02,
            0x00, // i32.store
            0x20,
            0x00, // local.get 0
            0x10,
            0x00, // call func 0
            0x20,
            0x01, // local.get $fp
            0x41,
            0x10, // i32.const 16
            0x6a, // i32.add
            0x24,
            0x00, // global.set $sp
          ],
        ),
      ],
    });

    const storeRes = hoistShadowStackSp(escapeViaStore);
    expect(storeRes.stats.hoistedTailCalls).toBe(0);
    expect(storeRes.stats.skippedEscapingFp).toBe(1);
    expect(Buffer.from(storeRes.bytes).equals(Buffer.from(escapeViaStore))).toBe(true);
  });

  it('still hoists when global.get $sp is used only as a non-escaping load base and epilogue restore', () => {
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [['entry', 0, 1]],
      bodies: [
        funcBody([], [0x20, 0x00]),
        funcBody(
          [[1, I32]],
          [
            0x23,
            0x00, // global.get $sp
            0x41,
            0x10, // i32.const 16
            0x6b, // i32.sub
            0x22,
            0x01, // local.tee $fp
            0x24,
            0x00, // global.set $sp
            0x23,
            0x00, // global.get $sp (non-escaping load base)
            0x28,
            0x02,
            0x00, // i32.load
            0x10,
            0x00, // call func 0
            0x23,
            0x00, // global.get $sp
            0x41,
            0x10, // i32.const 16
            0x6a, // i32.add
            0x24,
            0x00, // global.set $sp
          ],
        ),
      ],
    });

    const res = hoistShadowStackSp(wasm);
    expect(res.stats.hoistedTailCalls).toBe(1);
    expect(res.stats.skippedEscapingFp).toBe(0);
  });

  it('conservatively skips tail call when caller and callee result types differ', () => {
    // func 0: () -> i32
    // func 1: () -> void  (calls func 0, drops result, restores sp)
    const wasm = buildModule({
      types: [funcType([], [I32]), funcType([], [])],
      functions: [0, 1],
      spType: 'i32',
      spInit: 1024,
      exports: [['entry', 0, 1]],
      bodies: [
        funcBody([], [0x41, 0x01]),
        funcBody(
          [[1, I32]],
          [
            0x23,
            0x00, // global.get $sp
            0x41,
            0x10, // i32.const 16
            0x6b, // i32.sub
            0x22,
            0x01, // local.tee $fp
            0x24,
            0x00, // global.set $sp
            0x10,
            0x00, // call func 0 (returns i32, caller returns void)
            0x20,
            0x01, // local.get $fp
            0x41,
            0x10, // i32.const 16
            0x6a, // i32.add
            0x24,
            0x00, // global.set $sp
            0x1a, // drop
          ],
        ),
      ],
    });

    const res = hoistShadowStackSp(wasm);
    expect(res.stats.hoistedTailCalls).toBe(0);
    expect(Buffer.from(res.bytes).equals(Buffer.from(wasm))).toBe(true);
  });

  it('decodes try_table catch_ref (2 u32s), catch_all/catch_all_ref (1 u32), and rejects unknown catch kinds', () => {
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0, 0, 0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [],
      bodies: [
        // func 0: leaf
        funcBody([], [0x20, 0x00]),
        // func 1: try_table with catch_ref (0x01) tag=0 label=0x0b (0x0b equals `end` opcode!).
        // Old bug read only 1 u32, decoding 0x0b as `end` and dropping tryDepth to 0 before the tail call.
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x1f, 0x7f, 0x01, 0x01, 0x00,
            0x0b, 0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00, 0x0f, 0x0b,
          ],
        ),
        // func 2: try_table with catch_all (0x02, label=0) and catch_all_ref (0x03, label=0),
        // body is `nop` (0x01) + `end` (0x0b), followed by a hoistable tail call outside try_table.
        // Old bug consumed 0x01 as a second u32 immediate for catch_all, desyncing the body.
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x1f, 0x40, 0x02, 0x02, 0x00,
            0x03, 0x00, 0x01, 0x0b, 0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24,
            0x00,
          ],
        ),
        // func 3: try_table with catch (0x00, tag=0, label=0), body `nop`, then hoistable tail call.
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x1f, 0x40, 0x01, 0x00, 0x00,
            0x00, 0x01, 0x0b, 0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
          ],
        ),
        // func 4: try_table with invalid catch kind 0x04 — decoder must bail out (return null)
        // and refuse to hoist the trailing tail call.
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x1f, 0x40, 0x01, 0x04, 0x00,
            0x01, 0x0b, 0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
          ],
        ),
      ],
    });

    const res = hoistShadowStackSp(wasm);
    // Only func 2 (catch_all + catch_all_ref) and func 3 (catch) should hoist their outer tail calls;
    // func 1 (tail call inside catch_ref try_table) and func 4 (invalid catch kind 0x04) must not hoist.
    expect(res.stats.hoistedTailCalls).toBe(2);
    expect(res.stats.rewrittenFunctions).toBe(2);
  });

  it('pops tryDepth and controlStack on legacy delegate (0x18) without trailing end', () => {
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0, 0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [],
      bodies: [
        // func 0: leaf
        funcBody([], [0x20, 0x00]),
        // func 1: try (void) { nop } delegate 0; followed by hoistable tail call
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x06, 0x40, 0x01, 0x18, 0x00,
            0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
          ],
        ),
        // func 2: nested block (i32) { try (void) { nop } delegate 0; tail_call; return }
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x02, 0x7f, 0x06, 0x40, 0x01,
            0x18, 0x00, 0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00, 0x0f,
            0x0b,
          ],
        ),
        // func 3: tail call INSIDE try { ... } delegate 0 must still be skipped conservatively
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x06, 0x7f, 0x20, 0x00, 0x10,
            0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00, 0x0f, 0x18, 0x00,
          ],
        ),
      ],
    });

    const res = hoistShadowStackSp(wasm);
    expect(res.stats.hoistedTailCalls).toBe(2);
    expect(res.stats.rewrittenFunctions).toBe(2);
    expect(res.stats.skippedTryCatch).toBe(1);
  });

  it('supports CLI --in / --out / --json and --dry-run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hoist-sp-test-'));
    try {
      const inFile = join(dir, 'in.wasm');
      const outFile = join(dir, 'out.wasm');
      const wasm = buildModule({
        types: [funcType([I32], [I32])],
        functions: [0, 0],
        spType: 'i32',
        spInit: 1024,
        exports: [['entry', 0, 1]],
        bodies: [
          funcBody([], [0x20, 0x00]),
          funcBody(
            [[1, I32]],
            [
              0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x20, 0x01, 0x28, 0x02, 0x00,
              0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
            ],
          ),
        ],
      });
      writeFileSync(inFile, wasm);

      const dryJson = execFileSync(
        process.execPath,
        [
          join(process.cwd(), 'scripts/post-link-hoist-sp.ts'),
          '--in',
          inFile,
          '--dry-run',
          '--json',
        ],
        { encoding: 'utf8' },
      );
      const dryStats = JSON.parse(dryJson) as { hoistedTailCalls: number; dryRun: boolean };
      expect(dryStats.dryRun).toBe(true);
      expect(dryStats.hoistedTailCalls).toBe(1);

      execFileSync(
        process.execPath,
        [join(process.cwd(), 'scripts/post-link-hoist-sp.ts'), '--in', inFile, '--out', outFile],
        { encoding: 'utf8' },
      );
      const outBytes = readFileSync(outFile);
      expect(WebAssembly.validate(outBytes)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hoists global.get $sp epilogue with if/else return and fp+offset load/store', async () => {
    const wasm = buildModule({
      types: [funcType([I32], [I32]), funcType([], [])],
      functions: [0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [
        ['entry', 0, 1],
        ['sp', 3, 0],
      ],
      bodies: [
        // func 0: (x) => x + 1
        funcBody([], [0x20, 0x00, 0x41, 0x01, 0x6a]),
        // func 1: allocates 16B frame, stores at fp+4, loads from fp+4, then branches with early return
        funcBody(
          [[1, I32]],
          [
            // prologue: fp = sp - 16; sp = fp
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00,
            // *(fp + 4) = x + 3
            0x20, 0x01, 0x41, 0x04, 0x6a, 0x20, 0x00, 0x41, 0x03, 0x6a, 0x36, 0x02, 0x00,
            // if (x) { return callee(*(fp + 4)); } else { return callee(10); }
            0x20, 0x00, 0x04, 0x7f, 0x20, 0x01, 0x41, 0x04, 0x6a, 0x28, 0x02, 0x00, 0x10, 0x00,
            // epilogue via global.get $sp + 16 -> global.set $sp; return
            0x23, 0x00, 0x41, 0x10, 0x6a, 0x24, 0x00, 0x0f, 0x05, 0x41, 0x0a, 0x10, 0x00, 0x20,
            0x01, 0x41, 0x10, 0x6a, 0x24, 0x00, 0x0f, 0x0b,
          ],
        ),
      ],
    });

    expect(WebAssembly.validate(toBufferSource(wasm))).toBe(true);
    const res = hoistShadowStackSp(wasm);
    expect(res.stats.hoistedTailCalls).toBe(2);
    expect(WebAssembly.validate(toBufferSource(res.bytes))).toBe(true);

    const mod = await WebAssembly.instantiate(toBufferSource(res.bytes));
    const entry = mod.instance.exports.entry as (x: number) => number;
    const sp = mod.instance.exports.sp as WebAssembly.Global;
    expect(entry(5)).toBe(9);
    expect(entry(0)).toBe(11);
    expect(sp.value).toBe(1024);
  });

  it('conservatively skips tail calls inside try_table / legacy try and handles reassigned or stored fp', () => {
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0, 0, 0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [],
      bodies: [
        // func 0: leaf
        funcBody([], [0x20, 0x00]),
        // func 1: tail call inside try_table (0x1f 0x7f 0x00 ... 0x0b)
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x1f, 0x7f, 0x00, 0x20, 0x00,
            0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00, 0x0f, 0x0b,
          ],
        ),
        // func 2: tail call inside legacy try/catch_all
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x06, 0x7f, 0x20, 0x00, 0x10,
            0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00, 0x0f, 0x19, 0x41, 0x00, 0x0b,
          ],
        ),
        // func 3: fp reassigned after prologue (local.set $fp)
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x41, 0x00, 0x21, 0x01, 0x20,
            0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
          ],
        ),
        // func 4: fp stored as VALUE into memory (escapes!)
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0x41, 0x00, 0x20, 0x01, 0x36,
            0x02, 0x00, 0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
          ],
        ),
      ],
    });

    const res = hoistShadowStackSp(wasm);
    expect(res.stats.hoistedTailCalls).toBe(0);
    expect(Buffer.from(res.bytes).equals(Buffer.from(wasm))).toBe(true);
  });

  it('decodes SIMD, atomic, bulk-memory, br_table, float, ref, and skips unknown opcodes safely', () => {
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0, 0, 0],
      spType: 'i32',
      spInit: 1024,
      exports: [],
      bodies: [
        // func 0: leaf
        funcBody([], [0x20, 0x00]),
        // func 1: contains diverse valid opcodes (block, br_table, f32/f64.const, memory.size,
        // select t, ref.null, ref.is_null, 0xfc trunc/fill/copy, 0xfd v128.const/lane/op,
        // 0xfe fence/load) plus a hoistable tail call at the end
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00,
            // block + br_table
            0x02, 0x40, 0x41, 0x00, 0x0e, 0x01, 0x00, 0x00, 0x0b,
            // f32.const, f64.const, drop
            0x43, 0x00, 0x00, 0x00, 0x00, 0x1a, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x1a,
            // memory.size 0; drop
            0x3f, 0x00, 0x1a,
            // select t (1, i32)
            0x41, 0x01, 0x41, 0x02, 0x41, 0x01, 0x1c, 0x01, 0x7f, 0x1a,
            // ref.null extern; ref.is_null; drop
            0xd0, 0x6f, 0xd1, 0x1a,
            // 0xfc 0x00 (i32.trunc_sat_f32_s), 0xfc 0x0b (memory.fill 0)
            0x43, 0x00, 0x00, 0x00, 0x00, 0xfc, 0x00, 0x1a, 0x41, 0x00, 0x41, 0x00, 0x41, 0x00,
            0xfc, 0x0b, 0x00,
            // 0xfd 0x0c (v128.const 16 bytes), 0xfd 0x1b (i32x4.extract_lane 0), drop
            0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xfd, 0x1b, 0x00, 0x1a,
            // 0xfe 0x03 0x00 (atomic.fence)
            0xfe, 0x03, 0x00,
            // tail call + epilogue
            0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
          ],
        ),
        // func 2: unknown opcode 0xff -> skipped gracefully
        funcBody(
          [[1, I32]],
          [
            0x23, 0x00, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x00, 0xff, 0x20, 0x00, 0x10, 0x00,
            0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x00,
          ],
        ),
      ],
    });

    const res = hoistShadowStackSp(wasm);
    expect(res.stats.hoistedTailCalls).toBe(1);
    expect(res.stats.skippedUnrecognizedOp).toBe(1);
  });

  it('handles invalid headers, missing SP globals, and explicit spGlobalIndex', () => {
    expect(() => hoistShadowStackSp(new Uint8Array([0x00, 0x01, 0x02]))).toThrow();

    // Minimal valid empty module (no globals, no code)
    const emptyMod = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const emptyRes = hoistShadowStackSp(emptyMod);
    expect(emptyRes.stats.hoistedTailCalls).toBe(0);
    expect(Buffer.from(emptyRes.bytes).equals(Buffer.from(emptyMod))).toBe(true);

    // Explicit --sp-global out of range -> no rewrite
    const wasm = buildModule({
      types: [funcType([I32], [I32])],
      functions: [0],
      spType: 'i32',
      spInit: 1024,
      exports: [],
      bodies: [funcBody([], [0x20, 0x00])],
    });
    const badSp = hoistShadowStackSp(wasm, { spGlobalIndex: 99 });
    expect(badSp.stats.hoistedTailCalls).toBe(0);
  });

  it('decodes import section, call_indirect, SIMD/atomic loads, bulk-memory init/copy, and EH ops', () => {
    // Build a raw module with Type(1), Import(2), Function(3), Global(6), Code(10)
    const encU32 = (v: number): number[] => {
      const out: number[] = [];
      let n = v >>> 0;
      do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n !== 0) b |= 0x80;
        out.push(b);
      } while (n !== 0);
      return out;
    };
    const mkSec = (id: number, payload: number[]): number[] => [
      id,
      ...encU32(payload.length),
      ...payload,
    ];
    const mkStr = (s: string): number[] => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))];

    // Type 0: (i32) -> (i32)
    const typeSec = mkSec(1, [1, 0x60, 1, I32, 1, I32]);
    // Imports: 1 func (type 0), 1 table (funcref min 1), 1 memory (min 1), 1 global (const i32)
    const importSec = mkSec(2, [
      4,
      ...mkStr('env'),
      ...mkStr('f'),
      0x00,
      0x00,
      ...mkStr('env'),
      ...mkStr('t'),
      0x01,
      0x70,
      0x00,
      0x01,
      ...mkStr('env'),
      ...mkStr('m'),
      0x02,
      0x00,
      0x01,
      ...mkStr('env'),
      ...mkStr('g'),
      0x03,
      I32,
      0x00,
    ]);
    // 1 defined function (func index 1, type 0)
    const funcSec = mkSec(3, [1, 0]);
    // 1 defined global (global index 1, mutable i32 = 1024)
    const globalSec = mkSec(6, [1, I32, 0x01, 0x41, 0x80, 0x08, 0x0b]);
    // Body for func 1: uses SP global 1, exercises call_indirect, SIMD load/lane/op, atomic load,
    // bulk-memory copy/init/drop, and hoists tail call to imported func 0
    const body = funcBody(
      [[1, I32]],
      [
        0x23, 0x01, 0x41, 0x10, 0x6b, 0x22, 0x01, 0x24, 0x01,
        // call_indirect type 0 table 0; drop
        0x41, 0x00, 0x41, 0x00, 0x11, 0x00, 0x00, 0x1a,
        // bulk-memory: memory.init(8), data.drop(9), memory.copy(10), table.init(12)
        0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0xfc, 0x08, 0x00, 0x00, 0xfc, 0x09, 0x00, 0x41, 0x00,
        0x41, 0x00, 0x41, 0x00, 0xfc, 0x0a, 0x00, 0x00, 0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0xfc,
        0x0c, 0x00, 0x00,
        // SIMD: v128.load(0), v128.load8_lane(84), i32x4.add(174), drop
        0x41, 0x00, 0xfd, 0x00, 0x00, 0x00, 0x41, 0x00, 0xfd, 0x54, 0x00, 0x00, 0x00, 0xfd, 0xae,
        0x01, 0x1a,
        // Atomic: i32.atomic.load (0xfe 0x10)
        0x41, 0x00, 0xfe, 0x10, 0x02, 0x00, 0x1a,
        // tail call to imported func 0 + epilogue on SP global 1
        0x20, 0x00, 0x10, 0x00, 0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x01,
      ],
    );
    const codeSec = mkSec(10, [1, ...body]);
    const wasm = new Uint8Array([
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      ...typeSec,
      ...importSec,
      ...funcSec,
      ...globalSec,
      ...codeSec,
    ]);

    const res = hoistShadowStackSp(wasm);
    expect(res.spGlobalIndex).toBe(1);
    expect(res.stats.hoistedTailCalls).toBe(1);
  });
});
