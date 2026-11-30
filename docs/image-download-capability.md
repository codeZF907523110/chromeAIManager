# 页面图片下载能力补全（快照 src/href + browser_list_images + browser_evaluate）

> 状态：已实施（2026-11-24；验证套件全绿，真机回归待用户验收）
> 背景：用户让 AI 下载页面图片，AI 扫完页面后报告"快照只能看到图片元素本身，拿不到
> src，下载命令必须有地址才能触发"。经核实这是**能力缺口**而非模型偷懒：无障碍树
> 路线的快照从不携带 src/href，工具白名单里也没有任何能让 AI 查到 URL 的通道。

## 1. 现象与根因

**现象**：用户在图片页说"直接下载"，AI 全页扫描（含 iframe）后只能如实报告拿不到
图片地址，`downloads_download` 无法被调用。

**根因（三层叠加，任一层都断链）**：

1. **快照采集不含 src/href**：`AccessibilityNode`（`src/content/dom-perception.ts:6`）
   只有 role/name/ref/value 等决策字段——这是 §"传输瘦身"（dom-operation-architecture.md
   14.1）的刻意设计，img 的 name 是 alt 文本，src 从未进入 AI 视图。Playwright 的
   aria snapshot 同样不输出 src。
2. **无属性提取通道**：工具白名单里没有对标 Playwright MCP `browser_evaluate` 的通用
   执行工具，AI 即使想主动查也没有路径。
3. **CSS 背景图 / 内联 SVG 天然盲区**：它们不是 `<img>` 元素，无障碍树里根本不出现。

`downloads_download` 本体（commands.ts 注册 + executor `chrome.downloads.download`）
是完好的，断链只在"URL 获取"一环。模型宁可如实报告也不编造 URL 的行为是正确的，
应当保留并补齐能力。

## 2. 业界方案

| 做法                     | 出处                          | 说明                                                         |
| ------------------------ | ----------------------------- | ------------------------------------------------------------ |
| aria 快照不带 src        | Playwright MCP                | 快照保持精简；URL 类需求靠通用执行工具按需查询                |
| `browser_evaluate`       | Playwright MCP / DevTools MCP `evaluate_script` | 在页面上下文执行 JS 表达式读任意信息                          |
| 语义检索 / 资源列表类专项工具 | Playwright `getByRole`、browser-use | 概览负责"看"、按需检索负责"查"，被裁剪的元素可找回（本项目问题 15 已确立该原则） |

**选型**：三招组合——快照直接带 src/href（最高频场景零额外步数）+ `browser_list_images`
专项工具（覆盖 CSS 背景图与不可下载资源盘点）+ `browser_evaluate`（兜底查任意信息）。
不做截图 + 视觉模型的方案（token 贵、拿不到 URL，项目既定路线已排除）。

## 3. 设计

### 3.1 快照带 src/href（`dom-perception.ts`）

- `AccessibilityNode` 新增可选字段 `src?: string`（img）、`href?: string`（a）。
- `traverseNode` 采集时经 `normalizeResourceUrl()` 归一化：
  1. 相对 URL 用 `new URL(raw, location.href).href` 绝对化（下载需要绝对地址）；
  2. `data:`/`blob:` 开头只给前缀标记（如 `data:image/png;base64,…[内联数据 12KB，
     不可直接下载]`）——内联值动辄数十 KB，回灌会爆 token，且 blob URL 跨上下文
     不可下载，如实标注比回灌半截数据诚实；
  3. http(s) URL 超 300 字符截断加 `…`。
- `toSlimNode` 透出 src/href（升级为决策字段）；`serializeAINodes` 行内追加
  `src="…"` / `href="…"`（复用 toLineSafeText 转义）。
- token 可控性：只有 img/a 行变长，既有 120 总量 + 每 role 预算 20 两层收口不变；
  折叠后的 img 仍可通过 browser_find 找回（find 匹配 name/value，**不**匹配 src/href，
  避免长 URL 引入模糊匹配误召回——明确不做）。

### 3.2 `browser_list_images` 专项工具（`dom-perception.ts` 新增 `listImageResources()`）

