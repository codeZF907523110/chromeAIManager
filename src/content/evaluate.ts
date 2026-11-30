/**
 * browser_evaluate：页面只读表达式求值
 * 对标 Playwright MCP browser_evaluate / Chrome DevTools MCP evaluate_script。
 * 安全模型见 docs/image-download-capability.md §3.3。
 */

import type { ContentScriptResponse } from './messages'
// 只读黑名单与 SW 的 CDP 降级求值通道共用（docs/perception-data-read.md §5）
import { findEvaluateViolation } from '../shared/evaluate-guard'

/**
 * 校验并只读执行一段 JS 表达式，返回可 JSON 序列化的结果。
 * 在 content script isolated world 中求值：能读 DOM/计算样式，
 * 碰不到页面 JS 闭包变量。表达式形态（IIFE 亦可承载多语句）。
 * 如实声明的边界：静态黑名单非硬边界；同步死循环无法中断（与
 * Playwright MCP / DevTools MCP 的 evaluate 同款限制）；
 * isolated world 的动态编译受页面 CSP 管辖，严格 CSP 页（script-src 无
 * unsafe-eval）会拒绝 new Function——返回 EVAL_CSP_BLOCKED，由 SW 自动
 * 降级走 chrome.debugger 求值（闪现调试条，docs/perception-data-read.md §5）。
 *
 * @param script AI 生成的只读 JS 表达式
 * @returns 成功时 data.result 为求值结果；命中黑名单返回 READONLY_VIOLATION；
 *          页面 CSP 拒绝动态编译返回 EVAL_CSP_BLOCKED（不可重试）；
 *          其它求值或序列化异常返回 EVALUATE_FAILED
 */
export function evaluateReadOnly(script: string): ContentScriptResponse {
  const trimmed = (script || '').trim()
  if (!trimmed) {
    return { success: false, error: 'MISSING_SCRIPT', timestamp: Date.now() }
  }
  const violated = findEvaluateViolation(trimmed)
  if (violated) {
    return {
      success: false,
      error: 'READONLY_VIOLATION',
      message: `脚本命中只读黑名单规则 ${violated.source}：browser_evaluate 仅允许读取页面信息，禁止联网、写存储、导航或读取凭据`,
      timestamp: Date.now(),
    }
  }
  try {
    // new Function 在 content script isolated world 求值 AI 脚本，黑名单已在执行前校验
    const fn = new Function(`return (${trimmed})`)
    const value = fn()
    return {
      success: true,
      data: { result: JSON.parse(JSON.stringify(value ?? null)) },
      timestamp: Date.now(),
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    // 页面 CSP 拒绝动态编译（EvalError，message 带 CSP 指令原文）：
    // 这是页面级硬限制，重试必然同样失败——专用错误码 + 明示换路，防止 AI 反复重试浪费步数
    if (/Content Security Policy|unsafe-eval/i.test(reason)) {
      return {
        success: false,
        error: 'EVAL_CSP_BLOCKED',
        message: `当前页面 CSP（script-src 无 unsafe-eval）禁止动态脚本求值，browser_evaluate 在此页不可用`,
        suggestion:
          '禁止重试 evaluate（结果不会变）；改用 browser_snapshot / browser_find 获取页面信息，或如实告知用户该页受限',
        timestamp: Date.now(),
      }
    }
    return {
      success: false,
      error: 'EVALUATE_FAILED',
      message: reason,
      timestamp: Date.now(),
    }
  }
}
