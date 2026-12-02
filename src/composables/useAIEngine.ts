/**
 * 星猫 — 主逻辑 Composable
 * 封装所有 AI 引擎、Agent 循环、命令处理的业务逻辑
 */

import { ref, watch, onScopeDispose } from 'vue'
import type {
  ChatMessage,
  MessageLog,
  AIResponse,
  Context,
  ExecutionResult,
  Lesson,
  PlanTracker,
  MessageBody,
} from '../types'
import {
  MSG_GET_CONTEXT,
  MSG_GET_BOOKMARKS,
  MSG_EXECUTE,
  MAX_AGENT_STEPS,
  STEP_TIMEOUT_MS,
  RECORDING_STEP_TIMEOUT_MS,
  WAIT_STEP_TIMEOUT_MS,
  BATCH_STEP_TIMEOUT_MS,
  EXPORT_PDF_STEP_TIMEOUT_MS,
  EXPORT_OFFICE_STEP_TIMEOUT_MS,
  TOTAL_TASK_TIMEOUT_MS,
  MAX_CONSECUTIVE_FAILURES,
  HISTORY_MAX_MESSAGES,
  HISTORY_MAX_CHARS,
} from '../shared/constants'
import { getCommand, AGENT_CONFIRM_REQUIRED } from '../shared/commands'
import { SLASH_COMMANDS, matchSlashCommand } from '../shared/slash-commands'
import { generateConfirmPreview } from '../shared/confirm'
import { messageStore } from '../shared/message-store'
import { AIEngine } from '../shared/ai/engine'
import { createAgentStreamFormatter } from '../shared/agent-stream'
import {
  buildAgentSystemPrompt,
  isAiCallableIntent,
  AI_CALLABLE_INTENT_SOURCE,
} from '../shared/prompts'
import { repairJSON, isTruncated } from '../shared/json-repair'
import { sanitizeThought } from '../shared/thought-summary'
import { wrapCatReply } from '../shared/personality'
import { buildMarkdownBody } from '../shared/block-renderers'
import { useSettings } from './useSettings'
import { createRecordingExecutor } from '../recording/executor'
import { i18n } from '../locales'
// 导出公共工具（无重依赖，可静态引入）；四个转换库（jspdf/exceljs/docx/pptxgenjs）
// 在 runExportClient 内动态 import，按需 chunk，主包零增长
import {
  downloadBlob,
  defaultExportName,
  sanitizeExportFilename,
  formatBytes,
} from '../exporters/common'
import type { ExportSheet } from '../exporters/exportExcel'
import type { ExportSlide } from '../exporters/exportPpt'

/**
 * 特殊命令的单步超时覆盖表（默认 STEP_TIMEOUT_MS）。
 * 需要比通用值更长宽限的命令在此登记：
 * - record_screen：浏览器屏幕选择器要等用户手动挑选（见 RECORDING_STEP_TIMEOUT_MS 注释）
 * - browser_wait_for：AI 可传 timeout 参数等待页面条件（默认 5000ms，可传更大值）
 * - batch：SW 端串行执行全部子调用且无内层超时，子调用可含慢命令，总时长不可预估
 */
const STEP_TIMEOUT_OVERRIDES: Record<string, number> = {
  record_screen: RECORDING_STEP_TIMEOUT_MS,
  browser_wait_for: WAIT_STEP_TIMEOUT_MS,
  batch: BATCH_STEP_TIMEOUT_MS,
  // 导出命令：PDF 含整页截图（12 屏节流拼接），Office 三件套含转换库首载
  export_pdf: EXPORT_PDF_STEP_TIMEOUT_MS,
  export_excel: EXPORT_OFFICE_STEP_TIMEOUT_MS,
  export_word: EXPORT_OFFICE_STEP_TIMEOUT_MS,
  export_ppt: EXPORT_OFFICE_STEP_TIMEOUT_MS,
}

/**
 * 重复调用兜底（docs/agent-smarts-hardening.md §10）的排除清单：
 * 这些工具"同参数重复执行"是正常用法或参数不编码页面状态，不触发防循环提醒。
 * - browser_scroll：同方向连滚是主用法
 * - browser_wait_for：条件轮询重试语义
 * - browser_snapshot：参数不含页面状态，导航/翻页后重扫合法
 * - browser_take_screenshot：重复拍摄无循环危害
 */
const DUP_CALL_GUARD_EXEMPT = new Set([
  'browser_scroll',
  'browser_wait_for',
  'browser_snapshot',
  'browser_take_screenshot',
])

/**
 * 历史消息字符预算（只计非 system 消息）：超过才触发压缩（docs/agent-smarts-hardening.md §11）。
 * 旧实现"消息数 >15 即保最近 10 条"会在 5-6 步后把模型收集在历史里的数据行删掉
 * （分页收集→导出类任务死循环的引擎级根因）——正常任务（如 2 页 52 条全程 ≈ 40K）
 * 现在全程不压缩；快照膨胀由 foldStaleSnapshots 单独治理（至多一份 nodesText），
 * 单条工具结果 ≤8KB 有界，80K 预算 ≈ 主流 128K 上下文内安全上限。
 */
const HISTORY_CHAR_BUDGET = 80000

/**
 * 工具步的输出 token 上限（docs/agent-smarts-hardening.md §12）：普通步 4096 不变，
 * 工具步提到 16384——export_excel 的 sheets 模式要求模型把已收集的数据行重新输出
 * 在 action JSON 里，4096 贴着 52 行量级的上限（模型因怕截断宁可绕路也不导出）。
 * maxTokens 是请求上限不是下限，短 action 照旧自然停止，提额零成本。
 * 旧端点（max_tokens 上限 ≤4096）报错时由 agentLoop 的降级重试兜底。
 * 与 prompts.ts export_excel 描述里告知模型的"16K token"一致，改值需两处同步。
 */
const TOOL_STEP_MAX_TOKENS = 16384

/**
 * AI 不可用原因码 → i18n 词条 key 映射。
 * 引擎层（AIEngine.checkAvailability）只返回稳定原因码，多语言与 markdown
 * 结构化文案由 UI 层经 engine.reason* 词条生成；未知码兜底 reasonGeneric。
 */
const AI_REASON_KEYS: Record<string, string> = {
  'no-model': 'engine.reasonNoModel',
  'nano-not-downloaded': 'engine.reasonNanoNotDownloaded',
  'nano-unsupported': 'engine.reasonNanoUnsupported',
  'nano-no-api': 'engine.reasonNanoNoApi',
  'no-api-key': 'engine.reasonNoApiKey',
  generic: 'engine.reasonGeneric',
}

/**
 * 工具调用判定正则：匹配 assistant 消息里的 `"action":"<命令名>"`。
 * registry 部分（AI_CALLABLE_INTENT_SOURCE）从 COMMANDS 动态生成，新增命令自动纳入；
 * legacy 部分为 registry 之外的历史 action 名，维持既有温度行为不变。
 */
const TOOL_ACTION_RE = new RegExp(
  `"action"\\s*:\\s*"(${AI_CALLABLE_INTENT_SOURCE}|scan|done|exec_tool|execute)"`
)

/**
 * 罐头文案取词入口（非组件模块）：走 i18n 全局 composer，语言切换即时生效
 * @param key 词条 key
 * @param params 插值参数（可选）
 * @returns 当前语言的文案；词条缺失时由 fallbackLocale（en）兜底
 */
function t(key: string, params?: Record<string, unknown>): string {
  return params ? i18n.global.t(key, params) : i18n.global.t(key)
}

// ConfirmItem 和 PendingConfirm 是内部配置类型，保留本地定义
interface ConfirmItem {
  primary: string
  secondary: string
  /** tabId，用于 checkbox 多选时携带回执。undefined 表示不可单独选中（如说明性条目） */
  tabId?: number
  /** 初始是否选中（默认 true 表示"即将关闭"） */
  selected?: boolean
}

interface PendingConfirm {
  title: string
  description?: string
  items: ConfirmItem[]
  /**
   * 当用户通过 checkbox 选择不同条目后再确认时，回调会接收到最终选中的 tabIds。
   * 不传则表示"全选不可干预"，使用 items 中所有 tabId。
   */
  onConfirm?: (selectedTabIds: number[]) => Promise<void>
  onCancel?: () => void
}

