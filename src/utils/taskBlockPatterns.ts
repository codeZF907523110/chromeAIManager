/**
 * 任务块识别前缀集合（**legacy 兼容层**，docs/task-block-metadata-grouping.md）。
 *
 * 现行分组依据是消息元数据 loopId（agentLoop 进行中由 addMessage 自动盖上），
 * 本集合只为无 loopId 的历史消息（旧 IndexedDB 记录）兜底：前缀均为中文，仅
 * 覆盖中文界面下产生的旧消息；新消息不再走本路径，新增 agentLoop 文案**无需**
 * 维护此集合。
 */
export const TASK_BLOCK_PREFIXES: readonly string[] = [
  // 进度提示
  '思考中...',
  '执行中...',
  '已重新扫描页面',
  '页面扫描完成',
  '意图分析完成',
  '计划已就绪',
  '所有步骤执行完毕',
  // 步骤 summary："[N] ✓ toolName"
  '[',
  // 思考流
  '💭 AI 思考：',
  // 任务生命周期
  '已停止当前任务',
  '任务执行超时',
  '任务完成',
  '任务部分完成',
  // 连续失败
  '连续 ',
  // 用户交互
  '需要您提供一些信息',
  '需要用户提供数据',
  '已接收用户数据',
  // 失败兜底
  '抱歉，AI 服务',
  '抱歉，AI 没有返回',
  '抱歉，我没有理解',
  '抱歉，这个操作我无法执行',
  '抱歉，这个操作没有成功',
  '抱歉，执行过程中遇到',
  '抱歉，上一步执行遇到',
  '抱歉，处理请求时遇到',
  '抱歉，Service Worker',
] as const

/**
 * 判断一条 legacy（无 loopId）system 气泡文案是否属于 agentLoop 任务块成员。
 *
 * 简化策略：startsWith 任一前缀即视为任务块成员。纯字符串匹配无副作用，
 * 渲染层根据这个判定把连续的匹配项打包成 TaskBlock。
 *
 * @param text MessageLog.text.markdown
 * @returns 是否属于任务块
 */
export function isTaskSystemMessage(text: string): boolean {
  for (const p of TASK_BLOCK_PREFIXES) {
    if (text.startsWith(p)) return true
  }
  return false
}
