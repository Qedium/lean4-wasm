import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../../..');
const CONFIG_PATH = resolve(REPO_ROOT, '.github/trae-hook-guard.json');
const SIBLING_ENGINE_PATH = resolve(REPO_ROOT, '../.github/scripts/trae-hook-guard.mjs');
const HAS_SIBLING_ENGINE = existsSync(SIBLING_ENGINE_PATH);

describe('lean4-wasm Trae 监工 Hook 配置与集成冒烟', () => {
  it('过渡期薄启动器与 canonical 兜底副本已移除', () => {
    expect(existsSync(resolve(SCRIPT_DIR, 'trae-hook-guard.mjs'))).toBe(false);
    expect(existsSync(resolve(SCRIPT_DIR, 'trae-hook-guard.canonical.mjs'))).toBe(false);
  });

  it('仓库配置 `.github/trae-hook-guard.json` 符合 schema 且精简（<30 行）', () => {
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    expect(raw.trimEnd().split(/\r?\n/).length).toBeLessThan(30);
    expect(raw).not.toContain('wasm-foundry/scripts/ci/trae-hook-guard.mjs');
    expect(raw).not.toContain('trae-hook-guard.canonical.mjs');

    const config = JSON.parse(raw);
    expect(config.repo).toBe('lean4-wasm');
    expect(config.heavySandboxGuard).toBe(true);
    expect(config.humanGateLabels).toEqual([
      'review:deep',
      'impact:tcb',
      'human:architecture',
      'needs-human-review',
    ]);

    expect(Array.isArray(config.sessionStartContext)).toBe(true);
    expect(config.sessionStartContext.length).toBeGreaterThan(0);
    const contextText = config.sessionStartContext.join('\n');
    expect(contextText).toContain('lane:agent-1..4,status:in-progress');
    expect(contextText).toContain('DIV-ID');
    expect(contextText).toContain('allow-gate-edit');
    expect(contextText).toContain('.github/trae-hook-guard.json');
    expect(contextText).toContain('简体中文');
    expect(contextText).toContain('## Summary');

    expect(Array.isArray(config.protectedExact)).toBe(true);
    expect(config.protectedExact).toContain('.trae/hooks.json');
    expect(config.protectedExact).toContain('.github/trae-hook-guard.json');
    expect(config.protectedExact).toContain('AGENTS.md');

    expect(Array.isArray(config.protectedPrefixes)).toBe(true);
    expect(config.protectedPrefixes).toContain('.github/workflows/');
    expect(config.protectedPrefixes).toContain('.github/actions/');

    expect(Array.isArray(config.protectedRegexes)).toBe(true);
    for (const pattern of config.protectedRegexes) {
      expect(typeof pattern).toBe('string');
      expect(() => new RegExp(pattern)).not.toThrow();
    }

    expect(Array.isArray(config.localGates)).toBe(true);
    expect(config.localGates.length).toBeGreaterThan(0);
    for (const gate of config.localGates) {
      expect(Array.isArray(gate)).toBe(true);
      expect(gate.length).toBeGreaterThan(0);
    }
  });

  it.skipIf(!HAS_SIBLING_ENGINE)(
    '同级控制面引擎存在时通过 SessionStart / PreToolUse / Stop 集成冒烟',
    () => {
      const sessionRun = spawnSync(
        process.execPath,
        [SIBLING_ENGINE_PATH, '--config', CONFIG_PATH, '--event', 'SessionStart'],
        {
          cwd: REPO_ROOT,
          input: JSON.stringify({ hook_event_name: 'SessionStart' }),
          encoding: 'utf8',
        },
      );
      expect(sessionRun.status).toBe(0);
      const sessionJson = JSON.parse(sessionRun.stdout);
      expect(sessionJson.hookSpecificOutput?.hookEventName).toBe('SessionStart');
      expect(sessionJson.hookSpecificOutput?.additionalContext).toContain('lean4-wasm');

      const blockedRun = spawnSync(
        process.execPath,
        [SIBLING_ENGINE_PATH, '--config', CONFIG_PATH, '--event', 'PreToolUse'],
        {
          cwd: REPO_ROOT,
          input: JSON.stringify({ tool_input: { command: 'git push origin HEAD:main' } }),
          encoding: 'utf8',
        },
      );
      expect(blockedRun.status).toBe(0);
      const blockedJson = JSON.parse(blockedRun.stdout);
      expect(blockedJson.hookSpecificOutput?.hookEventName).toBe('PreToolUse');
      expect(blockedJson.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(blockedJson.hookSpecificOutput?.permissionDecisionReason).toContain('HEAD:main');

      const allowedRun = spawnSync(
        process.execPath,
        [SIBLING_ENGINE_PATH, '--config', CONFIG_PATH, '--event', 'PreToolUse'],
        {
          cwd: REPO_ROOT,
          input: JSON.stringify({ tool_input: { command: 'pnpm test' } }),
          encoding: 'utf8',
        },
      );
      expect(allowedRun.status).toBe(0);
      expect(JSON.parse(allowedRun.stdout)).toEqual({});

      const peakStopRun = spawnSync(
        process.execPath,
        [SIBLING_ENGINE_PATH, '--config', CONFIG_PATH, '--event', 'Stop'],
        {
          cwd: REPO_ROOT,
          input: JSON.stringify({ hook_event_name: 'Stop' }),
          encoding: 'utf8',
          env: { ...process.env, TRAE_HOOK_NOW: '2026-12-01T10:30:00+08:00' },
        },
      );
      expect(peakStopRun.status).toBe(0);
      expect(JSON.parse(peakStopRun.stdout)).toEqual({});
    },
  );
});
