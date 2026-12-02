/**
 * PR 描述防摆设门禁（PR Body Gate）：
 * 防止云端或本地 Agent 提 PR 时直接提交未填写的 PR 模板、空描述或全空复选框。
 */
import { optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';

const BOT_AUTHORS = new Set(['dependabot[bot]', 'renovate[bot]', 'github-actions[bot]']);

const TEMPLATE_PLACEHOLDERS = [
  '一段话说清楚：改了什么、为什么改、用户能感知到什么变化',
  '# Read this section before submitting',
  'This PR <short changelog summary',
  'Closes <`RFC` or `bug` issue number',
  'Remove this section, up to and including the',
] as const;

export interface PrBodyVerdict {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly errors: readonly string[];
}

const stripHtmlComments = (raw: string): string => {
  let cur = raw;
  for (;;) {
    const start = cur.indexOf('<!--');
    if (start === -1) break;
    const end = cur.indexOf('-->', start + 4);
    if (end === -1) {
      cur = cur.slice(0, start);
      break;
    }
    cur = cur.slice(0, start) + cur.slice(end + 3);
  }
  return cur;
};

const countNonWhitespace = (text: string): number => text.replace(/\s+/g, '').length;

const SUMMARY_HEADING_RE = /^##\s+(?:变更摘要|Summary)(?=$|\s)/im;

const extractSummarySection = (strippedBody: string): string | null => {
  const match = /^##\s+(?:变更摘要|Summary)(?=$|\s)[^\r\n]*\r?\n([\s\S]*)/im.exec(strippedBody);
  if (!match) return null;
  const afterHeading = match[1] ?? '';
  const nextHeadingIdx = afterHeading.search(/^##\s+/m);
  return nextHeadingIdx >= 0 ? afterHeading.slice(0, nextHeadingIdx) : afterHeading;
};

export const evaluatePrBody = (options: {
  readonly body: string;
  readonly author?: string;
}): PrBodyVerdict => {
  const author = (options.author ?? '').trim().toLowerCase();
  if (author && BOT_AUTHORS.has(author)) {
    return { ok: true, skipped: true, errors: [] };
  }

  const rawBody = options.body ?? '';
  const errors: string[] = [];

  for (const placeholder of TEMPLATE_PLACEHOLDERS) {
    if (rawBody.includes(placeholder)) {
      errors.push(`PR 描述仍残留未填写的默认模板占位文字：「${placeholder}」`);
      break;
    }
  }

  const stripped = stripHtmlComments(rawBody);
  if (countNonWhitespace(stripped) < 15) {
    errors.push('PR 描述不能为空（去掉注释后至少需要 15 个非空白字符说明改动原因与内容）。');
  }

  if (SUMMARY_HEADING_RE.test(stripped)) {
    const summaryContent = extractSummarySection(stripped) ?? '';
    if (countNonWhitespace(summaryContent) < 10) {
      errors.push('PR 描述中的「变更摘要 / Summary」章节不能为空（至少需要 10 个非空白字符）。');
    }
  }

  const hasAnyCheckbox = /^\s*[-*]\s+\[[ xX]\]/m.test(stripped);
  const hasCheckedBox = /^\s*[-*]\s+\[[xX]\]/m.test(stripped);
  if (hasAnyCheckbox && !hasCheckedBox) {
    errors.push(
      'PR 描述包含验证/自查复选框，但全部为未勾选 `[ ]`；请如实勾选已完成项 `[x]`（或说明原因）。',
    );
  }

  return { ok: errors.length === 0, errors };
};

const SPEC: Record<string, FlagSpec> = {
  author: { kind: 'string', valueName: 'login' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const body = process.env.PR_BODY ?? '';
  const author = optionalString(parsed, 'author') ?? process.env.PR_AUTHOR ?? '';
  const verdict = evaluatePrBody({ body, author });

  if (verdict.skipped) {
    process.stdout.write(`PR Body Gate: 已跳过自动化机器人（${author}）。\n`);
    return;
  }

  if (!verdict.ok) {
    process.stderr.write('[PR Body Gate Blocked] 请完善 PR 描述后再合入：\n');
    for (const err of verdict.errors) {
      process.stderr.write(`  - ${err}\n`);
    }
    process.stderr.write(
      '提示：直接在 GitHub 页面编辑并保存 PR 描述后，Workflow 会自动重跑本检查。\n',
    );
    process.exit(1);
  }

  process.stdout.write('PR Body Gate: 通过（PR 描述已填写完整，无模板摆设或全空复选框）。\n');
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
