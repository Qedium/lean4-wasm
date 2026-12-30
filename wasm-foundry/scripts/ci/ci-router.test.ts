import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CI_ROUTES_SCHEMA,
  evaluateCiRoutes,
  formatGitHubOutputs,
  isValidGitRef,
  readChangedPathsFromGit,
  loadCiRoutesManifest,
  validateCiRoutesManifest,
} from './ci-router.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const MANIFEST_PATH = resolve(REPO_ROOT, '.github/ci-routes.json');

describe('显式 Fail-Closed CI 路由决策器（ci-router）', () => {
  const manifest = loadCiRoutesManifest(MANIFEST_PATH);

  it('仓库 .github/ci-routes.json 符合 qedium-ci-routes-v2 契约', () => {
    expect(manifest.schema).toBe(CI_ROUTES_SCHEMA);
    expect(manifest.always_full_events).toEqual(
      expect.arrayContaining(['push', 'merge_group', 'workflow_dispatch']),
    );
    expect(manifest.always_full_paths).toEqual(
      expect.arrayContaining([
        '.github/ci-routes.json',
        '.github/workflows/ci.yml',
        '.github/actions/**',
        'wasm-foundry/scripts/ci/ci-router.ts',
      ]),
    );
    expect(manifest.known_top_level_paths).toEqual(
      expect.arrayContaining(['wasm-foundry', 'src', 'README.md', '.github']),
    );
    expect(manifest.lanes.foundry_static.always).toBe(true);
    expect(manifest.lanes.docs_only.tier).toBe('leaf');
    expect(manifest.lanes.foundry_test.tier).toBe('root');
    expect(manifest.lanes.cpp_wasm.tier).toBe('root');
  });

  it('push / merge_group / workflow_dispatch 事件一律触发全量 CI', () => {
    for (const eventName of ['push', 'merge_group', 'workflow_dispatch']) {
      const decision = evaluateCiRoutes({
        manifest,
        eventName,
        changedPaths: ['README.md'],
      });
      expect(decision.full).toBe(true);
      expect(decision.failClosed).toBe(false);
      expect(decision.lanes).toEqual({
        foundry_static: true,
        foundry_test: true,
        cpp_wasm: true,
        docs_only: false,
      });
    }
  });

  it('纯文档变更仅触发 foundry_static 与 docs_only，跳过重型车道', () => {
    const decision = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['README.md', 'AGENTS.md', 'wasm-foundry/docs/CONTRACT-SYNC.md'],
    });
    expect(decision.full).toBe(false);
    expect(decision.failClosed).toBe(false);
    expect(decision.lanes).toEqual({
      foundry_static: true,
      foundry_test: false,
      cpp_wasm: false,
      docs_only: true,
    });
  });

  it('wasm-foundry 脚本变更触发 foundry_static 与 foundry_test，不触发 cpp_wasm', () => {
    const decision = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['wasm-foundry/scripts/lib/upload-config.ts'],
    });
    expect(decision.full).toBe(false);
    expect(decision.lanes).toEqual({
      foundry_static: true,
      foundry_test: true,
      cpp_wasm: false,
      docs_only: false,
    });
  });

  it('src/ 或 CMakeLists.txt 变更触发 cpp_wasm 车道', () => {
    const decision = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['src/kernel/replace_fn.cpp', 'CMakeLists.txt'],
    });
    expect(decision.full).toBe(false);
    expect(decision.lanes).toEqual({
      foundry_static: true,
      foundry_test: false,
      cpp_wasm: true,
      docs_only: false,
    });
  });

  it('命中 always_full_paths 时回退至全量 CI', () => {
    const decision = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['.github/workflows/ci.yml'],
    });
    expect(decision.full).toBe(true);
    expect(decision.failClosed).toBe(false);
    expect(decision.alwaysFullHits).toEqual(['.github/workflows/ci.yml']);

    const actionHit = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['.github/actions/setup/action.yml'],
    });
    expect(actionHit.full).toBe(true);
    expect(actionHit.failClosed).toBe(false);
    expect(actionHit.alwaysFullHits).toEqual(['.github/actions/setup/action.yml']);
  });

  it('未知顶层路径或缺失 diff 边界时严格 fail-closed 回退全量 CI', () => {
    const unknownPath = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['README.md', 'unregistered-top-dir/foo.txt'],
    });
    expect(unknownPath.full).toBe(true);
    expect(unknownPath.failClosed).toBe(true);
    expect(unknownPath.unmatchedPaths).toEqual(['unregistered-top-dir/foo.txt']);

    const missingBounds = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: null,
    });
    expect(missingBounds.full).toBe(true);
    expect(missingBounds.failClosed).toBe(true);

    const emptyDiff = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: [],
    });
    expect(emptyDiff.full).toBe(true);
    expect(emptyDiff.failClosed).toBe(true);
  });

  it('包含 .. 遍历段的变更路径强制 fail-closed 回退全量 CI，普通含双点文件名不受影响', () => {
    for (const badPath of [
      'wasm-foundry/docs/../.github/workflows/ci.yml',
      '../secret.txt',
      'wasm-foundry\\..\\package.json',
    ]) {
      const decision = evaluateCiRoutes({
        manifest,
        eventName: 'pull_request',
        changedPaths: [badPath],
      });
      expect(decision.full).toBe(true);
      expect(decision.failClosed).toBe(true);
      expect(decision.lanes.docs_only).toBe(false);
      expect(decision.lanes.foundry_test).toBe(true);
      expect(decision.lanes.cpp_wasm).toBe(true);
      expect(decision.unmatchedPaths).toHaveLength(1);
    }

    const benign = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['wasm-foundry/docs/a..b.md'],
    });
    expect(benign.full).toBe(false);
    expect(benign.failClosed).toBe(false);
    expect(benign.lanes.docs_only).toBe(true);
    expect(benign.lanes.cpp_wasm).toBe(false);
  });

  it('formatGitHubOutputs 输出标准 key=value 键值对，且非法清单会被拒绝', () => {
    const decision = evaluateCiRoutes({
      manifest,
      eventName: 'pull_request',
      changedPaths: ['AGENTS.md'],
    });
    expect(formatGitHubOutputs(decision)).toContain('docs_only=true\n');
    expect(formatGitHubOutputs(decision)).toContain('cpp_wasm=false\n');

    expect(() => validateCiRoutesManifest({ schema: 'wrong-v0' })).toThrow(/Unsupported CI routes/);
    expect(() =>
      validateCiRoutesManifest({
        schema: CI_ROUTES_SCHEMA,
        always_full_events: ['push'],
        always_full_paths: ['.github/ci-routes.json'],
        known_top_level_paths: ['README.md'],
        lanes: ['foundry_static'],
      }),
    ).toThrow(/plain object/);
    expect(() =>
      validateCiRoutesManifest({
        schema: CI_ROUTES_SCHEMA,
        always_full_events: ['push'],
        always_full_paths: ['.github/ci-routes.json'],
        known_top_level_paths: ['README.md'],
        lanes: {
          unknown_lane: { paths: ['**'], tier: 'root', always: false },
        },
      }),
    ).toThrow(/unknown lane/);
  });

  it('readChangedPathsFromGit 拒绝空串、选项前缀、范围符与控制字符并保持 fail-closed', () => {
    expect(isValidGitRef('origin/main')).toBe(true);
    expect(isValidGitRef('HEAD')).toBe(true);
    for (const badRef of ['', '--output=/tmp/evil', '-R', 'a..b', 'main branch', 'main\nHEAD']) {
      expect(isValidGitRef(badRef)).toBe(false);
      expect(readChangedPathsFromGit(process.cwd(), badRef, 'HEAD')).toBeNull();
      expect(readChangedPathsFromGit(process.cwd(), 'HEAD', badRef)).toBeNull();
    }
  });
});
