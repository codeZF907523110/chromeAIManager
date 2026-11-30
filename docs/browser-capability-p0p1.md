# 浏览器操作能力 P0+P1 修复方案（wait_for/滚动/按键 + 跨域 iframe + 对话框 + console/network）

> 状态：已实施（2026-11-24）
> 依据：docs/browser-capability-audit.md 审计结论，用户选定"P0 + P1 全做"。
> 原则：对标 Playwright MCP 行为语义；不引入 chrome.debugger/CDP；所有新工具遵守
> 现有架构（注册表驱动 → SW 路由 → content script 执行 → sanitize 回灌）。

## 0. 改动总览

| 批次 | 缺陷                 | 改动                                                                                                                                                 | 涉及文件                                                                                                                            |
| ---- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| P0-1 | wait_for 空壳        | 真轮询实现（text 出现/消失/ref 可见/纯等待，250ms 间隔，1-30s 超时，超时如实失败）                                                                   | content/index.ts、messages.ts、commands.ts、prompts.ts                                                                              |
| P0-2 | 无滚动               | 新工具 browser_scroll（window.scrollBy/scrollTo + 操作后快照）                                                                                       | content/index.ts、messages.ts、executor.ts、commands.ts、types/ai.ts、prompts.ts、useAIEngine.ts                                    |
| P0-3 | press_key 打到 body  | 派发到 document.activeElement + keydown/keyup + keyCode 映射；注释与提示词如实声明不可信事件限制                                                     | content/index.ts、prompts.ts                                                                                                        |
| P1-4 | 跨域 iframe 盲区     | manifest all_frames:true + webNavigation.getAllFrames 帧枚举 + SW 逐帧采集聚合 + `f<N>:eN` 帧前缀 ref 路由                                           | manifest.json、executor.ts、content/index.ts、dom-perception.ts、messages.ts、prompts.ts                                            |
| P1-5 | 原生对话框冻结       | MAIN world document_start 包装 alert/confirm/prompt（自动关闭 + 记录），CustomEvent 转发 isolated world，快照附带 recentDialogs                      | dialog-guard.ts（新）、vite.config.ts、manifest.json、content/index.ts、prompts.ts                                                  |
| P1-6 | console/network 盲区 | browser_console_messages（MAIN world console 钩子 + error/unhandledrejection 兜底）+ browser_network_requests（performance resource timing 只读 v1） | dialog-guard.ts、content/diagnostics.ts（新）、dom-perception.ts、executor.ts、commands.ts、types/ai.ts、useAIEngine.ts、prompts.ts |

## 1. P0-1：browser_wait_for 真轮询

### 语义（对标 Playwright browser_wait_for）

- 条件：`text`（等待出现）、`textGone`（等待消失，**新增**）、`ref`（等待元素可见）、
  都不传 = 纯等待。多条件同时给定时任一满足即成功（回报命中的条件）。
- 轮询：250ms 间隔读 `document.body.innerText`（文本条件）/ `findElementByRef + validateRef`（ref 条件）。
- 超时：`timeout` 缺省 5000ms，夹紧 [1000, 30000]；**超时返回 success:false + WAIT_TIMEOUT**，
  message 说明等待目标——假成功比失败更误导 AI，这是本缺陷的根因。
- handler 从同步改异步（`return true` 保持 sendResponse 通道）。

### content/index.ts

- `WAIT_FOR` 消息新增 `textGone?: string`（messages.ts）；
- `executeWaitFor(text?, textGone?, ref?, timeoutMs?)` 重写为 async 轮询，返回
  `Promise<ContentScriptResponse>`：成功 `data: { matched: 'text'|'textGone'|'ref'|'time', waitedMs }`；
  超时 `{ success:false, error:'WAIT_TIMEOUT', message:'等待"x"超时(5s)：文本未出现/未消失/元素不可见' }`。

## 2. P0-2：browser_scroll 新工具

### content script

- 消息 `SCROLL { direction: 'down'|'up'|'top'|'bottom'; amount?: number }`；
- `executeScroll`：top/bottom → `window.scrollTo`；down/up → `window.scrollBy(±dy)`，
  dy = amount（clamp 0..20000）缺省 `round(innerHeight * 0.9)`（约一屏）；
