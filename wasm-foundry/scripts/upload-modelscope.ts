#!/usr/bin/env node
/**
 * 把 Lean 运行时资产上传到魔搭（ModelScope）公开仓库，作为国内镜像源。
 *
 * 用法：
 *   MODELSCOPE_TOKEN=xxx MODELSCOPE_REPO=user/lean4-assets \
 *     node scripts/upload-modelscope.ts
 *
 *   --repo=<ns/name>      覆盖 MODELSCOPE_REPO
 *   --type=dataset|model  仓库类型，默认 dataset
 *   --root=<dir>          仓库内目录，默认用 manifest.mirror.prefix，否则用 cacheKey
 *   --dry-run             只校验本地文件并打印目标 URL
 *   --verify-only         跳过上传，只校验远端 Range/CORS
 *   --strict-cors         新上传 LFS 对象尚未切到 OSS CDN（主站缺 CORS）时也强制失败
 *   --prune               上传前删掉仓库根目录下旧版本目录（如 14ea5ec/）
 *   --metadata            同步数据集卡片、LICENSE、.gitattributes 与 SHA256SUMS
 *   --keep                保留下载的临时仓库目录
 *
 * 仓库需先在 modelscope.cn 创建为公开仓库；token 在「个人中心 → 访问令牌」生成。
 */
import { execFileSync, type ExecFileSyncOptionsWithBufferEncoding } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAssetsEnv } from './lib/assets-env.ts';
import { CliError, parseFlagMap } from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import {
  buildModelScopeCredentialHelper,
  ensureLfsGitattributes,
  isModelScopeOriginHost,
  sha256Hex,
  withExponentialBackoff,
} from './lib/publish-primitives.ts';
import {
  classifyExistingReleaseFile,
  immutableReleasePrefix,
  isStagingReleasePath,
  normalizeReleasePath,
  orderAssetsPointerLast,
  releaseRelativePath,
  resolveModelScopeRepoForRoute,
  selectPrunableReleaseDirs,
  resolveReleaseRoute,
  type ReleaseRoute,
} from './lib/release-paths.ts';

interface ModelScopeAssetEntry {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly ranged?: boolean;
  readonly uncompressedBytes?: number;
}

interface ModelScopeExtensionEntry {
  readonly assets: readonly ModelScopeAssetEntry[];
  readonly depIndexAsset?: ModelScopeAssetEntry;
}

interface ModelScopeManifestData {
  readonly leanVersion?: string;
  readonly runtime?: string;
  readonly cacheKey?: string;
  readonly assets: readonly ModelScopeAssetEntry[];
  readonly extensions?: readonly ModelScopeExtensionEntry[];
}

interface TaggedError extends Error {
  code: string;
  host?: string;
}

interface RangeProbe {
  readonly label: 'head' | 'tail';
  readonly start: number;
  readonly end: number;
  readonly length: number;
}

interface VerifyRemoteAssetOptions {
  readonly url?: string;
  readonly fetchImpl?: typeof fetch;
  readonly expectedHead?: Uint8Array;
  readonly expectedTail?: Uint8Array;
  readonly origin?: string;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// 本地凭证文件放在仓库外，避免把 token 写进 git；已存在的环境变量优先。
loadAssetsEnv();

const manifest = JSON.parse(
  readFileSync(join(root, 'config/lean4-runtime.json'), 'utf8'),
) as ModelScopeManifestData;
const leanVersion =
  manifest.leanVersion ??
  manifest.runtime?.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ??
  'unknown';

export const hasRemoteBranchHead = (remoteHeads: unknown, branch: string): boolean => {
  if (typeof remoteHeads !== 'string' || !remoteHeads.trim() || !branch) return false;
  const targetRef = `refs/heads/${branch}`;
  for (const rawLine of remoteHeads.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts[1] === targetRef) return true;
  }
  return false;
};

export const buildModelScopeCloneArgs = ({
  credentialHelper,
  repoUrl,
  work,
  repoBranch,
  hasTargetBranch,
}: {
  readonly credentialHelper: string;
  readonly repoUrl: string;
  readonly work: string;
  readonly repoBranch?: string;
  readonly hasTargetBranch: boolean;
}): string[] => [
  '-c',
  'credential.helper=',
  '-c',
  `credential.helper=${credentialHelper}`,
  'clone',
  '--depth',
  '1',
  ...(hasTargetBranch && repoBranch ? ['--branch', repoBranch] : []),
  repoUrl,
  work,
];

export const parseCliArgs = parseFlagMap;

const PROD_MODELSCOPE_REPO_LOWER = 'hqzmsu/lean4-assets';

const normalizeModelScopeRepo = (value: unknown): string =>
  (typeof value === 'string' ? value : '').trim().replace(/\/+$/, '');

export const assertSafeAssetBasename = (name: unknown): string => {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\')
  ) {
    throw new Error(`资产文件名非法，禁止包含路径分隔符或遍历段：${String(name)}`);
  }
  return name;
};

