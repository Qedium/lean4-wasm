// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyNarrative } from './verify-narrative.ts';

const tempDirs: string[] = [];

const makeFixture = (files: Record<string, string | null> = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'verify-narrative-'));
  tempDirs.push(root);
  const base = {
    'README.md': '# Lean Init IDE WASM runtime\n',
    'wasm-foundry/scripts/lib/divergences.ts':
      "export const INTENTIONAL_DIVERGENCES = [{ id: 'DIV-001' }];\n",
    'wasm-foundry/docs/DIVERGENCES.md':
      '<h3>简体中文 | <a href="DIVERGENCES.en.md">English</a></h3>\n\n## DIV-001: simpLoop\n\n[code](../scripts/lib/divergences.ts)\n',
    'wasm-foundry/docs/DIVERGENCES.en.md':
      '<h3><a href="DIVERGENCES.md">简体中文</a> | English</h3>\n\n## DIV-001: simpLoop\n\n[code](../scripts/lib/divergences.ts)\n',
  };
  for (const [relPath, content] of Object.entries({ ...base, ...files })) {
    if (content === null) continue;
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return root;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('verify-narrative 叙事与契约门禁', () => {
  it('干净的仓库通过校验', () => {
    expect(verifyNarrative(makeFixture())).toEqual([]);
  });

  it('拦截旧组织名残留', () => {
    const errors = verifyNarrative(
      makeFixture({
        'README.md': 'see https://github.com/lean-' + 'online/lean4-wasm\n',
      }),
    );
    expect(errors.some((error) => error.includes('旧组织名'))).toBe(true);
  });

  it('拦截「本仓 Issues ' + '已关闭」过时声明', () => {
    const errors = verifyNarrative(
      makeFixture({
        'README.md': '**Issues 与 Discussions ' + '在本仓是关闭的**\n',
      }),
    );
    expect(errors.some((error) => error.includes('过时信息'))).toBe(true);
  });

  it('拦截 wasm-foundry/docs 断链', () => {
    const errors = verifyNarrative(
      makeFixture({
        'wasm-foundry/docs/BROKEN.md': '[missing](does-not-exist.md)\n',
      }),
    );
    expect(errors.some((error) => error.includes('does-not-exist.md'))).toBe(true);
  });

  it('拦截 DIV-ID 与代码登记不一致', () => {
    const errors = verifyNarrative(
      makeFixture({
        'wasm-foundry/docs/DIVERGENCES.md': '## DIV-999: stale\n',
        'wasm-foundry/docs/DIVERGENCES.en.md': '## DIV-999: stale\n',
      }),
    );
    expect(errors.some((error) => error.includes('缺少代码中已登记的 DIV-001'))).toBe(true);
    expect(errors.some((error) => error.includes('DIV-999 未在 divergences.ts 登记'))).toBe(true);
  });

  it('拦截 README 与 ISSUE_TEMPLATE Discussions 入口失步及已关闭工单回流', () => {
    const ok = verifyNarrative(
      makeFixture({
        '.github/ISSUE_TEMPLATE/config.yml':
          'contact_links:\n  - url: https://github.com/Qedium/lean-init-ide/discussions\n',
        'README.md': [
          'https://github.com/Qedium/lean-init-ide/discussions',
          'https://github.com/Qedium/lean-init-ide/discussions/74',
          'https://github.com/Qedium/lean-init-ide/discussions/154',
          'https://github.com/Qedium/lean-init-ide/discussions/155',
        ].join('\n'),
      }),
    );
    expect(ok).toEqual([]);

    const bad = verifyNarrative(
      makeFixture({
        '.github/ISSUE_TEMPLATE/config.yml':
          'contact_links:\n  - url: https://github.com/Qedium/lean-init-ide/discussions\n',
        'README.md': 'https://github.com/Qedium/lean-init-ide/issues/97\n',
      }),
    );
    expect(bad.some((error) => error.includes('issues/97'))).toBe(true);
    expect(bad.some((error) => error.includes('discussions/154'))).toBe(true);
  });
});
