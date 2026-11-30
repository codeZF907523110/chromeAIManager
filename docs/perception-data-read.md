# 感知层数据读取通用化方案（browser_read_region + find 兜底 + CDP evaluate 降级）

> 2026-11-25 · 起因：fuxi 元数据平台对象列表页实测"梳理列表 → 导出 Excel"失败（docs/page-export-pdf-office.md §11）。
> 用户判定：这是通用性问题而非表格孤例——感知层"只为操作而建"，任何"读数据"场景都会撞同一堵墙。

## 1. 根因（代码证据链）

| 位置                         | 机制                                                 | 后果                                                                     |
| ---------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ |
| `dom-perception.ts` 采集门限 | 只采集**交互元素**（a/button/input + 交互 role）     | 表格单元格、卡片字段、段落等纯文本容器不产生节点——数据整体不可见         |
| `isHiddenSubtree`            | `aria-hidden="true"` 子树整体剪枝                    | 组件库常用 aria-hidden 的结构整块不可见                                  |
| `MAX_ELEMENTS = 500`         | 快照硬上限                                           | 数据密集页最先截断数据区                                                 |
| `findNodesByText`            | 在同一棵剪枝后的树上搜（`captureAccessibilityTree`） | 快照看不见的 find 也搜不到，无兜底                                       |
| `browser_evaluate`           | isolated world `new Function` 受页面 CSP 管辖        | 严格 CSP 页（script-src 无 unsafe-eval）直接拒绝，唯一"任意读取"通道失效 |

## 2. 业界参照与选型

- **Playwright MCP / Chrome DevTools MCP**：概览（aria snapshot / aa-tree 分页）定位 + 按需展开 + CDP `Runtime.evaluate` 兜底。本方案对齐该分层：L1 区域展开、L2 召回兜底、L4B CDP。
- **CDP（chrome.debugger）**：当初因调试黄条被否决（与产品定位冲突）。用户决策重议采纳——采用**闪现策略**：只在严格 CSP 页面的 evaluate 调用期间 attach→求值→立即 detach（毫秒级），其余时间零横幅；正常页面走原 content script 求值链路完全无感。
- **userScripts API**（Chrome 135+ 自定义 CSP world）：可免横幅解决任意求值，但需新权限 + 用户开开发者模式，作为 v2 备选记录。

## 3. L1 browser_read_region（通用区域读取）

**契约**：`browser_read_region` `args: { ref: string, up?: number }`

- `ref`：快照/find 结果中的任意 `[ref=eN]`；
- `up`：向上取 N 层祖先作为读取区域（0-6，默认 2——ref 常指向行内链接，默认读它所在的行/卡片）。

**content script 采集**（`src/content/region-read.ts`，复用 `findElementByRef`/`isInteractive`）：

- 剪枝规则**只按未渲染**（`display:none`）——**不剪 aria-hidden**：数据读取场景要看见组件库藏在 aria-hidden 里的内容（与操作型快照的语义剪枝刻意不同）；
- 行格式：`tr` 合并为一行 `a | b | c`（表格/列表行的通用形态）；交互元素复用快照行格式（`- role "name" [ref]`）；h1-h6 → `## 文本`；其余纯文本容器输出自身直接文本；
- 字符上限 6000（低于 sanitize 长文本档 8000），超限标 `truncated`；
- 返回 `{ url, ref, up, text, truncated }`，走默认消息通道（SW 零特判）。

## 4. L2 find 文本召回兜底

- 触发条件：acc 池命中为空时（代码注释"文本命中是召回底线"的本意，此前未实现）；
- 兜底检索：全文档找**最深命中元素**（textContent 含关键词且无子元素再命中），只要求未渲染剪枝（**不剪 aria-hidden**、不要求交互），可见（rect>0）；
- 伪节点：role=`text`、name=命中处 ±40 字符摘录、带 xpath 与新增 ref（续接快照计数，写入 snapshotCache → `findElementByRef` 可解析 → 可直接喂 `browser_read_region`）；
- 上限复用 `MAX_FIND_MATCHES`。

## 5. L4B CDP evaluate 降级

- **安全模型**：① 只读黑名单（从 content/evaluate.ts 抽到 `src/shared/evaluate-guard.ts`，content 与 SW 共用，CDP 通道独立再查一道）；② `chrome.debugger.sendCommand` **仅允许 `Runtime.evaluate`** 一个方法（白名单，杜绝误用其它 CDP 域）；③ 表达式包 try/catch + JSON 序列化，与 content 路径同形态（`result.result`）。
- **生命周期**：attach(1.3) → Runtime.evaluate（returnByValue）→ finally detach；detach 兜底防"步骤超时后横幅滞留"。
- **降级链**：content 求值（无横幅）→ `EVAL_CSP_BLOCKED` → CDP 闪现求值 → CDP 失败（其它调试器占用等）→ `EVAL_DEBUGGER_FAILED` 结构化错误 + 改路建议。AI 对降级无感，行为无需变化。
- manifest 新增 `debugger` 权限（安装时 Chrome 会提示"读取和更改您在所有网站上的数据"级别警告，属产品决策已确认）。

## 6. 改动清单

| #   | 文件                                   | 改动                                                                        |
| --- | -------------------------------------- | --------------------------------------------------------------------------- |
| 1   | `docs/perception-data-read.md`         | 本文档                                                                      |
| 2   | `src/shared/evaluate-guard.ts`（新）   | 只读黑名单 + `findEvaluateViolation`（content/SW 共用）                     |
| 3   | `src/content/evaluate.ts`              | 黑名单改为 import 共享模块（行为不变）                                      |
| 4   | `src/content/region-read.ts`（新）     | `readRegion(ref, up)`                                                       |
| 5   | `src/content/dom-perception.ts`        | find 兜底检索 + 导出 `isInteractive`                                        |
| 6   | `src/content/messages.ts` / `index.ts` | `READ_REGION` 消息 + handler                                                |
| 7   | `src/service-worker/executor.ts`       | evaluate 分支（CSP → CDP 降级）+ `cdpEvaluate` + `browser_read_region` case |
| 8   | `src/env.d.ts`                         | chrome.debugger 类型                                                        |
| 9   | `manifest.json`                        | +`debugger` 权限                                                            |
| 10  | `src/shared/commands.ts`               | `browser_read_region` 命令                                                  |
| 11  | `src/shared/prompts.ts`                | 工具行 + 原则 18 补 read_region 正路                                        |
| 12  | `src/locales/*.json` ×4                | CDP 失败文案 keys                                                           |
| 13  | 本文档                                 | 实施记录                                                                    |

## 7. 自查（方案审查）

1. **不影响既有**：find 兜底仅在 acc 池为空时触发（非空行为不变）；read_region 为纯新增命令；evaluate 正常页路径零变化（CDP 只在 EVAL_CSP_BLOCKED 时触发）。
2. **token 经济**：快照概览保持精简不变，读取按需展开（6000 字符上限）；这正是 Playwright MCP "概览定位 + 按需展开"的分层，避免把快照上限盲目调大。
3. **安全**：CDP 通道黑名单独立复查 + Runtime.evaluate 方法白名单 + finally detach；不暴露其它 CDP 域（不碰 Network/Cookies）。
4. **横幅体验**：仅严格 CSP 页 evaluate 期间闪现，毫秒级；文档如实记录。
5. **帧范围**：read_region / CDP evaluate 均主帧（与 evaluate 现状一致）；iframe 数据留待需要时扩展。

## 8. 明确不做（v1）