export const resolveModelScopeTargetRepo = ({
  releaseRoute,
  cliRepo,
  configuredRepo,
  stagingRepoEnv,
}: {
  readonly releaseRoute: Pick<ReleaseRoute, 'channel'> | null;
  readonly cliRepo?: string;
  readonly configuredRepo?: string;
  readonly stagingRepoEnv?: string;
}): string => {
  const normalizedCliRepo = cliRepo !== undefined ? normalizeModelScopeRepo(cliRepo) : '';
  const normalizedConfigured = normalizeModelScopeRepo(configuredRepo);
  const normalizedStagingEnv = normalizeModelScopeRepo(stagingRepoEnv);

  if (releaseRoute?.channel === 'staging') {
    if (normalizedCliRepo) {
      if (normalizedCliRepo.toLowerCase() === PROD_MODELSCOPE_REPO_LOWER) {
        throw new Error(`staging 发布禁止通过 --repo 写入生产仓库：${normalizedCliRepo}`);
      }
      return normalizedCliRepo;
    }
    if (normalizedStagingEnv) {
      if (normalizedStagingEnv.toLowerCase() === PROD_MODELSCOPE_REPO_LOWER) {
        throw new Error(
          `staging 发布禁止通过 MODELSCOPE_STAGING_REPO 写入生产仓库：${normalizedStagingEnv}`,
        );
      }
      return normalizedStagingEnv;
    }
    if (normalizedConfigured && normalizedConfigured.toLowerCase() !== PROD_MODELSCOPE_REPO_LOWER) {
      return normalizedConfigured;
    }
    return resolveModelScopeRepoForRoute(releaseRoute as ReleaseRoute);
  }

  return normalizedCliRepo || normalizedConfigured;
};

export const validateRequestedRoot = (requestedRoot: string | undefined): string | undefined => {
  if (requestedRoot === undefined) return undefined;
  return normalizeReleasePath(requestedRoot, {
    label: '--root',
    stripTrailingSlash: true,
  });
};

const args = parseCliArgs(process.argv.slice(2));

const isMain = isMainModule(import.meta.url, process.argv[1]);
const releaseRoute: ReleaseRoute | null = isMain
  ? resolveReleaseRoute(process.env.GITHUB_REF ?? '')
  : null;
const releasePrefix = isMain
  ? immutableReleasePrefix({
      leanVersion,
      cacheKey: String(manifest.cacheKey ?? ''),
      ref: process.env.GITHUB_REF ?? '',
    })
  : '';
const configuredRepo = process.env.MODELSCOPE_REPO ?? '';
const stagingRepoEnv = (process.env.MODELSCOPE_STAGING_REPO ?? '').trim();
const cliRepo = args.get('repo');
const repo = isMain
  ? resolveModelScopeTargetRepo({
      releaseRoute,
      ...(cliRepo === undefined ? {} : { cliRepo }),
      configuredRepo,
      stagingRepoEnv,
    })
  : '';
const repoType = args.get('type') ?? process.env.MODELSCOPE_REPO_TYPE ?? 'dataset';
const requestedRoot = isMain ? validateRequestedRoot(args.get('root')) : undefined;
if (
  releaseRoute?.channel === 'production' &&
  requestedRoot !== undefined &&
  isStagingReleasePath(requestedRoot)
) {
  throw new Error('生产发布禁止使用 staging 前缀');
}
const rootDir =
  releaseRoute?.channel === 'staging'
    ? requestedRoot?.startsWith(`${releaseRoute.keyRoot}/`)
      ? requestedRoot
      : `${releaseRoute.keyRoot}/${
          requestedRoot
            ? releaseRelativePath(requestedRoot, `${leanVersion}-${manifest.cacheKey}`)
            : `${leanVersion}-${manifest.cacheKey}`
        }`
    : (requestedRoot ?? releasePrefix);
const repoBranch = releaseRoute?.branch ?? 'master';
const token = process.env.MODELSCOPE_TOKEN ?? '';
/** 严格解析布尔 CLI 标志，避免 --prune=false 或 --prune= 误触发破坏性分支。 */
export const readBooleanFlag = (flagMap: ReadonlyMap<string, string>, name: string): boolean => {
  if (!flagMap.has(name)) return false;
  const raw = (flagMap.get(name) ?? '').trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new CliError(`布尔参数 --${name} 取值非法: ${JSON.stringify(flagMap.get(name))}`);
};

const dryRun = readBooleanFlag(args, 'dry-run');
const verifyOnly = readBooleanFlag(args, 'verify-only');
const strictCors = readBooleanFlag(args, 'strict-cors');
const prune = readBooleanFlag(args, 'prune');
const metadata = readBooleanFlag(args, 'metadata');
const keep = readBooleanFlag(args, 'keep');

const assetDir = join(root, 'public', 'wasm-lean4');
// 扩展包按需发布，不进入构建期下载目录；用 --extensions 指向解压后的扩展产物目录。
const hasExplicitExtensionDir = Boolean(args.get('extensions') ?? process.env.LEAN_EXTENSION_DIR);
const extensionDir =
  args.get('extensions') ?? process.env.LEAN_EXTENSION_DIR ?? join(root, 'work', 'extensions');
