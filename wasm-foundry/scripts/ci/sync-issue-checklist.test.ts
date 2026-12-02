import { describe, expect, it, vi } from 'vitest';
import {
  applyChecklistMatches,
  extractFallbackIssueNumbers,
  parseCommitCheckDirectives,
  syncIssueChecklists,
} from './sync-issue-checklist.ts';

describe('commit 驱动自动同步 Issue 清单（lean4-wasm sync-issue-checklist）', () => {
  it('能从 Refs / Part of / Closes / Fixes / (#123) 提取兜底 Issue 号', () => {
    expect(
      extractFallbackIssueNumbers('feat(wasm64): harden memory guard\n\nPart of #20\nRefs: #18'),
    ).toEqual([20, 18]);
    expect(extractFallbackIssueNumbers('fix: done (#7)')).toEqual([7]);
  });

  it('能解析显式与隐式 Check:/Done: 指令并保留短 SHA', () => {
    const directives = parseCommitCheckDirectives([
      {
        id: '1234567890abcdef',
        message: 'feat(ci): reduce yaml duplication\n\nCheck: #20 actions, sanitizer',
      },
      {
        id: 'fedcba9876543210',
        message: 'chore: cleanup\n\nRefs: #18\nDone: R2; #20 workflow',
      },
    ]);

    expect(directives).toEqual([
      { issueNumber: 20, keyword: 'actions', shortSha: '1234567' },
      { issueNumber: 20, keyword: 'sanitizer', shortSha: '1234567' },
      { issueNumber: 18, keyword: 'R2', shortSha: 'fedcba9' },
      { issueNumber: 20, keyword: 'workflow', shortSha: 'fedcba9' },
    ]);
  });

  it('优先精确匹配反引号包住的词条，保持幂等且跳过代码块', () => {
    const body = [
      '## Checklist',
      '```markdown',
      '- [ ] workflow',
      '```',
      '- [x] `sanitizer` 已完成 `(0001111)`',
      '- [ ] `workflow_reuse` 抽取复用逻辑',
      '- [ ] `workflow` 清理临时实验流水线',
    ].join('\n');

    const result = applyChecklistMatches(body, [
      { keyword: 'workflow', shortSha: 'abc1234' },
      { keyword: 'sanitizer', shortSha: '9999999' },
      { keyword: 'missing', shortSha: '1111111' },
    ]);

    expect(result.matched.map((item) => item.keyword)).toEqual(['workflow']);
    expect(result.unmatched.map((item) => item.keyword)).toEqual(['sanitizer', 'missing']);
    expect(result.updatedBody).toContain('```markdown\n- [ ] workflow\n```');
    expect(result.updatedBody).toContain('- [x] `workflow` 清理临时实验流水线 `(abc1234)`');
    expect(result.updatedBody).toContain('- [ ] `workflow_reuse` 抽取复用逻辑');

    const secondPass = applyChecklistMatches(result.updatedBody, [
      { keyword: 'workflow', shortSha: 'abc1234' },
    ]);
    expect(secondPass.updatedBody).toBe(result.updatedBody);
    expect(secondPass.matched).toHaveLength(0);
  });

  it('调用 GitHub REST API 更新 Issue 勾选并忽略 PR', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.endsWith('/issues/20') && init?.method === 'GET') {
        return new Response(JSON.stringify({ body: '- [ ] `actions` split\n' }), { status: 200 });
      }
      if (urlStr.endsWith('/issues/17') && init?.method === 'GET') {
        return new Response(JSON.stringify({ body: '- [ ] item', pull_request: { url: '...' } }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const logger = { info: vi.fn(), warn: vi.fn() };
    const res = await syncIssueChecklists({
      eventPayload: {
        commits: [
          {
            id: 'aaaa1111bbbb',
            message: 'feat: sync\n\nCheck: #20 actions; #17 item',
          },
        ],
      },
      repository: 'Qedium/lean4-wasm',
      token: 'test-token',
      fetchImpl: fetchMock,
      logger,
    });

    expect(res.updatedIssues).toEqual([{ issueNumber: 20, matchedCount: 1 }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
