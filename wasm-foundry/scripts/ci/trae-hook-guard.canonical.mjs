#!/usr/bin/env node
/**
 * Canonical config-driven Trae unattended supervisor hook for Qedium repositories.
 *
 * Consolidates the shared guard logic from `lean-init-ide`, `lean4-wasm`, and `lean-techcore`
 * into one zero-dependency Node ESM script invocable directly via `node` with no build step.
 *
 * Events:
 * 0. SessionStart: emits bilingual repo rules via `hookSpecificOutput.additionalContext`.
 * 1. PreToolUse (24/7 hard guard): blocks dangerous shell commands, root `TODO.md` writes,
 *    protected gate/workflow/toolchain paths, and optional heavy local sandbox commands
 *    (e.g. `wasm-opt` on `lean*.wasm`, full Emscripten/kernel builds).
 * 2. Stop (UTC+8 Beijing schedule supervisor + CI Watchman):
 *    - Peak (Mon-Fri 09:00-12:00, 14:00-18:00): allow immediately.
 *    - Wrap-up (Mon-Fri 08:30-09:00, 13:30-14:00): block only if dirty/unpushed or CI failed.
 *    - Off-peak 50% (Mon-Fri 18:00-08:30, 12:00-13:30; Sat-Sun all day): block if local gates
 *      fail, changes are dirty/unpushed, PR CI fails/is pending, or the linked PR/Issue still
 *      has pending `- [ ]` tasks. Releases cleanly once PR is OPEN (non-draft), clean & pushed,
 *      and CI is green (or MERGED/CLOSED).
 *
 * Config resolution (first match wins):
 *   1. `--config <path>` CLI argument
 *   2. `TRAE_HOOK_GUARD_CONFIG` environment variable
 *   3. Built-in safe defaults (no config file required)
 *
 * Fail-closed: if an explicit config path is specified via `--config` or `TRAE_HOOK_GUARD_CONFIG`
 * and cannot be read or parsed as a JSON object, `PreToolUse` denies and `Stop` blocks.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LARGE_WASM_THRESHOLD_BYTES = 16 * 1024 * 1024;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export const DEFAULT_HUMAN_GATE_LABELS = Object.freeze([
  'review:deep',
  'impact:tcb',
  'human:architecture',
  'needs-human-review',
]);

export const DEFAULT_SESSION_START_CONTEXT = [
  '[Qedium Agent Rules / 协作铁律]',
  '1. Claim lock / 认领锁: Claim an issue with `lane:agent-1..4,status:in-progress` before coding; never push directly to `main`; 1 issue = 1 branch = 1 PR.',
  '2. Anti-tamper boundaries / 防篡改红线: Never modify `.github/workflows/**`, `.trae/hooks.json`, `AGENTS.md`, or protected gate scripts without maintainer approval; never write root `TODO.md`.',
  '3. Bilingual PR format / 双语 PR 门禁: Conventional Commits English title; `<details><summary>简体中文</summary>...</details>` BEFORE `## Summary`; `## Verification` with `- [x]` checkboxes.',
  '4. Stop discipline / 释放槽位: Once PR is OPEN, CI is green, and working tree is clean & pushed, stop immediately to release the lane slot. For human-gated PRs (`review:deep`, `impact:tcb`, `human:architecture`, `needs-human-review`), hand off immediately and claim the next `agent:ready` issue instead of waiting for human merge.',
].join('\n');

export const DEFAULT_CONFIG = Object.freeze({
  repo: 'qedium',
  sessionStartContext: DEFAULT_SESSION_START_CONTEXT,
  protectedExact: Object.freeze(['.trae/hooks.json', 'AGENTS.md', 'scripts/trae-hook-guard.mjs']),
  protectedPrefixes: Object.freeze(['.github/workflows/', '.github/actions/']),
  protectedRegexes: Object.freeze([]),
  humanGateLabels: DEFAULT_HUMAN_GATE_LABELS,
  allowTestFiles: false,
  heavySandboxGuard: false,
  largeWasmThresholdBytes: LARGE_WASM_THRESHOLD_BYTES,
  heavyLinkScripts: Object.freeze(['link-wasm64-lsp.sh', 'link-wasm64-release.sh']),
  heavyKernelBuildPattern:
    '(?:^|[\\\\/])(?:stage[12]|build-asan|build-wasm(?:32|64)?)(?:$|[\\\\/])|\\b(?:stage[12]|stdlib)\\b',
  localGates: Object.freeze([]),
  includeCheckHint: true,
});

const DANGEROUS_SHELL_RULES = [
  {
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\b[^\n]*(?:\s+\/(?:\s|$)|~|\$HOME|%USERPROFILE%)/i,
    reason: '禁止执行指向根目录或用户主目录的递归删除命令（rm -rf）。',
  },
  {
    pattern: /\bgit\s+push\b[^\n]*(?:--force|-f\b|--force-with-lease)/i,
    reason: '禁止强制推送（git push --force / -f），避免覆盖远端历史。',
  },
  {
    pattern: /\bgit\s+push\b[^\n]*\borigin\s+(?:[^\s:]+:)?(?:refs\/heads\/)?(?:main|master)\b/i,
    reason:
      '禁止直推 origin/main 或 origin/master（含 HEAD:main 等 refspec）；请留在当前功能分支提 PR。',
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

const PR_TASK_HEADING_RE = /(?:进度|任务|待办|todo|progress|tasks|remaining)/i;
const METADATA_HEADING_RE = /(?:变更类型|验证方式|红线自查|change\s*type|verification|checklist)/i;
const LEAN_WASM_TARGET_RE = /(?:^|[\\/])lean[a-z0-9._-]*\.wasm$/i;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

export const normalizeRepoPath = (rawPath) => {
  if (typeof rawPath !== 'string') return '';
  let cleaned = rawPath.trim().replace(/\\/g, '/');
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.replace(/^\/+/, '');
};

const normalizeStringArray = (value, fallback) => {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item) => typeof item === 'string' && item.trim().length > 0);
};

const normalizeLocalGates = (value) => {
  if (!Array.isArray(value)) return [];
  const gates = [];
  for (const entry of value) {
    if (Array.isArray(entry) && entry.length > 0 && entry.every((s) => typeof s === 'string')) {
      gates.push({
        label: entry.join(' '),
        command: entry[0],
        args: entry.slice(1),
        timeoutMs: 60_000,
      });
    } else if (entry && typeof entry === 'object' && typeof entry.command === 'string') {
      const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
      gates.push({
        label:
          typeof entry.label === 'string' && entry.label.trim()
            ? entry.label.trim()
            : [entry.command, ...args].join(' '),
        command: entry.command,
        args,
        timeoutMs:
          typeof entry.timeoutMs === 'number' && Number.isFinite(entry.timeoutMs)
            ? Math.max(1_000, entry.timeoutMs)
            : 60_000,
      });
    }
  }
  return gates;
};

/** Normalize a partial repo config object onto `DEFAULT_CONFIG`. */
export const normalizeGuardConfig = (rawConfig = {}) => {
  const input =
    rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {};
  const ctx = Array.isArray(input.sessionStartContext)
    ? input.sessionStartContext.map(String).join('\n')
    : typeof input.sessionStartContext === 'string' && input.sessionStartContext.trim()
      ? input.sessionStartContext
      : DEFAULT_CONFIG.sessionStartContext;

  const heavyRaw = input.heavySandboxGuard;
  const heavyEnabled =
    typeof heavyRaw === 'boolean'
      ? heavyRaw
      : Boolean(heavyRaw && typeof heavyRaw === 'object' && heavyRaw.enabled !== false);
  const heavyOpts = heavyRaw && typeof heavyRaw === 'object' ? heavyRaw : {};

  const threshold =
    typeof heavyOpts.largeWasmThresholdBytes === 'number' &&
    Number.isFinite(heavyOpts.largeWasmThresholdBytes)
      ? heavyOpts.largeWasmThresholdBytes
      : typeof input.largeWasmThresholdBytes === 'number' &&
          Number.isFinite(input.largeWasmThresholdBytes)
        ? input.largeWasmThresholdBytes
        : DEFAULT_CONFIG.largeWasmThresholdBytes;

  return {
    repo:
      typeof input.repo === 'string' && input.repo.trim() ? input.repo.trim() : DEFAULT_CONFIG.repo,
    sessionStartContext: ctx,
    protectedExact: normalizeStringArray(input.protectedExact, DEFAULT_CONFIG.protectedExact).map(
      normalizeRepoPath,
    ),
    protectedPrefixes: normalizeStringArray(
      input.protectedPrefixes,
      DEFAULT_CONFIG.protectedPrefixes,
    ).map(normalizeRepoPath),
    protectedRegexes: normalizeStringArray(input.protectedRegexes, DEFAULT_CONFIG.protectedRegexes),
    humanGateLabels: [
      ...new Set(
        normalizeStringArray(input.humanGateLabels, DEFAULT_CONFIG.humanGateLabels).map((label) =>
          label.trim().toLowerCase(),
        ),
      ),
    ],
    allowTestFiles: Boolean(input.allowTestFiles),
    heavySandboxGuard: heavyEnabled,
    largeWasmThresholdBytes: threshold,
    heavyLinkScripts: normalizeStringArray(
      heavyOpts.heavyLinkScripts ?? input.heavyLinkScripts,
      DEFAULT_CONFIG.heavyLinkScripts,
    ),
    heavyKernelBuildPattern:
      typeof (heavyOpts.heavyKernelBuildPattern ?? input.heavyKernelBuildPattern) === 'string'
        ? (heavyOpts.heavyKernelBuildPattern ?? input.heavyKernelBuildPattern)
        : DEFAULT_CONFIG.heavyKernelBuildPattern,
    localGates: normalizeLocalGates(input.localGates),
    includeCheckHint:
      typeof input.includeCheckHint === 'boolean'
        ? input.includeCheckHint
        : DEFAULT_CONFIG.includeCheckHint,
  };
};

