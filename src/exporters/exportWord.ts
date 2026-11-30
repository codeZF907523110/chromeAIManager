/**
 * Word 导出：把 AI 整理的 markdown 文档转换为真实 .docx 并下载。
 * 方案见 docs/page-export-pdf-office.md §3.3。
 *
 * 实现要点：
 * - markdown 解析复用 marked 的 lexer（marked 已是聊天渲染的现有依赖，零新增解析器），
 *   仅支持受控子集：#/##/###… 标题、段落、- 与 1. 列表（支持嵌套）、表格、代码块、
 *   引用块、分隔线、**粗** / *斜* / ~~删~~ / `码` 行内样式；
 * - 未识别的 token 宽松跳过（降级不报错）；
 * - docx / marked 在 buildWord 内动态 import（按需 chunk，主包零增长）；
 *   本文件其余 import 均为 type-only，不进运行时 bundle；
 * - 本模块只负责"转换"（markdown → Blob），落盘统一由 common.downloadBlob 完成。
 */

import type { Token, Tokens } from 'marked'
import type { Paragraph, Table, TextRun } from 'docx'

/** 引用块每层的左缩进步长（EMU，docx 惯例 360 = 0.25 英寸） */
const QUOTE_INDENT_STEP = 360

/** 表格边框颜色（浅灰，接近 Word 默认网格观感） */
const TABLE_BORDER_COLOR = 'BFBFBF'

/** 代码/行内码字体 */
const MONO_FONT = 'Consolas'

/** docx 模块的运行时类型（动态 import 的返回） */
type DocxModule = typeof import('docx')

/**
 * 把 marked 行内 token 序列映射为 docx TextRun 数组。
 * 支持 strong/em/del（可叠加）、text/escape、codespan、link（只渲染链接文字）、
 * image（离线无法嵌远程图，降级为 alt 文本）、br；其余类型跳过。
 * @param docx - 已动态加载的 docx 模块（构造 TextRun 用）
 * @param tokens - marked 行内 token 数组（可能为 undefined）
 * @param bold - 继承自外层的加粗状态
 * @param italics - 继承自外层的斜体状态
 * @param strike - 继承自外层的删除线状态
 * @returns docx TextRun 数组（空 token 序列返回空数组）
 */
function inlineRuns(
  docx: DocxModule,
  tokens: Token[] | undefined,
  bold = false,
  italics = false,
  strike = false
): TextRun[] {
  const runs: TextRun[] = []
  for (const tk of tokens ?? []) {
    switch (tk.type) {
      case 'strong':
        runs.push(...inlineRuns(docx, tk.tokens, true, italics, strike))
        break
      case 'em':
        runs.push(...inlineRuns(docx, tk.tokens, bold, true, strike))
        break
      case 'del':
        runs.push(...inlineRuns(docx, tk.tokens, bold, italics, true))
        break
      case 'text':
      case 'escape':
        runs.push(new docx.TextRun({ text: (tk as Tokens.Text).text, bold, italics, strike }))
        break
      case 'codespan':
        runs.push(
          new docx.TextRun({ text: (tk as Tokens.Codespan).text, bold, italics, font: MONO_FONT })
        )
        break
      case 'link':
        // v1 只渲染链接文字不渲染 URL（文档正文以内容为主，URL 追加会干扰排版）
        runs.push(...inlineRuns(docx, (tk as Tokens.Link).tokens, bold, italics, strike))
        break
      case 'image':
        // 离线无法拉取远程图片嵌入 docx，降级为 alt 文本并保持链路诚实
        runs.push(
          new docx.TextRun({
            text: (tk as Tokens.Image).text || '[图片]',
            bold,
            italics,
          })
        )
        break
      case 'br':
        runs.push(new docx.TextRun({ break: 1 }))
        break
      default:
        // html/tag 等行内杂项不渲染（宽松降级）
        break
    }
  }
  return runs
}

/**
 * 把 marked 列表 token 递归映射为 docx 段落数组（支持嵌套列表）。
 * 无序列表用 docx 原生项目符号；有序列表用文本前缀编号（docx 原生编号需要
 * Document numbering 配置，v1 取文本前缀的简单可靠路线）；任务列表渲染 ☑/☐ 前缀。
 * @param docx - 已动态加载的 docx 模块
 * @param token - marked 列表 token
 * @param level - 嵌套层级（0-based）
 * @param indentLeft - 引用块传递下来的额外左缩进（EMU），非引用块内为 0
 * @returns 段落数组（每项一段 + 嵌套子列表段落）
 */
function listToParagraphs(
  docx: DocxModule,
  token: Tokens.List,
  level: number,
  indentLeft = 0
): Paragraph[] {
  const paragraphs: Paragraph[] = []
  // marked 的 List.start 类型是 number | ''：缺省起始编号时是 ''（?? 接不住空串），回落到 1
  let orderedIndex = typeof token.start === 'number' && token.start > 0 ? token.start : 1
  for (const item of token.items) {
    // 收集条目自身行内内容；嵌套子列表递归展开到后续段落
    const body: Token[] = []
    const nested: Paragraph[] = []
    for (const t of item.tokens) {
      if (t.type === 'list') {
        nested.push(...listToParagraphs(docx, t as Tokens.List, level + 1, indentLeft))
      } else if (t.type === 'text' || t.type === 'paragraph') {
        body.push(...((t as Tokens.Text).tokens ?? []))
      }
    }
    const prefix: TextRun[] = []
    if (item.task) {
      prefix.push(new docx.TextRun({ text: item.checked ? '☑ ' : '☐ ', bold: true }))
    } else if (token.ordered) {
      prefix.push(new docx.TextRun({ text: `${orderedIndex}. ` }))
    }
    orderedIndex++
    // 有序/任务列表的编号前缀需要显式缩进体现层级；无序列表由原生项目符号自带层级
    const extraIndent = token.ordered || item.task ? QUOTE_INDENT_STEP * (level + 1) : 0
    paragraphs.push(
      new docx.Paragraph({
        children: [...prefix, ...inlineRuns(docx, body)],
        ...(token.ordered || item.task ? {} : { bullet: { level: Math.min(level, 8) } }),
        indent: extraIndent + indentLeft > 0 ? { left: extraIndent + indentLeft } : undefined,
      })
    )
    paragraphs.push(...nested)
  }
  return paragraphs
}

