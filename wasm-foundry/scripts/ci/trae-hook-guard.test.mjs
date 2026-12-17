import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyCiRollup,
  evaluatePreToolUse,
  evaluateStopHook,
  fetchGithubTrackerViaApi,
  formatPreToolUseOutput,
  formatSessionStartOutput,
  formatStopOutput,
  getTraeScheduleWindow,
  parseGithubRepoFromRemote,
  SESSION_START_CONTEXT,
} from './trae-hook-guard.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = resolve(SCRIPT_DIR, 'trae-hook-guard.mjs');

afterEach(() => {
  delete process.env.TRAE_HOOK_NOW;
  delete process.env.TRAE_HOOK_ALLOW_HEAVY_LOCAL;
});

describe('lean4-wasm Trae 无人值守监工 Hook', () => {
  it('`.trae/hooks.json` 符合官方 schema（含顶层 version: 1 与 Stop group 级 loop_limit: 20）', () => {
    const repoRoot = resolve(SCRIPT_DIR, '../../..');
    const hooksPath = resolve(repoRoot, '.trae/hooks.json');
    const rawHooks = existsSync(hooksPath)
      ? readFileSync(hooksPath, 'utf8')
      : execFileSync('git', ['-C', repoRoot, 'show', 'HEAD:.trae/hooks.json'], {
          encoding: 'utf8',
        });
    const config = JSON.parse(rawHooks);
    expect(config.version).toBe(1);
    expect(config.hooks.PreToolUse[0].matcher).toBe('.*');
    expect(config.hooks.Stop[0].loop_limit).toBe(20);
    expect(config.hooks.Stop[0].hooks[0].loop_limit).toBeUndefined();
  });

  it('SessionStart 输出符合官方 hookSpecificOutput.additionalContext 协议并注入双语规则', () => {
    const out = formatSessionStartOutput();
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: SESSION_START_CONTEXT,
      },
    });
    expect(SESSION_START_CONTEXT).toContain('lane:agent-1..4,status:in-progress');
    expect(SESSION_START_CONTEXT).toContain('DIV-ID');
    expect(SESSION_START_CONTEXT).toContain('allow-gate-edit');
    expect(SESSION_START_CONTEXT).toContain('简体中文');
    expect(SESSION_START_CONTEXT).toContain('## Summary');

    const cliRun = spawnSync(process.execPath, [HOOK_SCRIPT, '--event', 'SessionStart'], {
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
      encoding: 'utf8',
    });
    expect(cliRun.status).toBe(0);
    const parsed = JSON.parse(cliRun.stdout);
    expect(parsed.hookSpecificOutput?.hookEventName).toBe('SessionStart');
    expect(parsed.hookSpecificOutput?.additionalContext).toContain('lean4-wasm');
  });

  it('stdout 格式化严格遵守 Trae 官方 PreToolUse 与 Stop JSON 协议', () => {
    const preBlock = formatPreToolUseOutput({ decision: 'block', reason: '禁止强推' });
    expect(preBlock).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '禁止强推',
      },
    });
    expect(preBlock.decision).toBeUndefined();
    expect(formatPreToolUseOutput({ decision: 'allow' })).toEqual({});

    expect(formatStopOutput({ decision: 'block', reason: '还有待办' })).toEqual({
      decision: 'block',
      reason: '还有待办',
    });
    const stopAllow = formatStopOutput({ decision: 'allow' });
    expect(stopAllow).toEqual({});
    expect(stopAllow.decision).toBeUndefined();
  });

  it('CLI 端到端执行输出官方协议格式（PreToolUse 拦截/放行、Stop 忙时放行）', () => {
    const blockedRun = spawnSync(process.execPath, [HOOK_SCRIPT, '--event', 'PreToolUse'], {
      input: JSON.stringify({ tool_input: { command: 'git push origin HEAD:main' } }),
      encoding: 'utf8',
    });
    expect(blockedRun.status).toBe(0);
    const blockedJson = JSON.parse(blockedRun.stdout);
    expect(blockedJson.hookSpecificOutput?.hookEventName).toBe('PreToolUse');
    expect(blockedJson.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(blockedJson.hookSpecificOutput?.permissionDecisionReason).toContain('HEAD:main');

    const allowedRun = spawnSync(process.execPath, [HOOK_SCRIPT, '--event', 'PreToolUse'], {
      input: JSON.stringify({ tool_input: { command: 'pnpm test' } }),
      encoding: 'utf8',
    });
    expect(allowedRun.status).toBe(0);
    expect(JSON.parse(allowedRun.stdout)).toEqual({});

    const peakStopRun = spawnSync(process.execPath, [HOOK_SCRIPT, '--event', 'Stop'], {
      input: JSON.stringify({ hook_event_name: 'Stop' }),
      encoding: 'utf8',
      env: { ...process.env, TRAE_HOOK_NOW: '2026-12-01T10:30:00+08:00' },
    });
    expect(peakStopRun.status).toBe(0);
    expect(JSON.parse(peakStopRun.stdout)).toEqual({});
  });

  it('PreToolUse 24 小时拦截危险命令、保护分支直推与门禁篡改', () => {
    expect(evaluatePreToolUse({ tool_input: { command: 'git push origin main' } }).decision).toBe(
      'block',
    );
    expect(evaluatePreToolUse({ tool_input: { command: 'git push origin master' } }).decision).toBe(
      'block',
    );
    expect(
      evaluatePreToolUse({ tool_input: { command: 'git push origin HEAD:main' } }).decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({ tool_input: { command: 'git reset --hard HEAD~1' } }).decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({ tool_input: { command: 'gh pr merge 255 --squash' } }).decision,
    ).toBe('block');
    expect(evaluatePreToolUse({ tool_input: { command: 'rm -rf ~' } }).decision).toBe('block');
    expect(
      evaluatePreToolUse({
        tool_input: { file_path: 'wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts' },
      }).decision,
    ).toBe('block');
    expect(evaluatePreToolUse({ tool_input: { file_path: 'TODO.md' } }).decision).toBe('block');
    expect(evaluatePreToolUse({ tool_input: { file_path: './todo.md' } }).decision).toBe('block');
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'pnpm test', file_path: 'src/library/ir_interpreter.cpp' },
      }).decision,
    ).toBe('allow');
  });

  it('PreToolUse 拦截会撑爆 3.8 GB 云端沙箱的 wasm-opt 与全量内核重型命令，并允许轻活', () => {
    // 拦截 lean*.wasm 上的 wasm-opt（含绝对路径）
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'wasm-opt -O3 lean-lsp.wasm -o lean-lsp.opt.wasm' },
      }).decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({
        tool_input: { command: '/usr/bin/wasm-opt -Oz dist/lean.wasm -o out.wasm' },
      }).decision,
    ).toBe('block');

    // 拦截超过体积阈值的大 .wasm 文件上的 wasm-opt
    const tempDir = mkdtempSync(join(tmpdir(), 'trae-hook-wasm-'));
    try {
      const bigWasm = join(tempDir, 'custom-bundle.wasm');
      writeFileSync(bigWasm, Buffer.alloc(64));
      expect(
        evaluatePreToolUse(
          { tool_input: { command: `wasm-opt -O3 "${bigWasm}" -o out.wasm` } },
          { cwd: tempDir, largeWasmThresholdBytes: 16 },
        ).decision,
      ).toBe('block');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    // 放行版本探测、极小非 lean*.wasm 夹具与纯代码搜索
    expect(evaluatePreToolUse({ tool_input: { command: 'wasm-opt --version' } }).decision).toBe(
      'allow',
    );
    expect(
      evaluatePreToolUse({ tool_input: { command: 'wasm-opt -O3 tiny-fixture.wasm -o out.wasm' } })
        .decision,
    ).toBe('allow');
    expect(evaluatePreToolUse({ tool_input: { command: 'git grep wasm-opt' } }).decision).toBe(
      'allow',
    );

    // 拦截全量链接脚本、emcmake/em++ 链接 lean*.wasm 与全量 stage1/build-asan 构建
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'bash wasm-foundry/scripts/link-wasm64-lsp.sh' },
      }).decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({
        tool_input: { command: './wasm-foundry/scripts/link-wasm64-release.sh' },
      }).decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({ tool_input: { command: 'emcmake cmake -S . -B build-wasm64' } })
        .decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({ tool_input: { command: 'emcc foo.o -o lean-lsp.wasm' } }).decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({ tool_input: { command: 'cmake --build build-asan --target stage1' } })
        .decision,
    ).toBe('block');

    // 放行脚本静态检查与单测轻活
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'bash -n wasm-foundry/scripts/link-wasm64-lsp.sh' },
      }).decision,
    ).toBe('allow');
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'shellcheck wasm-foundry/scripts/link-wasm64-lsp.sh' },
      }).decision,
    ).toBe('allow');
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'pnpm --dir wasm-foundry run test:coverage' },
      }).decision,
    ).toBe('allow');

    // 命令行内联变量不得绕过；仅进程级 TRAE_HOOK_ALLOW_HEAVY_LOCAL=1 可放行
    expect(
      evaluatePreToolUse({
        tool_input: {
          command: 'TRAE_HOOK_ALLOW_HEAVY_LOCAL=1 wasm-opt -O3 lean-lsp.wasm -o out.wasm',
        },
      }).decision,
    ).toBe('block');
    process.env.TRAE_HOOK_ALLOW_HEAVY_LOCAL = '1';
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'wasm-opt -O3 lean-lsp.wasm -o out.wasm' },
      }).decision,
    ).toBe('allow');
  });

  it('解析 GitHub remote URL 并在无 gh 登录态时通过 REST API 兜底查询 PR / Issue', async () => {
    expect(parseGithubRepoFromRemote('https://github.com/Qedium/lean4-wasm.git')).toEqual({
      owner: 'Qedium',
      repo: 'lean4-wasm',
    });
    expect(parseGithubRepoFromRemote('git@github.com:Qedium/lean4-wasm.git')).toEqual({
      owner: 'Qedium',
      repo: 'lean4-wasm',
    });
    expect(parseGithubRepoFromRemote('https://gitlab.com/foo/bar.git')).toBeNull();

    const calls = [];
    const prResult = await fetchGithubTrackerViaApi({
      owner: 'Qedium',
      repo: 'lean4-wasm',
      branch: 'feat/issue-42-hook',
      issueNum: '42',
      token: 'tok_abc',
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers });
        return {
          ok: true,
          json: async () => [{ number: 99, state: 'open', draft: false, body: '## Summary\nOK\n' }],
        };
      },
    });
    expect(prResult).toEqual({
      source: 'PR #99',
      trackerKind: 'pr',
      body: '## Summary\nOK\n',
      state: 'OPEN',
      isDraft: false,
    });
    expect(calls[0].headers.Authorization).toBe('Bearer tok_abc');

    const issueResult = await fetchGithubTrackerViaApi({
      owner: 'Qedium',
      repo: 'lean4-wasm',
      branch: 'feat/issue-42-hook',
      issueNum: '42',
      fetchImpl: async (url) => {
        if (url.includes('/pulls?')) return { ok: true, json: async () => [] };
        return { ok: true, json: async () => ({ number: 42, body: '- [ ] Task A\n' }) };
      },
    });
    expect(issueResult).toEqual({
      source: 'Issue #42',
      trackerKind: 'issue',
      body: '- [ ] Task A\n',
    });
  });

  it('按北京时间（UTC+8）准确划分闲时/收工窗口/忙时', () => {
    expect(getTraeScheduleWindow(new Date('2026-12-01T02:00:00+08:00')).mode).toBe('off_peak'); // 周二 02:00
    expect(getTraeScheduleWindow(new Date('2026-12-01T08:45:00+08:00')).mode).toBe('wrap_up'); // 周二 08:45
    expect(getTraeScheduleWindow(new Date('2026-12-01T09:30:00+08:00')).mode).toBe('peak'); // 周二 09:30
    expect(getTraeScheduleWindow(new Date('2026-12-01T12:30:00+08:00')).mode).toBe('off_peak'); // 周二 12:30
    expect(getTraeScheduleWindow(new Date('2026-12-01T13:45:00+08:00')).mode).toBe('wrap_up'); // 周二 13:45
    expect(getTraeScheduleWindow(new Date('2026-12-01T15:00:00+08:00')).mode).toBe('peak'); // 周二 15:00
    expect(getTraeScheduleWindow(new Date('2026-12-01T21:00:00+08:00')).mode).toBe('off_peak'); // 周二 21:00
    expect(getTraeScheduleWindow(new Date('2026-12-05T10:30:00+08:00')).mode).toBe('off_peak'); // 周六全天
    expect(getTraeScheduleWindow(new Date('2026-12-06T16:00:00+08:00')).mode).toBe('off_peak'); // 周日全天
  });

  it('CI 检查汇总按名称去重并优先采用最新成功状态，准确识别失败与排队项', () => {
    const rollup = [
      {
        name: 'Foundry Static',
        status: 'COMPLETED',
        conclusion: 'CANCELLED',
        completedAt: '2026-12-01T10:00:00Z',
      },
      {
        name: 'Foundry Static',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-12-01T10:05:00Z',
      },
      { name: 'Foundry Test', status: 'IN_PROGRESS', conclusion: '' },
      { name: 'CPP Gate', status: 'COMPLETED', conclusion: 'FAILURE' },
    ];
    expect(classifyCiRollup(rollup)).toEqual({
      failed: ['CPP Gate'],
      pending: ['Foundry Test'],
    });
  });

  it('忙时直接放行；收工暂存窗口要求 commit Check 指令 + push；闲时监督 Issue/PR 进度、本地门禁与 CI 全绿释放槽位', () => {
    // 忙时（即使有未勾待办与未过门禁也不续跑）
    process.env.TRAE_HOOK_NOW = '2026-12-01T10:00:00+08:00';
    expect(
      evaluateStopHook('- [ ] Fix RC tail reuse leak\n', {
        gitState: { dirty: true, unpushed: true },
        gateResult: { ok: false, summary: 'lint failed' },
        trackerKind: 'issue',
        source: 'Issue #14',
      }).decision,
    ).toBe('allow');

    // 收工暂存窗口（08:30–09:00）
    process.env.TRAE_HOOK_NOW = '2026-12-01T08:40:00+08:00';
    const wrapBlock = evaluateStopHook('- [ ] Next task\n', {
      gitState: { dirty: true, unpushed: false },
    });
    expect(wrapBlock.decision).toBe('block');
    expect(wrapBlock.reason).toContain('09:00');
    expect(wrapBlock.reason).toContain('Draft PR');
    expect(wrapBlock.reason).toContain('Check: #');
    const wrapCiFail = evaluateStopHook('- [ ] Next task\n', {
      gitState: { dirty: false, unpushed: false },
      ciState: { ok: false, summary: 'PR #17 有 1 项 CI 检查失败：CPP Gate' },
    });
    expect(wrapCiFail.decision).toBe('block');
    expect(wrapCiFail.reason).toContain('远端 CI 检查未通过');
    expect(
      evaluateStopHook('- [ ] Next task\n', {
        gitState: { dirty: false, unpushed: false },
      }).decision,
    ).toBe('allow');

    // 闲时（Issue 待办追踪）
    process.env.TRAE_HOOK_NOW = '2026-12-01T23:00:00+08:00';
    const res = evaluateStopHook('- [ ] Fix RC tail reuse leak\n', {
      trackerKind: 'issue',
      source: 'Issue #14',
    });
    expect(res.decision).toBe('block');
    expect(res.reason).toContain('Issue #14');
    expect(res.reason).toContain('1 项待办未完成');

    // 闲时（PR 描述追踪：仅进度区未勾待办阻断，模板元数据区的 [ ] 不误杀）
    const prWithProgress = [
      '## 进度',
      '- [x] Stage 1',
      '- [ ] Stage 2',
      '## 验证方式',
      '- [ ] 真机 E2E',
    ].join('\n');
    const prBlock = evaluateStopHook(prWithProgress, { trackerKind: 'pr', source: 'PR #17' });
    expect(prBlock.decision).toBe('block');
    expect(prBlock.reason).toContain('PR #17');
    expect(prBlock.reason).toContain('Stage 2');

    const prOnlyMetadataUnchecked = [
      '## 变更摘要',
      '完成优化',
      '## 进度',
      '- [x] Stage 1',
      '## 变更类型',
      '- [ ] 新功能',
      '## 验证方式',
      '- [x] `pnpm test`',
      '- [ ] 真机浏览器回归',
    ].join('\n');
    expect(
      evaluateStopHook(prOnlyMetadataUnchecked, {
        trackerKind: 'pr',
        source: 'PR #17',
        gateResult: { ok: true },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateStopHook('- [x] Done\n', {
        trackerKind: 'issue',
        gateResult: { ok: false, summary: 'typecheck 失败' },
      }).decision,
    ).toBe('block');
    expect(
      evaluateStopHook('- [x] Done\n', { trackerKind: 'issue', gateResult: { ok: true } }).decision,
    ).toBe('allow');

    // 闲时未提交/未推送改动阻断
    const dirtyOffPeak = evaluateStopHook('- [x] Done\n', {
      trackerKind: 'issue',
      gateResult: { ok: true },
      gitState: { dirty: true, unpushed: false },
    });
    expect(dirtyOffPeak.decision).toBe('block');
    expect(dirtyOffPeak.reason).toContain('git push');

    // PR 已 OPEN、非 Draft、工作区干净已推送且 CI 全绿 -> 立即放行释放车道槽位
    expect(
      evaluateStopHook('## 进度\n- [ ] Follow-up item\n', {
        trackerKind: 'pr',
        source: 'PR #256',
        prState: 'OPEN',
        isDraft: false,
        gitState: { dirty: false, unpushed: false },
        gateResult: { ok: true },
        ciState: { ok: true, prState: 'OPEN', isDraft: false },
      }).decision,
    ).toBe('allow');

    // CI 失败或排队超时时阻断并给出诊断信息
    const ciBlocked = evaluateStopHook('## 进度\n- [x] Done\n', {
      trackerKind: 'pr',
      source: 'PR #256',
      prState: 'OPEN',
      isDraft: false,
      gitState: { dirty: false, unpushed: false },
      gateResult: { ok: true },
      ciState: { ok: false, summary: 'PR #256 有 1 项 CI 检查失败：Foundry Test' },
    });
    expect(ciBlocked.decision).toBe('block');
    expect(ciBlocked.reason).toContain('CI/CD 监工拦截');
    expect(ciBlocked.reason).toContain('Foundry Test');

    const ciPendingBlocked = evaluateStopHook('## 进度\n- [x] Done\n', {
      trackerKind: 'pr',
      source: 'PR #256',
      prState: 'OPEN',
      isDraft: false,
      gitState: { dirty: false, unpushed: false },
      gateResult: { ok: true },
      ciState: { ok: false, summary: 'PR #256 仍有 1 项 CI 检查运行/排队中：CPP Gate' },
    });
    expect(ciPendingBlocked.decision).toBe('block');
    expect(ciPendingBlocked.reason).toContain('运行/排队中');

    // MERGED / CLOSED PR 立即放行
    expect(
      evaluateStopHook('- [ ] Residual task\n', {
        prState: 'MERGED',
        gitState: { dirty: true, unpushed: true },
      }).decision,
    ).toBe('allow');
  });
});