- 返回 `data: { direction, amount, scrollY, maxScroll, scrolled, atBottom, atTop }`——
  scrolled=0 时 AI 能据 atBottom/atTop 如实判断"到底了/页面不可滚动"；
- **走 sendActionResponse**：500ms 稳定窗口后附操作后快照（懒加载内容渲染后 AI 直接读
  result.snapshot.nodesText，无需再扫一遍，与其它操作工具一致）。
- JS 滚动会派发 scroll 事件，IntersectionObserver 懒加载正常触发——这是选
  `window.scrollBy` 而非合成 wheel 事件的原因（合成 wheel 不触发原生滚动）。

### 路由与注册

- executor：`BROWSER_TOOL_TO_MESSAGE.browser_scroll = 'SCROLL'` + executeCommand case；
- commands.ts 注册（direction 必填，amount 可选）；types/ai.ts action 联合类型追加；
- useAIEngine：`POST_ACTION_SNAPSHOT_TOOLS` 加 browser_scroll；
- prompts：工具段新增行 + 操作原则 24（滚动与懒加载，见 §7）。

### 已知边界（如实声明）

- 只滚主文档；内层滚动容器（个别后台系统）不处理，scrolled=0 时 AI 应意识到；
- v1 主 frame；跨域 iframe 内滚动后续按帧路由扩展（§4 的帧路由基建已备好）。

## 3. P0-3：press_key 修复

- 派发目标 `document.activeElement`（兜底 body），keydown + keyup 成对派发；
- `KEY_CODE_MAP` 补 `keyCode`/`which`（Chrome 从 init dict 读取 legacy 字段，部分站点
  按 keyCode 分支）：Enter 13、Tab 9、Escape 27、Space 32、Backspace 8、Delete 46、
  方向键 37-40、PageUp 33、PageDown 34、Home 36、End 35；单字符按键 = 大写 charCode；
- 返回 `data: { key, target: '<tag role="…">' 描述 }`；
- 注释与提示词**如实声明**：合成事件 isTrusted=false，不触发任何原生默认行为
  （PageDown 不滚动、隐式表单提交不发生）；JS 监听的 keydown 处理器正常收到。
  滚动用 browser_scroll，提交优先 browser_click 对应按钮。

## 4. P1-4：跨域 iframe 感知与操作

### 4.1 注入层（manifest.json）

- `content_scripts[0].all_frames: true`：content.js 自动注入所有帧；
  每个 frame 有独立 isolated world，模块作用域（snapshotCache/enabled 门禁）天然按帧隔离，无需改代码；
- 新增权限 `webNavigation`（`chrome.webNavigation.getAllFrames` 枚举帧，含 frameId/parentFrameId/url）。

### 4.2 采集与聚合（executor.ts）

快照聚合流程（browser_snapshot 特例化，无跨域帧时**返回结构不变**，向后兼容）：

1. 主帧 SNAPSHOT（现有路径 + CS_NOT_READY 重试语义不变），同源 iframe 仍由主帧
   `includeIframes:true` 用 contentDocument 覆盖（现状保留）；
2. `getAllFrames` 过滤出需单独采集的帧：URL 为 http(s)、视口 ≥ 80×80（过滤广告/追踪小帧）、
   且**自身或任一祖先与主页面跨源**（全同源链的帧已被主帧遍历覆盖，不重复采集）；
   探测上限 MAX_PROBE_FRAMES=12（真实内容帧可能排在多个广告帧之后，采集后再过滤视口，
   不能在枚举阶段就截断）；
3. 每帧发 `SNAPSHOT`（带 `frameScope:true` → content script `includeIframes:false`，
   嵌套帧由 getAllFrames 平铺枚举各自采集），`chrome.tabs.sendMessage(tabId, msg, {frameId})`；
   CS_NOT_READY 单次重试（复用主帧的 1500ms 延迟语义）；
4. 聚合：主帧 nodesText + 每帧一段 `\n--- iframe [ref=f5] url=… ---\n` + 帧内 refs
   加前缀（`[ref=e12]` → `[ref=f5:e12]`，帧内 ref 由该帧自己的快照计数生成，天然不冲突）；
   上限：**通过视口过滤后**最多保留 5 帧（MAX_CAPTURE_FRAMES）、每帧 nodesText 2500 字符、
   聚合文本总 8000 字符（SW 侧收口，sanitize 的 8000 截断不再触发）；
   返回 data 增加 `iframes: [{frameId, url, truncated}]`。

