/**
 * Excel 导出：把 AI 整理的表格数据（sheets 结构）生成真实 .xlsx 并下载。
 * 方案见 docs/page-export-pdf-office.md §3.2。exceljs 动态 import（按需 chunk）。
 *
 * 注意：AI 传来的 rows 是弱类型数据，这里做"安全规整"而不是信任式直写：
 * - 数字字符串仅在无信息丢失风险时转数值（前导零编号/电话号等保留字符串）；
 * - 工作表名清洗 + 去重（Excel 硬限制：≤31 字符、禁 :\/?*[]、工作簿内唯一）；
 * - 本模块只负责"转换"（sheets → Blob），落盘统一由 common.downloadBlob 完成。
 */

/** AI 整理的工作表结构（与 SW 侧校验的载荷同形） */
export interface ExportSheet {
  /** 工作表名（写入前会清洗 + 去重） */
  name: string
  /** 二维数据，首行为表头 */
  rows: (string | number)[][]
}

/** Excel 工作表名的字符上限（Excel 硬性限制 31 字符） */
const SHEET_NAME_MAX = 31

/** Excel 工作表名禁止字符（Excel 硬性规定） */
const SHEET_NAME_ILLEGAL_RE = /[\\/:*?[\]]/g

/** 列宽自适应的字符上限：超过按上限截断显示，防止超长单元格撑爆列宽 */
const MAX_COL_WIDTH = 50

/** 列宽自适应的字符下限（Excel 默认列宽约 8.43） */
const MIN_COL_WIDTH = 8

/** xlsx 的 MIME 类型（OpenXML SpreadsheetML） */
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * 单元格值规整：数字字符串仅在无信息丢失风险时转为数值，
 * 让 Excel 能对这些列求和/排序。
 * @param v - AI 给出的原始单元格值
 * @returns 有限数字直接保留；字符串完整可解析为有限数字且无前导零（防编号/电话丢零）时转数值；其余原样
 */
function toCell(v: string | number): string | number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v)
  const trimmed = v.trim()
  if (trimmed === '' || /^0\d/.test(trimmed)) return v
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : v
}

/**
 * 清洗工作表名：去非法字符、截断到 31 字符；清洗后为空用 Sheet<N> 兜底。
 * @param raw - AI 给出的工作表名
 * @param index - 工作表序号（0-based，兜底名用）
 * @returns 合法工作表名
 */
function sanitizeSheetName(raw: string, index: number): string {
  const cleaned = raw.replace(SHEET_NAME_ILLEGAL_RE, ' ').trim().slice(0, SHEET_NAME_MAX).trim()
  return cleaned || `Sheet${index + 1}`
}

/**
 * 工作表名去重（Excel 要求工作簿内唯一）：重名追加 -2/-3 后缀，仍冲突则递增序号。
 * 加后缀时同步截短基础名，保证候选名也不超 31 字符（否则 Excel 打开触发修复提示）。
 * @param names - 清洗后的原始名列表
 * @returns 去重后的名列表（顺序不变，每个都 ≤31 字符且唯一）
 */
function dedupeSheetNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map((name) => {
    if (!used.has(name)) {
      used.add(name)
      return name
    }
    let n = 2
    let candidate: string
    do {
      const suffix = `-${n++}`
      candidate = `${name.slice(0, SHEET_NAME_MAX - suffix.length)}${suffix}`
    } while (used.has(candidate))
    used.add(candidate)
    return candidate
  })
}

/**
 * 把工作表数据转换为 xlsx Blob。
 * @param sheets - 工作表数组（SW 已校验上限：≤5 表、每表 ≤500 行 × 30 列）
 * @returns 转换结果 { blob }（blob 为 xlsx 二进制）
 * @throws 工作簿生成失败时抛出（调用方映射为 EXPORT_GENERATE_FAILED）
 */
export async function buildExcel(sheets: ExportSheet[]): Promise<{ blob: Blob }> {
  const ExcelJS = (await import('exceljs')).default
  const workbook = new ExcelJS.Workbook()

  const names = dedupeSheetNames(sheets.map((s, i) => sanitizeSheetName(s.name, i)))
  sheets.forEach((sheet, i) => {
    const ws = workbook.addWorksheet(names[i])
    for (const row of sheet.rows) {
      ws.addRow(row.map(toCell))
    }
    // 表头加粗（首行表头惯例）
    ws.getRow(1).font = { bold: true }
    // 列宽自适应：按该列最长单元格字符数（中文按 1 计的近似值），截断到 [MIN, MAX]
    const colCount = Math.max(...sheet.rows.map((r) => r.length), 1)
    for (let c = 1; c <= colCount; c++) {
      let maxLen = 0
      for (const row of sheet.rows) {
        const v = row[c - 1]
        if (v != null) maxLen = Math.max(maxLen, String(v).length)
      }
      ws.getColumn(c).width = Math.min(Math.max(maxLen + 2, MIN_COL_WIDTH), MAX_COL_WIDTH)
    }
  })

  const buffer = await workbook.xlsx.writeBuffer()
  return { blob: new Blob([buffer], { type: XLSX_MIME }) }
}
