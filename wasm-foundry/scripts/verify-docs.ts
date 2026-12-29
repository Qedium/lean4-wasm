#!/usr/bin/env node
// 文档双语一致性与结构门禁校验：
// 1. X.md 必须有 X.en.md，首行语言切换必须互链；
// 2. 校验根 README.md、wasm-foundry/README*.md 与 wasm-foundry/docs/**/*.md 中所有相对路径 Markdown 链接；
// 3. 两种语言的内部 .md 链接不得串语；
// 4. 校验 wasm-foundry/README.md 与 wasm-foundry/README.en.md 的 ## 标题结构 1:1 对齐；
// 5. 校验根 README.md 必须保留 <!-- Qedium:fork-entry begin / end --> 锚点；
// 6. 校验多语言折叠块 <details><summary>简体中文</summary> 必须置顶。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/entry.ts';

export interface VerifyDocsResult {
  readonly errors: string[];
  readonly docCount: number;
}

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'work', 'public', '.git']);
// 安全政策在两端仓库共用同一份中英混排文件，不拆分双语副本。
const BILINGUAL_SINGLE_FILE = new Set(['SECURITY.md']);

const LINK_RE = /\]\(([^)\s]+)\)/g;
const ZH_FOLD_RE = /<details>\s*<summary>[^<\n]*简体中文[^<\n]*<\/summary>/i;
const FORK_ENTRY_BEGIN = '<!-- Qedium:fork-entry begin';
const FORK_ENTRY_END = '<!-- Qedium:fork-entry end -->';

const read = (abs: string): string => readFileSync(abs, 'utf8');
const stripFencedCode = (text: string): string => text.replace(/```[\s\S]*?```/g, ' ');
const stripCodeAndComments = (text: string): string =>
  stripFencedCode(text)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');

const firstLine = (abs: string): string =>
  read(abs)
    .split(/\r?\n/)
    .find((line) => line.trim() !== '') ?? '';

