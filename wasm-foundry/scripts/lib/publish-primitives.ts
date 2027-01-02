/**
 * 发布/清理脚本共享原语：指数退避重试、SHA-256、AWS CLI 参数、ModelScope Git 凭证与 LFS 属性写入。
 * 供 `upload-assets.mjs`、`upload-modelscope.mjs`、`publish-mathlib-r2.ts`、`cleanup-stale-slots.ts` 复用。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export type CommandExecutor = (
  cmd: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
) => string;

export type AwsExecutor = (args: readonly string[]) => string;

export interface RetryOptions {
  readonly attempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => void;
  readonly shouldRetry?: (error: unknown) => boolean;
}

const NON_RETRYABLE_BARE_STATUS = /^\s*(?:400|401|403|412)\s*$/;
const NON_RETRYABLE_STATUS_CONTEXT =
  /\(\s*(?:400|401|403|412)\s*\)|\b(?:HTTP|status(?:\s+code)?)\s*(?:\/\d+(?:\.\d+)?\s+)?[:=]?\s*(?:400|401|403|412)\b/i;
const NON_RETRYABLE_SYMBOLIC =
  /Forbidden|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|PreconditionFailed/i;

export const defaultShouldRetry = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return !(
    NON_RETRYABLE_BARE_STATUS.test(message) ||
    NON_RETRYABLE_STATUS_CONTEXT.test(message) ||
    NON_RETRYABLE_SYMBOLIC.test(message)
  );
};

const SERVER_ERROR_LEADING_STATUS = /^\s*5\d\d(?=\s|:|$)/;
const SERVER_ERROR_STATUS_CONTEXT =
  /\(\s*5\d\d\s*\)|\b(?:HTTP|status(?:\s+code)?)\s*(?:\/\d+(?:\.\d+)?\s+)?[:=]?\s*5\d\d\b/i;

/** 判定 S3 head-object 错误消息是否为明确的 404/NoSuchKey，避免 5xx 或 RequestId 含 404 子串被误判。 */
export const isS3NotFoundMessage = (message: string): boolean => {
  if (SERVER_ERROR_LEADING_STATUS.test(message) || SERVER_ERROR_STATUS_CONTEXT.test(message)) {
    return false;
  }
  return (
    /^\s*404\s*$/.test(message) ||
    /\(\s*404\s*\)|\b(?:HTTP|status)\s*:?\s*404\b|\bNoSuchKey\b|\bNot\s*Found\b/i.test(message)
  );
};

export const defaultSleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** 指数退避重试（同步执行器版本），失败次数耗尽后抛出最后一次错误。 */
export const withExponentialBackoff = <T>(
  label: string,
  fn: () => T,
  options: RetryOptions = {},
  log: (line: string) => void = (line) => console.log(line),
): T => {
  const attempts = options.attempts ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 8000;
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !shouldRetry(error)) break;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const message = error instanceof Error ? error.message : String(error);
      log(`${label} 第 ${attempt}/${attempts} 次失败：${message}，${delay}ms 后重试`);
      sleep(delay);
    }
  }
  throw lastError;
};

/** SHA-256 十六进制摘要，输入可以是字符串或字节数组。 */
export const sha256Hex = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/** 读取本地文件并返回字节数与 SHA-256。 */
export const sha256File = (filePath: string): { bytes: number; sha256: string } => {
  const buf = readFileSync(filePath);
  return {
    bytes: buf.byteLength,
    sha256: sha256Hex(buf),
  };
};

export interface AwsCliArgsOptions {
  readonly profile?: string;
  readonly endpoint?: string;
  readonly region?: string;
}

/** 组装 AWS CLI 全局参数（profile / endpoint / region）与子命令参数。 */
export const buildAwsArgs = (
  argv: readonly string[],
  options: AwsCliArgsOptions = {},
): string[] => [
  ...(options.profile ? ['--profile', options.profile] : []),
  ...(options.endpoint ? ['--endpoint-url', options.endpoint] : []),
  ...(options.region ? ['--region', options.region] : []),
  ...argv,
];

/** ModelScope 的 Git 认证用户名固定是 oauth2，不是账号名。 */
export const MODELSCOPE_GIT_USERNAME = 'oauth2';

/** 通过环境变量把 token 交给 git 的临时 credential helper，避免拼进 URL 或落盘。 */
export const buildModelScopeCredentialHelper = (
  username: string = MODELSCOPE_GIT_USERNAME,
): string =>
  `!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "${username}" "$MODELSCOPE_TOKEN"; }; f`;

export const LFS_ATTRIBUTE_RULES = [
  '*.bin filter=lfs diff=lfs merge=lfs -text',
  '*.gz filter=lfs diff=lfs merge=lfs -text',
  '*.zst filter=lfs diff=lfs merge=lfs -text',
  '*.json filter=lfs diff=lfs merge=lfs -text',
  '*.wasm filter=lfs diff=lfs merge=lfs -text',
  '*.pack filter=lfs diff=lfs merge=lfs -text',
] as const;

/** 幂等补齐 `.gitattributes` 中的 LFS 规则，已存在的规则不重复追加。 */
export const ensureLfsGitattributes = (filePath: string): void => {
  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  let attrs = existing;
  for (const rule of LFS_ATTRIBUTE_RULES) {
    if (!attrs.includes(rule)) {
      attrs = `${attrs}${attrs && !attrs.endsWith('\n') ? '\n' : ''}${rule}\n`;
    }
  }
  if (attrs !== existing) writeFileSync(filePath, attrs);
};

const MODELSCOPE_ORIGIN_HOSTS = new Set(['modelscope.cn', 'www.modelscope.cn']);

/**
 * 判断响应最终落点是否是 ModelScope 主站本身（尚未 302 跳转到 OSS CDN）。
 * 新上传的 LFS 对象在后台异步迁入 cdn-lfs-*.modelscope.cn 之前，会由主站直接
 * 返回 200（内容与 SHA-256 正确，但主站不带 Access-Control-Allow-Origin）。
 */
export const isModelScopeOriginHost = (host: string): boolean =>
  MODELSCOPE_ORIGIN_HOSTS.has(host.trim().toLowerCase());
