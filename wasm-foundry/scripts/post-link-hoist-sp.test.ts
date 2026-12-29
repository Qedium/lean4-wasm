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
});