/**
 * Load guard config from disk when an explicit path is provided.
 * Throws on missing, unreadable, invalid JSON, or invalid regex patterns so callers can fail closed.
 */
export const loadGuardConfig = (configPath) => {
  if (!configPath || !String(configPath).trim()) {
    return normalizeGuardConfig();
  }
  const absPath = resolve(String(configPath).trim());
  const raw = readFileSync(absPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Guard config must be a JSON object: ${absPath}`);
  }
  const normalized = normalizeGuardConfig(parsed);
  for (const pattern of normalized.protectedRegexes) {
    // Validate regex eagerly so malformed patterns fail closed.
    new RegExp(pattern);
  }
  if (normalized.heavySandboxGuard && normalized.heavyKernelBuildPattern) {
    new RegExp(normalized.heavyKernelBuildPattern, 'i');
  }
  return normalized;
};

export const isProtectedGatePath = (rawPath, config = DEFAULT_CONFIG) => {
  const path = normalizeRepoPath(rawPath);
  if (!path) return false;
  const exactList = config.protectedExact ?? DEFAULT_CONFIG.protectedExact;
  if (exactList.includes(path)) return true;
  if (config.allowTestFiles && /\.test\.[cm]?[jt]sx?$/i.test(path)) return false;
  const prefixes = config.protectedPrefixes ?? DEFAULT_CONFIG.protectedPrefixes;
  if (prefixes.some((prefix) => path.startsWith(prefix))) return true;
  const regexes = config.protectedRegexes ?? DEFAULT_CONFIG.protectedRegexes;
  for (const pattern of regexes) {
    try {
      if (new RegExp(pattern).test(path)) return true;
    } catch {
      return true;
    }
  }
  return false;
};

const normalizeLabelNames = (labels) => {
  if (!Array.isArray(labels)) return [];
  const names = [];
  for (const item of labels) {
    if (typeof item === 'string' && item.trim()) {
      names.push(item.trim().toLowerCase());
    } else if (item && typeof item === 'object' && typeof item.name === 'string') {
      const trimmed = item.name.trim().toLowerCase();
      if (trimmed) names.push(trimmed);
    }
  }
  return [...new Set(names)];
};

/** Return deduplicated human-review gate labels matching the active guard config. */
export const findHumanGateLabels = (labels, config = DEFAULT_CONFIG) => {
  const configured = new Set(
    normalizeStringArray(config?.humanGateLabels, DEFAULT_HUMAN_GATE_LABELS).map((label) =>
      label.trim().toLowerCase(),
    ),
  );
  if (configured.size === 0) return [];
  return normalizeLabelNames(labels).filter((label) => configured.has(label));
};

/** Evaluate whether an agent slot should immediately release and hand off a human-gated PR. */
export const evaluateHumanGateHandoff = (labels, options = {}) => {
  const matchedLabels = findHumanGateLabels(labels, options.config ?? DEFAULT_CONFIG);
  if (matchedLabels.length === 0) {
    return {
      handoff: false,
      matchedLabels: [],
      nextAction: 'continue_standard_flow',
      message: '',
    };
  }
  const prRef = options.source ? `${options.source}` : '当前 PR';
  const labelList = matchedLabels.join(', ');
  return {
    handoff: true,
    matchedLabels,
    nextAction: 'release_slot_and_claim_next',
    message: `[Trae Hook] ${prRef} 已标记人工审批门禁（${labelList}），已触发非阻塞交接：请立即释放当前槽位并认领下一个 \`agent:ready\` Issue，切勿空等人工合并。(Non-blocking handoff: release this lane slot now and claim the next \`agent:ready\` issue instead of waiting for human merge.)`,
  };
};