const extensionAssets: ModelScopeAssetEntry[] = (manifest.extensions ?? []).flatMap((extension) => [
  ...extension.assets,
  ...(extension.depIndexAsset ? [extension.depIndexAsset] : []),
]);
const allAssets: ModelScopeAssetEntry[] = [...manifest.assets, ...extensionAssets];

export const selectModelScopeAssets = <T>({
  coreAssets,
  extAssets,
  extensionsOnly,
  coreOnly,
  hasExplicitExtDir,
  extDirExists,
}: {
  readonly coreAssets: readonly T[];
  readonly extAssets: readonly T[];
  readonly extensionsOnly: boolean;
  readonly coreOnly: boolean;
  readonly hasExplicitExtDir: boolean;
  readonly extDirExists: boolean;
}): T[] => {
  if (extensionsOnly) return [...extAssets];
  if (coreOnly) return [...coreAssets];
  if (!hasExplicitExtDir && !extDirExists) return [...coreAssets];
  return [...coreAssets, ...extAssets];
};

const selectedAssets = selectModelScopeAssets({
  coreAssets: manifest.assets,
  extAssets: extensionAssets,
  extensionsOnly: readBooleanFlag(args, 'extensions-only'),
  coreOnly: readBooleanFlag(args, 'core-only'),
  hasExplicitExtDir: hasExplicitExtensionDir,
  extDirExists: existsSync(extensionDir),
});
const extensionNames = new Set(extensionAssets.map((asset) => asset.name));
const localFileOf = (asset: Pick<ModelScopeAssetEntry, 'name'>): string => {
  const safeName = assertSafeAssetBasename(asset.name);
  return join(extensionNames.has(safeName) ? extensionDir : assetDir, safeName);
};
const repoPrefix = repoType === 'model' ? 'models' : 'datasets';

const remoteUrl = (name: string): string =>
  `https://modelscope.cn/${repoPrefix}/${repo}/resolve/${repoBranch}/${rootDir}/${name}`;
const repoUrl = `https://www.modelscope.cn/${repoPrefix}/${repo}.git`;

// token 只通过环境变量交给 git 的临时 credential helper，不拼进 URL，
// 避免写进 .git/config 或出现在进程参数里。
const credentialHelper = buildModelScopeCredentialHelper();
const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

const configureCredentials = (cwd: string): void => {
  execFileSync('git', ['config', 'credential.helper', ''], { cwd, stdio: 'pipe', env: gitEnv });
  execFileSync('git', ['config', '--add', 'credential.helper', credentialHelper], {
    cwd,
    stdio: 'pipe',
    env: gitEnv,
  });
};

const fail = (message: string): never => {
  console.error(`modelscope: ${message}`);
  process.exit(1);
};

const retryDelayMs = (attempt: number, baseMs = 1000, maxMs = 30000): number =>
  Math.min(maxMs, baseMs * 2 ** (attempt - 1));

/** 同步命令的指数退避重试；用于 git 上传链路，复用 defaultShouldRetry 避免 400/401/403 盲重试。 */
export const withRetry = <T>(
  label: string,
  fn: () => T,
  {
    attempts = 5,
    baseMs = 1000,
    maxMs = 30000,
    sleep,
  }: {
    readonly attempts?: number;
    readonly baseMs?: number;
    readonly maxMs?: number;
    readonly sleep?: (ms: number) => void;
  } = {},
): T =>
  withExponentialBackoff(
    label,
    fn,
    {
      attempts,
      baseDelayMs: baseMs,
      maxDelayMs: maxMs,
      ...(sleep ? { sleep } : {}),
    },
    (line) => console.warn(`modelscope: ${line}`),
  );

// Windows 上 git 对象文件是只读的，rmSync 会报 EPERM；先清掉只读位再删。
export const removeTree = (dir: string): void => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return;
  } catch {
    const stack: string[] = [dir];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) continue;
      let entries: Dirent[];
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      try {
        chmodSync(current, 0o777);
      } catch {
        // 目录可能已消失或没有权限，继续清理其余文件。
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else {
          try {
            chmodSync(full, 0o666);
          } catch {
            // 文件可能已消失，忽略。
          }
        }
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
};

const assertRepo = (): void => {
  if (!repo) fail('缺少仓库地址，传 --repo=<namespace/name> 或设置 MODELSCOPE_REPO');
};

const verifyLocal = (): void => {
  for (const asset of selectedAssets) {
    const file = localFileOf(asset);
    if (!existsSync(file)) fail(`本地缺少 ${asset.name}，先执行 npm run fetch:assets`);
    const content = readFileSync(file);
    if (content.length !== asset.bytes) {
      fail(`${asset.name} 字节数 ${content.length}，清单要求 ${asset.bytes}`);
    }
    const digest = sha256Hex(content);
    if (digest !== asset.sha256) fail(`${asset.name} sha256 与清单不一致`);
  }
  console.log(`modelscope: 本地 ${selectedAssets.length} 个资产校验通过`);
};

