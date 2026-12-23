/**
 * PR 描述双语与防摆设门禁（PR Body Gate）：
 * 防止云端或本地 Agent 提 PR 时提交未填写的模板、空描述、全空复选框或单语描述；
 * 强制要求非机器人 PR 正文同时包含英文说明与简体中文说明；若使用 `<details><summary>简体中文</summary>` 折叠块，必须置顶在英文正文 / `## Summary` 之前。
 * 带有 `human:fast-track` 标签的人类快速通道 PR 可豁免严格双语/复选框格式校验。
 */
import { optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';

const BOT_AUTHORS = new Set(['dependabot[bot]', 'renovate[bot]', 'github-actions[bot]']);

export const FAST_TRACK_LABEL = 'human:fast-track';

const TEMPLATE_PLACEHOLDERS = [
  '一段话说清楚：改了什么、为什么改、用户能感知到什么变化',
  'Describe what changed, why it matters, and any runtime/ABI impact in English.',
  'Describe what changed, why it matters, and any user-visible impact in English.',
  '用简体中文简述改了什么、为什么改',
  '# Read this section before submitting',
  'This PR <short changelog summary',
  'Closes <`RFC` or `bug` issue number',
  'Remove this section, up to and including the',
] as const;

export interface PrBodyVerdict {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly fastTrack?: boolean;
  readonly errors: readonly string[];
}

export const parsePrLabels = (rawJson?: string, rawCsv?: string): string[] => {
  const labels: string[] = [];
  const trimmedJson = (rawJson ?? '').trim();
  if (trimmedJson) {
    try {
      const parsed = JSON.parse(trimmedJson) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') {
            if (item.trim()) labels.push(item.trim());
          } else if (item && typeof item === 'object' && 'name' in item) {
            const name = String((item as { name?: unknown }).name ?? '').trim();
            if (name) labels.push(name);
          }
        }
      }
    } catch {
      // Ignore malformed JSON and fall back to CSV parsing if provided.
    }
  }
  const trimmedCsv = (rawCsv ?? '').trim();
  if (trimmedCsv) {
    for (const part of trimmedCsv.split(/[,\r\n]+/)) {
      const label = part.trim();
      if (label) labels.push(label);
    }
  }
  return [...new Set(labels)];
};

const hasFastTrackLabel = (labels: readonly string[] | undefined): boolean =>
  (labels ?? []).some((label) => label.trim().toLowerCase() === FAST_TRACK_LABEL);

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

/** 去掉代码块、行内代码、URL 与 HTML 标签，避免命令/链接里的英文字母冒充英文正文。 */
const stripNonProseTokens = (text: string): string =>
  text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/https?:\/\/[^\s)>]+/g, ' ')
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*\b[^>]*>/g, ' ');

const countNonWhitespace = (text: string): number => text.replace(/\s+/g, '').length;

const SUMMARY_HEADING_RE = /^##\s+(?:变更摘要|Summary)(?=$|\s)/im;
const ZH_DETAILS_RE =
  /<details>\s*<summary>[^<\n]*简体中文[^<\n]*<\/summary>([\s\S]*?)<\/details>/i;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;
const ENGLISH_WORD_RE = /\b[A-Za-z]{3,}\b/g;

