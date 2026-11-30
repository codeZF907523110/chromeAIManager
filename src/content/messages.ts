/**
 * Content Script 消息类型定义
 */

export type ContentScriptMessage =
  /** frameScope: 帧作用域采集（跨域 iframe 聚合时 SW 逐帧下发，本帧只扫自身文档，见 docs/browser-capability-p0p1.md §4.2）；
   *  maxElements: 采集上限（缺省 500；UI 自动验证扫描传 200，见 docs/perception-data-read.md §16）；
   *  noCacheRefresh: UI 辅助采集（agent loop 自动验证扫描）标记——只返回数据不刷新 AI ref 缓存（docs/perception-data-read.md §16） */
  | {
      type: 'SNAPSHOT'
      frameScope?: boolean
      maxElements?: number
      noCacheRefresh?: boolean
      timestamp: number
    }
  /** frameScope: 只在本帧文档内查找（跨域 iframe 聚合查询时使用） */
  | { type: 'FIND'; query: string; role?: string; frameScope?: boolean; timestamp: number }
  | { type: 'LIST_IMAGES'; query?: string; timestamp: number }
  | { type: 'EVALUATE'; script: string; timestamp: number }
  /** 按 ref 展开读取区域结构化文本（感知层数据读取通用化 L1，docs/perception-data-read.md §3） */
  | { type: 'READ_REGION'; ref: string; up?: number; timestamp: number }
  /** 页面表格结构化提取（export_excel source 直取的采集端，docs/page-export-pdf-office.md §11） */
  | { type: 'EXTRACT_TABLES'; index?: number; timestamp: number }
  | { type: 'CLICK'; ref: string; timestamp: number }
  | { type: 'TYPE'; ref: string; text: string; submit?: boolean; timestamp: number }
  | { type: 'SELECT'; ref: string; value: string; timestamp: number }
  | { type: 'HOVER'; ref: string; timestamp: number }
  | { type: 'PRESS_KEY'; key: string; timestamp: number }
  | { type: 'SCREENSHOT'; mode?: 'visible' | 'full' | 'area'; timestamp: number }
  | { type: 'CHECK'; ref: string; timestamp: number }
  | { type: 'UNCHECK'; ref: string; timestamp: number }
  | { type: 'FILL_FORM'; fields: Array<{ ref: string; value: string }>; timestamp: number }
  | {
      type: 'WAIT_FOR'
      text?: string
      textGone?: string
      ref?: string
      timeout?: number
      timestamp: number
    }
  /** 浏览器滚动（P0-2，docs/browser-capability-p0p1.md §2）：主文档 window 级滚动 */
  | {
      type: 'SCROLL'
      direction: 'down' | 'up' | 'top' | 'bottom'
      amount?: number
      timestamp: number
    }
  /** network 只读观测（P1-6，performance resource timing，无请求头/响应体） */
  | { type: 'LIST_REQUESTS'; filter?: string; includeStatic?: boolean; timestamp: number }
  /** console/对话框诊断查询（P1-5/P1-6，数据来自 MAIN world 钩子经 CustomEvent 转发的缓冲） */
  | { type: 'GET_DIAGNOSTICS'; level?: 'all' | 'info' | 'warn' | 'error'; timestamp: number }

export type ContentScriptResponse =
  | { success: true; data?: unknown; message?: string; timestamp: number }
  | {
      success: false
      error: string
      message?: string
      suggestion?: string
      timestamp: number
    }