// 远端校验的两类失败要区别对待（Issue #82）：
//   not-ready：对象还没同步出来（404/5xx/Range 不符），值得等；
//   cors：对象已经 200/206 且内容长度正确，只是缺 Access-Control-Allow-Origin —— 这是响应头/缓存
//         配置问题，傻等 30 次只会白烧 2.5 分钟 × 资产数，连续几次就该快速失败。
const NOT_READY = 'not-ready';
const CORS_MISSING = 'cors';
const FAILFAST_CORS_ATTEMPTS = 3;
const VERIFY_ATTEMPTS = 30;
const VERIFY_CONCURRENCY = 4;

const taggedError = (code: string, message: string, extra: { host?: string } = {}): TaggedError =>
  Object.assign<Error, { code: string; host?: string }>(new Error(message), { code, ...extra });

const RANGE_PROBE_BYTES = 16;

export const bytesEqual = (actual: Uint8Array, expected: Uint8Array): boolean => {
  if (actual.byteLength !== expected.byteLength) return false;
  for (let i = 0; i < actual.byteLength; i += 1) {
    if (actual[i] !== expected[i]) return false;
  }
  return true;
};

export const readLocalSlice = (filePath: string, start: number, length: number): Uint8Array => {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset);
      if (read === 0) {
        throw new Error(
          `${filePath} 在偏移 ${start + offset} 处提前结束（期望读取 ${length} 字节）`,
        );
      }
      offset += read;
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } finally {
    closeSync(fd);
  }
};

/** 生成 ranged 资产的首尾探测窗口（默认各 16 字节，文件不足时取全长）。 */
export const buildRangeProbes = (
  totalBytes: number,
  chunkSize = RANGE_PROBE_BYTES,
): RangeProbe[] => {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    throw taggedError(NOT_READY, `ranged 资产字节数非法：${String(totalBytes)}`);
  }
  const size = Math.min(chunkSize, totalBytes);
  return [
    { label: 'head', start: 0, end: size - 1, length: size },
    { label: 'tail', start: totalBytes - size, end: totalBytes - 1, length: size },
  ];
};

export const verifyRemoteAsset = async (
  asset: {
    readonly name: string;
    readonly bytes: number;
    readonly sha256?: string;
    readonly ranged?: boolean;
  },
  {
    url = remoteUrl(asset.name),
    fetchImpl = fetch,
    expectedHead,
    expectedTail,
    origin = 'https://criticalthinking.de5.net',
  }: VerifyRemoteAssetOptions = {},
): Promise<void> => {
  const ranged = asset.ranged === true;

  // 大文件走 LFS CDN 并支持 Range：同时探测首尾 16 字节（状态 206、Content-Range、长度与可选本地字节比对）；
  // 小文件是普通对象，直接 200 全量返回并校验 SHA-256。
  if (ranged) {
    const probes = buildRangeProbes(asset.bytes);
    const expectedSlices: Record<'head' | 'tail', Uint8Array | undefined> = {
      head: expectedHead,
      tail: expectedTail,
    };
    let corsFailure: TaggedError | undefined;
    for (const probe of probes) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          headers: {
            Range: `bytes=${probe.start}-${probe.end}`,
            Origin: origin,
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(30000),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw taggedError(NOT_READY, `${asset.name} (${probe.label}) 请求失败：${message}`);
      }
      if (response.status !== 206) {
        throw taggedError(
          NOT_READY,
          `${asset.name} (${probe.label}) 远端期望 206，实际 ${response.status}`,
        );
      }
      const range = response.headers.get('content-range');
      const expectedRange = `bytes ${probe.start}-${probe.end}/${asset.bytes}`;
      if (range !== expectedRange) {
        throw taggedError(
          NOT_READY,
          `${asset.name} (${probe.label}) Content-Range=${range ?? '(缺失)'}，期望 ${expectedRange}`,
        );
      }
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.byteLength !== probe.length) {
        throw taggedError(
          NOT_READY,
          `${asset.name} (${probe.label}) 分片长度 ${body.byteLength}，期望 ${probe.length}`,
        );
      }
      const expectedBytes = expectedSlices[probe.label];
      if (expectedBytes !== undefined && !bytesEqual(body, expectedBytes)) {
        throw taggedError(NOT_READY, `${asset.name} (${probe.label}) 字节内容与本地不一致`);
      }
      if (!corsFailure && !response.headers.get('access-control-allow-origin')) {
        const host = new URL(response.url || url).host;
        corsFailure = taggedError(
          CORS_MISSING,
          `${asset.name} (${probe.label}) 缺少 Access-Control-Allow-Origin（HTTP ${response.status}, ${host}）`,
          { host },
        );
      }
    }
    if (corsFailure) throw corsFailure;
    return;
  }

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Origin: origin },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw taggedError(NOT_READY, `${asset.name} 请求失败：${message}`);
  }
  if (response.status !== 200) {
    throw taggedError(NOT_READY, `${asset.name} 远端期望 200，实际 ${response.status}`);
  }
  const body = await response.arrayBuffer();
  if (body.byteLength !== asset.bytes) {
    throw taggedError(
      NOT_READY,
      `${asset.name} 远端 ${body.byteLength} 字节，清单要求 ${asset.bytes}`,
    );
  }
  const digest = sha256Hex(new Uint8Array(body));
  if (digest !== asset.sha256) {
    throw taggedError(
      NOT_READY,
      `${asset.name} 远端 SHA-256 ${digest} 与清单 ${asset.sha256} 不一致`,
    );
  }
  if (!response.headers.get('access-control-allow-origin')) {
    const host = new URL(response.url || url).host;
    throw taggedError(
      CORS_MISSING,
      `${asset.name} 缺少 Access-Control-Allow-Origin（HTTP ${response.status}, ${host}）`,
      { host },
    );
  }
};