/**
 * 把 marked 块级 token 序列映射为 docx 段落/表格数组（递归处理引用块）。
 * 支持 heading/paragraph/list/table/code/blockquote/hr/space；其余类型宽松跳过。
 * @param docx - 已动态加载的 docx 模块
 * @param tokens - marked 块级 token 数组
 * @param indentLeft - 引用块传递下来的左缩进（EMU），非引用块为 0
 * @returns docx 块级元素数组
 */
function blocksToElements(
  docx: DocxModule,
  tokens: Token[],
  indentLeft = 0
): Array<Paragraph | Table> {
  const elements: Array<Paragraph | Table> = []
  const indentOption = indentLeft > 0 ? { left: indentLeft } : undefined
  const tableBorder = {
    top: { style: docx.BorderStyle.SINGLE, size: 4, color: TABLE_BORDER_COLOR },
    bottom: { style: docx.BorderStyle.SINGLE, size: 4, color: TABLE_BORDER_COLOR },
    left: { style: docx.BorderStyle.SINGLE, size: 4, color: TABLE_BORDER_COLOR },
    right: { style: docx.BorderStyle.SINGLE, size: 4, color: TABLE_BORDER_COLOR },
    insideHorizontal: { style: docx.BorderStyle.SINGLE, size: 4, color: TABLE_BORDER_COLOR },
    insideVertical: { style: docx.BorderStyle.SINGLE, size: 4, color: TABLE_BORDER_COLOR },
  }
  const headingMap = [
    docx.HeadingLevel.HEADING_1,
    docx.HeadingLevel.HEADING_2,
    docx.HeadingLevel.HEADING_3,
    docx.HeadingLevel.HEADING_4,
    docx.HeadingLevel.HEADING_5,
    docx.HeadingLevel.HEADING_6,
  ]
  for (const tk of tokens) {
    switch (tk.type) {
      case 'heading': {
        const h = tk as Tokens.Heading
        elements.push(
          new docx.Paragraph({
            children: inlineRuns(docx, h.tokens),
            heading: headingMap[Math.min(Math.max(h.depth, 1), 6) - 1],
            indent: indentOption,
          })
        )
        break
      }
      case 'paragraph':
        elements.push(
          new docx.Paragraph({
            children: inlineRuns(docx, (tk as Tokens.Paragraph).tokens),
            indent: indentOption,
          })
        )
        break
      case 'list':
        elements.push(...listToParagraphs(docx, tk as Tokens.List, 0, indentLeft))
        break
      case 'table': {
        const tbl = tk as Tokens.Table
        const cellParagraphs = (cells: Tokens.TableCell[], bold: boolean) =>
          cells.map(
            (cell) =>
              new docx.TableCell({
                children: [new docx.Paragraph({ children: inlineRuns(docx, cell.tokens, bold) })],
              })
          )
        elements.push(
          new docx.Table({
            width: { size: 100, type: docx.WidthType.PERCENTAGE },
            borders: tableBorder,
            rows: [
              new docx.TableRow({ children: cellParagraphs(tbl.header, true) }),
              ...tbl.rows.map((row) => new docx.TableRow({ children: cellParagraphs(row, false) })),
            ],
          })
        )
        break
      }
      case 'code':
        elements.push(
          new docx.Paragraph({
            children: [new docx.TextRun({ text: (tk as Tokens.Code).text, font: MONO_FONT })],
            indent: indentOption,
          })
        )
        break
      case 'blockquote':
        // 引用块 = 内层块整体加深一层缩进（视觉上等价于 Word 引用样式）
        elements.push(
          ...blocksToElements(
            docx,
            (tk as Tokens.Blockquote).tokens,
            indentLeft + QUOTE_INDENT_STEP
          )
        )
        break
      case 'hr':
        elements.push(
          new docx.Paragraph({
            border: {
              bottom: {
                style: docx.BorderStyle.SINGLE,
                size: 6,
                color: TABLE_BORDER_COLOR,
                space: 1,
              },
            },
          })
        )
        break
      case 'space':
      default:
        // space 与未识别类型宽松跳过
        break
    }
  }
  return elements
}

/**
 * 把 markdown 文档转换为 .docx Blob。
 * @param markdown - AI 整理的文档正文（受控 markdown 子集，见文件头注释）
 * @param title - 可选文档标题（写入 Title 级标题段落）
 * @returns 转换结果 { blob }（blob 为 docx 二进制）
 * @throws markdown 解析或文档生成失败时抛出（调用方映射为 EXPORT_GENERATE_FAILED）
 */
export async function buildWord(markdown: string, title?: string): Promise<{ blob: Blob }> {
  const docx = await import('docx')
  const { marked } = await import('marked')

  const body = blocksToElements(docx, marked.lexer(markdown))
  const children = title
    ? [new docx.Paragraph({ text: title, heading: docx.HeadingLevel.TITLE }), ...body]
    : body

  const doc = new docx.Document({ sections: [{ children }] })
  return { blob: await docx.Packer.toBlob(doc) }
}
