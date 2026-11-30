/**
 * browser_evaluate 只读黑名单（content script 求值与 SW 的 CDP 降级求值共用）。
 * 抽成共享模块的原因：两条求值通道必须独立走同一套校验，
 * 避免"CDP 通道绕过黑名单"的旁路（docs/perception-data-read.md §5）。
 */

/**
 * 只读黑名单：拦截提示词注入可能诱导的联网外传、存储写入、导航、凭据读取。
 * 注意这是第一道闸而非硬边界（字符串动态拼接可绕过）——配套缓解：
 * AI 提示词约束只读用途 + script 原文随响应 JSON 对用户透明可见。
 */
export const EVALUATE_FORBIDDEN: RegExp[] = [
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\bimport\s*\(/,
  /\brequire\s*\(/,
  /\bchrome\s*\./,
  /\bbrowser\s*\./,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bindexedDB\b/,
  /\bcookie/i,
  /\beval\s*\(/,
  /\bnew\s+Function\b/,
  /\bdocument\s*\.\s*write\b/,
  /\blocation\s*\.\s*(href|assign|replace|reload)\b/,
  /\bwindow\s*\.\s*open\b/,
  /\bpostMessage\b/,
]

/**
 * 找出脚本命中的第一条黑名单规则。
 * @param script 待校验的 JS 表达式
 * @returns 命中的正则（用于向 AI 展示命中的规则原文）；未命中返回 null
 */
export function findEvaluateViolation(script: string): RegExp | null {
  return EVALUATE_FORBIDDEN.find((re) => re.test(script)) ?? null
}
