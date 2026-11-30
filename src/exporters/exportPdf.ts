/**
 * PDF 导出：把截图链路产出的 PNG dataUrl 封装为单页 PDF Blob。
 * 方案见 docs/page-export-pdf-office.md §3.1。
 *
 * 设计要点：
 * - 单页 = 整图（页面尺寸等于图片尺寸，截图扩展 GoFullPage 同款"长页 PDF"模式）；
 * - jsPDF 在函数体内动态 import：按需 chunk，主包零增长；
 * - 图片型 PDF（文字不可选中）——这是不引入 chrome.debugger 打印管线的前提下的
 *   业界标准做法，该特性须向用户如实告知；
 * - 本模块只负责"转换"（dataUrl → Blob），落盘统一由 common.downloadBlob 完成，
 *   便于区分生成失败与下载失败两类错误。
 */

/** PDF 规范单边长度上限（pt，即 200 英寸）；页面尺寸超出时等比缩小适配 */
const PDF_MAX_SIDE_PT = 14400

/** 截图像素 → PDF pt 换算系数（1px = 0.75pt @ 72dpi） */
const PX_TO_PT = 0.75

/**
 * 把 data URL 加载为 HTMLImageElement，读取图片真实像素尺寸。
 * @param dataUrl - 图片 data URL（PNG）
 * @returns 加载完成的 Image
 * @throws 图片解码失败时抛出 Error
 */
function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('PDF 图片解码失败'))
    img.src = dataUrl
  })
}

/**
 * 把页面截图转换为单页 PDF Blob。
 * @param dataUrl - 页面截图（PNG data URL，来自 SW 截图链路：visible 直截 / full 拼接 / area 框选）
 * @returns 转换结果 { blob }（blob 为 PDF 二进制）
 * @throws 图片解码失败或 PDF 生成失败时抛出（调用方映射为 EXPORT_GENERATE_FAILED）
 */
export async function buildPdf(dataUrl: string): Promise<{ blob: Blob }> {
  const { jsPDF } = await import('jspdf')
  const img = await loadImage(dataUrl)

  // 页面尺寸 = 图片尺寸；超 PDF 规范上限时等比缩小（截图链路受 canvas 16384px 限制，
  // 正常不会触发，防御性保护避免生成非法 PDF）
  let widthPt = img.naturalWidth * PX_TO_PT
  let heightPt = img.naturalHeight * PX_TO_PT
  const overScale = Math.max(widthPt, heightPt) / PDF_MAX_SIDE_PT
  if (overScale > 1) {
    widthPt /= overScale
    heightPt /= overScale
  }

  // format 传入的 [w, h] 已与 orientation 一致，jsPDF 不会再交换宽高
  const doc = new jsPDF({
    orientation: widthPt >= heightPt ? 'landscape' : 'portrait',
    unit: 'pt',
    format: [widthPt, heightPt],
    compress: true,
  })
  doc.addImage(dataUrl, 'PNG', 0, 0, widthPt, heightPt)
  return { blob: doc.output('blob') }
}