const extractTargetPaths = (toolInput) => {
  if (!toolInput || typeof toolInput !== 'object') return [];
  const candidates = [
    toolInput.file_path,
    toolInput.path,
    toolInput.Path,
    toolInput.target_file,
    toolInput.TargetFile,
  ];
  return candidates.map(normalizeRepoPath).filter(Boolean);
};

const extractCommandText = (toolInput) => {
  if (!toolInput || typeof toolInput !== 'object') return '';
  return String(
    toolInput.command ?? toolInput.CommandLine ?? toolInput.cmd ?? toolInput.script ?? '',
  );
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

/** Compute the Trae Beijing (UTC+8) schedule window classification. */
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
      if (ch === quote) quote = null;
      else current += ch;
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
    if (j < rest.length) j += 1;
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
 * Blocks heavy local commands that OOM ~3.8 GB cloud Trae sandboxes (when enabled by config).
 * Only process-level `TRAE_HOOK_ALLOW_HEAVY_LOCAL=1` bypasses this guard.
 */
export const findHeavySandboxViolation = (cmd, options = {}) => {
  if (!cmd) return null;
  const allowHeavy = options.allowHeavyLocal ?? process.env.TRAE_HOOK_ALLOW_HEAVY_LOCAL === '1';
  if (allowHeavy) return null;

  const cwd = options.cwd ?? process.cwd();
  const thresholdBytes = options.largeWasmThresholdBytes ?? LARGE_WASM_THRESHOLD_BYTES;
  const heavyLinkScripts = new Set(options.heavyLinkScripts ?? DEFAULT_CONFIG.heavyLinkScripts);
  const heavyKernelBuildRe = new RegExp(
    options.heavyKernelBuildPattern ?? DEFAULT_CONFIG.heavyKernelBuildPattern,
    'i',
  );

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
          // Ignore unreadable stat on small non-lean wasm fixtures.
        }
      }
      continue;
    }

    if (heavyLinkScripts.has(bin)) {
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
      if (args.includes('--build') && args.some((arg) => heavyKernelBuildRe.test(arg))) {
        return '禁止在低内存云端沙箱本地执行 `cmake --build` 全量构建 Lean 内核/ASan 目标，请 `git push` 交给 GitHub Actions runner 执行。';
      }
      continue;
    }

    if (bin === 'ninja' && args.some((arg) => heavyKernelBuildRe.test(arg))) {
      return '禁止在低内存云端沙箱本地执行 `ninja` 全量构建 Lean 内核/ASan 目标，请 `git push` 交给 GitHub Actions runner 执行。';
    }
  }

  return null;
};

