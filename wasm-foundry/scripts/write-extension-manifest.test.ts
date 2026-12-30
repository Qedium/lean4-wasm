import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateManifest } from './verify-manifest.ts';
import { writeExtensionManifest } from './write-extension-manifest.ts';

const foundryRoot = resolve(import.meta.dirname, '..');
const script = resolve(foundryRoot, 'scripts/write-extension-manifest.ts');
const baseManifestPath = resolve(foundryRoot, 'config/lean4-runtime.json');

const cleanEnv = () => {
  const env = { ...process.env };
  delete env.GITHUB_REF;
  return env;
};

let work = '';
let manifestFile = '';

const makeExtDir = (
  name: string,
  prefix: string,
  { withOnDemand = false }: { withOnDemand?: boolean } = {},
) => {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${prefix}.index.json`),
    JSON.stringify({ schemaVersion: 1, root: '/lean/lib/lean', modules: 1, chunks: [], files: [] }),
  );
  writeFileSync(join(dir, `${prefix}-00.pack.gz.bin`), Buffer.from(`pack-${name}`));
  if (withOnDemand) {
    writeFileSync(
      join(dir, `${prefix}-ondemand-index.json`),
      JSON.stringify({ schema: 1, modules: {}, chunks: [] }),
    );
  }
  return dir;
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'lean-write-ext-manifest-'));
  manifestFile = join(work, 'lean4-runtime.json');
  writeFileSync(manifestFile, readFileSync(baseManifestPath, 'utf8'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
});

describe('write-extension-manifest', () => {
  it('保持 --std + --batteries 调用向后兼容', async () => {
    const stdDir = makeExtDir('std', 'lean-std');
    const batDir = makeExtDir('batteries', 'lean-batteries');

    writeExtensionManifest(
      [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
      cleanEnv(),
    );

    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(manifest.extensions.map((ext: { id: string }) => ext.id)).toEqual(['std', 'batteries']);
    expect(manifest.extensions[0].mode).toBeUndefined();
    expect(manifest.extensions[0].depIndexAsset).toBeUndefined();
    expect(manifest.extensions[1].requires).toEqual(['std']);

    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: foundryRoot });
    expect(errors).toEqual([]);
  });

  it('支持可选 --init-real / --teaching-tactics / --aesop / --plausible 并写入 mode 与 depIndexAsset', async () => {
    const stdDir = makeExtDir('std', 'lean-std');
    const batDir = makeExtDir('batteries', 'lean-batteries');
    const initRealDir = makeExtDir('init-real', 'lean-init-real', { withOnDemand: true });
    const teachDir = makeExtDir('teaching-tactics', 'lean-teaching-tactics', {
      withOnDemand: true,
    });
    const aesopDir = makeExtDir('aesop', 'lean-aesop', { withOnDemand: true });
    const plausibleDir = makeExtDir('plausible', 'lean-plausible', { withOnDemand: true });

    writeExtensionManifest(
      [
        `--manifest=${manifestFile}`,
        `--std=${stdDir}`,
        `--batteries=${batDir}`,
        `--init-real=${initRealDir}`,
        `--teaching-tactics=${teachDir}`,
        `--aesop=${aesopDir}`,
        `--plausible=${plausibleDir}`,
      ],
      cleanEnv(),
    );

    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(manifest.extensions.map((ext: { id: string }) => ext.id)).toEqual([
      'std',
      'batteries',
      'init-real',
      'teaching-tactics',
      'aesop',
      'plausible',
    ]);

    interface ExtEntry {
      id: string;
      prefix?: string;
      requires?: string[];
      mode?: string;
      depIndexAsset?: { name: string; contentType: string };
      assets: Array<{ name: string }>;
    }
    const byId = new Map<string, ExtEntry>(
      (manifest.extensions as ExtEntry[]).map((ext) => [ext.id, ext]),
    );
    const expectations: Array<[string, string, string[], string]> = [
      ['init-real', 'InitReal', [], 'lean-init-real-ondemand-index.json'],
      ['teaching-tactics', 'TeachTactics', [], 'lean-teaching-tactics-ondemand-index.json'],
      ['aesop', 'Aesop', ['std', 'batteries'], 'lean-aesop-ondemand-index.json'],
      ['plausible', 'Plausible', ['std', 'batteries'], 'lean-plausible-ondemand-index.json'],
    ];

    for (const [id, prefix, requires, depName] of expectations) {
      const ext = byId.get(id);
      expect(ext).toBeDefined();
      if (!ext) continue;
      expect(ext.prefix).toBe(prefix);
      expect(ext.requires).toEqual(requires);
      expect(ext.mode).toBe('on-demand');
      expect(ext.depIndexAsset?.name).toBe(depName);
      expect(ext.depIndexAsset?.contentType).toBe('application/json');
      expect(ext.assets.some((asset) => asset.name === depName)).toBe(false);
    }

    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: foundryRoot });
    expect(errors).toEqual([]);
  });

  it('校验 index.chunks 存在且字节数与 SHA-256 匹配', () => {
    const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
    const makeCheckedExt = (
      name: string,
      prefix: string,
      chunkBuf: Buffer | null,
      chunkMeta: { path: string; bytes: number; sha256: string },
    ) => {
      const dir = join(work, name);
      mkdirSync(dir, { recursive: true });
      const chunkFile = `${prefix}-00.pack.gz.bin`;
      if (chunkBuf !== null) {
        writeFileSync(join(dir, chunkFile), chunkBuf);
      }
      writeFileSync(
        join(dir, `${prefix}.index.json`),
        JSON.stringify({
          schemaVersion: 1,
          root: '/lean/lib/lean',
          modules: 1,
          chunks: [chunkMeta],
          files: [],
        }),
      );
      return dir;
    };

    const runExpectFail = (stdDir: string, batDir: string, expectedText: string) => {
      expect(() =>
        writeExtensionManifest(
          [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
          cleanEnv(),
        ),
      ).toThrow(expectedText);
    };

    const validStdBytes = Buffer.from('valid-std-chunk');
    const validBatBytes = Buffer.from('valid-bat-chunk');
    const validStd = makeCheckedExt('valid-std', 'lean-std', validStdBytes, {
      path: 'lean-std-00.pack.gz.bin',
      bytes: validStdBytes.length,
      sha256: sha256(validStdBytes),
    });
    const validBat = makeCheckedExt('valid-bat', 'lean-batteries', validBatBytes, {
      path: 'lean-batteries-00.pack.gz.bin',
      bytes: validBatBytes.length,
      sha256: sha256(validBatBytes),
    });

    writeExtensionManifest(
      [`--manifest=${manifestFile}`, `--std=${validStd}`, `--batteries=${validBat}`],
      cleanEnv(),
    );
    expect(JSON.parse(readFileSync(manifestFile, 'utf8')).extensions).toHaveLength(2);

    const missingChunkStd = makeCheckedExt('missing-std', 'lean-std', null, {
      path: 'lean-std-00.pack.gz.bin',
      bytes: 10,
      sha256: '0'.repeat(64),
    });
    runExpectFail(missingChunkStd, validBat, '不存在');

    const badBytesStd = makeCheckedExt('bad-bytes-std', 'lean-std', validStdBytes, {
      path: 'lean-std-00.pack.gz.bin',
      bytes: validStdBytes.length + 1,
      sha256: sha256(validStdBytes),
    });
    runExpectFail(badBytesStd, validBat, '字节数不匹配');

    const badShaStd = makeCheckedExt('bad-sha-std', 'lean-std', validStdBytes, {
      path: 'lean-std-00.pack.gz.bin',
      bytes: validStdBytes.length,
      sha256: 'f'.repeat(64),
    });
    runExpectFail(badShaStd, validBat, 'SHA-256 不匹配');

    writeFileSync(
      join(validStd, 'extra.index.json'),
      JSON.stringify({ schemaVersion: 1, chunks: [] }),
    );
    runExpectFail(validStd, validBat, '多个 .index.json');
  });

  it('拒绝同一目录存在多个 *-ondemand-index.json', () => {
    const stdDir = makeExtDir('std', 'lean-std', { withOnDemand: true });
    writeFileSync(
      join(stdDir, 'extra-ondemand-index.json'),
      JSON.stringify({ schema: 1, modules: {}, chunks: [] }),
    );
    const batDir = makeExtDir('batteries', 'lean-batteries');

    expect(() =>
      writeExtensionManifest(
        [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
        cleanEnv(),
      ),
    ).toThrow(/多个 \*-ondemand-index\.json/);
  });

  it('支持通过 --ref 与 GITHUB_REF 路由 main / exp/* staging，并拒绝非受信 ref', () => {
    const stdDir = makeExtDir('std', 'lean-std');
    const batDir = makeExtDir('batteries', 'lean-batteries');
    const env = cleanEnv();

    writeExtensionManifest(
      [
        `--manifest=${manifestFile}`,
        `--std=${stdDir}`,
        `--batteries=${batDir}`,
        '--ref=refs/heads/main',
      ],
      env,
    );
    const prod = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(prod.mirror.prefix).toMatch(/^wasm-lean4\//);

    writeExtensionManifest(
      [
        `--manifest=${manifestFile}`,
        `--std=${stdDir}`,
        `--batteries=${batDir}`,
        '--ref=refs/heads/exp/ext-102',
      ],
      env,
    );
    const staged = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(staged.mirror.prefix).toMatch(/^wasm-lean4-staging\/exp-ext-102\//);
    expect(staged.extensions[0].assets[0].key).toMatch(/^wasm-lean4-staging\/exp-ext-102\//);

    writeExtensionManifest(
      [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
      { ...env, GITHUB_REF: 'refs/heads/exp/env-ext-102' },
    );
    const envStaged = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(envStaged.mirror.prefix).toMatch(/^wasm-lean4-staging\/exp-env-ext-102\//);

    expect(() =>
      writeExtensionManifest(
        [
          `--manifest=${manifestFile}`,
          `--std=${stdDir}`,
          `--batteries=${batDir}`,
          '--ref=refs/heads/feature/untrusted',
        ],
        env,
      ),
    ).toThrow(/refs\/heads\/main/);
  });

  it('已有 staging manifest 且省略或传空白 --ref / GITHUB_REF 时 fail-closed 拒绝静默升 production', () => {
    const stdDir = makeExtDir('std', 'lean-std');
    const batDir = makeExtDir('batteries', 'lean-batteries');
    const noRefEnv = cleanEnv();

    writeExtensionManifest(
      [
        `--manifest=${manifestFile}`,
        `--std=${stdDir}`,
        `--batteries=${batDir}`,
        '--ref=refs/heads/exp/ext-103',
      ],
      noRefEnv,
    );
    const beforeRaw = readFileSync(manifestFile, 'utf8');

    for (const extraArgs of [[], ['--ref='], ['--ref=   ']]) {
      expect(() =>
        writeExtensionManifest(
          [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`, ...extraArgs],
          noRefEnv,
        ),
      ).toThrow(/wasm-lean4-staging/);
      expect(readFileSync(manifestFile, 'utf8')).toBe(beforeRaw);
    }

    const extOnlyStaging = JSON.parse(beforeRaw);
    extOnlyStaging.mirror.prefix = 'wasm-lean4/4.36.0-z00000000';
    for (const asset of extOnlyStaging.assets) {
      asset.key = asset.key.replace(/^wasm-lean4-staging\/[^/]+\//, 'wasm-lean4/');
    }
    writeFileSync(manifestFile, `${JSON.stringify(extOnlyStaging, null, 2)}\n`);
    expect(() =>
      writeExtensionManifest(
        [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
        noRefEnv,
      ),
    ).toThrow(/wasm-lean4-staging/);
  });

  it('CLI 直接通过 node 执行正常写入 extensions', () => {
    const stdDir = makeExtDir('std', 'lean-std');
    const batDir = makeExtDir('batteries', 'lean-batteries');
    execFileSync(
      process.execPath,
      [script, `--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
      { cwd: foundryRoot, stdio: 'pipe', env: cleanEnv() },
    );
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(manifest.extensions.map((ext: { id: string }) => ext.id)).toEqual(['std', 'batteries']);
  });

  it('允许目录内 .. 前缀合法 chunk 文件名，但严格拒绝 .. 与 ../ 越界路径', () => {
    const stdDir = makeExtDir('std', 'lean-std');
    const batDir = makeExtDir('batteries', 'lean-batteries');
    const chunkBuf = Buffer.from('dotdot-chunk-payload');
    const chunkSha = createHash('sha256').update(chunkBuf).digest('hex');
    const dotChunkName = '..foo.bin';
    writeFileSync(join(stdDir, dotChunkName), chunkBuf);
    const stdIndexPath = join(stdDir, 'lean-std.index.json');
    const stdIndex = JSON.parse(readFileSync(stdIndexPath, 'utf8'));
    stdIndex.chunks = [{ path: dotChunkName, bytes: chunkBuf.length, sha256: chunkSha }];
    writeFileSync(stdIndexPath, `${JSON.stringify(stdIndex, null, 2)}\n`);

    writeExtensionManifest(
      [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
      cleanEnv(),
    );
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(manifest.extensions.map((ext: { id: string }) => ext.id)).toEqual(['std', 'batteries']);

    for (const escapedPath of ['..', '../escape.bin']) {
      stdIndex.chunks = [{ path: escapedPath, bytes: chunkBuf.length, sha256: chunkSha }];
      writeFileSync(stdIndexPath, `${JSON.stringify(stdIndex, null, 2)}\n`);
      expect(() =>
        writeExtensionManifest(
          [`--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
          cleanEnv(),
        ),
      ).toThrow(/chunk 路径越界/);
    }
  });
});
