#!/usr/bin/env node
/**
 * 叙事与契约不变量门禁（零外部依赖，Node 24 原生执行）：
 * 1. 拦截旧组织名 `lean-online` 残留（链接、徽章、配置一起拦）；
 * 2. 拦截「本仓 Issues 已关闭」这类过时声明；
 * 3. 校验 `wasm-foundry/docs/` 内 Markdown 相对链接；
 * 4. 校验 `DIVERGENCES.md` 的 DIV-ID 与 `scripts/lib/divergences.ts` 双向一致；
 * 5. 校验根 `README.md` 与 `.github/ISSUE_TEMPLATE/config.yml` 的 Discussions 入口同步，并拦截已关闭/已迁移工单回流。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/entry.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '../..');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'src',
  'tests',
  'doc',
  'build',
  'work',
  'dist',
  'coverage',
  'public',
  'stage0',
  'stage1',
  'toolchain',
  '.lake',
]);

const TEXT_FILE = /\.(?:md|ya?ml|json|mjs|cjs|ts|sh|toml)$/i;

/** 传感器自身与测试固件包含旧组织名，跳过自检。 */
const SELF_FILES = new Set([
  'wasm-foundry/scripts/verify-narrative.ts',
  'wasm-foundry/scripts/verify-narrative.test.mjs',
]);

const OLD_ORG_NAME = 'lean-online';

const STALE_ISSUE_CLAIMS: readonly RegExp[] = [
  /Issues\s*(?:与|和)\s*Discussions\s*在本仓是关闭的/,
  /Issues and Discussions are disabled/i,
  /disabled on purpose/i,
  /关闭了\s*Issues/,
];

const FORBIDDEN_CLOSED_COMMUNITY_REFS: readonly string[] = [
  'https://github.com/Qedium/lean-init-ide/issues/76',
  'https://github.com/Qedium/lean-init-ide/issues/77',
  'https://github.com/Qedium/lean-init-ide/issues/96',
  'https://github.com/Qedium/lean-init-ide/issues/97',
  'https://github.com/Qedium/lean4-wasm/issues/7',
  'https://github.com/Qedium/lean-init-ide/discussions/81',
  'https://github.com/Qedium/lean-init-ide/discussions/84',
];

const REQUIRED_README_DISCUSSIONS: readonly string[] = [
  'https://github.com/Qedium/lean-init-ide/discussions',
  'https://github.com/Qedium/lean-init-ide/discussions/74',
  'https://github.com/Qedium/lean-init-ide/discussions/154',
  'https://github.com/Qedium/lean-init-ide/discussions/155',
];

const rel = (rootDir: string, file: string): string =>
  relative(rootDir, file).split('\\').join('/');

const walk = (dir: string, predicate: (name: string) => boolean, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name === 'assets') continue;
      walk(full, predicate, out);
    } else if (predicate(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

const read = (file: string): string => readFileSync(file, 'utf8');

/** 收集需要扫描的文本文件（相对仓库根）。 */
export const collectNarrativeFiles = (rootDir: string): string[] =>
  walk(rootDir, (name) => TEXT_FILE.test(name))
    .map((file) => rel(rootDir, file))
    .filter((file) => !SELF_FILES.has(file))
    .sort();

const checkOldOrgName = (files: readonly string[], rootDir: string, errors: string[]): void => {
  for (const file of files) {
    if (read(resolve(rootDir, file)).includes(OLD_ORG_NAME)) {
      errors.push(`${file}: 仍包含旧组织名 \`${OLD_ORG_NAME}\``);
    }
  }
};

const checkStaleIssueClaims = (
  files: readonly string[],
  rootDir: string,
  errors: string[],
): void => {
  for (const file of files) {
    const content = read(resolve(rootDir, file));
    for (const pattern of STALE_ISSUE_CLAIMS) {
      if (pattern.test(content)) {
        errors.push(`${file}: 仍声明「本仓 Issues 已关闭」等过时信息`);
      }
    }
  }
};

const checkDocLinks = (rootDir: string, errors: string[]): void => {
  const docsDir = resolve(rootDir, 'wasm-foundry/docs');
  if (!existsSync(docsDir)) return;
  const docs = walk(docsDir, (name) => name.endsWith('.md'));

  for (const file of docs) {
    const content = read(file);
    for (const match of content.matchAll(/\]\(([^)\s]+)\)/g)) {
      const raw = match[1];
      if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(raw)) continue;
      const target = raw.split('#')[0]?.split('?')[0] ?? '';
      if (!target) continue;
      if (!existsSync(resolve(dirname(file), target)) && !existsSync(resolve(rootDir, target))) {
        errors.push(`${rel(rootDir, file)}: 文档链接不存在 ${raw}`);
      }
    }
  }
};