/** 24/7 PreToolUse guard against destructive shell commands, root TODO.md, protected paths, and heavy local builds. */
export const evaluatePreToolUse = (payload, options = {}) => {
  const config = options.config ?? DEFAULT_CONFIG;
  const input = payload?.tool_input ?? payload?.input ?? {};
  const cmd = extractCommandText(input);
  if (cmd) {
    for (const rule of DANGEROUS_SHELL_RULES) {
      if (rule.pattern.test(cmd)) {
        return { decision: 'block', reason: `[Trae Hook] ${rule.reason}` };
      }
    }
    if (config.heavySandboxGuard) {
      const heavyViolation = findHeavySandboxViolation(cmd, {
        cwd: options.cwd,
        allowHeavyLocal: options.allowHeavyLocal,
        largeWasmThresholdBytes: options.largeWasmThresholdBytes ?? config.largeWasmThresholdBytes,
        heavyLinkScripts: config.heavyLinkScripts,
        heavyKernelBuildPattern: config.heavyKernelBuildPattern,
      });
      if (heavyViolation) {
        return { decision: 'block', reason: `[Trae Hook] ${heavyViolation}` };
      }
    }
  }

  for (const target of extractTargetPaths(input)) {
    if (/^todo\.md$/i.test(target)) {
      return {
        decision: 'block',
        reason:
          '[Trae Hook] 禁止在仓库根目录创建或修改临时 TODO.md 污染 Git 历史；请以 GitHub Issue / PR 描述作为唯一进度看板（在 commit message 写 `Check: #<Issue号> <关键词>` 自动打勾，`gh` CLI 仅作可选工具）。',
      };
    }
    if (isProtectedGatePath(target, config)) {
      return {
        decision: 'block',
        reason: `[Trae Hook] 禁止在无人值守任务中修改受保护门禁或监工配置（${target}）；请改回业务代码并修复根因。`,
      };
    }
  }

  return { decision: 'allow' };
};

