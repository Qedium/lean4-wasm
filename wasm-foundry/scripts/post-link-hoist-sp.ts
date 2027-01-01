#!/usr/bin/env node
/**
 * Standalone post-link WebAssembly optimization pass (WASM_TAIL_CALL_HOIST_SP).
 *
 * Detects LLVM shadow-stack prologues and tail-call epilogue SP restores:
 *   prologue: global.get $sp; (i64|i32).const $frame; (i64|i32).sub; local.tee $fp; global.set $sp
 *   epilogue: call $target; [local.set $ret;] (<$fp|$sp> + $frame -> global.set $sp); [local.get $ret;] (return | func-end)
 *
 * When `$fp` does not escape, the callee's result signature matches the caller,
 * and the tail call is not enclosed by `try`/`try_table`, this pass hoists the
 * shadow-stack restore immediately before `call $target` (after all call
 * arguments are already evaluated onto the operand stack), rewrites `call`
 * (`0x10`) to `return_call` (`0x12`), and deletes the redundant epilogue.
 *
 * Zero external dependencies. Supports both Wasm64 (`i64` SP) and Wasm32 (`i32` SP).
 *
 * Usage:
 *   node scripts/post-link-hoist-sp.ts --in lean.wasm --out lean.wasm [--dry-run] [--json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export type SpValueType = 'i64' | 'i32';

export interface HoistSpStats {
  readonly scannedFunctions: number;
  readonly rewrittenFunctions: number;
  readonly hoistedTailCalls: number;
  readonly skippedUnrecognizedOp: number;
  readonly skippedTryCatch: number;
  readonly skippedNoPrologue: number;
  readonly skippedEscapingFp: number;
  readonly skippedTypeMismatch: number;
  readonly skippedNoTailPattern: number;
}

export interface HoistSpOptions {
  readonly spGlobalIndex?: number;
}

export interface HoistSpResult {
  readonly bytes: Uint8Array;
  readonly stats: HoistSpStats;
  readonly spGlobalIndex: number | null;
  readonly spType: SpValueType | null;
}

interface BinaryReader {
  pos: number;
  readonly end: number;
  u8(): number;
  u32(): number;
  s32(): number;
  u64(): bigint;
  s64(): bigint;
  str(): string;
}

const makeReader = (buf: Uint8Array, start = 0, end = buf.length): BinaryReader => {
  let pos = start;
  const decoder = new TextDecoder();
  return {
    get pos() {
      return pos;
    },
    set pos(v: number) {
      pos = v;
    },
    end,
    u8() {
      if (pos >= end) throw new Error('Unexpected EOF reading u8');
      return buf[pos++]!;
    },
    u32() {
      let res = 0;
      let shift = 0;
      while (true) {
        const b = this.u8();
        res |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) return res >>> 0;
        shift += 7;
        if (shift > 35) throw new Error('Invalid LEB128 u32');
      }
    },
    s32() {
      let res = 0;
      let shift = 0;
      let b: number;
      do {
        b = this.u8();
        res |= (b & 0x7f) << shift;
        shift += 7;
      } while (shift < 35 && (b & 0x80) !== 0);
      if (shift < 32 && (b & 0x40) !== 0) res |= ~0 << shift;
      return res;
    },
    u64() {
      let res = 0n;
      let shift = 0n;
      while (true) {
        const b = this.u8();
        res |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) return res;
        shift += 7n;
        if (shift > 70n) throw new Error('Invalid LEB128 u64');
      }
    },
    s64() {
      let res = 0n;
      let shift = 0n;
      let b: number;
      do {
        b = this.u8();
        res |= BigInt(b & 0x7f) << shift;
        shift += 7n;
      } while (shift < 70n && (b & 0x80) !== 0);
      if (shift < 64n && (b & 0x40) !== 0) res |= -1n << shift;
      return res;
    },
    str() {
      const len = this.u32();
      if (pos + len > end) throw new Error('Unexpected EOF reading string');
      const s = decoder.decode(buf.subarray(pos, pos + len));
      pos += len;
      return s;
    },
  };
};

const encodeU32 = (value: number): number[] => {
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

const encodeS64 = (value: bigint): number[] => {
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

const encodeS32 = (value: number): number[] => {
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

const concatBytes = (chunks: readonly Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
};

const skipLimits = (r: BinaryReader): void => {
  const flags = r.u32();
  if ((flags & 0x04) !== 0) {
    r.u64();
    if ((flags & 0x01) !== 0) r.u64();
  } else {
    r.u32();
    if ((flags & 0x01) !== 0) r.u32();
  }
};

const skipValType = (r: BinaryReader): number => {
  const b = r.u8();
  if (b === 0x63 || b === 0x64) {
    r.s32();
  }
  return b;
};

const skipMemArg = (r: BinaryReader): void => {
  const align = r.u32();
  if ((align & 0x40) !== 0) {
    r.u32();
  }
  r.u64();
};

const skipConstExpr = (r: BinaryReader): void => {
  while (r.pos < r.end) {
    const op = r.u8();
    if (op === 0x0b) return;
    if (op === 0x41) r.s32();
    else if (op === 0x42) r.s64();
    else if (op === 0x43) r.pos += 4;
    else if (op === 0x44) r.pos += 8;
    else if (op === 0x23 || op === 0xd2) r.u32();
    else if (op === 0xd0) r.s32();
    else if (op === 0xfd) {
      const sub = r.u32();
      if (sub === 12) r.pos += 16;
      else throw new Error(`Unsupported SIMD const expr sub-op ${sub}`);
    } else if (
      op === 0x6a ||
      op === 0x6b ||
      op === 0x6c ||
      op === 0x7c ||
      op === 0x7d ||
      op === 0x7e
    ) {
      // Extended constant expression arithmetic ops
    } else {
      throw new Error(`Unsupported const expr opcode 0x${op.toString(16)}`);
    }
  }
  throw new Error('Unterminated const expression');
};

interface FuncType {
  readonly params: readonly number[];
  readonly results: readonly number[];
}

interface GlobalInfo {
  readonly valType: number;
  readonly mutable: boolean;
}

interface Section {
  readonly id: number;
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly payloadStart: number;
  readonly payloadEnd: number;
}

interface DecodedInstr {
  readonly op: number;
  readonly sub: number;
  readonly start: number;
  readonly end: number;
  readonly idx: number;
  readonly val: bigint;
  readonly enclosingTryDepth: number;
}

const isLoadInstr = (ins: DecodedInstr): boolean => {
  if (ins.op >= 0x28 && ins.op <= 0x35) return true;
  if (ins.op === 0xfd) {
    return (ins.sub >= 0 && ins.sub <= 10) || ins.sub === 92 || ins.sub === 93;
  }
  if (ins.op === 0xfe) {
    return ins.sub >= 0x10 && ins.sub <= 0x16;
  }
  return false;
};

const isStoreInstr = (ins: DecodedInstr): boolean => {
  if (ins.op >= 0x36 && ins.op <= 0x3e) return true;
  if (ins.op === 0xfd) {
    return ins.sub === 11;
  }
  if (ins.op === 0xfe) {
    return ins.sub >= 0x17 && ins.sub <= 0x1d;
  }
  return false;
};

/**
 * Stack effect delta (pop, push) for pure, non-control-flow instructions allowed
 * inside the value operand of a shadow-stack store. Returns null for anything
 * impure, branching, calling, or unknown.
 */
