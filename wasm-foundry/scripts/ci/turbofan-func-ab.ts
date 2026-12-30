#!/usr/bin/env node
/**
 * Symbolized Wasm bytecode + single-function V8 TurboFan x86-64 A/B inspector.
 *
 * Designed for Lean 4 wasm64 builds produced with `--profiling-funcs` (so the
 * Wasm `name` custom section is present). Always matches functions by symbol
 * name (demangled via `llvm-cxxfilt` / `c++filt` when available) rather than
 * brittle numeric indices that shift across builds.
 *
 * Usage examples:
 *   # 1. Inspect top high-`try` / large C++ functions and resolve indices:
 *   node scripts/ci/turbofan-func-ab.ts --wasm lean.wasm --top 20 --sort-by try
 *   node scripts/ci/turbofan-func-ab.ts --wasm lean.wasm --indices 1605,1801,2859,3404
 *
 *   # 2. Run single-function V8 TurboFan x86-64 disassembly (early-exit optional):
 *   node scripts/ci/turbofan-func-ab.ts --wasm lean.wasm --match "whnf_core|is_def_eq_core" --disasm
 *
 *   # 3. Compare baseline vs candidate Wasm (and optional TurboFan asm dumps):
 *   node scripts/ci/turbofan-func-ab.ts \
 *     --baseline base/lean.wasm --candidate cand/lean.wasm \
 *     --baseline-asm base.txt.gz --candidate-asm cand.txt.gz \
 *     --match "type_checker::(whnf_core|is_def_eq_core|reduce_recursor)" \
 *     --markdown out.md --json out.json
 */
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export interface WasmFunctionStats {
  readonly index: number;
  readonly rawName: string;
  readonly name: string;
  readonly wasmBytes: number;
  readonly localCount: number;
  readonly tryCount: number;
  readonly callCount: number;
  readonly tailCallCount: number;
  readonly selfCallCount: number;
  readonly callIndirectCount: number;
  readonly shadowStackBytes: number;
  readonly callees: ReadonlyMap<number, number>;
}

export interface TurbofanMetrics {
  readonly index: number;
  readonly name: string;
  readonly x64InstBytes: number;
  readonly bodyBytes: number;
  readonly instrCount: number;
  readonly stackFrameBytes: number;
  readonly stackStores: number;
  readonly stackLoads: number;
  readonly stackMemOps: number;
  readonly protectedTraps: number;
  readonly explicitOobCmp: number;
}

export interface MatchedFuncReport {
  readonly symbol: string;
  readonly bytecode: WasmFunctionStats;
  readonly turbofan: TurbofanMetrics | null;
}

export interface FuncAbDelta {
  readonly symbol: string;
  readonly baseline: MatchedFuncReport | null;
  readonly candidate: MatchedFuncReport | null;
  readonly deltaWasmBytes: number | null;
  readonly deltaTryCount: number | null;
  readonly deltaShadowStackBytes: number | null;
  readonly deltaX64Bytes: number | null;
  readonly deltaStackFrameBytes: number | null;
  readonly deltaStackStores: number | null;
  readonly deltaStackLoads: number | null;
}

interface BinaryReader {
  pos: number;
  readonly len: number;
  u8(): number;
  u32(): number;
  s32(): number;
  s64(): bigint;
  bytes(n: number): Uint8Array;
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
    get len() {
      return end;
    },
    u8() {
      if (pos >= end) throw new Error('Unexpected EOF reading u8');
      return buf[pos++]!;
    },
    u32() {
      let result = 0;
      let shift = 0;
      while (true) {
        const byte = this.u8();
        result |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return result >>> 0;
        shift += 7;
        if (shift > 35) throw new Error('Invalid LEB128 u32');
      }
    },
    s32() {
      let result = 0;
      let shift = 0;
      let byte: number;
      do {
        byte = this.u8();
        result |= (byte & 0x7f) << shift;
        shift += 7;
      } while (shift < 35 && (byte & 0x80) !== 0);
      if (shift < 32 && (byte & 0x40) !== 0) result |= ~0 << shift;
      return result;
    },
    s64() {
      let result = 0n;
      let shift = 0n;
      let byte: number;
      do {
        byte = this.u8();
        result |= BigInt(byte & 0x7f) << shift;
        shift += 7n;
      } while (shift < 70n && (byte & 0x80) !== 0);
      if (shift < 64n && (byte & 0x40) !== 0) result |= -1n << shift;
      return result;
    },
    bytes(n: number) {
      if (pos + n > end) throw new Error('Unexpected EOF reading bytes');
      const slice = buf.subarray(pos, pos + n);
      pos += n;
      return slice;
    },
    str() {
      const length = this.u32();
      return decoder.decode(this.bytes(length));
    },
  };
};

