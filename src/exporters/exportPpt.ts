/**
 * PPT 导出：把 AI 整理的大纲（slides 结构）按所选模板生成真实 .pptx 并下载。
 * 方案见 docs/page-export-pdf-office.md §3.4（基础版式）与 §13（多模板）。
 * pptxgenjs 动态 import（按需 chunk）。
 *
 * 内容与外观分离（PowerPoint"主题"模式）：内容模型（title/bullets/notes）与
 * SW 校验不变，配色/字体/封面装饰等视觉旋钮全部来自 shared/ppt-templates 的
 * 模板对象；结构固定为「封面 + 内容页」两原型（母版/自定义版式不做，v1）。
 */

import { resolvePptTemplate } from '../shared/ppt-templates'

/** pptx 的正确 MIME（JSZip blob 默认 application/zip 会导致落盘被改名 .zip，见 buildPpt 尾部） */
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

/** AI 整理的单页结构（与 SW 侧校验的载荷同形） */
export interface ExportSlide {
  /** 页标题 */
  title: string
  /** 要点列表（SW 已校验 ≤12 条、每条 ≤200 字符） */
  bullets?: string[]
  /** 演讲者备注（可选） */
  notes?: string
}

/** 16:9 版式的页面宽度（英寸，pptxgenjs LAYOUT_16x9 固定值） */
const SLIDE_WIDTH_IN = 10

/** 16:9 版式的页面高度（英寸） */
const SLIDE_HEIGHT_IN = 5.625

/** 封面装饰条的默认厚度（英寸） */
const STRIP_HEIGHT_IN = 0.18

/**
 * 把演示大纲按模板转换为 .pptx Blob。
 * @param title - 演示主题（首张封面标题；缺省时封面只显示品牌署名）
 * @param slides - 内容页数组（SW 已校验 ≤20 页）
 * @param templateId - 模板 id（缺省/未知回退 classic，见 resolvePptTemplate）
 * @returns 转换结果 { blob }（blob 为 pptx 二进制）
 * @throws 文档生成失败时抛出（调用方映射为 EXPORT_GENERATE_FAILED）
 */
export async function buildPpt(
  title: string | undefined,
  slides: ExportSlide[],
  templateId?: string
): Promise<{ blob: Blob }> {
  const tpl = resolvePptTemplate(templateId)
  const PptxGenJS = (await import('pptxgenjs')).default
  const pptx = new PptxGenJS()
  pptx.layout = 'LAYOUT_16x9'

  // ──── 封面：模板底色 + 装饰（底部渐变条/细顶线/上下双规则线）+ 主标题 + 署名 ────
  const cover = pptx.addSlide()
  cover.background = { color: tpl.coverBg }
  if (tpl.coverStyle === 'bottom-strip') {
    // 渐变条：分段矩形平铺（与既有 §3.4 的表达一致）
    const stripWidth = SLIDE_WIDTH_IN / tpl.accents.length
    tpl.accents.forEach((color, i) => {
      cover.addShape(pptx.ShapeType.rect, {
        x: i * stripWidth,
        y: SLIDE_HEIGHT_IN - STRIP_HEIGHT_IN,
        w: stripWidth,
        h: STRIP_HEIGHT_IN,
        fill: { color },
        line: { type: 'none' },
      })
    })
  } else if (tpl.coverStyle === 'top-rule') {
    cover.addShape(pptx.ShapeType.rect, {
      x: 0,
      y: 0,
      w: SLIDE_WIDTH_IN,
      h: 0.06,
      fill: { color: tpl.accents[0] },
      line: { type: 'none' },
    })
  } else {
    // double-rule：上下各一条内缩规则线（formal 的居中对称仪式感）
    for (const y of [0.5, SLIDE_HEIGHT_IN - 0.55]) {
      cover.addShape(pptx.ShapeType.rect, {
        x: 0.8,
        y,
        w: SLIDE_WIDTH_IN - 1.6,
        h: 0.03,
        fill: { color: tpl.accents[0] },
        line: { type: 'none' },
      })
    }
  }
  const isLeft = tpl.coverAlign === 'left'
  if (title) {
    cover.addText(title, {
      x: isLeft ? 0.7 : 0.5,
      y: SLIDE_HEIGHT_IN / 2 - 0.9,
      w: SLIDE_WIDTH_IN - (isLeft ? 1.4 : 1),
      h: 1.4,
      fontSize: 32,
      bold: true,
      color: tpl.coverTitle,
      align: isLeft ? 'left' : 'center',
      valign: 'middle',
      fontFace: tpl.fontFace,
    })
  }
  cover.addText(`星猫整理 · ${new Date().toISOString().slice(0, 10)}`, {
    x: isLeft ? 0.7 : 0.5,
    y: SLIDE_HEIGHT_IN / 2 + 0.6,
    w: SLIDE_WIDTH_IN - (isLeft ? 1.4 : 1),
    h: 0.4,
    fontSize: 12,
    color: tpl.coverSub,
    align: isLeft ? 'left' : 'center',
    fontFace: tpl.fontFace,
  })

  // ──── 内容页：标题 + 强调色下划线短条 + 项目符号要点 ────
  for (const slide of slides) {
    const page = pptx.addSlide()
    page.background = { color: tpl.contentBg }
    page.addText(slide.title, {
      x: 0.5,
      y: 0.35,
      w: SLIDE_WIDTH_IN - 1,
      h: 0.6,
      fontSize: 20,
      bold: true,
      color: tpl.titleInk,
      fontFace: tpl.fontFace,
    })
    page.addShape(pptx.ShapeType.rect, {
      x: 0.5,
      y: 0.98,
      w: 1.6,
      h: 0.06,
      fill: { color: tpl.accents[0] },
      line: { type: 'none' },
    })
    const bullets = (slide.bullets ?? []).filter((b) => b.trim() !== '')
    if (bullets.length > 0) {
      page.addText(
        bullets.map((text) => ({ text, options: { bullet: true } })),
        {
          x: 0.7,
          y: 1.3,
          w: SLIDE_WIDTH_IN - 1.4,
          h: SLIDE_HEIGHT_IN - 1.7,
          fontSize: 14,
          color: tpl.bodyInk,
          valign: 'top',
          paraSpaceAfter: 8,
          fontFace: tpl.fontFace,
        }
      )
    }
    if (slide.notes) {
      page.addNotes(slide.notes)
    }
  }

  // pptxgenjs 的 blob 输出走 JSZip 默认 MIME application/zip（docs/page-export-pdf-office.md
  // §12）：chrome.downloads 落盘时会按 MIME 把 .pptx 改名成 .zip。用正确的 PPTX MIME
  // 重包装（二进制不变，只修正 type 元数据）。
  const out = (await pptx.write({ outputType: 'blob' })) as Blob
  return { blob: new Blob([out], { type: PPTX_MIME }) }
}