const pureValueOpEffect = (ins: DecodedInstr): readonly [number, number] | null => {
  const { op, sub } = ins;
  if (op === 0x41 || op === 0x42 || op === 0x43 || op === 0x44) return [0, 1];
  if (op === 0x20 || op === 0x23) return [0, 1];
  if (op === 0xfd && sub === 12) return [0, 1];
  if (op >= 0x28 && op <= 0x35) return [1, 1];
  if (op === 0xfd && ((sub >= 0 && sub <= 10) || sub === 92 || sub === 93)) return [1, 1];
  if (op === 0x45 || op === 0x50) return [1, 1]; // eqz
  if (op >= 0x46 && op <= 0x4f) return [2, 1]; // i32 cmp
  if (op >= 0x51 && op <= 0x5a) return [2, 1]; // i64 cmp
  if (op >= 0x5b && op <= 0x66) return [2, 1]; // f32/f64 cmp
  if (op === 0x67 || op === 0x68 || op === 0x69) return [1, 1]; // i32 unary
  if (op >= 0x6a && op <= 0x78) return [2, 1]; // i32 binary
  if (op === 0x79 || op === 0x7a || op === 0x7b) return [1, 1]; // i64 unary
  if (op >= 0x7c && op <= 0x8a) return [2, 1]; // i64 binary
  if (op >= 0x8b && op <= 0x91) return [1, 1]; // f32 unary
  if (op >= 0x92 && op <= 0x98) return [2, 1]; // f32 binary
  if (op >= 0x99 && op <= 0x9f) return [1, 1]; // f64 unary
  if (op >= 0xa0 && op <= 0xa6) return [2, 1]; // f64 binary
  if (op >= 0xa7 && op <= 0xc4) return [1, 1]; // conversions / sign extensions
  return null;
};

