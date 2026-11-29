// 跨端差分的重试判定：只重试浏览器 / Worker 启动抖动，不重试确定性语义失败。
//
// 此前 runCrossDiffMode 对所有异常都重试一次，导致真正的运行时分歧被多跑一遍
// （每例最多浪费 5 分钟），也会把「Good.lean 不该有诊断」这类断言失败拖成超时。
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /worker ready 超时/,
  /没有任何消息或输出/,
  /worker error/,
  /pageerror/i,
  /Target closed/i,
  /Protocol error/i,
  /Execution context was destroyed/i,
  /Failed to launch/i,
  /browser has disconnected/i,
  /socket hang up/i,
  /ECONNRESET/i,
  /EADDRINUSE/i,
];

export const isRetryableCrossDiffFailure = (message: string): boolean =>
  TRANSIENT_PATTERNS.some((pattern) => pattern.test(message));
