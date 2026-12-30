import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeRuntimeCacheKey } from './lib/cache-key.ts';
import {
  MAX_COMPRESSED_BYTES,
  resolveLocalAssetPath,
  validateAssetEntry,
  validateExtensionList,
  validateManifest,
} from './verify-manifest.ts';

const tempDirs: string[] = [];
const makeTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verify-manifest-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const root = resolve(import.meta.dirname, '..');
const sha = (char: string) => char.repeat(64);

const baseAsset = (overrides: Record<string, unknown> = {}) => ({
  name: 'lean.mjs',
  key: 'wasm-lean4/4.36.0/lean.mjs',
  source: 'lean.mjs',
  bytes: 123,
  sha256: sha('a'),
  contentType: 'text/javascript',
  ...overrides,
});

type ManifestAssets = Parameters<typeof computeRuntimeCacheKey>[1];
type ManifestExtensions = NonNullable<Parameters<typeof computeRuntimeCacheKey>[2]>;

const makeWasm32 = (
  overrides: Record<string, unknown> & {
    assets?: ManifestAssets;
    extensions?: ManifestExtensions;
  } = {},
) => {
  const assets = overrides.assets ?? [baseAsset()];
  const extensions = overrides.extensions;
  const manifest = {
    schemaVersion: 1,
    arch: 'wasm32',
    leanVersion: '4.36.0',
    cacheKey: computeRuntimeCacheKey('wasm32', assets, extensions ?? []),
    runtime: 'Lean 4.36.0 Init',
    primary: { label: 'Pages', baseUrl: '/cdn/' },
    fallback: { label: 'GitHub release', baseUrl: 'https://example.com/release/' },
    mirror: {
      label: 'ModelScope',
      baseUrl: 'https://modelscope.cn/datasets/x/y/resolve/master/',
      prefix: 'wasm-lean4/4.36.0',
    },
    assets,
    ...overrides,
  };
  return manifest;
};