export const formatSessionStartOutput = (context = DEFAULT_SESSION_START_CONTEXT) => ({
  hookSpecificOutput: {
    hookEventName: 'SessionStart',
    additionalContext: context,
  },
});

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

export const formatStopOutput = (verdict) => {
  if (verdict?.decision === 'block') {
    return {
      decision: 'block',
      reason: verdict.reason || '[Trae Hook] 当前轮次尚未满足结束条件。',
    };
  }
  return {};
};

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

export const parseGithubRepoFromRemote = (remoteUrl) => {
  const raw = String(remoteUrl ?? '').trim();
  if (!raw) return null;
  const match = /(?:github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
};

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
          if (Array.isArray(pr.labels)) {
            result.labels = normalizeLabelNames(pr.labels);
          }
          return result;
        }
      }
    } catch {
      // Ignore network errors and fall back to Issue lookup.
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
      // Silently degrade when offline or rate-limited.
    }
  }

  return null;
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

const runLocalGates = (cwd, gates = []) => {
  for (const gate of gates) {
    const res = spawnSync(gate.command, gate.args, {
      cwd,
      encoding: 'utf8',
      shell: process.platform === 'win32' && gate.command === 'pnpm',
      timeout: gate.timeoutMs ?? 60_000,
    });
    if (res.error) {
      return { ok: false, summary: `${gate.label} 执行失败（${res.error.message}）` };
    }
    if (res.status !== 0) {
      return { ok: false, summary: `${gate.label} 退出码 ${res.status}` };
    }
  }
  return { ok: true };
};

const resolveTrackingContext = (cwd) => {
  let branch = '';
  try {
    branch = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    // Detached HEAD or non-git directory.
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
    // No origin remote.
  }

  return { branch, issueNum, remoteRepo };
};

