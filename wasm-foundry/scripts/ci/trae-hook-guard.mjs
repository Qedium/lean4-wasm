#!/usr/bin/env node
/**
 * `lean4-wasm` Trae 无人值守长跑监工 Hook（由 `.trae/hooks.json` 调用）：
 * - SessionStart：通过 `hookSpecificOutput.additionalContext` 注入精炼双语 Qedium `lean4-wasm` Agent 协作铁律；
 * - PreToolUse：全天 24 小时拦截高危清理、强推与直推 `main` / `master`（含 `HEAD:main` refspec）、`git reset --hard`、`gh pr merge`、
 *   改写门禁/监工配置、根目录 `TODO.md` 写入污染，以及会撑爆 3.8 GB 云端沙箱的高内存本地重活（对 `lean*.wasm` 或 >= 16 MiB `.wasm` 运行 `wasm-opt`、
 *   全量 Emscripten 链接、全量 `stage1`/`stage2` 内核构建）；输出符合 Trae 官方 `hookSpecificOutput.permissionDecision` 协议；
 * - Stop：按 Trae 官方闲时/忙时规则（UTC+8 北京时间）与远端 CI 监工状态控制（放行时按官方协议省略 `decision`，阻断时输出 `decision: "block"`）：
 *   1. 忙时（周一至周五 09:00–12:00、14:00–18:00）：直接放行不续跑；
 *   2. 收工暂存窗口（周一至周五 08:30–09:00、13:30–14:00）：不再开新任务；若本地有未提交/未推送改动或远端 CI 失败，阻断并要求处理后再暂停；
 *   3. 闲时 5 折（工作日 18:00–次日 08:30、12:00–13:30，以及周六、周日全天）：若本地门禁未通过、存在未提交/未推送改动、远端 CI 失败/排队中，
 *      或（非 OPEN+全绿 PR 场景下）关联 GitHub PR/Issue 仍有待办 `- [ ]` 则阻断续跑；PR 已 OPEN 且工作区干净已推送且 CI 全绿时立即放行释放车道槽位。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LARGE_WASM_THRESHOLD_BYTES = 16 * 1024 * 1024;

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export const SESSION_START_CONTEXT = [
  '[Qedium lean4-wasm Agent Rules / 协作铁律]',
  '1. 4-Lane Claim Lock / 四车道认领锁: Claim an issue with `lane:agent-1..4,status:in-progress` before coding; never push directly to `main`; 1 issue = 1 branch = 1 PR.',
  '2. Upstream Soft-Fork & DIV-ID / 软 Fork 与差异登记: Keep upstream `leanprover/lean4` deltas minimal and tracked via DIV-IDs; preserve all 6 artifact types (including `.olean.private` & `.ir`); never run heavy `wasm-opt` / full Emscripten or kernel builds locally in the ~3.8 GB cloud sandbox.',
  '3. Anti-Tamper Boundaries / 防篡改红线: Never modify `.github/workflows/**`, `.github/actions/**`, `.trae/hooks.json`, `wasm-foundry/scripts/ci/check-*`, `wasm-foundry/scripts/verify-*`, `wasm-foundry/scripts/ci/trae-hook-guard.mjs`, or `AGENTS.md` without `allow-gate-edit`; never write root `TODO.md`.',
  '4. Bilingual PR Format / 双语 PR 门禁: Conventional Commits English title; `<details><summary>简体中文</summary>...</details>` BEFORE `## Summary`; `## Verification` with `- [x]` checkboxes (`human:fast-track` exempts urgent human PRs).',
  '5. Stop Discipline / 释放槽位: Once PR is OPEN, CI is green, and working tree is clean & pushed, stop immediately to release the lane slot.',
].join('\n');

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
    pattern: /\bgit\s+push\b[^\n]*\borigin\s+(?:[^\s:]+:)?(?:refs\/heads\/)?(?:main|master)\b/i,
    reason: '禁止直推保护分支 main / master（含 HEAD:main 等 refspec），请在实验或功能分支提 PR。',
  },
  {
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: '禁止执行 git reset --hard，避免在无人值守任务中意外清空未提交进度。',
  },
  {
    pattern: /\bgh\s+pr\s+merge\b/i,
    reason: '禁止在无人值守任务中执行 gh pr merge 自合 PR；请推送分支后交由维护者审阅合并。',
  },
];

const CI_FAILURE_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'STALE',
  'ERROR',
]);

const CI_PENDING_STATES = new Set([
  'QUEUED',
  'IN_PROGRESS',
  'PENDING',
  'WAITING',
  'REQUESTED',
  'EXPECTED',
]);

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

/** 将 SessionStart 上下文格式化为 Trae 官方 Hook 协议 JSON。 */
export const formatSessionStartOutput = (context = SESSION_START_CONTEXT) => ({
  hookSpecificOutput: {
    hookEventName: 'SessionStart',
    additionalContext: context,
  },
});