/**
 * Decodes all instructions in a function body conservatively.
 * Returns null if any unrecognized opcode is encountered or decoding fails.
 */
const decodeBody = (buf: Uint8Array, start: number, end: number): DecodedInstr[] | null => {
  const r = makeReader(buf, start, end);
  const instrs: DecodedInstr[] = [];
  const controlStack: number[] = [];
  let tryDepth = 0;

  try {
    while (r.pos < end) {
      const iStart = r.pos;
      const op = r.u8();
      let sub = -1;
      let idx = -1;
      let val = 0n;
      const enclosingTryDepth = tryDepth;

      if (op === 0x00 || op === 0x01 || op === 0x0f || op === 0x1a || op === 0x1b || op === 0x0a) {
        // unreachable, nop, return, drop, select, throw_ref
      } else if (op === 0x02 || op === 0x03 || op === 0x04) {
        // block, loop, if
        const bt = r.u8();
        if (
          bt !== 0x40 &&
          bt !== 0x7f &&
          bt !== 0x7e &&
          bt !== 0x7d &&
          bt !== 0x7c &&
          bt !== 0x7b &&
          bt !== 0x70 &&
          bt !== 0x6f
        ) {
          r.pos = iStart + 1;
          r.s32();
        }
        controlStack.push(0);
      } else if (op === 0x05) {
        // else (stays at same depth)
      } else if (op === 0x06) {
        // legacy try
        const bt = r.u8();
        if (
          bt !== 0x40 &&
          bt !== 0x7f &&
          bt !== 0x7e &&
          bt !== 0x7d &&
          bt !== 0x7c &&
          bt !== 0x7b &&
          bt !== 0x70 &&
          bt !== 0x6f
        ) {
          r.pos = iStart + 1;
          r.s32();
        }
        controlStack.push(1);
        tryDepth++;
      } else if (op === 0x07) {
        // legacy catch
        r.u32();
      } else if (op === 0x18) {
        // legacy delegate terminates its enclosing try block (no trailing `end`)
        r.u32();
        if (controlStack.length > 0) {
          const wasTry = controlStack.pop();
          if (wasTry === 1) tryDepth--;
        }
      } else if (op === 0x19) {
        // legacy catch_all stays inside the enclosing try block until `end`
      } else if (op === 0x08 || op === 0x09) {
        // throw, rethrow
        idx = r.u32();
      } else if (op === 0x1f) {
        // try_table
        const bt = r.u8();
        if (
          bt !== 0x40 &&
          bt !== 0x7f &&
          bt !== 0x7e &&
          bt !== 0x7d &&
          bt !== 0x7c &&
          bt !== 0x7b &&
          bt !== 0x70 &&
          bt !== 0x6f
        ) {
          r.pos = iStart + 1;
          r.s32();
        }
        const n = r.u32();
        for (let k = 0; k < n; k++) {
          const ck = r.u8();
          if (ck === 0 || ck === 1) r.u32();
          else if (ck !== 2 && ck !== 3) return null;
          r.u32();
        }
        controlStack.push(1);
        tryDepth++;
      } else if (op === 0x0b) {
        // end
        if (controlStack.length > 0) {
          const wasTry = controlStack.pop();
          if (wasTry === 1) tryDepth--;
        }
      } else if (
        op === 0x0c ||
        op === 0x0d ||
        op === 0x10 ||
        op === 0x12 ||
        op === 0x20 ||
        op === 0x21 ||
        op === 0x22 ||
        op === 0x23 ||
        op === 0x24 ||
        op === 0x25 ||
        op === 0x26 ||
        op === 0xd2
      ) {
        idx = r.u32();
      } else if (op === 0x0e) {
        // br_table
        const n = r.u32();
        for (let k = 0; k <= n; k++) r.u32();
      } else if (op === 0x11 || op === 0x13) {
        // call_indirect, return_call_indirect
        idx = r.u32();
        r.u32();
      } else if (op === 0x1c) {
        // select t
        const n = r.u32();
        for (let k = 0; k < n; k++) skipValType(r);
      } else if (op >= 0x28 && op <= 0x3e) {
        skipMemArg(r);
      } else if (op === 0x3f || op === 0x40) {
        // memory.size / memory.grow
        idx = r.u32();
      } else if (op === 0x41) {
        val = BigInt(r.s32());
      } else if (op === 0x42) {
        val = r.s64();
      } else if (op === 0x43) {
        r.pos += 4;
        if (r.pos > end) return null;
      } else if (op === 0x44) {
        r.pos += 8;
        if (r.pos > end) return null;
      } else if (op >= 0x45 && op <= 0xc4) {
        // Numeric, comparison, conversion, sign-extension ops (no immediates)
      } else if (op === 0xd0) {
        // ref.null
        r.s32();
      } else if (op === 0xd1) {
        // ref.is_null
      } else if (op === 0xfc) {
        sub = r.u32();
        if (sub <= 7) {
          // saturating trunc
        } else if (sub === 8) {
          // memory.init
          r.u32();
          r.u32();
        } else if (sub === 9 || sub === 13 || (sub >= 15 && sub <= 17)) {
          // data.drop, elem.drop, table.grow/size/fill
          r.u32();
        } else if (sub === 10) {
          // memory.copy (dst, src memidx)
          r.u32();
          r.u32();
        } else if (sub === 11) {
          // memory.fill (memidx)
          r.u32();
        } else if (sub === 12 || sub === 14) {
          // table.init, table.copy
          r.u32();
          r.u32();
        } else {
          return null;
        }
      } else if (op === 0xfd) {
        sub = r.u32();
        if (sub <= 11 || sub === 92 || sub === 93) {
          skipMemArg(r);
        } else if (sub >= 84 && sub <= 91) {
          skipMemArg(r);
          r.u8();
        } else if (sub === 12 || sub === 13) {
          r.pos += 16;
          if (r.pos > end) return null;
        } else if (sub >= 21 && sub <= 34) {
          r.u8();
        } else if (sub <= 236) {
          // Other SIMD128 ops with no immediates
        } else {
          return null;
        }
      } else if (op === 0xfe) {
        sub = r.u32();
        if (sub === 0x03) {
          r.u8();
        } else if (sub <= 0x4e) {
          skipMemArg(r);
        } else {
          return null;
        }
      } else {
        return null;
      }

      instrs.push({ op, sub, start: iStart, end: r.pos, idx, val, enclosingTryDepth });
    }
  } catch {
    return null;
  }

  return instrs;
};

