/**
 * Content Script 入口
 * 监听 Service Worker 消息，执行 DOM 操作
 */

import {
  FIND_MAX_CAPTURE_ELEMENTS,
  captureAccessibilityTree,
  describeRefResolutionFailure,
  findElementByRef,
  findNodesByText,
  listImageResources,
  listNetworkRequests,
  toAISnapshot,
  validateRef,
} from './dom-perception'
import type { ContentScriptMessage, ContentScriptResponse } from './messages'
import { evaluateReadOnly } from './evaluate'
import { readRegion } from './region-read'
import { extractTables } from './table-extract'
import { handleScreenshot } from './screenshot'
import { getConsoleDiagnostics, getRecentDialogs, initDiagnostics } from './diagnostics'

let enabled = false

/**
 * 动态注入幂等守卫标记。
 * executor 在 sendMessage 失败时会用 chrome.scripting.executeScript 兜底注入本脚本，
 * bundle 重执行会重建模块作用域（模块级变量无法防重），必须用 window 标记——
 * 同一扩展在同一 frame 的 isolated world 中 window 持久，可拦截重复注册 listener
 * （双 listener 会导致 click 等副作用执行两次）。
 *
 * 孤儿例外：扩展重载后旧文档里的旧 script 变孤儿（chrome.runtime.id 变 undefined），
 * 其消息监听器已随旧扩展上下文失效、新 SW 的消息收不到——此时 flag 虽在也必须
 * 继续初始化、用新上下文重新注册监听器，否则兜底注入在早退处空转、自愈失效。
 * 孤儿的旧监听器不会再被触发（上下文已死），重新注册无 click 双执行风险。
 * （真机复审补充，docs/perception-data-read.md §13.6）
 */
const INJECTED_FLAG = '__chromeAIManagerInjected__'

function init(): void {
  const w = window as unknown as Record<string, unknown>
  const orphaned = !chrome.runtime?.id
  if (w[INJECTED_FLAG] && !orphaned) return
  w[INJECTED_FLAG] = true

  setupMessageListener()
  setupMutationObserver()
  // 接入 MAIN world 守卫的诊断通道（对话框/console 缓冲，docs/browser-capability-p0p1.md §5.2）
  initDiagnostics()

  console.log(
    '[DOM感知] 初始化开始, readyState=',
    document.readyState,
    'URL=',
    window.location.href
  )

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      setTimeout(() => {
        enabled = true
        console.log('[DOM感知] 页面已就绪，扫描已启用, URL=', window.location.href)
      }, 1500)
    })
  } else {
    setTimeout(() => {
      enabled = true
      console.log('[DOM感知] 页面已就绪，扫描已启用, URL=', window.location.href)
    }, 1000)
  }
}

