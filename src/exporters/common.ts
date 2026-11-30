/**
 * 导出模块公共工具：文件名清洗 / 默认文件名 / Blob 落盘下载。
 * 仅在 side panel 上下文使用（依赖 URL.createObjectURL 与 chrome.downloads）。
 * 方案见 docs/page-export-pdf-office.md §2.2。
 */

/** 导出文件名的最大长度（字符），超出截断，避免下载栏显示异常 */
const MAX_FILENAME_LENGTH = 80

/**
 * 文件名非法字符：路径分隔符（防目录穿越）、Windows 保留字符、控制字符。
 * 统一替换为空格再压缩，保留 AI 给出的可读名称主体。
 */
// eslint-disable-next-line no-control-regex -- 控制字符正是要清洗的对象，属合法场景
const FILENAME_ILLEGAL_RE = /[\\/:*?"<>|\u0000-\u001f]/g

/**
 * 清洗 AI 给出的导出文件名：剥路径分隔符与非法字符、压缩空白、去掉结尾点/空格
 * （Windows 隐藏扩展名陷阱）、截断长度。
 * @param raw - AI 提供的文件名（可能为 undefined / 空串）
 * @param fallback - 清洗后为空时的兜底名（不含扩展名）
 * @returns 清洗后的文件名（不含扩展名，不含路径）
 */
export function sanitizeExportFilename(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '')
    .replace(FILENAME_ILLEGAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, MAX_FILENAME_LENGTH)
    .trim()
  return cleaned || fallback
}

/**
 * 生成默认导出文件名（不含扩展名）：星猫导出-<用途>-<日期>。
 * @param usage - 用途后缀，如 '页面PDF' / '页面数据'
 * @returns 默认文件名
 */
export function defaultExportName(usage: string): string {
  const date = new Date().toISOString().slice(0, 10)
  return `星猫导出-${usage}-${date}`
}

/**
 * 字节数格式化为人类可读字符串（B/KB/MB，超过 1MB 保留一位小数）。
 * @param bytes - 文件字节数
 * @returns 形如 '238.4 KB' 的字符串
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 把 Blob 落盘到浏览器下载目录（经 chrome.downloads，用户可在下载记录中看到；
 * 与 downloads_download 命令同一通道，不静默写文件系统）。
 * @param blob - 已生成的文件二进制
 * @param filename - 保存文件名（含扩展名，相对 Downloads 目录）
 * @returns 实际使用的文件名（uniquify 冲突时系统可能追加序号，API 不回传最终名，返回入参）
 * @throws 下载启动失败时抛出（调用方映射为 DOWNLOAD_FAILED 文案）
 */
export async function downloadBlob(blob: Blob, filename: string): Promise<string> {
  const objectUrl = URL.createObjectURL(blob)
  try {
    await chrome.downloads.download({ url: objectUrl, filename, conflictAction: 'uniquify' })
    // 延迟回收 blob URL：download 的 promise 只保证下载"已开始"，立即 revoke 存在
    // 浏览器尚未读完 blob 的竞态；30s 后回收对副作用无影响（URL 也不再被引用）
    setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000)
    return filename
  } catch (e: unknown) {
    URL.revokeObjectURL(objectUrl)
    throw e
  }
}
