# 对话上下文延续方案（跨轮次记忆）

> 状态：已实施（2026-11-16）
> 日期：2026-11-16
> 背景：用户反馈「上一次的对话下一次问的时候就不记得了，完全没有上下文能力」。

## 1. 需求

连续提问时 AI 能记住之前轮次的内容：

- 「把窗口 A 的 XX 标签移到窗口 B」→ 任务完成 →「刚才那个标签现在在哪？」→ AI 应知道"刚才"指什么
- 重启侧边栏后，新问题仍能引用之前的对话内容

## 2. 现状问题盘点（根因）

| # | 问题 | 位置 | 说明 |
|---|---|---|---|
| 1 | **以 `done` 结束的任务轮次不保存上下文** | `useAIEngine.ts` agentLoop | `conversationMessages` 只在 `chat`/`ask` 结束时赋值；`done`（正常完成的工具任务，最常见情形）不保存，且 `done` 路径的 `cleanup()` 还会显式清空它。下一轮 `messages = [system, user]` 从零开始 |
| 2 | **持久化消息只给 UI 显示，从不回喂模型** | `loadPersistedMessages` | IndexedDB 的 100 条消息只渲染气泡，组装模型请求时完全没用它——重启后「界面记得、模型失忆」 |
| 3 | **内存态 + 5 分钟 sessionStorage 恢复条件苛刻** | `recoverContext` | `conversationMessages` 是页面 ref，侧边栏关闭即丢；sessionStorage 恢复要求 `planTracker` 非空且 5 分钟内，纯聊天轮次永远恢复不了 |

## 3. 业界方案调研结论

对话式产品（ChatGPT / Claude / Cursor 等）的通用做法：

- **每轮请求都带对话历史**，历史从持久化存储重建，而非依赖内存
- **system 提示词每轮重建**（本项目的浏览器上下文实时变化，更必须如此）
- **长度控制**：只带最近 N 轮，超限从最旧整轮丢弃（不做摘要压缩，第一版从简）

**决策**：从已持久化的 `messageLog` 重建历史（`user` → user 轮，`ai-chat` → assistant 轮）。
`ai-chat` 存的正是给用户看的干净 markdown 回复，**不含工具中间态 JSON**——比复用
agent loop 的完整 transcript 更省 token，且信息足够（最终回复已总结任务结果）。

## 4. 总体设计

### 4.1 历史重建函数 `buildHistoryFromLog`

```
输入：messageLog（已从 IndexedDB 加载）
过滤：只取 type === 'user' | 'ai-chat'；system/error 步骤日志不进历史
排除：最后一条 user 消息（handleSubmit 先把本轮指令写入 log 再进 agentLoop，
      不排除会与本轮【用户指令】重复）
截断：从最新往旧收集，超过 HISTORY_MAX_MESSAGES(20) 条或累计超过
      HISTORY_MAX_CHARS(20000) 字符即停（两个上限都在 shared/constants.ts）
合并：相邻同角色的消息合并为一条（斜杠命令等场景可能产生连续同角色消息，
      合并后兼容性更好）
输出：ChatMessage[]（不含 system，system 由 agentLoop 每轮重建置顶）
```

### 4.2 agentLoop 组装变更

```ts
if (conversationMessages.value) {
  // 既有路径不动：chat/ask 中断续传，复用完整 loop transcript
  messages = [...conversationMessages.value]
  messages[0] = { role: 'system', content: systemPrompt }
  messages.push({ role: 'user', content: '【用户指令】\n' + userText })
} else {
  messages = [
    { role: 'system', content: systemPrompt },
    ...buildHistoryFromLog(),          // ← 新增：从持久化 log 重建历史
    { role: 'user', content: '【用户指令】\n' + userText },
  ]
}
```

### 4.3 明确不做的事（边界）

- **不动 chat/ask 的 `conversationMessages` 续传路径**：`ask` 后的"继续"仍复用完整
  transcript（含工具结果），精度最高；本方案只补「else 分支从零开始」的缺口
- **`done` 路径不保存 `conversationMessages`**：`cleanup()` 会清空它，且完整 transcript
  含大量工具快照（重、贵）；重建路径的「最终回复」已足够回答"刚才做了什么"
- **不做历史摘要压缩**：第一版从简，20 条/20k 字符上限已控制成本；后续可演进
- `/clear` 清空对话时 messageLog 与 conversationMessages 一起清，历史自然归零（既有行为）

## 5. 改动文件清单

| 文件 | 改动 |
|---|---|
| `src/shared/constants.ts` | 新增 `HISTORY_MAX_MESSAGES = 20`、`HISTORY_MAX_CHARS = 20000` |
| `src/composables/useAIEngine.ts` | 新增 `buildHistoryFromLog()`；agentLoop else 分支注入重建历史 |

## 6. 测试要点