const readMemArg = (r: BinaryReader): void => {
  const align = r.u32();
  if ((align & 0x40) !== 0) {
    // Multi-memory encoding stores an explicit memory index before offset.
    r.u32();
  }
  // Memory64 offsets are LEB128 u64 (up to 10 bytes).
  r.s64();
};

const scanBodyStats = (
  buf: Uint8Array,
  start: number,
  size: number,
  fidx: number,
  rawName: string,
): WasmFunctionStats => {
  const end = start + size;
  const br = makeReader(buf, start, end);
  const localGroups = br.u32();
  let localCount = 0;
  for (let i = 0; i < localGroups; i++) {
    localCount += br.u32();
    br.u8();
  }

  let tryCount = 0;
  let callCount = 0;
  let tailCallCount = 0;
  let selfCallCount = 0;
  let callIndirectCount = 0;
  let shadowStackBytes = 0;
  const callees = new Map<number, number>();
  const hist: Array<{ kind: 'g0' | 'i'; value: number }> = [];

  while (br.pos < end) {
    const op = br.u8();
    if (op === 0x06 || op === 0x1f) {
      tryCount++;
      br.s32(); // blocktype
      if (op === 0x1f) {
        const catchCount = br.u32();
        for (let k = 0; k < catchCount; k++) {
          const catchKind = br.u8();
          if (catchKind === 0 || catchKind === 1) br.u32();
          else if (catchKind !== 2 && catchKind !== 3) {
            throw new Error(`Invalid try_table catch kind: 0x${catchKind.toString(16)}`);
          }
          br.u32();
        }
      }
    } else if (op === 0x02 || op === 0x03 || op === 0x04) {
      br.s32();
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
      if (op === 0x10 || op === 0x12) {
        if (op === 0x10) callCount++;
        else tailCallCount++;
        if (idx === fidx) selfCallCount++;
        callees.set(idx, (callees.get(idx) ?? 0) + 1);
      } else if (op === 0x23 && idx === 0) {
        hist.push({ kind: 'g0', value: 0 });
      }
    } else if (op === 0x11 || op === 0x13) {
      callIndirectCount++;
      br.u32();
      br.u32();
    } else if (op === 0x0e) {
      const count = br.u32();
      for (let k = 0; k <= count; k++) br.u32();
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
        const frame = hist[hist.length - 1]!.value;
        if (frame > 0 && frame < 1_000_000 && frame > shadowStackBytes) {
          shadowStackBytes = frame;
        }
      }
      hist.length = 0;
    } else if (op === 0x43) {
      br.pos += 4;
    } else if (op === 0x44) {
      br.pos += 8;
    } else if (op >= 0x28 && op <= 0x3e) {
      readMemArg(br);
    } else if (op === 0x3f || op === 0x40) {
      br.u8();
    } else if (op === 0x1c) {
      const count = br.u32();
      br.pos += count;
    } else if (op === 0xd0) {
      br.u8();
    } else if (
      op === 0xd2 ||
      op === 0x08 ||
      op === 0x09 ||
      op === 0x07 ||
      op === 0x18 ||
      op === 0x14 ||
      op === 0x15 ||
      op === 0x25 ||
      op === 0x26
    ) {
      br.u32();
    } else if (op === 0xfc) {
      const sub = br.u32();
      if (sub === 8) {
        // memory.init: dataidx + memidx
        br.u32();
        br.u8();
      } else if (sub === 9 || sub === 13) {
        // data.drop / elem.drop
        br.u32();
      } else if (sub === 10) {
        // memory.copy: dst_memidx + src_memidx
        br.u8();
        br.u8();
      } else if (sub === 11) {
        // memory.fill: memidx
        br.u8();
      } else if (sub === 12 || sub === 14) {
        // table.init / table.copy: 2 u32 indices
        br.u32();
        br.u32();
      } else if (sub >= 15 && sub <= 17) {
        // table.grow / table.size / table.fill
        br.u32();
      }
    } else if (op === 0xfd) {
      const sub = br.u32();
      if (sub <= 11 || sub === 92 || sub === 93) {
        readMemArg(br);
      } else if (sub >= 84 && sub <= 91) {
        // v128.load*_lane / v128.store*_lane: memarg + lane byte
        readMemArg(br);
        br.u8();
      } else if (sub === 12 || sub === 13) {
        br.pos += 16;
      } else if (sub >= 21 && sub <= 34) {
        br.u8();
      }
    } else if (op === 0xfe) {
      // Wasm threads atomic instructions (used by Emscripten pthreads)
      const sub = br.u32();
      if (sub === 0x03) {
        // atomic.fence: single reserved 0x00 byte
        br.u8();
      } else {
        readMemArg(br);
      }
    }
    if (hist.length > 4) hist.shift();
  }

  return {
    index: fidx,
    rawName,
    name: rawName,
    wasmBytes: size,
    localCount,
    tryCount,
    callCount,
    tailCallCount,
    selfCallCount,
    callIndirectCount,
    shadowStackBytes,
    callees,
  };
};

