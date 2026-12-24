import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = 'scripts/package-runtime-extension.mjs';
let work;
let oleanDir;
let outDir;

const run = () =>
  execFileSync(
    process.execPath,
    [
      script,
      `--oleans=${oleanDir}`,
      '--prefix=Std',
      '--name=lean-std',
      `--out=${outDir}`,
      '--chunk-bytes=16',
    ],
    { cwd: process.cwd(), stdio: 'pipe' },
  );

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'lean-extension-pack-'));
  oleanDir = join(work, 'oleans');
  outDir = join(work, 'out');
  mkdirSync(join(oleanDir, 'Std'), { recursive: true });
  mkdirSync(join(oleanDir, 'Init'), { recursive: true });
  writeFileSync(join(oleanDir, 'Std', 'A.olean'), 'A-olean');
  writeFileSync(join(oleanDir, 'Std', 'A.ir'), 'A-ir');
  writeFileSync(join(oleanDir, 'Std', 'B.olean'), 'B-olean');
  writeFileSync(join(oleanDir, 'Std', 'B.ir'), 'B-ir');
  writeFileSync(join(oleanDir, 'Std', 'B.olean.server'), 'B-server');
  writeFileSync(join(oleanDir, 'Std', 'B.olean.private'), 'B-private');
  // 根模块本身也要进包，否则运行时 import Std 找不到 Std.olean。
  writeFileSync(join(oleanDir, 'Std.olean'), 'root-olean');
  writeFileSync(join(oleanDir, 'Std.ir'), 'root-ir');
  writeFileSync(join(oleanDir, 'Std.ir.sig'), 'root-ir-sig');
  writeFileSync(join(oleanDir, 'Std.olean.server'), 'root-server');
  writeFileSync(join(oleanDir, 'Std.olean.private'), 'root-private');
  // 仅前缀相同但不是同一模块的目录不能被打进来。
  mkdirSync(join(oleanDir, 'StdX'), { recursive: true });
  writeFileSync(join(oleanDir, 'StdX', 'D.olean'), 'D-olean');
  writeFileSync(join(oleanDir, 'StdX', 'D.ir'), 'D-ir');
  writeFileSync(join(oleanDir, 'StdX.olean'), 'X-olean');
  writeFileSync(join(oleanDir, 'StdX.ir'), 'X-ir');
  writeFileSync(join(oleanDir, 'Init', 'C.olean'), 'C-olean');
  writeFileSync(join(oleanDir, 'Init', 'C.ir'), 'C-ir');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
});

import { buildOnDemandIndex, parseLeanImports } from './package-wasm32-ondemand.mjs';

const runWithSrc = (srcDir, extraArgs = []) =>
  execFileSync(
    process.execPath,
    [
      script,
      `--oleans=${oleanDir}`,
      '--prefix=Std',
      '--name=lean-std',
      `--out=${outDir}`,
      '--chunk-bytes=16',
      `--src=${srcDir}`,
      ...extraArgs,
    ],
    { cwd: process.cwd(), stdio: 'pipe' },
  );

