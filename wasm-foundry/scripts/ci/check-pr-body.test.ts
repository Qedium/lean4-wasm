import { describe, expect, it } from 'vitest';
import { evaluatePrBody } from './check-pr-body.ts';

describe('PR 描述防摆设门禁（check-pr-body）', () => {
  it('已如实填写变更摘要与勾选验证项的 PR 描述应当放行', () => {
    const valid = [
      '## 变更摘要',
      '',
      '为云端低内存沙箱补充 AGENTS 边界说明并在 PreToolUse 拦截大体积 wasm-opt。',
      '',
      '## 验证方式',
      '',
      '- [x] `pnpm run lint`',
      '- [ ] 真机浏览器回归（由 CI 执行）',
    ].join('\n');

    expect(evaluatePrBody({ body: valid, author: 'alice' }).ok).toBe(true);
    expect(
      evaluatePrBody({
        body: 'Fix stack index invalidation across emplace_back in ir_interpreter.cpp.',
        author: 'alice',
      }).ok,
    ).toBe(true);
  });

  it('空描述、模板占位注释未清、空变更摘要或全空复选框均应拦截', () => {
    expect(evaluatePrBody({ body: '', author: 'alice' }).ok).toBe(false);
    expect(evaluatePrBody({ body: '<!<!-- x -->-- hidden -->', author: 'alice' }).ok).toBe(false);

    const untouchedTemplate = [
      '<!-- 一段话说清楚：改了什么、为什么改、用户能感知到什么变化 -->',
      '## 变更摘要',
      '<!-- 一段话说清楚：改了什么、为什么改、用户能感知到什么变化 -->',
      '- [ ] `pnpm test`',
    ].join('\n');
    const templateRes = evaluatePrBody({ body: untouchedTemplate, author: 'alice' });
    expect(templateRes.ok).toBe(false);
    expect(templateRes.errors.some((e) => e.includes('占位文字'))).toBe(true);

    const emptySummary = ['## 变更摘要', '', '## 关联', 'Closes #14', '- [x] `pnpm run lint`'].join(
      '\n',
    );
    const summaryRes = evaluatePrBody({ body: emptySummary, author: 'alice' });
    expect(summaryRes.ok).toBe(false);
    expect(summaryRes.errors.some((e) => e.includes('变更摘要'))).toBe(true);

    const allUnchecked = [
      '## 变更摘要',
      '修复了一个边界条件问题，补充了单测。',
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
  });
});