describe('verify-manifest', () => {
  it('仓库内两份正式清单通过校验', async () => {
    for (const [file, arch] of [
      ['config/lean4-runtime.json', 'wasm32'],
      ['config/lean4-wasm64-runtime.json', 'wasm64'],
    ] as const) {
      const manifest = JSON.parse(await readFile(resolve(root, file), 'utf8'));
      const errors = await validateManifest(manifest, { arch, rootDir: root });
      expect(errors).toEqual([]);
    }
  });

  it('拒绝 cacheKey 与资产不一致', async () => {
    const manifest = makeWasm32({ cacheKey: 'z00000000' });
    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: root });
    expect(errors.some((error) => error.includes('cacheKey'))).toBe(true);
  });

  it('兼容权威源仅基于顶层 assets 计算的 cacheKey', async () => {
    const assets = [baseAsset()];
    const extensions = [
      {
        id: 'ext',
        label: 'Ext',
        prefix: 'wasm-lean4/4.36.0/ext',
        requires: [],
        assets: [
          {
            name: 'ext.index.json',
            key: 'wasm-lean4/4.36.0/ext/ext.index.json',
            bytes: 10,
            sha256: sha('b'),
            contentType: 'application/json',
          },
        ],
      },
    ];
    const manifest = makeWasm32({
      assets,
      extensions,
      cacheKey: computeRuntimeCacheKey('wasm32', assets, []),
    });
    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: root });
    expect(errors).toEqual([]);
  });

  it('拒绝超过 25 MiB 压缩后上限的资产', async () => {
    const huge = baseAsset({ bytes: MAX_COMPRESSED_BYTES + 1 });
    const manifest = makeWasm32({ assets: [huge] });
    const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: root });
    expect(errors.some((error) => error.includes('25 MiB'))).toBe(true);
  });

  it('校验 extension.mode、depIndexAsset 与 25 MiB 上限', () => {
    const errors: string[] = [];
    const record = (message: string) => errors.push(message);
    const keys = new Set(['wasm-lean4/4.36.0/lean.mjs']);
    const dep = {
      name: 'mathlib-ondemand-index.json.zst',
      key: 'wasm-lean4/4.36.0/extensions/mathlib-ondemand-index.json.zst',
      bytes: 10,
      sha256: sha('b'),
      contentType: 'application/octet-stream',
      encoding: 'zstd',
      uncompressedBytes: 20,
      uncompressedSha256: sha('c'),
    };
    validateExtensionList(
      [
        {
          id: 'mathlib-full',
          label: 'Mathlib',
          requires: [],
          mode: 'on-demand',
          depIndexAsset: dep,
          assets: [
            {
              name: 'lean-mathlib-full-64.index.json',
              key: 'wasm-lean4/4.36.0/extensions/lean-mathlib-full-64.index.json',
              bytes: 10,
              sha256: sha('d'),
              contentType: 'application/json',
            },
          ],
        },
      ],
      [...keys],
      record,
      { requirePrefix: false, prefixMustStartWithWasm: true },
    );
    expect(errors).toEqual([]);

    const badErrors: string[] = [];
    const badRecord = (message: string) => badErrors.push(message);
    validateExtensionList(
      [
        {
          id: 'mathlib-full',
          label: 'Mathlib',
          requires: [],
          mode: 'invalid',
          depIndexAsset: { ...dep, key: 'bad', sha256: 'nope' },
          assets: [
            {
              name: 'lean-mathlib-full-64.index.json',
              key: 'wasm-lean4/4.36.0/extensions/lean-mathlib-full-64.index.json',
              bytes: MAX_COMPRESSED_BYTES + 1,
              sha256: sha('d'),
              contentType: 'application/json',
            },
          ],
        },
      ],
      [],
      badRecord,
      { requirePrefix: false, prefixMustStartWithWasm: true },
    );
    expect(badErrors.some((error) => error.includes('.mode'))).toBe(true);
    expect(badErrors.some((error) => error.includes('depIndexAsset'))).toBe(true);
    expect(badErrors.some((error) => error.includes('25 MiB'))).toBe(true);
  });

  it('on-demand 扩展缺少 depIndexAsset 时失败', () => {
    const errors: string[] = [];
    validateExtensionList(
      [
        {
          id: 'mathlib-full',
          label: 'Mathlib',
          requires: [],
          mode: 'on-demand',
          assets: [
            {
              name: 'lean-mathlib-full-64.index.json',
              key: 'wasm-lean4/4.36.0/extensions/lean-mathlib-full-64.index.json',
              bytes: 10,
              sha256: sha('d'),
              contentType: 'application/json',
            },
          ],
        },
      ],
      [],
      (message) => errors.push(message),
      { requirePrefix: false, prefixMustStartWithWasm: true },
    );
    expect(errors.some((error) => error.includes('depIndexAsset'))).toBe(true);
  });

  it('validateAssetEntry 拒绝重复 key 与非法编码', () => {
    const errors: string[] = [];
    const keys = new Set(['wasm-lean4/4.36.0/lean.mjs']);
    validateAssetEntry(baseAsset(), 'assets[0]', (message) => errors.push(message), { keys });
    expect(errors.some((error) => error.includes('key 重复'))).toBe(true);

    const encodingErrors: string[] = [];
    validateAssetEntry(
      baseAsset({ key: 'wasm-lean4/4.36.0/other', encoding: 'brotli' }),
      'assets[1]',
      (message) => encodingErrors.push(message),
      { keys: new Set() },
    );
    expect(encodingErrors.some((error) => error.includes('encoding'))).toBe(true);
  });

  it.each([
    '../../escape.bin',
    '/etc/passwd',
    'sub/file.wasm',
    'sub\\file.wasm',
    '..',
    '.',
    'bad\0.wasm',
    'bad\n.wasm',
    ' lean.wasm',
    'lean.wasm ',
  ])('拒绝非法或包含遍历段的 asset.name: %j', async (badName) => {
    const topManifest = makeWasm32({ assets: [baseAsset({ name: badName })] });
    const topErrors = await validateManifest(topManifest, { arch: 'wasm32', rootDir: root });
    expect(topErrors.some((error) => error.includes('.name'))).toBe(true);

    const extErrors: string[] = [];
    validateExtensionList(
      [
        {
          id: 'ext',
          label: 'Ext',
          prefix: 'wasm-lean4/4.36.0/ext',
          requires: [],
          assets: [
            {
              name: badName,
              key: 'wasm-lean4/4.36.0/ext/bad.bin',
              bytes: 10,
              sha256: sha('b'),
              contentType: 'application/octet-stream',
            },
            {
              name: 'ext.index.json',
              key: 'wasm-lean4/4.36.0/ext/ext.index.json',
              bytes: 10,
              sha256: sha('c'),
              contentType: 'application/json',
            },
          ],
          depIndexAsset: {
            name: badName,
            key: 'wasm-lean4/4.36.0/ext/dep.index.json',
            bytes: 10,
            sha256: sha('d'),
            contentType: 'application/json',
          },
        },
      ],
      [],
      (message) => extErrors.push(message),
    );
    expect(extErrors.some((error) => error.includes('extensions[0].assets[0].name'))).toBe(true);
    expect(extErrors.some((error) => error.includes('extensions[0].depIndexAsset.name'))).toBe(
      true,
    );
  });

  it('允许合法单段 asset.name', () => {
    for (const validName of ['lean.wasm', 'olean-chunk-0.tar.zst', 'ext.index.json']) {
      const errors: string[] = [];
      validateAssetEntry(
        baseAsset({ name: validName, key: `wasm-lean4/4.36.0/${validName}` }),
        'assets[0]',
        (message) => errors.push(message),
      );
      expect(errors).toEqual([]);
    }
  });
});

