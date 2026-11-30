# 页面导出：PDF 保存 + Excel/Word/PPT 生成方案

> 状态：方案完成（2026-11-25），待实施。
> 需求：① 把当前页面保存为 PDF，像截图一样支持整页/选区/可视范围三种模式；② 根据当前页面内容生成 Excel、Word、PPT 并下载。
> 用户建议：在截图基础上做，把截好的图转成 PDF 再保存——**采纳**（理由见 §2.1），并补充业界调研结论。

## 1. 业界方案调研结论

### 1.1 PDF：Chrome MV3 没有"打印为 PDF"的扩展 API

- **逐项核对了 tabs API 全量方法表**（developer.chrome.com，2026-11 版）：`captureVisibleTab / create / group / query / update …`——**没有** `saveAsPDF` / `printToPDF` 类方法（`browser.tabs.saveAsPDF` 是 Firefox 专属）。
- 真正的打印级 PDF 只有 CDP `Page.printToPDF`，必须走 `chrome.debugger`——会在浏览器顶部展示"正在调试此浏览器"横幅，**已被审计否决**（docs/browser-capability-audit.md P2 #10，产品定位冲突），不采用。
- `window.print()` 只能唤起打印对话框、无法程序化完成保存，不满足"AI 一句话完成导出"。

**结论**：在"不引入 chrome.debugger"的约束下，**截图 → 图片封装 PDF** 是同类扩展（GoFullPage 等）的标准做法，也正是用户的建议。我们已有工业级整页截图实现（`src/content/screenshot.ts`：fixed 元素分层去重、12 屏上限、16384px canvas 上限、550ms 节流规避 2 次/秒速率限制），方案 1 的核心工作只剩**图片 → PDF 封装**。

### 1.2 PDF 封装库：jsPDF

- jsPDF 是浏览器端 image→PDF 的事实标准（业界主流截图扩展同款思路）。
- v1 采用**单页 = 整图**布局（页面尺寸 = 图片尺寸，GoFullPage 同款"长页 PDF"模式）：实现最简、无切片复杂度。PDF 规范单边上限 14400pt（200 英寸），我们受 canvas 16384px 限制，CSS 像素高度 ≤ 16384/dpr，换算 pt = px × 0.75 远低于上限，安全。
- A4 切片分页排版留作后续增强（§7 明确不做）。

### 1.3 Office 三件套：业界标准生成库

| 格式 | 库 | 选型理由 | 版本（发布日期） |
|------|-----|---------|-----------------|
| xlsx | **exceljs** | npm 原生、持续维护、浏览器构建开箱可用；SheetJS npm 版停在 0.18.5（带已知安全通告且只修在官方 CDN 版本），官方 CDN tarball 当前探测 404 不可达 → 弃 | ^4.4.0（2023-10-19） |
| docx | **docx**（dolanmiu） | OOXML 标准生成的业界标准库，浏览器端 `Packer.toBlob` 直出 | 9.15.3（2026-11-06，避开 6 天前发布的 9.16.0） |
| pptx | **pptxgenjs** | 浏览器端 PPT 生成的业界标准，声明式 slide API | ^4.0.1（2025-06-26） |
| pdf | **jspdf** | 见 §1.2 | ^4.2.1（2026-03-17） |

- 四个库全部 **side panel 内 `await import()` 动态加载**：Vite 自动拆成独立 chunk，**按需加载、主包零增长**；不进入 SW bundle（executor 不 import）。
- 不手写 OOXML/zip（docx/pptx 本质是 zip+XML）：手写违反"优先业界方案"，且 Word/PPT 的 XML 约束多、坑深。

### 1.4 内容来源：AI 生成，不是页面像素复刻

Excel/Word/PPT 的需求是"**根据**当前页面内容生成"，本质是 AI 基于「任务开始时的页面快照」（已含标题、URL、正文 markdown、DOM 元素）+ 对话上下文整理产出文档内容，再由扩展转成真实 Office 文件。这与 PDF（像素级复刻）是两类导出，互不替代。

**AI → 工具的内容表达**（按 Gemini Nano 输出能力定制，单一简单 schema）：

- **Word**：AI 输出 `markdown` 字符串（它最擅长的格式，且聊天回复协议已强制 reply 为 markdown）。side panel 用 **marked 的 lexer**（`marked` 已是依赖，零新增解析器）解析为 token → 映射 docx 元素：heading → Heading 1-3、paragraph → Paragraph、`-`/`1.` 列表 → 项目符号/编号、table → Table、`**bold**`/`*italic*` → TextRun bold/italic。
- **Excel**：AI 输出 `sheets: [{ name, rows: (string|number)[][] } ]`（数组套数组，模型输出这种结构最稳定）。写入时把形如数字的字符串安全转数值（`Number.isFinite` 才转，保留原样兜底）。
- **PPT**：AI 输出 `slides: [{ title, bullets?, notes? }]`，首张 slide 用 title 版式。