export const demangleSymbols = (rawNames: readonly string[]): string[] => {
  if (rawNames.length === 0) return [];
  const candidates = ['llvm-cxxfilt', 'c++filt'];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, [], {
        input: `${rawNames.join('\n')}\n`,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const lines = out.replace(/\r/g, '').trimEnd().split('\n');
      if (lines.length === rawNames.length) return lines;
    } catch {
      // Try next demangler fallback.
    }
  }
  return [...rawNames];
};

export const parseWasmModuleStats = (
  buf: Uint8Array,
  options?: { readonly demangle?: boolean },
): Map<number, WasmFunctionStats> => {
  if (buf.length < 8 || buf[0] !== 0x00 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) {
    throw new Error('Input is not a valid WebAssembly binary (bad magic header).');
  }

  const r = makeReader(buf, 8, buf.length);
  const imports: string[] = [];
  let codeStart = 0;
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
        const mod = r.str();
        const field = r.str();
        const kind = r.u8();
        if (kind === 0) {
          r.u32();
          imports.push(`${mod}.${field}`);
        } else if (kind === 1) {
          r.u8();
          const flags = r.u32();
          r.u32();
          if ((flags & 1) !== 0) r.u32();
        } else if (kind === 2) {
          const flags = r.u32();
          r.u32();
          if ((flags & 1) !== 0) r.u32();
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
    } else if (id === 0) {
      const secName = r.str();
      if (secName === 'name') {
        nameStart = r.pos;
        nameEnd = end;
      }
    }
    r.pos = end;
  }

  const rawNames = new Map<number, string>();
  for (let i = 0; i < imports.length; i++) rawNames.set(i, imports[i]!);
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
          rawNames.set(idx, nr.str());
        }
      }
      nr.pos = send;
    }
  }

  const result = new Map<number, WasmFunctionStats>();
  if (codeStart === 0) return result;

  const cr = makeReader(buf, codeStart, buf.length);
  const fnCount = cr.u32();
  for (let i = 0; i < fnCount; i++) {
    const fidx = imports.length + i;
    const bodySize = cr.u32();
    const bodyStart = cr.pos;
    const rawName = rawNames.get(fidx) ?? `func_${fidx}`;
    result.set(fidx, scanBodyStats(buf, bodyStart, bodySize, fidx, rawName));
    cr.pos = bodyStart + bodySize;
  }

  if (options?.demangle !== false) {
    const entries = [...result.values()];
    const mangled = entries.filter((e) => e.rawName.startsWith('_Z'));
    if (mangled.length > 0) {
      const demangled = demangleSymbols(mangled.map((m) => m.rawName));
      for (let i = 0; i < mangled.length; i++) {
        const entry = mangled[i]!;
        result.set(entry.index, { ...entry, name: demangled[i]! });
      }
    }
  }

  return result;
};

/**
 * Parse V8 `--print-wasm-code` TurboFan x86-64 disassembly text into per-function metrics.
 */
