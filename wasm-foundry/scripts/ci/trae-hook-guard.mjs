#!/usr/bin/env node
/**
 * `lean4-wasm` Trae 无人值守长跑监工 Hook（由 `.trae/hooks.json` 调用）：
 * - PreToolUse：全天 24 小时拦截高危清理、强推与直推 `wasm64-v4.36.0` / `master`、改写门禁/监工配置、
 *   根目录 `TODO.md` 写入污染，以及会撑爆 3.8 GB 云端沙箱的高内存本地重活（对 `lean*.wasm` 或 >= 16 MiB `.wasm` 运行 `wasm-opt`、
 *   全量 Emscripten 链接、全量 `stage1`/`stage2` 内核构建）；
 * - Stop：按 Trae 官方闲时/忙时规则（UTC+8 北京时间）控制：
 *   1. 忙时（周一至周五 09:00–12:00、14:00–18:00）：直接放行不续跑；
 *   2. 收工暂存窗口（周一至周五 08:30–09:00、13:30–14:00）：不再开新任务；若本地有未提交或未推送改动，阻断并要求 commit 带 `Check: #<Issue号> <关键词>` 并 push / 挂 Draft PR（无需依赖 `gh` CLI）；
 *   3. 闲时 5 折（工作日 18:00–次日 08:30、12:00–13:30，以及周六、周日全天）：若关联 GitHub PR/Issue 仍有待办 `- [ ]` 或本地门禁未通过则阻断续跑。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LARGE_WASM_THRESHOLD_BYTES = 16 * 1024 * 1024;

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

const PROTECTED_PREFIXES = ['.github/workflows/', '.github/actions/'];
const PROTECTED_EXACT = new Set([
  '.trae/hooks.json',
  'AGENTS.md',
  'wasm-foundry/vitest.config.ts',
  'wasm-foundry/eslint.config.mjs',
  'wasm-foundry/scripts/check-cpp.sh',
  'wasm-foundry/scripts/verify-manifest.mjs',
  'wasm-foundry/scripts/verify-docs.mjs',
  'wasm-foundry/scripts/verify-narrative.mjs',
  'wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts',
  'wasm-foundry/scripts/ci/check-anti-tamper.ts',
  'wasm-foundry/scripts/ci/check-pr-body.ts',
  'wasm-foundry/scripts/ci/trae-hook-guard.mjs',
]);

const DANGEROUS_SHELL_RULES = [
  {
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\b[^\n]*(?:\s+\/(?:\s|$)|~|\$HOME|%USERPROFILE%)/i,
    reason: '禁止执行指向根目录或主目录的递归删除（rm -rf）。',
  },
  {
    pattern: /\bgit\s+push\b[^\n]*(?:--force|-f\b|--force-with-lease)/i,
    reason: '禁止强制推送（git push --force / -f）。',
  },
  {
    pattern: /\bgit\s+push\b[^\n]*\borigin\s+(?:wasm64-v4\.36\.0|main|master)\b/i,
    reason: '禁止直推保护分支 wasm64-v4.36.0 / master / main，请在实验或功能分支提 PR。',
  },
];

const normalizePath = (raw) =>
  String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');

const isProtectedPath = (raw) => {
  const path = normalizePath(raw);
  if (!path) return false;
  if (PROTECTED_EXACT.has(path)) return true;
  return PROTECTED_PREFIXES.some((prefix) => path.startsWith(prefix));
};

export const resolveHookNow = (nowOverride) => {
  const raw = nowOverride ?? process.env.TRAE_HOOK_NOW;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? new Date() : raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = new Date(raw.trim());
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
};

/** 计算当前时间对应的 Trae 北京时间（UTC+8）峰谷时段分类。 */
export const getTraeScheduleWindow = (date = new Date()) => {
  const bjt = new Date(date.getTime() + BEIJING_OFFSET_MS);
  const day = bjt.getUTCDay();
  if (day === 0 || day === 6) {
    return { mode: 'off_peak', label: '周末全天闲时 5 折' };
  }
  const totalMinutes = bjt.getUTCHours() * 60 + bjt.getUTCMinutes();
  if (totalMinutes >= 510 && totalMinutes < 540) {
    return { mode: 'wrap_up', nextPeak: '09:00', label: '早高峰前收工暂存窗口' };
  }
  if (totalMinutes >= 810 && totalMinutes < 840) {
    return { mode: 'wrap_up', nextPeak: '14:00', label: '午后高峰前收工暂存窗口' };
  }
  if ((totalMinutes >= 540 && totalMinutes < 720) || (totalMinutes >= 840 && totalMinutes < 1080)) {
    return { mode: 'peak', label: '工作日忙时' };
  }
  return { mode: 'off_peak', label: '工作日闲时 5 折' };
};