1. 任务完成（done）后追问「刚才做了什么」→ AI 能引用上一轮结果
2. 纯聊天后追问 → 上下文延续（既有 chat 路径 + 重建路径都验证）
3. 重启侧边栏后追问 → 仍记得之前的对话（IndexedDB 重建）
4. 历史超过 20 条/20k 字符 → 只带最近部分，请求正常（不超模型上下文）
5. `/clear` 后提问 → 无历史
6. 斜杠命令（如 /help）的回复进入历史后不破坏请求格式
7. lint / type-check / build 三绿

## 7. 持久化容量上限 100 → 500：过程气泡挤占真实对话（2026-11-27）

### 7.1 现象

用户反馈"聊天记录过多时顶部数据丢失"。核查：`DEFAULT_MAX_MESSAGES = 100` 的计数
包含所有 system 过程气泡（思考中/💭思考/[N]✓ 步骤摘要），agent loop 每步产生 2-3
条——一个 10 步任务写掉 30+ 条，真实对话（user/ai-chat）很快被 trimOldest 挤出
IndexedDB；重开侧边栏从 DB 加载，顶部即丢失。100 的默认值定于 agent loop 步骤
气泡机制之前，未考虑其消息密度。

### 7.2 修复方案

`DEFAULT_MAX_MESSAGES` 100 → 500。理由：IndexedDB 存几百条小消息无压力（无
体积顾虑）；trimOldest 的 getAll 每次追加执行一次，500 条量级无性能问题；已有
setMax 设置的用户不受影响（getMaxFromDB 读存储值优先，默认值只影响未设置的）。

### 7.3 明确不做

- system 过程气泡不持久化/不计数——重开面板会丢任务执行轨迹，行为变化大，不做；
- 跨轮回喂上限（20 条/20K 字符）与任务内压缩预算（80K 字符）——这两层是发给模型
  的 token 预算（④ 模型 128K 上下文内的安全边际），与"记录丢失"是两回事，维持现状。

### 7.4 实施记录

（待实施后回填）

2026-11-27 按 §7.2 完成：message-store.ts 的 DEFAULT_MAX_MESSAGES 100 → 500（注释
指向本节）；顺带删除 constants.ts 中无任何引用的同名死副本（第一版去冗余）。验证：
prettier / type-check / eslint / check-i18n / build（含 check-dist 门禁）全绿。
注意：已被 trim 删除的历史消息无法找回（IndexedDB 已物理删除）；本次修复只保证
今后 500 条内的记录不再丢失。

## 8. 容量限制移除 + 按对话轮边界裁剪（2026-11-27，用户二连问）

### 8.1 用户反馈

1. 500 条也偏小，能不能不要这个限制？
2. 截断有时只删了输入（user），回复（ai-chat）还在——孤立的回复看着奇怪。

### 8.2 修复方案

| # | 改动 | 说明 |
| --- | --- | --- |
| 1 | `DEFAULT_MAX_MESSAGES` 500 → **0** | `trimOldest` 既有语义 `max<=0` 直接返回（不裁剪），0 即"不限"；setMax 无任何调用方（无设置入口），默认值即实际生效值 |
| 2 | `trimOldest` 按对话轮边界裁剪 | 算出超限的 toDelete 后，把**留存记录开头连续的非 user 消息**（被删 user 的回复与过程气泡）一并纳入删除——留存的日志永远以 user 消息开头，不再出现孤立回复。仅对显式设置了上限的场景生效（默认不限后本分支不触发，属机制正确性兜底） |

### 8.3 方案自查

1. **不限量的代价**：消息为纯文本/组件描述，IndexedDB 存数千条无压力；list() 全量
   加载 + v-for 渲染在数千条量级可接受；超长历史的分页/懒加载属 v2（明确不做）；
2. **轮边界裁剪的边界情形**：开头连续多条 ai-chat（历史上多轮 user 被删）会被一次
   清到下一个 user；全日志无 user（纯 system 开头）极端情形下逐条扩展到列表尽头即
   自然停止，无死循环；
3. **与跨轮回喂的协同**：buildHistoryFromLog 从裁剪后的日志取 user/ai-chat，日志以
   user 开头保证重建历史不会以孤立的 assistant 消息开头（API 兼容性更好）；
4. append 每次的 getAll 开销量不变（裁剪仅在超限时执行）。

### 8.4 明确不做

- 历史消息分页/虚拟滚动（v2 性能议题，当前量级无必要）；
- 已被旧逻辑删掉的消息找回（物理删除，无法恢复）。

### 8.5 实施记录

（待实施后回填）

2026-11-27 按 §8.2 完成：①DEFAULT_MAX_MESSAGES 500 → 0（不限量，注释指向本节）；
②trimOldest 增加轮边界扩展——超限算出 cut 后向后吞掉开头连续非 user 消息，留存
日志恒以 user 开头。验证：轮边界裁剪独立仿真 5 场景全过（截断点落 ai-chat 连带删
到下一 user / 恰为 user 不扩展 / max=0 不限量 / 未超限不动 / 全非 user 清到尽头无
死循环）；prettier / type-check / eslint / check-i18n / build（含 check-dist 门禁）
全绿。默认不限量后轮边界裁剪仅在显式设上限时生效（setMax 当前无调用方，属机制
正确性兜底）。
