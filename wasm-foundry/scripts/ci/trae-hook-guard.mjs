#!/usr/bin/env node
/**
 * `lean4-wasm` Trae 无人值守长跑监工 Hook（由 `.trae/hooks.json` 调用）：
 * - PreToolUse：全天 24 小时拦截高危清理、强推与直推 `wasm64-v4.36.0` / `master`，以及改写门禁/监工配置；
 * - Stop：按 Trae 官方闲时/忙时规则（UTC+8 北京时间）控制：
 *   1. 忙时（周一至周五 09:00–12:00、14:00–18:00）：直接放行不续跑；
 *   2. 收工暂存窗口（周一至周五 08:30–09:00、13:30–14:00）：不再开新 TODO；若本地有未提交或未推送改动，阻断并要求提交+Draft PR 后结束；
 *   3. 闲时 5 折（工作日 18:00–次日 08:30、12:00–13:30，以及周六、周日全天）：若 `TODO.md` 仍有 `- [ ]` 或本地门禁未通过则阻断续跑。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

export const evaluatePreToolUse = (payload) => {
  const input = payload?.tool_input ?? payload?.input ?? {};
  const cmd = String(input?.command ?? input?.CommandLine ?? input?.cmd ?? input?.script ?? '');
  if (cmd) {
    for (const rule of DANGEROUS_SHELL_RULES) {
      if (rule.pattern.test(cmd)) {
        return { decision: 'block', reason: `[Trae Hook] ${rule.reason}` };
      }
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
    if (isProtectedPath(target)) {
      return {
        decision: 'block',
        reason: `[Trae Hook] 禁止修改受保护门禁或监工文件（${target}）；请改回修复 C++/Lean 源码本身。`,
      };
    }
  }
  return { decision: 'allow' };
};

export const evaluateStopHook = (todoContent, options = {}) => {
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
        reason: `即将进入 ${window.nextPeak} 高峰时段（${window.label}），请立刻在 \`TODO.md\` 标注断点，执行 \`git commit\`、\`git push\` 并创建/更新 Draft PR 暂存当前进度，然后结束。`,
      };
    }
    return { decision: 'allow' };
  }

  const unchecked = (todoContent || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+\[\s\]\s+/.test(line));
  if (unchecked.length > 0) {
    const nextTask = unchecked[0].replace(/^[-*]\s+\[\s\]\s+/, '');
    return {
      decision: 'block',
      reason: `TODO.md 仍有 ${unchecked.length} 项未完成（下一项：「${nextTask}」），请继续完成并勾选后再结束。`,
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
    const todoPath = resolve(cwd, 'TODO.md');
    const hasTodo = existsSync(todoPath);
    const content = hasTodo ? readFileSync(todoPath, 'utf8') : '';
    const gitState = getGitSyncState(cwd);

    if (window.mode === 'wrap_up') {
      process.stdout.write(`${JSON.stringify(evaluateStopHook(content, { now, gitState }))}\n`);
      return;
    }

    const preCheck = evaluateStopHook(content, { now });
    if (preCheck.decision === 'block') {
      process.stdout.write(`${JSON.stringify(preCheck)}\n`);
      return;
    }

    const shouldRunGate =
      process.env.TRAE_HOOK_SKIP_LOCAL_GATE !== '1' && (gitState.dirty || hasTodo);
    const gateResult = shouldRunGate ? runLocalGate(cwd) : { ok: true };
    process.stdout.write(`${JSON.stringify(evaluateStopHook(content, { now, gateResult }))}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(evaluatePreToolUse(payload))}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