interface PrologueMatch {
  readonly fpLocal: number;
  readonly frameSize: bigint;
  readonly endIndex: number;
}

const matchPrologue = (
  instrs: readonly DecodedInstr[],
  spGlobal: number,
  constOp: number,
  subOp: number,
): PrologueMatch | null => {
  if (instrs.length < 5) return null;
  const i0 = instrs[0]!;
  const i1 = instrs[1]!;
  const i2 = instrs[2]!;
  const i3 = instrs[3]!;
  const i4 = instrs[4]!;

  if (i0.op !== 0x23 || i0.idx !== spGlobal) return null;
  if (i1.op !== constOp || i1.val <= 0n) return null;
  if (i2.op !== subOp) return null;

  // Pattern A: global.get $sp; const $frame; sub; local.tee $fp; global.set $sp
  if (i3.op === 0x22 && i4.op === 0x24 && i4.idx === spGlobal) {
    return { fpLocal: i3.idx, frameSize: i1.val, endIndex: 5 };
  }

  // Pattern B: global.get $sp; const $frame; sub; local.set $fp; local.get $fp; global.set $sp
  if (instrs.length >= 6) {
    const i5 = instrs[5]!;
    if (
      i3.op === 0x21 &&
      i4.op === 0x20 &&
      i4.idx === i3.idx &&
      i5.op === 0x24 &&
      i5.idx === spGlobal
    ) {
      return { fpLocal: i3.idx, frameSize: i1.val, endIndex: 6 };
    }
  }

  return null;
};

const matchSpRestoreAt = (
  instrs: readonly DecodedInstr[],
  startIdx: number,
  spGlobal: number,
  fpLocal: number,
  frameSize: bigint,
  constOp: number,
  addOp: number,
): boolean => {
  if (startIdx + 4 > instrs.length) return false;
  const a0 = instrs[startIdx]!;
  const a1 = instrs[startIdx + 1]!;
  const a2 = instrs[startIdx + 2]!;
  const a3 = instrs[startIdx + 3]!;
  const isBaseOk =
    (a0.op === 0x20 && a0.idx === fpLocal) || (a0.op === 0x23 && a0.idx === spGlobal);
  return (
    isBaseOk &&
    a1.op === constOp &&
    a1.val === frameSize &&
    a2.op === addOp &&
    a3.op === 0x24 &&
    a3.idx === spGlobal
  );
};

