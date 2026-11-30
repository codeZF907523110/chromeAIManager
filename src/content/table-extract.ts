/**
 * 页面表格结构化提取：export_excel source 直取的采集端。
 * 方案见 docs/page-export-pdf-office.md §11.2。
 *
 * 实现要点：
 * - 纯 DOM 提取（content script 自身代码不受页面 CSP 限制，只有字符串动态求值受限），
 *   大表格数据经 SW 组装进 clientExec 载荷直接进文件，不经过模型上下文；
 * - 候选识别：① `.el-table` 根（Element Plus 结构：header-wrapper th 配对 body-wrapper
 *   tr——el-table 会把表头/表体拆成两个 table，单看 <table> 会拿不到表头）
 *   ② 普通 `<table>`（thead th；无 thead 时首行作表头）；
 * - 克隆剔除：el-table 固定列会把数据行克隆成列数更少的表，按"行数相同 + 表头/首行
 *   数据均为另一候选子集"剔除；全等表按签名去重；
 * - 按数据行数降序排列：最大的真实表格排 0，AI 缺省 index=0 即直取主表；
 * - 上限对齐 SW 侧 EXPORT_LIMITS（行/列/单元格字符），超限截断并在报告中标注。
 */

import type { ContentScriptResponse } from './messages'

/** 单表最大数据行数（与 SW EXPORT_LIMITS.excelRows 一致） */
const MAX_ROWS = 500

/** 单表最大列数（与 SW EXPORT_LIMITS.excelCols 一致） */
const MAX_COLS = 30

/** 单元格最大字符数（与 SW EXPORT_LIMITS.excelCellChars 一致） */
const MAX_CELL_CHARS = 500

/** AI 可见的候选摘要数上限（防止多表页面撑爆摘要） */
const MAX_CANDIDATE_PREVIEWS = 5

/** 单个提取表格的结构（rows 已含截断，totalRows 为截断前行数） */
export interface ExtractedTable {
  /** 表格名（caption/aria-label/最近标题；空串由 SW 侧兜底命名） */
  caption: string
  /** 表头行（可能为空数组：表格无表头时数据行原样导出） */
  headers: string[]
  /** 数据行（已按 MAX_ROWS 截断） */
  rows: string[][]
  /** 截断前的总数据行数（与 rows.length 相等表示未截断） */
  totalRows: number
}

/** 表格提取报告：候选摘要 + 所选表全量数据（AI 只见摘要，全量走 clientExec 载荷） */
export interface TableExtractionReport {
  /** 盘点时的页面地址 */
  baseUrl: string
  /** 候选摘要（≤5 个：index/caption/行列数/表头），供 AI 换 index 重取时选择 */
  candidates: Array<{
    index: number
    caption: string
    rows: number
    cols: number
    headers: string[]
  }>
  /** 所选表格的全量数据（index 越界或无表格时为 undefined） */
  selected?: ExtractedTable
  /** 所选表数据行是否超过 MAX_ROWS 被截断 */
  truncated: boolean
}

/** 原始候选（去重前的中间结构） */
interface RawTable {
  caption: string
  headers: string[]
  rows: string[][]
}

/**
 * 读取单元格文本：innerText（元素未渲染时按规范回退 textContent），
 * 压缩空白并截断到单元格上限。
 * @param el - 单元格元素（th/td）
 * @returns 清洗后的单元格文本
 */
function cellText(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_CELL_CHARS)
}

/**
 * 从表格行元素提取文本数组（只取 th/td 子元素，跳过其它节点），并裁剪到列上限。
 * @param row - 行元素（tr）
 * @returns 单元格文本数组
 */
function rowCells(row: Element): string[] {
  const cells = Array.from(row.children).filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
  return cells.slice(0, MAX_COLS).map(cellText)
}

/**
 * 猜测表格名：caption 元素 > aria-label（就近向上找标题的启发式不可靠，不做；
 * 空串由 SW 侧兜底命名"页面表格"）。
 * @param root - 表格或其组件根元素
 * @returns 表格名（可能为空串）
 */
