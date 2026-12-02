# 星猫 StarCat — AI 浏览器管家

对话式 AI 浏览器助手 Chrome 扩展（Manifest V3）：用一句自然语言指挥浏览器完成日常操作、复杂页面交互、页面内容理解与办公文档导出。

> 对话式 AI 浏览器管家：一句话管理窗口、标签页、书签与历史；模拟人工点击、填表、翻页，自动完成复杂页面操作；智能理解页面内容（含跨域框架），梳理网站/网页并一键导出 PDF/Word/Excel/PPT；隐私安全，Gemini Nano 离线可用，云端模型可选。

## ✨ 功能特性

### 🗣 对话式任务执行（Agent Loop）

- **观察 → 思考 → 执行 → 验证**的智能体循环（最多 50 步），每步过程消息收进可折叠的「本次任务」块
- 任务过程（thought / 步骤摘要）流式实时显示，可随时停止
- 结构化输出 + JSON 修复管道（截断救回、引号保护），并带**截断防护**：被截断救回的工具调用一律拒绝执行，杜绝半截参数造成静默数据损失
- 不可逆操作（删历史/删书签文件夹）强制弹确认卡逐项勾选

### 🖱 浏览器管理（108 个指令）

- **标签页/窗口**：查找、切换、新建、排序、按域名分组、批量关闭、多窗口管理
- **书签**：浏览书签树、搜索、新建、重命名、整理清理
- **历史记录**：按关键词/时间范围检索、清理
- **下载**：创建下载任务、搜索记录、打开文件
- **浏览器设置**：深色/浅色主题、页面缩放、字体、Cookie、站点权限、扩展管理

### 🧲 模拟人工的页面操作

像人一样操作网页：点击、输入、填写表单、选择下拉项、悬停、滚动翻页、按键、等待加载、勾选复选框——支持批量表单填写与翻页采集。

### 🧠 页面感知与内容理解

- 智能页面扫描：交互元素带 `[ref=eN]` 引用，跨域 iframe 单独采集合并（`f5:e12` 帧前缀引用）
- 按文本模糊查找元素、按 ref 展开读取区域结构化全文（表格行、卡片字段、段落正文）
- 只读 JS 求值（黑名单防护 + CDP 降级通道）、console 日志、网络请求盘点
- 截图（可视区/整页/选区）与屏幕录制

### 📄 内容导出（Office 文档）

| 格式 | 说明 |
|---|---|
| PDF | 可视区 / 整页拼接（最多 12 屏）/ 选区框选 |
| Excel (.xlsx) | 页面表格 DOM 直取（保真）或收集数据 `sheets` 传入 |
| Word (.docx) | markdown 正文排版 |
| PPT (.pptx) | 大纲生成，内置 5 套模板：classic 商务经典 / minimal 极简白 / dark 深色科技 / warm 暖色活力 / formal 正式庄重，可口头指定风格 |

导出内容忠实于页面与对话，AI 禁止编造数据。

### 🌐 其它

- **多语言**：简体中文 / English / Deutsch / Español（UI 与 AI 输出语言跟随界面语言）
- **深色 / 浅色主题**：跟随浏览器或手动设置，Element Plus 全套蓝紫主题
- **消息持久化**：IndexedDB 存储，不限量历史 + 按对话轮边界裁剪，重启不丢
- **斜杠命令**：`/` 唤起快捷指令面板
- **语音输入**：Web Speech API

## 🤖 模型接入

在设置面板配置，支持多模型并存、一键切换默认：

| 提供商 | 说明 |
|---|---|
| **Gemini Nano** | Chrome 内置 AI，**离线可用**（需浏览器支持 Built-in AI） |
| OpenAI 兼容 | OpenAI / DeepSeek / GLM（bigmodel.cn）/ 任何 OpenAI 兼容端点 |
| Anthropic | Claude 系列 |
| auto | 自动探测端点类型 |

## 🛠 技术栈与架构