/**
 * Checks that `$fp` is never reassigned after the prologue and that every
 * `local.get $fp` is strictly consumed as a load/store base address (with
 * optional constant offset addition) or as the base of an epilogue SP restore.
 */
const isFpNonEscaping = (
  instrs: readonly DecodedInstr[],
  prologue: PrologueMatch,
  spGlobal: number,
  constOp: number,
  addOp: number,
): boolean => {
  const { fpLocal, frameSize, endIndex } = prologue;
  const isFrameBaseGet = (ins: DecodedInstr): boolean =>
    (ins.op === 0x20 && ins.idx === fpLocal) || (ins.op === 0x23 && ins.idx === spGlobal);

  for (let i = endIndex; i < instrs.length; i++) {
    const ins = instrs[i]!;
    // Reassigning $fp after prologue is conservatively rejected.
    if ((ins.op === 0x21 || ins.op === 0x22) && ins.idx === fpLocal) {
      return false;
    }
    if (!isFrameBaseGet(ins)) continue;

    // Case 1: epilogue SP restore `local.get $fp; const $frame; add; global.set $sp`
    if (matchSpRestoreAt(instrs, i, spGlobal, fpLocal, frameSize, constOp, addOp)) {
      continue;
    }

    // Determine address end index: `local.get $fp` or `local.get $fp; const k; add`
    let afterAddr = i + 1;
    const n1 = instrs[i + 1];
    const n2 = instrs[i + 2];
    if (n1 && n2 && n1.op === constOp && n2.op === addOp) {
      afterAddr = i + 3;
    }

    const next = instrs[afterAddr];
    if (!next) return false;

    // Case 2: direct base address of a load instruction
    if (isLoadInstr(next)) {
      continue;
    }

    // Case 3: base address of a store instruction after a pure value expression
    let stackAboveAddr = 0;
    let storeConsumed = false;
    for (let j = afterAddr; j < instrs.length; j++) {
      const vj = instrs[j]!;
      // Do not allow $fp or $sp to appear as a value being stored.
      if (isFrameBaseGet(vj)) return false;
      if (isStoreInstr(vj) && stackAboveAddr === 1) {
        storeConsumed = true;
        break;
      }
      const eff = pureValueOpEffect(vj);
      if (!eff) return false;
      const [pop, push] = eff;
      if (pop > stackAboveAddr) return false;
      stackAboveAddr = stackAboveAddr - pop + push;
    }
    if (!storeConsumed) return false;
  }

  return true;
};

interface TailCallSite {
  readonly callIdx: number;
  readonly targetFuncIdx: number;
  /** Last instruction index to remove (inclusive). */
  readonly removeEndIdx: number;
}