/** 将内部 PreToolUse 裁决格式化为 Trae 官方 Hook 协议 JSON。 */
export const formatPreToolUseOutput = (verdict) => {
  if (verdict?.decision === 'block') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: verdict.reason || '[Trae Hook] 操作被监工策略拦截。',
      },
    };
  }
  return {};
};

/** 将内部 Stop 裁决格式化为 Trae 官方 Hook 协议 JSON（放行时省略 decision）。 */
export const formatStopOutput = (verdict) => {
  if (verdict?.decision === 'block') {
    return {
      decision: 'block',
      reason: verdict.reason || '[Trae Hook] 当前轮次尚未满足结束条件。',
    };
  }
  return {};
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

/** 从 git remote URL 解析 GitHub 仓库 owner/repo（支持 HTTPS 与 SSH）。 */
export const parseGithubRepoFromRemote = (remoteUrl) => {
  const raw = String(remoteUrl ?? '').trim();
  if (!raw) return null;
  const match = /(?:github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
};

/** 云端无 `gh` CLI 登录态时，通过 GitHub REST API（公开仓库免鉴权或复用环境变量 Token）读取 PR/Issue 进度。 */
export const fetchGithubTrackerViaApi = async ({
  owner,
  repo,
  branch = '',
  issueNum = '',
  token = '',
  fetchImpl = globalThis.fetch,
}) => {
  if (!owner || !repo || typeof fetchImpl !== 'function') return null;

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'trae-hook-guard',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const normalizedBranch = String(branch ?? '').trim();
  if (normalizedBranch && !['HEAD', 'main', 'master'].includes(normalizedBranch)) {
    try {
      const prUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=all&head=${encodeURIComponent(`${owner}:${normalizedBranch}`)}`;
      const res = await fetchImpl(prUrl, { headers, signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        const prs = await res.json();
        const pr = Array.isArray(prs) ? prs[0] : null;
        if (pr && pr.number) {
          const result = {
            source: `PR #${pr.number}`,
            trackerKind: 'pr',
            body: String(pr.body ?? ''),
          };
          if (pr.merged_at) {
            result.state = 'MERGED';
          } else if (pr.state) {
            result.state = String(pr.state).toUpperCase();
          }
          if (Object.hasOwn(pr, 'draft')) {
            result.isDraft = Boolean(pr.draft);
          }
          return result;
        }
      }
    } catch {
      // 忽略网络错误，继续尝试 Issue 查询
    }
  }

  const normalizedIssue = String(issueNum ?? '').trim();
  if (/^\d+$/.test(normalizedIssue)) {
    try {
      const issueUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${normalizedIssue}`;
      const res = await fetchImpl(issueUrl, { headers, signal: AbortSignal.timeout(5_000) });
      if (res.ok) {
        const issue = await res.json();
        if (issue && issue.number) {
          return {
            source: `Issue #${issue.number}`,
            trackerKind: 'issue',
            body: String(issue.body ?? ''),
          };
        }
      }
    } catch {
      // 离线或限流时静默降级
    }
  }

  return null;
};

const resolveTrackingContext = (cwd) => {
  let branch = '';
  try {
    branch = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    // 非 git 目录或 detached 状态时保持空分支名
  }

  let issueNum = /^\d+$/.test((process.env.TRAE_TRACKING_ISSUE || '').trim())
    ? process.env.TRAE_TRACKING_ISSUE.trim()
    : '';
  if (!issueNum && branch) {
    const match = /(?:^|[/-])issue[/-]?(\d+)\b/i.exec(branch);
    if (match) issueNum = match[1];
  }

  let remoteRepo = null;
  try {
    remoteRepo = parseGithubRepoFromRemote(runGit(cwd, ['remote', 'get-url', 'origin']));
  } catch {
    // 无 origin remote 时保持 null
  }

  return { branch, issueNum, remoteRepo };
};