export function useAIEngine() {
  // ──── 子 Composable ────
  const settingsComposable = useSettings()
  const aiEngine = new AIEngine()
  // 流式显示层 formatter：增量 → 节流 partial parse → live 状态（liveStream 供 UI 实时渲染）
  const streamFormatter = createAgentStreamFormatter()

  // ──── 状态 ────
  const messageLog = ref<MessageLog[]>([])
  const contextCache = ref<Context | null>(null)
  const activeLoopId = ref<string | null>(null)
  const conversationMessages = ref<ChatMessage[] | null>(null)
  const planTracker = ref<PlanTracker | null>(null)
  const lessons = ref<Lesson[]>([])
  const lastScreenshot = ref<string | null>(null)
  /** 最近一次截图的模式：visible / full / area，emitAIChat 时透传给 showScreenshot 用于区分提示文案 */
  const lastScreenshotMode = ref<string | null>(null)
  const commandInputValue = ref('')
  const isSettingsOpen = ref(false)
  const isInitialized = ref(false)
  const pendingConfirm = ref<PendingConfirm | null>(null)

  // ──── 初始化 AI 引擎 ────

  async function initEngine() {
    await settingsComposable.loadSettings()
    const activeModel = settingsComposable.getActiveModel()
    if (activeModel) {
      aiEngine.setModel(activeModel)
    }
    // 加载持久化的消息
    await loadPersistedMessages()
    isInitialized.value = true

    // 监听激活模型的配置指纹，任一字段变化即同步到 aiEngine：
    // - 切换模型（id 变化）或删除当前模型后的引用问题（原逻辑）
    // - 编辑当前模型的 apiKey/apiEndpoint/modelName/provider 时也立即重建适配器，
    //   否则 backend 缓存仍指向旧配置，用户改完配置不生效（需重启侧边栏才恢复）
    watch(
      () => {
        const m = settingsComposable.getActiveModel()
        return m ? [m.id, m.provider, m.apiKey, m.apiEndpoint, m.modelName].join('\u0000') : ''
      },
      () => {
        const model = settingsComposable.getActiveModel()
        if (model) aiEngine.setModel(model)
      }
    )
  }

  /**
   * 加载持久化的消息
   */
  async function loadPersistedMessages() {
    try {
      const items = await messageStore.list()
      if (items.length > 0) {
        messageLog.value = items
      }
    } catch (e: unknown) {
      console.warn('[AI管家] 加载消息失败:', e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 切换当前模型
   */
  async function selectModel(modelId: string) {
    await settingsComposable.setActiveModel(modelId)
    const activeModel = settingsComposable.getActiveModel()
    if (activeModel) {
      aiEngine.setModel(activeModel)
    }
  }

  // ──── Agent 主循环 ────

  // Agent loop 当前活动的 AbortController（用于立即停止按钮）
  let abortController: AbortController | null = null

  /**
   * 折叠历史消息里的整页 dump，每类只保留最新一份：
   * ① user 角色的快照 nodesText / 页面扫描结果；② system 角色的 [自动验证] 页面状态（§13）。
   *
   * 背景：browser_* 操作类工具每步返回操作后快照（nodesText 数百行），scan 返回整页
   * 元素列表，每步成功后引擎还会追加 [自动验证] 整页状态（system 角色）；push 进
   * messages 后若不裁剪，第 N 步要把前 N-1 步的全部快照重发一遍，服务端 prefill 随
   * 步数叠加 → "思考中"越来越久。业界做法（Playwright MCP / browser-use）：对话里
   * 只保留最新页面状态，旧快照用占位符替代——旧 ref 随 snapshotCache 刷新本已失效，
   * 留着只有 prefill 成本、没有信息价值。
   *
   * @param messages agent loop 的对话消息数组（就地修改）
   */
  function foldStaleSnapshots(messages: ChatMessage[]): void {
    // 两类整页 dump 各自"只保留最新一份"：user 角色的扫描/快照结果，与 system 角色
    // 的 [自动验证] 页面状态（§13：后者此前折叠不到，每步 3-15K 字符随请求线性累积）
    let keptLatestDump = false
    let keptLatestVerify = false
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'user') {
        const isDump = m.content.includes('"nodesText"') || m.content.startsWith('页面扫描结果(')
        if (!isDump) continue
        if (!keptLatestDump) {
          keptLatestDump = true // 从尾部数第一个命中 = 最新，保留
          continue
        }
        const toolMatch = m.content.match(/^执行结果\(([^)]+)\):/)
        const what = toolMatch ? `工具 ${toolMatch[1]} 的页面快照` : '页面扫描结果'
        messages[i] = {
          ...m,
          content: `[历史快照已折叠] ${what}已被更新的快照取代，仅保留最新一份以控制上下文长度；页面当前状态以最新快照为准。`,
        }
      } else if (m.role === 'system' && m.content.startsWith('[自动验证] 操作后页面状态(')) {
        // 前缀精确匹配：system prompt 与 dup guard 等其它 system 提示均无此前缀，不会误折
        if (!keptLatestVerify) {
          keptLatestVerify = true
          continue
        }
        messages[i] = {
          ...m,
          content:
            '[历史快照已折叠] 该步操作后的页面状态已被更新的自动验证快照取代，仅保留最新一份以控制上下文长度。',
        }
      }
    }
  }

  /**
   * 从持久化消息日志重建跨轮次对话历史（docs/conversation-context-continuity.md）。
   *
   * 背景：旧实现只有在上一轮以 chat/ask 结束时才保留上下文（conversationMessages），
   * 以 done 结束的正常任务轮次下一轮从零开始，用户连续提问时 AI 完全失忆。
   * 业界通行做法是每轮请求都带历史、从持久化存储重建。
   *
   * 规则：
   * - 只取 type 为 user / ai-chat 的消息（system 步骤日志、error 不进历史）
   * - 排除最后一条 user 消息：handleSubmit 先把本轮指令写入 log 再进 agentLoop，
   *   不排除会与本轮【用户指令】重复
   * - 从最新往旧收集，超过 HISTORY_MAX_MESSAGES 条或累计 HISTORY_MAX_CHARS 字符即停
   * - 相邻同角色消息合并为一条（斜杠命令等场景会产生连续同角色消息，合并后兼容性更好）
   *
   * @returns 按时间正序的 ChatMessage[]（不含 system——system 由 agentLoop 每轮重建置顶）
   */
  function buildHistoryFromLog(): ChatMessage[] {
    const relevant = messageLog.value.filter(
      (m) => (m.type === 'user' || m.type === 'ai-chat') && m.text
    )
    // 找最后一条 user（即本轮指令）的索引，只取它之前的历史
    let lastUserIdx = -1
    for (let i = relevant.length - 1; i >= 0; i--) {
      if (relevant[i].type === 'user') {
        lastUserIdx = i
        break
      }
    }
    const source = lastUserIdx >= 0 ? relevant.slice(0, lastUserIdx) : relevant

    // 从最新往旧收集，命中任一上限即停；最新一条始终保留（picked 为空时不检查上限，
    // 否则单条超长消息会让历史整体为空）
    const picked: ChatMessage[] = []
    let totalChars = 0
    for (let i = source.length - 1; i >= 0; i--) {
      const m = source[i]
      const role = m.type === 'user' ? 'user' : 'assistant'
      // text 兼容 string 与 MessageBody 两种形态（持久化层统一为 MessageBody）
      const content = typeof m.text === 'string' ? m.text : ((m.text as MessageBody).markdown ?? '')
      if (!content) continue
      if (
        picked.length > 0 &&
        (picked.length >= HISTORY_MAX_MESSAGES || totalChars + content.length > HISTORY_MAX_CHARS)
      )
        break
      picked.push({ role, content })
      totalChars += content.length
    }

    // 反转为时间正序，并合并相邻同角色消息
    const merged: ChatMessage[] = []
    for (const msg of picked.reverse()) {
      const prev = merged[merged.length - 1]
      if (prev && prev.role === msg.role) {
        prev.content += '\n' + msg.content
      } else {
        merged.push({ ...msg })
      }
    }
    return merged
  }

  async function agentLoop(userText: string) {
    const loopId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    activeLoopId.value = loopId
    abortController = new AbortController()

    const startTime = Date.now()
    const context = await getContext()

    const pageData = await scanCurrentPage()
    context.pageStructure = (pageData ?? undefined) as unknown as typeof context.pageStructure
    context.recentLessons = lessons.value.slice(-3)

    // 模型名注入身份段落：主人明确问"你是什么模型"时 AI 才如实说出（默认身份是星猫，不提模型）；
    // 界面语言注入输出语言块（docs/internationalization.md §11）：非中文界面强制 thought/reply 跟随
    const systemPrompt = buildAgentSystemPrompt(
      context,
      settingsComposable.getActiveModel()?.name,
      i18n.global.locale.value
    )
    let messages: ChatMessage[]

    if (conversationMessages.value) {
      messages = [...conversationMessages.value]
      messages[0] = { role: 'system', content: systemPrompt }
      messages.push({ role: 'user', content: '【用户指令】\n' + userText })
    } else {
      planTracker.value = null
      lessons.value = []
      messages = [
        { role: 'system', content: systemPrompt },
        // 跨轮次历史：从持久化消息日志重建，让 AI 记得之前轮次做了什么/聊了什么
        ...buildHistoryFromLog(),
        { role: 'user', content: '【用户指令】\n' + userText },
      ]
    }
    conversationMessages.value = null

    let stepCount = 0
    let consecutiveErrors = 0
    let jsonRetryCount = 0
    // §12：端点不支持工具步输出提额（TOOL_STEP_MAX_TOKENS）报 max_tokens 错后置真，
    // 本任务后续步直接用 4096（任务级，随 loop 销毁）
    let maxTokensDegraded = false
    // 同参调用记录（任务级，随 loop 销毁）：key = 工具名 + 参数 JSON → 首次步数/成功次数/是否已提醒。
    // 模型拿同参数重新收集已拿过的数据（分页导出循环的病灶）时据此注入提醒，见 §10
    const dupCallLog = new Map<
      string,
      { firstStep: number; successCount: number; reminded: boolean }
    >()

    addMessage('system', t('engine.thinking', { step: stepCount + 1, total: MAX_AGENT_STEPS }))

    try {
      while (stepCount < MAX_AGENT_STEPS) {
        if (activeLoopId.value !== loopId) return

        if (Date.now() - startTime > TOTAL_TASK_TIMEOUT_MS) {
          const timeoutSec = Math.round(TOTAL_TASK_TIMEOUT_MS / 1000)
          addMessage('system', t('engine.taskTimeout', { sec: timeoutSec }))
          reportUserFacingError(t('engine.taskTimeoutReply', { sec: timeoutSec }))
          cleanup()
          return
        }

        let raw: string
        // 本次 AI 调用的起始时间：try/catch 两侧的耗时日志共用，必须声明在 try 之外
        // （定义在 try 块内时 catch 里不可见，会报 TS2304）
        const chatStart = Date.now()
        try {
          // 根据最后一条 assistant 消息的 action 决定 temperature：工具调用用 0.1（严格），闲聊/首轮用 1.0（宽松；
          // 上限 1.0——智谱等端点限制 [0,1]，传 1.2 会被 1210 错误直接拒绝）
          const lastAssistantMsg = [...messages].reverse().find((m) => m.role === 'assistant')
          // registry 部分动态生成（见 TOOL_ACTION_RE 注释），新增命令自动纳入
          const isToolCall = lastAssistantMsg && TOOL_ACTION_RE.test(lastAssistantMsg.content)
          console.log('[AI-debug] useAIEngine.chatWithHistoryStream start', {
            step: stepCount + 1,
            isToolCall,
            messagesCount: messages.length,
            totalChars: messages.reduce((n, m) => n + m.content.length, 0),
          })
          // 流式显示层：每次调用前重置 live 状态，原始增量经 formatter 节流解析（仅显示用，
          // 决策层仍消费下方返回的完整 raw，见 docs/streaming-output.md §4.1 安全边界）
          streamFormatter.reset()
          // 工具步输出提额（§12）：export sheets 要把已收集数据行写进输出，4096 装不下
          // 百行量级。maxTokensDegraded：旧端点不支持 16384 报 max_tokens 错后降回 4096
          // 并记标志（本任务后续步不再提额，避免每步双请求）
          const requestTokens = isToolCall && !maxTokensDegraded ? TOOL_STEP_MAX_TOKENS : 4096
          try {
            raw = await aiEngine.chatWithHistoryStream(
              messages,
              {
                temperature: isToolCall ? 0.1 : 1.0,
                maxTokens: requestTokens,
                signal: abortController?.signal,
              },
              (delta) => streamFormatter.push(delta)
            )
          } catch (tokenError) {
            const tokenErrMsg =
              tokenError instanceof Error ? tokenError.message : String(tokenError)
            if (requestTokens > 4096 && /max_tokens/i.test(tokenErrMsg)) {
              console.warn(
                '[AI Commander] 端点不支持 max_tokens>' + requestTokens + '，降级 4096 重试'
              )
              maxTokensDegraded = true
              streamFormatter.reset()
              raw = await aiEngine.chatWithHistoryStream(
                messages,
                {
                  temperature: isToolCall ? 0.1 : 1.0,
                  maxTokens: 4096,
                  signal: abortController?.signal,
                },
                (delta) => streamFormatter.push(delta)
              )
            } else {
              throw tokenError
            }
          }
          console.log('[AI-debug] useAIEngine.chatWithHistoryStream returned', {
            step: stepCount + 1,
            elapsedMs: Date.now() - chatStart,
            rawLen: raw?.length ?? 0,
          })
          // AI 响应已返回，再次检查是否被中途停止（网络请求发出后无法取消，但返回后可以中断处理）
          if (activeLoopId.value !== loopId) {
            // 用户已点停止：反馈消息由 stopAgentLoop 统一发出，这里静默退出防重复
            console.log('[AI Commander] Agent loop stopped during AI call, aborting')
            return
          }
          console.log('[AI Commander] Raw response:', raw?.slice(0, 500))
          console.log('[AI Commander] Raw response type:', typeof raw, 'length:', raw?.length)
        } catch (e: unknown) {
          console.log('[AI-debug] useAIEngine.chatWithHistoryStream THREW', {
            step: stepCount + 1,
            elapsedMs: Date.now() - chatStart,
            errorType: e instanceof Error ? e.constructor.name : typeof e,
            errorMessage: e instanceof Error ? e.message : String(e),
          })
          // 停止时可能抛出 AbortError 或其他中断异常，静默忽略
          if (activeLoopId.value !== loopId) {
            console.log('[AI Commander] Agent loop stopped during AI call (exception path)')
            return
          }
          // 流中失败：把已显示的部分回复转正落库，避免用户已读文本凭空消失（方案 §4.4）
          finalizePartialLive()
          const msg = e instanceof Error ? e.message : String(e)
          if (msg === 'NO_AI_BACKEND') {
            addMessage('system', t('engine.noBackend'))
            reportUserFacingError(t('engine.noBackendReply'))
          } else {
            addMessage('system', t('engine.serviceUnavailable'))
            reportUserFacingError(t('engine.serviceUnavailableReply'))
          }
          cleanup()
          return
        }

        if (!raw || raw.trim() === '') {
          console.error('[AI Commander] AI returned empty response!')
          addMessage('system', t('engine.emptyResponse'))
          reportUserFacingError(t('engine.emptyResponseReply'))
          cleanup()
          return
        }

        let json: AIResponse | null
        try {
          json = repairJSON(raw)
          console.log('[AI Commander] Parsed JSON action:', json?.action)
          console.log('[AI Commander] Parsed JSON args:', JSON.stringify(json?.args))
        } catch {
          json = null
          console.error('[AI Commander] repairJSON failed')
        }

        if (!json?.action) {
          const jsonMatch = raw.match(/\{[\s\S]*"action"[\s\S]*\}/)
          if (jsonMatch) {
            try {
              json = JSON.parse(jsonMatch[0]) as AIResponse
              console.log('[AI Commander] Fallback parsed JSON action:', json?.action)
            } catch {
              json = null
              console.error('[AI Commander] Fallback parse also failed')
            }
          }
        }

        // §15.7：截断救回的执行类动作拒绝执行——repairTruncation 补全括号后 args
        // 可能是被剪的残缺参数（如只剩半批数据行的 export_excel sheets），执行等于
        // 静默丢数据。置空 json 落入下方"解析失败"分支：其内部自带 truncated 判定、
        // 重试计数、终败兜底与 §13 分流重试文案。展示类终态（done/ask/chat）不执行
        // 外部动作、scan 只读，救回文本可放心用。
        if (
          json?.action &&
          isTruncated(raw) &&
          !['done', 'ask', 'chat', 'scan'].includes(json.action as string)
        ) {
          console.warn('[AI Commander] 截断救回的工具调用已拒绝执行（args 可能不完整），转截断重试')
          json = null
        }

        // 把 AI 的 thought 推给用户：放在解析后、下一步执行前，
        // 不论后续是正常执行 / 重试 / 解析失败都能看到上一轮的思考。
        const cleanThought = sanitizeThought(json?.thought || '')
        if (cleanThought) {
          addMessage('system', t('engine.thought', { text: cleanThought }))
        }
        // 思考已正式落库：清空任务块的实时思考行防重复；reply 气泡保留，
        // 等待 emitAIChat 的正式消息或终止路径的 finalizePartialLive 转正
        streamFormatter.clearThought()

        if (!json?.action) {
          jsonRetryCount++
          // 区分截断与格式问题：截断时用专门的精简重试提示，
          // 否则 AI 以为只是格式问题会原样重发大输出 → 再次截断 → 永远失败。
          const truncated = isTruncated(raw)
          if (jsonRetryCount >= 2) {
            // 解析终败：已显示的部分回复先转正，再发"没看懂"反馈
            finalizePartialLive()
            addMessage('system', t('engine.notUnderstood'))
            reportUserFacingError(
              truncated ? t('engine.notUnderstoodTruncatedReply') : t('engine.notUnderstoodReply')
            )
            console.error(
              '[AI Commander] AI failed to understand (truncated:',
              truncated,
              '):',
              raw
            )
            cleanup()
            return
          }
          console.warn(
            '[AI Commander] JSON parse failed, retry',
            jsonRetryCount,
            'truncated:',
            truncated
          )
          messages.push({ role: 'assistant', content: raw })
          messages.push({
            role: 'user',
            content: truncated
              ? raw.includes('export_')
                ? // 导出步被截断（§12/§13）：按数据来源分流——source 仅含当前页行（原则 28），
                  // 跨页任务转 source 会静默丢数据，必须引导精简后重发 sheets
                  '上一次输出过长被截断（超出 max_tokens），JSON 不完整。你正在导出数据，按数据来源分流处理：若数据全部来自当前页的表格——改用 export_excel 的 source 模式从页面 DOM 直取（数据不经过你的输出）；若是跨页收集的数据（source 只含当前页的行，禁止回翻页面取 source）——删掉冗余列、截短超长单元格后重发 sheets；仍装不下则只传表头 + 部分行，并在 message 里如实说明缺失数量。只输出一个合法 JSON 对象。'
                : '上一次输出过长被截断（超出 max_tokens），JSON 不完整。请精简输出：去掉 components 数组，用简短 markdown 概述结果即可（如"已列出 N 个标签，当前活跃：xxx"），不要在回复里复述完整数据，只输出一个合法 JSON 对象。'
              : '请重新输出，严格按照 JSON 格式，只输出 JSON 对象，不要有其他内容。',
          })
          continue
        }
        jsonRetryCount = 0

        if (json.action === 'done') {
          const replyBody = resolveAIReply(json, t('engine.done'))
          emitAIChat(replyBody, true)
          return
        }

        if (json.action === 'ask') {
          messages.push({ role: 'assistant', content: raw })
          conversationMessages.value = [...messages]
          activeLoopId.value = null
          emitAIChat(resolveAIReply(json, t('engine.needMoreInfo')), false)
          return
        }

        if (json.action === 'scan') {
          const scanResult = await scanCurrentPage((json.args?.scanFilter as string) || undefined)
          const scanStr = scanResult
            ? `页面扫描结果(${scanResult.totalCount || scanResult.count}元素): ${JSON.stringify(scanResult)}`
            : '扫描失败'
          messages.push({ role: 'assistant', content: raw })
          messages.push({ role: 'user', content: scanStr })
          foldStaleSnapshots(messages)
          addMessage('system', t('engine.rescanned'))
          continue
        }

        if (json.action === 'chat') {
          emitAIChat(resolveAIReply(json, ''), false)
          messages.push({ role: 'assistant', content: raw })
          conversationMessages.value = [...messages]
          activeLoopId.value = null
          return
        }

        // 处理 execute action（兼容旧格式）
        if (json.action === 'execute' && json.toolCall) {
          json.action = 'exec_tool'
        }

        // 提取工具名和参数：优先扁平格式，兼容旧 toolCall 格式
        let toolName: string
        let toolArgs: Record<string, unknown>
        const actionStr = json.action as string

        // 扁平格式：action 即命令 intent，白名单以 COMMANDS registry 为单一来源
        // （isAiCallableIntent，见 prompts.ts），新增命令登记 registry 即自动放行，
        // 不会再出现"提示词里有但 dispatch 误杀"的漏配（录屏 bug 的根因）。
        // 注意 navigate 在提示词里隐藏（AI_VISIBLE_COMMANDS）但此处放行。
        if (isAiCallableIntent(actionStr)) {
          toolName = actionStr
          toolArgs = (json.args as Record<string, unknown>) || {}
        } else if (actionStr === 'exec_tool' || actionStr === 'done' || actionStr === 'ask') {
          // 旧格式：使用 toolCall
          if (!json.toolCall) {
            messages.push({ role: 'assistant', content: raw })
            messages.push({
              role: 'user',
              content: `上一步缺少 toolCall 参数。请重新输出 JSON，例如 {"action":"exec_tool","toolCall":{"name":"tabs_create","args":{"url":"..."}}}`,
            })
            continue
          }
          toolName = json.toolCall.name
          toolArgs = json.toolCall.args || {}
        } else {
          // system 日志 + ai-chat 反馈对（对齐 noBackend/serviceUnavailable 分支惯例），
          // 只有 system 气泡时用户会以为"AI 没回复我"
          addMessage('system', t('engine.unknownAction'))
          reportUserFacingError(t('engine.unknownActionReply'))
          cleanup()
          return
        }

        if (toolName === 'chat') {
          // 老 toolCall 格式：args.reply 是 string
          const reply = toolArgs?.reply
          emitAIChat(typeof reply === 'string' ? reply : '', true)
          return
        }

        const thought = json.thought || ''
        stepCount++
        addMessage('system', t('engine.running', { step: stepCount, total: MAX_AGENT_STEPS }))

        let result: ExecutionResult
        // 特殊命令按覆盖表放宽步超时（录屏选择器、browser_wait_for 长等待，见表注释）；
        // 声明在 try 外：超时 catch 的 detail 需要引用实际阈值
        const stepTimeout = STEP_TIMEOUT_OVERRIDES[toolName] ?? STEP_TIMEOUT_MS
        try {
          // AI agent loop 的危险命令默认视为已确认（force:true）：agent loop 每步都有
          // system 摘要可见、可随时点停止按钮中断，等价于"渐进式确认"。
          // 否则每个危险命令都返回 NEEDS_CONFIRM 会终止循环，多步任务（如删多个空文件夹）无法连续执行。
          // 例外（AGENT_CONFIRM_REQUIRED）：不可逆且影响面大的命令（删历史记录、删书签文件夹）
          // 即使在 agent loop 也必须走人工确认——见下方 NEEDS_CONFIRM 分支的确认卡。
          const dangerous =
            !!getCommand(toolName)?.dangerous && !AGENT_CONFIRM_REQUIRED.has(toolName)
          result = await Promise.race([
            executeCommand(toolName, dangerous ? { ...toolArgs, force: true } : toolArgs),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('ACT_TIMEOUT')), stepTimeout)
            ),
          ])
        } catch {
          result = {
            success: false,
            code: 'ACT_TIMEOUT',
            message: t('engine.stepTimeout'),
            detail: { reason: '单步操作超过 ' + stepTimeout / 1000 + ' 秒' },
          }
        }

        // clientExec 命令（chrome.tabs.group/ungroup 在 MV3 SW 会静默挂起）：
        // SW 只准备分组数据返回 clientExec 标志，真正的 API 调用需在 side panel 执行。
        // 这里执行后用真实结果替换 SW 结果，让后续 formatStepSummary / AI 反馈 / 验证都基于真实执行结果。
        if ((result as Record<string, unknown>).clientExec) {
          result = await executeClientExec(result)
        }

        // NEEDS_CONFIRM 处理：AGENT_CONFIRM_REQUIRED 命中的命令（删历史/删书签文件夹）
        // 不注入 force，SW 返回 NEEDS_CONFIRM，弹确认卡让用户逐项勾选——
        // 确认后执行单步，agent loop 不再恢复（本轮结束）。
        if (result.success === false && result.code === 'NEEDS_CONFIRM') {
          const detail = (result.detail || {}) as Record<string, unknown>
          const confirmItems =
            (Array.isArray(detail.children)
              ? (detail.children as Array<{ title?: string; url?: string; id?: string | number }>)
              : []) || []
          const nodeId = detail.nodeId as string | undefined
          const title = detail.title as string | undefined
          cleanup()
          pendingConfirm.value = {
            title: (result.message as string) || t('engine.confirmTitleFallback'),
            description:
              detail.childCount != null
                ? t('engine.confirmFolderDesc', { count: detail.childCount, title: title || '' })
                : undefined,
            items: confirmItems.map((c) => {
              const numericId =
                typeof c.id === 'number'
                  ? c.id
                  : typeof c.id === 'string'
                    ? Number(c.id)
                    : undefined
              return {
                primary: c.title || c.url || '',
                secondary: c.url || '',
                // numericId 为 NaN 或 0 时，tabId 留 undefined → 不可单独勾选
                // （典型情况：history_remove 的 id 是 URL 字符串，转 Number 会是 NaN）
                tabId:
                  numericId !== undefined && Number.isFinite(numericId) && numericId > 0
                    ? numericId
                    : undefined,
                selected: true,
              }
            }),
            onConfirm: async (selectedTabIds: number[]) => {
              try {
                console.log(
                  '[AI Commander] Confirm called, toolName:',
                  toolName,
                  'nodeId:',
                  nodeId,
                  'json.args:',
                  JSON.stringify(json.args),
                  'selected:',
                  selectedTabIds
                )
                // 把用户勾选后的子集 ID 回传到 SW。
                // children 的 id 可能是 string（书签节点、history URL）或 number（tabId）；
                // 这里按 intent 类型归一化到对应字段，避免 SW 端做错类型转换。
                //   - bookmarks_remove_node: selectedIds (string)
                //   - history_remove: selectedUrls (string)
                //   - tabs_remove: selectedTabIds 顶层数组直接复用（已经是 number[]）
                const extraPayload: Record<string, unknown> = {}
                if (toolName === 'history_remove') {
                  extraPayload.selectedUrls = selectedTabIds.map((id) => String(id))
                } else if (toolName === 'bookmarks_remove_node') {
                  extraPayload.selectedIds = selectedTabIds
                } else if (toolName === 'tabs_remove') {
                  extraPayload.tabIds = selectedTabIds
                } else {
                  // 兜底：透传 selectedIds，让对应 SW 实现自行决定如何消费
                  extraPayload.selectedIds = selectedTabIds
                }
                const confirmResult = await executeCommand(toolName, {
                  ...(json.args ?? {}),
                  nodeId,
                  force: true,
                  ...extraPayload,
                })
                console.log('[AI Commander] Confirm result:', confirmResult)
                if (confirmResult.success !== false) {
                  renderExecutionResult(toolName, confirmResult)
                } else {
                  // 失败/异常分支补 ai-chat 反馈对（对齐 onCancel 的 canceled 惯例）：
                  // 只有 system 气泡时用户会以为"AI 没回复我"
                  addMessage('system', t('engine.confirmRetryFailed'))
                  reportUserFacingError(t('engine.confirmRetryFailedReply'))
                }
              } catch {
                addMessage('system', t('engine.confirmError'))
                reportUserFacingError(t('engine.confirmErrorReply'))
              }
              cleanup()
            },
            onCancel: () => {
              // 用 ai-chat 通道返回"已取消"，让 AI 看起来在主动回应用户意图；
              // system 通道虽然语义更准，但会让用户感觉"AI 没说话"，体验差。
              addMessage('ai-chat', wrapCatReply(t('engine.canceled')))
              cleanup()
            },
          }
          return
        }

        if (result.success === false && result.code) {
          consecutiveErrors++
        } else if (result.error) {
          consecutiveErrors++
        } else {
          consecutiveErrors = 0
        }

        updatePlanTracker(userText, json.plan, thought, toolName, result)

        if (json.predict && !result.error && !result.code) {
          const mismatch = verifyPredict(json.predict, result)
          if (mismatch) {
            messages.push({ role: 'system', content: mismatch })
          }
        }

        const errMsg = result.code ? `[${result.code}] ${result.message || ''}` : result.error
        if (errMsg) {
          addLesson(userText, toolName, errMsg)
        }

        messages.push({ role: 'assistant', content: raw })
        const sanitized = sanitizeResult(result, toolName)
        const resultContent = `执行结果(${toolName}): ${JSON.stringify(sanitized)}`
        console.log(
          '[AI Commander] Tool result:',
          toolName,
          'success:',
          result.success,
          'code:',
          result.code,
          'message:',
          result.message
        )
        messages.push({
          role: 'user',
          content: resultContent,
        })

        // 重复调用兜底（§10）：同参数调用此前已成功过 → 本次大概率是"重新确认/重新收集"
        // 已拿过的数据（分页导出循环病灶）。在结果之后注入一次性提醒：数据已在历史中，
        // 直接导出。提醒不阻断执行（确有必要的重读无害），每条去重键只提醒一次防膨胀。
        const dupKey = toolName + ':' + JSON.stringify(toolArgs)
        const dupEntry = dupCallLog.get(dupKey)
        if (
          dupEntry &&
          dupEntry.successCount > 0 &&
          !dupEntry.reminded &&
          !DUP_CALL_GUARD_EXEMPT.has(toolName)
        ) {
          dupEntry.reminded = true
          messages.push({
            role: 'system',
            content: `提示：第 ${dupEntry.firstStep} 步已用完全相同的参数成功执行过 ${toolName}，本次是重复执行。请先对账（原则 31）：若数量目标已达成——立即停止重复收集，对话历史中的数据是权威副本（原则 29），直接进入导出/汇总终态（export_excel 的 source 模式只能导出当前页表格，跨页收集的数据用 sheets 模式传入已收集的全部行）；若数量目标未达成且你正在新页面/新一批数据上工作——继续当前收集即可，本提示不适用。`,
          })
        }
        // 记录/更新同参调用条目（执行成功才计数，失败重试不触发提醒）
        const entry =
          dupCallLog.get(dupKey) ??
          ({ firstStep: stepCount, successCount: 0, reminded: false } as {
            firstStep: number
            successCount: number
            reminded: boolean
          })
        if (result.success !== false) entry.successCount++
        dupCallLog.set(dupKey, entry)
        // 维持"历史中至多一份整页 dump"不变式，防止请求体随步数线性膨胀
        foldStaleSnapshots(messages)

        // 「脚本无返回值」提示只对 content script 工具（browser_*，结果带 .result）有意义：
        // SW 侧命令（tabs_observe/history_search/chrome_api 等）的结果本就没有 .result 字段，
        // 不加守卫会让每一步都被塞一条"请补上 return 后重试"的幽灵提示——模型误以为上一步
        // 执行失败转而去重试（自然语言查历史反复重试的诱因之一）
        if (toolName.startsWith('browser_')) {
          if (result.result === undefined) {
            messages.push({
              role: 'system',
              content:
                '脚本返回 undefined，通常表示脚本里没有写 return。请补上明确的 return 后重试。',
            })
          } else if (result.result === null) {
            messages.push({
              role: 'system',
              content: '脚本返回 null，通常表示选择器未命中目标元素，或脚本主动返回了空值。',
            })
          }
        }

        // 操作成功的针对性验证。注意：条件不能用 result.triggered/result.result 门控书签分支——
        // 书签写操作返回 movedNode/createdNode/updatedNode/removedNode，既不返回 triggered 也不返回 result，
        // 旧条件 (result.triggered || result.result !== undefined) 会让书签验证永不触发，
        // AI 在多步任务中拿不到最新 id 列表 → 幻觉 id。故书签分支独立判定（仅看 !error && !code）。
        if (!result.error && !result.code) {
          if (
            toolName === 'tabs_move' ||
            toolName === 'tabs_group_by_domain' ||
            toolName === 'tabs_ungroup'
          ) {
            // 标签页移动/分组/取消分组后，验证新状态
            const verifyResult = await executeCommand('tabs_observe', { maxResults: 10 })
            const tabList = verifyResult.success
              ? (verifyResult as Record<string, unknown>).tabs
              : undefined
            if (Array.isArray(tabList)) {
              messages.push({
                role: 'system',
                content: `[验证] 标签页状态已更新，当前可见标签: ${tabList.length} 个`,
              })
            }
          } else if (
            toolName === 'bookmarks_move_node' ||
            toolName === 'bookmarks_create_node' ||
            toolName === 'bookmarks_remove_node' ||
            toolName === 'bookmarks_update_node'
          ) {
            // 书签写操作后，回灌实际节点数据（关键字段）让 AI 基于最新 id 继续，
            // 避免多步任务中 id 失效后 AI 幻觉出不存在的 id。
            // 扩展到 remove/update：删除/更新后同样需要回灌最新树，否则后续步骤会用到失效 id。
            const verifyResult = await executeCommand('bookmarks_observe_tree', { maxResults: 80 })
            const nodeList = verifyResult.success
              ? ((verifyResult as Record<string, unknown>).nodes as Array<Record<string, unknown>>)
              : undefined
            if (Array.isArray(nodeList)) {
              // 仅回灌关键字段，避免完整树过大撑爆上下文
              const compact = nodeList.map((n) => ({
                id: n.id,
                title: n.title,
                type: n.type,
                parentId: n.parentId,
                childCount: n.childCount,
              }))
              messages.push({
                role: 'system',
                content: `[验证] 书签操作完成，当前书签节点 ${nodeList.length} 个：${JSON.stringify(compact)}`,
              })
            }
          } else if (result.triggered || result.result !== undefined) {
            // 其他操作（DOM 脚本等），扫描页面状态
            const postScan = await scanCurrentPage()
            if (postScan?.elements?.length) {
              messages.push({
                role: 'system',
                content: `[自动验证] 操作后页面状态(${postScan.totalCount || postScan.count}元素): ${JSON.stringify(postScan)}`,
              })
            }
          }
        }

        if (
          (toolName === 'screenshot' || toolName === 'browser_take_screenshot') &&
          result.screenshot
        ) {
          lastScreenshot.value = result.screenshot as string
          if (typeof result.mode === 'string') {
            lastScreenshotMode.value = result.mode as string
          }
          // 截图任务下立即弹截图气泡（非"其他任务里误触发图表"）：
          // 这里 showScreenshot 自成一个 ai-chat 气泡，与后续 chat/done/ask 收尾气泡互不干扰。
          // emitAIChat 不再消费 lastScreenshot，所以截图数据只在这里出现一次。
          void showScreenshot(
            result.screenshot as string,
            undefined,
            (typeof result.mode === 'string' ? (result.mode as string) : undefined) as
              string | undefined
          )
        }

        const stepStatus = !result.error && !result.code ? '✓' : '❌'
        // thought 已在解析后立即输出（见上方「💭 AI 思考」气泡），这里只展示步骤摘要，避免一泡过长。
        addMessage('system', `[${stepCount}] ${stepStatus} ${formatStepSummary(result, toolName)}`)

        // 如果执行失败，用友好提示告知用户
        if (result.code || result.error) {
          const errorMsg = result.code
            ? t('engine.opFailed', { message: result.message || t('step.failedFallback') })
            : t('engine.opError', { error: result.error })
          addMessage('system', t('engine.stepProblem', { msg: errorMsg }))
        }

        // 历史超字符预算才压缩（§11：旧"消息数 >15 即截断"会删掉模型收集的数据行，
        // 分页收集→导出任务死循环的引擎级根因；预算门在 compressMessages 内部）
        compressMessages(messages)

        if (consecutiveErrors >= MAX_CONSECUTIVE_FAILURES) {
          addMessage('system', t('engine.consecutiveFailures', { count: consecutiveErrors }))
          reportUserFacingError(t('engine.consecutiveFailuresReply', { count: consecutiveErrors }))
          cleanup()
          return
        }

        addMessage('system', t('engine.thinking', { step: stepCount + 1, total: MAX_AGENT_STEPS }))
      }

      emitAIChat(t('engine.maxSteps', { count: MAX_AGENT_STEPS }), true)
    } catch {
      addMessage('system', t('engine.unexpected'))
      reportUserFacingError(t('engine.unexpectedReply'))
      cleanup()
    }
  }

  // ──── 命令处理 ────

  async function handleSlashCommand(text: string) {
    if (activeLoopId.value || pendingConfirm.value) cleanup()

    const result = matchSlashCommand(text)
    if (!result) {
      // 不是斜杠命令：交给自然语言路径（不会到这里）
      return
    }
    if ('error' in result) {
      // 不是合法斜杠命令：回落自然语言，让 AI 回答（斜杠指令不得拦截自然语言输入，
      // 如 "/etc/hosts 是什么"）。AI 不可用时 handleNaturalLanguage 自带可用性
      // 提示（含 /help 引导），信息不丢失
      await handleNaturalLanguage(text)
      return
    }

    const { intent, slots } = result
    const slotsAny = slots as Record<string, unknown>
    let resolvedIntent = intent

    if (resolvedIntent === 'show_help') {
      addMessage('ai-chat', wrapCatReply(formatHelp()))
      return
    }

    if (resolvedIntent === 'clear_chat') {
      // 用户要求「全清零反馈」：连同命令这条 user 消息一起删除、不回复，直接回到
      // 空记录状态（空态引导页）。clearMessages 的 barrier 会先等这条消息的
      // 在途落盘落定再清库 → put 先落地、随即被清掉，重启不复活
      // （见 docs/clear-chat-resurrection.md）
      await clearMessages()
      return
    }

    if (resolvedIntent === 'reset_context') {
      cleanup()
      addMessage('ai-chat', wrapCatReply(t('engine.resetDone')))
      return
    }

    const cmd = getCommand(resolvedIntent)
    if (!cmd) {
      // 已通过 matchSlashCommand 校验 intent 名，不会走到这里；但保留兜底
      addMessage('ai-chat', wrapCatReply(t('engine.unknownSlash')))
      return
    }

    if (cmd.dangerous) {
      // 危险命令预览需要最新 tab 状态，强制刷新缓存（避免 30s 缓存导致预览与实际状态不一致）
      contextCache.value = await getContext()
      // remove_bookmark 预览需要匹配书签列表（Context 不存书签详情），预取后传给 generateConfirmPreview
      let matchedBookmarks: chrome.bookmarks.BookmarkTreeNode[] | undefined
      if (resolvedIntent === 'remove_bookmark' && slotsAny.query) {
        matchedBookmarks = (await chrome.runtime.sendMessage({
          type: MSG_GET_BOOKMARKS,
          options: { query: slotsAny.query as string },
        })) as chrome.bookmarks.BookmarkTreeNode[]
      }
      // clear_cookies 预览需要域名下的 Cookie 列表（Cookie 无稳定 id，用数组下标做 UI id）。
      // 复用 cookies_observe 通道预取，结果存闭包供 onConfirm 反查下标 → Cookie 对象。
      let matchedCookies: chrome.cookies.Cookie[] | undefined
      if (resolvedIntent === 'clear_cookies') {
        const obs = (await chrome.runtime.sendMessage({
          type: MSG_EXECUTE,
          command: {
            intent: 'cookies_observe',
            payload: { domain: slotsAny.domain },
          },
        })) as ExecutionResult | undefined
        matchedCookies = obs?.success ? (obs.cookies as chrome.cookies.Cookie[]) : undefined
      }
      const preview = await generateConfirmPreview(
        resolvedIntent,
        slotsAny,
        contextCache.value,
        matchedBookmarks,
        matchedCookies
      )
      // 没有匹配到任何标签时，preview 为 null。
      // 用 ai-chat 通道返回，让结果进入消息气泡流；AI 看起来像"正常回复"，
      // 不会出现"AI 没反应"的错觉。
      if (!preview) {
        // 危险命令没有匹配项时，给出针对性提示。
        // ungroup_all: 当前没有分组
        // delete_history: 时间范围非法（buildSlots 校验未通过）
        // close_*: 关键词没匹配到
        let msg: string
        if (resolvedIntent === 'ungroup_all') {
          msg = t('engine.noGroups')
        } else if (resolvedIntent === 'delete_history') {
          msg = t('engine.invalidTimeRange')
        } else {
          const keyword = (slotsAny.query as string) || t('engine.currentCriteria')
          msg = t('engine.noTabMatch', { keyword })
        }
        addMessage('ai-chat', wrapCatReply(msg))
        return
      }
      pendingConfirm.value = {
        title: preview.title,
        description: preview.description,
        items: preview.items,
        onConfirm: async (selectedTabIds: number[]) => {
          try {
            // ungroup_all 的 checkbox 项里 tabId 字段实际是 groupId（confirm.ts 里用 tabId 字段复用）
            // 走 selectedGroupIds 字段传给 SW
            if (resolvedIntent === 'ungroup_all') {
              if (selectedTabIds.length > 0) {
                await dispatchToSW(resolvedIntent, {
                  ...slotsAny,
                  force: true,
                  selectedGroupIds: selectedTabIds,
                })
              } else {
                await dispatchToSW(resolvedIntent, { ...slotsAny, force: true })
              }
            } else if (resolvedIntent === 'remove_bookmark') {
              // 书签删除走 selectedIds（书签 id 是 string，SW removeBookmark 已做 number→string 兼容）
              if (selectedTabIds.length > 0) {
                await dispatchToSW(resolvedIntent, {
                  ...slotsAny,
                  force: true,
                  selectedIds: selectedTabIds,
                })
              } else {
                await dispatchToSW(resolvedIntent, { ...slotsAny, force: true })
              }
            } else if (resolvedIntent === 'clear_cookies') {
              // Cookie 无稳定 id，selectedTabIds 是预览列表的数组下标。
              // 用闭包 matchedCookies 把下标映射回 Cookie 对象，提取删除所需的最小字段集
              // {name, domain, path, secure} 传给 SW 的 selectedCookies。
              if (selectedTabIds.length > 0 && matchedCookies?.length) {
                const selectedCookies = selectedTabIds
                  .map((i) => matchedCookies?.[i])
                  .filter((c): c is chrome.cookies.Cookie => !!c)
                  .map((c) => ({
                    name: c.name,
                    domain: c.domain,
                    path: c.path,
                    secure: c.secure,
                  }))
                await dispatchToSW(resolvedIntent, {
                  ...slotsAny,
                  force: true,
                  selectedCookies,
                })
              } else {
                // 空选择兜底：按域名全删（与旧行为一致）
                await dispatchToSW(resolvedIntent, { ...slotsAny, force: true })
              }
            } else if (selectedTabIds.length > 0) {
              // 其他命令（close_* 等）走 tabIds
              await dispatchToSW(resolvedIntent, {
                ...slotsAny,
                force: true,
                tabIds: selectedTabIds,
              })
            } else {
              await dispatchToSW(resolvedIntent, { ...slotsAny, force: true })
            }
          } finally {
            // 不论成功失败都关闭确认卡，避免 SW 异常时弹窗卡住
            pendingConfirm.value = null
          }
        },
        onCancel: () => {
          // 用 ai-chat 通道返回"已取消"，让 AI 看起来在主动回应用户意图；
          // system 通道虽然语义更准，但会让用户感觉"AI 没说话"，体验差。
          addMessage('ai-chat', wrapCatReply(t('engine.canceled')))
          pendingConfirm.value = null // 关闭确认卡
        },
      }
    } else {
      const slashResult = await dispatchToSW(resolvedIntent, slotsAny)
      // 录屏启动没有其它反馈通道（executor 不再发 system，避免 agentLoop 场景与 AI 总结重复），
      // 斜杠场景按结果用 ai-chat 回馈：成功走猫语气提示，失败沿用 opFailed 包裹精确原因
      if (resolvedIntent === 'record_screen' && slashResult) {
        addMessage(
          'ai-chat',
          wrapCatReply(
            slashResult.success
              ? t('rec.startedReply')
              : t('engine.opFailed', { message: slashResult.message || t('step.failedFallback') })
          )
        )
      }
    }
  }

  async function handleNaturalLanguage(text: string) {
    const ai = await aiEngine.checkAvailability()
    if (!ai.available) {
      // 走 ai-chat 猫式气泡（对齐 reportUserFacingError 惯例）：给原因与 /help 引导，
      // 不再 dump 全量命令清单（/help 本身就是干这个的）。
      // 原因文案按引擎原因码取结构化词条（含手动下载步骤等多行 markdown）
      const reasonText = ai.reason
        ? t(AI_REASON_KEYS[ai.reason] || 'engine.reasonGeneric')
        : t('engine.notConfigured')
      addMessage('ai-chat', wrapCatReply(t('engine.aiUnavailable', { reason: reasonText })))
      return
    }

    if (activeLoopId.value || pendingConfirm.value) {
      cleanup() // 取消挂起的循环和确认对话框
    }

    await agentLoop(text)
  }

  async function handleSubmit(text: string) {
    const trimmedText = text.trim()
    if (!trimmedText) return

    if (trimmedText.startsWith('/')) {
      addMessage('user', trimmedText)
      try {
        await handleSlashCommand(trimmedText)
      } catch {
        addMessage('system', t('engine.submitSlashError'))
        reportUserFacingError(t('engine.submitSlashErrorReply'))
      }
    } else {
      addMessage('user', trimmedText)
      try {
        await handleNaturalLanguage(trimmedText)
      } catch {
        addMessage('system', t('engine.submitError'))
        reportUserFacingError(t('engine.submitErrorReply'))
      }
    }
  }

  // ──── 工具函数 ────

  /**
   * 执行一条命令（AI 工具调用与 UI 内部调用的统一出口）。
   *
   * @param intent 命令意图名（如 browser_snapshot）
   * @param slots 命令参数；AI 路径来自模型 json.args（不可信），UI 路径由代码构造
   * @param opts.trusted 可信调用标记：UI 内部调用（如 scanCurrentPage）传 true 保留
   *        noCacheRefresh 内部标记；缺省（AI 路径）发送前剥离该标记，防模型幻觉透传
   *        自我关闭 ref 缓存刷新（docs/perception-data-read.md §17）
   * @returns 命令执行结果；命令不存在/不可执行/通道断开时返回对应错误结构
   */
  async function executeCommand(
    intent: string,
    slots: Record<string, unknown>,
    opts?: { trusted?: boolean }
  ): Promise<ExecutionResult> {
    const cmd = getCommand(intent)
    if (!cmd) return { error: t('engine.unknownIntent', { intent }) }

    // 客户端命令（录制等）：本地处理
    if (cmd.clientIntent) {
      if (cmd.clientIntent === 'record_screen') return await recordingExecutor.start('screen')
      if (cmd.clientIntent === 'stop_recording') return await recordingExecutor.stop()
      return {
        success: false,
        code: 'UNKNOWN_CLIENT_INTENT',
        message: t('engine.unknownClientIntent', { intent: cmd.clientIntent }),
      }
    }

    if (cmd.swIntent === null) return { error: t('engine.notExecutable', { intent }) }

    try {
      let payload = slots
      if (cmd.requiresPrecompute) {
        // 用 spread 合并：precompute 的字段（如 tabIds）覆盖 slots 同名 key，
        // 但保留 slots 里的控制字段（如 force: true），否则 SW 端 DANGEROUS_INTENTS
        // 会再次拦截并返回 NEEDS_CONFIRM，导致确认弹窗后标签仍不关闭。
        payload = { ...slots, ...(await precompute(intent, slots)) }
      }
      // AI 输出边界剥离内部标记（§17）：noCacheRefresh 只允许 UI 可信调用携带，
      // 模型幻觉出该字段时在这里丢弃（副本上删，不污染调用方的 slots 对象）
      if (!opts?.trusted && 'noCacheRefresh' in payload) {
        payload = { ...payload }
        delete payload.noCacheRefresh
      }
      console.log(
        '[AI Commander] Sending command:',
        intent,
        '->',
        cmd.swIntent,
        'payload:',
        JSON.stringify(payload)
      )
      return (await chrome.runtime.sendMessage({
        type: MSG_EXECUTE,
        command: { intent: cmd.swIntent, payload },
      })) as ExecutionResult
    } catch (e: unknown) {
      const errorMessage = e instanceof Error ? e.message : String(e)
      console.error('[AI Commander] Command execution error:', intent, errorMessage)
      return {
        success: false,
        code: 'COM_DISCONNECTED',
        message: t('engine.commandFailed', { msg: errorMessage }),
        detail: { reason: errorMessage },
      }
    }
  }

  async function dispatchToSW(
    userIntent: string,
    slots: Record<string, unknown>
  ): Promise<ExecutionResult | null> {
    const cmd = getCommand(userIntent)
    if (!cmd) return null

    // 客户端命令：本地处理（与 executeCommand 共享同一路径）
    if (cmd.clientIntent) {
      return await executeCommand(userIntent, slots)
    }

    if (cmd.swIntent === null) return null

    let payload = slots
    if (cmd.requiresPrecompute) {
      // 每次执行前强制刷新 tabs 缓存，避免 30s TTL 导致用户操作后看不到最新状态
      contextCache.value = await getContext()
      // 用 spread 合并：precompute 的字段（如 tabIds）覆盖 slots 同名 key，
      // 但保留 slots 里的控制字段（如 force: true），否则 SW 端 DANGEROUS_INTENTS
      // 会再次拦截并返回 NEEDS_CONFIRM，导致确认弹窗后标签仍不关闭。
      payload = { ...slots, ...(await precompute(userIntent, slots)) }
    }

    let response: ExecutionResult
    try {
      response = (await chrome.runtime.sendMessage({
        type: MSG_EXECUTE,
        command: { intent: cmd.swIntent, payload },
      })) as ExecutionResult
    } catch (e: unknown) {
      addMessage('system', t('engine.swNoResponse'))
      reportUserFacingError(t('engine.swNoResponseReply'))
      return { success: false, code: 'SW_ERROR', message: String(e) }
    }
    await renderExecutionResult(userIntent, response, slots)
    return response
  }

  async function precompute(
    intent: string,
    slots: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    // 缓存由 dispatchToSW 入口强制刷新，这里直接读取最新值
    const { tabs = [] } = contextCache.value ?? {}
    const activeTab = tabs.find((t) => t.active)

    switch (intent) {
      case 'close_duplicate_tabs': {
        // 用户在确认卡勾选过 tabIds 时直接复用，尊重用户选择（不被重算覆盖）；
        // 否则按 url 过滤自动计算重复 tab。与 close_tabs_by_url 的 precompute 同构。
        const explicitTabIds = Array.isArray(slots.tabIds) ? (slots.tabIds as number[]) : []
        if (explicitTabIds.length > 0) {
          return { tabIds: explicitTabIds.filter((id) => typeof id === 'number') }
        }
        const seen = new Map<string, number>()
        const dupIds: number[] = []
        for (const t of tabs) {
          const url = (t.url || '').replace(/\/$/, '')
          if (slots.url && !url.includes(slots.url as string)) continue
          if (seen.has(url)) dupIds.push(t.id)
          else seen.set(url, t.id)
        }
        return { tabIds: dupIds }
      }

      // close_tabs_by_url：precompute 这里不做任何事，SW 端的 tabs_remove_by_url
      // 自己按 query/domain/url 字段模糊匹配 tabs。这里必须返回 slots 原样，
      // 让 force 等控制字段透传给 SW。
      case 'close_tabs_by_url':
        return slots

      // ungroup_all：把 tabs 按 groupId 分桶，SW 端只把用户勾选的那几个分组带过去
      case 'ungroup_all': {
        const selectedGroupIds = Array.isArray(slots.selectedGroupIds)
          ? (slots.selectedGroupIds as unknown[])
              .map((g) => Number(g))
              .filter((g) => Number.isFinite(g))
          : null
        const groupMap = new Map<number, number[]>()
        for (const t of tabs) {
          if (t.id === undefined) continue
          if (t.groupId === undefined || t.groupId === -1) continue
          if (selectedGroupIds && !selectedGroupIds.includes(t.groupId)) continue
          if (!groupMap.has(t.groupId)) groupMap.set(t.groupId, [])
          groupMap.get(t.groupId)!.push(t.id)
        }
        const result: Record<string, unknown> = { tabIds: [] }
        for (const [, ids] of groupMap) {
          ;(result.tabIds as number[]).push(...ids)
        }
        return result
      }

      case 'duplicate_tab': {
        if (!activeTab) return {}
        return {
          url: activeTab.url,
          active: true,
          index: (activeTab.index || 0) + 1,
        }
      }

      case 'sort_tabs': {
        const order = (slots.order as string) || 'domain'
        const sorted = [...tabs].sort((a, b) => {
          if (order === 'title') return (a.title || '').localeCompare(b.title || '')
          const dA = a.url ? new URL(a.url).hostname : ''
          const dB = b.url ? new URL(b.url).hostname : ''
          return dA.localeCompare(dB) || (a.index || 0) - (b.index || 0)
        })
        return { tabIds: sorted.map((t) => t.id), index: 0 }
      }

      case 'pin_tab':
      case 'unpin_tab': {
        // pin/unpin 固定为 true/false（不 toggle），幂等且语义明确。
        // 实时查当前 active tab，不依赖 context 缓存（避免 pinned 字段缺失或过期）。
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
        if (!active?.id) return {}
        return { tabId: active.id, pinned: intent === 'pin_tab' }
      }

      case 'remove_bookmark': {
        // 用户在确认卡勾选过书签时直接复用 selectedIds，尊重用户选择（不被重算覆盖）；
        // 否则按 query 取首个匹配回退。与 close_tabs_by_url 的 precompute 同构。
        const explicitIds = Array.isArray(slots.selectedIds) ? (slots.selectedIds as unknown[]) : []
        if (explicitIds.length > 0) {
          return { selectedIds: explicitIds }
        }
        if (!slots.query) return {}
        try {
          const results = (await chrome.runtime.sendMessage({
            type: MSG_GET_BOOKMARKS,
            options: { query: slots.query as string },
          })) as unknown[]
          const node = results?.[0] as { id: string } | undefined
          if (!node) return {}
          return { nodeId: node.id }
        } catch {
          return {}
        }
      }

      case 'enable_extension':
      case 'disable_extension':
      case 'uninstall_extension': {
        if (!slots.query) return {}
        try {
          const exts = await chrome.management.getAll()
          const q = (slots.query as string).toLowerCase()
          const match = exts.find((e) => e.id === slots.query || e.name.toLowerCase().includes(q))
          if (!match) return {}
          if (intent === 'enable_extension') return { id: match.id, enabled: true }
          if (intent === 'disable_extension') return { id: match.id, enabled: false }
          return { id: match.id }
        } catch {
          return {}
        }
      }

      default:
        return slots
    }
  }

  async function getContext(): Promise<Context> {
    try {
      contextCache.value = (await chrome.runtime.sendMessage({
        type: MSG_GET_CONTEXT,
        options: { mode: 'detailed' },
      })) as Context
    } catch (e: unknown) {
      console.warn('[AI管家] 获取上下文失败:', e)
      // 失败时保留旧缓存，避免一次性错误把全部功能打挂
      if (!contextCache.value) {
        contextCache.value = { tabs: [], pageStructure: undefined } as unknown as Context
      }
    }
    return contextCache.value!
  }

  async function scanCurrentPage(
    _filter?: string
  ): Promise<{ totalCount?: number; count?: number; elements?: unknown[] } | null> {
    // 使用新的 browser_snapshot 工具替代已移除的 PAGE_SCAN
    try {
      const result = await executeCommand(
        'browser_snapshot',
        {
          maxElements: 200,
          includeIframes: true,
          // UI 辅助采集不覆盖 content 侧 AI ref 缓存（docs/perception-data-read.md §16/§17）：
          // 否则 find 刚建立的 ref 缓存被小上限快照冲掉，后续 click 稳定 ELEMENT_NOT_FOUND
          noCacheRefresh: true,
        } as Record<string, unknown>,
        { trusted: true }
      )
      if (result.success && result.result) {
        const snap = result.result as {
          nodes?: Array<{ ref: string; role: string; name: string }>
          url?: string
          title?: string
        }
        // 元素列表不带 ref：本采集 noCacheRefresh 不刷新 AI ref 缓存，这里的 ref 编号
        // 与缓存不一致，输出只会诱导 AI 误点同号元素——交互 ref 只应来自 AI 主动的
        // browser_snapshot / browser_find 工具结果（§16 复审）
        const elements = snap?.nodes?.map((n, i) => ({
          index: i,
          tag: n.role || 'element',
          text: n.name || '',
        }))
        return {
          totalCount: snap?.nodes?.length || 0,
          count: snap?.nodes?.length || 0,
          elements,
        }
      }
    } catch {
      // snapshot 失败时静默处理
    }
    return null
  }

  // ──── 辅助函数 ────

  /**
   * 把执行结果格式化为简短描述文案（用于 agent loop 步骤摘要 & 渲染兜底）。
   * 所有文案走 t()，语言切换即时生效。
   * @param r - 执行结果对象
   * @param intent - 命令 intent（可选）；用于区分被多类命令共用的字段（如 removed）
   * @returns 简短描述字符串
   */
  function formatResultDescription(r: Record<string, unknown>, intent?: string): string {
    /**
     * 书签节点的展示类型：书签必有 url，文件夹必无（chrome.bookmarks 节点无 nodeType 字段）
     * @param n - 书签节点
     * @returns “书签”/“文件夹”的本地化名词
     */
    const nodeKind = (n: { url?: string }): string =>
      n.url ? t('step.bookmark') : t('step.folder')
    /**
     * 书签节点的展示名：优先 title，退回 url
     * @param n - 书签节点
     * @returns 节点名称字符串
     */
    const nodeName = (n: { title?: string; url?: string }): string => n.title || n.url || ''

    if (r.code === 'NEEDS_CONFIRM') return `⚠️ ${r.message}`
    if (r.code) return `[${r.code}] ${r.message || t('step.failedFallback')}`
    if (r.error)
      return t('step.fail', {
        error: typeof r.error === 'object' ? JSON.stringify(r.error) : String(r.error),
      })
    // DOM 脚本结果
    if (r.result !== undefined) {
      if (r.result === null) return t('step.scriptNull')
      const s = typeof r.result === 'string' ? r.result : JSON.stringify(r.result)
      return t('step.scriptResult', { text: s.slice(0, 100) })
    }
    // Bookmarks 专属字段优先判定（removedNode 仅书签删除返回，
    // 必须排在 tabs 的 removed 之前，否则书签删除会被误判成"关闭标签"）
    if (r.nodes)
      return t('step.observedBookmarks', { count: r.observed || (r.nodes as unknown[]).length })
    if (r.movedNode) {
      const n = r.movedNode as { title?: string; url?: string }
      return t('step.moved', { kind: nodeKind(n), name: nodeName(n) })
    }
    if (r.createdNode) {
      const n = r.createdNode as { title?: string; url?: string }
      return t('step.created', { kind: nodeKind(n), name: nodeName(n) })
    }
    if (r.existingNode) {
      const n = r.existingNode as { title?: string; url?: string }
      return t('step.reused', { kind: nodeKind(n), name: nodeName(n) })
    }
    if (r.updatedNode) {
      const n = r.updatedNode as { title?: string; url?: string }
      return t('step.updated', { kind: nodeKind(n), name: nodeName(n) })
    }
    if (r.openedNode) {
      const n = r.openedNode as { title?: string; url?: string }
      return t('step.opened', { name: nodeName(n) })
    }
    if (r.removedNode) {
      const n = r.removedNode as { title?: string; url?: string }
      return t('step.removed', { kind: nodeKind(n), name: nodeName(n) })
    }
    if (r.bookmark)
      return t('step.bookmarkAdded', { name: (r.bookmark as { title?: string }).title || '' })
    // Tabs
    if (r.tabs) return t('step.tabsListed', { count: r.observed || (r.tabs as unknown[]).length })
    if (r.tab && r.active !== undefined)
      return r.active
        ? t('step.tabSwitched', { name: (r.tab as { title?: string }).title || '' })
        : t('step.tabUpdated', { name: (r.tab as { title?: string }).title || '' })
    // updateTab 刷新分支返回 {tab, reloaded}，与创建结果同形（都带 tab）——必须先判
    // reloaded，否则「刷新标签」会被下面同形的创建分支渲染成「创建了标签」
    if (r.reloaded) return t('step.tabReloaded')
    if (r.tab)
      return t('step.tabCreated', {
        name: (r.tab as { title?: string }).title || (r.tab as { url?: string }).url || '',
      })
    if (r.moved !== undefined) {
      // 跨窗口移动（结果带 windowId）在摘要里点明目标窗口
      if (typeof r.windowId === 'number')
        return t('step.tabsMovedToWindow', { count: r.moved, windowId: r.windowId })
      return t('step.tabsMoved', { count: r.moved })
    }
    // tabs_group_move（clientExec 执行后）的分组整组移动摘要
    if (r.groupMoved)
      return t('step.groupMoved', {
        title: (r.groupMoved as { title?: string }).title || '',
      })
    // removed 字段被三类命令共用：cookies_remove（清除 Cookie，{removed, domain}）、
    // tabs_remove（关闭标签）、bookmarks_remove_node（删除书签/文件夹）。先按 domain
    // 识别 Cookie 清除，再按 intent 区分书签/标签；无 intent 时默认按"关闭标签"
    // 处理（向后兼容）。顺序不能倒：Cookie 结果没有 domain 判别会掉进"关闭标签"
    if (r.domain && r.removed !== undefined)
      return t('step.cookiesCleared', { domain: r.domain, count: r.removed })
    if (r.removed !== undefined) {
      if (intent === 'bookmarks_remove_node')
        return t('step.bookmarksRemoved', { count: r.removed })
      return t('step.tabsClosed', { count: r.removed })
    }
    if (r.groupedTabs !== undefined)
      return (
        t('step.groupsCreated', { count: r.groupedTabs }) +
        (r.failed ? t('step.failedCount', { count: r.failed }) : '')
      )
    if (r.groupId && !r.groupedTabs) return t('step.groupUpdated', { name: r.title || r.groupId })
    if (r.ungrouped !== undefined)
      return (
        t('step.groupsRemoved', { groups: r.ungrouped, tabs: r.tabsUngrouped || 0 }) +
        (r.failed ? t('step.failedCount', { count: r.failed }) : '')
      )
    if (r.groupsCleared !== undefined) return (r.message as string) || t('step.noGroupsPlain')
    if (r.groups) return t('step.groupsListed', { count: (r.groups as unknown[]).length })
    if (r.pinned !== undefined) return r.pinned ? t('step.tabPinned') : t('step.tabUnpinned')
    if (r.discarded !== undefined) return t('step.tabsDiscarded', { count: r.discarded })
    if (r.duplicated !== undefined) return t('step.tabDuplicated')
    // Windows
    if (r.windows) return t('step.windowsListed', { count: (r.windows as unknown[]).length })
    // windows_create 与 windows_update 都返回 {window}：按 intent 区分创建/更新
    if (r.window)
      return intent === 'windows_update' ? t('step.windowUpdated') : t('step.windowCreated')
    // History
    if (r.items) return t('step.historyFound', { count: r.found })
    if (r.deleted !== undefined && r.timeRange)
      return t('step.historyDeletedRange', { count: r.deleted, range: r.timeRange })
    if (r.deleted !== undefined) return t('step.recordsDeleted', { count: r.deleted })
    // Navigation
    if (r.navigated) return t('step.navigated', { url: r.navigated })
    if (r.dataUrl && !r.stopped && !r.pendingRecording) return t('step.screenshotCaptured')
    // 截图（screenshot intent 返回 screenshot 字段，非 dataUrl）
    if (r.screenshot && typeof r.screenshot === 'string') return t('step.screenshotCaptured')
    // Page
    if (r.zoomFactor !== undefined)
      return t('step.zoomed', { percent: Math.round((r.zoomFactor as number) * 100) })
    if (r.opened) return t('step.downloadsOpened')
    // Font
    if (r.fontSize !== undefined)
      return t('step.fontSize', { label: r.fontSizeLabel || `${r.fontSize}px` })
    if (r.font) return t('step.fontSet', { font: r.font })
    // Cookies
    if (r.cookies) {
      // observeCookies 返回 domain 或 url（按 url 过滤时），兼容两者
      const where = r.domain || r.url || ''
      return t('step.cookiesObserved', { count: r.found || 0, domain: where })
    }
    if (r.cookie) return t('step.cookieSet', { name: (r.cookie as { name?: string }).name || '' })
    // Downloads
    if (r.downloads) return t('step.downloadsFound', { count: r.found || 0 })
    if (r.downloadId !== undefined)
      return t('step.downloadStarted', { name: (r as { filename?: string }).filename || '' })
    // 页面导出（clientExec 执行后）：exportSaved = { format, filename, bytes }
    if (r.exportSaved) {
      const saved = r.exportSaved as { format: string; filename: string }
      return t('step.exportSaved', { format: saved.format, filename: saved.filename })
    }
    // Top Sites
    if (r.sites) return t('step.sitesShown', { count: r.found || 0 })
    // Extensions
    if (r.extensions) return t('step.extensionsListed', { count: r.found || 0 })
    if (r.id && r.enabled !== undefined)
      return r.enabled ? t('step.extEnabled') : t('step.extDisabled')
    if (r.id && (r as { uninstalled?: string }).uninstalled) return t('step.extUninstalled')
    // Permissions：站点权限（contentSettings，permissions 是数组）vs 扩展自身权限（permissions 是 {origins,permissions} 对象）
    if (r.permissions) {
      if (Array.isArray(r.permissions)) return t('step.permsObserved', { domain: r.domain })
      // 扩展自身权限：permissions 是 { origins, permissions } 对象
      const p = r.permissions as { origins?: unknown[]; permissions?: unknown[] }
      const cnt = (p.origins?.length || 0) + (p.permissions?.length || 0)
      return t('step.extPermsCount', { count: cnt })
    }
    if (r.setting && r.value) return t('step.permSet', { domain: r.domain, setting: r.setting })
    // Storage
    if (r.key && r.value !== undefined) {
      const area = r.area ? `(${r.area})` : ''
      return t('step.storageSet', {
        area,
        key: r.key,
        value: typeof r.value === 'object' ? JSON.stringify(r.value) : String(r.value),
      })
    }
    // getStorage 无 key 时返回整个区域全量（value 是对象，无 key）
    if (!r.key && r.value !== undefined && r.area) {
      const count =
        r.value && typeof r.value === 'object' ? Object.keys(r.value as object).length : 0
      return t('step.storageListed', { area: r.area, count })
    }
    if (r.key && r.area) return t('step.storageRemoved', { area: r.area, key: r.key })
    if (r.storageRemoved) return t('step.storageAreaRemoved', { name: r.storageRemoved })
    // Recording
    if (r.recording === 'screen') return t('step.recordingScreen')
    if (r.recording) return t('step.recordingStarted', { kind: r.recording })
    if (r.saved) return t('step.recordingSaved', { name: r.saved })
    if (r.stopped) {
      const size = r.size as number | undefined
      return size
        ? t('step.recordingStoppedSize', { size: (size / 1024 / 1024).toFixed(1) })
        : t('step.recordingStopped')
    }
    // Sessions
    if (r.restored) return t('step.tabRestored', { id: r.restored })
    // chrome_api::sessions.getRecentlyClosed 的最近关闭列表（sessions 字段，避免落进兜底裸 JSON）
    if (r.sessions)
      return t('step.sessionsListed', { count: r.found || (r.sessions as unknown[]).length })
    // Batch
    if (r.results && r.total !== undefined) return t('step.batchExecuted', { count: r.total })
    // 旧格式兼容（DOM 脚本 action）
    if (r.action === 'query')
      return t('step.queryAction', {
        count: r.count,
        target: r.value || r.selector || t('step.elementFallback'),
      })
    if (r.action === 'modify')
      return t('step.modifyAction', {
        count: r.changed,
        target: r.value || r.selector,
        property: r.property,
      })
    if (r.action === 'remove')
      return t('step.removeAction', { count: r.removed, target: r.value || r.selector })
    if (r.action === 'add')
      return t('step.addAction', { tag: r.tag, target: r.target || r.parentSelector || 'body' })
    if (r.action === 'style')
      return t('step.styleAction', { count: r.changed, target: r.value || r.selector })
    if (r.action === 'event') {
      // 事件类型词条缺失时（如新增事件类型尚未补词）回退展示原始类型名
      const ev = r.eventType as string
      const label = i18n.global.te(`step.event.${ev}`) ? t(`step.event.${ev}`) : ev
      return `${label} "${r.value || r.selector}"${r.eventValue ? ' -> ' + r.eventValue : ''}`
    }
    if (r.enabled) return t('step.extEnabledNamed', { name: r.enabled })
    if (r.disabled) return t('step.extDisabledNamed', { name: r.disabled })
    // 兜底改进：自带 message 的裸成功结果（如 delete_history 清空全部、顶层 EXEC_ERROR）
    // 直接展示 message，不再落到 JSON 兜底显示 '{"success":true,...}' 原始串
    if (typeof r.message === 'string' && r.message) return r.message
    return JSON.stringify(r).slice(0, 100)
  }

  /**
   * 把字符串 / MessageBody 规范化为 MessageBody
   * 字符串 → { markdown }；对象透传
   *
   * 第一版一次性切完：所有调用点必须传入 MessageBody 或 string，
   * addMessage 内部归一化，不存在"老 string 兼容入口"。
   */
  function normalizeBody(text: string | MessageBody): MessageBody {
    return typeof text === 'string' ? { markdown: text } : text
  }

  function addMessage(
    type: MessageLog['type'],
    text: string | MessageBody,
    image?: string,
    video?: string,
    recordingFile?: MessageLog['recordingFile']
  ): void {
    const body = normalizeBody(text)
    const msg: MessageLog = {
      type,
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      text: body,
      image,
      video,
      recordingFile,
      // 任务块元数据分组（docs/task-block-metadata-grouping.md §2）：agentLoop 进行中
      // 的 system 消息自动盖任务 ID，渲染层据此合并【本次任务】块，不再匹配文案前缀
      //（前缀匹配对非中文界面全部失配）。非 system 类型不盖章，维持独立气泡语义。
      loopId: type === 'system' ? (activeLoopId.value ?? undefined) : undefined,
    }
    messageLog.value.push(msg)
    void persistMessage(msg)
  }

  /**
   * 追加单条消息到 IndexedDB。
   * - 错误仅记录，不抛到 UI
   * - 失败时插一条 system 警告，让用户知道"消息没存上"
   */
  /**
   * 持久化执行层：落盘单条消息，失败时仅告警不抛出（永不 reject）。
   *
   * @param msg 待落盘消息
   */
  async function persistMessageTask(msg: MessageLog): Promise<void> {
    try {
      await messageStore.append(msg)
    } catch (e: unknown) {
      console.warn('[AI管家] 持久化消息失败:', e instanceof Error ? e.message : String(e))
      // 不在 catch 里直接 addMessage：fire-and-forget 时机不可控，会在后续消息
      // push 完成后再插入 system 警告 → 视觉上"乱序"（警告出现在 ai-chat 之后）。
      // 改为：把警告入队到下一轮微任务，确保它在当前同步代码段之后的下一帧执行，
      // 但仍然保持 push 顺序（先到先 push）—— 警告会紧跟最近的 system 步骤摘要后面，
      // 而不是插到 ai-chat 之后。
      const warnText = t('warn.persistFailed', {
        msg: (e instanceof Error ? e.message : String(e)) || t('warn.unknownError'),
      })
      queueMicrotask(() => addMessage('system', warnText))
    }
  }

  /** 落盘在途任务集合：clearMessages / deleteMessage 清库前必须等它们落定（见 docs/clear-chat-resurrection.md） */
  const pendingPersists = new Set<Promise<void>>()

  /**
   * 持久化注册层：登记在途落盘任务供清库 barrier 等待，落定后解除登记。
   *
   * @param msg 待落盘消息
   * @returns 落盘任务（内部已 try/catch 兜底，永不 reject）
   */
  function persistMessage(msg: MessageLog): Promise<void> {
    const task = persistMessageTask(msg)
    pendingPersists.add(task)
    void task.finally(() => pendingPersists.delete(task))
    return task
  }

  async function clearMessages(): Promise<void> {
    // barrier：等所有在途落盘任务落定后再清库，杜绝"put 事务创建晚于 clear 事务、
    // 在清库之后落地"导致的消息复活（IndexedDB 按事务创建顺序提交）
    await Promise.allSettled([...pendingPersists])
    // 先清 IndexedDB，成功后再清内存；避免磁盘残留导致下次启动数据"复活"
    if (isInitialized.value) {
      try {
        await messageStore.clear()
      } catch (e: unknown) {
        console.warn('[AI管家] 清空消息失败:', e instanceof Error ? e.message : String(e))
        addMessage(
          'system',
          t('warn.clearFailed', {
            msg: (e instanceof Error ? e.message : String(e)) || t('warn.unknownError'),
          })
        )
        return
      }
    }
    messageLog.value = []
  }

  async function deleteMessage(index: number): Promise<void> {
    if (index < 0 || index >= messageLog.value.length) return
    // 先找出要删的消息和对应 id
    let deleteCount = 0
    const removedIds: string[] = []
    for (let i = index; i < messageLog.value.length; i++) {
      const msg = messageLog.value[i]
      // 如果遇到用户消息，停止删除（不删除后续的用户消息）
      if (i > index && msg.type === 'user') {
        break
      }
      deleteCount++
      if (msg.id) removedIds.push(msg.id)
    }
    // barrier：等在途落盘任务落定再删库，同 clearMessages——刚 add 的消息若正被删除，
    // 其 put 事务可能晚于 delete 落地而复活
    await Promise.allSettled([...pendingPersists])
    // 先删 IndexedDB，成功后再 splice 内存；失败保留磁盘+内存一致
    if (isInitialized.value && removedIds.length > 0) {
      try {
        await messageStore.removeMany(removedIds)
      } catch (e: unknown) {
        console.warn('[AI管家] 删除消息失败:', e instanceof Error ? e.message : String(e))
        addMessage(
          'system',
          t('warn.deleteFailed', {
            msg: (e instanceof Error ? e.message : String(e)) || t('warn.unknownError'),
          })
        )
        return
      }
    }
    messageLog.value.splice(index, deleteCount)
  }

  function cleanup() {
    activeLoopId.value = null
    planTracker.value = null
    conversationMessages.value = null
    lessons.value = []
    lastScreenshot.value = null
    lastScreenshotMode.value = null
    pendingConfirm.value = null // 取消挂起的确认对话框
    streamFormatter.reset() // 循环终态：清空流式显示残留（转正/正式消息已在各收敛点处理）
    // 立即中断当前 AI 请求（用户点停止按钮时调用）
    if (abortController) {
      try {
        abortController.abort(new Error('USER_STOPPED'))
      } catch {
        // ignore
      }
      abortController = null
    }
  }

  /**
   * 用户点击停止按钮的统一入口：先补齐"用户输入 → AI 回复"的反馈对，再中断请求并清理状态。
   *
   * 背景：停止可能发生在三个时机（AI 请求中 / 响应已返回 / 工具执行中），此前反馈不一致——
   * 只发 system 日志气泡时用户会觉得"输入了但没有回答"（聊天里缺少 ai-chat 回复），
   * 响应已返回的路径还会重复发 system 消息。收敛到这里统一发一次：
   * - system 标记（保留步骤日志语义）+ ai-chat 猫式回复（对齐 reportUserFacingError 双气泡惯例）
   * - cleanup() 中断后 agentLoop 的所有退出路径静默 return，不会重复反馈
   *
   * @returns void；无进行中任务时直接返回（停止按钮兜底防误触）
   */
  function stopAgentLoop(): void {
    if (!activeLoopId.value) return
    // 流式中止：已显示的部分回复先转正落库（原样、不加猫式包装），再发停止反馈
    finalizePartialLive()
    addMessage('system', t('engine.stopped'))
    addMessage('ai-chat', {
      markdown: wrapCatReply(t('engine.stoppedReply')),
    })
    cleanup()
  }

  /**
   * 相邻同角色消息合并：部分对话 API 要求 user/assistant 交替，压缩后可能出现连续
   * user 消息（工具结果），合并为一条语义不变（与 buildHistoryFromLog 的重建惯例一致）。
   * @param msgs 待合并的消息序列
   * @returns 新数组（首条为浅拷贝对象，后续合并进前一条，不改动入参）
   */
  function mergeAdjacent(msgs: ChatMessage[]): ChatMessage[] {
    const out: ChatMessage[] = []
    for (const m of msgs) {
      const prev = out[out.length - 1]
      if (prev && prev.role === m.role) prev.content += '\n' + m.content
      else out.push({ ...m })
    }
    return out
  }

  /**
   * 历史消息超字符预算时的压缩（docs/agent-smarts-hardening.md §11）。
   *
   * 背景：旧实现"消息数 >15 即保最近 10 条"在 5-6 步后就把模型收集在历史里的
   * 数据行删掉——分页收集→导出类任务死循环的引擎级根因（模型按"禁止编造/
   * 数量对账"正确拒绝导出残缺数据，只能回翻重取，重取又被删）。现行两档策略：
   * ① 轻档：删过程消息（assistant 的 thought/action 原文、system 提醒），保留全部
   *    user 消息（原始指令 + 工具结果——模型收集数据的唯一载体）；
   * ② 重档：轻档后仍超预算（user 结果本身过大，如超长 find/evaluate 多次回灌）时
   *    退回硬截断保最近 10 条，兜底防请求体无限膨胀。
   * 两档都永久保留首条 system（系统提示词）与首条 user（原始任务指令）。
   *
   * @param messages agent loop 的对话消息数组（就地修改）
   */
  function compressMessages(messages: ChatMessage[]): void {
    const historyChars = (msgs: ChatMessage[]): number =>
      msgs.reduce((sum, m) => sum + (m.role === 'system' ? 0 : m.content.length), 0)
    if (historyChars(messages) <= HISTORY_CHAR_BUDGET) return

    const systemMsg = messages.find((m) => m.role === 'system')
    const firstUser = messages.find((m) => m.role === 'user')

    // 轻档：首条 system + 全部 user 消息（原始指令与工具结果都在 user 侧）。
    // 注意 mergeAdjacent 返回拷贝，排除 system 副本须按 role 而非引用比较
    const light = mergeAdjacent(messages.filter((m) => m === systemMsg || m.role === 'user'))
    if (historyChars(light) <= HISTORY_CHAR_BUDGET) {
      messages.length = 0
      if (systemMsg) messages.push(systemMsg)
      messages.push({
        role: 'system',
        content: '[已省略部分推理过程消息（thought/action 原文），工具结果全部保留]',
      })
      messages.push(...light.filter((m) => m.role !== 'system'))
      return
    }

    // 重档：user 结果本身超预算，硬截断保最近 10 条（原始指令若不在其中则补回）。
    // 补回指令与 recent 首条可能同为 user，须再过一次相邻合并（部分 API 要求交替）
    const recent = messages.slice(-10)
    messages.length = 0
    if (systemMsg) messages.push(systemMsg)
    messages.push({ role: 'system', content: '[已省略中间对话]' })
    const tail =
      firstUser && !recent.includes(firstUser)
        ? [firstUser, ...recent.filter((m) => m.role !== 'system')]
        : recent.filter((m) => m.role !== 'system')
    messages.push(...mergeAdjacent(tail))
  }

  function updatePlanTracker(
    userGoal: string,
    plan: string | undefined,
    thought: string,
    intent: string,
    result: ExecutionResult
  ) {
    if (!planTracker.value) {
      planTracker.value = {
        goal: userGoal,
        currentPlan: plan || '',
        steps: [],
      }
    }
    if (plan) planTracker.value.currentPlan = plan
    planTracker.value.steps.push({
      step: planTracker.value.steps.length + 1,
      thought,
      intent,
      result: JSON.stringify(result).slice(0, 200),
      status: result.error || result.code ? 'failed' : 'ok',
    })
    if (planTracker.value.steps.length > 20) {
      planTracker.value.steps.shift()
    }
  }

  function addLesson(userInput: string, intent: string, error: string) {
    const domain = contextCache.value?.activeTab?.url
      ? new URL(contextCache.value.activeTab.url).hostname
      : 'unknown'
    lessons.value.push({
      domain,
      userInput: userInput.slice(0, 60),
      intent,
      error: error.slice(0, 100),
      timestamp: Date.now(),
    })
    if (lessons.value.length > 10) {
      lessons.value.shift()
    }
  }

  function verifyPredict(predict: string, result: ExecutionResult): string | null {
    const lowerPredict = predict.toLowerCase()
    const lowerResult = JSON.stringify(result).toLowerCase()
    const keywords = lowerPredict.split(/[\s,，、]+/).filter((k) => k.length > 2)
    if (keywords.length === 0) return null
    const matched = keywords.some((k) => lowerResult.includes(k))
    if (!matched) {
      return `⚠ 预测不匹配。预测: "${predict}" | 实际: ${JSON.stringify(result)}。请重新评估。`
    }
    return null
  }

  /**
   * 操作类 browser_* 工具集合：content script 执行后会自动附带操作后的最新页面快照
   * （data.snapshot，对标 Playwright MCP），sanitize 时与 browser_snapshot 同级处理。
   */
  const POST_ACTION_SNAPSHOT_TOOLS = new Set([
    'browser_click',
    'browser_type',
    'browser_select_option',
    'browser_hover',
    'browser_press_key',
    'browser_scroll',
    'browser_check',
    'browser_uncheck',
    'browser_fill_form',
  ])

  function sanitizeResult(obj: unknown, toolName?: string): unknown {
    if (obj === null || obj === undefined) return obj
    if (typeof obj === 'string') {
      return obj.length > 500 ? obj.slice(0, 200) + `...[截断, 原长 ${obj.length} 字符]` : obj
    }
    if (typeof obj !== 'object') return obj

    // 数组截断阈值：回灌给 AI 的数组最多 30 项，超出则截断 + 记录提示。
    // 避免 history_search(100条)/bookmarks_observe_tree(500节点) 等大数组
    // 完整回灌撑爆 AI 上下文，导致输出被截断、JSON 解析失败（"我没有理解您的请求"）。
    // browser_snapshot 及操作类工具例外：AI 视图只回灌 nodesText 逐行文本（nodes 数组
    // 仅供程序消费），文本放宽到 8000 字符——通用 500→200 截断会把快照毁掉。
    // 操作类工具的 nodesText 嵌在 data.snapshot 里，replacer 按 key 名 'nodes' 任意深度剔除。
    const isSnapshot =
      toolName === 'browser_snapshot' ||
      (toolName !== undefined && POST_ACTION_SNAPSHOT_TOOLS.has(toolName))
    // browser_list_images 的 imagesText / browser_find 的 matches / read_region 的
    // text / console 日志与 network 清单是整段文本视图，与快照同级放宽
    //（通用 500→200 截断会毁掉逐行清单/查询结果/区域文本）
    const isLongText =
      isSnapshot ||
      toolName === 'browser_list_images' ||
      toolName === 'browser_find' ||
      toolName === 'browser_read_region' ||
      toolName === 'browser_console_messages' ||
      toolName === 'browser_network_requests'
    // 数组档位（§14）：快照 120；browser_evaluate 是数据提取工具，行数据紧凑且无
    // query/maxResults 可缩小范围，提到 100 防表格行被截后模型被迫切片补取；
    // 其余非快照工具维持 30（history/bookmarks 等单项字段长，靠参数缩小范围）
    const MAX_ARRAY = isSnapshot ? 120 : toolName === 'browser_evaluate' ? 100 : 30
    const MAX_STR = isLongText ? 8000 : toolName === 'browser_evaluate' ? 4000 : 500
    const truncatedArrays: Array<{ field: string; total: number }> = []
    const seen = new WeakSet()
    try {
      const str = JSON.stringify(obj, (key, val) => {
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) return '[Circular]'
          seen.add(val)
        }
        // 超长数组截断：保留前 MAX_ARRAY 项，记录字段名和原始长度供外层提示
        if (Array.isArray(val) && val.length > MAX_ARRAY) {
          truncatedArrays.push({ field: key || '(root)', total: val.length })
          return val.slice(0, MAX_ARRAY)
        }
        // browser_snapshot：AI 只阅读 nodesText 逐行文本，嵌套的 nodes 数组不回灌（省 token 且模型更好读）
        if (isSnapshot && key === 'nodes') {
          return undefined
        }
        // 截图 / 大体积 dataURL 不塞进文本上下文（会撑爆 token）。
        // 但要让 AI 知道结果存在：把这类字段替换成一个简短标记，AI 知道截图已经捕获、
        // 已存入 lastScreenshot，可继续基于"已知页面状态"推理；不要让 AI 以为结果是空的。
        if (/data[_]?url|screenshot/i.test(key)) {
          if (typeof val !== 'string' || val.length === 0) return undefined
          const isScreenshotTool =
            toolName === 'screenshot' || toolName === 'browser_take_screenshot'
          return isScreenshotTool
            ? `[screenshot: 截图已捕获 ${val.length} 字符（${toolName}），UI 已展示，请基于已有页面上下文继续推理]`
            : `[${key}: 已捕获 ${val.length} 字符的二进制数据，UI 已展示]`
        }
        if (typeof val === 'string' && val.length > MAX_STR) {
          return val.slice(0, MAX_STR) + `...[截断, 原长 ${val.length} 字符]`
        }
        return val
      })
      const parsed = JSON.parse(str)
      // 有截断时在结果顶层加提示，让 AI 知道数据不全、需缩小查询范围取完整数据
      if (truncatedArrays.length > 0 && parsed && typeof parsed === 'object') {
        ;(parsed as Record<string, unknown>)._resultTruncated = truncatedArrays.map(
          (t) =>
            `${t.field}: 共${t.total}项，已截断为前${MAX_ARRAY}项。如需完整数据请缩小查询范围（加 query/domain 过滤或减小 maxResults）`
        )
      }
      return parsed
    } catch {
      return { _error: 'serialization failed', _keys: Object.keys(obj as object) }
    }
  }

  /**
   * 页面导出的 side panel 侧执行：转换库动态加载生成 Blob → chrome.downloads 落盘。
   * 转换（buildX）与落盘（downloadBlob）分开捕获：前者 EXPORT_GENERATE_FAILED、
   * 后者 DOWNLOAD_FAILED，错误码准确（docs/page-export-pdf-office.md §5）。
   * @param clientExec - SW 返回的 clientExec 标志（'export_pdf' 等，调用方已按前缀过滤）
   * @param r - SW 返回的载荷（dataUrl / sheets / markdown / slides、title、filename、message）
   * @returns 成功返回 { success:true, exportSaved:{format, filename, bytes}, message }
   *   （不含 dataUrl 等大字段，不进步骤摘要与模型上下文）；失败返回结构化错误
   */
  async function runExportClient(
    clientExec: string,
    r: Record<string, unknown>
  ): Promise<ExecutionResult> {
    // 各格式的展示名（i18n 文案与步骤摘要共用）；未知类型原样显示（防御路径）
    const formatLabel: Record<string, string> = {
      export_pdf: 'PDF',
      export_excel: 'Excel',
      export_word: 'Word',
      export_ppt: 'PPT',
    }
    const format = formatLabel[clientExec] ?? clientExec
    // 文件名：AI 给的名字清洗后采用，缺省按格式给默认名；扩展名按格式补齐
    const rawName = typeof r.filename === 'string' ? r.filename : undefined
    try {
      let blob: Blob
      let filename: string
      let truncationNote: string | undefined
      /** source 直取的提取摘要（仅 export_excel 直取模式有值） */
      let extractionNote: string | undefined
      switch (clientExec) {
        case 'export_pdf': {
          const { buildPdf } = await import('../exporters/exportPdf')
          blob = (await buildPdf(r.dataUrl as string)).blob
          filename = `${sanitizeExportFilename(rawName, defaultExportName('页面PDF'))}.pdf`
          // 整页超 12 屏的截断提示（截图链路透传，content script 文案为既有中文约定）
          truncationNote = typeof r.message === 'string' ? r.message : undefined
          break
        }
        case 'export_excel': {
          const { buildExcel } = await import('../exporters/exportExcel')
          blob = (await buildExcel(r.sheets as ExportSheet[])).blob
          filename = `${sanitizeExportFilename(rawName, defaultExportName('页面数据'))}.xlsx`
          // source 直取模式时 SW 带回的提取摘要（行列数/表头/截断说明），
          // 对齐 PDF truncationNote 的做法拼进成功消息，让 AI 与用户知道数据来源
          extractionNote = typeof r.message === 'string' ? r.message : undefined
          break
        }
        case 'export_word': {
          const { buildWord } = await import('../exporters/exportWord')
          blob = (await buildWord(r.markdown as string, r.title as string | undefined)).blob
          filename = `${sanitizeExportFilename(rawName, defaultExportName('页面文档'))}.docx`
          break
        }
        case 'export_ppt': {
          const { buildPpt } = await import('../exporters/exportPpt')
          blob = (
            await buildPpt(
              r.title as string | undefined,
              r.slides as ExportSlide[],
              r.template as string | undefined
            )
          ).blob
          filename = `${sanitizeExportFilename(rawName, defaultExportName('页面演示'))}.pptx`
          break
        }
        default:
          throw new Error(`unknown clientExec: ${clientExec}`)
      }

      try {
        await downloadBlob(blob, filename)
      } catch (e: unknown) {
        const reason = e instanceof Error ? e.message : String(e)
        console.warn('[clientExec] 导出下载失败:', clientExec, reason)
        return {
          success: false,
          code: 'DOWNLOAD_FAILED',
          message: t('engine.exportFailed', { format, reason }),
        }
      }

      const message =
        clientExec === 'export_pdf'
          ? t('engine.exportPdfDone', { filename, size: formatBytes(blob.size) }) +
            (truncationNote ? `（${truncationNote}）` : '')
          : t('engine.exportFileDone', { format, filename, size: formatBytes(blob.size) }) +
            (extractionNote ? `（${extractionNote}）` : '')
      return {
        success: true,
        exportSaved: { format, filename, bytes: blob.size },
        message,
      }
    } catch (e: unknown) {
      const reason = e instanceof Error ? e.message : String(e)
      console.warn('[clientExec] 导出生成失败:', clientExec, reason)
      return {
        success: false,
        code: 'EXPORT_GENERATE_FAILED',
        message: t('engine.exportFailed', { format, reason }),
      }
    }
  }

  /**
   * 执行 clientExec 命令（chrome.tabs.group/ungroup 在 MV3 SW 上下文会静默挂起，
   * 需在 side panel 用户激活上下文执行）。
   * SW 把分组数据准备好后返回 clientExec 标志 + groups，这里真正调用 Chrome API，
   * 返回带 cleared/created/ungrouped 等字段的结果，让 formatResultDescription / AI 反馈能准确描述。
   * 被 agentLoop（每步执行后替换 result）和 renderExecutionResult（斜杠命令路径）共用。
   * @param result - SW 返回的带 clientExec 标志的结果
   * @returns 执行后的真实结果（无 clientExec 时原样返回）
   */
  async function executeClientExec(result: ExecutionResult): Promise<ExecutionResult> {
    const r = result as Record<string, unknown>
    if (!r.clientExec) return result

    // ──── 页面导出（export_pdf / export_excel / export_word / export_ppt）────
    // SW 只做预检/校验/截图采集；转换库（jspdf/exceljs/docx/pptxgenjs）在此动态加载
    // 生成文件并经 chrome.downloads 落盘（docs/page-export-pdf-office.md §2.1）。
    // 返回结果不含 dataUrl 等大字段，避免进入步骤摘要与模型上下文。
    const clientExec = r.clientExec as string
    if (clientExec.startsWith('export_')) {
      return await runExportClient(clientExec, r)
    }

    // 取消分组：把每个分组内的 tabIds 调 chrome.tabs.ungroup 移出分组
    if (r.clientExec === 'tabs_ungroup_all') {
      if (!Array.isArray(r.groups)) return result
      const groups = r.groups as Array<{ groupId: number; tabIds: number[] }>
      let cleared = 0
      let tabsUngrouped = 0
      const failed: Array<{ groupId: number; reason: string }> = []
      for (const g of groups) {
        try {
          const validIds: number[] = []
          for (const id of g.tabIds) {
            try {
              await chrome.tabs.get(id)
              validIds.push(id)
            } catch {
              // tab 已不存在
            }
          }
          if (validIds.length === 0) {
            failed.push({ groupId: g.groupId, reason: '组内 tab 都不存在' })
            continue
          }
          await chrome.tabs.ungroup(validIds)
          cleared++
          tabsUngrouped += validIds.length
        } catch (e: unknown) {
          const reason = e instanceof Error ? e.message : String(e)
          console.warn('[clientExec] ungroup 失败:', g.groupId, 'err=', reason)
          failed.push({ groupId: g.groupId, reason })
        }
      }
      return {
        success: cleared > 0,
        ungrouped: cleared,
        tabsUngrouped,
        failed: failed.length,
        message:
          cleared > 0
            ? t('step.groupsRemoved', { groups: cleared, tabs: tabsUngrouped }) +
              (failed.length > 0 ? t('step.failedCount', { count: failed.length }) : '')
            : failed.length > 0
              ? t('engine.ungroupFailedAll', {
                  list: failed.map((f) => f.reason).join('; '),
                })
              : t('step.noGroupsPlain'),
      }
    }

    // 整组移动分组：调 chrome.tabGroups.move 把分组（含全部标签）移到目标窗口
    // 或窗口内目标位置，分组与组内顺序保持不变
    if (r.clientExec === 'tabs_group_move') {
      if (!Array.isArray(r.groups)) return result
      const groups = r.groups as Array<{
        groupId: number
        index: number
        windowId?: number
        title: string
      }>
      const g = groups[0]
      if (!g) return result
      try {
        const moveProps: chrome.tabGroups.MoveProperties = { index: g.index }
        if (g.windowId !== undefined) moveProps.windowId = g.windowId
        await chrome.tabGroups.move(g.groupId, moveProps)
        return {
          success: true,
          groupMoved: { title: g.title, windowId: g.windowId },
          message: t('step.groupMoved', { title: g.title || String(g.groupId) }),
        }
      } catch (e: unknown) {
        const reason = e instanceof Error ? e.message : String(e)
        console.warn('[clientExec] 移动分组失败:', g.groupId, 'err=', reason)
        return {
          success: false,
          message: t('engine.groupMoveFailed', { list: reason }),
        }
      }
    }

    // 按域名分组：调 chrome.tabs.group 创建分组，再 chrome.tabGroups.update 设标题
    if (r.clientExec === 'tabs_group_by_domain') {
      if (!Array.isArray(r.groups)) return result
      const groups = r.groups as Array<{ title: string; tabIds: number[]; windowId: number }>
      let created = 0
      const failed: Array<{ title: string; reason: string }> = []
      for (const g of groups) {
        try {
          const validIds: number[] = []
          for (const id of g.tabIds) {
            try {
              await chrome.tabs.get(id)
              validIds.push(id)
            } catch {
              // tab 已不存在
            }
          }
          if (validIds.length < 2) {
            failed.push({ title: g.title, reason: t('engine.tooFewTabs') })
            continue
          }
          const resultGroupId = await chrome.tabs.group({
            tabIds: validIds,
            createProperties: { windowId: g.windowId },
          })
          try {
            await chrome.tabGroups.update(resultGroupId, { title: g.title })
          } catch (e) {
            console.warn('[clientExec] 设置分组标题失败:', g.title, e)
          }
          created++
        } catch (e: unknown) {
          const reason = e instanceof Error ? e.message : String(e)
          console.warn('[clientExec] 创建分组失败:', g.title, 'err=', reason)
          failed.push({ title: g.title, reason })
        }
      }
      return {
        success: created > 0,
        groupedTabs: created,
        failed: failed.length,
        message:
          created > 0
            ? t('step.groupsCreated', { count: created }) +
              (failed.length > 0
                ? t('engine.groupPartialFail', {
                    count: failed.length,
                    list: failed.map((f) => `${f.title}(${f.reason})`).join(', '),
                  })
                : '')
            : failed.length > 0
              ? t('engine.groupFailedAll', {
                  list: failed.map((f) => `${f.title}(${f.reason})`).join('; '),
                })
              : t('engine.noTabsToGroup'),
      }
    }

    return result
  }

  /**
   * Agent loop 步骤日志摘要（紧凑格式）
   */
  function formatStepSummary(result: ExecutionResult, toolName: string): string {
    return formatResultDescription(result as Record<string, unknown>, toolName)
  }

  function formatHelp(): string {
    // markdown 表格：命令 / 别名 / 参数 / 说明
    // - 表格里的 `|` 必须转义为 `\|`（词条里的 {'|'} 会被 vue-i18n 解析回字面量 |）
    // - aliases 拼接多个别名，便于一眼看到
    const lines: string[] = [
      t('slash.header'),
      '',
      `| ${t('slash.colCommand')} | ${t('slash.colAlias')} | ${t('slash.colArg')} | ${t('slash.colDesc')} |`,
      '| --- | --- | --- | --- |',
    ]
    for (const c of SLASH_COMMANDS) {
      const cmd = `/${c.slash}`
      const aliases =
        c.aliases && c.aliases.length > 0 ? c.aliases.map((a) => `/${a}`).join(', ') : '-'
      // hasArg 命令在词条表里必有 ph；desc/ph 缺失时由 fallbackLocale（en）兜底
      const arg = c.hasArg ? `<${t(`slash.${c.intent}.ph`)}>` : '-'
      const desc = t(`slash.${c.intent}.desc`).replace(/\|/g, '\\|').replace(/\n/g, ' ')
      lines.push(`| \`${cmd}\` | ${aliases} | \`${arg}\` | ${desc} |`)
    }
    return lines.join('\n')
  }

  async function renderExecutionResult(
    intent: string,
    response: unknown,
    slots?: Record<string, unknown>
  ) {
    // 预留给后续 markdown factory 按命令参数定制文案
    void slots
    const result = response as ExecutionResult
    if (result.success === false && result.code) {
      // 失败提示：用 ai-chat 通道，让用户感觉 AI 在主动回应，
      // 而不是冷冰冰的系统消息
      addMessage(
        'ai-chat',
        wrapCatReply(
          t('engine.failWithMessage', {
            message: result.message || t('engine.failGeneric'),
            hint: result.suggestion
              ? ' ' + t('engine.opSuggestion', { text: result.suggestion })
              : '',
          })
        )
      )
      return
    }
    if (result.error) {
      addMessage('ai-chat', wrapCatReply(t('engine.failGeneric')))
      return
    }

    const r = result as Record<string, unknown>

    // 客户端执行路径：chrome.tabs.group/ungroup 在 MV3 SW 上下文会被静默挂起
    // （SW 不是用户激活的上下文）。SW 把分组数据准备好后返回 clientExec 标志，
    // 我们在 side panel（用户激活上下文）里直接调 API（逻辑抽到 executeClientExec，与 agentLoop 共用）。
    if (r.clientExec) {
      const execResult = await executeClientExec(result)
      addMessage(
        'ai-chat',
        wrapCatReply((execResult as { message?: string }).message || t('engine.done'))
      )
      return
    }

    // 截图：显示图片并自动复制到剪贴板
    if (r.screenshot && typeof r.screenshot === 'string') {
      // 整页截图超长截断等提示信息（content script 返回的 message）
      if (r.message && typeof r.message === 'string') {
        addMessage('system', r.message)
      }
      showScreenshot(r.screenshot, r.tabTitle as string | undefined, r.mode as string | undefined)
      return
    }
    // 录制停止请求已发出，文件由 recordingExecutor 直接渲染下载卡
    if (r.stopped) {
      return
    }
    // 截图摘要（agent loop 步骤中显示）
    else if (r.dataUrl) {
      // 已在 agent loop 中通过 lastScreenshot + emitAIChat 处理，此处仅作兜底摘要
    }

    // 先按用户 intent 处理所有 tabs_update 语义，不能仅凭返回的 tab 字段猜成“创建”。
    if (intent === 'pin_tab') {
      addMessage('ai-chat', { markdown: wrapCatReply(t('intent.pinned')) })
      return
    }
    if (intent === 'unpin_tab') {
      addMessage('ai-chat', { markdown: wrapCatReply(t('intent.unpinned')) })
      return
    }
    if (intent === 'duplicate_tab') {
      const title = (r.tab as { title?: string } | undefined)?.title
      const url = (r.tab as { url?: string } | undefined)?.url
      const label = title || url
      addMessage('ai-chat', {
        markdown: wrapCatReply(
          label ? t('intent.tabDuplicated', { label }) : t('intent.tabDuplicatedPlain')
        ),
      })
      return
    }
    if (intent === 'tabs_create') {
      const title = (r.tab as { title?: string } | undefined)?.title
      const url = (r.tab as { url?: string } | undefined)?.url
      const label = title || url
      addMessage('ai-chat', {
        markdown: wrapCatReply(
          label ? t('intent.tabCreated', { label }) : t('intent.tabCreatedPlain')
        ),
      })
      return
    }
    if (intent === 'add_bookmark') {
      const bm = r.bookmark as { title?: string; url?: string } | undefined
      const label = bm?.title || bm?.url
      addMessage('ai-chat', {
        markdown: wrapCatReply(
          label ? t('intent.bookmarkAdded', { label }) : t('intent.bookmarkAddedPlain')
        ),
      })
      return
    }
    if (intent === 'remove_bookmark') {
      const node = r.removedNode as { title?: string; url?: string } | undefined
      const label = node?.title || node?.url
      const removed = typeof r.removed === 'number' ? r.removed : 1
      // 文件夹判定：无 url 即文件夹（chrome.bookmarks.get 返回的节点可能不含 children 字段）
      const isFolder = node && !node.url
      addMessage('ai-chat', {
        markdown: wrapCatReply(
          label && isFolder && removed > 1
            ? t('intent.folderDeleted', { label, count: removed })
            : label
              ? t('intent.bookmarkDeleted', { label })
              : t('intent.bookmarksDeleted', { count: removed })
        ),
      })
      return
    }
    if (intent === 'delete_history') {
      // /clear-history：基于 slots.timeRange 生成文案，不依赖不可靠的 r.deleted
      // （deleteAll/deleteRange 返回 void，无法精确计数；仅 query/selectedUrls 场景有 deleted）
      const timeRange = (slots?.timeRange as string) || 'all'
      const rangeKey = `intent.historyRange.${timeRange}`
      // 未知时间范围词条缺失时回退展示原始值
      const label = i18n.global.te(rangeKey) ? t(rangeKey) : timeRange
      const deleted = typeof r.deleted === 'number' ? r.deleted : null
      addMessage('ai-chat', {
        markdown: wrapCatReply(
          deleted != null
            ? t('intent.historyDeleted', { range: label, count: deleted })
            : t('intent.historyDeletedAll', { range: label })
        ),
      })
      return
    }
    if (intent === 'clear_cookies') {
      // SW removeCookies 返回 { success, removed, domain }；removed 是真实删除条数
      const domain = r.domain as string | undefined
      const removed = typeof r.removed === 'number' ? r.removed : 0
      addMessage('ai-chat', {
        markdown: wrapCatReply(
          domain
            ? t('intent.cookiesCleared', { domain, count: removed })
            : t('intent.cookiesClearedAll', { count: removed })
        ),
      })
      return
    }
    if (
      intent === 'page_theme_set' ||
      intent === 'page_theme_dark' ||
      intent === 'page_theme_light'
    ) {
      // 结果的 mode 由 SW 回传（page_theme_set）；/dark、/light 斜杠映射也汇入本分支
      const mode = r.mode as string | undefined
      addMessage('ai-chat', {
        markdown: wrapCatReply(
          t(mode === 'light' ? 'intent.pageThemeRestored' : 'intent.pageThemeDark')
        ),
      })
      return
    }

    // 走 markdown-factory 优先；未注册的 intent 走 fallback（纯 markdown 兜底）
    const body = buildMarkdownBody(intent, result)
    addMessage(
      'ai-chat',
      body ?? {
        markdown: wrapCatReply(formatResultDescription(r, intent) || t('engine.done')),
      }
    )
  }

  // ──── 录制执行器（由独立模块管理，避免本文件状态膨胀） ────
  // 所有录制逻辑（状态机、资源管理、cleanup）都在 recordingExecutor 内部完成
  // 此处仅作为依赖注入入口
  /**
   * 在 system 错误气泡之外，再补一个 ai-chat 友好反馈。
   *
   * 为什么需要：system 气泡字号小、视觉上像日志。AI 错误/超时/服务不可用时如果只
   * 有 system 气泡，用户会以为"AI 没回复我"。再补一个 ai-chat（cat 语气）让用户
   * 明确感知到这是 AI 在说话、且告知出了什么问题。
   *
   * 调用方已经在 addMessage('system', ...) 后调用本函数，避免重复文案。
   *
   * @param friendlyReply 给用户看的友好解释（与 system 文案不同角度，cat 语气）
   */
  function reportUserFacingError(friendlyReply: string): void {
    addMessage('ai-chat', { markdown: wrapCatReply(friendlyReply) })
  }

  const recordingExecutor = createRecordingExecutor({
    addSystemMessage: (text) => addMessage('system', text),
    addAIChat: (text, recordingFile) => {
      if (recordingFile) {
        addMessage('ai-chat', { markdown: '' }, undefined, undefined, recordingFile)
      } else if (text) {
        addMessage('ai-chat', text)
      }
    },
    addErrorMessage: (text) => addMessage('system', text),
  })

  // 重要：sidepanel 卸载/HMR 时强制清理所有录制资源，避免僵尸 stream 占用视频通道
  onScopeDispose(() => {
    console.log('[useAIEngine] onScopeDispose → recordingExecutor.dispose')
    recordingExecutor.dispose()
  })

  /** 截图模式 → 词条 key（未知模式走无模式前缀文案，与旧 SCREENSHOT_MODE_LABEL 行为一致） */
  const SCREENSHOT_MODE_KEYS: Record<string, string> = {
    full: 'shot.modeFull',
    area: 'shot.modeArea',
    visible: 'shot.modeVisible',
  }

  /**
   * 显示截图气泡 + 异步复制到剪贴板。文案按 mode + 复制结果生成。
   * @param dataUrl - 截图 data URL
   * @param tabTitle - 当前标签标题（缺省 fallback 为「页面」词条）
   * @param mode - 截图模式：'visible' | 'full' | 'area'，缺省/未知时不带模式前缀
   */
  async function showScreenshot(dataUrl: string, tabTitle?: string, mode?: string) {
    const ok = await copyScreenshotToClipboard(dataUrl)
    const tail = ok ? t('shot.copiedTail') : t('shot.manualTail')
    const title = tabTitle || t('shot.pageFallback')
    const modeKey = mode ? SCREENSHOT_MODE_KEYS[mode] : undefined
    const prefix = modeKey
      ? t('shot.prefix', { mode: t(modeKey), title })
      : t('shot.prefixPlain', { title })
    addMessage('ai-chat', wrapCatReply(`${prefix} ${tail}`), dataUrl)
  }

  /**
   * 把 AI 协议里各种"回复字段"归一化为 MessageBody
   *
   * 优先级：
   *   1. reply 是 MessageBody（rich） → 原样透传（不再加 cat 人设）
   *   2. reply 是 string → 包成 markdown + cat 人设
   *   3. content 是 string → 同上
   *   4. args.reply / args.message / args.content（toolCall 嵌套里的 string）→ 包成 markdown
   *   5. 都缺 → fallback 字符串
   *
   * 单一收口，调用方不再各自处理。
   */
  function resolveAIReply(ai: AIResponse, fallback: string): MessageBody {
    const args = (ai.args ?? {}) as Record<string, unknown>
    const nested =
      (args.reply as string | undefined) ??
      (args.message as string | undefined) ??
      (args.content as string | undefined)
    if (ai.reply && typeof ai.reply === 'object') return unwrapStructuredReply(ai.reply)
    if (typeof ai.reply === 'string') {
      return { markdown: wrapCatReply(unwrapNestedString(ai.reply) ?? ai.reply) }
    }
    if (typeof ai.content === 'string') {
      return { markdown: wrapCatReply(unwrapNestedString(ai.content) ?? ai.content) }
    }
    if (typeof nested === 'string') {
      return { markdown: wrapCatReply(unwrapNestedString(nested) ?? nested) }
    }
    return { markdown: wrapCatReply(fallback) }
  }

  /**
   * 从一个 MessageBody / 结构化对象里取可读的 markdown 文本。
   * 仅做最小剥离：markdown 字段是字符串时原样保留，components 透传。
   * 不再尝试格式化 JSON 对象 —— 这种代偿逻辑会让 prompt 失效（模型会觉得"反正代码会兜底"）。
   */
  function unwrapStructuredReply(body: MessageBody): MessageBody {
    const next: MessageBody = {
      markdown: typeof body.markdown === 'string' ? wrapCatReply(body.markdown) : wrapCatReply(''),
    }
    if (body.components) next.components = body.components
    return next
  }

  /**
   * 把明显的套娃字符串剥到最里层 reply/content/message 字段（最多 2 层）。
   *
   * 只处理 `{"reply":"..."}` / `{"content":"..."}` / `{"message":"..."}` 这种外层包装。
   * 不处理 JSON 对象（不格式化嵌套对象 —— 见 unwrapStructuredReply 注释）。
   * 主要修复一类具体 bug：AI 把整段 markdown 包成 `{"reply": "..."}` 字符串塞进 args.reply。
   */
  function unwrapNestedString(text: string): string | undefined {
    const trimmed = text.trim()
    if (trimmed[0] !== '{') return undefined
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object') return undefined
      const v =
        (parsed as Record<string, unknown>).reply ??
        (parsed as Record<string, unknown>).content ??
        (parsed as Record<string, unknown>).message
      return typeof v === 'string' ? v : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 流式终止收敛（stop / 错误 / 解析失败路径）：把已流式显示的部分回复原样落库转正。
   *
   * 为什么需要：流式气泡（LiveBubble）只是临时显示，若终止时直接清掉 live 状态，
   * 用户已读到的部分回复会凭空消失。转正时不加猫式包装/追问——因为转正后必然紧跟
   * 停止或错误反馈（stopAgentLoop 恒定追加，错误路径必经 reportUserFacingError）。
   *
   * @returns void；live 无回复内容时仅清空状态（无转正消息）
   */
  function finalizePartialLive(): void {
    // 先冲刷节流中未解析的增量：失败/停止可能发生在最后一个 delta 后 100ms 内，
    // 不冲刷会漏掉尾部文本，转正消息比用户刚看到的短
    streamFormatter.flushNow()
    const live = streamFormatter.live.value
    if (live.replyActive && live.replyText) {
      addMessage('ai-chat', { markdown: live.replyText })
    }
    streamFormatter.reset()
  }

  /**
   * 发送 AI 对话消息（chat / done / ask 等收尾 action）。
   *
   * 不再附带截图气泡：截图气泡由 screenshot 工具步骤显式触发（见 agent loop 中的
   * if (toolName === 'screenshot' || ...) 分支），避免一个 ai-chat 任务里同时出现
   * "网页内容" + "整页截图" 两个气泡。lastScreenshot 只在收尾 action 是 chat 时才
   * 被消费（chat 路径用 message.history / next chat 即可消费，不需要单独气泡）。
   */
  function emitAIChat(text: string | MessageBody, doCleanup: boolean) {
    // 消费掉截图数据，避免下次 chat 又把旧截图带出来。
    // 但不再调用 showScreenshot 弹截图气泡——截图由 screenshot 工具步骤单独呈现。
    lastScreenshot.value = null
    lastScreenshotMode.value = null
    const body: MessageBody = typeof text === 'string' ? { markdown: wrapCatReply(text) } : text
    addMessage('ai-chat', body)
    // 正式消息已取代流式气泡：清空 live 状态（同一同步块内先后发生，视觉上无缝衔接）
    streamFormatter.reset()
    if (doCleanup) cleanup()
  }

  /**
   * 将 data URL 截图复制到剪贴板。
   * @param dataUrl - 图片 data URL
   * @returns true 复制成功；false 失败（用户无感知前的最后兜底，仅 console.warn）
   */
  async function copyScreenshotToClipboard(dataUrl: string): Promise<boolean> {
    try {
      const response = await fetch(dataUrl)
      const blob = await response.blob()
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
      console.log('[AI管家] 截图已复制到剪贴板')
      return true
    } catch (err) {
      console.warn('[AI管家] 复制截图失败:', err)
      return false
    }
  }

  function mdToHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+?)\*/g, '<em>$1</em>')
  }

  function toggleSettings() {
    console.log('[DEBUG] toggleSettings called, current:', isSettingsOpen.value)
    isSettingsOpen.value = !isSettingsOpen.value
    console.log('[DEBUG] toggleSettings after:', isSettingsOpen.value)
  }

  // ──── 返回值 ────
  return {
    state: {
      get messageLog() {
        return messageLog.value
      },
      get displayMode() {
        return 'sidepanel'
      },
      get isSettingsOpen() {
        return isSettingsOpen.value
      },
      get activeLoopId() {
        return activeLoopId.value
      },
      get conversationMessages() {
        return conversationMessages.value
      },
      get planTracker() {
        return planTracker.value
      },
      get lessons() {
        return lessons.value
      },
      get lastScreenshot() {
        return lastScreenshot.value
      },
      get commandInputValue() {
        return commandInputValue.value
      },
      get isInitialized() {
        return isInitialized.value
      },
      /** 流式实时状态（LiveBubble / 任务块思考行渲染用，docs/streaming-output.md §4.4） */
      get liveStream() {
        return streamFormatter.live.value
      },
    },

    // AI 引擎
    aiEngine,

    // 消息
    addMessage,
    clearMessages,
    deleteMessage,

    // 方法
    handleSubmit,
    handleSlashCommand,
    handleNaturalLanguage,
    agentLoop,
    executeCommand,
    dispatchToSW,
    getContext,
    scanCurrentPage,
    cleanup,
    stopAgentLoop,
    mdToHtml,
    renderExecutionResult,
    toggleSettings,
    initEngine,
    selectModel,

    // 模型管理
    models: settingsComposable.models,
    activeModelId: settingsComposable.activeModelId,
    getActiveModel: settingsComposable.getActiveModel,
    addModel: settingsComposable.addModel,
    updateModel: settingsComposable.updateModel,
    deleteModel: settingsComposable.deleteModel,
    setDefaultModel: settingsComposable.setDefaultModel,

    // 命令输入值
    commandInputValue,

    // 确认对话框
    pendingConfirm,
  }
}
