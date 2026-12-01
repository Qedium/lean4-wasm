import { afterEach, describe, expect, it } from 'vitest';
import { evaluatePreToolUse, evaluateStopHook, getTraeScheduleWindow } from './trae-hook-guard.mjs';

afterEach(() => {
  delete process.env.TRAE_HOOK_NOW;
});

describe('lean4-wasm Trae 无人值守监工 Hook', () => {
  it('PreToolUse 24 小时拦截危险命令、保护分支直推与门禁篡改', () => {
    expect(
      evaluatePreToolUse({ tool_input: { command: 'git push origin wasm64-v4.36.0' } }).decision,
    ).toBe('block');
    expect(evaluatePreToolUse({ tool_input: { command: 'rm -rf ~' } }).decision).toBe('block');
    expect(
      evaluatePreToolUse({
        tool_input: { file_path: 'wasm-foundry/scripts/ci/run-cpp-sanitizer-gate.ts' },
      }).decision,
    ).toBe('block');
    expect(
      evaluatePreToolUse({
        tool_input: { command: 'pnpm test', file_path: 'src/library/ir_interpreter.cpp' },
      }).decision,
    ).toBe('allow');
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

  it('忙时直接放行；收工暂存窗口仅在未提交/未推送时要求 Draft PR 暂存；闲时正常监工', () => {
    // 忙时（即使有未勾 TODO 与未过门禁也不续跑）
    process.env.TRAE_HOOK_NOW = '2026-12-01T10:00:00+08:00';
    expect(
      evaluateStopHook('- [ ] Fix RC tail reuse leak\n', {
        gitState: { dirty: true, unpushed: true },
        gateResult: { ok: false, summary: 'lint failed' },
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
    expect(
      evaluateStopHook('- [ ] Next task\n', {
        gitState: { dirty: false, unpushed: false },
      }).decision,
    ).toBe('allow');

    // 闲时（工作日晚间 / 凌晨 / 周末）
    process.env.TRAE_HOOK_NOW = '2026-12-01T23:00:00+08:00';
    const res = evaluateStopHook('- [ ] Fix RC tail reuse leak\n');
    expect(res.decision).toBe('block');
    expect(res.reason).toContain('1 项未完成');
    expect(
      evaluateStopHook('- [x] Done\n', { gateResult: { ok: false, summary: 'typecheck 失败' } })
        .decision,
    ).toBe('block');
    expect(evaluateStopHook('- [x] Done\n', { gateResult: { ok: true } }).decision).toBe('allow');
  });
});