/** 有上限并发地跑 worker，保持日志按资产维度的可读性。 */
export const runWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item, index);
    }
  });
  await Promise.all(runners);
  return results;
};

export interface VerifyRemoteOptions {
  readonly assets?: readonly ModelScopeAssetEntry[];
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly attempts?: number;
  readonly concurrency?: number;
  readonly strict?: boolean;
  readonly localFileResolver?: (asset: Pick<ModelScopeAssetEntry, 'name'>) => string;
  readonly urlResolver?: (name: string) => string;
}

export const verifyRemote = async (options: VerifyRemoteOptions = {}): Promise<void> => {
  const assets = options.assets ?? selectedAssets;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl =
    options.sleepImpl ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const maxAttempts = options.attempts ?? VERIFY_ATTEMPTS;
  const concurrency = options.concurrency ?? VERIFY_CONCURRENCY;
  const isStrictCors = options.strict ?? strictCors;
  const resolveLocalFile = options.localFileResolver ?? localFileOf;
  const resolveUrl = options.urlResolver ?? remoteUrl;
  // push 后 ModelScope 的 LFS/CDN 有几秒到几分钟的传播窗口；这里按资产并发校验，
  // 并对「就绪但缺 CORS」单独做快速失败，避免串行空转几十分钟（Issue #82）。
  // 新上传的 LFS 对象在 ModelScope 异步迁入 OSS CDN（cdn-lfs-*.modelscope.cn）前，
  // 主站 modelscope.cn 会直接 200 返回正确字节与 SHA-256 但不带 CORS；非 --strict-cors
  // 模式下对此场景降级告警，避免阻断发布，前端按资产探活期间会自动回退 R2。
  const pendingCdnCors: string[] = [];
  const failures = await runWithConcurrency(assets, concurrency, async (asset) => {
    let lastError: TaggedError | undefined;
    let corsStreak = 0;
    let expectedSlices: Pick<VerifyRemoteAssetOptions, 'expectedHead' | 'expectedTail'> = {};
    if (asset.ranged === true) {
      const localFile = resolveLocalFile(asset);
      if (existsSync(localFile)) {
        const [headProbe, tailProbe] = buildRangeProbes(asset.bytes);
        if (headProbe && tailProbe) {
          expectedSlices = {
            expectedHead: readLocalSlice(localFile, headProbe.start, headProbe.length),
            expectedTail: readLocalSlice(localFile, tailProbe.start, tailProbe.length),
          };
        }
      }
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await verifyRemoteAsset(asset, {
          ...expectedSlices,
          fetchImpl,
          url: resolveUrl(asset.name),
        });
        lastError = undefined;
        break;
      } catch (error) {
        const err =
          error instanceof Error ? (error as TaggedError) : taggedError(NOT_READY, String(error));
        lastError = err;
        if (err.code === CORS_MISSING) {
          corsStreak += 1;
          if (corsStreak >= FAILFAST_CORS_ATTEMPTS) {
            if (!isStrictCors && isModelScopeOriginHost(err.host ?? '')) {
              console.warn(
                `modelscope: ${asset.name} 字节与哈希已校验通过，但主站（${err.host}）尚未 302 切到 OSS CDN（缺 CORS），降级告警不阻断发布`,
              );
            } else {
              console.warn(
                `modelscope: ${asset.name} 连续 ${corsStreak} 次就绪但缺 CORS，判定为响应头配置问题，快速失败`,
              );
            }
            break;
          }
        } else {
          corsStreak = 0;
        }
        if (attempt < maxAttempts) {
          const delay = retryDelayMs(attempt, 1000, 30000);
          console.log(
            `modelscope: ${asset.name} 尚未就绪（${attempt}/${maxAttempts}）：${err.message}，${delay}ms 后重试`,
          );
          await sleepImpl(delay);
        }
      }
    }
    if (lastError) {
      if (
        lastError.code === CORS_MISSING &&
        !isStrictCors &&
        isModelScopeOriginHost(lastError.host ?? '')
      ) {
        pendingCdnCors.push(asset.name);
        return undefined;
      }
      console.warn(`modelscope: ${asset.name} 校验未通过：${lastError.message}`);
      return lastError;
    }
    console.log(`modelscope: ${asset.name} 远端 ${asset.ranged ? '206' : '200'} / CORS 正常`);
    return undefined;
  });

  if (pendingCdnCors.length > 0) {
    console.warn(
      `modelscope: 共 ${pendingCdnCors.length} 个资产字节与哈希已通过，正等待魔搭后台迁入 OSS CDN（传 --strict-cors 可强制阻断）`,
    );
  }
  const failed = failures.filter((error): error is TaggedError => error !== undefined);
  if (failed.length > 0) {
    throw new AggregateError(failed, `${failed.length} 个资产远端校验未通过`);
  }
};