browser_find 同步扩展：FIND 广播到合格帧，逐帧返回匹配行（帧前缀），主帧结果在前，
各帧保留自身 10 行预算，聚合文本 **SW 侧收口 8000 字符**（预算耗尽即停止探测后续帧，
截断处内联注明"更多帧命中已省略"，count 仍是真实总数；sanitize 的 500/8000 截断都不再触发）。
sanitize 侧 `browser_find` 进入 isLongText 档（MAX_STR 8000）——修复既有缺陷：find 的
matches 逐行清单此前吃默认档 500 字符截断，主帧命中稍多就会拦腰斩断。

### 4.3 帧路由（ref 前缀解析）

- executor 新增 `parseFrameRef(ref)`：接受 `f5:e12` / `[ref=f5:e12]` / `e12` / `[ref=e12]`，
  返回 `{ frameId?: number, bareRef: '[ref=e12]' 格式 }`；
- 带 ref 的操作（CLICK/TYPE/SELECT/HOVER/CHECK/UNCHECK/WAIT_FOR）按前缀路由：
  帧前缀 → sendMessage 带 `{frameId}` + 剥前缀的 bareRef；注入兜底用
  `executeScript({ target: { tabId, frameIds: [frameId] } })`；帧已不存在（导航中）→
  ELEMENT_NOT_FOUND + RESCAN；
- **主帧消息必须显式钉死 frameId 0**（自查修订）：all_frames:true 后每个 iframe 都注入了
  content script，`tabs.sendMessage` 缺省广播到所有帧且"最先应答者胜"——快照/导航/按键/
  evaluate/console/network 等所有缺省路径工具若不指定帧，响应会被任意 iframe 竞态抢占
  （`browser_navigate` 甚至会改掉 iframe 的 location）。`sendToContentScriptWithInjection`
  缺省一律 `{frameId: 0}`；
- **帧路由操作的附带快照 ref 加帧前缀**（自查修订）：帧 content script 的
  sendActionResponse 只产出主帧格式 `[ref=eN]`，SW 在帧路由/fill_form 帧分支对
  `result.snapshot.nodesText` 统一加 `f<N>:` 前缀——否则 AI 会把帧内 ref 当主帧 ref 复用，
  误点主帧同号元素；帧不可达（sendMessage 抛错，如帧已随页面跳转销毁）→
  返回 `ELEMENT_NOT_FOUND` + RESCAN 建议（帧 ref 过期的正确动作是重新快照，不是刷新）；
- **快照聚合截断提示计入预算**（自查修订）：聚合文本超 8000 时切到 `8000 - 提示长度`
  再拼接提示，总长恰好 8000——sanitize 按 `> 8000` 判断，恰好 8000 不触发二次截断；
- 主帧 SNAPSHOT/FIND 调用显式覆盖 `frameScope: undefined`（自查修订）：该标记是 SW→帧
  的内部协议，防止 AI 幻觉参数经 args spread 透传误关主帧的同源 iframe 遍历；
- FILL_FORM v1 限制：fields 混跨帧不支持（按第一个 ref 的帧路由，失败如实报错），
  跨帧表单请逐字段 browser_type（提示词注明）；
- `sendToContentScriptWithInjection` / `injectContentScript` 增加可选 `frameId` 参数。

### 4.4 v1 明确不做（文档与提示词如实声明）

- evaluate/list_images/screenshot/press_key 仅主帧（脚本注入到任意帧技术上可行，按需扩展）；
- about:blank/about:srcdoc 小帧可能极少数重复采集（origin 判定的边界），有帧数/字符预算兜底。

## 5. P1-5：原生对话框拦截（dialog-guard）

### 5.1 MAIN world 守卫（新文件 src/content/dialog-guard.ts，零 import 单文件产物）

- manifest 新增第二个 content script：`{ matches: <all_urls>, js: ['dialog-guard.js'],
run_at: 'document_start', world: 'MAIN', all_frames: true }`（MV3 world 字段，
  Chrome 111+；本扩展依赖 side panel 已是 Chrome 114+）；
