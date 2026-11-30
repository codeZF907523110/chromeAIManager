/**
 * MAIN world 页面守卫（document_start，先于页面任何脚本执行）
 * 方案：docs/browser-capability-p0p1.md §5 / §6
 *
 * 职责（全部在页面主世界完成，isolated world 无法拦截页面自身的调用）：
 * 1. 包装 window.alert/confirm/prompt：原生对话框会冻结页面全部 JS（包括扩展的
 *    快照与操作），自动关闭并记录（对标 Playwright 的 dismiss 默认语义）；
 * 2. 挂钩 console（log/info/warn/error）供 browser_console_messages 只读查询；
 * 3. window error / unhandledrejection 兜底——页面没调 console 的未捕获错误也能看到。
 *
 * 与 isolated world 的通信：同 window 上的 CustomEvent（跨 world 可见，detail 为
 * 可克隆的普通对象），isolated world 侧见 src/content/diagnostics.ts。
 *
 * 约束：本文件必须保持零 import（vite rollup 单文件产物 dialog-guard.js，注册在
 * manifest content_scripts 的 MAIN world 条目）；幂等标记防重复包装——扩展 reload
 * 后页面未刷新时 MAIN world 包装仍在原 window 上，重入时直接跳过即可继续工作。
 */

/** 对话框记录（MAIN world 环形缓冲的条目结构） */
interface DialogRecord {
  type: 'alert' | 'confirm' | 'prompt'
  message: string
  ts: number
}

/** console/错误记录（MAIN world 环形缓冲的条目结构） */
interface LogRecord {
  level: 'info' | 'warn' | 'error'
  text: string
  ts: number
}

/** MAIN world 挂到 window 上的共享状态（带索引签名以便跨类型存取） */
interface GuardState {
  dialogLog: DialogRecord[]
  consoleLog: LogRecord[]
  /** console/错误环形缓冲溢出丢弃计数（让 AI 知道日志不完整） */
  droppedLogs: number
  /** 对话框缓冲溢出丢弃计数 */
  droppedDialogs: number
}

/** 对话框环形缓冲上限（防止弹窗风暴撑爆内存） */
const MAX_DIALOGS = 20
/** console/错误环形缓冲上限 */
const MAX_LOGS = 100
/** 单条日志文本最大长度（超长截断，防止把 base64 等巨型参数灌进缓冲） */
const MAX_LOG_TEXT = 500
/** 跨 world 转发事件名（diagnostics.ts 侧监听同名事件） */
const EVENT_DIALOG = '__starcat-dialog'
const EVENT_LOG = '__starcat-log'

/**
 * 安全把任意参数序列化为单行文本（console.log 的参数可能是对象/异常/循环引用）。
 *
 * @param args console 调用的原始参数
 * @returns 归一化、截断后的单行文本
 */
function serializeArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg
      if (arg instanceof Error) return `${arg.name}: ${arg.message}`
      try {
        return JSON.stringify(arg)
      } catch {
        return String(arg)
      }
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LOG_TEXT)
}

/**
 * 初始化守卫：包装对话框与 console、注册错误兜底、监听 isolated world 的同步请求。
 * 重复注入（executeScript 兜底、扩展 reload 后旧页面）时直接跳过，保证包装只做一次。
 *
 * @returns void
 */