const fetchGithubTracker = async (cwd) => {
  try {
    const prOut = execFileSync('gh', ['pr', 'view', '--json', 'number,body,state,isDraft,labels'], {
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
      if (Array.isArray(pr.labels)) result.labels = normalizeLabelNames(pr.labels);
      return result;
    }
  } catch {
    // Fall back to Issue / REST API lookup.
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
      // Fall back to REST API.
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
  const includeCheckHint = options.config?.includeCheckHint ?? DEFAULT_CONFIG.includeCheckHint;
  const checkHint = includeCheckHint
    ? '在 commit message 中附带 `Check: #<Issue号> <关键词>` 执行 '
    : '执行 ';

  if (window.mode === 'wrap_up') {
    if (gitState.dirty || gitState.unpushed) {
      return {
        decision: 'block',
        reason: `即将进入 ${window.nextPeak} 高峰时段（${window.label}），请立刻${checkHint}\`git commit\`、\`git push\`（如方便可挂 Draft PR；无需强制依赖 \`gh\` CLI，Actions 会自动勾选 Issue 进度），禁止提交本地 TODO.md，然后结束。`,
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
      reason: `本地门禁尚未通过（${options.gateResult.summary || '本地门禁失败'}），请修复后再结束当前轮次。`,
    };
  }

  if (gitState.dirty || gitState.unpushed) {
    return {
      decision: 'block',
      reason: `本地仍有未提交或未推送的改动，请先${checkHint}\`git commit\` 与 \`git push\`（如尚未建 PR 请挂 Draft PR），然后再结束。`,
    };
  }

  if (options.ciState && !options.ciState.ok) {
    return {
      decision: 'block',
      reason: `CI/CD 监工拦截（${options.ciState.summary || 'CI 未通过'}），请复现修复、推送并确认 PR 检查全绿后再结束。`,
    };
  }

  const labels = options.labels ?? options.ciState?.labels ?? [];
  const handoff = evaluateHumanGateHandoff(labels, {
    config: options.config ?? DEFAULT_CONFIG,
    source: options.source,
  });
  const prOpenReadyForHandoff =
    resolvedPrState === 'OPEN' &&
    !resolvedIsDraft &&
    !gitState.dirty &&
    !gitState.unpushed &&
    (!options.gateResult || Boolean(options.gateResult.ok)) &&
    (!options.ciState || Boolean(options.ciState.ok));

  if (prOpenReadyForHandoff && handoff.handoff) {
    return {
      decision: 'allow',
      handoff: true,
      matchedLabels: handoff.matchedLabels,
      reason: handoff.message,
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
      const doneHint = includeCheckHint
        ? '在 commit message 写入 `Check: #<Issue号> <关键词>` 后 push（Actions 自动勾选 `[x]`，`gh` CLI 可选）'
        : '完成验证并勾选进度';
      return {
        decision: 'block',
        reason: `${options.source || '关联 GitHub Issue/PR'} 仍有 ${pending.length} 项待办未完成（下一项：「${pending[0]}」），请继续完成、跑通验证，并${doneHint}，然后再结束。`,
      };
    }
  }

  return { decision: 'allow' };
};

const readFlagValue = (argv, flag) => {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return '';
};

const readStdinSafe = () => {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
};

const main = async () => {
  const argv = process.argv.slice(2);
  const argEvent = readFlagValue(argv, '--event');
  const explicitConfigPath =
    readFlagValue(argv, '--config') || (process.env.TRAE_HOOK_GUARD_CONFIG || '').trim();

  const rawInput = readStdinSafe();
  let payload = {};
  if (rawInput.trim()) {
    try {
      const parsed = JSON.parse(rawInput);
      if (parsed && typeof parsed === 'object') payload = parsed;
    } catch {
      payload = {};
    }
  }

  const eventName = String(
    argEvent || payload.hook_event_name || process.env.TRAE_HOOK_EVENT || '',
  );

  let config;
  try {
    config = loadGuardConfig(explicitConfigPath);
  } catch (err) {
    const msg = `[Trae Hook] 无法加载配置文件（${explicitConfigPath}）：${err instanceof Error ? err.message : String(err)}`;
    if (eventName === 'Stop') {
      process.stdout.write(
        `${JSON.stringify(formatStopOutput({ decision: 'block', reason: msg }))}\n`,
      );
    } else if (eventName === 'SessionStart') {
      process.stdout.write(
        `${JSON.stringify(formatSessionStartOutput(DEFAULT_SESSION_START_CONTEXT))}\n`,
      );
    } else {
      process.stdout.write(
        `${JSON.stringify(formatPreToolUseOutput({ decision: 'block', reason: msg }))}\n`,
      );
    }
    return;
  }

  if (eventName === 'SessionStart') {
    process.stdout.write(
      `${JSON.stringify(formatSessionStartOutput(config.sessionStartContext))}\n`,
    );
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
      config,
      source: tracker?.source,
      trackerKind: tracker?.trackerKind,
      prState,
      isDraft,
      labels: tracker?.labels,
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
      config.localGates.length > 0 &&
      (gitState.dirty || gitState.unpushed || Boolean(tracker));
    const gateResult = shouldRunGate ? runLocalGates(cwd, config.localGates) : { ok: true };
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

  const verdict = evaluatePreToolUse(payload, { config });
  process.stdout.write(`${JSON.stringify(formatPreToolUseOutput(verdict))}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