## 2. 总体架构

### 2.1 数据流（复用 clientExec 机制）

四个导出命令全部走 **clientExec 模式**（与 tabs_group_move 同机制）：

```
AI 输出 action=export_xxx + args
  → SW executor：参数校验/上限裁剪/PDF 受限页预检/截图采集
    → 返回 { success: true, clientExec: 'export_pdf'|'export_excel'|'export_word'|'export_ppt', ...payload }
      → side panel executeClientExec（useAIEngine）：
        await import(对应库) → 生成 Blob → URL.createObjectURL
        → chrome.downloads.download({ url, filename, conflictAction:'uniquify' })
        → URL.revokeObjectURL
        → 返回干净结果（不含 dataUrl，防止大 payload 进入模型上下文/步骤摘要）
```

- SW 不能 `URL.createObjectURL`（MV3 SW 无此 API），jsPDF/ExcelJS 等 DOM 依赖也不保证 SW 可用 → 转换必须且只能放 side panel，clientExec 机制正是为此而生。
- 结果对象**剥掉 dataUrl 再返回**：整页 PNG dataUrl 可达数 MB，绝不能进入步骤摘要/回灌上下文。

### 2.2 执行位置与目录

- 新目录 `src/exporters/`（普通函数模块，非 composable；仅被 useAIEngine 动态 import，与 SW bundle 隔离）：
  - `exportPdf.ts` — jsPDF 封装：dataUrl PNG → 单页 PDF Blob
  - `exportExcel.ts` — exceljs 封装：sheets → xlsx Blob
  - `exportWord.ts` — docx 封装：marked lexer → docx Blob
  - `exportPpt.ts` — pptxgenjs 封装：slides → pptx Blob
  - `common.ts` — 文件名清洗/默认名、blob → chrome.downloads.download 公共函数、字节数格式化
- SW 侧（executor.ts）只做：参数校验 + PDF 截图采集 + 返回 clientExec 载荷。

## 3. 命令契约（COMMANDS 新增 4 条）

### 3.1 export_pdf

| 参数 | 类型 | 说明 |
|------|------|------|
| mode | `'visible' \| 'full' \| 'area'`，默认 visible | 与截图三模式一一对应 |
| filename | string? | 文件名（不含扩展名，清洗后加 `.pdf`） |

- SW 流程：受限页预检（复用 `restrictedPageResult`）→ 截图：
  - visible：SW 直接 `captureVisibleTab`（复用 `takeScreenshot` 的 visible 分支逻辑）；
  - full / area：复用 `forwardScreenshotToContent`（整页拼接含 fixed 去重 / Shadow DOM 框选，**零改动复用**）；
- 截断提示（>12 屏"仅截取前 N 屏"）通过 `message` 透传，side panel 反馈给用户与 AI。
- 步超时：`export_pdf: 25000`（12 屏 × 780ms ≈ 9.4s + base64 解码/编码 + PDF 封装余量）；新增常量 `EXPORT_PDF_STEP_TIMEOUT_MS = 25000`。
- 布局：单页 = 图片尺寸（pt = px × 0.75），横向居中；PNG 无损嵌入。

### 3.2 export_excel

| 参数 | 类型 | 说明 |
|------|------|------|
| sheets | `{ name: string, rows: (string\|number)[][] }[]` | 工作表数组 |
| filename | string? | 文件名（清洗后加 `.xlsx`） |

- 上限（SW 校验，超出返回 INVALID_PARAMS + 说明）：sheets ≤ 5、每表行 ≤ 500、列 ≤ 30、总单元格 ≤ 20000、单元格文本 ≤ 500 字符。
- exceljs 写入：首行加粗（表头惯例）；数字字符串安全转数值；列宽自适应（按最长单元格截断计算）。

### 3.3 export_word

| 参数 | 类型 | 说明 |
|------|------|------|
| markdown | string ≤ 15000 字符 | 文档正文（markdown 子集：#/##/###、段落、- 与 1. 列表、表格、**粗**/*斜*） |
| title | string? | 文档标题（写入 Heading 0/Title + 文件名缺省来源） |
| filename | string? | 清洗后加 `.docx` |

- marked lexer 解析 → docx 映射（§1.4）；未识别 token 忽略（宽松降级）。
- 超时：`export_word/excel/ppt: 15000`（`EXPORT_OFFICE_STEP_TIMEOUT_MS`）。

### 3.4 export_ppt

| 参数 | 类型 | 说明 |
|------|------|------|
| title | string? | 演示主题（首张标题页） |
| slides | `{ title: string, bullets?: string[] ≤12 条, notes?: string }[] ≤ 20` | 内容页 |
| filename | string? | 清洗后加 `.pptx` |