export const parseTurbofanDisasm = (text: string): Map<number, TurbofanMetrics> => {
  const result = new Map<number, TurbofanMetrics>();
  const blocks = text.replace(/\r/g, '').split('--- WebAssembly code ---\n').slice(1);
  for (const rawBlock of blocks) {
    const idxMatch = rawBlock.match(/^index:\s*(\d+)/m);
    if (!idxMatch) continue;
    const index = Number(idxMatch[1]);
    if (result.has(index)) continue;
    const endPos = rawBlock.indexOf('--- End code ---');
    const block = endPos >= 0 ? rawBlock.slice(0, endPos + 16) : rawBlock;
    const nameMatch = block.match(/^name:\s*(.+)$/m);
    const bodyMatch = block.match(/Body \(size = (\d+)/);
    const instMatch = block.match(/Instructions \(size = (\d+)\)/);
    const subMatch = block.match(/\bsubq\s+rsp,0x([0-9a-f]+)\b/i);
    const protMatch = block.match(
      /Protected instructions:\n([\s\S]*?)(?:\n\n|Source positions|RelocInfo|--- End code ---|$)/,
    );
    const protectedTraps = protMatch
      ? protMatch[1]!.split('\n').filter((line) => line.trim().length > 0).length
      : 0;
    const instrLines = block.split('\n').filter((line) => /^[0-9a-f]{12,16}\s+/i.test(line.trim()));

    let stackStores = 0;
    let stackLoads = 0;
    for (const line of instrLines) {
      if (
        /\b(?:movq|movl|movw|movb|v?movdq[ua]|v?movup[sd]|v?movap[sd]|v?movs[sd])\s+\[r(?:bp|sp)[+-]0x[0-9a-f]+\],/i.test(
          line,
        )
      ) {
        stackStores++;
      } else if (
        /\b(?:movq|movl|movw|movb|movzx[blw]q?|movsx[blw]q?|v?movdq[ua]|v?movup[sd]|v?movap[sd]|v?movs[sd])\s+[^,]+,\[r(?:bp|sp)[+-]0x[0-9a-f]+\]/i.test(
          line,
        )
      ) {
        stackLoads++;
      }
    }

    result.set(index, {
      index,
      name: nameMatch ? nameMatch[1]!.trim() : `func_${index}`,
      x64InstBytes: instMatch ? Number(instMatch[1]) : 0,
      bodyBytes: bodyMatch ? Number(bodyMatch[1]) : 0,
      instrCount: instrLines.length,
      stackFrameBytes: subMatch ? Number.parseInt(subMatch[1]!, 16) : 0,
      stackStores,
      stackLoads,
      stackMemOps: stackStores + stackLoads,
      protectedTraps,
      explicitOobCmp: (block.match(/movq\s+r\w+,0x3fffff/gi) ?? []).length,
    });
  }
  return result;
};

export const readTextMaybeGzip = (filePath: string): string => {
  const buf = readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return gunzipSync(buf).toString('utf8');
  }
  return buf.toString('utf8');
};

/**
 * Compile `wasmPath` with V8 TurboFan (`--no-liftoff --no-wasm-lazy-compilation`)
 * and terminate early once the single target function's `--- End code ---` block is emitted.
 */
export const disassembleSingleFunctionTurbofan = (
  wasmPath: string,
  funcIndex: number,
  timeoutMs = 180_000,
): Promise<TurbofanMetrics | null> =>
  new Promise((resolvePromise, rejectPromise) => {
    const inlineRunner = `
      import { readFileSync } from 'node:fs';
      new WebAssembly.Module(readFileSync(process.argv[1]));
    `;
    const child = spawn(
      process.execPath,
      [
        '--no-liftoff',
        '--no-wasm-lazy-compilation',
        '--print-wasm-code-function-index=' + String(funcIndex),
        '--input-type=module',
        '-e',
        inlineRunner,
        wasmPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let captured = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        rejectPromise(new Error(`TurboFan disasm timed out for func #${funcIndex}`));
      }
    }, timeoutMs);

    const onChunk = (chunk: Buffer): void => {
      captured += chunk.toString('utf8');
      if (
        !settled &&
        captured.includes('--- WebAssembly code ---') &&
        captured.includes('--- End code ---')
      ) {
        settled = true;
        clearTimeout(timer);
        child.kill();
        const parsed = parseTurbofanDisasm(captured);
        resolvePromise(parsed.get(funcIndex) ?? null);
      }
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPromise(err);
      }
    });
    child.on('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const parsed = parseTurbofanDisasm(captured);
        resolvePromise(parsed.get(funcIndex) ?? null);
      }
    });
  });

const normalizeSymbolKey = (name: string): string => name.trim();

