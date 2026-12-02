import { readFileSync } from 'node:fs';
import { isMainModule } from '../lib/entry.ts';

export interface CommitInfo {
  readonly id?: string;
  readonly sha?: string;
  readonly message?: string;
}

export interface CheckDirective {
  readonly issueNumber: number;
  readonly keyword: string;
  readonly shortSha: string;
}

export interface ChecklistItem {
  readonly keyword: string;
  readonly shortSha?: string;
}

export interface ChecklistMatch {
  readonly lineIndex: number;
  readonly keyword: string;
  readonly shortSha: string;
}

export interface ApplyChecklistResult {
  readonly updatedBody: string;
  readonly matched: ChecklistMatch[];
  readonly unmatched: Array<{ keyword: string; shortSha: string }>;
}

export interface PushEventPayload {
  readonly commits?: CommitInfo[];
  readonly head_commit?: CommitInfo | null;
}

export interface SyncLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface SyncIssueChecklistsParams {
  readonly eventPayload: PushEventPayload;
  readonly repository: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: SyncLogger;
}

export interface SyncIssueResult {
  readonly updatedIssues: Array<{ issueNumber: number; matchedCount: number }>;
}

const ISSUE_REF_PATTERN =
  /\b(?:Refs|Ref|Part\s+of|Closes|Close|Fixes|Fix|Relates\s+to)\s*:?\s*#(\d+)\b/gi;
const PAREN_ISSUE_PATTERN = /\(#(\d+)\)/g;
const DIRECTIVE_LINE_PATTERN = /^\s*(?:Check|Done|Checklist)\s*:\s*(.+)$/i;
const SEGMENT_ISSUE_PREFIX_PATTERN = /^#(\d+)\s*(?:[:：-]\s*)?(.*)$/;
const UNCHECKED_LINE_PATTERN = /^(\s*[-*]\s+)\[ \](\s+.*)$/;
const CHECKBOX_LINE_PATTERN = /^(\s*[-*]\s+)\[([ xX])\](\s+.*)$/;
const BACKTICK_SPAN_PATTERN = /`([^`]+)`/g;
const CODE_FENCE_PATTERN = /^\s*```/;

export function extractFallbackIssueNumbers(message: string): number[] {
  const numbers = new Set<number>();
  for (const pattern of [ISSUE_REF_PATTERN, PAREN_ISSUE_PATTERN]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(message)) !== null) {
      const parsed = Number.parseInt(match[1] ?? '', 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        numbers.add(parsed);
      }
    }
  }
  return [...numbers];
}

export function parseCommitCheckDirectives(commits: readonly CommitInfo[]): CheckDirective[] {
  const directives: CheckDirective[] = [];

  for (const commit of commits) {
    const rawSha = String(commit.id ?? commit.sha ?? '').trim();
    const shortSha = rawSha.slice(0, 7);
    const message = String(commit.message ?? '');
    if (!message.trim()) continue;

    const fallbackIssues = extractFallbackIssueNumbers(message);
    for (const line of message.split(/\r?\n/)) {
      const lineMatch = DIRECTIVE_LINE_PATTERN.exec(line);
      if (!lineMatch) continue;

      const segments = (lineMatch[1] ?? '')
        .split(/[;；]/)
        .map((segment) => segment.trim())
        .filter(Boolean);

      for (const segment of segments) {
        const issueMatch = SEGMENT_ISSUE_PREFIX_PATTERN.exec(segment);
        const targetIssues = issueMatch
          ? [Number.parseInt(issueMatch[1] ?? '', 10)]
          : fallbackIssues;
        const keywordText = issueMatch ? (issueMatch[2] ?? '') : segment;
        if (targetIssues.length === 0) continue;

        const keywords = keywordText
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter(Boolean);

        for (const issueNumber of targetIssues) {
          for (const keyword of keywords) {
            directives.push({ issueNumber, keyword, shortSha });
          }
        }
      }
    }
  }

  return directives;
}