盘点页面全部图片资源，专供"下载图片"场景：

| 来源               | 处理                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------- |
| `<img>`            | src 绝对化 + alt + naturalWidth×Height；`data:`/`blob:` src 不进列表、计入 inlineDataCount |
| CSS background-image | 遍历元素上限 3000 个，`getComputedStyle(el).backgroundImage` 提取 `url(...)`，按 URL 去重记出现次数 |
| 内联 `<svg>`       | 只计数（svgCount），无 URL 不可直接下载                                                   |

- 返回 `{ baseUrl, imagesText, imgCount, cssBgCount, svgCount, inlineDataCount, truncated }`，
  imagesText 为逐行文本（`- img "alt" 800×600 src="https://…"` / `- css-bg 1920×1080
  src="https://…"(出现3次)`），复用行安全转义；上限 100 行超出截断标记。
- 实施增补：支持可选 `query` 参数（匹配地址或 alt，大小写不敏感包含匹配）——图片
  很多时 AI 可过滤缩小范围，对齐 browser_find 的"按需检索"先例。
- 链路：messages.ts `LIST_IMAGES` → content/index.ts case（走既有 enabled 门禁 +
  兜底注入链路）→ executor `browser_list_images: 'LIST_IMAGES'` 映射 + executeCommand
  case → commands.ts 注册（遵循问题 15 教训：SW executor 与 shared/commands.ts 两处
  必须同时登记）。

### 3.3 `browser_evaluate` 只读执行（新文件 `src/content/evaluate.ts`）

- 参数 `{ script }`，content script isolated world 执行：
  `new Function('return (' + script + ')')()`——表达式形态（IIFE 亦可多语句），
  结果 JSON 序列化返回。isolated world 能读 DOM/计算样式、碰不到页面 JS 闭包变量。
- **只读黑名单**（执行前静态校验，命中返回 `READONLY_VIOLATION` + 说明）：
  `fetch(`、`XMLHttpRequest`、`WebSocket`、`import(`、`chrome`/`browser` 命名空间、
  `localStorage`/`sessionStorage`/`indexedDB`、`document.cookie`、`eval(`、`new Function`、
  `document.write`、`location.href|assign|replace|reload`、`window.open`、`postMessage`。
  目标：拦住提示词注入诱导的联网外传/存储写/导航/凭据读取。
- **如实声明的边界**：静态黑名单非硬边界（字符串动态拼接可绕过）；同步死循环无法
  中断（`while(true)` 会卡页面）——Playwright MCP / DevTools MCP 的 evaluate 同款
  限制。缓解：AI 提示词约束只读 + script 原文在 JSON 里对用户透明可见。
- sanitize 特判：`browser_list_images` 的 imagesText 与快照同级放宽到 8000 字符、
  `browser_evaluate` 的查询结果放宽到 4000 字符（通用 500→200 截断会毁掉逐行清单/
  查询结果），数组截断维持各自默认。

### 3.4 提示词（`prompts.ts`）

- 手写「可用工具」段追加两工具的用法说明（与 browser_find 同模式；registry 注册后
  「其他可用命令」段自动派生，无需额外处理）。
- 「快照阅读方法」补一句：img 行带 `src="…"`、link 行带 `href="…"`，可直接取用。
- 操作原则追加两条：
  - **20. 下载页面图片标准流程**：①快照/browser_find 结果里的 img 行直接拿 src →
    ②没有 img 行或需 CSS 背景图时 browser_list_images → ③downloads_download 逐张
    下载（filename 按图片语义命名）。`data:`/`blob:` 内联图与内联 SVG 不可直接下载，
    如实告知用户右键另存，**禁止编造 URL**。
  - **21. browser_evaluate 只读原则**：仅用于读取专用工具查不到的信息（任意属性/
    计算样式/meta 等），专用工具能完成的禁止用 evaluate 绕路；禁止修改页面、发请求、
    读写存储（引擎黑名单会拒绝）。

### 3.5 类型与分发

