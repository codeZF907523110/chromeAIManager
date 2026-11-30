/**
 * PPT 预制模板注册表（docs/page-export-pdf-office.md §13）。
 *
 * 业界对照 PowerPoint"主题"：内容与外观分离——同一份大纲（title/bullets/notes）
 * 换模板即换外观，内容模型与 SW 校验完全不变。本文件是模板的单一事实来源：
 * prompts.ts（模板清单提示词）、service-worker（template 参数透传）、
 * exporters/exportPpt.ts（渲染旋钮）三方共用，新增模板只改这里。
 */

/** 封面装饰形态：底部渐变条（分段矩形模拟）/ 细顶线 / 上下双规则线 */
export type PptCoverStyle = 'bottom-strip' | 'top-rule' | 'double-rule'

/** 一个 PPT 模板的全部视觉旋钮（结构固定：封面 + 内容页 + notes） */
export interface PptTemplate {
  /** 模板 id（export_ppt 的 args.template 取值） */
  id: string
  /** 中文名（用户口头指定的匹配目标，如"深色科技风"） */
  name: string
  /** 适用场景一句话（提示词里作为 AI 的选择依据） */
  desc: string
  /** 封面底色（hex，无 #） */
  coverBg: string
  /** 封面主标题色 */
  coverTitle: string
  /** 封面副标题（署名行）色 */
  coverSub: string
  /** 内容页底色 */
  contentBg: string
  /** 内容页标题色 */
  titleInk: string
  /** 内容页正文色 */
  bodyInk: string
  /** 点缀色组（渐变条分段色 / 规则线色 / 内容页强调条取 accents[0]） */
  accents: string[]
  /** 封面装饰形态 */
  coverStyle: PptCoverStyle
  /** 封面标题对齐：居中 / 左对齐 */
  coverAlign: 'center' | 'left'
  /** 全文字体（缺省用 pptxgenjs 默认 Calibri；formal 用 Georgia 衬线） */
  fontFace?: string
}

/** 内置模板清单（顺序即提示词展示顺序，classic 恒为默认） */
export const PPT_TEMPLATES: PptTemplate[] = [
  {
    id: 'classic',
    name: '商务经典',
    desc: '通用商务/平台介绍，深蓝封面+渐变条',
    coverBg: '0F172A',
    coverTitle: 'FFFFFF',
    coverSub: '94A3B8',
    contentBg: 'FFFFFF',
    titleInk: '0F172A',
    bodyInk: '1F2937',
    accents: ['22D3EE', '3B82F6', 'A78BFA'],
    coverStyle: 'bottom-strip',
    coverAlign: 'center',
  },
  {
    id: 'minimal',
    name: '极简白',
    desc: '技术方案/架构说明，白底细线克制留白',
    coverBg: 'FFFFFF',
    coverTitle: '1E293B',
    coverSub: '94A3B8',
    contentBg: 'FFFFFF',
    titleInk: '0F172A',
    bodyInk: '374151',
    accents: ['64748B'],
    coverStyle: 'top-rule',
    coverAlign: 'left',
  },
  {
    id: 'dark',
    name: '深色科技',
    desc: '技术产品/发布演示，全深色底+青紫点缀',
    coverBg: '0B1220',
    coverTitle: '7DD3FC',
    coverSub: '64748B',
    contentBg: '0B1220',
    titleInk: '7DD3FC',
    bodyInk: 'CBD5E1',
    accents: ['22D3EE', '818CF8', 'C084FC'],
    coverStyle: 'bottom-strip',
    coverAlign: 'center',
  },
  {
    id: 'warm',
    name: '暖色活力',
    desc: '培训分享/团队介绍，米色封面+暖橙点缀',
    coverBg: 'FFF7ED',
    coverTitle: '7C2D12',
    coverSub: 'C2410C',
    contentBg: 'FFFFFF',
    titleInk: 'C2410C',
    bodyInk: '44403C',
    accents: ['FB923C', 'F97316', 'F43F5E'],
    coverStyle: 'bottom-strip',
    coverAlign: 'center',
  },
  {
    id: 'formal',
    name: '正式庄重',
    desc: '年终总结/对上汇报，藏青+金色规则线+衬线字体',
    coverBg: '1E3A5F',
    coverTitle: 'FFFFFF',
    coverSub: 'D4AF37',
    contentBg: 'FFFFFF',
    titleInk: '1E3A5F',
    bodyInk: '1F2937',
    accents: ['D4AF37'],
    coverStyle: 'double-rule',
    coverAlign: 'center',
    fontFace: 'Georgia',
  },
]

/** 默认模板 id（未指定/未知时的回退） */
export const DEFAULT_PPT_TEMPLATE = 'classic'

/**
 * 按 id 解析模板：未知/缺省回退 classic（防御式——SW 不做白名单校验，幻觉 id
 * 在这里兜住；prompt 已列有效值，正常路径不会触发回退）。
 * @param id export_ppt args.template（可为 undefined）
 * @returns 匹配的模板对象（恒有值）
 */
export function resolvePptTemplate(id: string | undefined): PptTemplate {
  return PPT_TEMPLATES.find((t) => t.id === id) ?? PPT_TEMPLATES[0]
}