const fetchGithubTracker = async (cwd) => {
  try {
    const prOut = execFileSync('gh', ['pr', 'view', '--json', 'number,body,state,isDraft'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    });
    const pr = JSON.parse(prOut);
    if (pr && pr.number) {
      const result = {
        source: `PR #${pr.number}`,
        trackerKind: 'pr',
        body: String(pr.body ?? ''),
      };
      if (pr.state) result.state = String(pr.state).toUpperCase();
      if (Object.hasOwn(pr, 'isDraft')) result.isDraft = Boolean(pr.isDraft);
      return result;
    }
  } catch {
    // 无关联 PR 或 gh 离线时回退到 Issue / REST API 查找
  }

  const { branch, issueNum, remoteRepo } = resolveTrackingContext(cwd);

  if (issueNum) {
    try {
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
    } catch {
      // gh 不可用时继续走公开 REST API 兜底
    }
  }

  if (remoteRepo) {
    const token = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
    return fetchGithubTrackerViaApi({
      owner: remoteRepo.owner,
      repo: remoteRepo.repo,
      branch,
      issueNum,
      token,
    });
  }

  return null;
};

const classifySingleCiItem = (item) => {
  const status = String(item?.status ?? '').toUpperCase();
  const conclusion = String(item?.conclusion ?? '').toUpperCase();
  const state = String(item?.state ?? '').toUpperCase();
  if (CI_FAILURE_CONCLUSIONS.has(conclusion) || CI_FAILURE_CONCLUSIONS.has(state)) {
    const rank =
      conclusion === 'CANCELLED' ||
      conclusion === 'STALE' ||
      state === 'CANCELLED' ||
      state === 'STALE'
        ? 0
        : 1;
    return { bucket: 'fail', rank };
  }
  if (
    CI_PENDING_STATES.has(status) ||
    CI_PENDING_STATES.has(state) ||
    (status && status !== 'COMPLETED' && !conclusion)
  ) {
    return { bucket: 'pending', rank: 2 };
  }
  return { bucket: 'pass', rank: 3 };
};

const ciItemTimestamp = (item) => {
  for (const key of [
    'completedAt',
    'completed_at',
    'startedAt',
    'started_at',
    'createdAt',
    'created_at',
  ]) {
    const val = item?.[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
};

/** 对 GitHub check-run/status 列表按检查名去重（保留最新或最佳状态），返回失败与运行中列表。 */
export const classifyCiRollup = (items = []) => {
  const bestByName = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || item.context || 'unnamed-check').trim();
    const { bucket, rank } = classifySingleCiItem(item);
    const ts = ciItemTimestamp(item);
    const prev = bestByName.get(name);
    if (!prev) {
      bestByName.set(name, { bucket, rank, ts });
      continue;
    }
    if (ts && prev.ts && ts !== prev.ts) {
      if (ts > prev.ts) bestByName.set(name, { bucket, rank, ts });
    } else if (rank > prev.rank) {
      bestByName.set(name, { bucket, rank, ts: ts || prev.ts });
    }
  }

  const failed = [];
  const pending = [];
  for (const [name, entry] of bestByName.entries()) {
    if (entry.bucket === 'fail') failed.push(name);
    else if (entry.bucket === 'pending') pending.push(name);
  }
  return { failed, pending };
};