- pptxgenjs：首张 title 版式（品牌深色渐变底 + 白字标题）；内容页白底、标题栏 + 项目符号要点；`notes` 写演讲者备注。
- 简约样式 v1 一步到位，不做母版/主题编辑。

## 4. 各文件改动清单

| # | 文件 | 改动 |
|---|------|------|
| 1 | `package.json` | 新增 4 依赖（§1.3 版本）；`exceljs` 需在 vite optimizeDeps 观察（纯前端库，Vite 5 默认可处理） |
| 2 | `src/shared/commands.ts` | COMMANDS 追加 4 条（intent/description/slots/swIntent）；**不加 dangerous**（写下载目录是常规操作，agent loop 渐进式确认已覆盖） |
| 3 | `src/service-worker/executor.ts` | 新增 `exportPdf/exportOffice` 校验编排函数 + intent case 分流；PDF 截图复用 takeScreenshot/forwardScreenshotToContent；校验函数带 JSDoc（功能/参数/返回/异常） |
| 4 | `src/shared/constants.ts` | `EXPORT_PDF_STEP_TIMEOUT_MS = 25000`、`EXPORT_OFFICE_STEP_TIMEOUT_MS = 15000` |
| 5 | `src/composables/useAIEngine.ts` | ① STEP_TIMEOUT_OVERRIDES 加 4 键；② executeClientExec 增加 4 个分支（调整开头卫语句：`!r.clientExec` 即接管，groups 判断下沉到分组分支）；③ 失败/成功结果走 i18n 文案 |
| 6 | `src/exporters/*.ts`（新，5 文件） | §2.2；每个导出函数 JSDoc 齐全；动态 import 库在函数体内 |
| 7 | `src/shared/prompts.ts` | ① 工具清单加 4 行（参数 + 使用时机）；② 操作原则加第 28 条：导出内容必须忠实于页面/对话内容、不编造数据，文件由 AI 整理生成要向用户说明，PDF 为图片型（文字不可选中）如实告知；③ batch 说明行排除名单补 export_*（clientExec 命令不可入 batch）；④ chat 优先原则（整理类）补一句"用户明确要文件时用 export_* 工具" |
| 8 | `src/locales/*.json` ×4 | 新增 keys：成功/失败/上限超限反馈（engine.exportPdfDone / engine.exportFileDone / engine.exportFailed / engine.exportLimit 等最终以实现为准，check-i18n 门禁保证四语言齐全） |
| 9 | `docs/dom-operation-architecture.md` | 命令总表补 4 个导出命令（若该文档维护命令清单则同步） |
| 10 | 本文档 | 实施后补"实施记录"节 |

不改动：content script（截图三模式零改动复用）、manifest（无需新权限——downloads 已有；captureVisibleTab 走现有 activeTab/host 授权）、message 协议（SW↔content 无新消息；clientExec 载荷走既有 SW→sidepanel 结果通道）。

## 5. 错误与降级

| 场景 | 码 | 反馈 |
|------|-----|------|
| 参数非法/超上限 | `INVALID_PARAMS`（复用） | message 说明具体上限 |
| 受限页（chrome:// 等） | `PAGE_RESTRICTED`（复用） | 既有文案 |
| 截图失败 | 复用截图既有码链 | 既有文案 |
| 库加载/文档生成失败 | `EXPORT_GENERATE_FAILED`（新，仅 side panel 产生） | i18n 失败文案 + 控制台原因 |
| download 调用失败 | `DOWNLOAD_FAILED`（复用） | i18n 失败文案 |

- 导出属**非破坏性**命令：不进 AGENT_CONFIRM_REQUIRED；dangerous=false。
- 用户取消选区（area 模式 ESC/超时）按截图既有 `USER_CANCELLED/SELECTION_TIMEOUT` 透传。

## 6. 自查（方案审查）

1. **约束核对**：不引入 chrome.debugger ✓（PDF 走截图路线）；不自动下载——下载仅在用户明确要求导出时由 AI 调用触发，与 downloads_download 同语义 ✓；不新增权限 ✓；AI 不造 URL——Office 内容由 AI 整理生成并在回复中说明，PDF 是真实像素 ✓。
2. **clientExec 卫语句改动风险**：现有 3 个分组分支都依赖 `Array.isArray(r.groups)` 前置守卫；改为"flags 接管、groups 下沉"后逐分支核对（ungroup_all / group_move / group_by_domain 均以 `r.groups` 局部校验开头），不影响既有路径。
3. **大 payload 泄漏**：dataUrl 仅在 clientExec 载荷中存在，分支执行后返回的结果不含 dataUrl → 步骤摘要/模型回灌/AI 可见结果均干净。
4. **bundle**：4 库全动态 import；`npm run build` 后核对新增 chunk 均为按需 chunk，主 chunk（sidepanel index）尺寸不增长。
5. ** i18n**：所有用户可见文案走 i18n 四语言；check-i18n 门禁兜底。
6. **模型可用性**：4 个新工具走 prompt 工具清单（现有协议），参数 schema 极简（markdown 字符串 / 数组套数组），符合 Gemini Nano 输出习惯；caps 防失控输出。
7. **可简化性**：PDF 完全复用截图链路（content script 零改动）；Office 内容转换是纯函数（输入 JSON → 输出 Blob），可单测、可扩展（未来加 CSV/MD 导出即加文件）。

