/**
 * 显式 Fail-Closed CI 路由决策器（CI Manifest Router）：
 * 基于 `.github/ci-routes.json`（schema: `qedium-ci-routes-v2`）将变更路径映射至 CI 执行车道。
 * 任何未知顶层路径、未匹配路径、缺失 diff 边界、或命中 `always_full_events` / `always_full_paths` 时，
 * 一律 fail-closed 回退至全量执行，避免漏跑关键门禁。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { optionalString, parseArgs, runCli, type FlagSpec } from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';

export const CI_ROUTES_SCHEMA = 'qedium-ci-routes-v2';

export type CiLane = 'foundry_static' | 'foundry_test' | 'cpp_wasm' | 'docs_only';
export type LaneTier = 'root' | 'leaf';

export const KNOWN_LANES: readonly CiLane[] = [
  'foundry_static',
  'foundry_test',
  'cpp_wasm',
  'docs_only',
];

const EXECUTION_LANES: readonly Exclude<CiLane, 'docs_only'>[] = [
  'foundry_static',
  'foundry_test',
  'cpp_wasm',
];

export interface CiLaneConfig {
  readonly paths: readonly string[];
  readonly tier: LaneTier;
  readonly always: boolean;
}

export interface CiRoutesManifest {
  readonly schema: typeof CI_ROUTES_SCHEMA;
  readonly always_full_events: readonly string[];
  readonly always_full_paths: readonly string[];
  readonly known_top_level_paths: readonly string[];
  readonly lanes: Record<CiLane, CiLaneConfig>;
}

export interface CiRouteDecision {
  readonly schema: typeof CI_ROUTES_SCHEMA;
  readonly eventName: string;
  readonly full: boolean;
  readonly failClosed: boolean;
  readonly reasons: readonly string[];
  readonly lanes: Record<CiLane, boolean>;
  readonly changedPaths: readonly string[];
  readonly unmatchedPaths: readonly string[];
  readonly alwaysFullHits: readonly string[];
}

export const normalizeRoutePath = (raw: string): string =>
  raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');

const topLevelSegment = (normalizedPath: string): string => {
  const slashIndex = normalizedPath.indexOf('/');
  return slashIndex === -1 ? normalizedPath : normalizedPath.slice(0, slashIndex);
};

const isDocFile = (normalizedPath: string): boolean =>
  normalizedPath.endsWith('.md') ||
  normalizedPath.startsWith('docs/') ||
  normalizedPath.startsWith('profile/');

const globToRegExp = (pattern: string): RegExp => {
  const normalized = normalizeRoutePath(pattern);
  let regex = '^';
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i] ?? '';
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.+/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }

  regex += '$';
  return new RegExp(regex);
};

export const matchPathRule = (normalizedPath: string, rule: string): boolean => {
  const cleanRule = normalizeRoutePath(rule);
  if (!cleanRule) return false;
  if (cleanRule.endsWith('/')) {
    return normalizedPath.startsWith(cleanRule);
  }
  if (cleanRule.includes('*') || cleanRule.includes('?')) {
    return globToRegExp(cleanRule).test(normalizedPath);
  }
  return normalizedPath === cleanRule;
};

export const validateCiRoutesManifest = (raw: unknown): CiRoutesManifest => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('CI routes manifest must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== CI_ROUTES_SCHEMA) {
    throw new Error(
      `Unsupported CI routes schema: expected "${CI_ROUTES_SCHEMA}", got "${String(obj.schema)}".`,
    );
  }

  const checkStringArray = (field: string): string[] => {
    const val = obj[field];
    if (!Array.isArray(val) || val.length === 0) {
      throw new Error(`CI routes manifest field "${field}" must be a non-empty array.`);
    }
    const items: string[] = [];
    for (const item of val) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error(`CI routes manifest field "${field}" contains invalid entry.`);
      }
      items.push(item.trim());
    }
    return items;
  };

  const alwaysFullEvents = checkStringArray('always_full_events');
  const alwaysFullPaths = checkStringArray('always_full_paths');
  const knownTopLevelPaths = checkStringArray('known_top_level_paths');

  const rawLanes = obj.lanes;
  if (!rawLanes || typeof rawLanes !== 'object' || Array.isArray(rawLanes)) {
    throw new Error('CI routes manifest field "lanes" must be a non-null plain object.');
  }

  const laneSet = new Set<string>(KNOWN_LANES);
  const parsedLanes: Partial<Record<CiLane, CiLaneConfig>> = {};

  for (const [laneName, config] of Object.entries(rawLanes as Record<string, unknown>)) {
    if (!laneSet.has(laneName)) {
      throw new Error(`CI routes manifest declares unknown lane "${laneName}".`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error(`CI lane "${laneName}" must be a JSON object.`);
    }
    const rec = config as Record<string, unknown>;
    if (!Array.isArray(rec.paths) || rec.paths.length === 0) {
      throw new Error(`CI lane "${laneName}" field "paths" must be a non-empty array.`);
    }
    const paths: string[] = [];
    for (const p of rec.paths) {
      if (typeof p !== 'string' || !p.trim()) {
        throw new Error(`CI lane "${laneName}" field "paths" contains invalid entry.`);
      }
      paths.push(p.trim());
    }
    if (rec.tier !== undefined && rec.tier !== 'root' && rec.tier !== 'leaf') {
      throw new Error(`CI lane "${laneName}" has invalid tier ${JSON.stringify(rec.tier)}.`);
    }
    const tier: LaneTier = rec.tier === 'leaf' ? 'leaf' : 'root';
    const always = Boolean(rec.always);
    parsedLanes[laneName as CiLane] = { paths, tier, always };
  }

  for (const lane of KNOWN_LANES) {
    if (!parsedLanes[lane]) {
      throw new Error(`CI routes manifest is missing required lane "${lane}".`);
    }
  }

  return {
    schema: CI_ROUTES_SCHEMA,
    always_full_events: alwaysFullEvents,
    always_full_paths: alwaysFullPaths,
    known_top_level_paths: knownTopLevelPaths,
    lanes: parsedLanes as Record<CiLane, CiLaneConfig>,
  };
};

export const loadCiRoutesManifest = (manifestPath: string): CiRoutesManifest => {
  const text = readFileSync(manifestPath, 'utf8');
  return validateCiRoutesManifest(JSON.parse(text) as unknown);
};

const fullLaneMap = (): Record<CiLane, boolean> => ({
  foundry_static: true,
  foundry_test: true,
  cpp_wasm: true,
  docs_only: false,
});

const emptyLaneMap = (): Record<CiLane, boolean> => ({
  foundry_static: false,
  foundry_test: false,
  cpp_wasm: false,
  docs_only: false,
});

export const evaluateCiRoutes = (options: {
  readonly manifest: CiRoutesManifest;
  readonly eventName: string;
  readonly changedPaths?: readonly string[] | null;
}): CiRouteDecision => {
  const eventName = options.eventName.trim() || 'unknown';
  const manifest = options.manifest;

  if (manifest.always_full_events.includes(eventName)) {
    return {
      schema: CI_ROUTES_SCHEMA,
      eventName,
      full: true,
      failClosed: false,
      reasons: [`event "${eventName}" requires full CI execution`],
      lanes: fullLaneMap(),
      changedPaths: (options.changedPaths ?? []).map(normalizeRoutePath).filter(Boolean),
      unmatchedPaths: [],
      alwaysFullHits: [],
    };
  }

  if (options.changedPaths === undefined || options.changedPaths === null) {
    return {
      schema: CI_ROUTES_SCHEMA,
      eventName,
      full: true,
      failClosed: true,
      reasons: ['missing diff bounds or changed paths; failing closed to full CI'],
      lanes: fullLaneMap(),
      changedPaths: [],
      unmatchedPaths: [],
      alwaysFullHits: [],
    };
  }

  const changedPaths = [
    ...new Set(options.changedPaths.map(normalizeRoutePath).filter(Boolean)),
  ].sort();

  if (changedPaths.length === 0) {
    return {
      schema: CI_ROUTES_SCHEMA,
      eventName,
      full: true,
      failClosed: true,
      reasons: ['empty changed path set; failing closed to full CI'],
      lanes: fullLaneMap(),
      changedPaths: [],
      unmatchedPaths: [],
      alwaysFullHits: [],
    };
  }

  const knownTop = new Set(
    manifest.known_top_level_paths.map((entry) => normalizeRoutePath(entry).replace(/\/+$/, '')),
  );
  const alwaysFullHits: string[] = [];
  const unmatchedPaths: string[] = [];
  const matchedLanes = emptyLaneMap();
  let allDocsOnly = true;

  for (const lane of KNOWN_LANES) {
    if (manifest.lanes[lane].always) {
      matchedLanes[lane] = true;
    }
  }

  for (const path of changedPaths) {
    if (path.split('/').includes('..')) {
      unmatchedPaths.push(path);
      allDocsOnly = false;
      continue;
    }

    if (manifest.always_full_paths.some((rule) => matchPathRule(path, rule))) {
      alwaysFullHits.push(path);
    }

    if (!knownTop.has(topLevelSegment(path))) {
      unmatchedPaths.push(path);
      allDocsOnly = false;
      continue;
    }

    if (isDocFile(path)) {
      matchedLanes.docs_only = true;
      continue;
    }

    const hitLanes: CiLane[] = [];
    for (const lane of KNOWN_LANES) {
      const def = manifest.lanes[lane];
      if (def.always) continue;
      if (def.paths.some((rule) => matchPathRule(path, rule))) {
        hitLanes.push(lane);
      }
    }

    if (hitLanes.length === 0) {
      unmatchedPaths.push(path);
      allDocsOnly = false;
      continue;
    }

    for (const lane of hitLanes) {
      matchedLanes[lane] = true;
    }
    if (
      !hitLanes.includes('docs_only') ||
      hitLanes.includes('foundry_test') ||
      hitLanes.includes('cpp_wasm')
    ) {
      allDocsOnly = false;
    }
  }

  const reasons: string[] = [];
  if (alwaysFullHits.length > 0) {
    reasons.push(`matched always_full_paths: ${alwaysFullHits.join(', ')}`);
  }
  if (unmatchedPaths.length > 0) {
    reasons.push(`unmatched top-level paths (fail-closed): ${unmatchedPaths.join(', ')}`);
  }

  if (alwaysFullHits.length > 0 || unmatchedPaths.length > 0) {
    return {
      schema: CI_ROUTES_SCHEMA,
      eventName,
      full: true,
      failClosed: unmatchedPaths.length > 0,
      reasons,
      lanes: fullLaneMap(),
      changedPaths,
      unmatchedPaths,
      alwaysFullHits,
    };
  }

  const finalLanes: Record<CiLane, boolean> = {
    foundry_static: matchedLanes.foundry_static,
    foundry_test: matchedLanes.foundry_test,
    cpp_wasm: matchedLanes.cpp_wasm,
    docs_only: allDocsOnly,
  };

  const activeExec = EXECUTION_LANES.filter((lane) => finalLanes[lane]);
  reasons.push(
    allDocsOnly
      ? 'docs-only change; running static checks without heavy runtime/test lanes'
      : `routed lanes: ${activeExec.join(', ')}`,
  );

  return {
    schema: CI_ROUTES_SCHEMA,
    eventName,
    full: false,
    failClosed: false,
    reasons,
    lanes: finalLanes,
    changedPaths,
    unmatchedPaths: [],
    alwaysFullHits: [],
  };
};

export const formatGitHubOutputs = (decision: CiRouteDecision): string =>
  [
    `full=${decision.full}`,
    `fail_closed=${decision.failClosed}`,
    `foundry_static=${decision.lanes.foundry_static}`,
    `foundry_test=${decision.lanes.foundry_test}`,
    `cpp_wasm=${decision.lanes.cpp_wasm}`,
    `docs_only=${decision.lanes.docs_only}`,
  ].join('\n') + '\n';

export const isValidGitRef = (ref: string): boolean => {
  if (!ref || ref.startsWith('-') || ref.includes('..')) return false;
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
};

export const readChangedPathsFromGit = (
  repoDir: string,
  base: string,
  head: string,
): string[] | null => {
  if (!isValidGitRef(base) || !isValidGitRef(head)) {
    return null;
  }
  try {
    const stdout = execFileSync(
      'git',
      ['-C', repoDir, 'diff', '--name-only', `${base}..${head}`, '--'],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
};

const SPEC: Record<string, FlagSpec> = {
  repo: { kind: 'string', valueName: 'dir' },
  manifest: { kind: 'string', valueName: 'file' },
  event: { kind: 'string', valueName: 'name' },
  base: { kind: 'string', valueName: 'sha' },
  head: { kind: 'string', valueName: 'ref' },
  'paths-file': { kind: 'string', valueName: 'file' },
  'json-out': { kind: 'string', valueName: 'file' },
  'github-output': { kind: 'string', valueName: 'file' },
  'validate-only': { kind: 'boolean' },
};

const main = (): void => {
  const parsed = parseArgs(process.argv.slice(2), SPEC);
  const repoDir = resolve(optionalString(parsed, 'repo') ?? process.cwd());
  const manifestPath = resolve(
    optionalString(parsed, 'manifest') ?? resolve(repoDir, '.github/ci-routes.json'),
  );
  const manifest = loadCiRoutesManifest(manifestPath);

  if (parsed.flags['validate-only'] === true) {
    process.stdout.write(
      `CI Manifest Router: ${manifest.schema} validated (${Object.keys(manifest.lanes).length} lanes, ${manifest.always_full_paths.length} always-full paths, ${manifest.known_top_level_paths.length} known top-level paths).\n`,
    );
    return;
  }

  const eventName =
    optionalString(parsed, 'event') ?? process.env.GITHUB_EVENT_NAME ?? 'pull_request';
  const pathsFile = optionalString(parsed, 'paths-file');
  const base = optionalString(parsed, 'base');
  const head = optionalString(parsed, 'head') ?? 'HEAD';

  let changedPaths: string[] | null = null;
  if (pathsFile) {
    changedPaths = readFileSync(pathsFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } else if (base) {
    changedPaths = readChangedPathsFromGit(repoDir, base, head);
  }

  const decision = evaluateCiRoutes({ manifest, eventName, changedPaths });
  const jsonText = `${JSON.stringify(decision, null, 2)}\n`;

  const jsonOut = optionalString(parsed, 'json-out');
  if (jsonOut) {
    writeFileSync(jsonOut, jsonText, 'utf8');
  }

  const ghOutput = optionalString(parsed, 'github-output') ?? process.env.GITHUB_OUTPUT;
  if (ghOutput) {
    appendFileSync(ghOutput, formatGitHubOutputs(decision), 'utf8');
  }

  process.stdout.write(jsonText);
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
