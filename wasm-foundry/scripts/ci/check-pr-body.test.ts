import { describe, expect, it } from 'vitest';
import { evaluatePrBody } from './check-pr-body.ts';

describe('PR 描述双语与防摆设门禁（check-pr-body）', () => {
  it('已如实填写中文折叠置顶 + 英文摘要与勾选验证项的 PR 描述应当放行', () => {
    const valid = [
      '<details>',
      '<summary>简体中文</summary>',
      '',
      '为云端低内存沙箱补充边界说明并在 PreToolUse 拦截大体积 `wasm-opt`。',
      '</details>',
      '',
      '## Summary',
      '',
      'Add cloud sandbox guardrails and block heavy local `wasm-opt` runs in PreToolUse.',
      '',
      '## Verification',
      '',
      '- [x] `pnpm run lint`',
      '- [ ] Heavy C++ build delegated to GitHub Actions',
    ].join('\n');

    expect(evaluatePrBody({ body: valid, author: 'alice' }).ok).toBe(true);
  });

  it('将简体中文折叠块塞在英文 Summary 下方的 PR 描述应当被拦截', () => {
    const bottomFold = [
      '## Summary',
      '',
      'Add cloud sandbox guardrails and block heavy local `wasm-opt` runs in PreToolUse.',
      '',
      '<details>',
      '<summary>简体中文</summary>',
      '',
      '为云端低内存沙箱补充边界说明并在 PreToolUse 拦截大体积 `wasm-opt`。',
      '</details>',
      '',
      '## Verification',
      '',
      '- [x] `pnpm run lint`',
    ].join('\n');

    const res = evaluatePrBody({ body: bottomFold, author: 'alice' });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('必须置顶'))).toBe(true);
  });

  it('仅英文或仅中文（即便行内代码含英文命令）的单语 PR 描述均应拦截', () => {
    const englishOnly = [
      '## Summary',
      '',
      'Fix stack index invalidation across emplace_back in ir_interpreter.cpp.',
      '',
      '- [x] `pnpm test`',
    ].join('\n');
    const enRes = evaluatePrBody({ body: englishOnly, author: 'alice' });
    expect(enRes.ok).toBe(false);
    expect(enRes.errors.some((e) => e.includes('缺少简体中文'))).toBe(true);

    const chineseOnlyWithCode = [
      '## 变更摘要',
      '',
      '修复了一个边界条件问题并补充了单测。',
      '',
      '## 验证方式',
      '',
      '- [x] `pnpm run lint`',
      '- [x] `pnpm test`',
    ].join('\n');
    const zhRes = evaluatePrBody({ body: chineseOnlyWithCode, author: 'alice' });
    expect(zhRes.ok).toBe(false);
    expect(zhRes.errors.some((e) => e.includes('缺少英文正文'))).toBe(true);

    const emptyZhDetails = [
      '<details>',
      '<summary>简体中文</summary>',
      '',
      '</details>',
      '',
      '## Summary',
      '',
      'Enforce bilingual PR descriptions in CI.',
      '',
      '- [x] `pnpm test`',
    ].join('\n');
    const detailsRes = evaluatePrBody({ body: emptyZhDetails, author: 'alice' });
    expect(detailsRes.ok).toBe(false);
    expect(detailsRes.errors.some((e) => e.includes('折叠块不能为空'))).toBe(true);
  });

  it('空描述、模板占位注释未清、空变更摘要或全空复选框均应拦截', () => {
    expect(evaluatePrBody({ body: '', author: 'alice' }).ok).toBe(false);
    expect(evaluatePrBody({ body: '<!<!-- x -->-- hidden -->', author: 'alice' }).ok).toBe(false);

    const untouchedTemplate = [
      '## Summary',
      '<!-- Describe what changed, why it matters, and any runtime/ABI impact in English. -->',
      '- [ ] `pnpm test`',
    ].join('\n');
    const templateRes = evaluatePrBody({ body: untouchedTemplate, author: 'alice' });
    expect(templateRes.ok).toBe(false);
    expect(templateRes.errors.some((e) => e.includes('占位文字'))).toBe(true);

    const emptySummary = [
      '## Summary',
      '',
      '## Related',
      'Closes #14 and syncs docs. 同步文档。',
      '- [x] `pnpm run lint`',
    ].join('\n');
    const summaryRes = evaluatePrBody({ body: emptySummary, author: 'alice' });
    expect(summaryRes.ok).toBe(false);
    expect(summaryRes.errors.some((e) => e.includes('变更摘要'))).toBe(true);

    const allUnchecked = [
      '## Summary',
      'Fix a boundary condition and add unit tests. 修复边界条件并补充单测。',
      '- [ ] `pnpm run lint`',
      '- [ ] `pnpm test`',
    ].join('\n');
    const checkboxRes = evaluatePrBody({ body: allUnchecked, author: 'alice' });
    expect(checkboxRes.ok).toBe(false);
    expect(checkboxRes.errors.some((e) => e.includes('未勾选'))).toBe(true);
  });

  it('自动化依赖机器人（dependabot / renovate / github-actions）默认跳过', () => {
    expect(evaluatePrBody({ body: '', author: 'dependabot[bot]' })).toEqual({
      ok: true,
      skipped: true,
      errors: [],
    });
    expect(evaluatePrBody({ body: '', author: 'renovate[bot]' }).skipped).toBe(true);
    expect(evaluatePrBody({ body: '', author: 'github-actions[bot]' }).skipped).toBe(true);
  });
});
