// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyDocs } from './verify-docs.ts';

const tempDirs: string[] = [];

const makeFixture = (files: Record<string, string | null> = {}) => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'verify-docs-'));
  tempDirs.push(repoRoot);
  const base = {
    'README.md': [
      '<!-- Qedium:fork-entry begin · 保留本区块 -->',
      '# lean4-wasm',
      '',
      'See [foundry](wasm-foundry/README.md) and [en](wasm-foundry/README.en.md).',
      '<!-- Qedium:fork-entry end -->',
      '',
      'Upstream content.',
    ].join('\n'),
    'wasm-foundry/README.md': [
      '<h3>简体中文 | <a href="README.en.md">English</a></h3>',
      '',
      '# lean4-wasm',
      '',
      '## 架构分层',
      '',
      '见 [docs/GUIDE.md](docs/GUIDE.md) 与 [config/runtime.json](config/runtime.json)。',
      '',
      '## 本地命令',
      '',
      '```bash',
      '## comment inside code fence should be ignored',
      'pnpm run verify:docs',
      '```',
    ].join('\n'),
    'wasm-foundry/README.en.md': [
      '<h3><a href="README.md">简体中文</a> | English</h3>',
      '',
      '# lean4-wasm',
      '',
      '## Architecture Layers',
      '',
      'See [docs/GUIDE.en.md](docs/GUIDE.en.md) and [config/runtime.json](config/runtime.json).',
      '',
      '## Local Commands',
      '',
      '```bash',
      'pnpm run verify:docs',
      '```',
    ].join('\n'),
    'wasm-foundry/config/runtime.json': '{}\n',
    'wasm-foundry/docs/GUIDE.md':
      '<h3>简体中文 | <a href="GUIDE.en.md">English</a></h3>\n\n# 指南\n',
    'wasm-foundry/docs/GUIDE.en.md':
      '<h3><a href="GUIDE.md">简体中文</a> | English</h3>\n\n# Guide\n',
  };

  for (const [relPath, content] of Object.entries({ ...base, ...files })) {
    if (content === null) continue;
    const full = join(repoRoot, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return join(repoRoot, 'wasm-foundry');
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('verify-docs 文档双语与结构门禁', () => {
  it('干净的仓库通过校验', () => {
    const result = verifyDocs(makeFixture());
    expect(result.errors).toEqual([]);
    expect(result.docCount).toBe(4);
  });

  it('拦截根 README.md 中的相对路径死链', () => {
    const foundryRoot = makeFixture({
      'README.md': [
        '<!-- Qedium:fork-entry begin -->',
        'See [broken](wasm-foundry/MISSING.md).',
        '<!-- Qedium:fork-entry end -->',
      ].join('\n'),
    });
    const { errors } = verifyDocs(foundryRoot);
    expect(
      errors.some((error) => error.includes('README.md') && error.includes('MISSING.md')),
    ).toBe(true);
  });

  it('拦截 wasm-foundry 文档中的非 .md 相对路径死链', () => {
    const foundryRoot = makeFixture({
      'wasm-foundry/docs/GUIDE.md':
        '<h3>简体中文 | <a href="GUIDE.en.md">English</a></h3>\n\n[missing](../scripts/nope.ts)\n',
    });
    const { errors } = verifyDocs(foundryRoot);
    expect(errors.some((error) => error.includes('scripts/nope.ts'))).toBe(true);
  });

  it('拦截 wasm-foundry/README.md 与 README.en.md 的 ## 标题结构失步', () => {
    const foundryRoot = makeFixture({
      'wasm-foundry/README.en.md': [
        '<h3><a href="README.md">简体中文</a> | English</h3>',
        '',
        '# lean4-wasm',
        '',
        '## Architecture Layers',
      ].join('\n'),
    });
    const { errors } = verifyDocs(foundryRoot);
    expect(errors.some((error) => error.includes('二级标题（##）结构未 1:1 对齐'))).toBe(true);
  });

  it('拦截根 README.md 缺失或错序的 fork-entry 锚点', () => {
    const missingAnchors = verifyDocs(
      makeFixture({
        'README.md': '# lean4-wasm\n\nNo fork-entry anchors.\n',
      }),
    );
    expect(missingAnchors.errors.some((error) => error.includes('fork-entry begin'))).toBe(true);
    expect(missingAnchors.errors.some((error) => error.includes('fork-entry end'))).toBe(true);

    const reversedAnchors = verifyDocs(
      makeFixture({
        'README.md': '<!-- Qedium:fork-entry end -->\n<!-- Qedium:fork-entry begin -->\n',
      }),
    );
    expect(reversedAnchors.errors.some((error) => error.includes('顺序错误'))).toBe(true);
  });

  it('拦截双语文档串语链接与未置顶的简体中文折叠块', () => {
    const foundryRoot = makeFixture({
      'wasm-foundry/docs/GUIDE.en.md':
        '<h3><a href="GUIDE.md">简体中文</a> | English</h3>\n\nSee [zh](GUIDE.md).\n',
      '.github/PULL_REQUEST_TEMPLATE.md':
        '## Summary\n\nEnglish text before fold.\n\n<details><summary>简体中文</summary>说明</details>\n',
    });
    const { errors } = verifyDocs(foundryRoot);
    expect(errors.some((error) => error.includes('英文文档链接到了中文文档'))).toBe(true);
    expect(errors.some((error) => error.includes('必须置顶'))).toBe(true);
  });
});