- document_start 保证在页面任何脚本之前完成包装；幂等标记防 executeScript 重入；
- 包装 `window.alert/confirm/prompt`（原函数存回 `window` 上备份）：alert → 无操作、
  confirm → false、prompt → null（Playwright 默认 dismiss 语义）；记录
  `{type, message, ts}` 到 MAIN world 环形缓冲（上限 20）并 `dispatchEvent(new CustomEvent(
'__starcat-dialog', { detail }))` 跨 world 转发；
- 同文件顺带挂钩 console（log/info/warn/error，参数安全序列化、单条 500 字符、
  缓冲上限 100）+ `window.onerror`/`unhandledrejection` 兜底（页面没调 console 的
  未捕获错误也能看到），CustomEvent `__starcat-log` 转发（P1-6 共用注入点）。

### 5.2 isolated world 侧（新文件 src/content/diagnostics.ts，由 content/index.ts 引入）

- document_start 与 document_idle 之间的事件不能靠 listener 补听 → 初始化时
  CustomEvent 握手：isolated 派发 `__starcat-sync-request`，MAIN 守卫回 `__starcat-sync`
  （全量缓冲），此后靠实时事件增量维护；两份缓冲（dialogs 上限 10、console 上限 100）；
- `GET_DIAGNOSTICS { level? }` 消息：返回 `{ consoleText 逐行, dialogs 最近 5 条,
droppedCount }`；level 过滤 all/info/warn/error（含更高级）。字段名与 commands.ts 的
  slot 名 `level` 一致（SW 默认路径按 args 原样透传，第三轮自查修正了此前
  consoleLevel 与 slot 名失配导致过滤静默失效的问题）；
- SNAPSHOT 响应附带 `recentDialogs`（最近 5 条）——AI 看页面状态时同步看到"有个弹窗
  被自动关了"，不需要额外一步查询。

### 5.3 提示词与诚实原则

- 工具段新增 browser_console_messages；操作原则 25：看到 recentDialogs / 对话框记录时
  **必须如实告知用户**"页面弹出 X 已被自动关闭（confirm 默认拒绝）"，如该弹窗影响任务
  （如确认框），说明影响并让用户决定下一步。

## 6. P1-6：console / network 观测

### browser_console_messages

- 由 §5 的 MAIN world console 钩子 + diagnostics.ts 缓冲实现，工具只读查询；
- `GET_DIAGNOSTICS` 复用；sanitize 按 isLongText 处理（8000 字符）。

### browser_network_requests（performance API 只读 v1）

- dom-perception.ts 新增 `listNetworkRequests(filter?, includeStatic?)`：
  `performance.getEntriesByType('resource')` + navigation 主文档条目；
  动态请求（xmlhttprequest/fetch/beacon）默认包含，静态资源（img/script/css/link 等）
  默认排除（`includeStatic` 开启，对标 Playwright `static: false` 默认值）；
  每行 `- ${initiatorType} ${url(200截断)} ${duration}ms ${transferSize}B ${responseStatus}`；
  上限 80 行 + 总数 + truncated 标记；
- 消息 `LIST_REQUESTS`；executor 路由；commands 注册（filter/includeStatic 可选）；
- **如实边界**（提示词注明）：performance API 拿不到请求头/响应体/HTTP 方法；
  需要响应体时引导用 browser_evaluate（只读约束下也拿不到跨源响应体）或 DevTools。

## 7. 提示词更新（prompts.ts，纯增量）

| 位置         | 内容                                                                                                                                                                                                                                                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 工具段       | +browser_scroll（翻页/懒加载列表滚动，滚动结果自带新快照）；+browser_console_messages；+browser_network_requests；browser_wait_for 行改为"真实轮询等待文本出现/消失，超时会失败返回"；browser_press_key 行注明"不触发原生默认行为（不能滚动/隐式提交），滚动用 browser_scroll、提交优先 click 按钮；焦点在 iframe 内时按不到（按键走主帧），先 click 主帧元素再按" |
| 快照阅读方法 | 追加一句：`[ref=f5:eN]` 表示跨域 iframe 内元素（`f5` 为帧号），操作时 ref 原样传即可，自动路由到对应帧                                                                                                                                                                                                                                                             |
| 操作原则 24  | **滚动与懒加载**：快照里找不到目标且页面可能还有内容（长页/无限流/列表）→ browser_scroll down 后直接读返回的新快照；仍没有再滚；到底（atBottom）后如实告知用户                                                                                                                                                                                                     |
| 操作原则 25  | **对话框如实告知**：recentDialogs 出现时告知用户弹窗内容与"已自动关闭"的事实及影响；不要假装没发生                                                                                                                                                                                                                                                                 |