describe('resolveLocalAssetPath', () => {
  it('允许 rootDir 内的规范化相对路径', () => {
    const errors: string[] = [];
    const resolved = resolveLocalAssetPath(
      root,
      'scripts/assets/runner-worker.js',
      'assets[0]',
      (message) => errors.push(message),
    );
    expect(errors).toEqual([]);
    expect(resolved).toBe(resolve(root, 'scripts/assets/runner-worker.js'));
  });

  it.each([
    '../escape.js',
    'scripts/../../escape.js',
    '..\\..\\escape.js',
    '/etc/passwd',
    '\\etc\\passwd',
    'C:\\Windows\\win.ini',
    'C:/Windows/win.ini',
    'C:relative.js',
    './scripts/assets/runner-worker.js',
    'scripts//assets/runner-worker.js',
  ])('拒绝越界、绝对或非法段路径: %s', (badLocal) => {
    const errors: string[] = [];
    const resolved = resolveLocalAssetPath(root, badLocal, 'assets[0]', (message) =>
      errors.push(message),
    );
    expect(resolved).toBeNull();
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('validateManifest local 资产安全与 fail-closed 校验', () => {
  const makeLocalManifest = (
    local: string,
    overrides: { content?: Buffer; bytes?: number; sha256?: string } = {},
  ) => {
    const content = overrides.content ?? Buffer.from('console.log("ok");\n');
    const bytes = overrides.bytes ?? content.length;
    const sha256 = overrides.sha256 ?? createHash('sha256').update(content).digest('hex');
    const asset = baseAsset({
      name: 'runner-worker.js',
      key: 'wasm-lean4/4.36.0/runner-worker.js',
      local,
      bytes,
      sha256,
    });
    return { manifest: makeWasm32({ assets: [asset] }), content };
  };

  it('校验 rootDir 内存在的 local 文件并拦截字节数或 SHA-256 漂移', async () => {
    const dir = await makeTempDir();
    const assetDir = join(dir, 'scripts', 'assets');
    await mkdir(assetDir, { recursive: true });
    const { manifest, content } = makeLocalManifest('scripts/assets/runner-worker.js');
    await writeFile(join(assetDir, 'runner-worker.js'), content);

    expect(await validateManifest(manifest, { arch: 'wasm32', rootDir: dir })).toEqual([]);

    const { manifest: badBytes } = makeLocalManifest('scripts/assets/runner-worker.js', {
      content,
      bytes: content.length + 1,
    });
    const bytesErrors = await validateManifest(badBytes, { arch: 'wasm32', rootDir: dir });
    expect(bytesErrors.some((error) => error.includes('字节'))).toBe(true);

    const { manifest: badSha } = makeLocalManifest('scripts/assets/runner-worker.js', {
      content,
      sha256: sha('f'),
    });
    const shaErrors = await validateManifest(badSha, { arch: 'wasm32', rootDir: dir });
    expect(shaErrors.some((error) => error.includes('SHA-256'))).toBe(true);
  });

  it('拒绝 asset.local 通过 .. 或绝对路径逃逸 rootDir', async () => {
    const dir = await makeTempDir();
    for (const badLocal of [
      '../outside.js',
      'scripts/../../outside.js',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
    ]) {
      const { manifest } = makeLocalManifest(badLocal);
      const errors = await validateManifest(manifest, { arch: 'wasm32', rootDir: dir });
      expect(errors.length).toBeGreaterThan(0);
    }
  });

  it('local 文件缺失（ENOENT）时默认 fail-closed，仅在显式 allowMissingLocal 时跳过', async () => {
    const dir = await makeTempDir();
    const { manifest } = makeLocalManifest('scripts/assets/missing.js');

    const defaultErrors = await validateManifest(manifest, { arch: 'wasm32', rootDir: dir });
    expect(defaultErrors.some((error) => error.includes('ENOENT'))).toBe(true);

    const skippedErrors = await validateManifest(manifest, {
      arch: 'wasm32',
      rootDir: dir,
      allowMissingLocal: true,
    });
    expect(skippedErrors).toEqual([]);
  });

  it('即使启用 allowMissingLocal，非 ENOENT 读取失败（如 EISDIR）仍 fail-closed', async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, 'scripts', 'assets'), { recursive: true });
    const { manifest } = makeLocalManifest('scripts/assets');

    const errors = await validateManifest(manifest, {
      arch: 'wasm32',
      rootDir: dir,
      allowMissingLocal: true,
    });
    expect(errors.some((error) => error.includes('读取本地文件失败'))).toBe(true);
  });
});
