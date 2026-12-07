#!/usr/bin/env node
// 文档双语一致性校验：X.md 必须有 X.en.md，首行语言切换必须互链，
// 两种语言的内部 .md 链接不得串语，且所有相对文档链接必须存在。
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

const ZH_FOLD_RE = /<details>\s*<summary>[^<\n]*简体中文[^<\n]*<\/summary>/i;
const checkTopFold = (abs, label) => {
  const cleaned = read(abs)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
  const match = ZH_FOLD_RE.exec(cleaned);
  if (!match) return;
  const before = cleaned.slice(0, match.index);
  const beforeEnWords =
    before
      .replace(/https?:\/\/[^\s)>]+/g, ' ')
      .replace(/<\/?[A-Za-z][A-Za-z0-9-]*\b[^>]*>/g, ' ')
      .match(/\b[A-Za-z]{3,}\b/g) ?? [];
  if (/^##\s+/m.test(before) || beforeEnWords.length >= 3) {
    errors.push(
      `${label}: 多语言折叠块 <details><summary>简体中文</summary> 必须置顶，不得塞在正文下方`,
    );
  }
};

for (const abs of docs) checkTopFold(abs, rel(abs));
const prTemplate = resolve(ROOT, '..', '.github', 'PULL_REQUEST_TEMPLATE.md');
if (existsSync(prTemplate)) checkTopFold(prTemplate, '.github/PULL_REQUEST_TEMPLATE.md');

if (errors.length > 0) {
  console.error(`verify-docs: 发现 ${errors.length} 处问题`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(`verify-docs: ${docs.length} 份 Markdown 双语配对与链接校验通过`);