const sameResults = (a: readonly number[], b: readonly number[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const encodeRestoreSequence = (
  fpLocal: number,
  frameSize: bigint,
  spGlobal: number,
  spType: SpValueType,
): Uint8Array => {
  const bytes: number[] = [0x20, ...encodeU32(fpLocal)];
  if (spType === 'i64') {
    bytes.push(0x42, ...encodeS64(frameSize), 0x7c);
  } else {
    bytes.push(0x41, ...encodeS32(Number(frameSize)), 0x6a);
  }
  bytes.push(0x24, ...encodeU32(spGlobal));
  return new Uint8Array(bytes);
};

export const hoistShadowStackSp = (
  input: Uint8Array,
  options: HoistSpOptions = {},
): HoistSpResult => {
  if (
    input.length < 8 ||
    input[0] !== 0x00 ||
    input[1] !== 0x61 ||
    input[2] !== 0x73 ||
    input[3] !== 0x6d
  ) {
    throw new Error('Input is not a valid WebAssembly binary (bad magic header).');
  }

  const sections: Section[] = [];
  const sr = makeReader(input, 8, input.length);
  while (sr.pos < input.length) {
    const rawStart = sr.pos;
    const id = sr.u8();
    const size = sr.u32();
    const payloadStart = sr.pos;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > input.length) throw new Error(`Section ${id} exceeds binary length`);
    sections.push({ id, rawStart, rawEnd: payloadEnd, payloadStart, payloadEnd });
    sr.pos = payloadEnd;
  }

  const types: FuncType[] = [];
  const importedFuncTypes: number[] = [];
  const definedFuncTypes: number[] = [];
  const globals: GlobalInfo[] = [];

  for (const sec of sections) {
    const r = makeReader(input, sec.payloadStart, sec.payloadEnd);
    if (sec.id === 1) {
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        const form = r.u8();
        if (form !== 0x60) {
          throw new Error(`Unsupported type form 0x${form.toString(16)} in Type section`);
        }
        const nParams = r.u32();
        const params: number[] = [];
        for (let p = 0; p < nParams; p++) params.push(skipValType(r));
        const nResults = r.u32();
        const results: number[] = [];
        for (let k = 0; k < nResults; k++) results.push(skipValType(r));
        types.push({ params, results });
      }
    } else if (sec.id === 2) {
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        r.str();
        r.str();
        const kind = r.u8();
        if (kind === 0) {
          importedFuncTypes.push(r.u32());
        } else if (kind === 1) {
          skipValType(r);
          skipLimits(r);
        } else if (kind === 2) {
          skipLimits(r);
        } else if (kind === 3) {
          const valType = skipValType(r);
          const mutable = r.u8() === 1;
          globals.push({ valType, mutable });
        } else if (kind === 4) {
          r.u8();
          r.u32();
        } else {
          throw new Error(`Unsupported import kind ${kind}`);
        }
      }
    } else if (sec.id === 3) {
      const count = r.u32();
      for (let i = 0; i < count; i++) definedFuncTypes.push(r.u32());
    } else if (sec.id === 6) {
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        const valType = skipValType(r);
        const mutable = r.u8() === 1;
        skipConstExpr(r);
        globals.push({ valType, mutable });
      }
    }
  }

  let spGlobalIndex: number | null = null;
  let spType: SpValueType | null = null;
  if (options.spGlobalIndex !== undefined) {
    const g = globals[options.spGlobalIndex];
    if (g && g.mutable && (g.valType === 0x7e || g.valType === 0x7f)) {
      spGlobalIndex = options.spGlobalIndex;
      spType = g.valType === 0x7e ? 'i64' : 'i32';
    }
  } else {
    const g0 = globals[0];
    if (g0 && g0.mutable && (g0.valType === 0x7e || g0.valType === 0x7f)) {
      spGlobalIndex = 0;
      spType = g0.valType === 0x7e ? 'i64' : 'i32';
    } else {
      for (let i = 0; i < globals.length; i++) {
        const g = globals[i]!;
        if (g.mutable && (g.valType === 0x7e || g.valType === 0x7f)) {
          spGlobalIndex = i;
          spType = g.valType === 0x7e ? 'i64' : 'i32';
          break;
        }
      }
    }
  }

  const getFuncType = (funcIdx: number): FuncType | null => {
    const typeIdx =
      funcIdx < importedFuncTypes.length
        ? importedFuncTypes[funcIdx]
        : definedFuncTypes[funcIdx - importedFuncTypes.length];
    if (typeIdx === undefined) return null;
    return types[typeIdx] ?? null;
  };

  let scannedFunctions = 0;
  let rewrittenFunctions = 0;
  let hoistedTailCalls = 0;
  let skippedUnrecognizedOp = 0;
  let skippedTryCatch = 0;
  let skippedNoPrologue = 0;
  let skippedEscapingFp = 0;
  let skippedTypeMismatch = 0;
  let skippedNoTailPattern = 0;

  const codeSec = sections.find((s) => s.id === 10);
  if (!codeSec || spGlobalIndex === null || spType === null) {
    return {
      bytes: input.slice(),
      stats: {
        scannedFunctions,
        rewrittenFunctions,
        hoistedTailCalls,
        skippedUnrecognizedOp,
        skippedTryCatch,
        skippedNoPrologue,
        skippedEscapingFp,
        skippedTypeMismatch,
        skippedNoTailPattern,
      },
      spGlobalIndex,
      spType,
    };
  }

  const constOp = spType === 'i64' ? 0x42 : 0x41;
  const subOp = spType === 'i64' ? 0x7d : 0x6b;
  const addOp = spType === 'i64' ? 0x7c : 0x6a;

  const cr = makeReader(input, codeSec.payloadStart, codeSec.payloadEnd);
  const funcCount = cr.u32();
  const rebuiltBodies: Uint8Array[] = [];

  for (let i = 0; i < funcCount; i++) {
    scannedFunctions++;
    const bodySize = cr.u32();
    const bodyStart = cr.pos;
    const bodyEnd = bodyStart + bodySize;
    cr.pos = bodyEnd;

    const origBody = input.subarray(bodyStart, bodyEnd);
    const lr = makeReader(input, bodyStart, bodyEnd);
    const localGroups = lr.u32();
    for (let g = 0; g < localGroups; g++) {
      lr.u32();
      skipValType(lr);
    }
    const localsEnd = lr.pos;

    const instrs = decodeBody(input, localsEnd, bodyEnd);
    if (!instrs) {
      skippedUnrecognizedOp++;
      rebuiltBodies.push(origBody);
      continue;
    }

    const prologue = matchPrologue(instrs, spGlobalIndex, constOp, subOp);
    if (!prologue) {
      skippedNoPrologue++;
      rebuiltBodies.push(origBody);
      continue;
    }

    if (!isFpNonEscaping(instrs, prologue, spGlobalIndex, constOp, addOp)) {
      skippedEscapingFp++;
      rebuiltBodies.push(origBody);
      continue;
    }

    const callerType = getFuncType(importedFuncTypes.length + i);
    if (!callerType) {
      skippedTypeMismatch++;
      rebuiltBodies.push(origBody);
      continue;
    }

    const sites: TailCallSite[] = [];
    let sawTryOnCandidate = false;
    let sawMismatchOnCandidate = false;

    for (let c = prologue.endIndex; c < instrs.length; c++) {
      const callIns = instrs[c]!;
      if (callIns.op !== 0x10) continue;

      let removeEndIdx = -1;
      // Direct: call $t; (SP restore); (return | func-end)
      if (
        matchSpRestoreAt(
          instrs,
          c + 1,
          spGlobalIndex,
          prologue.fpLocal,
          prologue.frameSize,
          constOp,
          addOp,
        )
      ) {
        const after = c + 5;
        const afterIns = instrs[after];
        if (afterIns && afterIns.op === 0x0f) {
          removeEndIdx = after;
        } else if (after === instrs.length - 1 && afterIns && afterIns.op === 0x0b) {
          removeEndIdx = after - 1;
        }
      }

      // Single return value wrap:
      // call $t; local.set $ret; (SP restore); local.get $ret; (return | func-end)
      if (removeEndIdx === -1 && callerType.results.length === 1 && c + 7 < instrs.length) {
        const setRet = instrs[c + 1]!;
        const getRet = instrs[c + 6]!;
        if (
          setRet.op === 0x21 &&
          setRet.idx !== prologue.fpLocal &&
          getRet.op === 0x20 &&
          getRet.idx === setRet.idx &&
          matchSpRestoreAt(
            instrs,
            c + 2,
            spGlobalIndex,
            prologue.fpLocal,
            prologue.frameSize,
            constOp,
            addOp,
          )
        ) {
          const after = c + 7;
          const afterIns = instrs[after];
          if (afterIns && afterIns.op === 0x0f) {
            removeEndIdx = after;
          } else if (after === instrs.length - 1 && afterIns && afterIns.op === 0x0b) {
            removeEndIdx = after - 1;
          }
        }
      }

      if (removeEndIdx === -1) continue;

      if (callIns.enclosingTryDepth > 0) {
        sawTryOnCandidate = true;
        continue;
      }

      const calleeType = getFuncType(callIns.idx);
      if (!calleeType || !sameResults(callerType.results, calleeType.results)) {
        sawMismatchOnCandidate = true;
        continue;
      }

      sites.push({ callIdx: c, targetFuncIdx: callIns.idx, removeEndIdx });
    }

    if (sites.length === 0) {
      if (sawTryOnCandidate) skippedTryCatch++;
      else if (sawMismatchOnCandidate) skippedTypeMismatch++;
      else skippedNoTailPattern++;
      rebuiltBodies.push(origBody);
      continue;
    }

    const restoreBytes = encodeRestoreSequence(
      prologue.fpLocal,
      prologue.frameSize,
      spGlobalIndex,
      spType,
    );
    const chunks: Uint8Array[] = [input.subarray(bodyStart, localsEnd)];
    let cursor = localsEnd;

    for (const site of sites) {
      const callIns = instrs[site.callIdx]!;
      const lastRemoved = instrs[site.removeEndIdx]!;
      chunks.push(input.subarray(cursor, callIns.start));
      chunks.push(restoreBytes);
      chunks.push(new Uint8Array([0x12, ...encodeU32(site.targetFuncIdx)]));
      cursor = lastRemoved.end;
    }
    chunks.push(input.subarray(cursor, bodyEnd));

    rebuiltBodies.push(concatBytes(chunks));
    rewrittenFunctions++;
    hoistedTailCalls += sites.length;
  }

  if (hoistedTailCalls === 0) {
    return {
      bytes: input.slice(),
      stats: {
        scannedFunctions,
        rewrittenFunctions,
        hoistedTailCalls,
        skippedUnrecognizedOp,
        skippedTryCatch,
        skippedNoPrologue,
        skippedEscapingFp,
        skippedTypeMismatch,
        skippedNoTailPattern,
      },
      spGlobalIndex,
      spType,
    };
  }

  const codePayloadChunks: Uint8Array[] = [new Uint8Array(encodeU32(funcCount))];
  for (const body of rebuiltBodies) {
    codePayloadChunks.push(new Uint8Array(encodeU32(body.length)));
    codePayloadChunks.push(body);
  }
  const newCodePayload = concatBytes(codePayloadChunks);
  const newCodeSection = concatBytes([
    new Uint8Array([10, ...encodeU32(newCodePayload.length)]),
    newCodePayload,
  ]);

  const outChunks: Uint8Array[] = [input.subarray(0, 8)];
  for (const sec of sections) {
    if (sec.id === 10) {
      outChunks.push(newCodeSection);
    } else {
      outChunks.push(input.subarray(sec.rawStart, sec.rawEnd));
    }
  }

  return {
    bytes: concatBytes(outChunks),
    stats: {
      scannedFunctions,
      rewrittenFunctions,
      hoistedTailCalls,
      skippedUnrecognizedOp,
      skippedTryCatch,
      skippedNoPrologue,
      skippedEscapingFp,
      skippedTypeMismatch,
      skippedNoTailPattern,
    },
    spGlobalIndex,
    spType,
  };
};

