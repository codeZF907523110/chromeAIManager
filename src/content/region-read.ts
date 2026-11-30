/**
 * browser_read_region：按 ref 展开读取页面区域的结构化文本（感知层数据读取通用化 L1）。
 * 方案见 docs/perception-data-read.md §3。
 *
 * 与操作型快照刻意不同的剪枝语义：只剪未渲染（display:none），**不剪 aria-hidden**——
 * 快照为"操作"服务（交互元素 + 无障碍语义剪枝），本工具为"读数据"服务，
 * 要看见组件库藏在 aria-hidden 里的内容（fuxi 实测失败的根因之一）。
 * 对齐 Playwright MCP "概览定位 + 按需展开"分层：快照保持精简控 token，
 * 非交互文本（表格单元格/卡片字段/段落）按需在这里展开。
 */

import type { ContentScriptResponse } from './messages'
import {
  describeRefResolutionFailure,
  findElementByRef,
  getAccessibleName,
  getRole,
  isInteractive,
  toLineSafeText,
} from './dom-perception'

/** 区域文本字符上限（低于 SW sanitize 长文本档 8000，整段回灌不被二次截断） */
const REGION_MAX_CHARS = 6000

/** up 参数上限（向上最多取 6 层祖先，防止读到全页） */
const REGION_MAX_UP = 6

/** up 参数默认值（ref 多指向行内链接，默认向上 2 层读到所在的行/卡片） */
const REGION_DEFAULT_UP = 2

/** 行首缩进的最大层级（与快照序列化的 6 层上限一致） */
const REGION_MAX_INDENT = 6

/** 预算余量达到该值时输出截半行（低于则纯碎片段没有阅读价值，直接丢行） */
const REGION_MIN_PARTIAL = 80

/**
 * 读取 ref 元素所在区域的结构化文本：向上取 up 层祖先作为区域，
 * 深度优先展开子树。行格式：表格行合并为 "a | b | c"；标题为 "## 文本"；
 * 交互元素与快照同款 "- role \"名称\" [value=…]"；其余容器输出自身直接文本。
 *
 * @param ref 快照/browser_find 结果中的元素引用（如 [ref=e12]）
 * @param up 向上取 N 层祖先作为读取区域（0-6，缺省 2）
 * @returns 成功时 data 为 { url, ref, up, text, truncated }；ref 缺失返回
 *          MISSING_REF；ref 无法解析返回 ELEMENT_NOT_FOUND（建议重新快照）；
 *          区域内无可见文本返回 EMPTY_REGION
 */
