import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Resolve the path to the local credentials file (outside git). */
export const resolveAssetsEnvFile = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): string => env.ASSETS_ENV_FILE ?? join(homedir(), '.config', 'lean-init', 'assets.env');

const stripMatchedOuterQuotes = (rawVal: string): string => {
  if (rawVal.length >= 2) {
    const first = rawVal[0];
    if ((first === '"' || first === "'") && rawVal.endsWith(first)) {
      return rawVal.slice(1, -1);
    }
  }
  return rawVal;
};

/**
 * Load KEY=VALUE entries from an `assets.env` file into `env` without
 * overriding already-defined environment variables.
 *
 * Returns the number of variables newly populated.
 */
export const loadAssetsEnv = (
  envFile: string = resolveAssetsEnvFile(process.env),
  env: Record<string, string | undefined> = process.env,
): number => {
  if (!existsSync(envFile)) return 0;
  let loaded = 0;
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const rawVal = match[2];
    if (!key || rawVal === undefined) continue;
    const value = stripMatchedOuterQuotes(rawVal);
    if (value && env[key] === undefined) {
      env[key] = value;
      loaded += 1;
    }
  }
  return loaded;
};