## 8. 注册表与类型

- commands.ts：+browser_scroll、+browser_console_messages、+browser_network_requests
  （dangerous 均 false，swIntent 同名）；browser_wait_for description 更新为真实等待；
- types/ai.ts：action 联合类型 +3（插在 browser_hover 之后 / browser_tab_list 之前的浏览器组内）；
- 注册表自动派发（AI_CALLABLE_COMMANDS / isAiCallableIntent）零改动——新命令自动可被 AI 调用；
- vite.config.ts：rollup input 增加 `dialog-guard`（dialog-guard.ts 零 import，保证单文件产物）。

## 9. 自查清单（实现后逐条核对）

1. wait_for handler 改异步后 `return true`；SCREENSHOT 提前分流不受影响；
2. 无跨域帧的页面快照返回结构与现状完全一致（不重排字段、不加空段）；
3. 帧路由剥前缀后，帧内 findElementByRef 收到的是主帧格式 `[ref=eN]`（帧内缓存按帧 URL 校验，天然隔离）；
4. CS_NOT_READY 重试语义主帧/帧一致，均单次；
5. sanitize：browser_scroll 进 POST_ACTION_SNAPSHOT_TOOLS；console/network 进 isLongText；
6. 新工具 dangerous 均 false、注册表派发自动生效、手写工具段与注册表描述一致；
7. dialog-guard 幂等（扩展 reload 后 MAIN world 包装仍在，isolated 重新握手即可）；
8. i18n：新错误文案走 content script 硬编码中文（与既有 CS 响应一致），mapContentScriptResponse
   的 `message || error` 透传，无新增 locale key；
9. lint/ts/prettier/i18n-check/build 全绿；**重载扩展后真机验证**；
10. 复查修订（2026-11-24 第二轮自查，§4.2/§4.3 已同步）：主帧消息钉死 frameId 0（广播竞态）、
    帧操作快照 ref 加前缀（误点同号元素）、帧探测 12 保留 5（先过滤后截断）、主帧调用
    显式清 frameScope、press_key 提示词补 iframe 焦点限制——均已实施并重新验证；
11. 复查修订（2026-11-24 第三轮自查，§4.2 已同步）：browser_find 进 sanitize isLongText 档
    （修复 matches 吃 500 字符默认档的既有缺陷）、find 聚合 SW 侧 8000 收口 + 截断如实标注、
    快照聚合截断提示计入预算（不再触发二次截断）、帧路由不可达映射为 ELEMENT_NOT_FOUND +
    RESCAN（与 §4.3 声明一致）——均已实施并重新验证；
12. 复查修订（2026-11-24 第四轮自查，§5.2 已同步）：find 聚合预算扣除截断说明时补上
    join 分隔符（差一会导致总长 8001 仍触发二次截断）、GET_DIAGNOSTICS 消息字段
    consoleLevel → level（与 commands.ts slot 名一致，修复级别过滤静默失效）——
    均已实施并重新验证。

## 10. 验证方案

1. 静态：prettier / type-check / eslint / check-i18n / build——**已全部通过**（2026-11-24，
   dist 含 dialog-guard.js、三个新工具与帧路由代码，与源码一致性已抽查确认）；
2. wait_for：等待"加载中"消失（textGone）、等待出现（text）、超时路径返回 WAIT_TIMEOUT；
3. scroll：普通长页滚动 + 无限流页面滚动两次读快照；atBottom 判定；
4. press_key：焦点在输入框按 Enter（JS 监听型站点）与 Escape 关自定义弹层；
5. iframe：含跨域 iframe 的页面（如 MDN iframe 示例页）快照出现 `--- iframe [ref=fN]` 段，
   对帧内元素 browser_click 成功；
6. 对话框：让页面 alert → 快照 recentDialogs 可见 + 页面不冻结；
7. console/network：含报错的页面 console 列表可见；任意页 network 动态请求列表可见。

> 部署纪律：`npm run build` 后必须在 chrome://extensions **重载扩展**再测（manifest 新增
> webNavigation 权限与 dialog-guard.js 注入条目，重载时一并生效）；已打开的旧标签页由
> sendMessage 兜底注入覆盖，但对话框守卫需要刷新页面才会安装。