const parseCliArgs = (argv: readonly string[]): Map<string, string | true> => {
  const out = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out.set(key, next);
      i++;
    } else {
      out.set(key, true);
    }
  }
  return out;
};

const runCli = (): void => {
  const args = parseCliArgs(process.argv.slice(2));
  const inPath = typeof args.get('in') === 'string' ? (args.get('in') as string) : null;
  const outPath = typeof args.get('out') === 'string' ? (args.get('out') as string) : null;
  const dryRun = args.get('dry-run') === true;
  const asJson = args.get('json') === true;
  const spGlobalRaw = args.get('sp-global');
  const spGlobalIndex =
    typeof spGlobalRaw === 'string' ? Number.parseInt(spGlobalRaw, 10) : undefined;

  if (!inPath) {
    throw new Error('Missing required --in <file> argument.');
  }
  if (!dryRun && !outPath) {
    throw new Error('Missing required --out <file> argument (or pass --dry-run).');
  }
  if (spGlobalIndex !== undefined && (Number.isNaN(spGlobalIndex) || spGlobalIndex < 0)) {
    throw new Error(`Invalid --sp-global value: ${String(spGlobalRaw)}`);
  }

  const input = readFileSync(inPath);
  const result = hoistShadowStackSp(input, spGlobalIndex !== undefined ? { spGlobalIndex } : {});

  if (!dryRun && outPath) {
    writeFileSync(outPath, result.bytes);
  }

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          in: inPath,
          out: dryRun ? null : outPath,
          dryRun,
          spGlobalIndex: result.spGlobalIndex,
          spType: result.spType,
          inputBytes: input.length,
          outputBytes: result.bytes.length,
          ...result.stats,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const s = result.stats;
    process.stdout.write(
      `post-link-hoist-sp: sp=global[${result.spGlobalIndex ?? 'none'}]:${result.spType ?? 'none'} ` +
        `scanned=${s.scannedFunctions} rewritten=${s.rewrittenFunctions} hoisted=${s.hoistedTailCalls} ` +
        `skipped(noPrologue=${s.skippedNoPrologue}, escapingFp=${s.skippedEscapingFp}, ` +
        `typeMismatch=${s.skippedTypeMismatch}, tryCatch=${s.skippedTryCatch}, ` +
        `noTail=${s.skippedNoTailPattern}, unknownOp=${s.skippedUnrecognizedOp}) ` +
        `bytes=${input.length}->${result.bytes.length}${dryRun ? ' (dry-run)' : ''}\n`,
    );
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`post-link-hoist-sp error: ${msg}\n`);
    process.exit(1);
  }
}