describe('package-runtime-extension', () => {
  it('只打包指定前缀，并写出可切片的 chunks 与 index', () => {
    run();

    const index = JSON.parse(readFileSync(join(outDir, 'lean-std.index.json'), 'utf8'));
    expect(index.schemaVersion).toBe(1);
    expect(index.root).toBe('/lean/lib/lean');
    expect(index.modules).toBe(3);
    expect(index.files.map((file) => file.path)).toEqual([
      'Std.ir',
      'Std.ir.sig',
      'Std.olean',
      'Std.olean.private',
      'Std.olean.server',
      'Std/A.ir',
      'Std/A.olean',
      'Std/B.ir',
      'Std/B.olean',
      'Std/B.olean.private',
      'Std/B.olean.server',
    ]);
    expect(index.chunks.length).toBeGreaterThan(1);

    const pack = Buffer.concat(
      index.chunks.map((chunk) => zstdDecompressSync(readFileSync(join(outDir, chunk.path)))),
    );
    expect(pack.length).toBe(index.totalBytes);
    for (const file of index.files) {
      const actual = pack.subarray(file.offset, file.offset + file.bytes).toString();
      const expected = readFileSync(join(oleanDir, file.path)).toString();
      expect(actual).toBe(expected);
    }

    const sums = readFileSync(join(outDir, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sums).toHaveLength(index.chunks.length + 1);
    const indexHash = createHash('sha256')
      .update(readFileSync(join(outDir, 'lean-std.index.json')))
      .digest('hex');
    expect(sums[0]).toBe(`${indexHash}  lean-std.index.json`);
  });

  it('传入 --src 时生成符合 schema=1 的按需依赖索引并写入 SHA256SUMS', () => {
    const srcDir = join(work, 'src');
    mkdirSync(join(srcDir, 'Std'), { recursive: true });
    writeFileSync(
      join(srcDir, 'Std.lean'),
      ['/- outer /- nested -/ comment -/', 'import Std.A', 'import Std.B', 'import Init'].join(
        '\n',
      ),
    );
    writeFileSync(join(srcDir, 'Std', 'A.lean'), '-- comment\npublic import Std.B\n');
    writeFileSync(
      join(srcDir, 'Std', 'B.lean'),
      'import Init.Data.Nat\ndef b := 1\nimport Std.A\n',
    );

    runWithSrc(srcDir);

    const packIndex = JSON.parse(readFileSync(join(outDir, 'lean-std.index.json'), 'utf8'));
    const onDemand = JSON.parse(readFileSync(join(outDir, 'lean-std-ondemand-index.json'), 'utf8'));

    expect(onDemand.schema).toBe(1);
    expect(onDemand.mode).toBe('full');
    expect(onDemand.roots).toEqual(['Std']);
    expect(Object.keys(onDemand.modules).sort()).toEqual(['Std', 'Std.A', 'Std.B']);
    expect(onDemand.modules.Std.imports).toEqual(['Std.A', 'Std.B']);
    expect(onDemand.modules['Std.A'].imports).toEqual(['Std.B']);
    // 尾部正文里的 import Std.A 不是头部依赖
    expect(onDemand.modules['Std.B'].imports).toEqual([]);
    expect(onDemand.modules['Std.B'].depth).toBe(0);
    expect(onDemand.modules['Std.A'].depth).toBe(1);
    expect(onDemand.modules.Std.depth).toBe(2);

    // 每个模块映射的 chunk id 必须匹配 ^chunk-\d+$ 且存在于 chunks 中
    const chunkIds = new Set(onDemand.chunks.map((c) => c.id));
    expect(onDemand.chunks.length).toBe(packIndex.chunks.length);
    for (const entry of Object.values(onDemand.modules)) {
      expect(entry.chunk).toMatch(/^chunk-\d{4}$/);
      expect(chunkIds.has(entry.chunk)).toBe(true);
      expect(entry.bytes).toBeGreaterThan(0);
    }

    // 验证 dependsOn 不包含自身且所有依赖 chunk 存在
    for (const chunk of onDemand.chunks) {
      expect(chunk.dependsOn).not.toContain(chunk.id);
      for (const dep of chunk.dependsOn) {
        expect(chunkIds.has(dep)).toBe(true);
      }
    }

    const sums = readFileSync(join(outDir, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sums).toHaveLength(packIndex.chunks.length + 2);
    const onDemandHash = createHash('sha256')
      .update(readFileSync(join(outDir, 'lean-std-ondemand-index.json')))
      .digest('hex');
    expect(sums[sums.length - 1]).toBe(`${onDemandHash}  lean-std-ondemand-index.json`);
  });

  it('parseLeanImports 与 buildOnDemandIndex 正确处理注释、修饰符与自定义前缀', () => {
    const imports = parseLeanImports(
      [
        'module',
        '/- block /- nested -/ -/',
        'import Init -- trailing comment',
        'public import all Aesop.Util',
        'meta import Aesop.Search',
        'import Aesop.Util',
        'def x := 1',
        'import Aesop.IgnoredAfterCode',
      ].join('\n'),
    );
    expect(imports).toEqual(['Init', 'Aesop.Util', 'Aesop.Search']);

    const srcDir = join(work, 'aesop-src');
    mkdirSync(join(srcDir, 'Aesop'), { recursive: true });
    writeFileSync(join(srcDir, 'Aesop.lean'), 'import Aesop.Util\n');
    writeFileSync(join(srcDir, 'Aesop', 'Util.lean'), 'import Batteries\n');
    const idx = buildOnDemandIndex({
      srcDir,
      prefix: 'Aesop',
      modules: ['Aesop.olean', 'Aesop/Util.olean'],
      files: [
        { path: 'Aesop.olean', offset: 0, bytes: 10 },
        { path: 'Aesop.ir', offset: 10, bytes: 5 },
        { path: 'Aesop/Util.olean', offset: 15, bytes: 20 },
        { path: 'Aesop/Util.ir', offset: 35, bytes: 7 },
      ],
      chunks: [
        { path: 'lean-aesop-00.pack.gz.bin', offset: 0, uncompressedBytes: 15 },
        { path: 'lean-aesop-01.pack.gz.bin', offset: 15, uncompressedBytes: 27 },
      ],
      chunkBytes: 15,
    });
    expect(idx.schema).toBe(1);
    expect(idx.modules.Aesop).toMatchObject({
      chunk: 'chunk-0000',
      imports: ['Aesop.Util'],
      bytes: 15,
      depth: 1,
    });
    expect(idx.modules['Aesop.Util']).toMatchObject({
      chunk: 'chunk-0001',
      imports: [],
      bytes: 27,
      depth: 0,
    });
    expect(idx.chunks[0].dependsOn).toEqual(['chunk-0001']);
    expect(idx.chunks[1].dependsOn).toEqual([]);
  });

  it.each(['0', '-16', '1.5', '123abc', 'NaN', '99999999999999999999'])(
    '拒绝非法 --chunk-bytes=%s 并返回非零退出码',
    (badValue) => {
      let error;
      try {
        execFileSync(
          process.execPath,
          [
            script,
            `--oleans=${oleanDir}`,
            '--prefix=Std',
            '--name=lean-std',
            `--out=${outDir}`,
            `--chunk-bytes=${badValue}`,
          ],
          { cwd: process.cwd(), stdio: 'pipe' },
        );
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeTruthy();
      expect(error.status).not.toBe(0);
      expect(String(error.stderr ?? error.message ?? '')).toContain('--chunk-bytes');
    },
  );

  it('拒绝包含路径穿越的 --name（如 ../escaped），且 SHA256SUMS 不会漏掉以 .. 开头的目录内 ondemand 文件', () => {
    const src = join(work, 'src');
    mkdirSync(join(src, 'Std'), { recursive: true });
    writeFileSync(join(src, 'Std.lean'), 'import Std.A\nimport Std.B\n');
    writeFileSync(join(src, 'Std', 'A.lean'), 'import Std.B\n');
    writeFileSync(join(src, 'Std', 'B.lean'), 'def b := 1\n');

    const bad = spawnSync(
      process.execPath,
      [script, `--oleans=${oleanDir}`, `--out=${outDir}`, '--prefix=Std', '--name=../escaped'],
      { encoding: 'utf8' },
    );
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toMatch(/无效的 --name/);

    const dotFile = join(outDir, '..ondemand-index.json');
    const ok = spawnSync(
      process.execPath,
      [
        script,
        `--oleans=${oleanDir}`,
        `--out=${outDir}`,
        `--src=${src}`,
        '--prefix=Std',
        '--name=lean-std',
        `--ondemand-out=${dotFile}`,
      ],
      { encoding: 'utf8' },
    );
    expect(ok.status).toBe(0);
    const sums = readFileSync(join(outDir, 'SHA256SUMS'), 'utf8');
    expect(sums).toContain('  ..ondemand-index.json');
  });
});