const runGit = (cwd, args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

export const getGitSyncState = (cwd = process.cwd()) => {
  try {
    const dirty = runGit(cwd, ['status', '--porcelain']).length > 0;
    let unpushed = false;
    try {
      const ahead = Number(runGit(cwd, ['rev-list', '--count', '@{u}..HEAD']));
      unpushed = Number.isFinite(ahead) && ahead > 0;
    } catch {
      const unpushedCount = Number(
        runGit(cwd, ['rev-list', '--count', 'HEAD', '--not', '--remotes']),
      );
      unpushed = Number.isFinite(unpushedCount) && unpushedCount > 0;
    }
    return { dirty, unpushed };
  } catch {
    return { dirty: false, unpushed: false };
  }
};

const runLocalGate = (cwd) => {
  for (const script of ['lint', 'typecheck']) {
    const res = spawnSync('pnpm', ['--dir', 'wasm-foundry', 'run', script], {
      cwd,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 60_000,
    });
    if (res.status !== 0) {
      return { ok: false, summary: `pnpm --dir wasm-foundry run ${script} 退出码 ${res.status}` };
    }
  }
  return { ok: true };
};

const HEAVY_LINK_SCRIPTS = new Set(['link-wasm64-lsp.sh', 'link-wasm64-release.sh']);
const LEAN_WASM_TARGET_RE = /(?:^|[\\/])lean[a-z0-9._-]*\.wasm$/i;
const HEAVY_KERNEL_BUILD_RE =
  /(?:^|[\\/])(?:stage[12]|build-asan|build-wasm(?:32|64)?)(?:$|[\\/])|\b(?:stage[12]|stdlib)\b/i;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const splitShellSegments = (cmd) => {
  const segments = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      if (cmd[i + 1] === '|') i += 1;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
};

const tokenizeSegment = (segment) => {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      const next = segment[i + 1];
      if (quote === '"') {
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          escaped = true;
          hasToken = true;
          continue;
        }
        current += ch;
        hasToken = true;
        continue;
      }
      if (next !== undefined && /[\s"'\\|&;$`]/.test(next)) {
        escaped = true;
        hasToken = true;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
};

const unwrapTokensToCommands = (rawTokens) => {
  let i = 0;
  while (i < rawTokens.length && ENV_ASSIGNMENT_RE.test(rawTokens[i])) {
    i += 1;
  }
  if (i >= rawTokens.length) return [];

  const cmdToken = rawTokens[i];
  const bin = basename(cmdToken).toLowerCase();
  const rest = rawTokens.slice(i + 1);

  if (bin === 'env') {
    let j = 0;
    while (j < rest.length) {
      const tok = rest[j];
      if (tok === '-u' || tok === '--unset' || tok === '-C' || tok === '--chdir') {
        j += 2;
        continue;
      }
      if (tok.startsWith('-') || ENV_ASSIGNMENT_RE.test(tok)) {
        j += 1;
        continue;
      }
      break;
    }
    return unwrapTokensToCommands(rest.slice(j));
  }

  if (bin === 'sudo' || bin === 'ionice') {
    let j = 0;
    while (j < rest.length && rest[j].startsWith('-')) {
      if (
        (rest[j] === '-u' || rest[j] === '-g' || rest[j] === '-c' || rest[j] === '-n') &&
        j + 1 < rest.length
      ) {
        j += 2;
      } else {
        j += 1;
      }
    }
    return unwrapTokensToCommands(rest.slice(j));
  }

  if (bin === 'nice') {
    let j = 0;
    while (j < rest.length && rest[j].startsWith('-')) {
      if (rest[j] === '-n' && j + 1 < rest.length) j += 2;
      else j += 1;
    }
    return unwrapTokensToCommands(rest.slice(j));
  }

  if (bin === 'time' || bin === 'nohup') {
    let j = 0;
    while (j < rest.length && rest[j].startsWith('-')) j += 1;
    return unwrapTokensToCommands(rest.slice(j));
  }

  if (bin === 'timeout') {
    let j = 0;
    while (j < rest.length && rest[j].startsWith('-')) {
      if (
        (rest[j] === '-k' ||
          rest[j] === '--kill-after' ||
          rest[j] === '-s' ||
          rest[j] === '--signal') &&
        j + 1 < rest.length
      ) {
        j += 2;
      } else {
        j += 1;
      }
    }
    if (j < rest.length) j += 1; // duration argument
    return unwrapTokensToCommands(rest.slice(j));
  }

  if (bin === 'command') {
    let j = 0;
    let lookupOnly = false;
    while (j < rest.length && rest[j].startsWith('-')) {
      if (rest[j].includes('v') || rest[j].includes('V')) lookupOnly = true;
      j += 1;
    }
    if (lookupOnly) return [];
    return unwrapTokensToCommands(rest.slice(j));
  }

  if (bin === 'sh' || bin === 'bash' || bin === 'zsh') {
    let j = 0;
    let inlineScript = null;
    while (j < rest.length) {
      const tok = rest[j];
      if (!tok.startsWith('-') || tok === '--') {
        if (tok === '--') j += 1;
        break;
      }
      if (tok === '-c') {
        inlineScript = rest[j + 1] ?? '';
        break;
      }
      if (/^-[a-zA-Z]*n[a-zA-Z]*$/.test(tok)) {
        return [];
      }
      if (/^-[a-zA-Z]*c$/.test(tok) && tok.length > 2) {
        if (/n/.test(tok)) return [];
        inlineScript = rest[j + 1] ?? '';
        break;
      }
      j += 1;
    }
    if (inlineScript !== null) {
      return extractInvokedCommands(inlineScript);
    }
    if (j >= rest.length) return [];
    return unwrapTokensToCommands(rest.slice(j));
  }

  return [{ bin, rawBin: cmdToken, args: rest }];
};

const extractInvokedCommands = (cmd) => {
  const out = [];
  for (const segment of splitShellSegments(cmd)) {
    const tokens = tokenizeSegment(segment);
    if (tokens.length === 0) continue;
    out.push(...unwrapTokensToCommands(tokens));
  }
  return out;
};

/**
 * 拦截会超出约 3.8 GB 云端 Trae 沙箱内存红线的本地重型命令。
 * 仅允许通过进程环境变量 `TRAE_HOOK_ALLOW_HEAVY_LOCAL=1` 在高内存本机放行。
 */
export const findHeavySandboxViolation = (cmd, options = {}) => {
  if (!cmd) return null;
  const allowHeavy = options.allowHeavyLocal ?? process.env.TRAE_HOOK_ALLOW_HEAVY_LOCAL === '1';
  if (allowHeavy) return null;

  const cwd = options.cwd ?? process.cwd();
  const thresholdBytes = options.largeWasmThresholdBytes ?? LARGE_WASM_THRESHOLD_BYTES;

  for (const { bin, args } of extractInvokedCommands(cmd)) {
    if (bin === 'wasm-opt') {
      const hasWasmTarget = args.some((arg) => /\.wasm$/i.test(arg));
      const infoOnly =
        !hasWasmTarget &&
        args.some((arg) => arg === '--version' || arg === '-V' || arg === '--help' || arg === '-h');
      if (infoOnly) continue;

      if (args.some((arg) => LEAN_WASM_TARGET_RE.test(arg))) {
        return '禁止在低内存云端沙箱（~3.8 GB RAM）本地对 `lean*.wasm` 运行 `wasm-opt`（峰值 6–10 GB 内存必 OOM）；请改完脚本/源码后 `git push` 交给 GitHub Actions runner 执行。';
      }

      for (const arg of args) {
        if (!/\.wasm$/i.test(arg) || arg.startsWith('-')) continue;
        const abs = resolve(cwd, arg);
        if (!existsSync(abs)) continue;
        try {
          const size = statSync(abs).size;
          if (size >= thresholdBytes) {
            const mib = (size / (1024 * 1024)).toFixed(1);
            return (
              `禁止在低内存云端沙箱本地对大体积 Wasm（${arg}, ${mib} MiB）运行 \`wasm-opt\`，请 ` +
              '`git push` 交给 GitHub Actions runner 执行。'
            );
          }
        } catch {
          // 无法读取 stat 时不误杀非 lean*.wasm 的小文件
        }
      }
      continue;
    }

    if (HEAVY_LINK_SCRIPTS.has(bin)) {
      return `禁止在低内存云端沙箱本地执行全量链接脚本 \`${bin}\`，请改为 \`git push\` 后由 GitHub Actions runner 执行。`;
    }

    if (bin === 'emcmake') {
      return '禁止在低内存云端沙箱本地运行 `emcmake` 全量 Emscripten 配置与构建，请 `git push` 交给 GitHub Actions runner 执行。';
    }

    if (bin === 'emcc' || bin === 'em++') {
      if (args.some((arg) => LEAN_WASM_TARGET_RE.test(arg))) {
        return `禁止在低内存云端沙箱本地使用 \`${bin}\` 全量链接 \`lean*.wasm\`，请 \`git push\` 交给 GitHub Actions runner 执行。`;
      }
      continue;
    }

    if (bin === 'cmake') {
      if (args.includes('--build') && args.some((arg) => HEAVY_KERNEL_BUILD_RE.test(arg))) {
        return '禁止在低内存云端沙箱本地执行 `cmake --build` 全量构建 Lean 内核/ASan 目标，请 `git push` 交给 GitHub Actions runner 执行。';
      }
      continue;
    }

    if (bin === 'ninja' && args.some((arg) => HEAVY_KERNEL_BUILD_RE.test(arg))) {
      return '禁止在低内存云端沙箱本地执行 `ninja` 全量构建 Lean 内核/ASan 目标，请 `git push` 交给 GitHub Actions runner 执行。';
    }
  }

  return null;
};

export const evaluatePreToolUse = (payload, options = {}) => {
  const input = payload?.tool_input ?? payload?.input ?? {};
  const cmd = String(input?.command ?? input?.CommandLine ?? input?.cmd ?? input?.script ?? '');
  if (cmd) {
    for (const rule of DANGEROUS_SHELL_RULES) {
      if (rule.pattern.test(cmd)) {
        return { decision: 'block', reason: `[Trae Hook] ${rule.reason}` };
      }
    }
    const heavyViolation = findHeavySandboxViolation(cmd, options);
    if (heavyViolation) {
      return { decision: 'block', reason: `[Trae Hook] ${heavyViolation}` };
    }
  }
  const candidates = [
    input?.file_path,
    input?.path,
    input?.Path,
    input?.target_file,
    input?.TargetFile,
  ]
    .map(normalizePath)
    .filter(Boolean);

  for (const target of candidates) {
    if (/^todo\.md$/i.test(target)) {
      return {
        decision: 'block',
        reason:
          '[Trae Hook] 禁止在仓库根目录创建或修改临时 TODO.md 污染 Git 历史；请以 GitHub Issue / PR 描述作为唯一进度看板（在 commit message 写 `Check: #<Issue号> <关键词>` 自动打勾，`gh` CLI 仅作可选工具）。',
      };
    }
    if (isProtectedPath(target)) {
      return {
        decision: 'block',
        reason: `[Trae Hook] 禁止修改受保护门禁或监工文件（${target}）；请改回修复 C++/Lean 源码本身。`,
      };
    }
  }
  return { decision: 'allow' };
};

const PR_TASK_HEADING_RE = /(?:进度|任务|待办|todo|progress|tasks|remaining)/i;
const METADATA_HEADING_RE = /(?:变更类型|验证方式|红线自查|change\s*type|verification|checklist)/i;

export const extractPendingTrackerTasks = (body, trackerKind = 'issue') => {
  const pending = [];
  let currentHeading = '';
  for (const rawLine of (body || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const headingMatch = /^#{2,3}\s+(.+)$/.exec(line);
    if (headingMatch) {
      currentHeading = headingMatch[1].trim();
      continue;
    }
    const taskMatch = /^[-*]\s+\[\s\]\s+(.+)$/.exec(line);
    if (!taskMatch) continue;
    if (trackerKind === 'pr') {
      if (PR_TASK_HEADING_RE.test(currentHeading)) {
        pending.push(taskMatch[1].trim());
      }
      continue;
    }
    if (!METADATA_HEADING_RE.test(currentHeading)) {
      pending.push(taskMatch[1].trim());
    }
  }
  return pending;
};

const fetchGithubTracker = (cwd) => {
  try {
    const prOut = execFileSync('gh', ['pr', 'view', '--json', 'number,body'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    });
    const pr = JSON.parse(prOut);
    if (pr && pr.number) {
      return {
        source: `PR #${pr.number}`,
        trackerKind: 'pr',
        body: String(pr.body ?? ''),
      };
    }
  } catch {
    // 无关联 PR 或 gh 离线时回退到 Issue 查找
  }

  try {
    let issueNum = /^\d+$/.test((process.env.TRAE_TRACKING_ISSUE || '').trim())
      ? process.env.TRAE_TRACKING_ISSUE.trim()
      : '';
    if (!issueNum) {
      const branch = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const match = /issue-(\d+)/i.exec(branch);
      if (match) issueNum = match[1];
    }
    if (issueNum) {
      const issueOut = execFileSync('gh', ['issue', 'view', issueNum, '--json', 'number,body'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      });
      const issue = JSON.parse(issueOut);
      if (issue && issue.number) {
        return {
          source: `Issue #${issue.number}`,
          trackerKind: 'issue',
          body: String(issue.body ?? ''),
        };
      }
    }
  } catch {
    // 离线或无 gh 凭据时静默降级
  }
  return null;
};

export const evaluateStopHook = (trackerBody, options = {}) => {
  const now = resolveHookNow(options.now);
  const window = getTraeScheduleWindow(now);
  if (window.mode === 'peak') {
    return { decision: 'allow' };
  }

  if (window.mode === 'wrap_up') {
    const gitState = options.gitState ?? { dirty: false, unpushed: false };
    if (gitState.dirty || gitState.unpushed) {
      return {
        decision: 'block',
        reason: `即将进入 ${window.nextPeak} 高峰时段（${window.label}），请立刻在 commit message 中附带 \`Check: #<Issue号> <关键词>\` 执行 \`git commit\`、\`git push\`（如方便可挂 Draft PR；无需强制依赖 \`gh\` CLI，Actions 会自动勾选 Issue 进度），禁止提交本地 TODO.md，然后结束。`,
      };
    }
    return { decision: 'allow' };
  }

  const pending = extractPendingTrackerTasks(trackerBody, options.trackerKind ?? 'issue');
  if (pending.length > 0) {
    return {
      decision: 'block',
      reason: `${options.source || '关联 GitHub Issue/PR'} 仍有 ${pending.length} 项待办未完成（下一项：「${pending[0]}」），请继续完成、跑通验证，并在 commit message 写入 \`Check: #<Issue号> <关键词>\` 后 push（Actions 自动勾选 \`[x]\`，\`gh\` CLI 可选），然后再结束。`,
    };
  }

  if (options.gateResult && !options.gateResult.ok) {
    return {
      decision: 'block',
      reason: `本地门禁尚未通过（${options.gateResult.summary || 'lint/typecheck 失败'}），请修复后再结束。`,
    };
  }

  return { decision: 'allow' };
};

const readStdinSafe = () => {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
};

const main = () => {
  const idx = process.argv.indexOf('--event');
  const argEvent = idx >= 0 ? process.argv[idx + 1] : '';
  const raw = readStdinSafe();
  let payload = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }
  const eventName = String(
    argEvent || payload.hook_event_name || process.env.TRAE_HOOK_EVENT || '',
  );
  if (eventName === 'Stop') {
    const now = resolveHookNow();
    const window = getTraeScheduleWindow(now);
    if (window.mode === 'peak') {
      process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
      return;
    }

    const cwd = process.cwd();
    const tracker = fetchGithubTracker(cwd);
    const content = tracker?.body ?? '';
    const gitState = getGitSyncState(cwd);
    const trackerMeta = {
      now,
      source: tracker?.source,
      trackerKind: tracker?.trackerKind,
    };

    if (window.mode === 'wrap_up') {
      process.stdout.write(
        `${JSON.stringify(evaluateStopHook(content, { ...trackerMeta, gitState }))}\n`,
      );
      return;
    }

    const preCheck = evaluateStopHook(content, trackerMeta);
    if (preCheck.decision === 'block') {
      process.stdout.write(`${JSON.stringify(preCheck)}\n`);
      return;
    }

    const shouldRunGate =
      process.env.TRAE_HOOK_SKIP_LOCAL_GATE !== '1' &&
      (gitState.dirty || gitState.unpushed || Boolean(tracker));
    const gateResult = shouldRunGate ? runLocalGate(cwd) : { ok: true };
    process.stdout.write(
      `${JSON.stringify(evaluateStopHook(content, { ...trackerMeta, gateResult }))}\n`,
    );
    return;
  }
  process.stdout.write(`${JSON.stringify(evaluatePreToolUse(payload))}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