function guessCaption(root: Element): string {
  const fromAttr = (root.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim()
  if (fromAttr) return fromAttr.slice(0, 50)
  return (root.querySelector('caption')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 50)
}

/**
 * 从 el-table 组件根提取表头与数据行（Element Plus 把表头/表体拆成两个 table）。
 * @param root - `.el-table` 根元素
 * @returns 原始候选（无数据行时返回 null，交由调用方剔除）
 */
function extractElTable(root: Element): RawTable | null {
  const headers = Array.from(root.querySelectorAll('.el-table__header-wrapper th'))
    .map(cellText)
    .filter((t) => t !== '')
  const rows = Array.from(root.querySelectorAll('.el-table__body-wrapper tbody tr'))
    .map(rowCells)
    .filter((cells) => cells.some((c) => c !== ''))
  if (rows.length === 0) return null
  return { caption: guessCaption(root), headers, rows }
}

/**
 * 从普通 <table> 提取表头与数据行（thead th 优先，无 thead 时首行作表头）。
 * @param table - table 元素（不在 .el-table 内的）
 * @returns 原始候选（无数据行时返回 null）
 */
function extractPlainTable(table: Element): RawTable | null {
  const headCells = Array.from(table.querySelectorAll('thead th, thead td')).map(cellText)
  const allRows = Array.from(table.querySelectorAll('tr')).filter(
    (tr) => tr.closest('thead') === null
  )
  const headerRow = headCells.length > 0 ? [] : rowCells(allRows[0] ?? table)
  const dataRows = (headCells.length > 0 ? allRows : allRows.slice(1))
    .map(rowCells)
    .filter((cells) => cells.some((c) => c !== ''))
  if (dataRows.length === 0) return null
  return {
    caption: guessCaption(table),
    headers: headCells.length > 0 ? headCells.slice(0, MAX_COLS) : headerRow,
    rows: dataRows,
  }
}

/**
 * 收集并去重全部表格候选：el-table 根 + 普通 <table>，剔除固定列克隆与全等表，
 * 按数据行数降序排列（最大真实表格排 0）。
 * @returns 去重排序后的候选列表
 */
function collectCandidates(): RawTable[] {
  const raw: RawTable[] = []
  for (const root of Array.from(document.querySelectorAll('.el-table'))) {
    const t = extractElTable(root)
    if (t) raw.push(t)
  }
  for (const table of Array.from(document.querySelectorAll('table'))) {
    if (table.closest('.el-table')) continue
    const t = extractPlainTable(table)
    if (t) raw.push(t)
  }

  // 全等签名去重（同表头 + 同行数 + 同首行 = 同一张表的重复渲染）
  const seen = new Set<string>()
  const unique = raw.filter((t) => {
    const sig =
      t.headers.join('\u0001') + '|' + t.rows.length + '|' + (t.rows[0]?.join('\u0001') ?? '')
    if (seen.has(sig)) return false
    seen.add(sig)
    return true
  })

  // 列多的排前，便于固定列克隆剔除（克隆列数少、行数相同）
  const colCount = (t: RawTable) => Math.max(t.headers.length, t.rows[0]?.length ?? 0)
  unique.sort((a, b) => colCount(b) - colCount(a) || b.rows.length - a.rows.length)
  const kept: RawTable[] = []
  for (const cand of unique) {
    const isClone = kept.some(
      (k) =>
        k.rows.length === cand.rows.length &&
        cand.headers.length > 0 &&
        cand.headers.every((h) => k.headers.includes(h)) &&
        (cand.rows[0] ?? []).every((c) => (k.rows[0] ?? []).includes(c))
    )
    if (!isClone) kept.push(cand)
  }

  // 最终按数据行数降序：主表排 0
  kept.sort((a, b) => b.rows.length - a.rows.length)
  return kept
}

/**
 * 提取页面表格：收集候选 → 按行数排序 → 选取指定 index 并截断到上限。
 * @param index - 要直取的候选序号（缺省 0 = 最大的真实表格；越界时选 0）
 * @returns 成功返回 data 为 TableExtractionReport；页面无可提取表格返回
 *          NO_TABLE_FOUND 结构化失败（含换路建议，content script 文案为既有中文约定）
 */
export function extractTables(index?: number): ContentScriptResponse {
  const candidates = collectCandidates()
  if (candidates.length === 0) {
    return {
      success: false,
      error: 'NO_TABLE_FOUND',
      message: '页面上没有可提取的数据表格（未识别到 <table> 或 el-table 结构）',
      suggestion:
        '确认页面确实存在表格列表；若是卡片式布局或内容被快照截断，改用 browser_snapshot 阅读后用 sheets 生成',
      timestamp: Date.now(),
    }
  }
  const pick = typeof index === 'number' && index >= 0 && index < candidates.length ? index : 0
  const chosen = candidates[pick]
  const totalRows = chosen.rows.length
  const rows = chosen.rows.slice(0, MAX_ROWS)
  const report: TableExtractionReport = {
    baseUrl: location.href,
    candidates: candidates.slice(0, MAX_CANDIDATE_PREVIEWS).map((t, i) => ({
      index: i,
      caption: t.caption,
      rows: t.rows.length,
      cols: Math.max(t.headers.length, t.rows[0]?.length ?? 0),
      headers: t.headers.slice(0, 6),
    })),
    selected: {
      caption: chosen.caption,
      headers: chosen.headers,
      rows,
      totalRows,
    },
    truncated: totalRows > rows.length,
  }
  return { success: true, data: report, timestamp: Date.now() }
}