const MIN_ENGLISH_WORDS = 3;
const MIN_CHINESE_CHARS = 4;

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
  readonly labels?: readonly string[];
}): PrBodyVerdict => {
  const author = (options.author ?? '').trim().toLowerCase();
  if (author && BOT_AUTHORS.has(author)) {
    return { ok: true, skipped: true, errors: [] };
  }

  if (hasFastTrackLabel(options.labels)) {
    return { ok: true, skipped: true, fastTrack: true, errors: [] };
  }

  const rawBody = options.body ?? '';
  const errors: string[] = [];

  const stripped = stripHtmlComments(rawBody);
  for (const placeholder of TEMPLATE_PLACEHOLDERS) {
    if (stripped.includes(placeholder)) {
      errors.push(`PR 描述仍残留未填写的默认模板占位文字：「${placeholder}」`);
      break;
    }
  }

  if (countNonWhitespace(stripped) < 15) {
    errors.push('PR 描述不能为空（去掉注释后至少需要 15 个非空白字符说明改动原因与内容）。');
  }

  if (SUMMARY_HEADING_RE.test(stripped)) {
    const summaryContent = extractSummarySection(stripped) ?? '';
    if (countNonWhitespace(summaryContent) < 10) {
      errors.push('PR 描述中的「变更摘要 / Summary」章节不能为空（至少需要 10 个非空白字符）。');
    }
  }

  const proseOnly = stripNonProseTokens(stripped);
  const englishWords = proseOnly.match(ENGLISH_WORD_RE) ?? [];
  const chineseChars = proseOnly.match(CJK_CHAR_RE) ?? [];

  if (englishWords.length < MIN_ENGLISH_WORDS) {
    errors.push(
      'PR 描述缺少英文正文内容（面向国际社区需提供英文摘要与变更要点，建议顶部放 `<details><summary>简体中文</summary>` 折叠块，随后紧接英文 `## Summary`）。',
    );
  }

  if (chineseChars.length < MIN_CHINESE_CHARS) {
    errors.push(
      'PR 描述缺少简体中文说明（请补充中文摘要，建议置顶放在 `<details><summary>简体中文</summary>...</details>` 折叠块中）。',
    );
  }

  const zhDetailsMatch = ZH_DETAILS_RE.exec(stripped);
  if (zhDetailsMatch) {
    const innerZh = (stripNonProseTokens(zhDetailsMatch[1] ?? '').match(CJK_CHAR_RE) ?? []).length;
    if (innerZh < MIN_CHINESE_CHARS) {
      errors.push('PR 描述中的 `<details><summary>简体中文</summary>` 折叠块不能为空或过短。');
    }
    const beforeDetails = stripped.slice(0, zhDetailsMatch.index);
    const beforeEnglishWords = stripNonProseTokens(beforeDetails).match(ENGLISH_WORD_RE) ?? [];
    if (SUMMARY_HEADING_RE.test(beforeDetails) || beforeEnglishWords.length >= MIN_ENGLISH_WORDS) {
      errors.push(
        'PR 描述中的 `<details><summary>简体中文</summary>` 折叠块必须置顶（放在 `## Summary` 与英文正文之前），不得塞在正文下方。',
      );
    }
  }

  const hasAnyCheckbox = /^\s*[-*]\s+\[[ xX]\]/m.test(stripped);
  const hasCheckedBox = /^\s*[-*]\s+\[[xX]\]/m.test(stripped);
  if (!hasCheckedBox) {
    if (hasAnyCheckbox) {
      errors.push(
        'PR 描述包含验证/自查复选框，但全部为未勾选 `[ ]`；请如实勾选已完成项 `[x]`（或说明原因）。',
      );
    } else {
      errors.push(
        'PR 描述缺少已勾选的验证/自查复选框 `- [x]`（禁止删光复选框以绕过验证清单）；请如实列出并勾选已完成项 `[x]`。',
      );
    }
  }

  return { ok: errors.length === 0, errors };
};

const SPEC: Record<string, FlagSpec> = {
  author: { kind: 'string', valueName: 'login' },
  'labels-json': { kind: 'string', valueName: 'json' },
  labels: { kind: 'string', valueName: 'csv' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const body = process.env.PR_BODY ?? '';
  const author = optionalString(parsed, 'author') ?? process.env.PR_AUTHOR ?? '';
  const labels = parsePrLabels(
    optionalString(parsed, 'labels-json') ?? process.env.PR_LABELS_JSON,
    optionalString(parsed, 'labels') ?? process.env.PR_LABELS,
  );
  const verdict = evaluatePrBody({ body, author, labels });

  if (verdict.skipped) {
    if (verdict.fastTrack) {
      process.stdout.write(
        `PR Body Gate: 已检测到 \`${FAST_TRACK_LABEL}\` 标签，放行快速通道 PR 描述格式检查。\n`,
      );
      return;
    }
    process.stdout.write(`PR Body Gate: 已跳过自动化机器人（${author}）。\n`);
    return;
  }

  if (!verdict.ok) {
    process.stderr.write('[PR Body Gate Blocked] 请完善双语 PR 描述后再合入：\n');
    for (const err of verdict.errors) {
      process.stderr.write(`  - ${err}\n`);
    }
    process.stderr.write(
      '提示：直接在 GitHub 页面编辑并保存 PR 描述后，Workflow 会自动重跑本检查。\n',
    );
    process.exit(1);
  }

  process.stdout.write(
    'PR Body Gate: 通过（PR 描述已包含英汉双语说明，无模板摆设或全空复选框）。\n',
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