## 7. 明确不做（v1）

- chrome.debugger / CDP `Page.printToPDF`（审计既定否决）；
- PDF 的 A4 切片分页排版（当前单页长图模式已满足"保存页面为 PDF"）；
- DOM 表格直取导出（页面已有大表格时绕过 AI 直接抽取行——有价值，留作增强）；
- .md / .csv 附加格式（chat 回复已是 markdown，无需文件化）；
- PPT 母版/主题自定义、Word 页眉页脚。

## 8. 已知限制（对用户如实告知的内容）

- PDF 是**图片型**：文字不可选中/检索，文件比打印级 PDF 大；整页模式最多 12 屏，超长页截断并提示；sticky 元素可能重复（截图链路既有已知限制）；受限页不可导出。
- Excel/Word/PPT 是 **AI 整理生成物**（忠实于页面与对话内容，非页面排版复刻）；受模型单步输出能力限制，超大文档需分主题多次导出。

## 9. 验证清单（实施后逐项执行）

1. `npx prettier --write`（改动文件）→ `npm run type-check` → `npx eslint`（改动文件）→ `npx prettier --check "src/**/*.{vue,ts,css}"` → `node scripts/check-i18n.mjs` → `npm run build` 全绿；
2. build 产物核对：新增 chunk 为动态按需 chunk，主 chunk 不增长；
3. 手动（chrome://extensions 重载后）：
   - `把当前页面保存为 PDF` → visible/full/area 三模式各出一份 PDF，可打开、内容正确；
   - chrome:// 页面尝试导出 PDF → PAGE_RESTRICTED 反馈；
   - `把页面内容整理成 Excel` / `…Word` / `…PPT` → 各生成对应文件，下载记录可见，内容忠实页面；
   - 超上限参数（构造）→ INVALID_PARAMS 反馈；
   - 截图三模式原有功能回归正常（零改动验证）；
   - 分组三命令（clientExec 既有路径）回归正常。

## 10. 实施记录（2026-11-25）

### 10.1 静态验证（全绿）

| 步骤 | 结果 |
|------|------|
| `prettier --write`（改动文件） | 仅 executor.ts 需重排，其余原样 |
| `npm run type-check` | 通过（修复 2 处：marked `List.start` 为 `number \| ''` 需 typeof 收窄；control-regex eslint-disable 注释） |
| `npx eslint`（全部改动文件） | 通过 |
| `prettier --check src/**` | 通过（顺带修复存量 `LandmarkMapBlock.vue` 格式问题，非本次功能引入） |
| `node scripts/check-i18n.mjs` | 通过：562 key × 4 语言对齐 |
| `npm run build` | 通过；既有 db.ts 动/静态混合导入告警为存量现象，与本次无关 |

### 10.2 build 产物 chunk 核对（§6.4 落实）

| 库 | chunk | 体积 | 引用来源 |
|----|-------|------|----------|
| jspdf | `jspdf.es.min.js` | 390 KB | 仅 exportPdf.js 动态引用 |
| exceljs | `exceljs.min.js` | 938 KB | 仅 exportExcel.js 动态引用 |
| docx | `index.js` | 296 KB | 仅 exportWord.js 动态引用 |
| pptxgenjs | `pptxgen.es.js` | 373 KB | 仅 exportPpt.js 动态引用 |
| marked | （sidepanel.js 共享） | - | 聊天渲染既有静态依赖，复用 |

主 chunk `sidepanel.js` 1,610 KB（对比 11-20 旧构建 1,639 KB 不增反降——4 库若混入主包应为 2.5 MB+，确认零泄漏）。

### 10.3 与方案差异点

- §4-8 实际 i18n key（7 个）：`engine.exportPdfDone / engine.exportFileDone / engine.exportFailed / step.exportSaved / sw.exportExcelInvalid / sw.exportWordInvalid / sw.exportPptInvalid`（未用到 engine.exportLimit，上限文案由 SW 复用 INVALID_PARAMS 的 sw.export*Invalid + caps 数值拼装）。
- §4-9 结论：`dom-operation-architecture.md` **无需改动**——其 Action 表仅覆盖 browser_* DOM 操作子系统，export_* 属 COMMANDS 工具子系统，契约以本文档 §3 为准。
- 依赖安装顺带修复存量幽灵依赖：highlight.js（useMarkdown 使用但从未声明）现以 11.12.0 精确写入 package.json。

