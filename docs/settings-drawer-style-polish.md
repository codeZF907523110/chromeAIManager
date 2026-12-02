# 设置抽屉样式优化（含语言下拉框）

## §1 需求与现状问题

设置抽屉（el-drawer btt）与语言下拉框（el-select）此前是 Element Plus 默认样式，与
App 自有的 CSS 变量主题体系（theme.css 的 --app-* 变量、深/浅双主题）脱节：

1. **语言下拉框**：EP 默认白底/方角输入框 + 默认弹层（蓝色 hover、大内边距、
   默认圆角 4px），与 App 的圆角卡片 + --app-bg-input 输入底风格不一致；
2. **设置列表**：cell 用 `opacity: 0.7` 做 hover（文字整体发灰显廉价）、通栏
   border-bottom 分隔（偏桌面表格风）；侧边栏是窄竖屏场景，更适合移动端
   bottom-sheet 的分组圆角卡片风；
3. **抽屉本体**：直角贴边、EP 默认背景色，无"底部抽屉"的形态暗示（顶部圆角 /
   grabber 拖动条是业界 bottom-sheet 惯例）。

## §2 方案（EP 官方 CSS 变量定制，不引第三方主题）

业界惯例：Element Plus 官方推荐通过覆盖组件级 `--el-*` CSS 变量做主题适配，
而非深选择器硬改；弹层用 `popper-class` 挂自定义类。全部颜色取自 theme.css 现有
`--app-*` 变量，深/浅主题自动跟随，不新增色值。

1. **语言下拉框**（重点）：
   - 输入框 `.lang-select`：组件级覆盖 `--el-fill-color-blank / --el-border-color /
     --el-border-color-hover / --el-color-primary / --el-text-color-regular`，圆角 8px，
     宽 140px；hover/聚焦态由 EP 变量机制自动走 accent 色；
   - 弹层 `.settings-select-dropdown`（popper-class，随 body 挂载仍受 html.dark 变量
     约束）：背景 `--app-bg-picker`、边框 `--app-border-picker`、圆角 10px + 阴影；
     选项内缩 6px + 独立圆角 6px（悬浮背景 `--app-picker-item-hover`）、选中项
     accent 色 + 半粗、隐藏小箭头；
   - 同一弹层类复用到添加/编辑模型弹窗的"提供商"下拉，保持设置域内一致。
2. **设置列表**：首页三行包进 `.settings-group`（分组卡片容器，8px 内距 + 6px 行距），
   cell 改圆角 10px + hover 背景（--app-picker-item-hover）替代 opacity，去掉
   border-bottom；抽屉 body 水平内距收零由各组自理（模型列表/关于页补 20px 水平距）。
3. **抽屉本体**：`.el-drawer.settings-drawer` 顶部圆角 16px + 边框 + 背景
   `--app-bg-card`；header 顶部加 36×4 grabber 拖动条（纯装饰，提示可下滑关闭）。

## §3 明确不做（v1）

- 抓取 grabber 真实拖拽手势（el-drawer 自身不支持 btt 拖拽关闭，引入手势库不值得）；
- 全局 EP 主题换肤（--el-color-primary 全局改色影响面大，仅设置域内局部定制）。

## §4 实施记录

2026-12-01 按 §2 完成（全部改动集中在 App.vue 模板 + 全局样式段）：①语言下拉框
`class="lang-select"` + 组件级 --el-* 变量覆盖 + 圆角 8px/宽 140px；②弹层
`popper-class="settings-select-dropdown"`（复用到添加/编辑模型弹窗的提供商下拉）：
--app-bg-picker 底、圆角 10px + 阴影、隐藏箭头、选项内缩圆角条、悬浮背景高亮、
选中 accent + 半粗；③首页三行包 `.settings-group` 分组卡片，cell 圆角 10px +
hover 背景（删 opacity 与 border-bottom），抽屉 body 水平内距收零、模型列表/关于页
自补 20px；④抽屉顶部圆角 16px + 边框 + --app-bg-card 背景，header 加 grabber。
实现前核对了 EP 2.14.3 实际类名（`.el-select__wrapper.is-hovering/.is-focused`、
`.el-select-dropdown__item.is-hovering/.is-selected`）与 drawer 的 $attrs 落点
（class 合并到 `.el-drawer` 元素本身，已读组件源码确认）。验证：prettier /
type-check / eslint / check-i18n / build（含 check-dist）全绿；dist/sidepanel.css
与 sidepanel.js 均含全部四个新类名。真机待验：深/浅两种主题下打开设置抽屉查看
语言下拉框与弹层、分组卡片、grabber 效果。

**2026-12-01 补充**：应用户要求，语言下拉框及弹层的 accent 从全局蓝
（--app-accent #3b82f6）改为用户气泡同款紫 **#8b5cf6**（MessageBubble 用户气泡
渐变 135deg #6366f1→#8b5cf6 的尾色）——`.lang-select` 与 `.settings-select-
dropdown` 各自定义 `--select-accent: #8b5cf6`（弹层挂 body，无法继承组件内变量，
需自定义一份）。已重跑验证套件全绿，dist/sidepanel.css 含新色值。

## §5 Element Plus 全局主题紫化（2026-12-01）

应用户要求，EP 组件主题色从默认蓝整体换成用户气泡同款蓝紫：主色 **#8b5cf6**
（气泡渐变 135deg #6366f1→#8b5cf6 的尾色）。做法（EP 官方 CSS 变量覆盖，theme.css）：

1. `:root` 与 `html.dark` 各定义一套 `--el-color-primary` + light-3/5/7/8/9 + dark-2
   变体（亮色系与白混、暗色系与黑混，遵循 EP dark css-vars 的混色惯例；
   html.dark 必须单独覆盖，否则 EP 内置暗色值因更高优先级会赢过裸 :root）；
2. 主按钮（.el-button--primary）背景直接叠 `linear-gradient(135deg,#6366f1,#8b5cf6)`
   （EP 变量机制不支持渐变，仅按钮背景单独处理），hover/active 用加深档渐变；
3. 其余组件（选中态、focus 描边、tag、switch 等）经 --el-color-primary 自动跟随；
4. §4 补充的 .lang-select / .settings-select-dropdown 局部 --select-accent 冗余，
   简化回 var(--el-color-primary)（全局已是紫）。

验证：套件全绿；真机待验：深/浅主题下设置抽屉、添加/编辑模型弹窗的按钮/选中态
均应为蓝紫色。