export const describeAsset = (asset: ModelScopeAssetEntry): string => {
  if (asset.name === 'lean.wasm.gz.bin') {
    const size = asset.uncompressedBytes?.toLocaleString('en-US') ?? '?';
    return `zstd 压缩的 Lean wasm（解压后 ${size} 字节）`;
  }
  if (asset.name === 'lean.mjs') return 'Emscripten glue';
  if (asset.name === 'lean-init.index.json') return 'Init olean 分片索引';
  if (asset.name.startsWith('lean-init-') && asset.name.endsWith('.pack.gz.bin')) {
    return 'Init olean pack';
  }
  if (asset.name === 'producer-receipt.json') return '构建回执';
  if (asset.name === 'runner-worker.js') return 'Worker 入口';
  return '';
};

const writeMetadata = (work: string): void => {
  if (!metadata) return;
  const assetRows = manifest.assets
    .map(
      (asset) =>
        `| \`${asset.name}\` | ${asset.bytes.toLocaleString('en-US')} | ${describeAsset(asset)} |`,
    )
    .join('\n');
  const extensionRows = extensionAssets
    .map((asset) => `| \`${asset.name}\` | ${asset.bytes.toLocaleString('en-US')} | 扩展库 |`)
    .join('\n');
  const card = `---
license: Apache-2.0
language:
  - en
tags:
  - lean4
  - wasm
  - webassembly
  - runtime
  - education
pretty_name: Lean Init IDE runtime assets
size_categories:
  - "100M<n<1B"
---

# Lean Init IDE runtime assets

浏览器端 Lean Init IDE 的 WebAssembly 运行时资产。基础运行时包含 ${manifest.runtime}；
Std 与 Batteries 作为独立扩展包按需下载（同样 zstd + SHA-256），不包含 Lean 编译器 / Lake / Mathlib；
语言服务器在 Web Worker 中运行。

- 运行时构建仓库：https://github.com/Qedium/lean4-wasm
- Web IDE 主仓：https://github.com/Qedium/lean-init-ide
- 在线使用：https://criticalthinking.de5.net
- 上游构建：seo-rii/wasm-llvm（producer/lean-browser） + Lean v${leanVersion}

## 目录

| 目录 | 运行时 | 状态 |
| --- | --- | --- |
| \`${rootDir}/\` | ${manifest.runtime} | 当前生产版本 |

## 当前版本资产

| 文件 | 字节 | 说明 |
| --- | ---: | --- |
${assetRows}

完整性校验见 \`${rootDir}/SHA256SUMS\`。应用侧清单是主仓库的 \`config/lean4-runtime.json\`。
${
  extensionRows
    ? `
## 扩展库（按需）

| 文件 | 字节 | 说明 |
| --- | ---: | --- |
${extensionRows}
`
    : ''
}

## 使用

\`\`\`text
https://modelscope.cn/${repoPrefix}/${repo}/resolve/${repoBranch}/${rootDir}/<name>
\`\`\`

## 完整性

- 所有交付字节都是 zstd；上游 gzip 在 GitHub Release，不在此镜像重复存放
- 每个文件在 \`SHA256SUMS\` 中固定 SHA-256
- 资产只追加不可变版本目录（\`wasm-lean4/<version>-<cacheKey>/\`）；已有版本的字节不原地替换

## 许可证

- Lean ${leanVersion}：Apache-2.0
- wasm-llvm / producer：Apache-2.0 AND MIT
- 本数据集中的构建产物按 Apache-2.0 分发，见 \`LICENSE\`

## 维护

- 新运行时版本使用新的 \`wasm-lean4/<version>-<cacheKey>/\` 目录
- 旧版本目录至少保留 1 个作为回滚窗口；更早目录由 \`--prune\` 清理
- 删除目录不会回收 Git LFS 历史对象；如需彻底回收存储，需要重建数据集或改写历史
`;
  writeFileSync(join(work, 'README.md'), card);

  const localLicense = resolve(root, '..', 'LICENSE');
  if (!existsSync(localLicense)) {
    throw new Error(`本地 LICENSE 缺失: ${localLicense}`);
  }
  copyFileSync(localLicense, join(work, 'LICENSE'));

  mkdirSync(join(work, rootDir), { recursive: true });
  const sums = `${allAssets.map((asset) => `${asset.sha256}  ${asset.name}`).join('\n')}\n`;
  writeFileSync(join(work, rootDir, 'SHA256SUMS'), sums);
};