### 10.4 待办（真实设备）

§9.3 手动清单尚未在真机执行；构建产物已就绪，**需在 chrome://extensions 重载扩展后**按清单逐项验证。

### 10.5 全面复查记录（2026-11-25 第二轮）

复查修复 2 处：

1. **sheet 名去重候选名可能超 31 字符**：原名接近 31 字符时加 `-2` 后缀会超出 Excel 硬限制，ExcelJS 不拦截，Excel 打开触发修复提示。改为加后缀时同步截短基础名（Set 实现，保证候选名唯一且 ≤31 字符）。
2. **export_pdf 返回的 `mode` 字段无消费方**：`result.mode` 的读取点全部在截图命令专属分支（shot.prefix / lastScreenshotMode），export 结果经 executeClientExec 替换后不经过这些分支。按"无冗余"原则移除。

复查确认无问题的关键项：

- **batch 旁路（最重要）**：SW batchExecute 代码级拒绝一切 clientExec 子调用（`CLIENT_EXEC_NOT_SUPPORTED_IN_BATCH`，拒绝桩不含载荷）——即使模型违反提示词把 export_* 塞进 batch，dataUrl 也无泄漏路径；提示词排除行是第二道防线。
- **斜杠路径**：renderExecutionResult 同样调用 executeClientExec（与 agent loop 共用）。
- **步超时语义**：race 只包 SW 调用；executeClientExec（转换+落盘）在 race 外执行，不会被超时误杀；area 选区等待在 SW 截图阶段内，25s 比既有截图命令更宽松，无回归。
- **上限三方一致**：commands.ts description（模型可见）＝ EXPORT_LIMITS ＝ sw.export*Invalid 文案，逐项核对吻合。
- **i18n**：7 个导出 key 四语言 key 与占位符完全一致（自写校验脚本逐 key 比对）。
- **jsPDF 方向**：orientation 与 format [w,h] 同向传入，jsPDF 源码的 reverse 逻辑不会二次交换宽高。
- **toCell 安全性**：空串不误转 0、前导零编号保留字符串、不可完整解析的字符串原样保留。
- **存量化外**：task.count 的占位符在各语言中出现次数不同属翻译语法（合法），非本次引入，i18n 门禁放行。

### 10.6 构建产物修复：Chrome 禁止 `_` 开头的扩展文件名（2026-11-25）

真机加载报 `Cannot load extension with file or directory name __vite-browser-external.js`：Chrome 保留 `_` 开头文件名（`_locales/_metadata` 为系统目录）。旧构建无此问题——exceljs 等新依赖引入了两个 Rollup/Vite 虚拟模块 chunk（`\0` 前缀 id：`commonjs-dynamic-modules`、`vite-browser-external`），默认 `sanitizeFileName` 把 `\0` 换成 `_` 产出 `_`/`__` 开头文件名，触碰 Chrome 加载校验。

修复：`vite.config.ts` rollupOptions.output 增加 `sanitizeFileName`——先按默认语义把 `\0` 替换为 `_`，再剥掉前导下划线（首次尝试只剥下划线导致 `\0` 进入文件路径使 fs 报错，已修正为先替换后剥离的顺序）。验证：dist 根目录仅剩合法的 `_locales`；`pptxgen.es.js` 等引用方已自动重写为新文件名（`import("./vite-browser-external.js")`），无旧名悬挂引用；prettier/type-check/build 全绿。

## 11. 真机实测问题修复：表格直取导出 + evaluate CSP 加固（2026-11-25）

### 11.1 实测暴露的问题

在 fuxi 元数据平台对象列表页实测"梳理列表 → 导出 Excel"失败，链路卡点：

1. **browser_evaluate 被页面 CSP 拦截**：`evaluate.ts` 用 `new Function` 在 isolated world 求值 AI 脚本，而 isolated world 的动态编译受**页面 CSP** 管辖（Chrome 既有行为）；fuxi 页 `script-src 'self'`（无 `unsafe-eval`）直接拒绝。返回的是原始英文 CSP 长文（EVALUATE_FAILED），AI 无从判断不可重试，连试 3 次浪费步数。
2. **表格数据不可达**：快照 500 元素硬上限截断表格行；行文本不在可访问名中（find 对"名称/name"零命中而"字段详情"441 命中）。即便绕过截断，200 行数据也远超 Gemini Nano 的小上下文——**大表格本就不该经过模型**。

平台限制的结论（v1 无解，如实记录）：MV3 扩展自身 CSP 禁止 `new Function`（SW/侧栏同样无法构造），chrome.debugger/CDP 被产品定位否决，userScripts API 自定义 CSP 需 Chrome 135+ + 用户开开发者模式 + 新权限——三者都堵死后，任意字符串脚本在严格 CSP 页面上没有合法求值通道。

### 11.2 方案