const checkDivergenceRegistry = (rootDir: string, errors: string[]): void => {
  const codePath = resolve(rootDir, 'wasm-foundry/scripts/lib/divergences.ts');
  const docPaths = ['DIVERGENCES.md', 'DIVERGENCES.en.md'].map((name) =>
    resolve(rootDir, 'wasm-foundry/docs', name),
  );
  if (!existsSync(codePath)) return;

  const codeIds = new Set(
    [...read(codePath).matchAll(/\bid:\s*'(DIV-\d+)'/g)]
      .map((match) => match[1])
      .filter((id): id is string => id !== undefined),
  );
  if (codeIds.size === 0) return;

  for (const docPath of docPaths) {
    if (!existsSync(docPath)) {
      errors.push(`${rel(rootDir, docPath)}: 缺少有意差异登记簿`);
      continue;
    }
    const docIds = new Set(
      [...read(docPath).matchAll(/^##\s+(DIV-\d+)/gm)]
        .map((match) => match[1])
        .filter((id): id is string => id !== undefined),
    );
    for (const id of codeIds) {
      if (!docIds.has(id)) {
        errors.push(`${rel(rootDir, docPath)}: 缺少代码中已登记的 ${id}`);
      }
    }
    for (const id of docIds) {
      if (!codeIds.has(id)) {
        errors.push(`${rel(rootDir, docPath)}: ${id} 未在 divergences.ts 登记`);
      }
    }
  }
};

const extractGitHubUrls = (text: string): Set<string> => {
  const urls = new Set<string>();
  for (const match of text.matchAll(
    /https:\/\/github\.com\/Qedium\/[A-Za-z0-9_.-]+\/(?:discussions|issues)(?:\/(?:categories\/[A-Za-z0-9_-]+|\d+))?/g,
  )) {
    urls.add(match[0]);
  }
  return urls;
};

const checkCommunityChannelRefs = (rootDir: string, errors: string[]): void => {
  const entryFiles = [
    'README.md',
    'AGENTS.md',
    '.github/ISSUE_TEMPLATE/config.yml',
    'wasm-foundry/README.md',
    'wasm-foundry/README.en.md',
  ];

  for (const relPath of entryFiles) {
    const abs = resolve(rootDir, relPath);
    if (!existsSync(abs)) continue;
    const urls = extractGitHubUrls(read(abs));
    for (const forbidden of FORBIDDEN_CLOSED_COMMUNITY_REFS) {
      if (urls.has(forbidden)) {
        errors.push(`${relPath}: 仍引用已关闭或已迁移的历史工单/讨论 ${forbidden}`);
      }
    }
  }

  const configPath = resolve(rootDir, '.github/ISSUE_TEMPLATE/config.yml');
  const readmePath = resolve(rootDir, 'README.md');
  if (existsSync(configPath) && existsSync(readmePath)) {
    const configUrls = extractGitHubUrls(read(configPath));
    const readmeUrls = extractGitHubUrls(read(readmePath));
    if (!configUrls.has('https://github.com/Qedium/lean-init-ide/discussions')) {
      errors.push('.github/ISSUE_TEMPLATE/config.yml: 缺少主仓 Discussions 分流入口');
    }
    for (const required of REQUIRED_README_DISCUSSIONS) {
      if (!readmeUrls.has(required)) {
        errors.push(`README.md: 缺少与主仓 Discussions 同步的协作入口 ${required}`);
      }
    }
  }
};

/** 返回人类可读的错误列表；空数组表示通过。 */
export const verifyNarrative = (rootDir: string): string[] => {
  const errors: string[] = [];
  const files = collectNarrativeFiles(rootDir);
  checkOldOrgName(files, rootDir, errors);
  checkStaleIssueClaims(files, rootDir, errors);
  checkDocLinks(rootDir, errors);
  checkDivergenceRegistry(rootDir, errors);
  checkCommunityChannelRefs(rootDir, errors);
  return errors;
};

const main = (): void => {
  const rootDir = DEFAULT_ROOT;
  const errors = verifyNarrative(rootDir);
  if (errors.length > 0) {
    console.error('叙事与契约不变量校验失败：');
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(
    `叙事与契约不变量校验通过（扫描 ${collectNarrativeFiles(rootDir).length} 个文本文件）`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) {
  main();
}
