import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Resolve the path to the local credentials file (outside git). */
export const resolveAssetsEnvFile = (env = process.env) =>
  env.ASSETS_ENV_FILE ?? join(homedir(), '.config', 'lean-init', 'assets.env');

/**
 * Load KEY=VALUE entries from an `assets.env` file into `env` without
 * overriding already-defined environment variables.
 *
 * Returns the number of variables newly populated.
 */
export const loadAssetsEnv = (
  envFile = resolveAssetsEnvFile(process.env),
  env = process.env,
) => {
  if (!existsSync(envFile)) return 0;
  let loaded = 0;
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    const value = match[2].replace(/^["']|["']$/g, '');
    if (value && env[match[1]] === undefined) {
      env[match[1]] = value;
      loaded += 1;
    }
  }
  return loaded;
};