**A. evaluate CSP 分类（evaluate.ts）**：catch 中识别 CSP 拒绝（message 含 "Content Security Policy" / "unsafe-eval"）→ 专用错误码 `EVAL_CSP_BLOCKED` + 简短中文 message + suggestion 明示"禁止重试，改用 snapshot/find"（suggestion 经 mapContentScriptResponse 透传给 AI，对应操作原则 5）。

**B. export_excel 新增 source 直取（表格数据绕过模型上下文）**：

- content script 新文件 `src/content/table-extract.ts`：`extractTables(index?)` 纯 DOM 提取（content script 自身代码不受页面 CSP 限制，只有字符串动态求值受限）：
  - 候选收集：① `.el-table` 根节点（Element Plus 结构：header-wrapper 的 th 作表头 + body-wrapper 的 tr 作数据行）② 普通 `<table>`（thead th；无 thead 时首行作表头）；
  - 克隆剔除：固定列克隆表（表头为另一候选的子集且行数相同）与全等表去重；
  - 按数据行数降序排列——最大的真实表格排 0，AI 缺省 index=0 即直取主表；
  - caps 对齐 EXPORT_LIMITS：行 ≤500、列 ≤30、单元格 ≤500 字符；响应含 ≤5 个候选摘要（dims+表头）+ 所选表全量数据 + 截断标记。
- 消息协议：`messages.ts` 增加 `EXTRACT_TABLES`；`content/index.ts` 增加 handler（同步，return false，对齐 LIST_IMAGES 模式）。
- SW（executor.ts）：export_excel 载荷新增可选 `source: {table?: number}`——存在时（source 优先于 sheets）经 getCurrentTab + sendWithReadyRetry 走既有 content 通道提取，成功后**在 SW 内组装** `sheets=[{name, rows:[headers,...rows]}]` → 复用既有 clientExec 链路（side panel 的 runExportClient 零改动）。AI 可见结果只有摘要（表格 index、行列数、表头、截断说明），全量行数据不回灌模型。
- 契约：`commands.ts` export_excel 增加 source slot、description 更新；`prompts.ts` export_excel 工具行改为"页面已有规整表格时 source 直取（保真、不吃上下文），需要筛选/重组的小表格才生成 sheets"；原则 28 补直取说明。
- i18n：`sw.exportTableNotFound`（页面无可提取表格）。

### 11.3 自查（方案审查）

1. **大数据不进模型**：提取结果在 SW 组装为 clientExec 载荷，AI 只见摘要 ✓；500×30=15000 单元格 < EXPORT_LIMITS.excelCells=20000 ✓。
2. **el-table 双表结构**：header-wrapper 表 0 数据行被候选剔除；body-wrapper 表由策略①配对表头 ✓；固定列克隆被子集剔除 ✓。
3. **失败路径**：无表格 → NO_TABLE_FOUND + suggestion；tab 不可达 → 既有 CONTENT_SCRIPT_ERROR；受限页 → 既有 INJECTION_FAILED 分支 ✓。
4. **既有功能零影响**：sheets 路径原样保留（source 缺省时行为不变）；evaluate 只改 catch 分类，黑名单/求值逻辑不动 ✓。
5. **不引入新权限/新依赖** ✓；不违反 CDP 禁令 ✓。

### 11.4 明确不做（v1）

- iframe / Shadow DOM 内表格提取（fuxi 类页面表格在主帧 light DOM；有真实需求再扩展）；
- role=grid ARIA 网格识别（v1 只认 `<table>` 与 `.el-table`）；
- 独立 browser_list_tables 发现命令（直取失败的错误摘要已含候选清单，无需独立命令）；
- userScripts API 自定义 CSP 求值通道（权限/开发者模式成本，留待 v2 评估）。

### 11.5 实施记录（2026-11-25）

