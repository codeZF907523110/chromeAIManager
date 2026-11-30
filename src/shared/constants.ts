/**
 * 消息类型常量（Side Panel ↔ Service Worker）
 */

import type { AIModel } from '../types'

// chrome.storage.local 键名（Side Panel 与 Service Worker 共用）
export const STORAGE_KEY_LOCALE = 'locale'

/** 网页深色模式的站点记忆：{ [hostname]: 'dark' }，SW 写入并在 tabs.onUpdated 时读取自动应用 */
export const STORAGE_KEY_PAGE_THEME_SITES = 'page_theme_sites'

// Side Panel → Service Worker
export const MSG_GET_CONTEXT = 'GET_CONTEXT'
export const MSG_GET_BOOKMARKS = 'GET_BOOKMARKS'
export const MSG_EXECUTE = 'EXECUTE'

// Service Worker → Side Panel
export const MSG_EXECUTE_RESULT = 'EXECUTE_RESULT'

// Recording (Side Panel ↔ Service Worker ↔ Offscreen)
export const MSG_RECORDING_START = 'RECORDING_START'
export const MSG_RECORDING_STOP = 'RECORDING_STOP'
export const MSG_RECORDING_RESULT = 'RECORDING_RESULT'

// Screenshot (Content Script → Service Worker)：content script 请求 SW 截可视区域
export const MSG_CAPTURE_VISIBLE = 'CAPTURE_VISIBLE'

// ──── 错误码类型 ────

export type ErrorCode =
  | 'ELE_NOT_FOUND'
  | 'ELE_NOT_VISIBLE'
  | 'ELE_DISABLED'
  | 'ELE_STALE'
  | 'ELE_OBSCURED'
  | 'ACT_TIMEOUT'
  | 'ACT_BLOCKED'
  | 'ACT_NO_EFFECT'
  | 'ACT_PARTIAL'
  | 'PAGE_BLOCKED'
  | 'PAGE_LOADING'
  | 'PAGE_CRASHED'
  | 'PAGE_REDIRECT'
  | 'COM_DISCONNECTED'
  | 'COM_TIMEOUT'
  | 'LIM_TOO_MANY_ELEMENTS'
  | 'LIM_STEP_MAX'
  | 'LIM_CONTEXT_OVERFLOW'

// ──── 错误码常量 ────

// 元素相关（ELE_xxx）
export const ERR_ELE_NOT_FOUND = 'ELE_NOT_FOUND'
export const ERR_ELE_NOT_VISIBLE = 'ELE_NOT_VISIBLE'
export const ERR_ELE_DISABLED = 'ELE_DISABLED'
export const ERR_ELE_OBSCURED = 'ELE_OBSCURED'
export const ERR_ELE_STALE = 'ELE_STALE'

// 操作相关（ACT_xxx）
export const ERR_ACT_TIMEOUT = 'ACT_TIMEOUT'
export const ERR_ACT_BLOCKED = 'ACT_BLOCKED'
export const ERR_ACT_NO_EFFECT = 'ACT_NO_EFFECT'
export const ERR_ACT_PARTIAL = 'ACT_PARTIAL'

// 页面相关（PAGE_xxx）
export const ERR_PAGE_BLOCKED = 'PAGE_BLOCKED'
export const ERR_PAGE_LOADING = 'PAGE_LOADING'
export const ERR_PAGE_CRASHED = 'PAGE_CRASHED'
export const ERR_PAGE_REDIRECT = 'PAGE_REDIRECT'

// 通信相关（COM_xxx）
export const ERR_COM_DISCONNECTED = 'COM_DISCONNECTED'
export const ERR_COM_TIMEOUT = 'COM_TIMEOUT'

// 限制相关（LIM_xxx）
export const ERR_LIM_TOO_MANY_ELEMENTS = 'LIM_TOO_MANY_ELEMENTS'
export const ERR_LIM_STEP_MAX = 'LIM_STEP_MAX'
export const ERR_LIM_CONTEXT_OVERFLOW = 'LIM_CONTEXT_OVERFLOW'

// ──── 兼容旧代码的错误码 ────