- userScripts 增强模式（v2 备选）；
- read_region 支持 iframe 内目标（ref 解析现状即主帧；跨域帧的 ref 带 f 前缀，read_region 收到时如实报"无法解析"不误读）；
- find 兜底的模糊/拼音匹配；
- read_region 结果不纳入 foldStaleSnapshots 折叠：数据的目的就是进上下文供引用/sheets 生成，折叠会毁掉数据；单次 6000 字符 ≤ find 的 8000，经济性持平。**大量行数据（整表导出）应走 export_excel source 直取（不经过模型上下文），逐行 read_region 只适合点读**。

## 9. 验证清单

1. 静态：prettier / type-check / eslint / check-i18n / build 全绿；
2. 手动（重载后）：fuxi 对象列表页 `browser_find` 搜行文本 → 命中（L2）；对命中 ref `browser_read_region` → 得到行结构化文本（L1）；`browser_evaluate` 在该页成功返回（L4B CDP 降级，横幅闪现后消失）；普通页面 evaluate 不触发横幅；既有 click/type/find 回归正常。

## 10. 实施记录

2026-11-25 实施完成，与 §6 清单一一对应。静态验证：prettier / type-check / eslint / check-i18n（568 keys）/ build 全绿；主包 296.09 kB（本次新增约 +2 KB，重依赖仍在按需 chunk）。

### 10.1 与方案的差异（实施中修正）

| 项              | 方案原文                 | 实际实施                                                                                      | 原因                                                                                                                |
| --------------- | ------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| sanitize 回灌档 | 未提及                   | `browser_read_region` 加入 useAIEngine.sanitizeResult 的长文本档（8000）                      | 通用 500→200 截断会把 6000 字符的区域文本毁掉——链路审查时发现，不修整个 L1 无效                                     |
| 交互元素行下探  | "交互元素输出快照行格式" | 行内容**有信息量**（名称/值/语义 role）才停；无名 generic 交互元素（tabindex=0 容器）继续下探 | isInteractive 含 `tabIndex >= 0`，滚动区/卡片容器常带 tabindex——原设计会输出零信息 `- generic` 行并吞掉整棵子树文本 |
| find 兜底可见性 | "只要求未渲染剪枝"       | 0×0 rect 过滤（等效 display:none）                                                            | getComputedStyle 逐元素开销大，rect 判定零成本且语义等同                                                            |

### 10.2 关键落点

- `src/shared/evaluate-guard.ts`：黑名单 + `findEvaluateViolation`，content 与 SW CDP 通道共用（双通道独立校验，杜绝旁路）；
- `src/content/region-read.ts`：`readRegion(ref, up)`，display:none 剪枝（不剪 aria-hidden）、tr 合并行、`##` 标题、6000 字符上限、末行截断说明、EMPTY_REGION 结构化错误；
- `dom-perception.ts`：`collectTextFallbackMatches`（最深命中递归，仅下探命中子树；伪节点 role=text + 摘录 ±40 字符 + ref 续接 totalElements 写入 snapshotCache）；导出 `isInteractive`/`getRole`/`getAccessibleName`/`toLineSafeText` 供 region-read 复用（无重复实现）；
- `executor.ts`：EVALUATE 分支在 content 返回 EVAL_CSP_BLOCKED 时调 `cdpEvaluate`（黑名单复查 → attach 1.3 → `Runtime.evaluate` 白名单方法 → returnByValue → finally detach）；`__evaluateError` 回传求值异常（与 content 通道同形态 result.result）；成功附 `sw.evaluateDebuggerFallback` 降级说明（用户知情）；
- 受限页（chrome://）不触发 CDP：content 注入先失败走 CONTENT_SCRIPT_ERROR，闪现链路不会被调起；
- 帧 ref（`f5:eN`）传入 read_region 时解析不到结构化错误返回（不会误读主帧同号元素）。

### 10.3 复查记录（自查通过项）

1. find 非空命中行为零变化（兜底仅 `hit.length === 0` 触发）；read_region 纯新增；evaluate 正常页路径零变化；
2. 消息链路：READ_REGION 走 executor 默认主帧路径（args 原样透传），content handler 按消息联合类型收窄；SW find iframe 聚合分支与伪节点 count 兼容；
3. snapshotCache 原地追加伪节点后 findElementByRef 的 url 守卫仍生效（同页可解析、跨页失效）；
4. CDP 失败两处（attach/求值）均返回 EVAL_DEBUGGER_FAILED + 禁止重试建议；detach 兜底防黄条滞留；
5. i18n ×4 locales 全同步（+4 keys），check-i18n 门禁通过；
6. 提示词三处更新：find 行补兜底说明、新增 read_region 工具行（含"find → read_region"标准链路）、evaluate 行改为自动降级说明 + 原则 18 补展开正路。

### 10.3.1 第二轮逐行审查修正（2026-11-25）

全量逐行复审后修正 3 处：

| #   | 位置                 | 问题                                                                                    | 修正                                                                                                                                |
| --- | -------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1   | region-read pushLine | 超预算的行被**整行丢弃**——单个超长 td 会让首行即截断、区域零数据（只剩截断标记）        | 余量 >80 字符时输出截半行再截断，超长单元格不再整行丢失                                                                             |
| 2   | dom-perception 兜底  | 节点构建处提前 `break`（上限 10）→ `truncated` 永远 false，页面还有更多匹配时 AI 不知情 | 去掉本函数的节点上限，截断统一由 findNodesByText 既有收口点按 `hit.length > MAX_FIND_MATCHES` 判定（与 acc 路径同一点，单一截断点） |
| 3   | executor cdpEvaluate | `__evaluateError` 哨兵字段有理论碰撞面：脚本合法返回含同名键的对象会被误判为求值异常    | 改为带标签 JSON 信封 `{ok:1,v}` / `{ok:0,e}`——值包在 v 字段，结构上不可能与信封混淆；信封不可解析按 EVAL_DEBUGGER_FAILED 处理       |

审查确认的既有行为（非本轮引入，保持不动）：

- browser_* 工具失败时 useAIEngine 会附"脚本返回 undefined…补 return"提示（HEAD 基线已有，所有 browser_* 工具一致，read_region 失败语义相同）；
- 兜底检索只扫主文档 body 不扫同源 iframe 文本（兜底是增量召回，acc 池仍覆盖 iframe 交互元素；iframe 纯文本留待需要时扩展）；
- find 兜底摘录 idx 不可能为 -1（keyword 非空白、匹配位置必在 trim 区内）。

### 10.4 遗留（真机待验）

- §9 手动清单需在 chrome://extensions 重载后于 fuxi 页实测（本轮仅静态验证）；
- userScripts 增强模式（免横幅任意求值）维持 v2 备选。

## 12. 附：真机事件——导航命令死锁修复（2026-11-25）

### 12.1 事件

重载扩展（新 manifest 带 debugger 权限）后，在**未刷新的旧 fuxi 标签页**上执行"梳理列表导出 Excel"：三步全灭于 `[CONTENT_SCRIPT_ERROR] Content Script 未响应`——①browser_snapshot ②刷新页面 ③重新导航。AI 连续 3 步失败自动停止。

### 12.2 根因

1. **环境诱因**：扩展重载后，已打开标签页里的旧 content script 变孤儿（runtime 断开）。自动注入兜底（sendMessage 失败 → executeScript → 重发）理论可自愈，但正撞上页面导航/销毁窗口期时竞态失败。
2. **结构缺陷（关键）**：NAVIGATE/RELOAD/BACK/FORWARD 四个导航命令**本身经由 content script 转发**（`window.location.reload()` 后紧跟 `sendResponse`）。content script 失联时 AI 没有任何自愈手段（刷新命令也发不进去 = 死锁）；且页面开始销毁会吞掉响应包，SW 侧把"实际已触发的刷新"误报为失败。
3. **可观测性缺口**：SW 捕获后丢弃了 `tabs.sendMessage` 的原始错误文本（"Receiving end does not exist" vs "message port closed" 等关键线索），日志只剩笼统的"未响应"。