export function readRegion(ref: string, up?: number): ContentScriptResponse {
  const cleanRef = (ref || '').trim()
  if (!cleanRef) {
    return {
      success: false,
      error: 'MISSING_REF',
      message: '缺少 ref 参数：请传入快照或 browser_find 结果中的 [ref=eN] 引用',
      timestamp: Date.now(),
    }
  }
  const el = findElementByRef(cleanRef)
  if (!el) {
    return {
      success: false,
      error: 'ELEMENT_NOT_FOUND',
      // 附确切失败分支（§17：与操作类工具的诊断对齐，真机日志可分辨）
      message: `引用 ${cleanRef} 无法解析（${describeRefResolutionFailure(cleanRef)}）`,
      suggestion: '重新 browser_snapshot 或 browser_find 获取新 ref 后重试',
      timestamp: Date.now(),
    }
  }
  const rawUp = typeof up === 'number' && Number.isFinite(up) ? Math.round(up) : REGION_DEFAULT_UP
  const levels = Math.max(0, Math.min(rawUp, REGION_MAX_UP))

  // 向上取祖先作为读取区域（到 html 根即停，避免无意义的全页读取）
  let target: HTMLElement = el
  for (let i = 0; i < levels; i++) {
    const parent = target.parentElement
    if (!parent || parent === document.documentElement) break
    target = parent
  }

  const lines: string[] = []
  let used = 0
  let truncated = false

  /**
   * 追加一行区域文本；超出字符预算时：余量可观先输出截半行（超长单元格等
   * 大文本不被整行丢弃），再置截断标记停止整个遍历。
   * @param depth 当前 DOM 深度（决定行首缩进，封顶 REGION_MAX_INDENT）
   * @param text 行内容（调用方保证已单行化）
   */
  const pushLine = (depth: number, text: string): void => {
    if (truncated || !text) return
    const line = '  '.repeat(Math.min(depth, REGION_MAX_INDENT)) + text
    if (used + line.length > REGION_MAX_CHARS) {
      const remaining = REGION_MAX_CHARS - used
      if (remaining > REGION_MIN_PARTIAL) {
        lines.push(line.slice(0, remaining) + '…')
      }
      truncated = true
      return
    }
    lines.push(line)
    used += line.length + 1
  }

  /**
   * 深度优先展开区域子树（display:none 剪枝；不剪 aria-hidden，见文件头）。
   * @param node 当前元素
   * @param depth 当前深度
   */
  const walk = (node: Element, depth: number): void => {
    if (truncated) return
    try {
      if (window.getComputedStyle(node).display === 'none') return
    } catch {
      // 取不到计算样式按可见处理
    }
    const tag = node.tagName.toLowerCase()
    // 表格行合并为一行 "a | b | c"（表格/列表行数据的通用读取形态），不再下探
    if (tag === 'tr') {
      const cells = Array.from(node.children)
        .filter((c) => c.tagName === 'TD' || c.tagName === 'TH')
        .map((c) => toLineSafeText(c.textContent ?? ''))
        .filter((t) => t !== '')
      if (cells.length > 0) pushLine(depth, cells.join(' | '))
      return
    }
    // 标题行：## 文本（区域的结构骨架），不再下探
    if (/^h[1-6]$/.test(tag)) {
      const text = toLineSafeText(node.textContent ?? '')
      if (text) pushLine(depth, `## ${text}`)
      return
    }
    // 交互元素：与快照同款行格式；行内容有信息量（名称/值/语义 role）时不再下探
    if (isInteractive(node as HTMLElement)) {
      const name = toLineSafeText(getAccessibleName(node as HTMLElement))
      const value =
        node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
          ? toLineSafeText(node.value)
          : ''
      const role = getRole(node as HTMLElement)
      if (name || value || role !== 'generic') {
        pushLine(depth, `- ${role}${name ? ` "${name}"` : ''}${value ? ` [value="${value}"]` : ''}`)
        return
      }
      // 无名 generic 交互元素（tabindex=0 的容器等）：行零信息，继续下探子树拿数据
    }
    // 纯文本容器：只输出自身直接持有的文本节点（子文本由子元素各行输出，避免重复）
    const ownText = Array.from(node.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => toLineSafeText(n.textContent ?? ''))
      .filter((t) => t !== '')
      .join(' ')
    if (ownText) pushLine(depth, ownText)
    for (const child of Array.from(node.children)) {
      walk(child, depth + 1)
    }
    if (node.shadowRoot) {
      for (const child of Array.from(node.shadowRoot.children)) {
        walk(child, depth + 1)
      }
    }
  }

  walk(target, 0)
  // 截断说明追加为末行（AI 直接读 text 字段，靠末行而非 data 标记感知截断）
  if (truncated) {
    lines.push('…[区域文本已截断，可减小 up 层级或用 browser_find 缩小范围]')
  }

  if (lines.length === 0) {
    return {
      success: false,
      error: 'EMPTY_REGION',
      message: `引用 ${cleanRef} 所在区域内没有可读文本（元素可能未渲染）`,
      suggestion: '换更大或更小的 up 层级重试，或改用 browser_snapshot / browser_find',
      timestamp: Date.now(),
    }
  }
  return {
    success: true,
    data: { url: location.href, ref: cleanRef, up: levels, text: lines.join('\n'), truncated },
    timestamp: Date.now(),
  }
}
