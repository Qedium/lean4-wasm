/**
 * 轻量跨仓运行时清单一致性校验脚本（见 Qedium/lean4-wasm#71）。
 *
 * 对比目标清单（默认 `config/lean4-wasm64-runtime.json`）与权威参考清单
 * （`--reference <path>`，如 `lean-init-ide/config/lean4-wasm64-runtime.json`）
 * 的 `cacheKey`、`assets`、`extensions` 及全部顶层契约字段。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliError,
  optionalString,
  parseArgs,
  requireString,
  runCli,
  type FlagSpec,
} from '../lib/cli.ts';
import { isMainModule } from '../lib/entry.ts';
import { requireFile } from '../lib/fs-guards.ts';

const foundryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const defaultTargetPath = resolve(foundryRoot, 'config/lean4-wasm64-runtime.json');

export interface ManifestParityResult {
  readonly ok: boolean;
  readonly diffs: readonly string[];
  readonly cacheKey: string | null;
  readonly assetCount: number;
  readonly extensionIds: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

const summarizeExtensionIds = (extensions: unknown): string[] => {
  if (!Array.isArray(extensions)) return [];
  return extensions
    .filter((entry): entry is Record<string, unknown> => isRecord(entry))
    .map((entry) => (typeof entry.id === 'string' ? entry.id : '<unknown>'));
};

const diffExtensions = (reference: unknown, target: unknown): string[] => {
  if (!Array.isArray(reference) || !Array.isArray(target)) {
    return [
      `extensions 类型不一致: reference=${Array.isArray(reference) ? 'array' : typeof reference}, target=${Array.isArray(target) ? 'array' : typeof target}`,
    ];
  }
  const refIds = summarizeExtensionIds(reference);
  const tgtIds = summarizeExtensionIds(target);
  const diffs: string[] = [];
  if (canonicalJson(refIds) !== canonicalJson(tgtIds)) {
    diffs.push(
      `extensions 列表/id 不一致: reference=[${refIds.join(',')}], target=[${tgtIds.join(',')}]`,
    );
  }
  const maxLen = Math.max(reference.length, target.length);
  for (let i = 0; i < maxLen; i += 1) {
    const refExt = reference[i];
    const tgtExt = target[i];
    if (canonicalJson(refExt) === canonicalJson(tgtExt)) continue;
    if (!isRecord(refExt) || !isRecord(tgtExt)) {
      diffs.push(`extensions[${i}] 结构不一致`);
      continue;
    }
    const label = typeof refExt.id === 'string' ? refExt.id : String(i);
    const keys = [...new Set([...Object.keys(refExt), ...Object.keys(tgtExt)])].sort();
    const changedKeys = keys.filter(
      (key) => canonicalJson(refExt[key]) !== canonicalJson(tgtExt[key]),
    );
    diffs.push(`extensions[${i}] (${label}) 字段漂移: ${changedKeys.join(', ')}`);
  }
  return diffs;
};

export const compareManifestParity = (
  referenceRaw: unknown,
  targetRaw: unknown,
): ManifestParityResult => {
  if (!isRecord(referenceRaw)) {
    throw new CliError('reference 清单必须是 JSON 对象');
  }
  if (!isRecord(targetRaw)) {
    throw new CliError('target 清单必须是 JSON 对象');
  }

  const diffs: string[] = [];
  const topKeys = [...new Set([...Object.keys(referenceRaw), ...Object.keys(targetRaw)])].sort();

  for (const key of topKeys) {
    const inRef = key in referenceRaw;
    const inTgt = key in targetRaw;
    if (inRef !== inTgt) {
      diffs.push(`顶层字段缺失差异: ${key} (reference=${inRef}, target=${inTgt})`);
      continue;
    }
    const refVal = referenceRaw[key];
    const tgtVal = targetRaw[key];
    if (canonicalJson(refVal) === canonicalJson(tgtVal)) continue;

    if (key === 'cacheKey') {
      diffs.push(`cacheKey 不一致: reference=${String(refVal)}, target=${String(tgtVal)}`);
    } else if (key === 'extensions') {
      diffs.push(...diffExtensions(refVal, tgtVal));
    } else if (key === 'assets') {
      const refLen = Array.isArray(refVal) ? refVal.length : -1;
      const tgtLen = Array.isArray(tgtVal) ? tgtVal.length : -1;
      diffs.push(`assets 不一致: reference=${refLen} 项, target=${tgtLen} 项`);
    } else {
      diffs.push(
        `顶层字段不一致: ${key} (reference=${canonicalJson(refVal)}, target=${canonicalJson(tgtVal)})`,
      );
    }
  }

  return {
    ok: diffs.length === 0,
    diffs,
    cacheKey: typeof targetRaw.cacheKey === 'string' ? targetRaw.cacheKey : null,
    assetCount: Array.isArray(targetRaw.assets) ? targetRaw.assets.length : 0,
    extensionIds: summarizeExtensionIds(targetRaw.extensions),
  };
};

const SPEC: Record<string, FlagSpec> = {
  reference: {
    kind: 'string',
    required: true,
    valueName: 'file',
    description: '权威参考清单路径（如 lean-init-ide/config/lean4-wasm64-runtime.json）',
  },
  target: {
    kind: 'string',
    valueName: 'file',
    description: '待校验的目标清单路径（默认 wasm-foundry/config/lean4-wasm64-runtime.json）',
  },
};

const main = (): void => {
  const rawArgv = process.argv.slice(2);
  const argv = rawArgv[0] === '--' ? rawArgv.slice(1) : rawArgv;
  const parsed = parseArgs(argv, SPEC);
  if (parsed.positionals.length > 0) {
    throw new CliError(`多余位置参数: ${parsed.positionals.join(' ')}`);
  }

  const referencePath = requireFile(requireString(parsed, 'reference'), 'reference manifest');
  const targetPath = requireFile(
    optionalString(parsed, 'target') ?? defaultTargetPath,
    'target manifest',
  );
  const reference = JSON.parse(readFileSync(referencePath, 'utf8')) as unknown;
  const target = JSON.parse(readFileSync(targetPath, 'utf8')) as unknown;

  const result = compareManifestParity(reference, target);
  if (!result.ok) {
    console.error(`清单一致性校验失败（${result.diffs.length} 项差异）：`);
    for (const diff of result.diffs) {
      console.error(`  - ${diff}`);
    }
    throw new CliError(`目标清单与权威参考清单不一致: ${targetPath}`);
  }

  console.log(
    `manifest-parity [ok] cacheKey=${result.cacheKey} assets=${result.assetCount} extensions=[${result.extensionIds.join(',')}]`,
  );
};

if (isMainModule(import.meta.url, process.argv[1])) runCli(main);