### 12.3 修复方案

| #   | 改动                                                                                                                                                         | 说明                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | executor.ts：导航四命令改为 **SW 直操 chrome.tabs**（update/reload/goBack），不经 content script                                                             | content script 失联时刷新/导航仍是可用自愈手段；响应不会被页面销毁吞掉；`tabs.update` 由 Chrome 拒绝 `javascript:` 等危险 scheme（比旧 content 侧更安全） |
| 2   | content/index.ts + messages.ts：删除 NAVIGATE/NAVIGATE_BACK/NAVIGATE_FORWARD/RELOAD 四个 case 与消息类型                                                     | 消息类型仅 executor 一个发送方，迁移后无死代码                                                                                                            |
| 3   | sendToContentScriptWithInjection / executeBrowserTool：注入前 console.warn 原始 sendMessage 错误；外层 catch console.error + `detail.cause` 透传原始错误文本 | 下次失败一眼定位（用户可见 message 不变，诊断进 SW console 与 detail）                                                                                    |
| 4   | env.d.ts：补 tabs.reload/goBack 类型                                                                                                                         | 新用到的最小类型集                                                                                                                                        |
| 5   | locales ×4：`sw.navigateFailed`（导航失败 + 原因）、`sw.navigateUrlRequired`（缺 url 参数，沿用 xxxRequired 命名惯例）                                       |                                                                                                                                                           |

语义保持：导航命令"触发即成功"的响应时序与旧实现一致；导航后下一步快照的 CS_NOT_READY 就绪重试（1500ms）已覆盖页面加载窗口。

### 12.4 用户侧操作（本次卡死状态的解除）

手动刷新一次 fuxi 页面（或重载扩展后刷新任意旧标签页）即恢复；修复后 AI 遇同类场景可用 browser_reload / browser_navigate 自愈，不再死锁。

### 12.5 实施记录

2026-11-25 按 §12.3 完成：executor 新增 `browserNavigateDirect`（navigate/reload/back/forward 四分支，INVALID_PARAMS 缺 url → sw.navigateUrlRequired，API 异常 → NAVIGATE_FAILED + 原因）；四工具从 BROWSER_TOOL_TO_MESSAGE 移除并在查表前分流；content 侧四 case 与消息类型删除；sendToContentScriptWithInjection 注入前 warn 原始 sendMessage 错误，executeBrowserTool 外层 catch `detail.cause` 透传；env.d.ts 补 reload/goBack；i18n ×4（+2 keys → 570）。验证：type-check / eslint / prettier / check-i18n / build 全绿。行为差异说明：导航命令不再依赖 content script 且响应不再被页面销毁吞掉，其余时序语义不变。

## 13. 附：真机二次事故——content.js 产物含 ESM import，注入即死（2026-11-25）

### 13.1 事件

§12 修复后真机复测"梳理列表导出 Excel"：SW 直操命令全通（reload 得 `{"reloaded":true}`、tabs_observe 列出 7 个标签、navigate 得 `{"url":...}`——证明新构建已加载），但 browser_snapshot 在每个页面、每次（含 browser_navigate 全新导航之后）持续失败 `[CONTENT_SCRIPT_ERROR] Content Script 未响应`。§12.3 新加的 `detail.cause` 暴露真实错误：`Could not establish connection. Receiving end does not exist.`——主帧根本没有消息监听器，连"注入兜底 → 重发"之后也没有。

### 13.2 根因

1. 本文档 §5 把只读黑名单抽到 `src/shared/evaluate-guard.ts`，被 content（evaluate.ts）与 SW（executor.ts CDP 通道）**两个入口**共用；
2. `vite.config.ts` 原为单一 rollup 多入口构建（sidepanel / service-worker / content / dialog-guard 四入口），rollup 检测到跨入口共享模块 → 自动拆出共享 chunk，content.js 顶部生成了 `import { f as ht } from "./evaluate-guard.js"`；
3. Chrome 注入 content script（manifest `content_scripts` 与 `chrome.scripting.executeScript` 皆然）一律按**经典脚本**求值——不支持 ESM 静态 import（Chromium 不支持模块化 content script，业界惯例是打包器把 content script 内联为单文件，WXT/CRXJS 同）→ content.js 求值即 `SyntaxError: Cannot use import statement outside a module`，消息监听器**永远注册不上**；
4. `executeScript` 注入文件内的求值错误**不会回传调用方**（Promise 正常 resolve）→ SW 注入兜底误判"注入成功" → 重发再报 Receiving end → 上抛 → csNotResponding。SW 直操命令（导航/tabs）不经 content script，全部正常——与真机现象完全吻合。
   （dialog-guard.js 因与其它入口零共享依赖未拆 chunk，本轮侥幸自包含。）

此前所有真机会话 content.js 均自包含，故从未暴露；本分支引入跨端共享模块后，"构建绿 + 类型绿"掩盖了产物形态回退——静态验证无法拦截，需要产物门禁。

### 13.3 修复方案

| #   | 改动                                                                                                                                                                                                                                                                                                                                                                                          | 说明                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 1   | 构建拆为**三趟串行构建**（vite 5 不支持数组配置，多趟 `--config` 是其标准做法）：`vite.config.ts` 主构建只留 sidepanel + service-worker（ESM 跨 chunk import 合法——SW 是 `type: module`、面板是 HTML module script）；新增 `vite.content.config.ts` / `vite.dialog-guard.config.ts` 各自**单入口**构建（`format: 'iife'` + `inlineDynamicImports: true`），强制把共享依赖内联为单文件经典脚本 | 对齐业界（WXT/CRXJS 均内联 content script）；结构性杜绝"新增共享模块 → 悄悄拆 chunk → 经典脚本注入死亡"这一整类事故 |
| 2   | `chromeExtensionPlugin` 维持仅主构建持有：清空 dist + 静态资源拷贝只发生一次；content/dialog-guard 构建零插件（无需 vue/拷贝逻辑，产物直落同一 dist 且 `emptyOutDir: false` 不互删）                                                                                                                                                                                                          | 内容脚本配置保持极简                                                                                                |
| 3   | 新增 `scripts/check-dist-content.mjs`：用 `vm.Script` **只编译不执行**校验 content.js / dialog-guard.js 是合法经典脚本（静态 import/export / 顶层 await 都会编译失败）；`build` 脚本接线 `vite build && vite build --config vite.content.config.ts && vite build --config vite.dialog-guard.config.ts && node scripts/check-dist-content.mjs`                                                 | 把本类事故变成 build 门禁，未来任何产物形态回退在构建期即红                                                         |
| 4   | manifest `content_scripts` 引用文件不变（产物路径仍为 content.js / dialog-guard.js）；`executeScript files: ['content.js']` 不变                                                                                                                                                                                                                                                              | 零运行时面变化                                                                                                      |

### 13.4 方案自查

1. **不影响既有**：主构建入口、vendor chunk 拆分、sanitizeFileName（exceljs 虚拟模块文件名清洗）全部保留在主配置；sidepanel/SW 产物形态不变；
2. **evaluate-guard 保持双端共用**（不复制黑名单、不引入"动态 import + web_accessible_resources"的额外复杂度）——内联后 content.js 约 +1KB，可接受；
3. dialog-guard 产物语义不变（原本就自包含，只是换独立构建通道，不再依赖"零 import"的人为约定）；
4. `vm.Script` 仅做语法编译不执行，check 脚本无副作用、不引入依赖；
5. ~~§12 的 INJECTED_FLAG 怀疑排除~~：**被 §13.6 复审推翻并修复**——flag 确实在全新导航时重置，但"扩展重载后未导航的旧标签页"（兜底注入设计要服务的场景）flag 残留且上下文已死，原实现会空转，见 §13.6 修复 1。

