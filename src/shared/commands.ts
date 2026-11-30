/**
 * 命令定义注册表
 * intent：用户意图名；swIntent：SW executor 中的命令名；requiresPrecompute：是否需要 SP 预计算
 * aiHidden：对 AI 隐藏（仅用于斜杠命令向后兼容）
 */

import type { Command } from '../types'

export const COMMANDS: Command[] = [
  // ==================== TABS (9) ====================
  {
    intent: 'tabs_observe',
    description:
      '查询标签页列表（实时）。可用 query（标题/URL 子串）、domain（域名）过滤；不传 currentWindow 时返回所有窗口的标签。返回 id(数字)、title、url、active、pinned、windowId 等字段。查找/切换标签页前必用此工具获取实时列表（标签实时变化，系统提示词概览可能滞后）',
    dangerous: false,
    slots: {
      query: { type: 'string', optional: true, description: '搜索关键词' },
      domain: { type: 'string', optional: true, description: '按域名过滤' },
      currentWindow: {
        type: 'boolean',
        optional: true,
        description: '仅当前窗口',
      },
      pinned: { type: 'boolean', optional: true, description: '仅固定标签' },
      muted: { type: 'boolean', optional: true, description: '仅静音标签' },
      discarded: { type: 'boolean', optional: true, description: '仅休眠标签' },
      maxResults: {
        type: 'number',
        optional: true,
        description: '最大返回数量',
      },
    },
    swIntent: 'tabs_observe',
  },
  {
    intent: 'tabs_create',
    description: '创建新标签页。url 为空则打开空白新标签',
    dangerous: false,
    slots: {
      url: { type: 'string', optional: true, description: '目标 URL' },
      active: { type: 'boolean', optional: true, description: '是否激活' },
      windowId: { type: 'number', optional: true, description: '目标窗口 ID' },
      index: {
        type: 'number',
        optional: true,
        description: '插入位置 (0-based)',
      },
    },
    swIntent: 'tabs_create',
  },
  {
    intent: 'tabs_update',
    description:
      '更新标签页属性。tabId 为空则操作当前标签。可更新 url、active、muted、pinned、discarded；reload=true 刷新页面。注意：tabId 是数字类型',
    dangerous: false,
    slots: {
      tabId: { type: 'number', optional: true, description: '目标标签 ID (数字)' },
      url: { type: 'string', optional: true, description: '更新 URL' },
      active: { type: 'boolean', optional: true, description: '是否激活' },
      muted: { type: 'boolean', optional: true, description: '是否静音' },
      pinned: { type: 'boolean', optional: true, description: '是否固定' },
      discarded: { type: 'boolean', optional: true, description: '是否休眠' },
      reload: { type: 'boolean', optional: true, description: '是否刷新' },
    },
    swIntent: 'tabs_update',
  },
  {
    intent: 'tabs_move',
    description:
      '移动标签页：窗口内调整位置，或跨窗口移动（传 windowId）。tabIds 为空移动当前标签；index 为目标位置(0-based)，-1或缺省=追加到末尾。跨窗口移动时按 tabIds 输入顺序追加到目标窗口末尾',
    dangerous: false,
    slots: {
      tabIds: { type: 'array', optional: true, description: '标签 ID 数组，元素为数字' },
      index: {
        type: 'number',
        optional: true,
        description: '目标位置 (0-based)；-1 或缺省=末尾',
      },
      windowId: {
        type: 'number',
        optional: true,
        description: '目标窗口 ID（跨窗口移动时传，来自 windows_observe）',
      },
    },
    swIntent: 'tabs_move',
  },
  {
    intent: 'tabs_reorder',
    description:
      '按期望顺序一次性重排窗口内全部标签页（排序/分类任务必须用这个，一次调用完成，禁止逐个 tabs_move）。order 传按目标顺序排列的 tabId 数组；未列出的标签保持相对顺序排在后面；固定(pinned)标签不参与重排。返回 sorted 列表（id+title）即最终顺序',
    dangerous: false,
    slots: {
      order: {
        type: 'array',
        description: '期望顺序的标签 ID 数组（数字），来自 tabs_observe 的 id 字段',
      },
      windowId: { type: 'number', optional: true, description: '目标窗口 ID，缺省为当前窗口' },
    },
    swIntent: 'tabs_reorder',
  },
  {
    intent: 'tabs_remove',
    description: '关闭标签页。tabIds 为空关闭当前标签',
    dangerous: true,
    slots: {
      tabIds: {
        type: 'array',
        optional: true,
        description: '要关闭的标签 ID 数组',
      },
    },
    swIntent: 'tabs_remove',
  },
  {
    intent: 'tabs_observe_groups',
    description: '列出标签分组信息',
    dangerous: false,
    slots: {
      maxResults: {
        type: 'number',
        optional: true,
        description: '最大返回数量',
      },
    },
    swIntent: 'tabs_observe_groups',
  },
  {
    intent: 'tabs_group_move',
    description:
      '把整个标签分组移动到另一个窗口（或窗口内其他位置），分组和组内标签顺序保持不变。groupId 从 tabs_observe_groups 获取，windowId 从 windows_observe 获取。移动分组必须用这个命令，禁止用 tabs_move 逐个移动分组内的标签（会把分组拆散）',
    dangerous: false,
    slots: {
      groupId: { type: 'number', description: '分组 id（来自 tabs_observe_groups）' },
      windowId: {
        type: 'number',
        optional: true,
        description: '目标窗口 id（来自 windows_observe）；不传=窗口内移动',
      },
      index: {
        type: 'number',
        optional: true,
        description: '目标位置；-1 或缺省=末尾',
      },
    },
    swIntent: 'tabs_group_move',
  },
  {
    intent: 'tabs_group_by_domain',
    description: '按域名将标签页分组，每个域名创建一个标签组',
    dangerous: false,
    slots: {},
    swIntent: 'tabs_group_by_domain',
  },
  {
    intent: 'ungroup_all',
    description: '一键取消所有标签分组（保留标签本身，支持勾选）',
    dangerous: true, // 批量操作，要求二次确认
    aiHidden: true,
    slots: {
      selectedGroupIds: {
        type: 'number[]',
        optional: true,
        description: '从二次确认卡勾选后回传的子集分组 ID 列表',
      },
    },
    swIntent: 'tabs_ungroup_all',
  },
  {
    intent: 'tabs_ungroup',
    description:
      '取消标签分组（解散分组，标签本身保留）。传 groupIds 取消指定分组；不传则取消所有分组。groupIds 从 tabs_observe_groups 的返回结果获取',
    dangerous: true, // 改变标签结构，需确认
    slots: {
      groupIds: {
        type: 'number[]',
        optional: true,
        description: '要取消的分组 id 列表（从 tabs_observe_groups 获取）；不传=取消所有分组',
      },
    },
    swIntent: 'tabs_ungroup',
  },

  // ==================== BOOKMARKS (7) ====================
  {
    intent: 'bookmarks_observe_tree',
    description:
      '观察书签树结构，返回节点数组，每个节点包含 id(字符串)、title、type(folder|bookmark)、parentId(字符串)、index、path(标题路径如 书签栏/开发工具/xxx)、url、childCount 等字段。传 parentId 只取该文件夹的直接子项（整理某文件夹时用）',
    dangerous: false,
    slots: {
      parentId: {
        type: 'string',
        optional: true,
        description: '只取该文件夹的直接子项（chrome.bookmarks.getChildren）',
      },
      query: { type: 'string', optional: true, description: '按标题/URL 子串过滤' },
      nodeType: {
        type: 'string',
        optional: true,
        description: 'folder | bookmark',
      },
      maxDepth: {
        type: 'number',
        optional: true,
        description: '返回的最大层级深度（默认 6）',
      },
      maxResults: {
        type: 'number',
        optional: true,
        description: '最多返回多少个节点（默认 500）',
      },
    },
    swIntent: 'bookmarks_observe_tree',
  },
  {
    intent: 'bookmarks_move_node',
    description: '按 nodeId 移动书签节点。nodeId 是字符串类型。移动成功后返回新位置信息',
    dangerous: false,
    slots: {
      nodeId: { type: 'string', description: '要移动的节点 id (字符串)' },
      parentId: {
        type: 'string',
        optional: true,
        description: '目标父节点 id (字符串)',
      },
      index: {
        type: 'number',
        optional: true,
        description: '目标位置 (0-based)',
      },
    },
    swIntent: 'bookmarks_move_node',
  },
  {
    intent: 'bookmarks_create_node',
    description: '创建书签或文件夹（带 url 创建书签，不带 url 创建文件夹）。parentId 指定父节点',
    dangerous: false,
    slots: {
      nodeType: {
        type: 'string',
        optional: true,
        description: 'folder | bookmark，仅做一致性校验（bookmark 必须带 url）',
      },
      title: { type: 'string', description: '节点标题' },
      parentId: { type: 'string', description: '父节点 id' },
      url: {
        type: 'string',
        optional: true,
        description: '创建书签时必传；不传则创建文件夹',
      },
      index: {
        type: 'number',
        optional: true,
        description: '可选位置 (0-based)',
      },
    },
    swIntent: 'bookmarks_create_node',
  },
  {
    intent: 'bookmarks_update_node',
    description: '按 nodeId 更新书签节点属性（title/url）',
    dangerous: false,
    slots: {
      nodeId: { type: 'string', description: '节点 id' },
      title: { type: 'string', optional: true, description: '新标题' },
      url: { type: 'string', optional: true, description: '新 URL' },
    },
    swIntent: 'bookmarks_update_node',
  },
  {
    intent: 'bookmarks_open_node',
    description: '按 nodeId 在新标签页打开书签 url',
    dangerous: false,
    slots: {
      nodeId: { type: 'string', description: '书签节点 id' },
    },
    swIntent: 'bookmarks_open_node',
  },
  {
    intent: 'bookmarks_remove_node',
    description: '按 nodeId 删除书签或文件夹',
    dangerous: true,
    slots: {
      nodeId: { type: 'string', description: '要删除的书签/文件夹节点 id', optional: true },
      selectedIds: {
        type: 'string[]',
        description: '从二次确认卡勾选后回传的子集 id 列表',
        optional: true,
      },
    },
    swIntent: 'bookmarks_remove_node',
  },
  {
    intent: 'bookmarks_add_current_page',
    description: '将当前标签页添加为书签',
    dangerous: false,
    slots: {
      title: { type: 'string', optional: true, description: '书签标题' },
    },
    swIntent: 'bookmarks_add_current_page',
  },

  // ==================== WINDOWS (3) ====================
  {
    intent: 'windows_observe',
    description:
      '获取窗口列表。每个窗口含 id、index（第几个窗口，1-based）、tabCount（标签数）、focused、state 等；跨窗口移动标签/分组时从返回结果取目标窗口的 id',
    dangerous: false,
    slots: {
      includeTabs: {
        type: 'boolean',
        optional: true,
        description: '是否包含标签页信息',
      },
    },
    swIntent: 'windows_observe',
  },
  {
    intent: 'windows_create',
    description: '创建新窗口。url 为空创建空白窗口',
    dangerous: false,
    slots: {
      url: { type: 'string', optional: true, description: '目标 URL' },
      incognito: {
        type: 'boolean',
        optional: true,
        description: '是否隐身窗口',
      },
    },
    swIntent: 'windows_create',
  },
  {
    intent: 'windows_update',
    description: '更新窗口属性（focused/maximized 等）',
    dangerous: false,
    slots: {
      windowId: { type: 'number', description: '窗口 ID' },
      focused: { type: 'boolean', optional: true, description: '是否聚焦' },
      state: { type: 'string', optional: true, description: '窗口状态' },
    },
    swIntent: 'windows_update',
  },

  // ==================== HISTORY (2) ====================
  {
    intent: 'history_search',
    description:
      '搜索浏览历史，可按关键词 + 时间范围/具体日期过滤（timeRange 不传默认只搜今天；具体日期用 startDate/endDate）',
    dangerous: false,
    slots: {
      query: { type: 'string', description: '搜索关键词' },
      timeRange: {
        type: 'string',
        optional: true,
        description:
          'today | yesterday | week | month | all，不传默认 today；具体日期请用 startDate/endDate',
      },
      startDate: {
        type: 'string',
        optional: true,
        description: '起始日期 YYYY-MM-DD（本地时区）。查某一天时与 endDate 传同一天',
      },
      endDate: {
        type: 'string',
        optional: true,
        description: '结束日期 YYYY-MM-DD（含当天）。可与 startDate 组合，也可单独使用',
      },
      maxResults: {
        type: 'number',
        optional: true,
        description: '最大返回数量',
      },
    },
    swIntent: 'history_search',
  },
  {
    intent: 'history_remove',
    description: '删除历史记录。支持按时间段或关键词删除',
    dangerous: true,
    slots: {
      timeRange: {
        type: 'string',
        optional: true,
        description: 'today | yesterday | week | month | all',
      },
      query: {
        type: 'string',
        optional: true,
        description: '仅删除匹配关键词的记录',
      },
      selectedUrls: {
        type: 'string[]',
        optional: true,
        description: '从二次确认卡勾选后回传的子集 URL 列表',
      },
    },
    swIntent: 'history_remove',
  },

  // ==================== NAVIGATION (2) ====================
  {
    intent: 'navigate',
    description: '导航到指定 URL。受保护页面(chrome://等)会被拒绝',
    dangerous: false,
    slots: {
      url: { type: 'string', description: '目标 URL' },
      newTab: {
        type: 'boolean',
        optional: true,
        description: '是否新标签打开',
      },
    },
    swIntent: 'navigate',
  },
  {
    intent: 'screenshot',
    description: '截取页面截图。mode: visible(可视区域) | full(整页) | area(选区)，默认 visible',
    dangerous: false,
    slots: {
      mode: {
        type: 'string',
        optional: true,
        description: 'visible | full | area，默认 visible',
      },
      tabId: { type: 'number', optional: true, description: '目标标签 ID' },
    },
    swIntent: 'screenshot',
  },

  // ==================== PAGE (1) ====================
  {
    intent: 'zoom',
    description: '缩放当前页面。direction: in|out|reset',
    dangerous: false,
    slots: {
      direction: { type: 'string', description: 'in | out | reset' },
      tabId: { type: 'number', optional: true, description: '目标标签 ID' },
    },
    swIntent: 'zoom',
  },

  // ==================== DOWNLOADS (3) ====================
  {
    intent: 'downloads_download',
    description: '触发下载指定 URL 的文件',
    dangerous: false,
    slots: {
      url: { type: 'string', description: '要下载的文件 URL' },
      filename: {
        type: 'string',
        optional: true,
        description: '保存的文件名（不含路径）',
      },
      conflictAction: {
        type: 'string',
        optional: true,
        description: '同名冲突处理：uniquify(默认,自动改名) | overwrite(覆盖) | prompt(询问)',
      },
    },
    swIntent: 'downloads_download',
  },
  {
    intent: 'downloads_search',
    description: '查询下载记录。可按文件名关键词或下载状态过滤',
    dangerous: false,
    slots: {
      query: {
        type: 'string',
        optional: true,
        description: '文件名/URL 子串过滤',
      },
      state: {
        type: 'string',
        optional: true,
        description: 'in_progress(进行中) | interrupted(中断) | complete(已完成)',
      },
      maxResults: {
        type: 'number',
        optional: true,
        description: '最大返回数量，默认 20',
      },
    },
    swIntent: 'downloads_search',
  },
  {
    intent: 'downloads_open',
    description: '打开 Chrome 下载管理页面（chrome://downloads/）',
    dangerous: false,
    slots: {},
    swIntent: 'downloads_open',
  },

  // ==================== EXPORT（4）====================
  // 页面导出：PDF 走截图链路（图片型 PDF），Office 三件套由 AI 整理内容后客户端生成
  // （docs/page-export-pdf-office.md）。四者均为 clientExec 命令：SW 校验/采集，
  // side panel 动态加载转换库生成文件并经 chrome.downloads 落盘。不可入 batch。
  {
    intent: 'export_pdf',
    description:
      '把当前页面保存为 PDF 文件。mode: visible(可视区域,默认) | full(整页拼接,最多12屏,超出截断) | area(进入框选模式让用户拖拽选区)。生成的是图片型 PDF（文字不可选中）',
    dangerous: false,
    slots: {
      mode: {
        type: 'string',
        optional: true,
        description: 'visible | full | area，默认 visible',
      },
      filename: {
        type: 'string',
        optional: true,
        description: '保存文件名（不含路径与扩展名，自动加 .pdf）',
      },
    },
    swIntent: 'export_pdf',
  },
  {
    intent: 'export_excel',
    description:
      '把表格数据生成 Excel(.xlsx) 并下载。**页面已有规整表格（列表页/字段表）时用 source 直取**：数据从页面 DOM 直接进文件，保真且不占对话上下文，适合大表格；需要筛选/重组的小规模数据才用 sheets 生成（每表首行为表头；最多 5 表、每表 ≤500 行 × 30 列）。两者二选一，source 优先',
    dangerous: false,
    slots: {
      source: {
        type: 'object',
        optional: true,
        description:
          '页面表格直取：{"table": 0}。table 为候选序号（可省略，默认 0 = 页面上数据最多的表格）；失败时错误摘要会列出其它候选序号可换号重取',
      },
      sheets: {
        type: 'array',
        optional: true,
        description:
          '工作表数组 [{name: "工作表名", rows: [["表头1","表头2"],["值",123]]}]，rows 是二维数组，数字直接写数字不要加引号',
      },
      filename: {
        type: 'string',
        optional: true,
        description: '保存文件名（不含路径与扩展名，自动加 .xlsx）',
      },
    },
    swIntent: 'export_excel',
  },
  {
    intent: 'export_word',
    description:
      '把整理好的文档内容生成 Word(.docx) 并下载。markdown 支持标题/段落/列表/表格/加粗/斜体等子集，≤15000 字符',
    dangerous: false,
    slots: {
      markdown: {
        type: 'string',
        description: '文档正文（markdown：# 标题、段落、- 列表、表格、**加粗**）',
      },
      title: { type: 'string', optional: true, description: '文档标题（显示在正文首行）' },
      filename: {
        type: 'string',
        optional: true,
        description: '保存文件名（不含路径与扩展名，自动加 .docx）',
      },
    },
    swIntent: 'export_word',
  },
  {
    intent: 'export_ppt',
    description:
      '把整理好的大纲生成 PPT(.pptx) 并下载。首张为标题封面，其后每页一个标题+要点列表；最多 20 页、每页 ≤12 条要点',
    dangerous: false,
    slots: {
      title: { type: 'string', optional: true, description: '演示主题（封面标题）' },
      template: {
        type: 'string',
        optional: true,
        description:
          '模板 id（classic/minimal/dark/warm/formal，缺省 classic；用户口头指定风格时映射）',
      },
      slides: {
        type: 'array',
        description:
          '内容页数组 [{title: "页标题", bullets: ["要点1","要点2"], notes: "备注(可选)"}]',
      },
      filename: {
        type: 'string',
        optional: true,
        description: '保存文件名（不含路径与扩展名，自动加 .pptx）',
      },
    },
    swIntent: 'export_ppt',
  },

  // ==================== PAGE THEME (3) ====================
  // 当前网页的深色/浅色（Filter 滤镜反色法，docs/page-theme.md）。
  // page_theme_dark / page_theme_light 是 /dark、/light 斜杠命令的映射条目，对 AI 隐藏
  {
    intent: 'page_theme_set',
    description:
      '切换当前网页的深色/浅色模式（扩展滤镜实现，对所有网页生效）。用户提到"深色/浅色/夜间模式/护眼/太亮/太暗/页面颜色"等需求时，必须直接用本工具（mode: dark 或 light）一步完成，不要用 browser_snapshot/browser_click 去找页面自带的主题切换按钮绕路',
    dangerous: false,
    slots: {
      mode: { type: 'string', description: 'dark | light，缺省 dark' },
    },
    swIntent: 'page_theme_set',
  },
  {
    intent: 'page_theme_dark',
    description: '把当前网页切换为深色模式',
    dangerous: false,
    aiHidden: true,
    slots: {
      mode: { type: 'string', description: 'dark' },
    },
    swIntent: 'page_theme_set',
  },
  {
    intent: 'page_theme_light',
    description: '恢复当前网页的原始颜色',
    dangerous: false,
    aiHidden: true,
    slots: {
      mode: { type: 'string', description: 'light' },
    },
    swIntent: 'page_theme_set',
  },

  // ==================== FONT (4) ====================
  {
    intent: 'font_size_observe',
    description: '查看浏览器默认字号',
    dangerous: false,
    slots: {},
    swIntent: 'font_size_observe',
  },
  {
    intent: 'font_size_update',
    description: '设置浏览器默认字号(small|medium|large|xlarge)',
    dangerous: false,
    slots: {
      size: { type: 'string', description: 'small | medium | large | xlarge' },
    },
    swIntent: 'font_size_update',
  },
  {
    intent: 'font_family_observe',
    description: '查看浏览器默认字体',
    dangerous: false,
    slots: {
      genericFamily: {
        type: 'string',
        optional: true,
        description: 'standard | serif | sansserif | fixed | math',
      },
    },
    swIntent: 'font_family_observe',
  },
  {
    intent: 'font_family_update',
    description: '设置浏览器默认字体',
    dangerous: false,
    slots: {
      family: { type: 'string', description: '字体名称' },
      genericFamily: {
        type: 'string',
        optional: true,
        description: '字体类别',
      },
    },
    swIntent: 'font_family_update',
  },

  // ==================== COOKIES (3) ====================
  {
    intent: 'cookies_observe',
    description:
      '查询 Cookie。按 domain（域名）或 url（URL，取该 URL 关联的所有 cookie）过滤；两者都不传则取当前页面域名',
    dangerous: false,
    slots: {
      domain: {
        type: 'string',
        optional: true,
        description: '按域名过滤',
      },
      url: {
        type: 'string',
        optional: true,
        description: '按 URL 过滤（取该 URL 关联的所有 cookie）',
      },
    },
    swIntent: 'cookies_observe',
  },
  {
    intent: 'cookies_set',
    description: '写入或修改一个 Cookie。需提供 domain、name、value；path 默认 /',
    dangerous: false,
    slots: {
      domain: { type: 'string', description: 'Cookie 域名' },
      name: { type: 'string', description: 'Cookie 名称' },
      value: { type: 'string', description: 'Cookie 值' },
      path: {
        type: 'string',
        optional: true,
        description: '路径，默认 /',
      },
      secure: {
        type: 'boolean',
        optional: true,
        description: '是否仅 HTTPS 传输',
      },
      httpOnly: {
        type: 'boolean',
        optional: true,
        description: '是否仅 HTTP 不可 JS 访问',
      },
      sameSite: {
        type: 'string',
        optional: true,
        description: 'lax | strict | no_restriction（默认 no_restriction）',
      },
      expirationDate: {
        type: 'number',
        optional: true,
        description: '过期时间（自 epoch 起的秒数，不传=会话 cookie）',
      },
    },
    swIntent: 'cookies_set',
  },
  {
    intent: 'cookies_remove',
    description: '清除指定域名的 Cookie',
    dangerous: true,
    slots: {
      domain: { type: 'string', optional: true, description: '域名' },
    },
    swIntent: 'cookies_remove',
  },

  // ==================== TOP_SITES (1) ====================
  {
    intent: 'top_sites_observe',
    description: '查看最常访问的网站',
    dangerous: false,
    slots: {},
    swIntent: 'top_sites_observe',
  },

  // ==================== EXTENSIONS (3) ====================
  {
    intent: 'extensions_observe',
    description: '列出已安装扩展',
    dangerous: false,
    slots: {
      query: { type: 'string', optional: true, description: '可选过滤关键词' },
    },
    swIntent: 'extensions_observe',
  },
  {
    intent: 'extensions_update',
    description: '启用或禁用扩展',
    dangerous: false,
    slots: {
      id: { type: 'string', description: '扩展 ID' },
      enabled: { type: 'boolean', description: '是否启用' },
    },
    swIntent: 'extensions_update',
  },
  {
    intent: 'extensions_remove',
    description: '卸载扩展',
    dangerous: true,
    slots: {
      id: { type: 'string', description: '扩展 ID' },
    },
    swIntent: 'extensions_remove',
  },
  {
    intent: 'extensions_permissions_observe',
    description: '查看本扩展自身拥有的权限（manifest 声明 + optional 权限）',
    dangerous: false,
    slots: {},
    swIntent: 'extensions_permissions_observe',
  },

  // ==================== PERMISSIONS (2) ====================
  {
    intent: 'permissions_observe',
    description: '查看指定域名在 Chrome 中的权限设置',
    dangerous: false,
    slots: {
      domain: { type: 'string', optional: true, description: '域名' },
    },
    swIntent: 'permissions_observe',
  },
  {
    intent: 'permissions_update',
    description: '设置指定域名的权限',
    dangerous: false,
    slots: {
      domain: { type: 'string', description: '域名' },
      setting: {
        type: 'string',
        description: '权限类型：popups/camera/javascript/images/notifications 等',
      },
      value: { type: 'string', description: 'allow | block | default' },
    },
    swIntent: 'permissions_update',
  },

  // ==================== STORAGE (3) ====================
  {
    intent: 'storage_get',
    description:
      '读取扩展存储键值（无 key 列出全部）。area 指定存储区域：local(默认，本机持久)/sync(跨设备同步)/session(SW 生命周期内存级，重启失效)',
    dangerous: false,
    slots: {
      key: {
        type: 'string',
        optional: true,
        description: '存储键名；缺省时返回整个区域的全部键值',
      },
      area: {
        type: 'string',
        optional: true,
        description: '存储区域：local(默认) | sync | session',
      },
    },
    swIntent: 'storage_get',
  },
  {
    intent: 'storage_set',
    description: '写入扩展存储键值对。area 同 storage_get，默认 local',
    dangerous: false,
    slots: {
      key: { type: 'string', description: '存储键名' },
      value: { type: 'any', description: '存储值' },
      area: {
        type: 'string',
        optional: true,
        description: '存储区域：local(默认) | sync | session',
      },
    },
    swIntent: 'storage_set',
  },
  {
    intent: 'storage_remove',
    description: '删除扩展存储中的指定键。area 同 storage_get，默认 local',
    dangerous: false,
    slots: {
      key: { type: 'string', description: '存储键名' },
      area: {
        type: 'string',
        optional: true,
        description: '存储区域：local(默认) | sync | session',
      },
    },
    swIntent: 'storage_remove',
  },

  // ==================== SESSIONS (1) ====================
  {
    intent: 'sessions_restore',
    description: '恢复最近关闭的标签页',
    dangerous: false,
    slots: {
      query: { type: 'string', optional: true, description: '匹配标题/URL' },
    },
    swIntent: 'sessions_restore',
  },

  // ==================== RECORDING (2) ====================
  // 这二个 intent 在 sidepanel 端处理，由 recordingExecutor 接管
  // swIntent: null + clientIntent 非空 = 客户端路由
  {
    intent: 'record_screen',
    description: '开始录制屏幕/窗口/标签页画面（含系统音频）',
    dangerous: false,
    slots: {},
    swIntent: null,
    clientIntent: 'record_screen',
  },
  {
    intent: 'stop_recording',
    description: '停止当前录制并保存视频',
    dangerous: false,
    slots: {},
    swIntent: null,
    clientIntent: 'stop_recording',
  },

  // ==================== BATCH (1) ====================
  {
    intent: 'batch',
    description: '批量执行多个工具调用，一次性返回所有结果。适合同类操作的合并执行',
    dangerous: false,
    slots: {
      calls: {
        type: 'array',
        description: "子调用数组，每项 { tool: '工具名', args: {...} }",
      },
    },
    swIntent: 'batch',
  },

  // ==================== CHROME API 兜底 (1) ====================
  // 专用命令参数表达不了的需求（如任意毫秒时间窗查历史、最近关闭列表）由它兜底
  // 直调 Chrome 扩展 API；SW 侧只放行只读白名单（见 executor CHROME_API_ALLOWLIST）
  {
    intent: 'chrome_api',
    description:
      '兜底直调 Chrome 扩展 API（只读白名单：history.search | sessions.getRecentlyClosed）。仅当专用命令的参数表达不了需求时使用，优先用专用命令',
    dangerous: false,
    slots: {
      api: { type: 'string', description: 'API 全名：history.search | sessions.getRecentlyClosed' },
      args: {
        type: 'object',
        optional: true,
        description: 'API 原生参数对象，时间参数为毫秒时间戳',
      },
    },
    swIntent: 'chrome_api',
  },

  // ==================== 向后兼容：斜杠命令（对 AI 隐藏） ====================
  {
    intent: 'find_tab',
    description: '根据关键词查找标签页并聚焦',
    dangerous: false,
    aiHidden: true,
    slots: {
      query: { type: 'string', description: '搜索关键词' },
    },
    swIntent: 'tabs_observe',
  },
  {
    intent: 'close_duplicate_tabs',
    description: '关闭 URL 重复的标签页',
    dangerous: true,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {
      url: { type: 'string', optional: true, description: '仅去重指定 URL' },
    },
    swIntent: 'tabs_remove',
  },
  {
    intent: 'close_tabs_by_url',
    description: '按 URL 子串或关键词模糊匹配关闭标签',
    dangerous: true,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {
      query: { type: 'string', description: 'URL 子串或关键词（匹配 url/title）' },
    },
    swIntent: 'tabs_remove_by_url',
  },
  {
    intent: 'sort_tabs',
    description: '按域名/标题排序当前窗口标签',
    dangerous: false,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {
      order: { type: 'string', optional: true, description: 'domain | title' },
    },
    swIntent: 'tabs_move',
  },
  {
    intent: 'pin_tab',
    description: '固定当前标签页',
    dangerous: false,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {},
    swIntent: 'tabs_update',
  },
  {
    intent: 'unpin_tab',
    description: '取消固定当前标签页',
    dangerous: false,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {},
    swIntent: 'tabs_update',
  },
  {
    intent: 'duplicate_tab',
    description: '复制当前标签页',
    dangerous: false,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {},
    swIntent: 'tabs_create',
  },
  {
    intent: 'list_groups',
    description: '列出当前窗口所有标签分组',
    dangerous: false,
    aiHidden: true,
    slots: {},
    swIntent: 'tabs_observe_groups',
  },
  {
    intent: 'group_by_domain',
    description: '按域名自动分组同域名的标签页（不含 pinned）',
    dangerous: false,
    aiHidden: true,
    slots: {
      allWindows: {
        type: 'boolean',
        optional: true,
        description: 'true=所有窗口；默认只处理当前窗口',
      },
    },
    swIntent: 'tabs_group_by_domain',
  },
  {
    intent: 'reopen_closed_tab',
    description: '恢复最近关闭的标签',
    dangerous: false,
    aiHidden: true,
    slots: {
      query: { type: 'string', optional: true, description: '匹配标题/URL' },
    },
    swIntent: 'sessions_restore',
  },
  {
    intent: 'search_history',
    description: '搜索浏览历史',
    dangerous: false,
    aiHidden: true,
    slots: {
      query: { type: 'string', description: '搜索关键词' },
      timeRange: {
        type: 'string',
        optional: true,
        description:
          'today | yesterday | week | month | all，不传默认 today；不支持具体日期，枚举外的值会被直接拒绝',
      },
    },
    swIntent: 'history_search',
  },
  {
    intent: 'delete_history',
    description: '删除浏览历史记录',
    dangerous: true,
    aiHidden: true,
    slots: {
      timeRange: {
        type: 'string',
        description:
          'today | yesterday | week | month | all；必填，枚举外的值（如具体日期）会被直接拒绝',
      },
      query: {
        type: 'string',
        optional: true,
        description: '仅删除匹配关键词的记录',
      },
    },
    swIntent: 'history_remove',
  },
  {
    intent: 'new_window',
    description: '在新窗口打开页面',
    dangerous: false,
    aiHidden: true,
    slots: {
      url: {
        type: 'string',
        optional: true,
        description: 'URL，不传则空白窗口',
      },
    },
    swIntent: 'windows_create',
  },
  {
    intent: 'get_cookies',
    description: '查看指定域名的 Cookie',
    dangerous: false,
    aiHidden: true,
    slots: {
      domain: { type: 'string', description: '域名' },
    },
    swIntent: 'cookies_observe',
  },
  {
    intent: 'clear_cookies',
    description: '清除指定域名的 Cookie（无参则取当前页面域名）',
    dangerous: true,
    aiHidden: true,
    slots: {
      domain: {
        type: 'string',
        optional: true,
        description: '域名；缺省时取当前活动标签的域名',
      },
    },
    swIntent: 'cookies_remove',
  },
  {
    intent: 'get_top_sites',
    description: '查看最常访问的网站',
    dangerous: false,
    aiHidden: true,
    slots: {},
    swIntent: 'top_sites_observe',
  },
  {
    intent: 'list_extensions',
    description: '列出所有已安装扩展',
    dangerous: false,
    aiHidden: true,
    slots: {
      query: { type: 'string', optional: true, description: '可选过滤关键词' },
    },
    swIntent: 'extensions_observe',
  },
  {
    intent: 'enable_extension',
    description: '启用指定扩展',
    dangerous: false,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {
      query: { type: 'string', description: '扩展名称或 ID' },
    },
    swIntent: 'extensions_update',
  },
  {
    intent: 'disable_extension',
    description: '禁用指定扩展',
    dangerous: false,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {
      query: { type: 'string', description: '扩展名称或 ID' },
    },
    swIntent: 'extensions_update',
  },
  {
    intent: 'uninstall_extension',
    description: '卸载指定扩展',
    dangerous: true,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {
      query: { type: 'string', description: '扩展名称或 ID' },
    },
    swIntent: 'extensions_remove',
  },
  {
    intent: 'get_site_permissions',
    description: '查看网站的权限设置（弹窗、摄像头、JS 等）',
    dangerous: false,
    aiHidden: true,
    slots: {
      domain: { type: 'string', description: '域名' },
    },
    swIntent: 'permissions_observe',
  },
  {
    intent: 'set_site_permission',
    description: '设置网站权限（如 popups/camera/javascript 等）',
    dangerous: false,
    aiHidden: true,
    slots: {
      domain: { type: 'string', description: '域名' },
      setting: {
        type: 'string',
        description: '权限类型：popups/camera/javascript/images/notifications 等',
      },
      value: { type: 'string', description: 'allow | block | default' },
    },
    swIntent: 'permissions_update',
  },
  {
    intent: 'add_bookmark',
    description: '添加书签（默认为当前页）',
    dangerous: false,
    aiHidden: true,
    slots: {
      title: { type: 'string', optional: true, description: '书签标题' },
      url: {
        type: 'string',
        optional: true,
        description: 'URL，不传则用当前标签',
      },
    },
    swIntent: 'bookmarks_add_current_page',
  },
  {
    intent: 'remove_bookmark',
    description: '删除匹配的书签或文件夹',
    dangerous: true,
    aiHidden: true,
    requiresPrecompute: true,
    slots: {
      query: { type: 'string', description: '书签关键词' },
    },
    swIntent: 'bookmarks_remove_node',
  },

  // ==================== BROWSER DOM 操作（Playwright MCP 兼容）====================
  {
    intent: 'browser_snapshot',
    description: '扫描当前页面，获取所有可交互元素的 Accessibility Tree 快照',
    dangerous: false,
    slots: {
      maxElements: { type: 'number', optional: true, description: '最大元素数量，默认500' },
      includeIframes: { type: 'boolean', optional: true, description: '是否包含iframe，默认true' },
    },
    swIntent: 'browser_snapshot',
  },
  {
    intent: 'browser_find',
    description: '按文本关键词模糊查找页面元素（含快照中被折叠的元素），返回带 ref 的匹配行',
    dangerous: false,
    slots: {
      query: { type: 'string', description: '查找关键词，部分匹配即可，如"新对话"' },
      role: { type: 'string', optional: true, description: '限定元素角色，如 button、textbox' },
    },
    swIntent: 'browser_find',
  },
  {
    intent: 'browser_read_region',
    description:
      '按 ref 展开读取页面区域的结构化全文（含快照看不到的非交互文本，表格行合并为一行），读列表/卡片数据用它',
    dangerous: false,
    slots: {
      ref: { type: 'string', description: '目标元素引用，如快照/find 结果里的 [ref=e12]' },
      up: {
        type: 'number',
        optional: true,
        description: '向上取 N 层祖先作为读取区域（0-6，默认 2，读 ref 所在的行/卡片）',
      },
    },
    swIntent: 'browser_read_region',
  },
  {
    intent: 'browser_list_images',
    description:
      '盘点页面全部图片资源（<img> 与 CSS 背景图，含隐藏图片），返回带绝对地址的清单供下载',
    dangerous: false,
    slots: {
      query: {
        type: 'string',
        optional: true,
        description: '按地址或 alt 关键词过滤，图片很多时用它缩小范围',
      },
    },
    swIntent: 'browser_list_images',
  },
  {
    intent: 'browser_evaluate',
    description:
      '在页面里只读执行一段 JS 表达式，返回 JSON 结果（读取专用工具查不到的属性/样式/meta 等）',
    dangerous: false,
    slots: {
      script: {
        type: 'string',
        description:
          '只读 JS 表达式，如 document.title 或 document.querySelector("meta[name=description]")?.content',
      },
    },
    swIntent: 'browser_evaluate',
  },
  {
    intent: 'browser_console_messages',
    description:
      '读取页面 console 日志与未捕获错误（只读诊断）。「页面为什么报错/不工作」类问题用它看页面真实输出',
    dangerous: false,
    slots: {
      level: {
        type: 'string',
        optional: true,
        description: '日志级别过滤 all | info | warn | error（高级别包含低级别），默认 all',
      },
    },
    swIntent: 'browser_console_messages',
  },
  {
    intent: 'browser_network_requests',
    description:
      '只读盘点页面网络请求（动态请求 xhr/fetch 优先；拿不到请求头/响应体，需要时如实告知用户）',
    dangerous: false,
    slots: {
      filter: { type: 'string', optional: true, description: '按 URL 关键词过滤，如 /api/' },
      includeStatic: {
        type: 'boolean',
        optional: true,
        description: '是否包含图片/脚本等静态资源，默认 false',
      },
    },
    swIntent: 'browser_network_requests',
  },
  {
    intent: 'browser_click',
    description: '点击页面元素，使用 [ref=eN] 引用',
    dangerous: false,
    slots: {
      ref: { type: 'string', description: '元素引用，格式 [ref=eN]' },
    },
    swIntent: 'browser_click',
  },
  {
    intent: 'browser_type',
    description: '向输入框输入文本，使用 [ref=eN] 引用',
    dangerous: false,
    slots: {
      ref: { type: 'string', description: '元素引用，格式 [ref=eN]' },
      text: { type: 'string', description: '要输入的文本' },
      submit: { type: 'boolean', optional: true, description: '输入后是否按Enter提交' },
    },
    swIntent: 'browser_type',
  },
  {
    intent: 'browser_select_option',
    description: '选择下拉框选项',
    dangerous: false,
    slots: {
      ref: { type: 'string', description: 'select 元素引用' },
      value: { type: 'string', description: '要选择的值' },
    },
    swIntent: 'browser_select_option',
  },
  {
    intent: 'browser_hover',
    description: '悬停在元素上',
    dangerous: false,
    slots: {
      ref: { type: 'string', description: '元素引用' },
    },
    swIntent: 'browser_hover',
  },
  {
    intent: 'browser_scroll',
    description:
      '滚动页面（down/up/top/bottom），滚动后自动附带新快照。长页/无限流列表看不到目标内容时用它翻出懒加载内容',
    dangerous: false,
    slots: {
      direction: { type: 'string', description: '滚动方向：down | up | top | bottom' },
      amount: { type: 'number', optional: true, description: '滚动距离(px)，缺省约一屏' },
    },
    swIntent: 'browser_scroll',
  },
  {
    intent: 'browser_press_key',
    description:
      '向当前焦点元素派发按键（如 Enter, Tab, Escape）。注意：不触发原生默认行为——滚动用 browser_scroll、表单提交优先 browser_click 按钮',
    dangerous: false,
    slots: {
      key: { type: 'string', description: '按键名称，如 Enter, Tab, Escape' },
    },
    swIntent: 'browser_press_key',
  },
  {
    intent: 'browser_check',
    description: '勾选复选框或单选框',
    dangerous: false,
    slots: {
      ref: { type: 'string', description: 'checkbox/radio 元素引用' },
    },
    swIntent: 'browser_check',
  },
  {
    intent: 'browser_uncheck',
    description: '取消勾选复选框',
    dangerous: false,
    slots: {
      ref: { type: 'string', description: 'checkbox 元素引用' },
    },
    swIntent: 'browser_uncheck',
  },
  {
    intent: 'browser_fill_form',
    description: '批量填写表单字段',
    dangerous: false,
    slots: {
      fields: { type: 'array', description: '字段列表，每个包含 ref 和 value' },
    },
    swIntent: 'browser_fill_form',
  },
  {
    intent: 'browser_wait_for',
    description:
      '真实等待条件满足：文本出现(text)/文本消失(textGone)/元素可见(ref)，超时返回失败。点击/提交后等加载、等弹层内容时用它',
    dangerous: false,
    slots: {
      text: { type: 'string', optional: true, description: '等待出现的文本' },
      textGone: { type: 'string', optional: true, description: '等待消失的文本，如"加载中"' },
      ref: { type: 'string', optional: true, description: '等待出现的元素引用' },
      timeout: { type: 'number', optional: true, description: '超时时间(ms)，默认5000，最大30000' },
    },
    swIntent: 'browser_wait_for',
  },
  {
    intent: 'browser_take_screenshot',
    description:
      '截取当前页面截图。mode: visible(可视区域) | full(整页) | area(选区)，默认 visible',
    dangerous: false,
    slots: {
      mode: {
        type: 'string',
        optional: true,
        description: 'visible | full | area，默认 visible',
      },
    },
    swIntent: 'browser_take_screenshot',
  },
  {
    intent: 'browser_navigate',
    description: '导航到指定 URL',
    dangerous: false,
    slots: {
      url: { type: 'string', description: '目标 URL' },
    },
    swIntent: 'browser_navigate',
  },
  {
    intent: 'browser_navigate_back',
    description: '浏览器后退',
    dangerous: false,
    slots: {},
    swIntent: 'browser_navigate_back',
  },
  {
    intent: 'browser_navigate_forward',
    description: '浏览器前进',
    dangerous: false,
    slots: {},
    swIntent: 'browser_navigate_forward',
  },
  {
    intent: 'browser_reload',
    description: '刷新当前页面',
    dangerous: false,
    slots: {},
    swIntent: 'browser_reload',
  },

  // ==================== 内置命令 ====================
  {
    intent: 'clear_chat',
    description: '清空所有回话记录',
    dangerous: false,
    aiHidden: true,
    slots: {},
    swIntent: null,
  },
  {
    intent: 'show_help',
    description: '显示所有可用命令',
    dangerous: false,
    slots: {},
    swIntent: null,
  },
  {
    intent: 'unknown',
    description: '无法识别的命令',
    dangerous: false,
    slots: {},
    swIntent: null,
  },
  {
    intent: 'chat',
    description: '闲聊/问候/一般对话',
    dangerous: false,
    slots: {
      reply: { type: 'string', description: 'AI 自然语言回复' },
    },
    swIntent: null,
  },
]

/**
 * 命令映射表（只读）
 */
export const COMMAND_MAP: ReadonlyMap<string, Command> = new Map(COMMANDS.map((c) => [c.intent, c]))

/**
 * agent loop 中仍需人工确认的危险命令（不可逆且影响面大：删浏览历史、删书签文件夹）。
 * 两个消费方保持一致，防止 batch 绕过：
 * - useAIEngine：命中时不注入 force，SW 返回 NEEDS_CONFIRM 走确认卡
 * - executor.batchExecute：batch 子调用命中时拒绝执行（batch 整体注入 force 会绕过确认）
 */
export const AGENT_CONFIRM_REQUIRED: ReadonlySet<string> = new Set([
  'history_remove',
  'bookmarks_remove_node',
])

/**
 * 根据 intent 获取命令定义
 */
export function getCommand(intent: string): Command | undefined {
  return COMMAND_MAP.get(intent)
}

/**
 * 检查命令是否存在
 */
export function hasCommand(intent: string): boolean {
  return COMMAND_MAP.has(intent)
}
