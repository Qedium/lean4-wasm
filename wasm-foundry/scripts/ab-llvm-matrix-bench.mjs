#!/usr/bin/env node
/**
 * Same-VM interleaved multi-variant LLVM A/B benchmark + V8 TurboFan x86-64
 * machine-code exporter for wasm64.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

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
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240_000,
  });
  const wallMs = Math.round(performance.now() - t0);
  const stderr = res.stderr || '';
  const rssMatch = stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  const leanMatch = stderr.match(/__LEAN_EXEC_MS__=(\d+)/);
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}\n${stderr.slice(-1500)}`);
  }
  return {
    wallMs,
    leanMs: leanMatch ? Number(leanMatch[1]) : null,
    maxRssKb: rssMatch ? Number(rssMatch[1]) : null,
    stdout: (res.stdout || '').trim(),
  };
};

const writeMemfsRunner = (outPath) => {
  writeFileSync(
    outPath,
    `import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const dashIdx = argv.indexOf('--');
const [leanMjs, srcDir, libDir] = dashIdx >= 0 ? argv.slice(0, dashIdx) : argv.slice(0, 3);
const leanArgs = dashIdx >= 0 ? argv.slice(dashIdx + 1) : argv.slice(3);

const walkOleans = (dir) => {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'Init' || p.includes('/Init/')) out.push(...walkOleans(p));
    } else if (/\\.olean(\\.server|\\.private)?$/.test(entry.name)) {
      if (entry.name.startsWith('Init.') || p.includes('/Init/')) out.push(p);
    }
  }
  return out;
};

const walkSrc = (dir) => {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.lean')) out.push(p);
  }
  return out;
};

const modUrl = pathToFileURL(resolve(leanMjs)).href;
const { default: createLean } = await import(modUrl);
const lean = await createLean({
  noInitialRun: true,
  print: (s) => process.stdout.write(s + '\\n'),
  printErr: (s) => process.stderr.write(s + '\\n'),
});

lean.FS.mkdirTree('/lean/bin');
lean.FS.mkdirTree('/lean/lib/lean');
lean.FS.mkdirTree('/src');

const resolvedLib = resolve(libDir);
for (const file of walkOleans(resolvedLib)) {
  const rel = file.slice(resolvedLib.length + 1).split('\\\\').join('/');
  const target = '/lean/lib/lean/' + rel;
  lean.FS.mkdirTree(target.slice(0, target.lastIndexOf('/')));
  lean.FS.writeFile(target, readFileSync(file));
}

const resolvedSrc = resolve(srcDir);
for (const file of walkSrc(resolvedSrc)) {
  const rel = file.slice(resolvedSrc.length + 1).split('\\\\').join('/');
  lean.FS.writeFile('/src/' + rel, readFileSync(file));
}

lean.FS.chdir('/src');
const t0 = performance.now();
let rc = 0;
try {
  rc = lean.callMain(leanArgs);
} catch (e) {
  if (e && typeof e === 'object' && 'status' in e) rc = e.status;
  else throw e;
}
process.stderr.write('__LEAN_EXEC_MS__=' + Math.round(performance.now() - t0) + '\\n');
process.exit(typeof rc === 'number' ? rc : 0);
`,
  );
};

const dumpExecutedTurbofanX64 = (runLean, leanMjs, probeDir, libDir, variant, reportDir) => {
  const chunks = [];
  for (const file of ['InitProbe.lean', 'GmpBench.lean', 'KernelBench.lean']) {
    console.error(`[x64-dump] ${variant}: ${file}`);
    const res = spawnSync(
      process.execPath,
      [
        '--no-liftoff',
        '--print-wasm-code',
        runLean,
        leanMjs,
        probeDir,
        libDir,
        '--',
        '-j1',
        '-R',
        '/src',
        `/src/${file}`,
      ],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 240_000 },
    );
    chunks.push(res.stdout || '', res.stderr || '');
  }
  const combined = chunks.join('\n');
  const blocks = combined.split('--- WebAssembly code ---\n').slice(1);
  const seen = new Map();
  for (const rawBlk of blocks) {
    const idxM = rawBlk.match(/^index:\s*(\d+)/m);
    const nameM = rawBlk.match(/^name:\s*(.+)$/m);
    if (!idxM) continue;
    const fidx = Number(idxM[1]);
    if (seen.has(fidx)) continue;
    const endPos = rawBlk.indexOf('--- End code ---');
    const blk = endPos >= 0 ? rawBlk.slice(0, endPos + 16) : rawBlk;
    const instM = blk.match(/Instructions \(size = (\d+)\)/);
    const protM = blk.match(/Protected instructions:\n([\s\S]*?)(?:\n\n|Source positions|RelocInfo|--- End code ---|$)/);
    const nProt = protM ? protM[1].split('\n').filter((l) => l.trim().length > 0).length : 0;
    const instrLines = blk.split('\n').filter((l) => /^0x[0-9a-f]+\s+/i.test(l.trim())).length;
    seen.set(fidx, {
      index: fidx,
      name: nameM ? nameM[1].trim() : `func_${fidx}`,
      x64_inst_bytes: instM ? Number(instM[1]) : null,
      instr_count: instrLines,
      vmovdqu: (blk.match(/\bv?movdq[ua]\b|\bv?movup[sd]\b|\bv?movap[sd]\b/g) || []).length,
      vpunpcklqdq: (blk.match(/\bv?punpcklqdq\b/g) || []).length,
      vpinsrq: (blk.match(/\bv?pinsr[bwdq]\b/g) || []).length,
      vmovq: (blk.match(/\bv?movq\s+xmm|\bv?movq\s+r\w+,xmm/g) || []).length,
      explicit_oob_cmp: (blk.match(/movq\s+r\w+,0x3fffff/g) || []).length,
      protected_traps: nProt,
      raw: `--- WebAssembly code ---\n${blk}\n`,
    });
  }

  const sorted = [...seen.values()].sort((a, b) => (b.x64_inst_bytes || 0) - (a.x64_inst_bytes || 0));
  const indexJson = sorted.map(({ raw, ...rest }) => rest);
  writeFileSync(join(reportDir, `${variant}-x64-index.json`), JSON.stringify(indexJson, null, 2));
  const fullAsm = sorted.map((x) => x.raw).join('\n');
  writeFileSync(join(reportDir, `${variant}-turbofan-x64.txt.gz`), gzipSync(Buffer.from(fullAsm, 'utf8'), { level: 6 }));

  const totals = {
    executed_funcs_dumped: sorted.length,
    total_x64_inst_bytes: sorted.reduce((a, b) => a + (b.x64_inst_bytes || 0), 0),
    total_vmovdqu: sorted.reduce((a, b) => a + b.vmovdqu, 0),
    total_vpunpcklqdq: sorted.reduce((a, b) => a + b.vpunpcklqdq, 0),
    total_vpinsrq: sorted.reduce((a, b) => a + b.vpinsrq, 0),
    total_protected_traps: sorted.reduce((a, b) => a + b.protected_traps, 0),
    total_explicit_oob_cmp: sorted.reduce((a, b) => a + b.explicit_oob_cmp, 0),
  };
  return totals;
};

const main = () => {
  const opts = parseArgs();
  const abRoot = resolve(opts['ab-root']);
  const libDir = resolve(opts['lib-dir']);
  const reportDir = resolve(opts['report-dir']);
  const rounds = Number(opts.rounds || 5);
  const preferredOrder = ['base', 'simd-fine', 'thinlto', 'o2-compact'];

  mkdirSync(reportDir, { recursive: true });
  const probeDir = join(reportDir, 'probes');
  mkdirSync(probeDir, { recursive: true });

  writeFileSync(
    join(probeDir, 'InitProbe.lean'),
    `import Init\n#eval (2 ^ 100 : Nat)\nexample : 2 ^ 100 = 1267650600228229401496703205376 := rfl\n`,
  );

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

#eval (fact 8000 1) % 1000000007
#eval (3 ^ 300000) % 998244353
#eval Nat.gcd (fact 4000 1) (2 ^ 20000 + 123456789)
#eval (fibPair 40000).1 % 1000000007
`,
  );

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
      acc := acc + (ba.get! i).toNat
    return acc

#eval sumBytes (buildStr 17).toUTF8
#eval (buildStr 16).length

theorem deep_arith (a b c d e f : Nat) :
    ((((a + b) + (c + d)) + (e + f)) + 0) = (f + (e + (d + (c + (b + a))))) := by
  omega

theorem simp_list_stress (xs ys zs : List Nat) :
    ((xs ++ ys) ++ zs).length = zs.length + (ys.length + xs.length) := by
  simp [List.length_append]
  omega
`,
  );

  // Discover built variants
  const available = preferredOrder.filter((v) => existsSync(join(abRoot, v, 'lean.mjs')));
  if (available.length === 0) {
    throw new Error(`No built variants found under ${abRoot}`);
  }
  console.error(`Discovered variants: ${available.join(', ')}`);

  // Create Init-only symlink tree for fast LSP worker loading
  const initLibDir = join(reportDir, 'init-lib');
  execFileSync('rm', ['-rf', initLibDir]);
  mkdirSync(initLibDir, { recursive: true });
  execFileSync('cp', ['-as', join(libDir, 'Init'), join(initLibDir, 'Init')]);
  for (const name of readdirSync(libDir)) {
    if (name.startsWith('Init.olean')) {
      execFileSync('ln', ['-sfn', join(libDir, name), join(initLibDir, name)]);
    }
  }

  const runLean = join(reportDir, 'run-lean-memfs.mjs');
  writeMemfsRunner(runLean);
  const lspDiag = resolve('scripts/wasm64-lsp-diagnostics.ts');

  const workloads = ['init_compile', 'gmp_bigint', 'kernel_memcpy', 'lsp_diag'];
  const metrics = {};
  for (const w of workloads) {
    metrics[w] = { runs: {}, outputs: {} };
    for (const v of available) metrics[w].runs[v] = [];
  }

  const recordRun = (w, v, res) => {
    metrics[w].runs[v].push({ wallMs: res.wallMs, leanMs: res.leanMs, maxRssKb: res.maxRssKb });
    if (metrics[w].outputs[v] === undefined) {
      metrics[w].outputs[v] = res.stdout;
    } else if (metrics[w].outputs[v] !== res.stdout) {
      throw new Error(`Non-deterministic output in ${w} (${v})`);
    }
    console.error(`  -> ${w} [${v}]: wall=${res.wallMs}ms${res.leanMs !== null ? ` lean=${res.leanMs}ms` : ''} rss=${res.maxRssKb ? (res.maxRssKb / 1024).toFixed(1) : '?'}MB`);
  };

  for (let r = 0; r < rounds; r++) {
    console.error(`=== Round ${r + 1}/${rounds} ===`);
    for (const v of available) {
      const vDir = join(abRoot, v);
      const leanMjs = join(vDir, 'lean.mjs');
      const lspGlue = join(vDir, 'lean-adapted-proxy.mjs');
      recordRun('init_compile', v, runTimed(process.execPath, [runLean, leanMjs, probeDir, initLibDir, '--', '-j1', '-R', '/src', '/src/InitProbe.lean'], process.cwd()));
      recordRun('gmp_bigint', v, runTimed(process.execPath, [runLean, leanMjs, probeDir, initLibDir, '--', '-j1', '-R', '/src', '/src/GmpBench.lean'], process.cwd()));
      recordRun('kernel_memcpy', v, runTimed(process.execPath, [runLean, leanMjs, probeDir, initLibDir, '--', '-j1', '-R', '/src', '/src/KernelBench.lean'], process.cwd()));
      recordRun(
        'lsp_diag',
        v,
        runTimed(
          process.execPath,
          [
            lspDiag,
            '--lean', lspGlue,
            '--lib', initLibDir,
            '--good-code', 'import Init\n#eval (2 ^ 100 : Nat)\nexample : 2 + 2 = 4 := rfl',
            '--expect-info', '1267650600228229401496703205376',
            '--mode', 'worker',
            '--timeout', '180000',
            '--idle-timeout', '120000',
            '--jobs', '4',
          ],
          process.cwd(),
          { LEAN_STACK_SIZE_KB: '16384', LEAN_MAIN_USE_THREAD: '0' },
        ),
      );
    }
  }

  // Binary sizes + V8 TurboFan x86-64 machine-code dump per variant
  const sizes = {};
  const x64Totals = {};
  for (const v of available) {
    const lspWasm = join(abRoot, v, 'lean-lsp.wasm');
    const rawBytes = statSync(lspWasm).size;
    const gzBytes = gzipSync(readFileSync(lspWasm), { level: 6 }).length;
    sizes[v] = { raw_bytes: rawBytes, gz_bytes: gzBytes };
    x64Totals[v] = dumpExecutedTurbofanX64(runLean, join(abRoot, v, 'lean.mjs'), probeDir, initLibDir, v, reportDir);
  }

  // Summarize
  const baseKey = available[0];
  const summary = {};
  for (const w of workloads) {
    summary[w] = { all_outputs_identical: true, variants: {} };
    const baseOut = metrics[w].outputs[baseKey];
    let baseMedLean = null;
    let baseMedWall = null;
    for (const v of available) {
      if (metrics[w].outputs[v] !== baseOut) summary[w].all_outputs_identical = false;
      const walls = metrics[w].runs[v].map((x) => x.wallMs);
      const leans = metrics[w].runs[v].map((x) => x.leanMs).filter((x) => x !== null);
      const rsss = metrics[w].runs[v].map((x) => x.maxRssKb).filter((x) => x !== null);
      const medWall = median(walls);
      const medLean = leans.length ? median(leans) : null;
      if (v === baseKey) {
        baseMedWall = medWall;
        baseMedLean = medLean;
      }
      summary[w].variants[v] = {
        median_wall_ms: medWall,
        wall_delta_vs_base_pct: Number((((medWall - baseMedWall) / baseMedWall) * 100).toFixed(2)),
        median_lean_ms: medLean,
        lean_delta_vs_base_pct: medLean && baseMedLean ? Number((((medLean - baseMedLean) / baseMedLean) * 100).toFixed(2)) : null,
        median_rss_mb: rsss.length ? Number((median(rsss) / 1024).toFixed(1)) : null,
        wall_samples: walls,
        lean_samples: leans,
      };
    }
  }

  let cpuInfo = 'unknown';
  try {
    cpuInfo = execFileSync('lscpu', [], { encoding: 'utf8' })
      .split('\n')
      .filter((l) => /Model name|CPU\(s\):/i.test(l))
      .join(' | ');
  } catch {}

  const report = {
    env: { node: process.version, v8: process.versions.v8, cpu: cpuInfo },
    rounds,
    variants: available,
    sizes,
    x64_executed_totals: x64Totals,
    summary,
  };
  writeFileSync(join(reportDir, 'ab-llvm-matrix-report.json'), JSON.stringify(report, null, 2));

  // Emit Markdown summary for GitHub Step Summary
  const md = [
    `## Wasm64 LLVM Matrix A/B Benchmark (${rounds} rounds interleaved)`,
    `- **Runtime**: Node \`${process.version}\` / V8 \`${process.versions.v8}\` | ${cpuInfo}`,
    '',
    '| Variant | lean-lsp.wasm (raw / gz) | Init (lean ms) | GMP (lean ms) | Kernel (lean ms) | LSP (wall ms) | Executed x64 Bytes | Protected Traps |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const v of available) {
    const sz = sizes[v];
    const x64 = x64Totals[v];
    const fmt = (w, field, dfield) => {
      const r = summary[w].variants[v];
      const val = r[field];
      const d = r[dfield];
      return v === baseKey ? `${val} ms` : `${val} ms (${d >= 0 ? '+' : ''}${d}%)`;
    };
    md.push(
      `| **${v}** | ${(sz.raw_bytes / 1048576).toFixed(2)} MB / ${(sz.gz_bytes / 1048576).toFixed(2)} MB | ${fmt('init_compile', 'median_lean_ms', 'lean_delta_vs_base_pct')} | ${fmt('gmp_bigint', 'median_lean_ms', 'lean_delta_vs_base_pct')} | ${fmt('kernel_memcpy', 'median_lean_ms', 'lean_delta_vs_base_pct')} | ${fmt('lsp_diag', 'median_wall_ms', 'wall_delta_vs_base_pct')} | ${x64.total_x64_inst_bytes.toLocaleString()} B (${x64.executed_funcs_dumped} funcs) | ${x64.total_protected_traps.toLocaleString()} |`,
    );
  }
  const mdText = md.join('\n') + '\n';
  writeFileSync(join(reportDir, 'SUMMARY.md'), mdText);
  if (process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, mdText, { flag: 'a' });
  }
  console.log(mdText);
};

main();