### 13.5 实施记录

2026-11-25 按 §13.3 完成（与方案的差异见 §13.3 表内括注：vite 5 的 `defineConfig` 不接受数组配置——运行时报 "config must export or return an object"，多配置数组是 vite 6 特性，故落地为三份配置文件 + build 脚本串行调用；内容脚本构建零插件，无需 cleanDist 参数）：主构建保留 sidepanel + service-worker；content / dialog-guard 各自单入口 IIFE + inlineDynamicImports（content.js 33.21 kB 自包含，黑名单已内联）；新增 scripts/check-dist-content.mjs（vm.Script 编译校验，缺产物/语法错误即 exit 1），package.json `build` 接线门禁。验证：prettier / type-check / eslint / check-i18n（570 keys）/ build（含 check-dist 门禁通过：content.js 与 dialog-guard.js 均为合法经典脚本）全绿；产物抽查：content.js 顶部为 `(function(){"use strict"` 无 import，service-worker.js 含 navigateUrlRequired/navigateFailed，content.js 含 READ_REGION。真机待验：重载扩展后 fuxi 页 browser_snapshot 应恢复响应。

### 13.6 复审记录（2026-11-25，用户质询"为何此前逐行审查未发现"）

**为何漏审（如实归因）**：此前审查协议 = 逐行读源码 + 追调用链（分发→映射→消息→handler→回包→sanitize）+ 静态套件全绿；"build 全绿"被当作产物层验证，但 **vite build 成功只证明打包成功，不证明产物能被 Chrome 经典脚本注入**。回归由纯重构（黑名单抽共享模块）引入：源码层 `import ... from '../shared/evaluate-guard'` 完全合法，TS/ESLint/prettier 都看不见 rollup 的 chunk 拆分——缺陷恰好藏在协议未覆盖的"产物形态"层。教训已固化为 check-dist 构建门禁；此后涉及内容脚本的改动，验证须含产物抽查。

**本轮按"源码绿 ≠ 产物可用"镜片复审全部未提交改动，逐项结论**：