function installGuard(): void {
  const w = window as unknown as Record<string, unknown>
  if (w.__starcatDialogGuardInstalled) return
  w.__starcatDialogGuardInstalled = true

  const state: GuardState = {
    dialogLog: [],
    consoleLog: [],
    droppedLogs: 0,
    droppedDialogs: 0,
  }
  w.__starcatGuardState = state

  /** 环形缓冲压入：超上限丢最旧并计数（AI 可从 dropped 知晓日志不完整） */
  function pushLog(record: LogRecord): void {
    state.consoleLog.push(record)
    if (state.consoleLog.length > MAX_LOGS) {
      state.consoleLog.shift()
      state.droppedLogs++
    }
    window.dispatchEvent(
      new CustomEvent(EVENT_LOG, {
        detail: { level: record.level, text: record.text, ts: record.ts },
      })
    )
  }

  // ---- 原生对话框包装：自动关闭（alert 忽略 / confirm 拒绝 / prompt 空值）并记录 ----
  // 不保留原函数引用：包装永不放行原生弹窗（原生 alert 会冻结页面全部 JS，含扩展的快照/操作），
  // 页面如需真实弹窗只能由用户手动触发（此时对话框发生在守卫安装前的旧页面不受影响）
  window.alert = (message?: unknown): void => {
    recordDialog('alert', message)
  }
  window.confirm = (message?: unknown): boolean => {
    recordDialog('confirm', message)
    // Playwright dismiss 语义：默认拒绝，避免误确认不可逆操作
    return false
  }
  window.prompt = (message?: unknown): string | null => {
    recordDialog('prompt', message)
    return null
  }

  /**
   * 记录一次对话框调用到环形缓冲并跨 world 转发。
   *
   * @param type 对话框类型
   * @param message 页面传入的消息（可能是任意类型，安全转字符串）
   * @returns void
   */
  function recordDialog(type: DialogRecord['type'], message: unknown): void {
    const record: DialogRecord = {
      type,
      message: serializeArgs([message]),
      ts: Date.now(),
    }
    state.dialogLog.push(record)
    if (state.dialogLog.length > MAX_DIALOGS) {
      state.dialogLog.shift()
      state.droppedDialogs++
    }
    window.dispatchEvent(new CustomEvent(EVENT_DIALOG, { detail: record }))
  }

  // ---- console 挂钩：保留原行为（页面控制台输出不受影响），只旁路记录 ----
  const originalConsole = {
    log: window.console.log.bind(window.console),
    info: window.console.info.bind(window.console),
    warn: window.console.warn.bind(window.console),
    error: window.console.error.bind(window.console),
  }
  window.console.log = (...args: unknown[]): void => {
    originalConsole.log(...args)
    pushLog({ level: 'info', text: serializeArgs(args), ts: Date.now() })
  }
  window.console.info = (...args: unknown[]): void => {
    originalConsole.info(...args)
    pushLog({ level: 'info', text: serializeArgs(args), ts: Date.now() })
  }
  window.console.warn = (...args: unknown[]): void => {
    originalConsole.warn(...args)
    pushLog({ level: 'warn', text: serializeArgs(args), ts: Date.now() })
  }
  window.console.error = (...args: unknown[]): void => {
    originalConsole.error(...args)
    pushLog({ level: 'error', text: serializeArgs(args), ts: Date.now() })
  }

  // ---- 未捕获错误兜底：页面没调 console.error 的错误也进缓冲 ----
  window.addEventListener(
    'error',
    (event) => {
      const where = event.filename ? ` @ ${event.filename}:${event.lineno}` : ''
      pushLog({ level: 'error', text: `Uncaught ${event.message}${where}`, ts: Date.now() })
    },
    true
  )
  window.addEventListener('unhandledrejection', (event) => {
    const reason =
      event.reason instanceof Error
        ? `${event.reason.name}: ${event.reason.message}`
        : String(event.reason)
    pushLog({
      level: 'error',
      text: `Unhandled rejection: ${reason.slice(0, MAX_LOG_TEXT)}`,
      ts: Date.now(),
    })
  })

  // ---- isolated world 同步握手：document_start 写入的缓冲，document_idle 才开始监听
  //      实时事件，中间窗口靠请求-响应一次性补齐（见 diagnostics.ts）----
  window.addEventListener('__starcat-sync-request', () => {
    window.dispatchEvent(new CustomEvent('__starcat-sync', { detail: { ...state } }))
  })
}

installGuard()