const fetchPrCiViaGh = (cwd) => {
  const proc = spawnSync(
    'gh',
    ['pr', 'view', '--json', 'number,state,isDraft,headRefOid,statusCheckRollup'],
    {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  if (proc.status === 0 && proc.stdout && proc.stdout.trim()) {
    try {
      const parsed = JSON.parse(proc.stdout);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  const stderrLow = String(proc.stderr ?? '').toLowerCase();
  if (
    stderrLow.includes('no pull requests found') ||
    stderrLow.includes('could not resolve to a pullrequest')
  ) {
    return { state: 'NONE' };
  }
  return null;
};

const fetchCommitCiViaPublicRest = async (cwd, headSha, fetchImpl = globalThis.fetch) => {
  if (typeof fetchImpl !== 'function') return null;
  let remoteUrl;
  try {
    remoteUrl = runGit(cwd, ['remote', 'get-url', 'origin']);
  } catch {
    return null;
  }
  const parsed = parseGithubRepoFromRemote(remoteUrl);
  if (!parsed) return null;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'trae-hook-guard/1.0',
  };
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(headSha)}/check-runs`;
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const data = await res.json();
    const runs = Array.isArray(data?.check_runs) ? data.check_runs : null;
    return runs ? runs.filter((r) => r && typeof r === 'object') : null;
  } catch {
    return null;
  }
};

const sleepMs = (ms) => new Promise((resolveFn) => setTimeout(resolveFn, ms));

/** 查询当前分支 PR 的远端 CI 检查状态（优先 `gh`，无登录态时回退公开 REST API）。 */
export const checkPrCiStatus = async (
  cwd,
  { blockOnPending = true, pollBudgetSeconds, pollIntervalSeconds = 10 } = {},
) => {
  if (process.env.TRAE_HOOK_SKIP_CI === '1' || process.env.TRAE_HOOK_SKIP_GITHUB === '1') {
    return { ok: true };
  }

  let budget = pollBudgetSeconds;
  if (budget === undefined) {
    const raw = Number(process.env.TRAE_HOOK_CI_POLL_SECONDS ?? '60');
    budget = Number.isFinite(raw) ? Math.max(0, raw) : 60;
  }

  const deadline = Date.now() + (blockOnPending ? budget * 1000 : 0);
  let localHead = '';
  try {
    const sha = runGit(cwd, ['rev-parse', 'HEAD']);
    if (sha.length >= 40) localHead = sha;
  } catch {
    localHead = '';
  }

  for (;;) {
    const prData = fetchPrCiViaGh(cwd);
    let prLabel = '当前提交';
    let rollup = null;
    let prState = '';
    let isDraft = false;

    if (prData !== null) {
      const state = String(prData.state ?? '').toUpperCase();
      prState = state;
      isDraft = Boolean(prData.isDraft);
      if (state !== 'OPEN') {
        return { ok: true, prState: state };
      }
      prLabel = `PR #${prData.number}`;
      const prHead = String(prData.headRefOid ?? '').trim();
      if (localHead && prHead && localHead !== prHead) {
        return {
          ok: false,
          summary: `${prLabel} 远端 HEAD (${prHead.slice(0, 12)}) 与本地 HEAD (${localHead.slice(0, 12)}) 不一致，请先推送最新提交并等待 CI 检查`,
        };
      }
      if (Array.isArray(prData.statusCheckRollup)) {
        rollup = prData.statusCheckRollup.filter((item) => item && typeof item === 'object');
      }
    } else if (localHead) {
      rollup = await fetchCommitCiViaPublicRest(cwd, localHead);
    }

    if (rollup === null) {
      return { ok: true };
    }

    const { failed, pending } = classifyCiRollup(rollup);
    if (failed.length > 0) {
      const names = failed.slice(0, 5).join(', ');
      const extra = failed.length > 5 ? ` (+${failed.length - 5} more)` : '';
      return {
        ok: false,
        summary: `${prLabel} 有 ${failed.length} 项 CI 检查失败：${names}${extra}`,
      };
    }

    if (pending.length > 0 && blockOnPending) {
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await sleepMs(Math.min(pollIntervalSeconds * 1000, remaining));
        continue;
      }
      const names = pending.slice(0, 5).join(', ');
      const extra = pending.length > 5 ? ` (+${pending.length - 5} more)` : '';
      return {
        ok: false,
        summary: `${prLabel} 仍有 ${pending.length} 项 CI 检查运行/排队中：${names}${extra}`,
      };
    }

    const okRes = { ok: true };
    if (prState) {
      okRes.prState = prState;
      okRes.isDraft = isDraft;
    }
    return okRes;
  }
};

