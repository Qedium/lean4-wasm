#!/usr/bin/env node
/**
 * Same-VM interleaved A/B benchmark + V8 TurboFan x86-64 machine-code sampler
 * for wasm64 scalar vs -msimd128.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const parseArgs = () => {
  const args = process.argv.slice(2);
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    out[args[i].replace(/^--/, '')] = args[i + 1];
  }
  return out;
};

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const runTimed = (cmd, args, cwd, extraEnv = {}) => {
  const t0 = performance.now();
  const res = spawnSync('/usr/bin/time', ['-v', cmd, ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 240_000,
  });
  const elapsedMs = performance.now() - t0;
  const stderr = res.stderr || '';
  const rssMatch = stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  const maxRssKb = rssMatch ? Number(rssMatch[1]) : null;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}\n${stderr.slice(-1500)}`);
  }
  return { elapsedMs, maxRssKb, stdout: (res.stdout || '').trim(), stderr };
};

const extractV8Code = (wasmPath, funcIndex) => {
  const script = `import fs from 'node:fs'; await WebAssembly.compile(fs.readFileSync(process.argv[1]));`;
  const res = spawnSync(
    process.execPath,
    [
      '--no-liftoff',
      '--print-wasm-code',
      `--print-wasm-code-function-index=${funcIndex}`,
      '--input-type=module',
      '-e',
      script,
      wasmPath,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 180_000 },
  );
  const out = (res.stdout || '') + '\n' + (res.stderr || '');
  const sizeMatch = out.match(/size\s*=\s*(\d+)/);
  const codeBytes = sizeMatch ? Number(sizeMatch[1]) : null;
  const vpunpckCount = (out.match(/\bvpunpcklqdq\b/g) || []).length;
  const vmovqCount = (out.match(/\bvmovq\b/g) || []).length;
  const movqCount = (out.match(/\bmovq\b/g) || []).length;
  const vmovdquCount = (out.match(/\bvmovdqu\b|\bmovdqu\b/g) || []).length;
  const trapCount = (out.match(/TrapHandler|out-of-bounds|oob|jb\s+0x/gi) || []).length;
  const lines = out.split('\n').filter((l) => l.trim().length > 0);
  return {
    codeBytes,
    vpunpckCount,
    vmovqCount,
    movqCount,
    vmovdquCount,
    trapCount,
    excerpt: lines.slice(0, 120).join('\n'),
  };
};

const main = () => {
  const opts = parseArgs();
  const scalarDir = resolve(opts['scalar-dir']);
  const simdDir = resolve(opts['simd-dir']);
  const libDir = resolve(opts['lib-dir']);
  const reportDir = resolve(opts['report-dir']);
  const rounds = Number(opts.rounds || 5);

  mkdirSync(reportDir, { recursive: true });
  const probeDir = join(reportDir, 'probes');
  mkdirSync(probeDir, { recursive: true });

  // Workload 1: Init baseline compile
  writeFileSync(
    join(probeDir, 'InitProbe.lean'),
    `import Init\n#eval (2 ^ 100 : Nat)\nexample : 2 ^ 100 = 1267650600228229401496703205376 := rfl\n`,
  );

  // Workload 2: GMP big-integer hotspot
  writeFileSync(
    join(probeDir, 'GmpBench.lean'),
    `import Init
def fact : Nat -> Nat -> Nat
  | 0, acc => acc
  | n + 1, acc => fact n (acc * (n + 1))

def fibPair : Nat -> Nat × Nat
  | 0 => (0, 1)
  | n + 1 =>
    let (a, b) := fibPair n
    (b, a + b)

#eval (fact 2500 1) % 1000000007
#eval (3 ^ 60000) % 998244353
#eval Nat.gcd (fact 1200 1) (2 ^ 5000 + 123456789)
#eval (fibPair 15000).1 % 1000000007
`,
  );

  // Workload 3: Kernel / replace_fn / memcpy / String / ByteArray stress
  writeFileSync(
    join(probeDir, 'KernelBench.lean'),
    `import Init
def buildStr (n : Nat) : String :=
  Id.run do
    let mut s := "abcdefgh01234567"
    for _ in [:n] do
      s := s ++ s
    return s

def sumBytes (ba : ByteArray) : Nat :=
  Id.run do
    let mut acc := 0
    for i in [:ba.size] do
      acc := acc + ba.get! i |>.toNat
    return acc

#eval sumBytes (buildStr 14).toUTF8

theorem deep_arith (a b c d e f : Nat) :
    ((((a + b) + (c + d)) + (e + f)) + 0) = (f + (e + (d + (c + (b + a))))) := by
  omega

theorem simp_list_stress (xs ys zs : List Nat) :
    ((xs ++ ys) ++ zs).length = zs.length + (ys.length + xs.length) := by
  simp [List.length_append]
  omega
`,
  );

  const runLean = resolve('wasm-llvm/producer/lean-browser/scripts/run-lean.mjs');
  const lspDiag = resolve('scripts/wasm64-lsp-diagnostics.ts');

  const variants = {
    scalar: {
      leanMjs: join(scalarDir, 'lean.mjs'),
      lspGlue: join(scalarDir, 'lean-adapted-proxy.mjs'),
      lspWasm: join(scalarDir, 'lean-lsp.wasm'),
    },
    simd128: {
      leanMjs: join(simdDir, 'lean.mjs'),
      lspGlue: join(simdDir, 'lean-adapted-proxy.mjs'),
      lspWasm: join(simdDir, 'lean-lsp.wasm'),
    },
  };

  const metrics = {
    init_compile: { scalar: [], simd128: [], outputs: {} },
    gmp_bigint: { scalar: [], simd128: [], outputs: {} },
    kernel_memcpy: { scalar: [], simd128: [], outputs: {} },
    lsp_diag: { scalar: [], simd128: [], outputs: {} },
  };

  const recordRun = (key, vname, res) => {
    metrics[key][vname].push({ elapsedMs: Math.round(res.elapsedMs), maxRssKb: res.maxRssKb });
    if (!metrics[key].outputs[vname]) {
      metrics[key].outputs[vname] = res.stdout;
    }
  };

  // Interleaved A, B, A, B, ...
  for (let r = 0; r < rounds; r++) {
    for (const vname of ['scalar', 'simd128']) {
      const v = variants[vname];
      console.error(`[round ${r + 1}/${rounds}] ${vname}: init_compile`);
      recordRun(
        'init_compile',
        vname,
        runTimed(process.execPath, [runLean, v.leanMjs, probeDir, libDir, '--', '-j1', '-R', '/src', '/src/InitProbe.lean'], process.cwd()),
      );

      console.error(`[round ${r + 1}/${rounds}] ${vname}: gmp_bigint`);
      recordRun(
        'gmp_bigint',
        vname,
        runTimed(process.execPath, [runLean, v.leanMjs, probeDir, libDir, '--', '-j1', '-R', '/src', '/src/GmpBench.lean'], process.cwd()),
      );

      console.error(`[round ${r + 1}/${rounds}] ${vname}: kernel_memcpy`);
      recordRun(
        'kernel_memcpy',
        vname,
        runTimed(process.execPath, [runLean, v.leanMjs, probeDir, libDir, '--', '-j1', '-R', '/src', '/src/KernelBench.lean'], process.cwd()),
      );

      console.error(`[round ${r + 1}/${rounds}] ${vname}: lsp_diag`);
      recordRun(
        'lsp_diag',
        vname,
        runTimed(
          process.execPath,
          [
            lspDiag,
            '--lean',
            v.lspGlue,
            '--lib',
            libDir,
            '--doc',
            'Bench.lean',
            '--good-code',
            'import Init\n#eval (2 ^ 100 : Nat)\nexample : 2 + 2 = 4 := rfl',
            '--expect-info',
            '1267650600228229401496703205376',
            '--mode',
            'worker',
            '--timeout',
            '180000',
            '--idle-timeout',
            '120000',
            '--jobs',
            '4',
          ],
          process.cwd(),
          { LEAN_STACK_SIZE_KB: '16384', LEAN_MAIN_USE_THREAD: '0' },
        ),
      );
    }
  }

  // Output consistency check
  const consistency = {};
  for (const [k, m] of Object.entries(metrics)) {
    consistency[k] = m.outputs.scalar === m.outputs.simd128;
  }

  // Summarize medians
  const summary = {};
  for (const [k, m] of Object.entries(metrics)) {
    const sTimes = m.scalar.map((x) => x.elapsedMs);
    const bTimes = m.simd128.map((x) => x.elapsedMs);
    const sRss = m.scalar.map((x) => x.maxRssKb).filter((x) => x !== null);
    const bRss = m.simd128.map((x) => x.maxRssKb).filter((x) => x !== null);
    const medA = median(sTimes);
    const medB = median(bTimes);
    summary[k] = {
      scalar_ms: sTimes,
      simd128_ms: bTimes,
      median_scalar_ms: medA,
      median_simd128_ms: medB,
      delta_pct: Number((((medB - medA) / medA) * 100).toFixed(2)),
      median_scalar_rss_mb: sRss.length ? Number((median(sRss) / 1024).toFixed(1)) : null,
      median_simd128_rss_mb: bRss.length ? Number((median(bRss) / 1024).toFixed(1)) : null,
      output_identical: consistency[k],
    };
  }

  // V8 TurboFan x86-64 disassembly for representative targets
  const inspectData = JSON.parse(readFileSync(join(reportDir, 'wasm-inspect.json'), 'utf8'));
  const turbofanSamples = [];
  const disasmText = [];
  for (const t of inspectData.representative_targets || []) {
    console.error(`[v8-disasm] ${t.name} (A=${t.scalar_index}, B=${t.simd_index})`);
    const aCode = extractV8Code(variants.scalar.lspWasm, t.scalar_index);
    const bCode = extractV8Code(variants.simd128.lspWasm, t.simd_index);
    turbofanSamples.push({
      name: t.name,
      bucket: t.bucket,
      simd_ops: t.simd_ops,
      scalar_index: t.scalar_index,
      simd_index: t.simd_index,
      scalar_x64_bytes: aCode.codeBytes,
      simd128_x64_bytes: bCode.codeBytes,
      scalar_stats: {
        vpunpcklqdq: aCode.vpunpckCount,
        vmovq: aCode.vmovqCount,
        movq: aCode.movqCount,
        vmovdqu: aCode.vmovdquCount,
        traps: aCode.trapCount,
      },
      simd128_stats: {
        vpunpcklqdq: bCode.vpunpckCount,
        vmovq: bCode.vmovqCount,
        movq: bCode.movqCount,
        vmovdqu: bCode.vmovdquCount,
        traps: bCode.trapCount,
      },
    });
    disasmText.push(
      `=== V8 TURBOFAN x86-64: ${t.name} (${t.bucket}, simd_ops=${t.simd_ops}) ===`,
      `--- SCALAR (idx=${t.scalar_index}, size=${aCode.codeBytes}B) ---`,
      aCode.excerpt,
      `--- SIMD128 (idx=${t.simd_index}, size=${bCode.codeBytes}B) ---`,
      bCode.excerpt,
      '',
    );
  }

  let cpuModel = 'unknown';
  try {
    cpuModel = execFileSync('lscpu', [], { encoding: 'utf8' })
      .split('\n')
      .filter((l) => /Model name|CPU\(s\):|Flags:/i.test(l))
      .slice(0, 3)
      .join(' | ');
  } catch {
    // ignore
  }

  const finalReport = {
    env: {
      node: process.version,
      v8: process.versions.v8,
      cpu: cpuModel,
      scalar_build_meta: readFileSync(join(scalarDir, 'build-meta.txt'), 'utf8').trim(),
      simd128_build_meta: readFileSync(join(simdDir, 'build-meta.txt'), 'utf8').trim(),
      rounds,
    },
    wasm_inspect: inspectData,
    benchmarks: summary,
    turbofan_samples: turbofanSamples,
  };

  writeFileSync(join(reportDir, 'ab-report.json'), JSON.stringify(finalReport, null, 2));
  writeFileSync(join(reportDir, 'v8-turbofan-samples.txt'), disasmText.join('\n'));
  console.log(JSON.stringify({ benchmarks: summary, turbofan_samples: turbofanSamples }, null, 2));
};

main();
