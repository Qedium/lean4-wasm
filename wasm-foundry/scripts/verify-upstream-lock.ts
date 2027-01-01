// 声明式上游源码锁定校验与解析工具：
// 1. 校验 config/upstream-packages.json 的 schema、40 位 Commit SHA、Toolchain 一致性与禁止浮动引用；
// 2. 支持 `--fetch` 按精确 Commit SHA 浅拉上游源码并二次校验 HEAD 与 lean-toolchain；
// 3. 支持 `--local-path` 本地路径覆盖，供后续扩展包打包流程直接消费。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, optionalString, parseArgs, runCli, type FlagSpec } from './lib/cli.ts';
import { isMainModule } from './lib/entry.ts';
import { requireDir, requireFile } from './lib/fs-guards.ts';

export const ALLOWED_PACKAGE_TYPES = ['lean-extension', 'lean-package', 'native-dep'] as const;
export type UpstreamPackageType = (typeof ALLOWED_PACKAGE_TYPES)[number];

export interface UpstreamPackage {
  readonly name: string;
  readonly repo: string;
  readonly url: string;
  readonly commit: string;
  readonly toolchain: string;
  readonly packageType: UpstreamPackageType;
  readonly lakePackage?: string;
  readonly roots?: readonly string[];
}

export interface UpstreamLockManifest {
  readonly schemaVersion: 1;
  readonly expectedToolchain: string;
  readonly packages: readonly UpstreamPackage[];
}

export type ResolvedSourceMode = 'locked' | 'fetched' | 'local-override';

export interface ResolvedUpstreamPackage extends UpstreamPackage {
  readonly sourceMode: ResolvedSourceMode;
  readonly sourceDir?: string;
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const PACKAGE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FLOATING_REF_TOKENS = new Set([
  'main',
  'master',
  'head',
  'latest',
  'nightly',
  'stable',
  'canary',
  'beta',
  'edge',
  'default',
]);

const FOUNDRY_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_LOCK_PATH = join(FOUNDRY_DIR, 'config', 'upstream-packages.json');
export const DEFAULT_FETCH_DEST = join(FOUNDRY_DIR, 'work', 'upstream');

export const isFloatingRef = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (FLOATING_REF_TOKENS.has(lower)) return true;
  if (lower.startsWith('refs/')) return true;
  if (lower.includes('*')) return true;
  if (/^v?\d+(\.\d+)*(-[a-z0-9.]+)?$/i.test(trimmed)) return true;
  return false;
};

export const isValidCommitSha = (commit: string): boolean => {
  if (isFloatingRef(commit)) return false;
  return COMMIT_SHA_RE.test(commit);
};

const isPinnedToolchain = (toolchain: string): boolean => {
  const trimmed = toolchain.trim();
  if (!trimmed || isFloatingRef(trimmed)) return false;
  // Reject floating tags such as leanprover/lean4:nightly or :latest
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx !== -1) {
    const tag = trimmed.slice(colonIdx + 1).trim();
    if (!tag || FLOATING_REF_TOKENS.has(tag.toLowerCase())) return false;
  }
  return true;
};

const asRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError(`${label} 必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
};

const requireNonEmptyString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CliError(`${label} 必须是非空字符串`);
  }
  return value.trim();
};

export const validateUpstreamLock = (raw: unknown): UpstreamLockManifest => {
  const root = asRecord(raw, 'upstream-packages');
  if (root.schemaVersion !== 1) {
    throw new CliError(`schemaVersion 必须为 1，收到 ${String(root.schemaVersion)}`);
  }

  const expectedToolchain = requireNonEmptyString(root.expectedToolchain, 'expectedToolchain');
  if (!isPinnedToolchain(expectedToolchain)) {
    throw new CliError(`expectedToolchain 不允许使用浮动引用: ${expectedToolchain}`);
  }

  if (!Array.isArray(root.packages) || root.packages.length === 0) {
    throw new CliError('packages 必须是非空数组');
  }

  const seenNames = new Set<string>();
  const packages: UpstreamPackage[] = [];

  for (let i = 0; i < root.packages.length; i += 1) {
    const entry = asRecord(root.packages[i], `packages[${i}]`);
    const name = requireNonEmptyString(entry.name, `packages[${i}].name`);
    if (!PACKAGE_NAME_RE.test(name)) {
      throw new CliError(`packages[${i}].name 格式非法（仅允许小写字母/数字/连字符）: ${name}`);
    }
    if (seenNames.has(name)) {
      throw new CliError(`packages 中存在重复包名: ${name}`);
    }
    seenNames.add(name);

    const repo = requireNonEmptyString(entry.repo, `packages[${i}].repo`);
    if (!REPO_SLUG_RE.test(repo)) {
      throw new CliError(`packages[${i}].repo 必须是 owner/name 格式: ${repo}`);
    }

    const url = requireNonEmptyString(entry.url, `packages[${i}].url`);
    if (!/^https:\/\/[^\s#@]+$/.test(url)) {
      throw new CliError(`packages[${i}].url 必须是无浮动引用后缀的 https:// 地址: ${url}`);
    }

    const commit = requireNonEmptyString(entry.commit, `packages[${i}].commit`);
    if (!isValidCommitSha(commit)) {
      throw new CliError(
        `packages[${i}].commit 必须是 40 位小写十六进制 Commit SHA（禁止浮动引用）: ${commit}`,
      );
    }

    const toolchain = requireNonEmptyString(entry.toolchain, `packages[${i}].toolchain`);
    if (!isPinnedToolchain(toolchain)) {
      throw new CliError(`packages[${i}].toolchain 不允许使用浮动引用: ${toolchain}`);
    }
    if (toolchain !== expectedToolchain) {
      throw new CliError(
        `packages[${i}].toolchain (${toolchain}) 与 expectedToolchain (${expectedToolchain}) 不一致`,
      );
    }

    const packageType = requireNonEmptyString(
      entry.packageType,
      `packages[${i}].packageType`,
    ) as UpstreamPackageType;
    if (!ALLOWED_PACKAGE_TYPES.includes(packageType)) {
      throw new CliError(
        `packages[${i}].packageType 非法 (${packageType})，允许值: ${ALLOWED_PACKAGE_TYPES.join(', ')}`,
      );
    }

    let lakePackage: string | undefined;
    if (entry.lakePackage !== undefined) {
      lakePackage = requireNonEmptyString(entry.lakePackage, `packages[${i}].lakePackage`);
    }

    let roots: string[] | undefined;
    if (entry.roots !== undefined) {
      if (!Array.isArray(entry.roots) || entry.roots.length === 0) {
        throw new CliError(`packages[${i}].roots 若提供则必须是非空字符串数组`);
      }
      roots = entry.roots.map((r, idx) => requireNonEmptyString(r, `packages[${i}].roots[${idx}]`));
    } else if (packageType === 'lean-extension') {
      throw new CliError(`packages[${i}] (lean-extension) 必须声明 roots`);
    }

    packages.push({
      name,
      repo,
      url,
      commit,
      toolchain,
      packageType,
      ...(lakePackage ? { lakePackage } : {}),
      ...(roots ? { roots } : {}),
    });
  }

  return {
    schemaVersion: 1,
    expectedToolchain,
    packages,
  };
};

export const loadUpstreamLock = (lockPath: string = DEFAULT_LOCK_PATH): UpstreamLockManifest => {
  const file = requireFile(lockPath, 'upstream lock');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    throw new CliError(`解析 ${file} 失败: ${(error as Error).message}`);
  }
  return validateUpstreamLock(parsed);
};

export const verifyPackageToolchain = (pkgDir: string, expectedToolchain: string): void => {
  const toolchainFile = join(pkgDir, 'lean-toolchain');
  if (!existsSync(toolchainFile)) {
    throw new CliError(`上游目录缺少 lean-toolchain: ${toolchainFile}`);
  }
  const actual = readFileSync(toolchainFile, 'utf8').trim();
  if (actual !== expectedToolchain) {
    throw new CliError(
      `上游 lean-toolchain 不匹配：期望 ${expectedToolchain}，实际 ${actual} (${toolchainFile})`,
    );
  }
};

export type GitRunner = (args: readonly string[], cwd?: string) => string;

const defaultGitRunner: GitRunner = (args, cwd) =>
  execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

