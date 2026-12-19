/**
 * Thin launcher for the canonical config-driven Qedium `trae-hook-guard.mjs`.
 * Resolution order:
 *   1. $QEDIUM_CONTROL_PLANE_DIR/scripts/trae-hook-guard.mjs
 *   2. ../.github/scripts/trae-hook-guard.mjs (sibling control-plane checkout)
 *   3. ./trae-hook-guard.canonical.mjs (local vendored fallback)
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '../../..');
export const DEFAULT_CONFIG_PATH = resolve(REPO_ROOT, '.github/trae-hook-guard.json');
export const CANONICAL_FALLBACK_PATH = resolve(SCRIPT_DIR, 'trae-hook-guard.canonical.mjs');

export const resolveEnginePath = (options = {}) => {
  const envDir = String(
    options.controlPlaneDir ?? process.env.QEDIUM_CONTROL_PLANE_DIR ?? '',
  ).trim();
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const exists = options.exists ?? existsSync;
  const candidates = [
    envDir ? resolve(envDir, 'scripts/trae-hook-guard.mjs') : '',
    resolve(repoRoot, '../.github/scripts/trae-hook-guard.mjs'),
    options.fallbackPath ?? CANONICAL_FALLBACK_PATH,
  ].filter(Boolean);
  return candidates.find((candidate) => exists(candidate)) ?? CANONICAL_FALLBACK_PATH;
};

const hasExplicitConfig = (argv, env = process.env) => {
  if (String(env.TRAE_HOOK_GUARD_CONFIG ?? '').trim()) return true;
  return argv.some((arg) => arg === '--config' || arg.startsWith('--config='));
};

export const buildEngineArgs = (argv, configPath = DEFAULT_CONFIG_PATH, env = process.env) =>
  hasExplicitConfig(argv, env) ? [...argv] : ['--config', configPath, ...argv];

const main = () => {
  const enginePath = resolveEnginePath();
  const args = buildEngineArgs(process.argv.slice(2));
  const result = spawnSync(process.execPath, [enginePath, ...args], {
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) {
    process.stderr.write(`[Trae Hook Launcher] Failed to run ${enginePath}: ${result.error}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 0);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