const extractH2Headings = (content: string): string[] =>
  [...stripFencedCode(content).matchAll(/^##\s+(.+?)\s*$/gm)].map((match) =>
    (match[1] ?? '').trim(),
  );

/**
 * 校验文档双语配对、相对链接、README 标题对齐、根 README fork-entry 锚点与折叠块置顶规范。
 */
export const verifyDocs = (foundryRoot: string = DEFAULT_ROOT): VerifyDocsResult => {
  const repoRoot = resolve(foundryRoot, '..');
  const docs: string[] = [];

  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (SKIP_DIRS.has(name)) continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith('.md')) docs.push(abs);
    }
  };
  walk(foundryRoot);

  const relFoundry = (abs: string): string => relative(foundryRoot, abs).split('\\').join('/');
  const relRepo = (abs: string): string => relative(repoRoot, abs).split('\\').join('/');
  const docSet = new Set(docs);
  const errors: string[] = [];

  // 1. 文档非空校验
  for (const abs of docs) {
    if (read(abs).trim() === '') errors.push(`${relFoundry(abs)}: 文档为空`);
  }

  // 2. 双语配对与首行语言切换校验
  for (const abs of docs) {
    const docPath = relFoundry(abs);
    if (docPath.endsWith('.en.md') || BILINGUAL_SINGLE_FILE.has(docPath)) continue;

    const en = `${abs.slice(0, -'.md'.length)}.en.md`;
    if (!docSet.has(en)) {
      errors.push(`${docPath}: 缺少英文版 ${relFoundry(en)}`);
      continue;
    }

    const zhSwitch = `<h3>简体中文 | <a href="${basename(en)}">English</a></h3>`;
    if (firstLine(abs) !== zhSwitch) errors.push(`${docPath}: 首行语言切换应为 ${zhSwitch}`);

    const enSwitch = `<h3><a href="${basename(abs)}">简体中文</a> | English</h3>`;
    if (firstLine(en) !== enSwitch) errors.push(`${relFoundry(en)}: 首行语言切换应为 ${enSwitch}`);
  }

  // 3. 相对路径 Markdown 链接校验（覆盖根 README.md 与 wasm-foundry 下所有 .md）
  const checkRelativeLinks = (abs: string, label: string, enforceLocaleParity: boolean): void => {
    const isEn = abs.endsWith('.en.md');
    const cleaned = stripFencedCode(read(abs)).replace(/`[^`\n]+`/g, ' ');
    for (const match of cleaned.matchAll(LINK_RE)) {
      const raw = match[1];
      if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(raw)) continue;
      const target = raw.split('#')[0]?.split('?')[0] ?? '';
      if (!target) continue;

      const resolved = resolve(dirname(abs), target);
      if (!existsSync(resolved)) {
        errors.push(`${label}: 相对链接不存在 ${raw}`);
        continue;
      }

      if (enforceLocaleParity && target.endsWith('.md')) {
        const insideFoundry = !relative(foundryRoot, resolved).startsWith('..');
        const targetRel = relFoundry(resolved);
        if (insideFoundry && !BILINGUAL_SINGLE_FILE.has(targetRel)) {
          if (isEn && !target.endsWith('.en.md')) {
            errors.push(`${label}: 英文文档链接到了中文文档 ${target}`);
          }
          if (!isEn && target.endsWith('.en.md')) {
            errors.push(`${label}: 中文文档链接到了英文文档 ${target}`);
          }
        }
      }
    }
  };

  for (const abs of docs) {
    checkRelativeLinks(abs, relFoundry(abs), true);
  }

  // 4. wasm-foundry/README.md 与 README.en.md 的 ## 标题结构 1:1 对齐校验
  const zhReadme = resolve(foundryRoot, 'README.md');
  const enReadme = resolve(foundryRoot, 'README.en.md');
  if (existsSync(zhReadme) && existsSync(enReadme)) {
    const zhHeadings = extractH2Headings(read(zhReadme));
    const enHeadings = extractH2Headings(read(enReadme));
    if (zhHeadings.length === 0 || enHeadings.length === 0) {
      errors.push(
        `README.md / README.en.md: 二级标题（##）不能为空（中文 ${zhHeadings.length} 个，英文 ${enHeadings.length} 个）`,
      );
    } else if (zhHeadings.length !== enHeadings.length) {
      errors.push(
        `README.md / README.en.md: 二级标题（##）结构未 1:1 对齐（中文 ${zhHeadings.length} 个：[${zhHeadings.join(' | ')}]，英文 ${enHeadings.length} 个：[${enHeadings.join(' | ')}]）`,
      );
    }
  }

  // 5. 根 README.md 相对链接与 fork-entry 锚点校验
  const rootReadme = resolve(repoRoot, 'README.md');
  if (existsSync(rootReadme)) {
    checkRelativeLinks(rootReadme, relRepo(rootReadme), false);

    const content = read(rootReadme);
    const beginIdx = content.indexOf(FORK_ENTRY_BEGIN);
    const endIdx = content.indexOf(FORK_ENTRY_END);
    if (beginIdx === -1) {
      errors.push(`README.md: 缺少上游同步锚点 \`${FORK_ENTRY_BEGIN}\``);
    }
    if (endIdx === -1) {
      errors.push(`README.md: 缺少上游同步锚点 \`${FORK_ENTRY_END}\``);
    }
    if (beginIdx !== -1 && endIdx !== -1) {
      if (beginIdx >= endIdx) {
        errors.push('README.md: fork-entry 开始与结束锚点顺序错误');
      } else {
        const beginLineEnd = content.indexOf('-->', beginIdx);
        const inner =
          beginLineEnd !== -1 && beginLineEnd < endIdx
            ? content.slice(beginLineEnd + 3, endIdx).trim()
            : '';
        if (inner === '') {
          errors.push('README.md: fork-entry 区块内容不能为空');
        }
      }
    }
  }

  // 6. 多语言折叠块置顶校验
  const checkTopFold = (abs: string, label: string): void => {
    const cleaned = stripCodeAndComments(read(abs));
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

  for (const abs of docs) checkTopFold(abs, relFoundry(abs));
  const prTemplate = resolve(repoRoot, '.github', 'PULL_REQUEST_TEMPLATE.md');
  if (existsSync(prTemplate)) checkTopFold(prTemplate, '.github/PULL_REQUEST_TEMPLATE.md');

  return { errors, docCount: docs.length };
};

const main = (): void => {
  const { errors, docCount } = verifyDocs(DEFAULT_ROOT);
  if (errors.length > 0) {
    console.error(`verify-docs: 发现 ${errors.length} 处问题`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(`verify-docs: ${docCount} 份 Markdown 双语配对、结构与相对链接校验通过`);
};

if (isMainModule(import.meta.url, process.argv[1])) {
  main();
}
