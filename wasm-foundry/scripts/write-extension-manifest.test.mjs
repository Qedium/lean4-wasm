import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateManifest } from './verify-manifest.mjs';

const foundryRoot = resolve(import.meta.dirname, '..');
const script = resolve(foundryRoot, 'scripts/write-extension-manifest.mjs');
const baseManifestPath = resolve(foundryRoot, 'config/lean4-runtime.json');

let work;
let manifestFile;

const makeExtDir = (name, prefix, { withOnDemand = false } = {}) => {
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

    execFileSync(
      process.execPath,
      [script, `--manifest=${manifestFile}`, `--std=${stdDir}`, `--batteries=${batDir}`],
      { cwd: foundryRoot, stdio: 'pipe' },
    );

    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(manifest.extensions.map((ext) => ext.id)).toEqual(['std', 'batteries']);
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

    execFileSync(
      process.execPath,
      [
        script,
        `--manifest=${manifestFile}`,
        `--std=${stdDir}`,
        `--batteries=${batDir}`,
        `--init-real=${initRealDir}`,
        `--teaching-tactics=${teachDir}`,
        `--aesop=${aesopDir}`,
        `--plausible=${plausibleDir}`,
      ],
      { cwd: foundryRoot, stdio: 'pipe' },
    );

    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    expect(manifest.extensions.map((ext) => ext.id)).toEqual([
      'std',
      'batteries',
      'init-real',
      'teaching-tactics',
      'aesop',
      'plausible',
    ]);

    const byId = new Map(manifest.extensions.map((ext) => [ext.id, ext]));
    const expectations = [
      ['init-real', 'InitReal', [], 'lean-init-real-ondemand-index.json'],
      ['teaching-tactics', 'TeachTactics', [], 'lean-teaching-tactics-ondemand-index.json'],
      ['aesop', 'Aesop', ['std', 'batteries'], 'lean-aesop-ondemand-index.json'],
      ['plausible', 'Plausible', ['std', 'batteries'], 'lean-plausible-ondemand-index.json'],
    ];

    for (const [id, prefix, requires, depName] of expectations) {
      const ext = byId.get(id);
      expect(ext.prefix).toBe(prefix);
      expect(ext.requires).toEqual(requires);
      expect(ext.mode).toBe('on-demand');
      expect(ext.depIndexAsset?.name).toBe(depName);
      expect(ext.depIndexAsset?.contentType).toBe('application/json');
      // depIndexAsset 不能重复出现在 assets 中
      expect(ext.assets.some((asset) => asset.name === depName)).toBe(false);
    }

    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: foundryRoot });
    expect(errors).toEqual([]);
  });
});