/** Stop 监工：按 Trae 官方 UTC+8 忙闲规则与远端 CI 状态决定是否放行或续跑。 */
export const evaluateStopHook = (trackerBody, options = {}) => {
  const now = resolveHookNow(options.now);
  const window = getTraeScheduleWindow(now);
  if (window.mode === 'peak') {
    return { decision: 'allow' };
  }

  const resolvedPrState = String(options.prState || options.ciState?.prState || '')
    .trim()
    .toUpperCase();
  const resolvedIsDraft = Boolean(options.isDraft || options.ciState?.isDraft);

  if (resolvedPrState === 'MERGED' || resolvedPrState === 'CLOSED') {
    return { decision: 'allow' };
  }

  const gitState = options.gitState ?? { dirty: false, unpushed: false };

  if (window.mode === 'wrap_up') {
    if (gitState.dirty || gitState.unpushed) {
      return {
        decision: 'block',
        reason: `即将进入 ${window.nextPeak} 高峰时段（${window.label}），请立刻在 commit message 中附带 \`Check: #<Issue号> <关键词>\` 执行 \`git commit\`、\`git push\`（如方便可挂 Draft PR；无需强制依赖 \`gh\` CLI，Actions 会自动勾选 Issue 进度），禁止提交本地 TODO.md，然后结束。`,
      };
    }
    if (options.ciState && !options.ciState.ok) {
      return {
        decision: 'block',
        reason: `远端 CI 检查未通过（${options.ciState.summary || 'CI 失败'}），请本地复现修复并推送确认变绿后再暂停。`,
      };
    }
    return { decision: 'allow' };
  }

  if (options.gateResult && !options.gateResult.ok) {
    return {
      decision: 'block',
      reason: `本地门禁尚未通过（${options.gateResult.summary || 'lint/typecheck 失败'}），请修复后再结束。`,
    };
  }

  if (gitState.dirty || gitState.unpushed) {
    return {
      decision: 'block',
      reason:
        '本地仍有未提交或未推送的改动，请先在 commit message 中附带 `Check: #<Issue号> <关键词>` 执行 `git commit` 与 `git push`（如尚未建 PR 请挂 Draft PR），然后再结束。',
    };
  }

  if (options.ciState && !options.ciState.ok) {
    return {
      decision: 'block',
      reason: `CI/CD 监工拦截（${options.ciState.summary || 'CI 未通过'}），请复现修复、推送并确认 PR 检查全绿后再结束。`,
    };
  }

  const prOpenAndGreen =
    resolvedPrState === 'OPEN' &&
    !resolvedIsDraft &&
    !gitState.dirty &&
    !gitState.unpushed &&
    (!options.gateResult || Boolean(options.gateResult.ok)) &&
    Boolean(options.ciState?.ok);

  if (!prOpenAndGreen) {
    const pending = extractPendingTrackerTasks(trackerBody, options.trackerKind ?? 'issue');
    if (pending.length > 0) {
      return {
        decision: 'block',
        reason: `${options.source || '关联 GitHub Issue/PR'} 仍有 ${pending.length} 项待办未完成（下一项：「${pending[0]}」），请继续完成、跑通验证，并在 commit message 写入 \`Check: #<Issue号> <关键词>\` 后 push（Actions 自动勾选 \`[x]\`，\`gh\` CLI 可选），然后再结束。`,
      };
    }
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

const main = async () => {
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

  if (eventName === 'SessionStart') {
    process.stdout.write(`${JSON.stringify(formatSessionStartOutput())}\n`);
    return;
  }

  if (eventName === 'Stop') {
    const now = resolveHookNow();
    const window = getTraeScheduleWindow(now);
    if (window.mode === 'peak') {
      process.stdout.write(`${JSON.stringify(formatStopOutput({ decision: 'allow' }))}\n`);
      return;
    }

    const cwd = process.cwd();
    const tracker = await fetchGithubTracker(cwd);
    const content = tracker?.body ?? '';
    const prState = String(tracker?.state ?? '').toUpperCase();
    const isDraft = Boolean(tracker?.isDraft);

    if (prState === 'MERGED' || prState === 'CLOSED') {
      process.stdout.write(`${JSON.stringify(formatStopOutput({ decision: 'allow' }))}\n`);
      return;
    }

    const gitState = getGitSyncState(cwd);
    const trackerMeta = {
      now,
      source: tracker?.source,
      trackerKind: tracker?.trackerKind,
      prState,
      isDraft,
    };

    if (window.mode === 'wrap_up') {
      const ciState = await checkPrCiStatus(cwd, { blockOnPending: false });
      const verdict = evaluateStopHook(content, { ...trackerMeta, gitState, ciState });
      process.stdout.write(`${JSON.stringify(formatStopOutput(verdict))}\n`);
      return;
    }

    if (prState !== 'OPEN' || isDraft || gitState.dirty || gitState.unpushed) {
      const preCheck = evaluateStopHook(content, { ...trackerMeta, gitState });
      if (preCheck.decision === 'block') {
        process.stdout.write(`${JSON.stringify(formatStopOutput(preCheck))}\n`);
        return;
      }
    }

    const shouldRunGate =
      process.env.TRAE_HOOK_SKIP_LOCAL_GATE !== '1' &&
      (gitState.dirty || gitState.unpushed || Boolean(tracker));
    const gateResult = shouldRunGate ? runLocalGate(cwd) : { ok: true };
    const ciState = await checkPrCiStatus(cwd, { blockOnPending: true });
    const finalVerdict = evaluateStopHook(content, {
      ...trackerMeta,
      gitState,
      gateResult,
      ciState,
    });
    process.stdout.write(`${JSON.stringify(formatStopOutput(finalVerdict))}\n`);
    return;
  }

  const verdict = evaluatePreToolUse(payload);
  process.stdout.write(`${JSON.stringify(formatPreToolUseOutput(verdict))}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