export const fetchLockedPackage = (
  pkg: UpstreamPackage,
  destBaseDir: string,
  git: GitRunner = defaultGitRunner,
): string => {
  const pkgDir = resolve(destBaseDir, pkg.name);
  mkdirSync(pkgDir, { recursive: true });

  if (!existsSync(join(pkgDir, '.git'))) {
    git(['init', '--quiet'], pkgDir);
  }

  let currentHead = '';
  try {
    currentHead = git(['rev-parse', 'HEAD'], pkgDir);
  } catch {
    // ignore missing HEAD in fresh repo
  }

  if (currentHead !== pkg.commit) {
    git(['fetch', '--depth', '1', '--no-tags', pkg.url, pkg.commit], pkgDir);
    git(['checkout', '--detach', '--force', 'FETCH_HEAD'], pkgDir);
    currentHead = git(['rev-parse', 'HEAD'], pkgDir);
  }

  if (currentHead !== pkg.commit) {
    throw new CliError(
      `检出 ${pkg.name} 后 HEAD (${currentHead}) 与锁定 Commit (${pkg.commit}) 不一致`,
    );
  }

  verifyPackageToolchain(pkgDir, pkg.toolchain);
  return pkgDir;
};

export interface ResolvePackageOptions {
  readonly fetch?: boolean;
  readonly destDir?: string;
  readonly localPath?: string;
  readonly git?: GitRunner;
}

export const resolveUpstreamPackage = (
  pkg: UpstreamPackage,
  options: ResolvePackageOptions = {},
): ResolvedUpstreamPackage => {
  if (options.localPath) {
    const localDir = requireDir(options.localPath, `${pkg.name} local-path`);
    verifyPackageToolchain(localDir, pkg.toolchain);
    return {
      ...pkg,
      sourceMode: 'local-override',
      sourceDir: localDir,
    };
  }

  if (options.fetch) {
    const destDir = options.destDir ?? DEFAULT_FETCH_DEST;
    const sourceDir = fetchLockedPackage(pkg, destDir, options.git);
    return {
      ...pkg,
      sourceMode: 'fetched',
      sourceDir,
    };
  }

  return {
    ...pkg,
    sourceMode: 'locked',
  };
};

const SPEC: Record<string, FlagSpec> = {
  lock: { kind: 'string', valueName: 'file', description: '锁定清单路径' },
  package: { kind: 'string', valueName: 'name', description: '仅解析/拉取指定包名' },
  fetch: { kind: 'boolean', description: '按精确 Commit SHA 拉取上游源码' },
  dest: { kind: 'string', valueName: 'dir', description: '--fetch 目标目录' },
  'local-path': { kind: 'string', valueName: 'dir', description: '本地源码覆盖路径' },
  json: { kind: 'boolean', description: '以 JSON 格式输出解析结果' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  if (parsed.positionals.length > 0) {
    throw new CliError(`多余位置参数: ${parsed.positionals.join(' ')}`);
  }

  const lockPath = optionalString(parsed, 'lock') ?? DEFAULT_LOCK_PATH;
  const packageFilter = optionalString(parsed, 'package');
  const fetchMode = parsed.flags.fetch === true;
  const destDir = optionalString(parsed, 'dest');
  const localPath = optionalString(parsed, 'local-path');
  const jsonOutput = parsed.flags.json === true;

  const manifest = loadUpstreamLock(lockPath);
  const selected = packageFilter
    ? manifest.packages.filter((pkg) => pkg.name === packageFilter)
    : manifest.packages;

  if (packageFilter && selected.length === 0) {
    throw new CliError(`锁定清单中未找到上游包: ${packageFilter}`);
  }
  if (localPath && selected.length > 1) {
    throw new CliError('使用 --local-path 时必须通过 --package 指定唯一目标包');
  }

  const resolved = selected.map((pkg) =>
    resolveUpstreamPackage(pkg, {
      fetch: fetchMode,
      ...(destDir === undefined ? {} : { destDir }),
      ...(localPath === undefined ? {} : { localPath }),
    }),
  );

  if (jsonOutput) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: manifest.schemaVersion,
          expectedToolchain: manifest.expectedToolchain,
          packages: resolved,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  for (const pkg of resolved) {
    const suffix = pkg.sourceDir ? ` -> ${pkg.sourceDir}` : '';
    console.log(
      `upstream-lock ok: ${pkg.name} (${pkg.repo} @ ${pkg.commit.slice(0, 12)}, ${pkg.toolchain}, ${pkg.packageType}, mode=${pkg.sourceMode}${suffix})`,
    );
  }
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