const upload = (): void => {
  if (!token) fail('上传需要 MODELSCOPE_TOKEN');
  const work = mkdtempSync(join(tmpdir(), 'modelscope-upload-'));
  try {
    console.log(`modelscope: 检查远端 ${repoPrefix}/${repo} 分支状态`);
    const remoteHeads = withRetry('ls-remote', () =>
      execFileSync(
        'git',
        [
          '-c',
          'credential.helper=',
          '-c',
          `credential.helper=${credentialHelper}`,
          'ls-remote',
          '--heads',
          repoUrl,
        ],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: gitEnv,
        },
      ).trim(),
    );
    const hasTargetBranch = hasRemoteBranchHead(remoteHeads, repoBranch);
    if (remoteHeads) {
      console.log(`modelscope: 克隆 ${repoPrefix}/${repo} 到临时目录`);
      withRetry('clone', () =>
        execFileSync(
          'git',
          buildModelScopeCloneArgs({
            credentialHelper,
            repoUrl,
            work,
            repoBranch,
            hasTargetBranch,
          }),
          {
            stdio: 'pipe',
            // 仓库里的 LFS 文件不会被改写，跳过 smudge 以免每次上传都重新下载 100MB。
            env: { ...gitEnv, GIT_LFS_SKIP_SMUDGE: '1' },
          },
        ),
      );
    } else {
      console.log(`modelscope: 远端仓库为空，初始化 master 分支`);
      mkdirSync(work, { recursive: true });
      execFileSync('git', ['init'], { cwd: work, stdio: 'pipe', env: gitEnv });
      execFileSync('git', ['remote', 'add', 'origin', repoUrl], {
        cwd: work,
        stdio: 'pipe',
        env: gitEnv,
      });
      execFileSync('git', ['checkout', '-b', repoBranch], {
        cwd: work,
        stdio: 'pipe',
        env: gitEnv,
      });
    }
    // push 与 git-lfs 子进程共用仓库内的 helper 配置；helper 只读环境变量，不含密钥。
    configureCredentials(work);
    if (remoteHeads && releaseRoute?.channel === 'staging' && !hasTargetBranch) {
      execFileSync('git', ['checkout', '-B', repoBranch], {
        cwd: work,
        stdio: 'pipe',
        env: gitEnv,
      });
    }
    withRetry('lfs install', () =>
      execFileSync('git', ['lfs', 'install', '--local'], { cwd: work, stdio: 'pipe' }),
    );

    if (prune) {
      let removed = 0;
      // 不可变版本按 wasm-lean4/<version>-<cacheKey>/ 存放；始终保留当前版本与至少 1 个历史版本作为回滚窗口。
      const releaseParent = join(work, dirname(rootDir));
      if (existsSync(releaseParent) && rootDir.includes('/')) {
        const currentName = basename(rootDir);
        const candidates = readdirSync(releaseParent, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && entry.name !== '.git')
          .map((entry) => entry.name);
        for (const name of selectPrunableReleaseDirs(candidates, currentName, 1)) {
          rmSync(join(releaseParent, name), { recursive: true, force: true });
          removed += 1;
          console.log(`modelscope: 清理旧不可变版本 ${dirname(rootDir)}/${name}/`);
        }
      }
      const legacyDirs = readdirSync(work, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[0-9a-f]{7,40}$/i.test(entry.name))
        .map((entry) => entry.name);
      for (const name of selectPrunableReleaseDirs(legacyDirs, '', 1)) {
        rmSync(join(work, name), { recursive: true, force: true });
        removed += 1;
        console.log(`modelscope: 清理旧 revision 目录 ${name}/`);
      }
      if (removed === 0) console.log('modelscope: 没有需要清理的旧目录');
    }

    ensureLfsGitattributes(join(work, '.gitattributes'));

    const target = join(work, rootDir);
    mkdirSync(target, { recursive: true });
    for (const asset of orderAssetsPointerLast(selectedAssets)) {
      const safeName = assertSafeAssetBasename(asset.name);
      const destination = join(target, safeName);
      if (existsSync(destination)) {
        const raw = readFileSync(destination);
        const pointerText = raw.toString('utf8');
        const existingState = pointerText.startsWith('version https://git-lfs.github.com/spec/v1')
          ? { pointerText }
          : { bytes: new Uint8Array(raw) };
        const verdict = classifyExistingReleaseFile(existingState, {
          bytes: asset.bytes,
          sha256: asset.sha256,
        });
        if (verdict === 'skip') continue;
        if (verdict === 'conflict') {
          fail(`${rootDir}/${asset.name} 已存在且字节/哈希不一致，拒绝原地覆盖不可变对象`);
        }
      }
      copyFileSync(localFileOf(asset), destination);
    }

    writeMetadata(work);

    withRetry('git add', () =>
      execFileSync('git', ['add', '-A'], { cwd: work, stdio: 'pipe', env: gitEnv }),
    );
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: work,
      encoding: 'utf8',
      env: gitEnv,
    });
    if (!status.trim()) {
      console.log('modelscope: 没有新变更需要提交');
      return;
    }
    withRetry('git commit', () =>
      execFileSync(
        'git',
        ['commit', '-m', `assets: ${rootDir}${metadata ? ' + dataset card' : ''}`],
        {
          cwd: work,
          stdio: 'pipe',
          env: gitEnv,
        },
      ),
    );
    withRetry('git push', () =>
      execFileSync('git', ['push', 'origin', repoBranch], {
        cwd: work,
        stdio: 'inherit',
        env: gitEnv,
      }),
    );
    const localHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: work,
      encoding: 'utf8',
      env: gitEnv,
    }).trim();
    withRetry('remote HEAD verify', () => {
      const remote = execFileSync(
        'git',
        [
          '-c',
          'credential.helper=',
          '-c',
          `credential.helper=${credentialHelper}`,
          'ls-remote',
          'origin',
          `refs/heads/${repoBranch}`,
        ],
        { cwd: work, encoding: 'utf8', env: gitEnv },
      ).trim();
      const remoteHead = remote.split(/\s+/)[0] ?? '';
      if (remoteHead !== localHead) {
        throw new Error(`远程 ${repoBranch} HEAD ${remoteHead || '(空)'} != 本地 ${localHead}`);
      }
      return remoteHead;
    });
    for (const asset of selectedAssets) {
      verifyModelScopeHeadAsset({
        rootDir,
        asset,
        workDir: work,
        env: gitEnv,
      });
    }
  } finally {
    if (keep) {
      console.log(`modelscope: 临时目录保留在 ${work}`);
    } else {
      try {
        removeTree(work);
      } catch {
        console.warn(`modelscope: 临时目录清理失败，可手动删除 ${work}`);
      }
    }
  }
};