- `src/content/evaluate.ts`：catch 内 CSP 特征识别（/Content Security Policy|unsafe-eval/i）→ `EVAL_CSP_BLOCKED` + 中文说明 + 禁止重试的 suggestion；其它异常仍走 EVALUATE_FAILED。
- `src/content/table-extract.ts`（新）：el-table 根配对提取（header-wrapper th / body-wrapper tr）+ 普通 `<table>`（thead 优先、无 thead 首行作表头）；全等签名去重 + 固定列克隆剔除（行数相同且表头/首行均为另一候选子集）+ 按数据行数降序；caps 行 500/列 30/单元格 500 字符与 EXPORT_LIMITS 对齐；空数据行剔除（el-table 的 header-wrapper 表自动落选）。
- `messages.ts` +`EXTRACT_TABLES`；`content/index.ts` 同步 handler（对齐 LIST_IMAGES 模式）。
- `executor.ts`：export_excel 分流（source 存在 → `exportExcelFromPage`，缺省 → 既有 prepareOfficeExport）；新函数走 getCurrentTab + sendWithReadyRetry 既有通道，失败 mapContentScriptResponse 原样透传，catch 与 executeBrowserTool 同构；成功在 SW 内组装 sheets（表头并入首行）→ 既有 clientExec 链路，side panel 零改动。
- `runExportClient`：excel 分支新增 extractionNote（对齐 PDF truncationNote 的做法），SW 提取摘要拼进成功消息——AI 与用户能看到行列数/表头/截断说明。
- 契约/提示词/文案：commands.ts export_excel 增 source slot（"页面规整表格直取优先"）；prompts.ts 工具行与原则 28 同步直取指引；evaluate 工具行补 EVAL_CSP_BLOCKED 禁止重试；i18n +2 key（sw.exportTableExtracted / sw.exportTableTruncated，四语言 564 key 对齐）。
- 验证：prettier / type-check / eslint / i18n / build 全绿；content.js 27.7→30.6KB（提取器）、service-worker.js 52.0→53.0KB、sidepanel.js +0.34KB、dist 无非法 `_` 开头文件。
- 待真机回归：fuxi 对象列表页重测"导出 Excel"（直取路径）；既有 AI 生成 sheets 路径回归（不传 source 行为不变）。

## 12. PPT 落盘被改名 .zip：pptxgenjs blob MIME 缺失（2026-11-27，真机）

### 12.1 现象

真机"根据元数据平台生成介绍 PPT"：生成成功（export_ppt 返回 .pptx，字节数正确），
但下载记录里落盘文件名是 `星猫导出-页面演示-2026-11-27.zip`；用户解压后只看到
`ppt/`、`docProps/` 等目录，没有 .pptx——**解出来的正是 pptx 的 OOXML 内部结构**
（pptx 本质是 zip 容器），文件本身完好，改名回 `.pptx` 即可打开。

### 12.2 根因

`buildPpt` 用 `pptx.write({ outputType: 'blob' })`，pptxgenjs 内部走 JSZip
`zip.generateAsync({ type: 'blob' })`——**JSZip 的 blob 默认 MIME 是
`application/zip`**（需显式传 mimeType 才会覆盖）。`downloadBlob` 经
`URL.createObjectURL` + `chrome.downloads.download` 落盘时，Chrome 按 MIME 校正
保存扩展名：`application/zip` → `.zip`，把显式传入的 `.pptx` 文件名改写。

旁证：Excel（显式 `XLSX_MIME`）、Word（docx 库 Packer.toBlob 自带正确 MIME）、
PDF（jsPDF output('blob') 自带 application/pdf）三条链路真机均未改名——唯一没设置
MIME 的就是 PPT。

### 12.3 修复方案

`buildPpt` 返回前用正确 MIME 重包装：`new Blob([out], { type: PPTX_MIME })`，
PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'。
不改 `downloadBlob` 兜底（按扩展名反查 MIME 的映射表属过度设计；其余三条链路
事实正确，缺 MIME 是生成侧的责任）。

### 12.4 方案自查

1. 重包装零内容变化（Blob 拷贝的是同一份二进制），只修正 type 元数据；
2. 与 Excel 的做法（生成侧显式 MIME）对齐，四处导出器风格统一；
3. 不影响 clientExec 链路其它环节（buildExcel/buildWord/buildPdf 未动）。

### 12.5 实施记录

（待实施后回填）

2026-11-27 按 §12.3 完成：buildPpt 输出前用 PPTX_MIME
（application/vnd.openxmlformats-officedocument.presentationml.presentation）重包装
Blob（二进制不变，只修正 type），常量注释指向本节。验证：prettier / type-check /
eslint / check-i18n / build（含 check-dist 门禁）全绿；产物抽查 MIME 字符串位于按需
chunk dist/exportPpt.js。用户侧即时解法（无需重测即生效）：把已下载的
星猫导出-页面演示-2026-11-27.zip **直接改名**为 .pptx 即可打开——pptx 本质是 zip
容器，文件内容完好；已解压出的 ppt/、docProps/ 文件夹可删除。真机待回归：重载扩展
后重新导出 PPT，下载记录应为 .pptx 且可直接双击打开。

## 13. PPT 多模板：内置预制模板 + AI 按需选择 + 用户口头指定（2026-11-30）

### 13.1 需求

用户反馈生成的 PPT 过于简陋。要求：①内置多个预制模板；②AI 根据用户需求/
内容类型自动选模板；③支持用户口头指定模板。

### 13.2 业界对照

- **PowerPoint/Keynote 的"主题"**：颜色调色板 + 字体 + 版式原型的组合，内容与
  外观分离——同一份大纲换主题即换外观。本方案的模板正是这个形态：内容模型
  （title/bullets/notes）不变，模板只决定配色/字体/封面与内容页的装饰；