export function applyChecklistMatches(
  issueBody: string,
  items: readonly ChecklistItem[],
): ApplyChecklistResult {
  const eol = issueBody.includes('\r\n') ? '\r\n' : '\n';
  const lines = issueBody.split(/\r?\n/);

  interface CandidateLine {
    readonly lineIndex: number;
    readonly checked: boolean;
    readonly rest: string;
    readonly lowerRest: string;
    readonly backtickTokens: string[];
  }

  const candidates: CandidateLine[] = [];
  const allChecklistItems: CandidateLine[] = [];
  let inCodeFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (CODE_FENCE_PATTERN.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const match = CHECKBOX_LINE_PATTERN.exec(line);
    if (!match) continue;

    const checked = (match[2] ?? '').toLowerCase() === 'x';
    const rest = match[3] ?? '';
    const backtickTokens: string[] = [];
    BACKTICK_SPAN_PATTERN.lastIndex = 0;
    let tokenMatch: RegExpExecArray | null;
    while ((tokenMatch = BACKTICK_SPAN_PATTERN.exec(rest)) !== null) {
      backtickTokens.push((tokenMatch[1] ?? '').trim().toLowerCase());
    }

    const entry: CandidateLine = {
      lineIndex: i,
      checked,
      rest,
      lowerRest: rest.toLowerCase(),
      backtickTokens,
    };
    allChecklistItems.push(entry);
    if (!checked) {
      candidates.push(entry);
    }
  }

  const assigned = new Map<number, string>();
  const matched: ChecklistMatch[] = [];
  const unmatched: Array<{ keyword: string; shortSha: string }> = [];

  for (const item of items) {
    const keyword = item.keyword.trim();
    const shortSha = String(item.shortSha ?? '').trim();
    if (!keyword) continue;

    const lowerKeyword = keyword.toLowerCase();
    const hasExactBacktickLine = allChecklistItems.some((entry) =>
      entry.backtickTokens.includes(lowerKeyword),
    );
    let target = candidates.find(
      (candidate) =>
        !assigned.has(candidate.lineIndex) && candidate.backtickTokens.includes(lowerKeyword),
    );
    if (!target && !hasExactBacktickLine) {
      target = candidates.find(
        (candidate) =>
          !assigned.has(candidate.lineIndex) && candidate.lowerRest.includes(lowerKeyword),
      );
    }

    if (!target) {
      unmatched.push({ keyword, shortSha });
      continue;
    }

    assigned.set(target.lineIndex, shortSha);
    matched.push({ lineIndex: target.lineIndex, keyword, shortSha });
  }

  const nextLines = lines.map((line, index) => {
    if (!assigned.has(index)) return line;
    const shortSha = assigned.get(index) ?? '';
    const match = UNCHECKED_LINE_PATTERN.exec(line);
    if (!match) return line;
    const rest = match[2] ?? '';
    const shaSuffix = shortSha && !rest.includes(`(${shortSha})`) ? ` \`(${shortSha})\`` : '';
    return `${match[1] ?? '- '}[x]${rest}${shaSuffix}`;
  });

  return {
    updatedBody: nextLines.join(eol),
    matched,
    unmatched,
  };
}

export async function syncIssueChecklists({
  eventPayload,
  repository,
  token,
  fetchImpl = fetch,
  logger = console,
}: SyncIssueChecklistsParams): Promise<SyncIssueResult> {
  const commits = Array.isArray(eventPayload.commits)
    ? eventPayload.commits
    : eventPayload.head_commit
      ? [eventPayload.head_commit]
      : [];

  const directives = parseCommitCheckDirectives(commits);
  if (directives.length === 0) {
    logger.info('[sync-issue-checklist] No Check:/Done: directives found in push commits.');
    return { updatedIssues: [] };
  }

  const byIssue = new Map<number, ChecklistItem[]>();
  for (const directive of directives) {
    const bucket = byIssue.get(directive.issueNumber) ?? [];
    bucket.push({ keyword: directive.keyword, shortSha: directive.shortSha });
    byIssue.set(directive.issueNumber, bucket);
  }

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'qedium-sync-issue-checklist',
  };

  const updatedIssues: Array<{ issueNumber: number; matchedCount: number }> = [];
  for (const [issueNumber, items] of byIssue.entries()) {
    const issueUrl = `https://api.github.com/repos/${repository}/issues/${issueNumber}`;
    const getRes = await fetchImpl(issueUrl, { method: 'GET', headers });
    if (!getRes.ok) {
      logger.warn(`[sync-issue-checklist] Failed to fetch #${issueNumber}: HTTP ${getRes.status}`);
      continue;
    }

    const issue = (await getRes.json()) as { body?: unknown; pull_request?: unknown };
    if (issue.pull_request !== undefined) {
      logger.info(`[sync-issue-checklist] Skipping #${issueNumber} (is a Pull Request).`);
      continue;
    }

    const body = typeof issue.body === 'string' ? issue.body : '';
    const { updatedBody, matched, unmatched } = applyChecklistMatches(body, items);

    if (unmatched.length > 0) {
      logger.warn(
        `[sync-issue-checklist] #${issueNumber} unmatched keywords: ${unmatched
          .map((item) => item.keyword)
          .join(', ')}`,
      );
    }

    if (matched.length === 0 || updatedBody === body) {
      logger.info(`[sync-issue-checklist] #${issueNumber} already up to date.`);
      continue;
    }

    const patchRes = await fetchImpl(issueUrl, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: updatedBody }),
    });
    if (!patchRes.ok) {
      throw new Error(
        `[sync-issue-checklist] Failed to update #${issueNumber}: HTTP ${patchRes.status}`,
      );
    }

    logger.info(`[sync-issue-checklist] Checked ${matched.length} item(s) on #${issueNumber}.`);
    updatedIssues.push({ issueNumber, matchedCount: matched.length });
  }

  return { updatedIssues };
}

async function main(): Promise<void> {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;

  if (!eventPath || !repository || !token) {
    console.info(
      '[sync-issue-checklist] Missing GITHUB_EVENT_PATH / GITHUB_REPOSITORY / GITHUB_TOKEN; skipping.',
    );
    return;
  }

  const eventPayload = JSON.parse(readFileSync(eventPath, 'utf8')) as PushEventPayload;
  await syncIssueChecklists({ eventPayload, repository, token });
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