| #   | 复审点                                       | 结论                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 跨 world 桥（diagnostics ↔ dialog-guard）    | 通过：CustomEvent 走 DOM 事件系统跨 world 可见（detail 结构化克隆），同步握手补 document_start 存量；dialog-guard 零依赖自包含 ✓                                                                                                                                                                                                                                                                                                                                                     |
| 2   | 主构建产物完整性                             | 通过：service-worker.js 无悬空 chunk import（evaluate-guard 已内联，grep 0 命中）；sidepanel.html/js/css、manifest、_locales、icons、offscreen/* 全齐 ✓                                                                                                                                                                                                                                                                                                                              |
| 3   | 注入面一致性                                 | 通过：manifest content_scripts（content.js document_idle / dialog-guard.js document_start MAIN world）与 dist 产物一一对应；`executeScript files: ['content.js']` 路径不变 ✓                                                                                                                                                                                                                                                                                                         |
| 4   | 遗留导航代码                                 | 通过：content/messages.ts 无 NAVIGATE* 残留（type-check 兜底）✓                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 5   | **修复 1（真问题）**：INJECTED_FLAG 孤儿场景 | content/index.ts 原早退 `if (w[INJECTED_FLAG]) return` 在"扩展重载后未导航的旧标签页"空转：旧 script 孤儿（chrome.runtime.id → undefined）监听器已死，executeScript 兜底注入重执行时 flag 残留 → 早退 → 监听器注册不上 → 自愈失效（§12 事件"必须手动刷新"的另一半根因；当时只验了"全新导航重置 flag"路径，漏了本路径）。修复：早退条件改为"flag 命中**且非孤儿**"（`orphaned = !chrome.runtime?.id`）；孤儿时用新上下文重新注册（旧监听器上下文已死不会再触发，无 click 双执行风险） |
| 6   | **修复 2（冗余清理）**：WAR 陈旧条目         | manifest `web_accessible_resources` 中 style.js / style.css / constants.js 指向从未存在的文件（源码零引用、历史 dist.zip 亦无），删除——WAR 对不存在文件虽不报错，但属"没用的配置"，不符合第一版干净要求                                                                                                                                                                                                                                                                              |

复审确认无误、维持不动的既有项：offscreen/sidepanel 的 WAR 条目均实际存在；`initialized`（diagnostics）模块级防重标记在孤儿重注入场景下会重建，但旧缓冲属死模块、新缓冲独立计数，行为正确。

## 14. 附：真机第三次复盘——read_region 漏接线 + find 采集上限遮挡分页 + 陈旧 ref 复用（2026-11-25）

### 14.1 事件

§13 修复后真机重测"整理对象列表并导出 Excel"：browser_snapshot 恢复响应（§13 修复生效 ✓），但 30 步暴露 4 类问题：

1. 第 2 步调 `browser_read_region` 报 `[UNKNOWN_INTENT] 未知命令`——为读表格数据设计的 L1 工具根本没接到分发，AI 只能全程用 browser_evaluate 手搓提取；
2. 第 11-22 步翻页挣扎：切 50 条/页后快照截断、find "下一页 / 条 / 页 / 请选择"连续未命中，AI 在分页上耗掉 10+ 步（用户反馈：分页只有一个 > 箭头图标和 1/2/3 页码按钮，直接点就行，AI 却找不到）；
3. 第 13 步 find 命中 `[ref=e810]` 后点击报 ELEMENT_NOT_FOUND；
4. 第 19 步复用第 1 步快照的旧 ref e230，误点进对象编辑页（靠"取消"才退回）。

### 14.2 根因

1. **intent 分发双通道漏接线（关键）**：SW 有两层分发——intent switch（executor.ts 的 case 表）与 executeBrowserTool 的 BROWSER_TOOL_TO_MESSAGE 映射。§5 只在后者的 map 加了 `browser_read_region: 'READ_REGION'`，intent switch 没有 case → 命令在第一层就掉 default。教训与 §13 同构：**加了命令却没接全分发链**。以"swIntent 非空命令 vs SW 全部 case"脚本交叉审计，确认全命令集仅此一处漏网；
2. **find 的 acc 池被采集上限遮挡（"为什么找不到分页按钮"的底层答案）**：findNodesByText 每次现采 captureAccessibilityTree，默认 `maxElements = MAX_ELEMENTS(500)`，与快照概览共用同一采集上限。50 条/页后交互元素超 500，现采在 DOM 前段截断——**分页条位于 DOM 尾部，永远进不了 acc 池与 ref 缓存**，find 只能靠文本兜底碰到分页：纯文本页码以伪节点形式命中（歧义大——页面上含"2"的日期/编号几十处），而**图标翻页按钮（> 箭头）无任何文本，连兜底都够不到**。快照概览同理不可见（输出 120 行 + 采集 500 上限）；
3. **第 13 步 ref 失效 = 重渲染竞态 + 伪节点歧义**：find→click 间隔模型思考时间，表格仍在重渲染（第 11 步返回里分页还是 disabled"表格正在刷新"），位置式 xpath 失配 → findElementByRef 解析 null → ELEMENT_NOT_FOUND；
4. **第 19 步 = ref 时效性违规（行为层）**：e230 来自第 1 步快照；此后多次快照按位重排 ref，同号已指向别的元素。提示词原则 12 只说"REF_INVALID 时重扫"，没有"禁止复用更早步骤的 ref"的硬约束。

### 14.3 修复方案

| #   | 改动                                                                                                                                                                                                                                                                                       | 说明                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | executor.ts intent switch 补 `case 'browser_read_region'`（放在 browser_find 之后）                                                                                                                                                                                                        | 一行接线，L1 工具真正可用；配合既有审计脚本可防再犯                                                                                                                                           |
| 2   | dom-perception.ts：新增 `FIND_MAX_CAPTURE_ELEMENTS = 3000`，findNodesByText 现采传 `maxElements: FIND_MAX_CAPTURE_ELEMENTS`                                                                                                                                                                | find 是按需召回路径（Playwright MCP 同理），不该继承概览的 token 经济上限；DOM 尾部的分页条、行尾操作按钮进入 acc 池与 ref 缓存——页码"2"命中**真 li（带可点击 ref）**，被折叠目标也可 find 到 |
| 3   | prompts.ts 两处加固：①原则 12 扩写为 ref 时效硬约束（ref 只属于最近一次 snapshot/find；报 ELEMENT_NOT_FOUND/REF_INVALID 一律重新 find，**禁止复用更早步骤的 ref**——按位编号重排后会误点其它元素）；②find 工具行补翻页定位提示（图标箭头无文本可能搜不到，用页码数字或"共 N 条"定位分页条） | 行为层堵住第 13/19 步两类失败                                                                                                                                                                 |

### 14.4 方案自查

1. 快照概览的采集 500 / 输出 120 上限**不动**（"概览 + 按需展开"的 token 经济分层不变）；只放宽 find 现采——find 是低频按需路径，代价可控；
2. find 现采 3000 后伪节点 ref 续接点变大，ref 语义不变（永远以最近一次 find/snapshot 为准）；
3. intent switch 补 case 是纯新增，其余 case 零变化；
4. 第 8 步 wait"obj"1s 超时、第 20 步误点后正确回退——属 AI 行为层面，已有提示词覆盖（先观察再行动 / 失败后分析），不专门修。

### 14.5 明确不做（记录）

- **export_excel source 模式自动翻页收集**（多页列表一次导出、无需 AI 翻页）：该场景的终极方案，但涉及"程序化代理点击分页并等待重渲染"的可靠性设计，留作 v2 备选；
- read_region 行内附带可点击 ref（读 + 操作一步完成）：需要区域采集携带 ref 元数据，改动大，当前 find → read_region → find 链路已够用；
- 快照输出上限 120 调大：破坏 token 经济，维持分层。

### 14.6 实施记录

2026-11-25 按 §14.3 完成：①executor.ts intent switch 在 browser_find 后补 `case 'browser_read_region'`（审计脚本确认全命令集仅此一处漏网）；②dom-perception.ts 新增 `FIND_MAX_CAPTURE_ELEMENTS = 3000`（含背景注释），findNodesByText 现采传 `maxElements`——概览 500/120 上限不动，仅放宽按需召回路径；③prompts.ts 原则 12 扩写为 ref 时效硬约束（严禁复用更早步骤的 ref + 三类失效码统一"重新 find/snapshot"），find 工具行补翻页定位提示（页码数字 /"共 N 条"，图标箭头可能搜不到）。验证：prettier / type-check / eslint / check-i18n / build（含 check-dist 门禁）全绿；产物抽查：dist/service-worker.js 两层分发均含 browser_read_region（case + map），dist/content.js 含 3e3 上限与 maxElements 传参，提示词新文案进 sidepanel.js。真机待验：重载扩展后重测"整理对象列表并导出 Excel"——预期 browser_read_region 正常响应、翻页用 find 页码数字定位可点击的真 li、不再出现旧 ref 误点。

## 15. 附：真机第四次复盘——同源 iframe / Shadow DOM 内元素 ref 稳定解析失败（2026-11-25）

### 15.1 事件

用户在对象列表页发起"整理这个列表，并且导出 excel，要导出全部的 65 条"，7 步日志：

| 步  | 动作                         | 结果                                   |
| --- | ---------------------------- | -------------------------------------- |
| 2   | browser_find "条/页"         | ✓ 命中 ref e660                        |
| 3   | browser_click e660           | ❌ `[ELEMENT_NOT_FOUND] Ref e660 无效` |
| 4   | browser_find "条/页"（重来） | ✓ **仍是 e660**                        |
| 5   | browser_select_option e660   | ❌ **同错**                            |
| 6   | browser_snapshot             | ✓                                      |
| 7   | 用户手动停止                 | —                                      |

用户反馈："操作ref失败了"。与 §14 中 e810 同签名：**find 稳定命中、操作稳定失败、DOM 稳定不变**——非竞态，是结构性缺陷。

### 15.2 根因

ref 解析链（`findElementByRef`）：cache 查节点 → `document.evaluate(node.xpath, document, …)` 主文档重解析。两条采集路径生成的 xpath **在主文档下永远失配**：

1. **同源 iframe**：`captureAccessibilityTree` 递归 `iframeEl.contentDocument` 采集帧内元素（traverseNode L168-172），`getXPath` 沿 `parentElement` 上溯在 iframe 文档根截止 → xpath 是 **iframe 文档局部路径**（如 `/div[1]/div[3]/…/input[1]`）。主帧 `document.evaluate` 解析该路径 → 恒 `null` → `ELEMENT_NOT_FOUND`。跨域 iframe 有 `f<N>:` 帧前缀路由（executor parseFrameRef），**同源 iframe 走主帧 ref 却拿不出主帧可解析的路径**；
2. **Shadow DOM**：`getXPath` 上溯到 shadow root 内顶层元素时 `parentElement === null` → xpath 是 shadow 子树局部路径，主文档解析恒 `null`；
3. 次要：`getXPath` 把 tagName 统一 `toLowerCase()`，SVG 命名空间大小写敏感标签（如 `foreignObject`）被破坏后路径同样失配。

采集时元素就在手上，却只存一条"主文档重解析用"的位置路径，把活元素丢掉——元素不在主文档树内时该设计必然断裂。另 `validateRef` 的 `document.body.contains(el)` 对 iframe/shadow 内元素恒 `false`，会误报 ELEMENT_NOT_VISIBLE（本次日志未走到，顺带修）。

### 15.3 修复方案

对标 Playwright MCP 的 ref → handle 思路（快照持有元素句柄、按 ref 直取），最小落地为 **WeakRef 活引用直取 + xpath 兜底**：

| #   | 改动（均在 dom-perception.ts）                                                                                                                                                   | 说明                                                                                                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 模块级 `nodeElements = new WeakMap<AccessibilityNode, WeakRef<HTMLElement>>()`；`captureAccessibilityTree` 交互元素入池处、`collectTextFallbackMatches` 伪节点入池处各写一条映射 | 采集时元素就在手上，直接保留弱引用；WeakMap 键随快照替换整体丢弃、WeakRef 值不阻止元素 GC，无内存泄漏面；不改 `AccessibilityNode` 对外接口与序列化              |
| 2   | `findElementByRef`：先 `nodeElements` 直取（`deref()` + `instanceof HTMLElement` + `isConnected` 校验）命中即返回；miss / 已断链再走原 xpath 路径                                | 同源 iframe / Shadow DOM / SVG camelCase 三类失配一次性消除；元素被 remount（翻页/重渲染）时 WeakRef 断链，自动落回 xpath 语义——**ref 时效语义（原则 12）不变** |
| 3   | `validateRef`：`document.body.contains(el)` → `el.isConnected`                                                                                                                   | isConnected 跨 shadow / iframe 边界正确（连到任意 document 即 true），元素移除后变 false，语义不弱于原判断                                                      |

### 15.4 方案自查

1. **不影响既有正常链路**：主文档普通元素 xpath 本就可解析，直取与兜底结果一致；跨域 iframe 的 `f<N>:` 前缀路由在 SW 侧，不动；`snapshotCache` 结构、序列化格式、SW/content 消息协议零变化；
2. **ref 时效语义不被破坏**：元素从 DOM 移除后 `isConnected === false` 直取失效、WeakRef 也会断，仍需重新 find/snapshot——原则 12 的"严禁复用旧 ref"约束依然成立且必要（remount 后同 ref 可能直取到新元素，与 xpath 按位重排行为一致，均以最近一次采集为准）；
3. **内存安全**：双重弱引用（WeakMap 键 = 节点对象、WeakRef 值 = 元素），快照整体替换时旧映射自动可回收；
4. **为何不直接改 getXPath 支持跨边界路径**：XPath 1.0 无法表达 shadow/iframe 边界穿越，需要自定义路径语法 + 分段解析器，复杂度高且仍需在解析侧持有文档引用——活引用直取是业界（Playwright/Puppeteer handle）已验证的做法；
5. 点击/输入等操作在元素自身执行（`el.click()` / `dispatchEvent`），事件在所属文档树内冒泡，Vue 处理器正常接收，无需额外适配。

### 15.5 明确不做（记录）

- read_region 对 iframe 元素向上扩容器时跨出 iframe 边界：数据读取以行/卡片为单位，无需跨帧上溯；
- getXPath 的 SVG camelCase 修复：直取活引用后 xpath 仅兜底，主文档内 svg 失配场景已无实际影响，不为此增加路径语法复杂度。

### 15.6 实施记录

2026-11-25 按 §15.3 完成，改动全部收敛在 dom-perception.ts：①新增模块级 `nodeElements = new WeakMap<AccessibilityNode, WeakRef<HTMLElement>>()`（含背景 JSDoc），`captureAccessibilityTree` 交互元素入池与 `collectTextFallbackMatches` 伪节点入池两处写入映射（入池字面量改为先赋 `const node` 再 push）；②`findElementByRef` 重构为"直取活元素（deref + instanceof HTMLElement + isConnected）→ WeakRef 断链再走原 xpath 兜底"，并补齐 JSDoc（功能/顺序/返回/失效条件）；③`validateRef` 的 `document.body.contains(el)` → `el.isConnected`（跨 shadow/iframe 边界的在树判断），同步补齐 JSDoc。验证：prettier / type-check / eslint / check-i18n / build（含 check-dist 门禁）全绿；产物抽查：dist/content.js 含 WeakRef/isConnected 直取逻辑（3 处命中），body.contains 已消失。

**二次真机反馈（同日）**：重测仍复现同指纹（find 两次命中 e713、select/click 稳定 ELEMENT_NOT_FOUND），且报错仍是裸文案 `Ref [ref=e713] 无效`——无法区分失败分支，也无法确认扩展是否已重载。按用户要求补诊断（§15.7）：

### 15.7 诊断日志补强（用户要求"打日志定位"）

失败原因此前被折叠成同一句 "Ref 无效"，五个失败分支（无缓存 / 页面跳转 / ref 过期 / 活引用断链+路径失配 / 路径异常）真机不可分辨。补强：

| #   | 改动                                                                                                                                                                                  | 说明                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | dom-perception.ts 新增导出 `describeRefResolutionFailure(ref): string`：逐段复现解析链（缓存→URL→节点→直取→xpath），返回人可读原因（含快照/当前 URL、节点总数、截断 xpath 等） | 单一诊断入口，与 findElementByRef 分支一一对应                                                                                     |
| 2   | index.ts 新增 `refInvalidMessage(ref)` helper，五处操作失败分支（click/type/select/hover/check 的 validateRef 失败）message 统一改为 `Ref X 无效（原因…）`                        | 原因随错误 message 回传进 AI 日志，用户直接粘贴即可定位，无需 DevTools；新文案同时是**版本探针**——若日志仍为裸 `Ref X 无效`，说明扩展未重载 |

验证：prettier / type-check / eslint / build（含 check-dist 门禁）全绿；产物抽查 dist/content.js 含诊断文案。真机待验：重载扩展后复测，按 message 中括号内的原因定位（各原因对应的处置：无快照缓存/页面已跳转 → 重新 snapshot；ref 不在最近一次快照中 → 重新 find；活引用已断且路径失配 → 采集与解析文档树不一致，需带 xpath 进一步分析）。

**§15.7 补充修复（同日，URL 判定放宽）**：复盘二次真机日志发现一个被忽略的高概率根因——`findElementByRef` 的 `snapshot.url !== window.location.href` 全串比对会把 SPA 的 query/hash 微调（`history.replaceState` 记录选中态，fuxi 类平台常见）误判为"页面跳转"，在直取**之前**就判死 ref。这能解释 WeakRef 修复后仍稳定失败（失败分支在直取前）。修复：新增 `stripUrlFingerprint`（剥 query/hash，只留 origin+pathname）作导航判定基准——query/hash 变化不杀 ref，元素存活由直取 + isConnected 自证；真正更换文档的导航会让所有活引用断链，放宽不降低安全性。`findElementByRef` 与 `describeRefResolutionFailure` 两处同步换用。验证全绿；产物抽查 dist/content.js 含 origin+pathname 比对与"无效（"诊断模板。

## 16. 附：真机第五次复盘——agent loop 自动验证扫描覆盖 ref 缓存（2026-11-25，§15.7 诊断日志命中）

### 16.1 事件

§15 修复（WeakRef 直取 + URL 判定放宽）+ §15.7 诊断上线后复测，诊断 message 首次给出确切分支：

```
browser_click success: false code: ELEMENT_NOT_FOUND
message: Ref e716 无效（ref 不在最近一次快照中（已过期；该快照共 500 节点））
```

sidepanel 日志另显示：**每次工具执行成功后**都有一条非 AI 发起的命令 `browser_snapshot payload: {"maxElements":200,"includeIframes":true}`。

### 16.2 根因链

1. AI `browser_find`（3000 上限）→ content 侧 `snapshotCache` = find 快照（700+ 节点，e716 入缓存，WeakRef 直取就绪）；
2. agent loop 工具后置钩子（useAIEngine.ts `else if (result.triggered || result.result !== undefined)` 分支）调 `scanCurrentPage()` 回灌"[自动验证] 操作后页面状态"→ 发 `browser_snapshot maxElements:200`；
3. content SNAPSHOT 处理器调 `captureAccessibilityTree({ includeIframes: true })`——**maxElements 参数被忽略，实采默认 500 上限**，且无条件覆盖 `snapshotCache`；
4. e716（700+ 号段）不在 500 节点新快照中 → click 报"ref 不在最近一次快照中（该快照共 500 节点）"；
5. AI 重新 find（e716 回缓存）→ 又被自动扫描冲掉 → 再失败。**确定性死循环**，历轮真机（e810/e660/e713/e716）全部由此解释——也解释了"snapshot 后直接 click 能成功、find 后 click 必死"（前者 click 时缓存还是 AI 自己那份快照）。

本质矛盾：`snapshotCache` 的语义是"**AI 可用 ref 的最近一次 snapshot/find**"，而 UI 侧辅助回灌（自动验证）把它当成"页面最新状态缓存"随意覆盖。

### 16.3 修复方案

| #   | 改动                                                                                                                                                                             | 说明                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1   | dom-perception.ts `captureAccessibilityTree` 增加 `options.updateCache?: boolean`（默认 true，保持现状）；false 时只返回快照、不写 `snapshotCache`                                                                                   | 快照"采集"与"AI ref 缓存刷新"解耦——辅助性采集不再破坏 ref 语义                                              |
| 2   | messages.ts SNAPSHOT 消息增加可选 `noCacheRefresh?: boolean`（SW→content 内部标记，同 frameScope 模式）                                                                                                          | 协议层显式表达"本次采集不刷新 AI ref 缓存"                                                                  |
| 3   | index.ts SNAPSHOT 处理器：①透传 `maxElements`（数值 clamp 到 [1, 3000]，防 AI 幻觉极值）②`updateCache: message.noCacheRefresh !== true`                                                            | 顺带修正 maxElements 自始被忽略的问题                                                                       |
| 4   | useAIEngine.ts `scanCurrentPage`：payload 加 `noCacheRefresh: true`                                                                                                                                             | 自动验证扫描（agentLoop 初始/工具后置/scan 意图三处调用方）一律不再覆盖 ref 缓存；其 maxElements:200 也终于生效，回灌变小省 token |
| 5   | executor.ts browser_snapshot 分支构造消息时 `noCacheRefresh: undefined`（防 AI 幻觉透传内部标记关闭缓存刷新，同 frameScope 的既有防护）                                                                      | AI 主动 snapshot 永远刷新缓存，ref 语义不变                                                                 |

### 16.4 方案自查

1. **ref 语义回归本源**：缓存只在 AI 主动 snapshot/find 时刷新，"ref 只属于最近一次 snapshot/find"（原则 12）从提示词约束变成代码事实；
2. 自动验证回灌功能保留（AI 仍能看到操作后页面状态摘要），只是不再有覆盖缓存的副作用；maxElements 200 生效后回灌更小；
3. AI 若在 args 里幻觉传 `noCacheRefresh` 会被 SW 清除（同 frameScale 防护模式），无法自我关闭缓存刷新；
4. 跨域帧聚合的 `captureFrameSnapshot`（frameScope SNAPSHOT）刷新的是**帧内**缓存、且就是该帧 ref 的来源，不动；
5. find 内部现采默认 updateCache:true 不变；LandmarkMap 等 scanCurrentPage 消费方只读返回值，不受缓存行为影响。

### 16.5 实施记录

2026-11-25 按 §16.3 完成：①dom-perception.ts `captureAccessibilityTree` 增加 `updateCache?: boolean`（默认 true），false 时跳过 `snapshotCache` 赋值；②messages.ts SNAPSHOT 消息补 `maxElements?: number`（此前 scanCurrentPage 一直在传但类型缺失、处理器忽略——实采恒为默认 500）与 `noCacheRefresh?: boolean`；③index.ts SNAPSHOT 处理器透传 maxElements（clamp [1, 3000]，FIND_MAX_CAPTURE_ELEMENTS 改 export 复用）并按 noCacheRefresh 决定 updateCache；④useAIEngine.ts scanCurrentPage payload 加 `noCacheRefresh: true`（含原因注释）；⑤executor.ts browser_snapshot 分支构造消息时清除 `noCacheRefresh`（防 AI 幻觉透传，同 frameScope 防护）。验证：prettier / type-check / eslint / check-i18n / build（含 check-dist 门禁）全绿；产物抽查：content.js / sidepanel.js / service-worker.js 三端均含 noCacheRefresh 链路。真机待验：重载扩展后重测"整理列表并导出全部 65 条 Excel"——预期 find → click/select 链路存活（自动验证扫描不再冲掉 ref 缓存）。

### 16.6 复审记录（用户要求"再审查一下"，2026-11-25）

§15/§15.7/§16 全量改动复审，逐项走查：

| # | 审查项 | 结论 |
| --- | --- | --- |
| 1 | browser_snapshot 内部调用方全集 | 仅 scanCurrentPage 三处（agentLoop 初始 L316 / scan 意图 L519 / 工具后自动验证 L829），均已带 noCacheRefresh；LandmarkMapBlock 无采集调用（数据由消息渲染），跨域帧聚合 captureFrameSnapshot 刷新的是帧自身缓存且就是该帧 ref 来源，语义一致——无遗漏调用方 |
| 2 | **诱饵 ref（本次复审新发现并修复）** | scanCurrentPage 输出原带 `attrs:{ref}`，经 formatPageStructure 渲染进系统提示（"[0] \<button\> ref=e42"式）。改动前这些 ref 靠"初始扫描刷新缓存"的副作用碰巧可用；noCacheRefresh 后与缓存编号**不一致**，AI 拿去点击会误点同号元素。修复：elements 映射剥掉 ref——结构概览不带交互 ref，ref 只来自 AI 主动 snapshot/find 工具结果 |
| 3 | ref 时效语义一致性 | 缓存只在 AI 主动 snapshot（默认 500）/find（3000）时刷新；AI 主动 snapshot 会取代 find 的缓存（编号域从 3000 缩回 500，旧 find ref 失效）——与原则 12"ref 只属于最近一次 snapshot/find"一致，属预期行为 |
| 4 | AI 幻觉参数面 | SNAPSHOT 处理器尊重 maxElements 但 clamp [1,3000]（极值自食其果、可恢复）；SW 侧清除 frameScope/noCacheRefresh 两个内部标记防透传；find 不受 maxElements 影响（固定 3000） |
| 5 | WeakRef 直取边界 | 元素 remount 后 deref 断链 → 落回 xpath 按位重排语义（误点风险不高于改动前）；直取要求 isConnected，validateRef 的 ELEMENT_NOT_VISIBLE 分支与 describeRefResolutionFailure 文案一一对应 |
| 6 | 类型/协议 | messages.ts SNAPSHOT 补齐 maxElements/noCacheRefresh（此前 scanCurrentPage 传 maxElements 属类型外字段、处理器忽略——已修正为受支持参数）；ContentScriptMessage 判别联合其余分支不受影响 |
| 7 | 产物与门禁 | prettier --check 全量、type-check、eslint、check-i18n、build（含 check-dist）全绿；三端产物含 noCacheRefresh 链路 |

结论：修复诱饵 ref 一处（#2），其余确认无需改动。真机复测流程不变：重载扩展 → 刷新页面 → 重发导出任务。

## 17. 附：真机第六次复盘——noCacheRefresh 被 SW 一刀切剥离，UI 标记失效（2026-11-25）

### 17.1 事件

§16 修复后复测，诊断 message 变为 `ref 不在最近一次快照中（已过期；该快照共 200 节点）`：200 = scanCurrentPage 的 maxElements（content 侧透传已生效，此前实采恒 500），但缓存仍被自动扫描覆盖——**noCacheRefresh 标记没有到达 content**。read_region（e673，step 3/5）与 click（e666，step 8）同根因。

### 17.2 根因

§16.3 修复第 5 项（executor.ts browser_snapshot 分支 `noCacheRefresh: undefined` 防 AI 幻觉透传）误伤了合法调用方：scanCurrentPage 走的也是 `executeCommand('browser_snapshot', payload)` 同一通道，SW 无法区分 payload 来自 AI json.args 还是 UI——标记在 SW 被无差别剥掉，§16 主修复实际未生效。防幻觉剥离放错了层：应放在 AI 输出边界（panel），而非 SW 一刀切。

### 17.3 修复方案

| #   | 改动                                                                                                                                    | 说明                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1   | executor.ts：撤销 browser_snapshot 分支的 `noCacheRefresh: undefined` 剥离（frameScope 剥离保留，SW 自身聚合语义不变）                                                  | payload.noCacheRefresh 原样透传至 content                                                        |
| 2   | useAIEngine.ts `executeCommand` 增加可选参数 `opts?: { trusted?: boolean }`：默认（AI 路径，json.args 直入）在发送前从 payload 删除 noCacheRefresh；`scanCurrentPage` 传 `{ trusted: true }` | 防幻觉守卫移到 AI 输出边界——AI 只控制 slots、够不到 opts；UI 显式可信。所有 AI 入口（agent loop / 单轮 / 确认续发）都经 executeCommand，集中一处覆盖 |
| 3   | region-read.ts：READ_REGION 的 ELEMENT_NOT_FOUND message 附 `describeRefResolutionFailure` 诊断（与 §15.7 五处操作分支对齐）                                        | 本次 step 3/5 的 read_region 失败无分支细节，补齐后真机日志可分辨                                |

### 17.4 方案自查

1. AI 幻觉透传面：AI 输出进 executeCommand 的 slots，默认剥离覆盖全部 AI 入口（L600 工具执行 / L687 确认续发 / 单轮路径 / 录制回放）——比 SW 剥离更完整（SW 剥离只覆盖 browser_snapshot 分支）；
2. precompute spread 在剥离之前完成，控制字段（force 等）不受影响；noCacheRefresh 不是任何 precompute 的产出，无交互；
3. frameScope 剥离仍在 SW（防 AI 关主帧同源 iframe 遍历），与 SW 自身聚合下发的 frameScope:true 不冲突；
4. 其余 UI 调用方不传 noCacheRefresh，trusted 参数无感知。

### 17.5 实施记录

2026-11-25 按 §17.3 完成：①executor.ts browser_snapshot 分支撤销 `noCacheRefresh: undefined` 剥离（frameScope 剥离保留）；②useAIEngine.ts `executeCommand` 增加第三参数 `opts?: { trusted?: boolean }`（含 JSDoc），非 trusted 时在发送前剥离 payload.noCacheRefresh（副本上 delete，不污染调用方 slots）；`scanCurrentPage` 改为传 `{ trusted: true }`；③region-read.ts READ_REGION 失败 message 附 `describeRefResolutionFailure` 诊断（import 同步）。验证：prettier --check 全量 / type-check / eslint / check-i18n / build（含 check-dist 门禁）全绿；产物抽查：sidepanel.js 含 noCacheRefresh + trusted 链路，content.js 含 noCacheRefresh 读取，service-worker.js 不再显式提及该标记（`...args` 透传，符合预期）。真机待验：重载扩展后重测导出任务——预期 find → read_region / click / select 链路存活（自动验证扫描的 noCacheRefresh 真正到达 content）。

### 17.6 二次复审记录（用户要求"确定没问题了吗"，2026-11-25）

对 §15-§17 全链路做端到端对抗性走查（以磁盘当前代码为准，不凭记忆）：

| # | 审查项 | 结论 |
| --- | --- | --- |
| 1 | captureAccessibilityTree 第三调用点（index.ts sendActionResponse） | **操作后附带快照**（click/type/select 等成功后延迟采集挂 data.snapshot 回传）：刷新缓存但回传的就是同一份，AI 用回传 ref 与缓存同源——自洽，符合原则 12"操作后快照取代 find 快照"。**不是漏网刷新点** |
| 2 | 读操作缓存副作用 | READ_REGION / EXTRACT_TABLES / FIND 均不走 sendActionResponse；find 刷缓存（ref 来源，合法）、read_region 纯读不刷 ✓ |
| 3 | SW browser_snapshot 分支现状 | `...args` 透传 noCacheRefresh、仅剥 frameScope（已复核源码）✓ |
| 4 | executeCommand 剥离位置 | 在 console.log 之前——**sidepanel 日志的 payload 可直接验证 trusted 链路**（scanCurrentPage 的打印应含 noCacheRefresh:true，AI 工具调用不含）✓ |
| 5 | AI 入口覆盖 | agent loop 工具执行（L600）/ 确认续发（L687）/ 单轮路径（L1190）/ 录制回放全部经 executeCommand，默认 untrusted 剥离 ✓ |
| 6 | prompts.ts 工具描述 | 不含 maxElements/noCacheRefresh——AI 无从模仿内部标记，clamp 仅为纵深防御 ✓ |
| 7 | FIND 分支多余字段 | AI 幻觉 maxElements 进 FIND 消息被 handler 忽略，无害 ✓ |
| 8 | 全链路推演 | 初始 scan（不刷）→ AI snapshot（500，刷+回传同源）→ find（3000，刷）→ read_region/click（直取）→ 操作后快照（500，刷+回传同源）→ 下拉新元素继续——每一步缓存与 AI 可见 ref 一致 |
| 9 | 门禁 | type-check / eslint 全源码 / prettier --check 全量 / check-i18n / build（含 check-dist）全绿 |

结论：无新增问题。真机日志的验证判据：① sidepanel 日志中自动扫描的 payload 应含 `noCacheRefresh:true`；② find 之后的 read_region/click 不再报"ref 不在最近一次快照中"。

## 18. 附：真机第七次复盘——链路全通，AI 分页收集陷入"重新确认"循环（2026-11-25）

### 18.1 事件

§15-§17 修复后复测（30 步日志）：**ref 链路全部打通**——find → read_region ✓（step 3/4）、点击每页条数选择器 e666 ✓（step 5）、点击页码翻页 ✓（step 13/14、25/26）、evaluate 读表 ✓。无任何 ref 解析失败。

新问题：AI 决策层重复劳动。step 11/12 拿到第一页 50 行 → step 16 拿到第二页 15 行（**此时 65 条已齐全**）→ step 17"为确保合并清单准确，翻回第一页重新提取 50 条"→ step 24 重拿完成 → step 25"第二页 15 条内容需重新确认"→ 再翻第二页 → step 29 又要翻回第一页……无限循环，用户手动停止。

### 18.2 根因

1. **已收集数据无记账感**：批次数据靠对话历史承载，AI 每步只看上下文局部，对"哪些批次已入账"没有确定感；过度谨慎的模型倾向"再确认一遍"，翻页成本被低估；
2. **导出终态不明确**：AI 没有清晰的"收集完毕 → 立即合并导出"的终止信号，step 19 还打算用 data-table 渲染 65 条（超长且有截断风险）而非 export_excel sheets 一次性落文件。

### 18.3 修复方案

纯提示词层（prompts.ts 原则 29），不动代码：

| #   | 改动                                                                                                                          | 说明                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1   | 新增原则 29"分页收集纪律"：① 每批数据提取成功回传即视为**已入账**（对话历史里就是权威副本），**禁止为'确认/保险'翻回已提取的页重新提取**；② 全部批次到手立即进入合并导出/汇总终态；③ 跨多页收集的大数据用 export_excel 的 sheets 模式一次性生成文件（首行表头 + 已收集行数据），禁止用 data-table/长消息渲染大列表 | 硬性终止条件 + 明确终态动作，双管齐下打断"重新确认"循环；与原则 12（ref 时效）、28（导出忠实）互补不冲突 |

### 18.4 方案自查

1. 与原则 12 的边界：原则 12 管"ref 不可跨重渲染复用"（防误点），原则 29 管"数据一旦提取就可用"（防重取）——数据（内容）与引用（ref）时效分离，语义正交；
2. 与原则 28 的边界：28 管"数据必须真实不编造"，29 管"真实到手的别再重取"，29 的 sheets 用法与 28 的"生成式 sheets 仅小规模整理"表述一致（跨页收集的合并数据属"整理"场景，数据来自页面提取而非编造）；
3. 不引入新工具/新分支，风险面为零；
4. 自动翻页收集（export_excel source 扩展跨页）仍维持 §14.5 的 v2 定位不改——真机已证明手工翻页链路可用，行为纪律补齐后当前方案闭环。

### 18.5 实施记录

2026-11-25 按 §18.3 完成：prompts.ts 原则 28 后新增原则 29"分页收集纪律"（已入账批次禁止重取 + 收集齐全立即终态 + 大数据 export_excel sheets 一次落文件，禁 data-table/长消息渲染）。验证：prettier / type-check / eslint / build（含 check-dist 门禁）全绿；产物抽查 dist/sidepanel.js 含新原则文案。真机待验：重载扩展后重测导出任务——预期 AI 拿齐两页数据后直接合并导出（不再"翻回重新确认"），全程步骤数显著下降（本轮 30 步未完成，预期 10 步内）。