function setupMessageListener(): void {
  chrome.runtime.onMessage.addListener((message: ContentScriptMessage, _sender, sendResponse) => {
    // 截图不依赖 DOM 感知扫描，且是异步长操作（整页滚动/选区框选耗时数秒），
    // 必须在 enabled 检查之前分流 + return true 保持 sendResponse 通道开启。
    if (message.type === 'SCREENSHOT') {
      handleScreenshot(message.mode || 'visible')
        .then((result) => sendResponse(result))
        .catch(() =>
          sendResponse({
            success: false,
            error: 'SCREENSHOT_FAILED',
            timestamp: Date.now(),
          } as ContentScriptResponse)
        )
      return true // 异步响应，保持 sendResponse 通道开启
    }

    if (!enabled) {
      // 稳定错误码 CS_NOT_READY：SW 侧按码识别"1s 就绪延迟未过"并等待重试一次，
      // message 保留中文文案保证用户可见信息不变
      sendResponse({
        success: false,
        error: 'CS_NOT_READY',
        message: 'DOM感知未启用',
        timestamp: Date.now(),
      } as ContentScriptResponse)
      return false
    }

    switch (message.type) {
      case 'SNAPSHOT': {
        // frameScope（跨域 iframe 聚合，SW 逐帧下发）：本帧只扫自身文档——嵌套帧由
        // SW 的 getAllFrames 平铺枚举各自采集，递归会把同源子帧内容重复上报
        const frameScope = message.frameScope === true
        // maxElements 尊重调用方（缺省 500），clamp 防幻觉极值拖垮页面（上限与 find 一致）
        const maxElements =
          typeof message.maxElements === 'number'
            ? Math.min(Math.max(Math.floor(message.maxElements), 1), FIND_MAX_CAPTURE_ELEMENTS)
            : undefined
        // noCacheRefresh（UI 辅助采集标记）：只返回数据，不覆盖 AI ref 缓存（§16）
        const snapshot = captureAccessibilityTree({
          includeIframes: !frameScope,
          maxElements,
          updateCache: message.noCacheRefresh !== true,
        })
        const aiSnapshot = toAISnapshot(snapshot)
        console.log(
          '[DOM感知] SNAPSHOT 响应, 元素数量=',
          snapshot.nodes.length,
          'URL=',
          snapshot.url,
          frameScope ? '(帧作用域)' : ''
        )
        sendResponse({
          success: true,
          // 回传瘦身副本（剥掉 xpath/rect/tagName）+ AI 逐行文本视图，本地 snapshotCache 保留全量供 ref 定位；
          // viewport 供 SW 过滤广告小帧；recentDialogs 让 AI 看页面时同步看到被自动关闭的弹窗
          data: {
            ...aiSnapshot,
            viewport: { width: window.innerWidth, height: window.innerHeight },
            recentDialogs: getRecentDialogs(),
          },
          timestamp: message.timestamp,
        } as ContentScriptResponse)
        return false
      }

      case 'FIND': {
        const query = typeof message.query === 'string' ? message.query : ''
        const role = typeof message.role === 'string' ? message.role : undefined
        sendResponse(
          query
            ? {
                success: true,
                data: findNodesByText(query, role, { frameOnly: message.frameScope === true }),
                timestamp: message.timestamp,
              }
            : { success: false, error: 'MISSING_QUERY', timestamp: Date.now() }
        )
        return false
      }

      case 'LIST_IMAGES': {
        const query = typeof message.query === 'string' ? message.query : undefined
        sendResponse({
          success: true,
          data: listImageResources(query),
          timestamp: message.timestamp,
        } as ContentScriptResponse)
        return false
      }

      case 'EVALUATE': {
        const script = typeof message.script === 'string' ? message.script : ''
        sendResponse(
          script
            ? evaluateReadOnly(script)
            : ({
                success: false,
                error: 'MISSING_SCRIPT',
                timestamp: Date.now(),
              } as ContentScriptResponse)
        )
        return false
      }

      case 'EXTRACT_TABLES': {
        const index = typeof message.index === 'number' ? message.index : undefined
        sendResponse(extractTables(index))
        return false
      }

      case 'READ_REGION': {
        const ref = typeof message.ref === 'string' ? message.ref : ''
        const up = typeof message.up === 'number' ? message.up : undefined
        sendResponse(readRegion(ref, up))
        return false
      }

      case 'CLICK': {
        const ref = typeof message.ref === 'string' ? message.ref : ''
        sendActionResponse(
          ref ? executeClick(ref) : { success: false, error: 'MISSING_REF', timestamp: Date.now() },
          sendResponse
        )
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'TYPE': {
        const ref = typeof message.ref === 'string' ? message.ref : ''
        const text = typeof message.text === 'string' ? message.text : ''
        sendActionResponse(
          ref && text !== undefined
            ? executeType(ref, text, message.submit)
            : { success: false, error: 'MISSING_REF_OR_TEXT', timestamp: Date.now() },
          sendResponse
        )
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'SELECT': {
        const ref = typeof message.ref === 'string' ? message.ref : ''
        const value = typeof message.value === 'string' ? message.value : ''
        sendActionResponse(executeSelect(ref, value), sendResponse)
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'HOVER': {
        const ref = typeof message.ref === 'string' ? message.ref : ''
        sendActionResponse(executeHover(ref), sendResponse)
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'PRESS_KEY': {
        const key = typeof message.key === 'string' ? message.key : ''
        sendActionResponse(executeKeyPress(key), sendResponse)
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'CHECK': {
        const ref = typeof message.ref === 'string' ? message.ref : ''
        sendActionResponse(executeCheck(ref, true), sendResponse)
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'UNCHECK': {
        const ref = typeof message.ref === 'string' ? message.ref : ''
        sendActionResponse(executeCheck(ref, false), sendResponse)
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'FILL_FORM': {
        const fields = Array.isArray(message.fields)
          ? (message.fields as Array<{ ref: string; value: string }>)
          : []
        sendActionResponse(executeFillForm(fields), sendResponse)
        return true // 异步：等待稳定窗口后附操作后快照
      }

      case 'WAIT_FOR': {
        const text = typeof message.text === 'string' ? message.text : undefined
        const textGone = typeof message.textGone === 'string' ? message.textGone : undefined
        const ref = typeof message.ref === 'string' ? message.ref : undefined
        const timeout = typeof message.timeout === 'number' ? message.timeout : undefined
        executeWaitFor(text, textGone, ref, timeout)
          .then(sendResponse)
          .catch(() =>
            // 轮询异常（如页面正在卸载）也必须回包，否则 SW 侧会一直等待响应
            sendResponse({
              success: false,
              error: 'WAIT_FAILED',
              message: '等待过程发生异常（页面可能正在跳转），请重试',
              timestamp: Date.now(),
            } as ContentScriptResponse)
          )
        return true // 异步轮询，保持 sendResponse 通道开启
      }

      case 'SCROLL': {
        const direction = message.direction
        const amount = typeof message.amount === 'number' ? message.amount : undefined
        const validDirection =
          direction === 'down' ||
          direction === 'up' ||
          direction === 'top' ||
          direction === 'bottom'
        sendActionResponse(
          validDirection
            ? executeScroll(direction, amount)
            : {
                success: false,
                error: 'INVALID_DIRECTION',
                message: `direction 必须是 down/up/top/bottom，收到: ${String(direction)}`,
                timestamp: Date.now(),
              },
          sendResponse
        )
        return true // 异步：等待稳定窗口后附操作后快照（懒加载内容渲染后 AI 直接读）
      }

      case 'LIST_REQUESTS': {
        const filter = typeof message.filter === 'string' ? message.filter : undefined
        const includeStatic = message.includeStatic === true
        sendResponse({
          success: true,
          data: listNetworkRequests(filter, includeStatic),
          timestamp: message.timestamp,
        } as ContentScriptResponse)
        return false
      }

      case 'GET_DIAGNOSTICS': {
        // 字段名与 commands.ts 的 slot 名 level 一致（SW 默认路径按 args 原样透传）
        const rawLevel = message.level
        const level =
          rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'error' ? rawLevel : 'all'
        sendResponse({
          success: true,
          data: { ...getConsoleDiagnostics(level), dialogs: getRecentDialogs() },
          timestamp: message.timestamp,
        } as ContentScriptResponse)
        return false
      }

      default: {
        sendResponse({
          success: false,
          error: 'UNKNOWN_MESSAGE_TYPE',
          timestamp: Date.now(),
        } as ContentScriptResponse)
        return false
      }
    }
  })
}

function setupMutationObserver(): void {
  // all_frames:true 后每个 iframe（含广告帧）都注入本脚本；观察器目前无实际消费方（预留），
  // 只在主帧挂载，避免帧数量级放大无谓的 observe 开销
  if (!document.body || window.top !== window) return
  const observer = new MutationObserver((_mutations) => {
    // DOM 变化时清空缓存，下次扫描时重新采集
    // 暂时不自动刷新，由 Service Worker 按需触发
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

/** 操作执行后、采集操作后快照前的稳定等待：click/submit 触发的 SPA 渲染是异步的，立即采集会拍到旧 DOM */
const ACTION_SETTLE_MS = 500

/**
 * DOM 操作完成后延迟采集操作后的最新快照并回传（对标 Playwright MCP：
 * mutation action 的返回自动附带操作后的 aria snapshot，一步顶"操作 + 快照验证"两步）。
 * - 失败响应立即返回（无需等待采集）；
 * - 成功响应等待 ACTION_SETTLE_MS 后采集，结果挂到 data.snapshot（AI 直接读它验证，
 *   不必再单独调 browser_snapshot，同时消除"快照早于渲染"的竞态）；
 * - 采集异常时降级为原响应，操作本身的成功状态不受影响。
 *
 * @param response 操作执行结果
 * @param sendResponse 消息通道回调（本 helper 保证只调用一次）
 */
function sendActionResponse(
  response: ContentScriptResponse,
  sendResponse: (r: ContentScriptResponse) => void
): void {
  if (!response.success) {
    sendResponse(response)
    return
  }
  setTimeout(() => {
    try {
      const snap = toAISnapshot(captureAccessibilityTree({ includeIframes: true }))
      sendResponse({
        ...response,
        data: {
          ...((response.data as Record<string, unknown> | undefined) ?? {}),
          snapshot: {
            url: snap.url,
            title: snap.title,
            totalElements: snap.totalElements,
            nodesText: snap.nodesText,
          },
        },
      })
    } catch {
      sendResponse(response)
    }
  }, ACTION_SETTLE_MS)
}

// ========== 操作执行函数 ==========

/**
 * 组装 ref 校验失败的回传 message（附诊断原因，真机定位用，§15.6）。
 *
 * @param ref AI 提供的 ref 字符串（原样回显，兼容包装/裸格式）
 * @returns `Ref X 无效（原因…）`——原因覆盖无缓存/页面跳转/ref 过期/活引用断链/路径失配
 */
function refInvalidMessage(ref: string): string {
  return `Ref ${ref} 无效（${describeRefResolutionFailure(ref)}）`
}

function executeClick(ref: string): ContentScriptResponse {
  const validation = validateRef(ref)
  if (!validation.valid) {
    return {
      success: false,
      error: validation.error!,
      message: refInvalidMessage(ref),
      suggestion: 'RESCAN',
      timestamp: Date.now(),
    }
  }

  const el = findElementByRef(ref)
  if (!el) {
    return {
      success: false,
      error: 'ELEMENT_NOT_FOUND',
      message: `Ref ${ref} 对应的元素未找到`,
      suggestion: 'RESCAN',
      timestamp: Date.now(),
    }
  }

  el.click()
  console.log(`[DOM感知] CLICK 成功: ${ref}`)
  return { success: true, timestamp: Date.now() }
}

function executeType(ref: string, text: string, submit?: boolean): ContentScriptResponse {
  const validation = validateRef(ref)
  if (!validation.valid) {
    return {
      success: false,
      error: validation.error!,
      message: refInvalidMessage(ref),
      suggestion: 'RESCAN',
      timestamp: Date.now(),
    }
  }

  const el = findElementByRef(ref)
  if (!el) {
    return {
      success: false,
      error: 'ELEMENT_NOT_FOUND',
      message: `Ref ${ref} 对应的元素未找到`,
      suggestion: 'RESCAN',
      timestamp: Date.now(),
    }
  }

  // 支持 input、textarea 和 contenteditable 元素
  const isInput =
    el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable
  if (!isInput) {
    return {
      success: false,
      error: 'ELEMENT_NOT_INPUT',
      message: `Ref ${ref} 不是输入框`,
      timestamp: Date.now(),
    }
  }

  // 密码框防护（对标 nanobrowser「敏感输入在一切模式下移交用户」，docs/browser-capability-audit.md §5.5 A2）：
  // 凭据类输入 AI 不代填。executeFillForm 逐字段复用 executeType，此处单点防护同时覆盖
  // browser_type 与 browser_fill_form；跨域帧路由的帧内执行走各帧自己的 executeType，防护天然分帧生效。
  if (el instanceof HTMLInputElement && el.type === 'password') {
    return {
      success: false,
      error: 'PASSWORD_INPUT_FORBIDDEN',
      message: '密码输入框涉及敏感凭据，由用户本人填写，AI 不代填',
      suggestion: 'USER_HANDOFF',
      timestamp: Date.now(),
    }
  }

  // 清空并设置值
  if (el.isContentEditable) {
    // contenteditable: 先清除再插入文本，触发 input 事件
    el.textContent = ''
    el.focus()
    document.execCommand('insertText', false, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  } else {
    // input/textarea: 用各自原生 prototype 的 value setter 赋值（绕过框架对 setter 的劫持并触发响应）。
    // 必须按元素类型取 prototype：WebIDL 对 setter 做 brand check，
    // 用 HTMLInputElement 的 setter 写 textarea 会直接抛 Illegal invocation。
    const proto =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  if (submit) {
    // 合成 Enter 补 keyCode（部分站点按 keyCode 分支）+ keyup 成对派发。
    // 不可信事件不触发原生隐式提交——站点 JS 监听的 keydown 处理器可正常收到（见 executeKeyPress 注释）
    const enterInit: KeyboardEventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      bubbles: true,
      cancelable: true,
    }
    el.dispatchEvent(new KeyboardEvent('keydown', enterInit))
    el.dispatchEvent(new KeyboardEvent('keyup', enterInit))
  }

  console.log(`[DOM感知] TYPE 成功: ${ref}, text="${text.slice(0, 20)}..."`)
  return { success: true, timestamp: Date.now() }
}

function executeSelect(ref: string, value: string): ContentScriptResponse {
  const validation = validateRef(ref)
  if (!validation.valid) {
    return {
      success: false,
      error: validation.error!,
      message: refInvalidMessage(ref),
      suggestion: 'RESCAN',
      timestamp: Date.now(),
    }
  }

  const el = findElementByRef(ref)
  if (!el || !(el instanceof HTMLSelectElement)) {
    return { success: false, error: 'ELEMENT_NOT_SELECT', timestamp: Date.now() }
  }

  el.value = value
  el.dispatchEvent(new Event('change', { bubbles: true }))
  console.log(`[DOM感知] SELECT 成功: ${ref}, value="${value}"`)
  return { success: true, timestamp: Date.now() }
}

function executeHover(ref: string): ContentScriptResponse {
  const validation = validateRef(ref)
  if (!validation.valid) {
    return {
      success: false,
      error: validation.error!,
      message: refInvalidMessage(ref),
      suggestion: 'RESCAN',
      timestamp: Date.now(),
    }
  }

  const el = findElementByRef(ref)
  if (!el) {
    return { success: false, error: 'ELEMENT_NOT_FOUND', timestamp: Date.now() }
  }

  // 依次派发 mouseover/mouseenter/mousemove：JS 驱动的悬停菜单多监听 mouseenter
  // （不冒泡，需直接派发到目标元素）；纯 CSS :hover 样式不会生效——合成事件无
  // isTrusted（业界 CDP 才能产生可信事件，见审计 P2 #7），此类菜单提示词引导改用 click
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  el.dispatchEvent(new MouseEvent('mouseenter'))
  el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
  console.log(`[DOM感知] HOVER 成功: ${ref}`)
  return { success: true, timestamp: Date.now() }
}

/** 常用按键的 keyCode/which 值（部分站点按 keyCode 而非 key 分支；Chrome 从 init dict 读取该 legacy 字段） */
const KEY_CODE_MAP: Record<string, number> = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Space: 32,
  Backspace: 8,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  PageUp: 33,
  PageDown: 34,
  Home: 36,
  End: 35,
}

/**
 * 按键派发（P0-3 修复：此前派发到 document.body 且只有 keydown，命中不了焦点元素上的处理器）。
 * 目标改为 document.activeElement（兜底 body），keydown + keyup 成对派发并补 keyCode 与 code。
 *
 * 已知边界（合成事件的本质限制，如实声明于提示词）：isTrusted=false 的事件不触发任何
 * 原生默认行为——PageDown 不会滚动、Enter 不会隐式提交表单；JS 监听的键盘处理器正常收到。
 * 滚动应使用 browser_scroll，提交优先 browser_click 对应按钮。
 *
 * @param key 按键名（如 Enter、Tab、Escape、a）
 * @returns 执行结果（data.key 回显，data.target 为实际派发目标描述）
 */
function executeKeyPress(key: string): ContentScriptResponse {
  if (!key) {
    return { success: false, error: 'MISSING_KEY', message: '缺少 key 参数', timestamp: Date.now() }
  }
  const target =
    document.activeElement instanceof HTMLElement ? document.activeElement : document.body
  const keyCode = KEY_CODE_MAP[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0)
  // code 按物理键位惯例推导：具名键直接同名（Enter/Tab/ArrowUp… 均为合法 code），单字符推导 Key*/Digit*
  const code =
    KEY_CODE_MAP[key] !== undefined
      ? key === 'Space'
        ? 'Space'
        : key
      : key.length === 1
        ? /\d/.test(key)
          ? `Digit${key}`
          : `Key${key.toUpperCase()}`
        : key
  const eventInit: KeyboardEventInit = { key, code, keyCode, bubbles: true, cancelable: true }
  target.dispatchEvent(new KeyboardEvent('keydown', eventInit))
  target.dispatchEvent(new KeyboardEvent('keyup', eventInit))
  console.log(`[DOM感知] PRESS_KEY: ${key} -> ${target.tagName.toLowerCase()}`)
  return {
    success: true,
    data: { key, target: target.tagName.toLowerCase() },
    timestamp: Date.now(),
  }
}

/**
 * 滚动主文档（P0-2 新增）。用 window.scrollBy/scrollTo 而非合成 wheel 事件：
 * JS 滚动会派发 scroll 事件，IntersectionObserver 懒加载正常触发（合成 wheel 作为
 * 不可信事件不产生原生滚动，也到不了内层容器）。操作后的稳定窗口快照由
 * sendActionResponse 统一附带，AI 直接读 result.snapshot.nodesText 看到新渲染内容。
 *
 * 已知边界：只滚主文档，不处理内层滚动容器——scrolled=0 且 maxScroll=0 表示页面
 * 本身不可滚动，atBottom/atTop 供 AI 如实判断"到底了"。
 *
 * @param direction down/up/top/bottom
 * @param amount down/up 的滚动距离(px)，clamp 0..20000；缺省约一屏（innerHeight × 0.9）
 * @returns 执行结果（含滚动前后位置与边界标记）
 */
function executeScroll(
  direction: 'down' | 'up' | 'top' | 'bottom',
  amount?: number
): ContentScriptResponse {
  const before = window.scrollY
  let dy = 0
  if (direction === 'top') {
    window.scrollTo({ top: 0 })
  } else if (direction === 'bottom') {
    window.scrollTo({ top: document.documentElement.scrollHeight })
  } else {
    dy = Math.max(0, Math.min(20000, Math.round(amount ?? window.innerHeight * 0.9)))
    window.scrollBy({ top: direction === 'down' ? dy : -dy })
  }
  const scrollY = window.scrollY
  const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
  return {
    success: true,
    data: {
      direction,
      amount: dy,
      scrollY,
      maxScroll,
      scrolled: Math.abs(scrollY - before),
      atBottom: scrollY >= maxScroll - 1,
      atTop: scrollY <= 0,
    },
    timestamp: Date.now(),
  }
}

function executeCheck(ref: string, check: boolean): ContentScriptResponse {
  const validation = validateRef(ref)
  if (!validation.valid) {
    return {
      success: false,
      error: validation.error!,
      message: refInvalidMessage(ref),
      suggestion: 'RESCAN',
      timestamp: Date.now(),
    }
  }

  const el = findElementByRef(ref)
  if (!el || !(el instanceof HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) {
    return { success: false, error: 'ELEMENT_NOT_CHECKBOX', timestamp: Date.now() }
  }

  el.checked = check
  el.dispatchEvent(new Event('change', { bubbles: true }))
  console.log(`[DOM感知] CHECK ${check}: ${ref}`)
  return { success: true, timestamp: Date.now() }
}

function executeFillForm(fields: Array<{ ref: string; value: string }>): ContentScriptResponse {
  for (const field of fields) {
    const result = executeType(field.ref, field.value)
    if (!result.success) return result
  }
  console.log('[DOM感知] FILL_FORM 完成, 字段数=', fields.length)
  return { success: true, timestamp: Date.now() }
}

/** 等待轮询的间隔（文本条件读 body.innerText，250ms 足够灵敏且不占满主线程） */
const WAIT_POLL_INTERVAL_MS = 250
/** 等待超时下限 */
const WAIT_MIN_TIMEOUT_MS = 1000
/** 等待超时上限（对标 Playwright browser_wait_for 的 time 上限 30s） */
const WAIT_MAX_TIMEOUT_MS = 30000

/**
 * 真实轮询等待条件满足（P0-1 修复：此前是打日志立即返回 success 的空壳——假成功比失败
 * 更误导，AI 会基于"等待已完成"的错误前提继续推理）。
 * 语义对标 Playwright browser_wait_for：text 等出现、textGone 等消失、ref 等元素可见，
 * 多条件任一满足即成功（回报命中的条件）；全部不传 = 纯等待。
 * 超时返回 success:false + WAIT_TIMEOUT，message 说明未满足的条件——由 AI 决定
 * 重扫/滚动/如实告知用户，而不是被假成功带偏。
 *
 * @param text 等待出现的文本（body 渲染文本包含匹配）
 * @param textGone 等待消失的文本
 * @param ref 等待变为可见的元素引用
 * @param timeout 超时毫秒数，夹紧 [1000, 30000]，缺省 5000
 * @returns 成功 data.matched = 'text'|'textGone'|'ref'|'time' + waitedMs；超时 WAIT_TIMEOUT
 */
async function executeWaitFor(
  text?: string,
  textGone?: string,
  ref?: string,
  timeout?: number
): Promise<ContentScriptResponse> {
  const ms = Math.max(WAIT_MIN_TIMEOUT_MS, Math.min(WAIT_MAX_TIMEOUT_MS, timeout || 5000))
  const start = Date.now()
  const deadline = start + ms
  const hasCondition = Boolean(text || textGone || ref)
  console.log(
    `[DOM感知] WAIT_FOR text="${text ?? ''}" textGone="${textGone ?? ''}" ref=${ref ?? ''} timeout=${ms}ms`
  )

  /** 统一的成功响应构造（避免三个分支重复拼字段） */
  const matched = (condition: string): ContentScriptResponse => ({
    success: true,
    data: { matched: condition, waitedMs: Date.now() - start },
    timestamp: Date.now(),
  })

  if (!hasCondition) {
    await sleep(ms)
    return matched('time')
  }
  while (Date.now() < deadline) {
    const bodyText = document.body?.innerText ?? ''
    if (ref) {
      const el = findElementByRef(ref)
      if (el && validateRef(ref).valid) return matched('ref')
    }
    if (text && bodyText.includes(text)) return matched('text')
    if (textGone && !bodyText.includes(textGone)) return matched('textGone')
    await sleep(WAIT_POLL_INTERVAL_MS)
  }

  const conditions = [
    ref ? `元素 ${ref} 可见` : null,
    text ? `"${text}" 出现` : null,
    textGone ? `"${textGone}" 消失` : null,
  ]
    .filter(Boolean)
    .join(' / ')
  return {
    success: false,
    error: 'WAIT_TIMEOUT',
    message: `等待超时(${Math.round(ms / 1000)}s)：${conditions} 未满足`,
    suggestion: 'RESCAN',
    timestamp: Date.now(),
  }
}

/**
 * Promise 化的延时工具（等待轮询与纯等待共用）。
 *
 * @param ms 延时毫秒数
 * @returns 到时 resolve 的 Promise
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// 启动
init()