export const buildAbDeltas = (
  baseStats: Map<number, WasmFunctionStats>,
  candStats: Map<number, WasmFunctionStats>,
  options: {
    readonly match: RegExp | ((entry: WasmFunctionStats) => boolean);
    readonly baseAsm?: Map<number, TurbofanMetrics>;
    readonly candAsm?: Map<number, TurbofanMetrics>;
  },
): FuncAbDelta[] => {
  const indexBySym = (
    stats: Map<number, WasmFunctionStats>,
    asm?: Map<number, TurbofanMetrics>,
  ): Map<string, MatchedFuncReport> => {
    const out = new Map<string, MatchedFuncReport>();
    for (const entry of stats.values()) {
      const matched =
        typeof options.match === 'function'
          ? options.match(entry)
          : options.match.test(entry.name) || options.match.test(entry.rawName);
      if (!matched) continue;
      const key = normalizeSymbolKey(entry.name);
      if (!out.has(key)) {
        out.set(key, {
          symbol: key,
          bytecode: entry,
          turbofan: asm?.get(entry.index) ?? null,
        });
      }
    }
    return out;
  };

  const baseMap = indexBySym(baseStats, options.baseAsm);
  const candMap = indexBySym(candStats, options.candAsm);
  const allSyms = [...new Set([...baseMap.keys(), ...candMap.keys()])].sort();

  return allSyms.map((symbol) => {
    const baseline = baseMap.get(symbol) ?? null;
    const candidate = candMap.get(symbol) ?? null;
    const diff = (a: number | undefined | null, b: number | undefined | null): number | null =>
      a != null && b != null ? b - a : null;
    return {
      symbol,
      baseline,
      candidate,
      deltaWasmBytes: diff(baseline?.bytecode.wasmBytes, candidate?.bytecode.wasmBytes),
      deltaTryCount: diff(baseline?.bytecode.tryCount, candidate?.bytecode.tryCount),
      deltaShadowStackBytes: diff(
        baseline?.bytecode.shadowStackBytes,
        candidate?.bytecode.shadowStackBytes,
      ),
      deltaX64Bytes: diff(baseline?.turbofan?.x64InstBytes, candidate?.turbofan?.x64InstBytes),
      deltaStackFrameBytes: diff(
        baseline?.turbofan?.stackFrameBytes,
        candidate?.turbofan?.stackFrameBytes,
      ),
      deltaStackStores: diff(baseline?.turbofan?.stackStores, candidate?.turbofan?.stackStores),
      deltaStackLoads: diff(baseline?.turbofan?.stackLoads, candidate?.turbofan?.stackLoads),
    };
  });
};

const fmtDelta = (baseVal: number | null | undefined, delta: number | null, unit = ''): string => {
  if (baseVal == null) return '-';
  if (delta == null) return `${baseVal}${unit}`;
  const sign = delta > 0 ? '+' : '';
  return `${baseVal}${unit} → ${baseVal + delta}${unit} (${sign}${delta}${unit})`;
};

