#!/usr/bin/env node
// 文档与契约校验（零外部依赖，Node 24）：
// 1. 双语一致性：X.md 必须有 X.en.md，首行语言切换必须互链，两种语言内部链接不得串语，且所有相对文档链接必须存在；
// 2. 旧组织名防回归：全仓禁止残留 lean-online（应改为 Qedium）；
// 3. 过时声明拦截：禁止再出现「Issues/Discussions 已关闭 / disabled on purpose」类表述；
// 4. DIVERGENCES 契约完整性：登记簿引用的相对文件必须存在，且 DIV-xxx 编号与代码登记双向同步。
// 与主仓 lean-init-ide 的 locale-parity / verify:docs 设计保持一致。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'work', 'public', '.git']);
// 安全政策在两端仓库共用同一份中英混排文件，不拆分双语副本。
const BILINGUAL_SINGLE_FILE = new Set(['SECURITY.md']);

const docs = [];
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    if (SKIP_DIRS.has(name)) continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) walk(abs);
    else if (name.endsWith('.md')) docs.push(abs);
  }
};
walk(ROOT);

const rel = (abs) => relative(ROOT, abs).split('\\').join('/');
const read = (abs) => readFileSync(abs, 'utf8');
const firstLine = (abs) =>
  read(abs)
    .split(/\r?\n/)
    .find((line) => line.trim() !== '') ?? '';
const docSet = new Set(docs);
const errors = [];

for (const abs of docs) {
  if (read(abs).trim() === '') errors.push(`${rel(abs)}: 文档为空`);
}

for (const abs of docs) {
  const path = rel(abs);
  if (path.endsWith('.en.md') || BILINGUAL_SINGLE_FILE.has(path)) continue;

  const en = `${abs.slice(0, -'.md'.length)}.en.md`;
  if (!docSet.has(en)) {
    errors.push(`${path}: 缺少英文版 ${rel(en)}`);
    continue;
  }

  const zhSwitch = `<h3>简体中文 | <a href="${basename(en)}">English</a></h3>`;
  if (firstLine(abs) !== zhSwitch) errors.push(`${path}: 首行语言切换应为 ${zhSwitch}`);

  const enSwitch = `<h3><a href="${basename(abs)}">简体中文</a> | English</h3>`;
  if (firstLine(en) !== enSwitch) errors.push(`${rel(en)}: 首行语言切换应为 ${enSwitch}`);
}

const LINK_RE = /\]\(([^)\s]+)\)/g;
for (const abs of docs) {
  const isEn = abs.endsWith('.en.md');
  for (const match of read(abs).matchAll(LINK_RE)) {
    const raw = match[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(raw)) continue;
    const target = raw.split('#')[0].split('?')[0];
    if (!target.endsWith('.md')) continue;

    if (isEn && !target.endsWith('.en.md')) {
      errors.push(`${rel(abs)}: 英文文档链接到了中文文档 ${target}`);
    }
    if (!isEn && target.endsWith('.en.md')) {
      errors.push(`${rel(abs)}: 中文文档链接到了英文文档 ${target}`);
    }
    if (!existsSync(resolve(dirname(abs), target))) {
      errors.push(`${rel(abs)}: 文档链接不存在 ${target}`);
    }
  }
}

// --- 旧组织名防回归 / 过时 Issues 声明 / DIVERGENCES 契约完整性 ---

const REPO_ROOT = resolve(ROOT, '..');
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.json',
  '.ts',
  '.mjs',
  '.js',
  '.yml',
  '.yaml',
  '.sh',
  '.lean',
  '.txt',
  '.toml',
]);
// 校验脚本自身必然包含被拦截的字面量（组织名与过时声明），不参与残留扫描。
const SKIP_FILES = new Set(['pnpm-lock.yaml', 'verify-docs.mjs']);

const collectTextFiles = (dir, out) => {
  for (const name of readdirSync(dir).sort()) {
    if (SKIP_DIRS.has(name) || SKIP_FILES.has(name)) continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) collectTextFiles(abs, out);
    else if (TEXT_EXTENSIONS.has(name.slice(name.lastIndexOf('.')))) out.push(abs);
  }
};

const residueFiles = [];
collectTextFiles(ROOT, residueFiles);
if (existsSync(join(REPO_ROOT, '.github'))) {
  collectTextFiles(join(REPO_ROOT, '.github'), residueFiles);
}
residueFiles.push(join(REPO_ROOT, 'README.md'));

const STALE_ISSUES_PATTERNS = [
  /Issues\s*与\s*Discussions\s*在本仓是关闭的/,
  /Issues and Discussions are disabled on\s*purpose/i,
  /disabled on purpose/i,
];

for (const abs of residueFiles) {
  if (!existsSync(abs)) continue;
  const content = read(abs);
  const repoPath = relative(REPO_ROOT, abs).split('\\').join('/');
  if (content.includes('lean-online')) {
    errors.push(`${repoPath}: 残留旧组织名 lean-online（应改为 Qedium）`);
  }
  if (STALE_ISSUES_PATTERNS.some((pattern) => pattern.test(content))) {
    errors.push(`${repoPath}: 含过时的 Issues/Discussions 关闭声明（应改为分流契约）`);
  }
}

const divergenceDocs = [
  join(ROOT, 'docs', 'DIVERGENCES.md'),
  join(ROOT, 'docs', 'DIVERGENCES.en.md'),
];
const divergenceRegistry = join(ROOT, 'scripts', 'lib', 'divergences.ts');
if (!existsSync(divergenceRegistry)) {
  errors.push('scripts/lib/divergences.ts: 有意差异登记簿缺失');
}

const NON_MD_REF_RE = /\]\(([^)\s#?]+\.(?:ts|mjs|js|json|sh|yml|yaml|lean))\)/g;
for (const abs of divergenceDocs) {
  if (!existsSync(abs)) {
    errors.push(`${rel(abs)}: 有意差异登记簿缺失`);
    continue;
  }
  for (const match of read(abs).matchAll(NON_MD_REF_RE)) {
    const target = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) continue;
    if (!existsSync(resolve(dirname(abs), target))) {
      errors.push(`${rel(abs)}: DIVERGENCES 引用不存在 ${target}`);
    }
  }
}

if (existsSync(divergenceRegistry) && existsSync(divergenceDocs[0])) {
  const documentedIds = [...read(divergenceDocs[0]).matchAll(/^##\s+(DIV-\d+)\b/gm)].map(
    (match) => match[1],
  );
  const registeredIds = [...read(divergenceRegistry).matchAll(/id:\s*'(DIV-\d+)'/g)].map(
    (match) => match[1],
  );
  for (const id of documentedIds) {
    if (!registeredIds.includes(id)) {
      errors.push(`docs/DIVERGENCES.md: ${id} 未在 scripts/lib/divergences.ts 登记`);
    }
  }
  for (const id of registeredIds) {
    if (!documentedIds.includes(id)) {
      errors.push(`scripts/lib/divergences.ts: ${id} 缺少 docs/DIVERGENCES.md 登记`);
    }
  }
}

if (errors.length > 0) {
  console.error(`verify-docs: 发现 ${errors.length} 处问题`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(`verify-docs: ${docs.length} 份 Markdown 双语配对与链接校验通过`);
