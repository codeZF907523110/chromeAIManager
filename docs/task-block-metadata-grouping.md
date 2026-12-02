# 任务块元数据分组（loopId 标记）

## §1 背景与问题

【本次任务】折叠块（TaskBlock）此前用**文本前缀匹配**识别任务过程消息，存在两条结构性缺陷：

1. **语言耦合**：`src/utils/taskBlockPatterns.ts` 的 `TASK_BLOCK_PREFIXES` 硬编码中文字符串
   （'思考中...'、'抱歉，AI 服务' 等），而引擎侧 `addMessage('system', t('engine.thinking'))`
   落库的是**当前界面语言的译文**。切到 English/Deutsch/Español 后 `startsWith` 全部失配，
   任务过程消息散落成独立气泡、不进【本次任务】块（用户实测报告：英文下 Thinking...
   不在块内）。且该文件注释自认维护风险：新增 agentLoop 文案必须人肉同步前缀集合。
2. **blockId 不稳定**：块 id 为 `block-${起始下标}-${长度}`，纯位置信息。历史上限放开为
   不限量 + 支持单条删除后，任何裁剪/删除都会让下标平移，IndexedDB 里持久化的
   展开/收起偏好会错位到别的块。

## §2 方案（业界惯例：创建时打标，渲染时读标）

消息在**创建时刻**携带任务元数据，渲染层不再猜文本：

1. `MessageLog` 新增可选字段 `loopId?: string`——产生该消息的任务 ID；
2. `useAIEngine.addMessage` 在 `activeLoopId` 非空时为 **system 类型**消息自动盖上
   `loopId`（单一注入点，未来新增文案零维护，根治语言耦合；非 system 类型不盖章，
   ai-chat / user / error 维持独立气泡语义不变）；
3. `useTaskBlocks` 分组依据从"前缀匹配"改为"同 `loopId` 的连续 system 消息合并为一块"，
   块 id 直接用 `block-${loopId}`（任务 ID 天然稳定，裁剪/删除不错位）；
4. **旧消息兼容**：无 `loopId` 的历史消息（含旧 IndexedDB 记录）回退到原前缀匹配
   （taskBlockPatterns 降级为 legacy 兼容层，仅服务旧数据；旧持久化偏好按位置 id
   继续命中旧块）。

## §3 边界确认

- 停止路径 `stopAgentLoop`：`addMessage('engine.stopped')` 先于 `cleanup()`（activeLoopId
  尚在）→ 盖章成立，"已停止当前任务"仍进块，与旧行为一致；
- 循环内的落盘失败微任务警告（`warn.persistFailed`）：盖章后进块——旧行为是独立气泡
  且会把块切成两半，新行为更合理；
- 斜杠命令 / 录屏回调等循环外 system 消息：activeLoopId 为空 → 不盖章 → 独立气泡，
  与旧行为一致；
- `emitAIChat` / user / error 类型：不参与分组，行为不变；
- 持久化：`loopId` 随消息对象整体落 IndexedDB，旧记录缺字段按 undefined 处理，无迁移。

## §4 明确不做（v1）

- 旧 blockExpandedStore 位置 id 偏好迁移到 loopId（旧条目变死数据，量小无害，不加复杂度）；
- 块标题/预览逻辑变更（`task.title` 词条与 lastPreview 截断保持原样）。

## §5 实施记录

2026-12-01 按 §2 完成：①`types/ai.ts` MessageLog 增 `loopId?: string`；②`useAIEngine.addMessage`
单一注入点盖章（`type === 'system' && activeLoopId 非空` 时写入，未来新增文案零维护）；
③`useTaskBlocks` 分组改为「同 loopId 连续 system 合块、块 id = `block-${loopId}`」，无
loopId 消息回退 legacy 前缀匹配 + 位置 id，两条路径互不吞并（带标记消息会打断 legacy
块、无标记消息会打断新块）；④`taskBlockPatterns.ts` 降级为 legacy 兼容层（仅服务旧
IndexedDB 记录，注释更新）。验证：tsx 直接 import 真实 useTaskBlocks 跑 7 场景仿真
（英文进块/块 id 用 loopId/活动任务自动展开/legacy 中文仍成块/legacy 英文维持气泡/
双任务分两块/新旧消息互不打断成三块）全过；prettier / type-check / eslint /
check-i18n / build（含 check-dist 门禁）全绿。真机待验：切到 English 界面跑一次任务，
Thinking... 等过程消息应全部收入【本次任务】块；旧中文历史块折叠偏好不受影响。