export const formatAbMarkdown = (deltas: readonly FuncAbDelta[]): string => {
  const lines = [
    '| Symbol | Wasm Bytes | `try` | Shadow Stack | TurboFan x64 | Native Frame | Stack Stores / Loads |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const d of deltas) {
    const sym = d.symbol.length > 72 ? `${d.symbol.slice(0, 69)}...` : d.symbol;
    const bTf = d.baseline?.turbofan;
    const cTf = d.candidate?.turbofan;
    const storesLoads =
      bTf && cTf
        ? `${bTf.stackStores}/${bTf.stackLoads} → ${cTf.stackStores}/${cTf.stackLoads} (${d.deltaStackStores! >= 0 ? '+' : ''}${d.deltaStackStores}/${d.deltaStackLoads! >= 0 ? '+' : ''}${d.deltaStackLoads})`
        : bTf
          ? `${bTf.stackStores}/${bTf.stackLoads}`
          : '-';
    lines.push(
      `| \`${sym}\` | ${fmtDelta(d.baseline?.bytecode.wasmBytes, d.deltaWasmBytes, ' B')} | ${fmtDelta(d.baseline?.bytecode.tryCount, d.deltaTryCount)} | ${fmtDelta(d.baseline?.bytecode.shadowStackBytes, d.deltaShadowStackBytes, ' B')} | ${fmtDelta(bTf?.x64InstBytes, d.deltaX64Bytes, ' B')} | ${fmtDelta(bTf?.stackFrameBytes, d.deltaStackFrameBytes, ' B')} | ${storesLoads} |`,
    );
  }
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

const runCli = async (): Promise<void> => {
  const args = parseCliArgs(process.argv.slice(2));
  const matchStr = typeof args.get('match') === 'string' ? (args.get('match') as string) : null;
  const matchTerms = matchStr
    ? matchStr
        .split('|')
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
    : [];
  const matchesTarget = (entry: WasmFunctionStats): boolean =>
    matchTerms.length === 0 ||
    matchTerms.some((term) => entry.name.includes(term) || entry.rawName.includes(term));
  const disasm = args.get('disasm') === true;

  const basePath =
    typeof args.get('baseline') === 'string' ? (args.get('baseline') as string) : null;
  const candPath =
    typeof args.get('candidate') === 'string' ? (args.get('candidate') as string) : null;

  if (basePath && candPath) {
    const baseStats = parseWasmModuleStats(readFileSync(basePath));
    const candStats = parseWasmModuleStats(readFileSync(candPath));
    const baseAsm =
      typeof args.get('baseline-asm') === 'string'
        ? parseTurbofanDisasm(readTextMaybeGzip(args.get('baseline-asm') as string))
        : new Map<number, TurbofanMetrics>();
    const candAsm =
      typeof args.get('candidate-asm') === 'string'
        ? parseTurbofanDisasm(readTextMaybeGzip(args.get('candidate-asm') as string))
        : new Map<number, TurbofanMetrics>();

    if (disasm) {
      for (const entry of baseStats.values()) {
        if (matchesTarget(entry) && !baseAsm.has(entry.index)) {
          const m = await disassembleSingleFunctionTurbofan(basePath, entry.index);
          if (m) baseAsm.set(entry.index, m);
        }
      }
      for (const entry of candStats.values()) {
        if (matchesTarget(entry) && !candAsm.has(entry.index)) {
          const m = await disassembleSingleFunctionTurbofan(candPath, entry.index);
          if (m) candAsm.set(entry.index, m);
        }
      }
    }

    const deltas = buildAbDeltas(baseStats, candStats, { match: matchesTarget, baseAsm, candAsm });
    const md = formatAbMarkdown(deltas);
    if (typeof args.get('markdown') === 'string') {
      writeFileSync(args.get('markdown') as string, md, 'utf8');
    }
    if (typeof args.get('json') === 'string') {
      writeFileSync(args.get('json') as string, `${JSON.stringify(deltas, null, 2)}\n`, 'utf8');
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

  const stats = parseWasmModuleStats(readFileSync(wasmPath));
  const indicesArg =
    typeof args.get('indices') === 'string' ? (args.get('indices') as string) : null;
  const sortBy = typeof args.get('sort-by') === 'string' ? (args.get('sort-by') as string) : 'try';
  const top = typeof args.get('top') === 'string' ? Number(args.get('top')) : 20;

  let selected: WasmFunctionStats[];
  if (indicesArg) {
    const wanted = indicesArg
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    selected = wanted.map((idx) => stats.get(idx)).filter((x): x is WasmFunctionStats => x != null);
  } else {
    selected = [...stats.values()].filter(matchesTarget);
    const keyFn =
      sortBy === 'bytes'
        ? (x: WasmFunctionStats) => x.wasmBytes
        : sortBy === 'shadow'
          ? (x: WasmFunctionStats) => x.shadowStackBytes
          : (x: WasmFunctionStats) => x.tryCount;
    selected.sort((a, b) => keyFn(b) - keyFn(a));
    selected = selected.slice(0, top);
  }

  const asmMap =
    typeof args.get('asm') === 'string'
      ? parseTurbofanDisasm(readTextMaybeGzip(args.get('asm') as string))
      : new Map<number, TurbofanMetrics>();

  if (disasm) {
    for (const entry of selected) {
      if (!asmMap.has(entry.index)) {
        const m = await disassembleSingleFunctionTurbofan(wasmPath, entry.index);
        if (m) asmMap.set(entry.index, m);
      }
    }
  }

  for (const entry of selected) {
    const tf = asmMap.get(entry.index);
    const tfPart = tf
      ? ` | x64=${tf.x64InstBytes}B frame=${tf.stackFrameBytes}B stores=${tf.stackStores} loads=${tf.stackLoads}`
      : '';
    process.stdout.write(
      `f${entry.index} | ${entry.wasmBytes}B | try=${entry.tryCount} | locals=${entry.localCount} | self=${entry.selfCallCount} | sp=${entry.shadowStackBytes}B${tfPart} | ${entry.name}\n`,
    );
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`turbofan-func-ab error: ${msg}\n`);
    process.exit(1);
  });
}