- **Vue 3**（Composition API）+ **TypeScript** + **Vite**
- **Element Plus** 组件库 + CSS 变量主题系统（深/浅色、蓝紫品牌色）
- **vue-i18n** 多语言（sidepanel 与 Service Worker 共用一份词条，脚本防回归校验）
- Chrome **Manifest V3**：Side Panel + Service Worker + Content Scripts（主帧 + MAIN world 弹窗守卫双注入）

```
src/
├── App.vue                  # 侧边栏 UI 入口（设置抽屉/对话框）
├── components/              # 消息列表、气泡、任务块、确认卡、富文本块组件
├── composables/
│   └── useAIEngine.ts       # Agent 循环核心（流式解析、JSON 修复、消息落库）
├── content/                 # 内容脚本：DOM 感知、元素操作、求值、表格抽取、弹窗守卫
├── service-worker/          # 指令路由与执行（chrome.* API 调用收口）
├── exporters/               # PDF/Excel/Word/PPT 生成（动态 import 按需分包）
├── shared/
│   ├── commands.ts          # 108 指令注册表（单一事实来源）
│   ├── prompts.ts           # 系统提示词组装
│   ├── json-repair.ts       # 模型输出 JSON 修复管道
│   ├── message-store.ts     # IndexedDB 消息持久化
│   └── ppt-templates.ts     # PPT 模板注册表
├── locales/                 # 四语言词条（sidepanel 与 SW 共用）
├── styles/                  # 主题 CSS 变量系统
└── ...                      # offscreen/ recording/ utils/ types/ 等支撑目录
```

## 🚀 开发

```bash
# 环境要求 Node >= 18
npm install        # 或 yarn / pnpm

npm run dev        # 开发模式（Vite HMR）
npm run build      # 三段构建（sidepanel / content / dialog-guard）+ dist 内容门禁
npm run type-check # vue-tsc 类型检查
npm run lint       # eslint + prettier + i18n 校验
npm run format     # prettier 格式化
```

### 加载扩展

1. `npm run build`（产物输出到 `dist/`）
2. 打开 `chrome://extensions`，开启「开发者模式」
3. 「加载已解压的扩展程序」→ 选择项目的 `dist/` 目录

## 📖 文档

方案与技术文档在 [`docs/`](./docs/) 目录，按主题组织：

- [`dom-operation-architecture.md`](./docs/dom-operation-architecture.md) — DOM 操作方案 V2
- [`agent-smarts-hardening.md`](./docs/agent-smarts-hardening.md) — Agent 链路加固（截断防护、JSON 修复）
- [`browser-capability-audit.md`](./docs/browser-capability-audit.md) — 浏览器能力盘点
- [`page-export-pdf-office.md`](./docs/page-export-pdf-office.md) — PDF/Office 导出与 PPT 模板
- [`conversation-context-continuity.md`](./docs/conversation-context-continuity.md) — 会话上下文连续性
- [`internationalization.md`](./docs/internationalization.md) — 多语言方案
- [`task-block-metadata-grouping.md`](./docs/task-block-metadata-grouping.md) — 任务块元数据分组
- 其余见目录内文件

## ⚙️ 权限说明

| 权限 | 用途 |
|---|---|
| `tabs` `tabGroups` `sessions` `bookmarks` `history` `downloads` `management` `contentSettings` `topSites` `cookies` | 浏览器管理类指令的只读/受控操作 |
| `scripting` `webNavigation` | 页面元素操作注入与跨域 iframe 结构感知 |
| `debugger` | 按需短暂使用 CDP（页面导出 PDF、求值降级通道），用后立即断开 |
| `sidePanel` `offscreen` `storage` `unlimitedStorage` | 侧边栏 UI、离屏文档、配置与消息持久化 |
| `<all_urls>`（host） | 在任意页面上执行用户明确发起的操作与内容读取 |

所有操作均由用户明确触发，遵循最小侵入原则；AI 严禁编造 URL 与数据。