- `types/ai.ts`：AIResponse action 联合新增 `browser_list_images`、`browser_evaluate`
  （插在 browser_reload 与 browser_tab_list 之间，保持分组）。
- `downloads_download` 与 executor 下载实现**零改动**（http(s) 图片 URL 在既有
  `<all_urls>` host permission 下直接可下）。

## 4. 改动清单

| # | 文件                                | 改动                                                                                                                    |
|---|-------------------------------------|-------------------------------------------------------------------------------------------------------------------------|
| 1 | `src/content/dom-perception.ts`     | AccessibilityNode + src/href；traverseNode 采集（normalizeResourceUrl 绝对化/标记/截断）；toSlimNode、serializeAINodes 透出；新增 listImageResources() |
| 2 | `src/content/evaluate.ts`           | 新建：只读黑名单 + 表达式求值 evaluateReadOnly()                                                                        |
| 3 | `src/content/messages.ts`           | + `LIST_IMAGES` / `EVALUATE` 消息类型                                                                                   |
| 4 | `src/content/index.ts`              | + LIST_IMAGES / EVALUATE case（分流到 listImageResources / evaluateReadOnly）                                           |
| 5 | `src/service-worker/executor.ts`    | BROWSER_TOOL_TO_MESSAGE +2 映射；executeCommand +2 case                                                                 |
| 6 | `src/shared/commands.ts`            | 注册 browser_list_images / browser_evaluate（slots + description）                                                      |
| 7 | `src/types/ai.ts`                   | action 联合 +2                                                                                                          |
| 8 | `src/shared/prompts.ts`             | 工具说明 +2、快照阅读方法补 src/href、操作原则 +20/21                                                                   |
| 9 | `src/composables/useAIEngine.ts`    | sanitizeResult：browser_list_images 文本 8000 / browser_evaluate 4000 特判                                              |
| 10 | `docs/dom-operation-architecture.md` | 工具分类表/参考资料同步两新工具（修订节）                                                                               |

i18n：**无新增词条**——content script 侧错误文案按现状用中文字面量（'READONLY_VIOLATION'
说明文案同 executeClick 的 'Ref 无效' 模式），SW 侧无新错误码文案。

## 5. 自查

- **既有消费方零影响**：src/href 是新可选字段；scanCurrentPage（消费 nodes 数组）、
  verifyPredict（JSON 关键词匹配）、browser_find（只匹配 name/value）行为不变；
  findElementByRef 走本地全量缓存，与瘦身字段无关。
- **token 可控**：src/href 只加在 img/a 行；120/20 双层收口不变；foldStaleSnapshots
  仍只保留最新一份整页 dump；list_images 逐行文本上限 100 行、evaluate 结果 4000 字符。
- **链路一致性**：LIST_IMAGES/EVALUATE 复用既有 enabled 门禁、sendToContentScript
  WithInjection 兜底注入、mapContentScriptResponse 通用映射，无特殊路径。
- **登记完整性**（问题 15 教训）：SW executor 与 shared/commands.ts 同时登记；提示词
  「其他可用命令」由 registry 自动派生，isAiCallableIntent 白名单自动放行。
- **安全边界如实**：黑名单是第一道闸非硬边界、死循环不可中断，文档与提示词均如实
  写明；script 原文对用户透明。
- **不编造原则保留**：data:/blob:/svg 明确标注"不可直接下载"，引导如实告知用户，
  与本次用户表扬的"诚实报告"行为一致。

## 6. 验证

1. prettier / type-check / eslint / check-i18n / build 全绿；
2. 真机回归（普通图片页）：发送"下载页面上的图片" → AI 从快照 img 行拿 src →
   downloads_download 成功落盘；
3. 真机回归（CSS 背景图页）：browser_list_images 能列出背景图 URL 并可下载；
4. browser_evaluate：`document.title`、`getComputedStyle` 查询正常返回；传
   `fetch('https://x')` 返回 READONLY_VIOLATION 拒绝；
5. data:/blob: 图片：list_images 计入 inlineDataCount，AI 如实告知不可直接下载；
6. 既有回归：browser_snapshot/find/click/type 行为不变（src/href 为纯增量字段）。
