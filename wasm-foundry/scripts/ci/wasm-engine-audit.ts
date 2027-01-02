#!/usr/bin/env node
/**
 * Three-engine WebAssembly compiler-cliff auditor (V8 TurboFan/Liftoff,
 * Firefox SpiderMonkey Ion/Baseline, Safari JSC OMG/BBQ/B3).
 *
 * Scans an entire `.wasm` binary (including Memory64 `u64` memarg offsets,
 * SIMD128 `0xfd`, pthread atomics `0xfe`, bulk ops `0xfc`, legacy `try`
 * `0x06` vs modern `try_table` `0x1f`, block/try nesting depth, local counts,
 * shadow-stack frames, and tail calls) and emits Markdown / JSON reports.
 *
 * Usage:
 *   node scripts/ci/wasm-engine-audit.ts --wasm lean.wasm [--json out.json] [--markdown out.md]
 *   node scripts/ci/wasm-engine-audit.ts --baseline a.wasm --candidate b.wasm [--markdown diff.md]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export interface EngineAuditTotals {
  readonly funcs: number;
  readonly codeBytes: number;
  readonly dataBytes: number;
  readonly nameBytes: number;
  readonly legacyTry: number;
  readonly tryTable: number;
  readonly throwOp: number;
  readonly rethrowOp: number;
  readonly throwRefOp: number;
  readonly returnCall: number;
  readonly returnCallIndirect: number;
  readonly directCall: number;
  readonly indirectCall: number;
  readonly simdTotal: number;
  readonly simdMem: number;
  readonly simdLaneOps: number;
  readonly simdExtractReplace: number;
  readonly simdConst: number;
  readonly simdShuffle: number;
  readonly atomicTotal: number;
  readonly atomicWaitNotify: number;
  readonly atomicFence: number;
  readonly largeMemOffset1M: number;
  readonly largeMemOffset4G: number;
  readonly maxNestingDepth: number;
  readonly maxTryNesting: number;
}

export interface EngineCliffBuckets {
  readonly sizeGt16k: number;
  readonly sizeGt32k: number;
  readonly sizeGt50k: number;
  readonly sizeGt64k: number;
  readonly sizeGt100k: number;
  readonly localsGt32: number;
  readonly localsGt64: number;
  readonly localsGt128: number;
  readonly tryGt10: number;
  readonly tryGt25: number;
  readonly tryGt50: number;
  readonly tryGt100: number;
  readonly spGt128: number;
  readonly spGt256: number;
  readonly spGt512: number;
  readonly spGt1024: number;
  readonly spGt4096: number;
  readonly nestGt16: number;
  readonly nestGt32: number;
  readonly nestGt64: number;
}

export interface CliffOffender {
  readonly index: number;
  readonly name: string;
  readonly wasmBytes: number;
  readonly locals: number;
  readonly tryCount: number;
  readonly maxTryNesting: number;
  readonly maxNesting: number;
  readonly shadowStackBytes: number;
}

export interface EngineAuditReport {
  readonly fileBytes: number;
  readonly totals: EngineAuditTotals;
  readonly cliffs: EngineCliffBuckets;
  readonly simdScalarLaneRatio: number;
  readonly warnings: readonly string[];
  readonly topByTryNest: readonly CliffOffender[];
  readonly topByNesting: readonly CliffOffender[];
  readonly topBySize: readonly CliffOffender[];
}

interface BinaryReader {
  pos: number;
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
        if (shift === 63n && (b & 0xfe) !== 0) {
          throw new Error('Invalid LEB128 u64');
        }
        res |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) return res;
        shift += 7n;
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

const readMemArgOffset = (r: BinaryReader): bigint => {
  const align = r.u32();
  if ((align & 0x40) !== 0) r.u32();
  return r.u64();
};

export const auditWasmForThreeEngines = (buf: Uint8Array): EngineAuditReport => {
  if (buf.length < 8 || buf[0] !== 0x00 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) {
    throw new Error('Input is not a valid WebAssembly binary (bad magic header).');
  }

  const r = makeReader(buf, 8, buf.length);
  let numImports = 0;
  let codeStart = 0;
  let codeBytes = 0;
  let dataBytes = 0;
  let nameBytes = 0;
  let nameStart = 0;
  let nameEnd = 0;

  while (r.pos < buf.length) {
    const id = r.u8();
    const size = r.u32();
    const start = r.pos;
    const end = start + size;
    if (id === 2) {
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        r.str();
        r.str();
        const kind = r.u8();
        if (kind === 0) {
          r.u32();
          numImports++;
        } else if (kind === 1 || kind === 2) {
          if (kind === 1) r.u8();
          const flags = r.u32();
          const readLimit = (flags & 0x04) !== 0 ? () => r.u64() : () => r.u32();
          readLimit();
          if ((flags & 1) !== 0) readLimit();
        } else if (kind === 3) {
          r.u8();
          r.u8();
        } else if (kind === 4) {
          r.u8();
          r.u32();
        }
      }
    } else if (id === 10) {
      codeStart = start;
      codeBytes = size;
    } else if (id === 11) {
      dataBytes += size;
    } else if (id === 0) {
      if (r.str() === 'name') {
        nameBytes += size;
        nameStart = r.pos;
        nameEnd = end;
      }
    }
    r.pos = end;
  }

  const names = new Map<number, string>();
  if (nameStart > 0) {
    const nr = makeReader(buf, nameStart, nameEnd);
    while (nr.pos < nameEnd) {
      const sid = nr.u8();
      const ssize = nr.u32();
      const send = nr.pos + ssize;
      if (sid === 1) {
        const count = nr.u32();
        for (let i = 0; i < count; i++) {
          const idx = nr.u32();
          names.set(idx, nr.str());
        }
      }
      nr.pos = send;
    }
  }

  let funcs = 0;
  let legacyTry = 0;
  let tryTable = 0;
  let throwOp = 0;
  let rethrowOp = 0;
  let throwRefOp = 0;
  let returnCall = 0;
  let returnCallIndirect = 0;
  let directCall = 0;
  let indirectCall = 0;
  let simdTotal = 0;
  let simdMem = 0;
  let simdLaneOps = 0;
  let simdExtractReplace = 0;
  let simdConst = 0;
  let simdShuffle = 0;
  let atomicTotal = 0;
  let atomicWaitNotify = 0;
  let atomicFence = 0;
  let largeMemOffset1M = 0;
  let largeMemOffset4G = 0;
  let maxNestingDepth = 0;
  let maxTryNesting = 0;

  let sizeGt16k = 0;
  let sizeGt32k = 0;
  let sizeGt50k = 0;
  let sizeGt64k = 0;
  let sizeGt100k = 0;
  let localsGt32 = 0;
  let localsGt64 = 0;
  let localsGt128 = 0;
  let tryGt10 = 0;
  let tryGt25 = 0;
  let tryGt50 = 0;
  let tryGt100 = 0;
  let spGt128 = 0;
  let spGt256 = 0;
  let spGt512 = 0;
  let spGt1024 = 0;
  let spGt4096 = 0;
  let nestGt16 = 0;
  let nestGt32 = 0;
  let nestGt64 = 0;

  const offenders: CliffOffender[] = [];

  if (codeStart > 0) {
    const cr = makeReader(buf, codeStart, buf.length);
    funcs = cr.u32();
    for (let i = 0; i < funcs; i++) {
      const fidx = numImports + i;
      const bodySize = cr.u32();
      const bodyStart = cr.pos;
      const bodyEnd = bodyStart + bodySize;
      const br = makeReader(buf, bodyStart, bodyEnd);
      const localGroups = br.u32();
      let locals = 0;
      for (let g = 0; g < localGroups; g++) {
        locals += br.u32();
        br.u8();
      }

      let fnTry = 0;
      let fnMaxSp = 0;
      let nest = 0;
      let fnMaxNest = 0;
      let tryNest = 0;
      let fnMaxTryNest = 0;
      const blockStack: number[] = [];
      const hist: Array<{ kind: 'g0' | 'i'; value: number }> = [];

      while (br.pos < bodyEnd) {
        const op = br.u8();
        if (op === 0x06 || op === 0x1f) {
          fnTry++;
          if (op === 0x06) legacyTry++;
          else tryTable++;
          br.s32();
          if (op === 0x1f) {
            const nc = br.u32();
            for (let k = 0; k < nc; k++) {
              const ck = br.u8();
              if (ck === 0 || ck === 1) br.u32();
              else if (ck !== 2 && ck !== 3) {
                throw new Error(`Invalid try_table catch kind: 0x${ck.toString(16)}`);
              }
              br.u32();
            }
          }
          nest++;
          tryNest++;
          if (nest > fnMaxNest) fnMaxNest = nest;
          if (tryNest > fnMaxTryNest) fnMaxTryNest = tryNest;
          blockStack.push(1);
        } else if (op === 0x02 || op === 0x03 || op === 0x04) {
          br.s32();
          nest++;
          if (nest > fnMaxNest) fnMaxNest = nest;
          blockStack.push(0);
        } else if (op === 0x0b || op === 0x18) {
          if (op === 0x18) br.u32();
          if (blockStack.length > 0) {
            const wasTry = blockStack.pop();
            nest--;
            if (wasTry === 1) tryNest--;
          }
        } else if (op === 0x08) {
          throwOp++;
          br.u32();
        } else if (op === 0x09) {
          rethrowOp++;
          br.u32();
        } else if (op === 0x0a) {
          throwRefOp++;
        } else if (
          op === 0x0c ||
          op === 0x0d ||
          op === 0x10 ||
          op === 0x12 ||
          op === 0x20 ||
          op === 0x21 ||
          op === 0x22 ||
          op === 0x23 ||
          op === 0x24
        ) {
          const idx = br.u32();
          if (op === 0x10) directCall++;
          else if (op === 0x12) returnCall++;
          else if (op === 0x23 && idx === 0) hist.push({ kind: 'g0', value: 0 });
        } else if (op === 0x11 || op === 0x13) {
          if (op === 0x11) indirectCall++;
          else returnCallIndirect++;
          br.u32();
          br.u32();
        } else if (
          op === 0xd2 ||
          op === 0x07 ||
          op === 0x14 ||
          op === 0x15 ||
          op === 0x25 ||
          op === 0x26
        ) {
          br.u32();
        } else if (op === 0x0e) {
          const n = br.u32();
          for (let k = 0; k <= n; k++) br.u32();
        } else if (op === 0x41) {
          hist.push({ kind: 'i', value: br.s32() });
        } else if (op === 0x42) {
          hist.push({ kind: 'i', value: Number(br.s64()) });
        } else if (op === 0x7d || op === 0x6b || op === 0x7c || op === 0x6a) {
          if (
            (op === 0x7d || op === 0x6b) &&
            hist.length >= 2 &&
            hist[hist.length - 2]?.kind === 'g0' &&
            hist[hist.length - 1]?.kind === 'i'
          ) {
            const v = hist[hist.length - 1]!.value;
            if (v > 0 && v < 1_000_000 && v > fnMaxSp) fnMaxSp = v;
          }
          hist.length = 0;
        } else if (op === 0x43) {
          br.pos += 4;
        } else if (op === 0x44) {
          br.pos += 8;
        } else if (op >= 0x28 && op <= 0x3e) {
          const off = readMemArgOffset(br);
          if (off > 0xffffffffn) largeMemOffset4G++;
          else if (off > 0x100000n) largeMemOffset1M++;
        } else if (op === 0x3f || op === 0x40) {
          br.u8();
        } else if (op === 0x1c) {
          const n = br.u32();
          br.pos += n;
        } else if (op === 0xd0) {
          br.u8();
        } else if (op === 0xfc) {
          const s = br.u32();
          if (s === 8) {
            br.u32();
            br.u8();
          } else if (s === 9 || s === 13 || (s >= 15 && s <= 17)) {
            br.u32();
          } else if (s === 10) {
            br.u8();
            br.u8();
          } else if (s === 11) {
            br.u8();
          } else if (s === 12 || s === 14) {
            br.u32();
            br.u32();
          }
        } else if (op === 0xfd) {
          const s = br.u32();
          simdTotal++;
          if (s <= 11 || s === 92 || s === 93) {
            simdMem++;
            readMemArgOffset(br);
          } else if (s >= 84 && s <= 91) {
            simdLaneOps++;
            readMemArgOffset(br);
            br.u8();
          } else if (s === 12) {
            simdConst++;
            br.pos += 16;
          } else if (s === 13) {
            simdShuffle++;
            br.pos += 16;
          } else if (s >= 21 && s <= 34) {
            simdExtractReplace++;
            br.u8();
          }
        } else if (op === 0xfe) {
          const s = br.u32();
          atomicTotal++;
          if (s === 0x03) {
            atomicFence++;
            br.u8();
          } else {
            if (s <= 0x02) atomicWaitNotify++;
            readMemArgOffset(br);
          }
        }
        if (hist.length > 4) hist.shift();
      }

      if (fnMaxNest > maxNestingDepth) maxNestingDepth = fnMaxNest;
      if (fnMaxTryNest > maxTryNesting) maxTryNesting = fnMaxTryNest;

      if (bodySize > 16384) sizeGt16k++;
      if (bodySize > 32768) sizeGt32k++;
      if (bodySize > 50000) sizeGt50k++;
      if (bodySize > 65536) sizeGt64k++;
      if (bodySize > 100000) sizeGt100k++;
      if (locals > 32) localsGt32++;
      if (locals > 64) localsGt64++;
      if (locals > 128) localsGt128++;
      if (fnTry > 10) tryGt10++;
      if (fnTry > 25) tryGt25++;
      if (fnTry > 50) tryGt50++;
      if (fnTry > 100) tryGt100++;
      if (fnMaxSp > 128) spGt128++;
      if (fnMaxSp > 256) spGt256++;
      if (fnMaxSp > 512) spGt512++;
      if (fnMaxSp > 1024) spGt1024++;
      if (fnMaxSp > 4096) spGt4096++;
      if (fnMaxNest > 16) nestGt16++;
      if (fnMaxNest > 32) nestGt32++;
      if (fnMaxNest > 64) nestGt64++;

      if (bodySize > 50000 || fnMaxTryNest >= 16 || fnMaxNest > 96) {
        offenders.push({
          index: fidx,
          name: names.get(fidx) ?? `func_${fidx}`,
          wasmBytes: bodySize,
          locals,
          tryCount: fnTry,
          maxTryNesting: fnMaxTryNest,
          maxNesting: fnMaxNest,
          shadowStackBytes: fnMaxSp,
        });
      }
      cr.pos = bodyEnd;
    }
  }

  const simdScalarLaneRatio =
    simdTotal > 0 ? Number((((simdLaneOps + simdExtractReplace) / simdTotal) * 100).toFixed(1)) : 0;

  const warnings: string[] = [];
  if (legacyTry > 0 && tryTable === 0) {
    warnings.push(
      `EH uses legacy \`try\` (${legacyTry} blocks, 0 \`try_table\`); evaluate \`-sWASM_LEGACY_EXCEPTIONS=0\` once browser floor >= Chrome 137 / Firefox 131 / Safari 18.4.`,
    );
  }
  if (maxTryNesting >= 16) {
    warnings.push(
      `Deep \`try\` nesting detected (max=${maxTryNesting}); hurts register allocation across V8 TurboFan, Firefox Ion, and Safari JSC OMG.`,
    );
  }
  if (sizeGt64k > 0) {
    warnings.push(
      `${sizeGt64k} function(s) exceed 64 KB bytecode; risks JSC OMG fallback, SpiderMonkey Ion compile cliffs, and V8 memory spikes.`,
    );
  }
  if (simdTotal >= 100 && simdScalarLaneRatio >= 15) {
    warnings.push(
      `High SIMD scalar-lane crossing ratio (${simdScalarLaneRatio}%); check ARM64 NEON (Safari/iOS) and x86-64 (V8/Firefox) stalls.`,
    );
  }

  return {
    fileBytes: buf.length,
    totals: {
      funcs,
      codeBytes,
      dataBytes,
      nameBytes,
      legacyTry,
      tryTable,
      throwOp,
      rethrowOp,
      throwRefOp,
      returnCall,
      returnCallIndirect,
      directCall,
      indirectCall,
      simdTotal,
      simdMem,
      simdLaneOps,
      simdExtractReplace,
      simdConst,
      simdShuffle,
      atomicTotal,
      atomicWaitNotify,
      atomicFence,
      largeMemOffset1M,
      largeMemOffset4G,
      maxNestingDepth,
      maxTryNesting,
    },
    cliffs: {
      sizeGt16k,
      sizeGt32k,
      sizeGt50k,
      sizeGt64k,
      sizeGt100k,
      localsGt32,
      localsGt64,
      localsGt128,
      tryGt10,
      tryGt25,
      tryGt50,
      tryGt100,
      spGt128,
      spGt256,
      spGt512,
      spGt1024,
      spGt4096,
      nestGt16,
      nestGt32,
      nestGt64,
    },
    simdScalarLaneRatio,
    warnings,
    topByTryNest: [...offenders]
      .filter((o) => o.maxTryNesting > 0)
      .sort((a, b) => b.maxTryNesting - a.maxTryNesting || b.tryCount - a.tryCount)
      .slice(0, 10),
    topByNesting: [...offenders].sort((a, b) => b.maxNesting - a.maxNesting).slice(0, 10),
    topBySize: [...offenders].sort((a, b) => b.wasmBytes - a.wasmBytes).slice(0, 10),
  };
};

const fmtDelta = (a: number, b: number, unit = ''): string => {
  const d = b - a;
  const sign = d > 0 ? '+' : '';
  return `${a.toLocaleString()}${unit} → ${b.toLocaleString()}${unit} (${sign}${d.toLocaleString()}${unit})`;
};

export const formatEngineDiffMarkdown = (
  base: EngineAuditReport,
  cand: EngineAuditReport,
): string => {
  const rows: Array<[string, number, number, string]> = [
    ['File bytes', base.fileBytes, cand.fileBytes, ' B'],
    ['Code section', base.totals.codeBytes, cand.totals.codeBytes, ' B'],
    ['Functions', base.totals.funcs, cand.totals.funcs, ''],
    ['Legacy `try` (`0x06`)', base.totals.legacyTry, cand.totals.legacyTry, ''],
    ['Modern `try_table` (`0x1f`)', base.totals.tryTable, cand.totals.tryTable, ''],
    ['Max `try` nesting', base.totals.maxTryNesting, cand.totals.maxTryNesting, ''],
    ['Max block nesting', base.totals.maxNestingDepth, cand.totals.maxNestingDepth, ''],
    ['`return_call` (tail calls)', base.totals.returnCall, cand.totals.returnCall, ''],
    ['`direct call`', base.totals.directCall, cand.totals.directCall, ''],
    ['Atomics (`0xfe`)', base.totals.atomicTotal, cand.totals.atomicTotal, ''],
    ['SIMD128 total', base.totals.simdTotal, cand.totals.simdTotal, ''],
    ['Funcs > 16 KB', base.cliffs.sizeGt16k, cand.cliffs.sizeGt16k, ''],
    ['Funcs > 64 KB', base.cliffs.sizeGt64k, cand.cliffs.sizeGt64k, ''],
    ['Funcs > 100 KB', base.cliffs.sizeGt100k, cand.cliffs.sizeGt100k, ''],
    ['Locals > 32', base.cliffs.localsGt32, cand.cliffs.localsGt32, ''],
    ['Shadow-stack > 1 KB', base.cliffs.spGt1024, cand.cliffs.spGt1024, ''],
  ];
  const lines = [
    '| Metric | Baseline → Candidate (Delta) |',
    '| :--- | :--- |',
    ...rows.map(([label, a, b, unit]) => `| ${label} | ${fmtDelta(a, b, unit)} |`),
  ];
  return `${lines.join('\n')}\n`;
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
  const basePath =
    typeof args.get('baseline') === 'string' ? (args.get('baseline') as string) : null;
  const candPath =
    typeof args.get('candidate') === 'string' ? (args.get('candidate') as string) : null;

  if (basePath && candPath) {
    const base = auditWasmForThreeEngines(readFileSync(basePath));
    const cand = auditWasmForThreeEngines(readFileSync(candPath));
    const md = formatEngineDiffMarkdown(base, cand);
    if (typeof args.get('markdown') === 'string') {
      writeFileSync(args.get('markdown') as string, md, 'utf8');
    }
    if (typeof args.get('json') === 'string') {
      writeFileSync(
        args.get('json') as string,
        `${JSON.stringify({ baseline: base, candidate: cand }, null, 2)}\n`,
        'utf8',
      );
    }
    process.stdout.write(md);
    return;
  }

  const wasmPath = typeof args.get('wasm') === 'string' ? (args.get('wasm') as string) : null;
  if (!wasmPath) {
    throw new Error(
      'Provide either --wasm <file> or both --baseline <file> and --candidate <file>.',
    );
  }
  const report = auditWasmForThreeEngines(readFileSync(wasmPath));
  if (typeof args.get('json') === 'string') {
    writeFileSync(args.get('json') as string, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  const lines = [
    `# Three-Engine Wasm Audit (${wasmPath})`,
    `- Functions: ${report.totals.funcs.toLocaleString()} | Code: ${(report.totals.codeBytes / 1048576).toFixed(2)} MB | File: ${(report.fileBytes / 1048576).toFixed(2)} MB`,
    `- EH: legacy \`try\`=${report.totals.legacyTry}, \`try_table\`=${report.totals.tryTable}, maxTryNest=${report.totals.maxTryNesting}`,
    `- Size cliffs: >16K=${report.cliffs.sizeGt16k}, >32K=${report.cliffs.sizeGt32k}, >64K=${report.cliffs.sizeGt64k}, >100K=${report.cliffs.sizeGt100k}`,
    `- Calls/Atomics/SIMD: direct=${report.totals.directCall.toLocaleString()}, tail=${report.totals.returnCall.toLocaleString()}, atomics=${report.totals.atomicTotal.toLocaleString()}, simd=${report.totals.simdTotal.toLocaleString()} (scalar-lane=${report.simdScalarLaneRatio}%)`,
    ...report.warnings.map((w) => `- [WARN] ${w}`),
  ];
  const md = `${lines.join('\n')}\n`;
  if (typeof args.get('markdown') === 'string') {
    writeFileSync(args.get('markdown') as string, md, 'utf8');
  }
  process.stdout.write(md);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`wasm-engine-audit error: ${msg}\n`);
    process.exit(1);
  }
}