const MIN_GIT_SHOW_MAX_BUFFER = 2 * 1024 * 1024;
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';

/**
 * 校验已提交到 `HEAD` 的 ModelScope 资产：
 * - Git LFS pointer 必须解析出与清单一致的 `oid sha256:<hex>`；
 * - 非 LFS 资产必须以原始字节 Buffer 读取并强制校验字节数与 SHA-256（fail-closed，避免 UTF-8 解码损坏）。
 */
export const verifyModelScopeHeadAsset = ({
  rootDir,
  asset,
  workDir,
  env,
  execCmdBuffer = (command, args, options) => execFileSync(command, args, options),
}: {
  readonly rootDir: string;
  readonly asset: Pick<ModelScopeAssetEntry, 'name' | 'bytes' | 'sha256'>;
  readonly workDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execCmdBuffer?: (
    command: string,
    args: readonly string[],
    options: ExecFileSyncOptionsWithBufferEncoding,
  ) => Buffer | Uint8Array | string;
}): void => {
  if (!Number.isSafeInteger(asset?.bytes) || asset.bytes < 0) {
    throw new Error(`${asset?.name ?? '(unknown)'} 预期字节数非法: ${String(asset?.bytes)}`);
  }
  const safeName = assertSafeAssetBasename(asset.name);
  const raw = execCmdBuffer('git', ['show', `HEAD:${rootDir}/${safeName}`], {
    cwd: workDir,
    env,
    maxBuffer: Math.max(MIN_GIT_SHOW_MAX_BUFFER, asset.bytes + 1024),
  });
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const isLfsPointer =
    buf.length <= 4096 &&
    buf.subarray(0, LFS_POINTER_PREFIX.length).toString('utf8') === LFS_POINTER_PREFIX;
  const existingState = isLfsPointer
    ? { pointerText: buf.toString('utf8') }
    : { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  const verdict = classifyExistingReleaseFile(existingState, {
    bytes: asset.bytes,
    sha256: asset.sha256,
  });
  if (verdict !== 'skip') {
    if ('pointerText' in existingState) {
      throw new Error(`${safeName} LFS pointer sha256 与清单不一致`);
    }
    throw new Error(
      `${safeName} 非 LFS 资产字节数或 SHA-256 与清单不一致（expected ${asset.bytes} bytes / ${asset.sha256}）`,
    );
  }
};

const main = async (): Promise<void> => {
  assertRepo();
  verifyLocal();
  if (dryRun) {
    for (const asset of selectedAssets) console.log(`  ${remoteUrl(asset.name)}`);
    return;
  }
  if (!verifyOnly) upload();
  await verifyRemote();
  console.log(
    'modelscope: 完成；把 config/lean4-runtime.json 的 mirror.baseUrl 指向上面的目录即可',
  );
};

if (isMain) {
  main().catch((error: unknown) => {
    console.error(`modelscope: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  });
}