- **AI PPT 工具（Gamma / WPS AI）**：提供风格画廊，AI 按内容类型推荐（商务汇报/
  产品介绍/培训分享/年终总结），用户可显式点名某个风格。对应本方案：prompt 里
  列出模板清单与适用场景，AI 默认按内容选，用户口头指定时如实采用。

### 13.3 设计

**模板注册表**（新文件 `src/shared/ppt-templates.ts`，单一事实来源）：

| id | 名称 | 定位 | 视觉 |
| --- | --- | --- | --- |
| classic | 商务经典（默认） | 通用商务/平台介绍 | 深蓝底封面 + 青→蓝→紫渐变条，白标题；白底内容页 |
| minimal | 极简白 | 技术方案/架构说明 | 白底封面 + 细顶线 + 左对齐深灰标题；内容页细灰下划线 |
| dark | 深色科技 | 技术产品/发布演示 | 全深色底，青色标题 + 青→紫渐变条，浅灰正文 |
| warm | 暖色活力 | 培训分享/团队介绍 | 米色封面 + 橙→玫渐变条；白底内容页橙色点缀 |
| formal | 正式庄重 | 年终总结/对上汇报 | 藏青底封面 + 金色双规则线居中，Georgia 衬线字体 |

模板结构（PptTemplate）：`id/name/desc`（desc 供 AI 选择）+ 视觉旋钮
`coverBg/coverTitle/coverSub/contentBg/titleInk/bodyInk/accents[]/coverStyle
(bottom-strip|top-rule|double-rule)/coverAlign(center|left)/fontFace?`。
`resolvePptTemplate(id?)` 未知/缺省回退 classic。

**链路**：export_ppt 增 `template?` 参数（模板 id）→ SW ppt 分支 optionalString
透传 → clientExec 载荷 → buildPpt 按 resolvePptTemplate 应用视觉旋钮（结构不变：
封面 + 内容页 + notes）。

**提示词**：prompts.ts 的 export_ppt 行从注册表**动态生成**模板清单（单一事实来
源，新增模板自动进提示词）；指引：未指定时按内容类型选；用户口头指定（如"深色
科技风""正式一点"）时映射对应模板；未知名回退 classic 不编造。

### 13.4 方案自查

1. **内容与外观分离**：slides 结构、SW 校验（≤20 页/≤12 条）完全不变，模板只是
   渲染旋钮——不影响既有调用（不传 template 一律 classic，与现状逐字节等价）；
2. **单一事实来源**：注册表被 prompts（清单文案）、SW（无校验仅透传）、
   buildPpt（渲染）三方共用，新增模板只改一个文件；
3. **SW 不做 id 白名单校验**：幻觉 id 在客户端回退 classic（防御式），prompt 已列
   有效值，正常路径不会触发；
4. **pptxgenjs 能力核对**：纯色背景/矩形/文字颜色/字体名/对齐均为基础 API，
   渐变沿用既有"分段矩形"表达，无新依赖；
5. **字体可用性**：formal 用 Georgia（macOS/Windows 均预装；Linux 缺失时
   PowerPoint 退化默认字体，不致错）；其余模板用 pptxgenjs 默认字体。

### 13.5 明确不做（v1）

- 用户自定义模板/上传模板文件、模板预览 UI（无设置界面，v2 议题）；
- 每页版式变化（双栏/图文混排）——内容模型只有 title/bullets，模板先解决配色
  与封面风格；
- 图片背景/复杂形状装饰（体积与版式风险）。

### 13.6 实施记录

（待实施后回填）

2026-11-30 按 §13.3 完成：①新文件 src/shared/ppt-templates.ts——5 套内置模板
（classic 商务经典[默认]/minimal 极简白/dark 深色科技/warm 暖色活力/formal 正式
庄重[Georgia 衬线]）+ resolvePptTemplate 未知回退；②exportPpt.ts 重写为模板驱动
（封面装饰三形态：底部渐变条/细顶线/上下双规则线，标题对齐/字体/全部配色来自模板
旋钮，结构不变）；③SW ppt 分支 template 透传（optionalString，id 合法性客户端兜
底）；④runExportClient 传 r.template；⑤commands.ts 增 template slot；⑥prompts.ts
export_ppt 行从注册表动态生成模板清单（单一事实来源），指引"用户口头指定→映射，
未指定→按内容类型选"。验证：五模板真实生成（tsx 跑 buildPpt）各 ~60KB、MIME 正
确、未知 id 与 classic 字节一致、unzip -t 结构完整各 3 张 slide；解包抽查 XML 确
认各模板专属配色（0F172A/64748B/7DD3FC/FB923C/D4AF37+1E3A5F）与 formal 的
Georgia 字体真实落档；prettier / type-check / eslint / check-i18n / build（含
check-dist 门禁）全绿；产物抽查 sidepanel.js 含模板清单文案、service-worker.js 含
template 透传。真机待验：重新生成 PPT 时口头指定"用深色科技风"应产出 dark 模板。