export const LEGACY_ERRORS = {
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  EMPTY_INPUT: 'EMPTY_INPUT',
  NO_AI_BACKEND: 'NO_AI_BACKEND',
  AI_PARSE_FAILED: 'AI_PARSE_FAILED',
  UNKNOWN_INTENT: 'UNKNOWN_INTENT',
  UNKNOWN_SLASH: 'UNKNOWN_SLASH',
  EXECUTION_FAILED: 'EXECUTION_FAILED',
  NO_TABS_FOUND: 'NO_TABS_FOUND',
  HOST_PERMISSION_DENIED: 'HOST_PERMISSION_DENIED',
} as const

export type LegacyErrorCode = (typeof LEGACY_ERRORS)[keyof typeof LEGACY_ERRORS]

// ──── 系统常量 ────

export const MAX_ELEMENT_TEXT_LENGTH = 200
/** agent loop 单轮最大步数（业界 browser-use 等常用 30-50；另有 TOTAL_TASK_TIMEOUT_MS 总超时双重上限） */
export const MAX_AGENT_STEPS = 50
export const STEP_TIMEOUT_MS = 10000
/** 录屏启动步骤的专用超时：浏览器屏幕选择器需要用户手动选择（挑屏幕/窗口、是否含音频），
 * 通用步超时（STEP_TIMEOUT_MS）会把这段等待误判为 ACT_TIMEOUT，导致 AI 重试再撞 RECORDING_BUSY */
export const RECORDING_STEP_TIMEOUT_MS = 120000
/** browser_wait_for 步骤的专用超时：该命令的 timeout 参数由 AI 传入（默认 5000ms），
 * 可等待页面跳转/元素出现等条件，超过通用步超时会被误判 ACT_TIMEOUT */
export const WAIT_STEP_TIMEOUT_MS = 30000
/** batch 步骤的专用超时：SW 端 batchExecute 串行执行全部子调用且无内层超时，
 * 子调用可含慢命令（如 browser_wait_for），整体时长随子调用数量与类型浮动 */
export const BATCH_STEP_TIMEOUT_MS = 60000
/** export_pdf 步骤的专用超时：整页截图最多 12 屏 × ~780ms ≈ 9.4s（550ms 节流 + 渲染等待），
 * 叠加 base64 解码 / jsPDF 封装 / 下载启动，通用步超时（10s）会误判 ACT_TIMEOUT
 * （docs/page-export-pdf-office.md §3.1） */
export const EXPORT_PDF_STEP_TIMEOUT_MS = 25000
/** export_excel / export_word / export_ppt 步骤的专用超时：动态加载转换库
 * （exceljs/docx/pptxgenjs 独立 chunk 首次加载）+ 文档生成 + 下载启动 */
export const EXPORT_OFFICE_STEP_TIMEOUT_MS = 15000
export const TOTAL_TASK_TIMEOUT_MS = 1000000
export const MAX_CONSECUTIVE_FAILURES = 3
/** 跨轮次对话历史回喂的最大消息条数（user/ai-chat 各算一条，docs/conversation-context-continuity.md） */
export const HISTORY_MAX_MESSAGES = 20
/** 跨轮次对话历史回喂的最大累计字符数（条数上限的兜底，防单条超长撑爆上下文） */
export const HISTORY_MAX_CHARS = 20000

// ──── 默认模型配置 ────

/**
 * 创建默认模型：Gemini Nano（Chrome 内置 AI，本地离线、无需 API Key）。
 * 云端模型（DeepSeek 等）由用户在设置中手动添加。
 */
export function createDefaultModel(id: string, createdAt: number): AIModel {
  return {
    id,
    name: 'Gemini Nano',
    provider: 'gemini-nano',
    apiKey: '',
    apiEndpoint: '',
    modelName: '',
    isDefault: true,
    createdAt,
  }
}

// ──── 受保护页面配置 ────

export const BLOCKED_URL_PREFIXES = ['chrome://', 'chrome-extension://'] as const
export const BLOCKED_HOSTS = ['chrome.google.com'] as const

/**
 * 检查 URL 是否为受保护页面（不可操作）
 */
export function isBlockedURL(url: string | null | undefined): boolean {
  if (!url) return true
  for (const prefix of BLOCKED_URL_PREFIXES) {
    if (url.startsWith(prefix)) return true
  }
  try {
    const host = new URL(url).hostname
    for (const blocked of BLOCKED_HOSTS) {
      if (host === blocked || host.endsWith('.' + blocked)) return true
    }
  } catch {
    return true
  }
  return false
}
