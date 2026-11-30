/**
 * 诊断缓冲（isolated world 侧）：接收 MAIN world 守卫（dialog-guard.ts）转发的
 * 对话框与 console/错误记录，供 browser_console_messages 查询与快照附带 recentDialogs。
 * 方案：docs/browser-capability-p0p1.md §5.2
 *
 * 通信方式：同 window 上的 CustomEvent（MAIN world 派发、isolated world 监听可见）。
 * 时序问题：守卫在 document_start 开始记录，本模块在 document_idle 才初始化，
 * 中间窗口的记录靠「同步握手」补齐——本侧派发 __starcat-sync-request，守卫回
 * __starcat-sync 携带全量缓冲，此后增量事件实时维护。
 */

/** 对话框记录（与 dialog-guard.ts 的条目结构一致，经 CustomEvent detail 传递） */
export interface StarcatDialog {
  type: 'alert' | 'confirm' | 'prompt'
  message: string
  ts: number
}

/** console/错误记录（与 dialog-guard.ts 的条目结构一致） */
export interface StarcatLog {
  level: 'info' | 'warn' | 'error'
  text: string
  ts: number
}

/** isolated world 侧对话框缓冲上限（比 MAIN world 的 20 小：只服务 AI 阅读视图） */
const MAX_DIALOGS_ISOLATED = 10
/** isolated world 侧日志缓冲上限（与 MAIN world 一致） */
const MAX_LOGS_ISOLATED = 100

/** 本帧的对话框缓冲（模块作用域，每个 frame 的 isolated world 独立一份） */
let dialogBuffer: StarcatDialog[] = []
/** 本帧的日志缓冲 */
let logBuffer: StarcatLog[] = []
/** 初始化后是否已完成过握手（防止重复初始化时重复挂 listener） */
let initialized = false

/**
 * 初始化诊断通道：先握手补齐 document_start 以来的存量记录，再挂实时事件监听。
 * 幂等（content script 可能被 executeScript 兜底注入重执行，模块级变量会重建，
 * 用 initialized 标记防止同一 window 上重复挂 listener 导致记录翻倍）。
 *
 * @returns void
 */
export function initDiagnostics(): void {
  if (initialized) return
  initialized = true

  window.addEventListener('__starcat-dialog', (event) => {
    const detail = (event as CustomEvent<StarcatDialog>).detail
    if (!detail) return
    dialogBuffer.push(detail)
    if (dialogBuffer.length > MAX_DIALOGS_ISOLATED) dialogBuffer.shift()
  })

  window.addEventListener('__starcat-log', (event) => {
    const detail = (event as CustomEvent<StarcatLog>).detail
    if (!detail) return
    logBuffer.push(detail)
    if (logBuffer.length > MAX_LOGS_ISOLATED) logBuffer.shift()
  })

  // 同步握手：MAIN 守卫的 __starcat-sync 回包携带全量缓冲（含 dropped 计数）
  window.addEventListener('__starcat-sync', (event) => {
    const detail = (
      event as CustomEvent<{ dialogLog?: StarcatDialog[]; consoleLog?: StarcatLog[] }>
    ).detail
    if (!detail) return
    if (Array.isArray(detail.dialogLog)) {
      dialogBuffer = detail.dialogLog.slice(-MAX_DIALOGS_ISOLATED)
    }
    if (Array.isArray(detail.consoleLog)) {
      logBuffer = detail.consoleLog.slice(-MAX_LOGS_ISOLATED)
    }
  })
  window.dispatchEvent(new CustomEvent('__starcat-sync-request'))
}

/**
 * 取最近的对话框记录（快照响应附带，AI 无需额外一步就能看到"有弹窗被自动关闭"）。
 *
 * @param count 返回条数，默认 5
 * @returns 按时间升序的最近记录
 */
export function getRecentDialogs(count = 5): StarcatDialog[] {
  return dialogBuffer.slice(-count)
}

/**
 * 查询日志缓冲并渲染为逐行文本（browser_console_messages 的数据源）。
 *
 * @param level 过滤级别 all/info/warn/error——高级别包含低级别（error 只看错误，
 *              info 全量），与 Playwright browser_console_messages 的 level 语义一致
 * @returns { consoleText 逐行文本、total 缓冲内总条数、shown 实际行数 }
 */
export function getConsoleDiagnostics(level: 'all' | 'info' | 'warn' | 'error' = 'all'): {
  consoleText: string
  total: number
  shown: number
} {
  const minLevel: Record<string, number> = { all: 0, info: 1, warn: 2, error: 3 }
  const recordLevel: Record<string, number> = { info: 1, warn: 2, error: 3 }
  const min = minLevel[level] ?? 0
  const filtered = logBuffer.filter((r) => (recordLevel[r.level] ?? 1) >= min)
  const time = (ts: number): string => {
    const d = new Date(ts)
    const pad = (n: number): string => String(n).padStart(2, '0')
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }
  const lines = filtered.map((r) => `- [${time(r.ts)}] [${r.level}] ${r.text}`)
  return { consoleText: lines.join('\n'), total: logBuffer.length, shown: filtered.length }
}
