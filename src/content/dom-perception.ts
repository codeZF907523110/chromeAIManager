/**
 * DOM 感知引擎 - 采集 Accessibility Tree
 * 对标 Playwright MCP 的 browser_snapshot 实现
 */

export interface AccessibilityNode {
  role: string
  name: string
  ref: string
  /** DOM 层级深度（序列化时输出行首缩进，给模型提供层级上下文，对标 Playwright 树形快照） */
  depth?: number
  level?: number
  checked?: boolean
  disabled?: boolean
  required?: boolean
  selected?: boolean
  expanded?: boolean
  value?: string
  /** 图片资源地址（img 节点；绝对化，data:/blob: 仅前缀标记，见 normalizeResourceUrl） */
  src?: string
  /** 链接地址（a 节点；绝对化） */
  href?: string
  children?: AccessibilityNode[]
  tagName?: string
  xpath?: string
  rect?: {
    x: number
    y: number
    width: number
    height: number
  }
  iframeSrc?: string
}

export interface PageSnapshot {
  timestamp: number
  url: string
  title: string
  nodes: AccessibilityNode[]
  totalElements: number
  truncated: boolean
}

const MAX_DEPTH = 24
const MAX_ELEMENTS = 500
const REF_PREFIX = 'e'
const MAX_IFRAMES = 3

/** AI 视图最大节点数（与 useAIEngine.sanitizeResult 对 browser_snapshot 的 120 回灌上限一致） */
const MAX_AI_NODES = 120
/** 非 form role 在 AI 视图中的全局最大出现次数，超出部分按 role 汇总为末尾省略标记 */
const MAX_ROLE_TOTAL = 20
/** 表单类 role：输入控件是 agent 的核心操作目标，不参与 role 预算、永远保留 */
const FORM_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'checkbox',
  'radio',
  'slider',
  'switch',
])

let snapshotCache: PageSnapshot | null = null

/**
 * 采集节点 → 活元素弱引用表（docs/perception-data-read.md §15）。
 *
 * 同源 iframe / Shadow DOM 内元素的 xpath 是子树局部路径，主文档 document.evaluate
 * 恒失配（真机"find 稳定命中、操作稳定失败"的根因）。采集时元素就在手上，这里保留
 * WeakRef 供 findElementByRef 直取；双重弱引用（WeakMap 键随快照替换丢弃、WeakRef
 * 值不阻止元素 GC）无内存泄漏面，也不进入 AccessibilityNode 对外接口与序列化。
 */
const nodeElements = new WeakMap<AccessibilityNode, WeakRef<HTMLElement>>()

export function getSnapshotCache(): PageSnapshot | null {
  return snapshotCache
}

export function captureAccessibilityTree(options: {
  maxElements?: number
  includeIframes?: boolean
  /** false 时只返回快照、不写 snapshotCache（UI 辅助采集用，§16：不覆盖 AI ref 缓存） */
  updateCache?: boolean
}): PageSnapshot {
  const maxElements = options.maxElements ?? MAX_ELEMENTS
  const nodes: AccessibilityNode[] = []
  let counter = 0

  function traverseNode(node: Node | null, depth: number, iframeSrc?: string): void {
    if (!node || depth > MAX_DEPTH || nodes.length >= maxElements) {
      return
    }

    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement

      // 未渲染子树整体剪枝：display:none 的后代必然未渲染，aria-hidden 不进入无障碍树。
      // 不剪枝会让 React 应用 DOM 里常驻的 hover 按钮/隐藏弹层淹没有效节点（对标 Chrome a11y tree / Playwright）
      if (isHiddenSubtree(el)) {
        return
      }

      const rect = el.getBoundingClientRect()

      // 采集交互元素（前序：父节点先于子节点，节点顺序 = 文档序，对标 Playwright MCP 的 aria snapshot）。
      // 0×0 的元素未渲染/不可操作，不入快照，但子树继续遍历（visibility:hidden 的子元素可能单独可见）
      if ((rect.width > 0 || rect.height > 0) && isInteractive(el)) {
        const ref = `${REF_PREFIX}${counter++}`
        const role = getRole(el)
        const name = getAccessibleName(el)

        const node: AccessibilityNode = {
          role,
          name,
          ref: `[ref=${ref}]`,
          depth,
          tagName: el.tagName.toLowerCase(),
          xpath: getXPath(el),
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          checked:
            el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')
              ? el.checked
              : undefined,
          disabled:
            'disabled' in el ? (el as HTMLInputElement | HTMLButtonElement).disabled : undefined,
          required: 'required' in el ? (el as HTMLInputElement).required : undefined,
          selected: el instanceof HTMLOptionElement ? el.selected : undefined,
          expanded: el.getAttribute('aria-expanded') === 'true',
          // 标题层级（h1-h6 → level 1-6），帮助 AI 理解页面结构
          level:
            role === 'heading' && /^h[1-6]$/i.test(el.tagName) ? Number(el.tagName[1]) : undefined,
          // input/textarea 都回填当前值，AI 可看到输入框已有内容（如草稿）
          value:
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
              ? el.value.slice(0, 100)
              : undefined,
          // img/a 资源地址：下载图片、链接分析需要 AI 直接拿到 URL（绝对化；
          // data:/blob: 只给标记不给完整值，见 normalizeResourceUrl）
          src:
            el.tagName.toLowerCase() === 'img'
              ? normalizeResourceUrl(el.getAttribute('src'))
              : undefined,
          href:
            el.tagName.toLowerCase() === 'a'
              ? normalizeResourceUrl(el.getAttribute('href'))
              : undefined,
          iframeSrc,
        }
        nodes.push(node)
        // 保留活元素弱引用（§15）：ref 解析直取优先，xpath 仅兜底
        nodeElements.set(node, new WeakRef(el))
      }

      // 无论是否交互，都遍历子元素（关键修复：不能在非交互节点提前 return）
      for (const child of Array.from(el.children)) {
        traverseNode(child, depth + 1, iframeSrc)
      }

      // 处理 Shadow DOM
      if (el.shadowRoot) {
        for (const child of Array.from(el.shadowRoot.childNodes)) {
          traverseNode(child, depth + 1, iframeSrc)
        }
      }
    } else {
      for (const child of Array.from(node.childNodes)) {
        traverseNode(child, depth, iframeSrc)
      }
    }
  }

  traverseNode(document.body, 0)

  // 递归处理 iframe
  if (options.includeIframes !== false) {
    let iframeCount = 0
    const iframes = Array.from(document.querySelectorAll('iframe'))
    for (const iframeEl of iframes) {
      if (iframeCount >= MAX_IFRAMES) break
      try {
        const iframeDoc = iframeEl.contentDocument || iframeEl.contentWindow?.document
        if (iframeDoc && iframeDoc.body) {
          traverseNode(iframeDoc.body, 0, iframeEl.src)
          iframeCount++
        }
      } catch {
        console.warn('[DOM感知] 跨域 iframe 跳过:', iframeEl.src)
      }
    }
  }

  const snapshot: PageSnapshot = {
    timestamp: Date.now(),
    url: window.location.href,
    title: document.title,
    nodes,
    totalElements: counter,
    truncated: counter >= maxElements,
  }

  // 默认刷新 AI ref 缓存；updateCache:false 的辅助采集（自动验证扫描）只返回数据，
  // 不破坏"ref 只属于最近一次 AI snapshot/find"的语义（docs/perception-data-read.md §16）
  if (options.updateCache !== false) {
    snapshotCache = snapshot
  }
  console.log('[DOM感知] 扫描完成, 元素数量=', nodes.length, 'URL=', snapshot.url)
  return snapshot
}

/**
 * 生成回传给 sidepanel（最终给 AI 看）的瘦身快照。
 *
 * 1. 瘦身：只保留 AI 决策需要的字段（role/name/ref 及状态标记），剥掉 xpath/rect/tagName ——
 *    xpath 仅供 content script 内部 findElementByRef 用 snapshotCache 全量副本定位，
 *    传输通道里不需要，且 xpath 字符串较长，回灌 AI 会浪费大量 token。
 * 2. 全局 role 预算：非表单 role 最多出现 MAX_ROLE_TOTAL 次，超出部分按 role 汇总为
 *    末尾"已省略 N 个"标记节点，防止侧边栏历史列表等长列表淹没 AI 视野窗口；
 *    表单类 role 豁免、永远保留。总量上限 MAX_AI_NODES。
 * 3. nodesText：Playwright MCP 式逐行紧凑文本（AI 实际阅读的视图，见 serializeAINodes）。
 * 折叠与瘦身只作用于本函数的返回值，本地 snapshotCache 保留全量数据。
 *
 * @param snapshot 内容脚本采集的完整快照
 * @returns 瘦身 + 折叠后的 AI 视图快照（含 nodesText 文本视图）
 */
export function toAISnapshot(snapshot: PageSnapshot): PageSnapshot & { nodesText: string } {
  const aiNodes = buildAINodes(snapshot.nodes)
  return {
    ...snapshot,
    nodes: aiNodes,
    nodesText: serializeAINodes(aiNodes),
  }
}

/**
 * 归一化 + 转义用于逐行文本的名称/值。
 * 空白归一化：textContent/textarea 常含换行与连续空格，会破坏"一行一元素"格式并干扰
 * 模型阅读与 browser_find 匹配；引号转义：内嵌双引号会破坏 `- role "名称"` 的引号格式。
 *
 * @param text 原始文本
 * @returns 单行、空白归一化、双引号换为单引号的安全文本
 */
export function toLineSafeText(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/"/g, "'").trim()
}

/**
 * 把 AI 视图节点序列化为 Playwright MCP 式逐行文本（本文档 4.1 设计的快照格式）。
 * 每行一个元素：行首缩进表示 DOM 层级（对标 Playwright 树形快照的层级上下文，上限 6 层
 * 防止深层节点产生超长前导空行），格式 `- role "名称" [ref=eN] [状态…]`；折叠标记渲染为普通行。
 * 相比嵌套 JSON，逐行文本 token 更省且模型逐行可读，输入框一目了然。
 *
 * @param nodes 已折叠/瘦身的 AI 视图节点
 * @returns 逐行文本（换行分隔）
 */
function serializeAINodes(nodes: AccessibilityNode[]): string {
  return nodes
    .map((node) => {
      const indent = '  '.repeat(Math.min(node.depth ?? 0, 6))
      let line = `${indent}- ${node.role}`
      if (node.name) line += ` "${toLineSafeText(node.name)}"`
      if (node.ref) line += ` ${node.ref}`
      if (node.level) line += ` [level=${node.level}]`
      if (node.checked !== undefined) line += ` [checked=${node.checked}]`
      if (node.disabled) line += ` [disabled]`
      if (node.required) line += ` [required]`
      if (node.selected !== undefined) line += ` [selected=${node.selected}]`
      if (node.expanded !== undefined) line += ` [expanded=${node.expanded}]`
      if (node.value) line += ` [value="${toLineSafeText(node.value)}"]`
      if (node.src) line += ` [src="${toLineSafeText(node.src)}"]`
      if (node.href) line += ` [href="${toLineSafeText(node.href)}"]`
      if (node.iframeSrc) line += ` [iframe=${node.iframeSrc}]`
      return line
    })
    .join('\n')
}

/** browser_find 返回的最大匹配行数（10 行 × 约 35 字符，控制在 sanitize 500 字符上限内） */
const MAX_FIND_MATCHES = 10

/**
 * browser_find 现采快照的独立采集上限。
 *
 * 不能沿用概览的 MAX_ELEMENTS(500)：数据密集页（如 50 行/页的表格列表）交互元素
 * 超过 500 时，现采在 DOM 前段截断，**DOM 尾部的分页条、行尾操作按钮永远进不了
 * acc 池与 ref 缓存**——find 只能靠文本兜底碰到分页（图标按钮无文本连兜底都不命中，
 * 页码命中也是歧义伪节点）。find 是低频按需召回路径（对标 Playwright 按需定位），
 * 独立放宽上限，概览的 token 经济分层不变（真机复盘，docs/perception-data-read.md §14）。
 */
export const FIND_MAX_CAPTURE_ELEMENTS = 3000

/**
 * 按文本模糊查找页面元素（对标 Playwright 语义 locator getByRole(name)）。
 * 实时重新采集快照（保证返回的 ref 新鲜可用，顺带刷新 snapshotCache），
 * 在**全量**节点上做包含匹配——不经过 toAISnapshot 的 120 总量 / 每 role 预算裁剪：
 * 那两层裁剪只服务"整页概览"控 token，按需检索必须能找回任意被折叠的元素。
 * 匹配范围：可访问名 + 输入框当前值；空白序列归一化、大小写不敏感。
 * 结果按匹配精确度分档排序（名称全等 > 前缀 > 其它包含），防止低质量命中
 * （如历史会话标题恰好包含查询词）挤占 MAX_FIND_MATCHES 配额；同档保持文档序。
 *
 * @param query 查询关键词（如"新对话"）
 * @param role 可选 role 优先筛选（如 "button"，大小写不敏感）。**不作硬过滤**：
 *             页面常用 div/span 模拟按钮（真实 role 是 generic/text），AI 按用户口语
 *             传的 role 只是猜测——命中为空时自动放宽为全量文本命中并标记 roleRelaxed
 * @param options.frameOnly 帧作用域查找（跨域 iframe 聚合时 SW 逐帧下发）：不递归
 *             本帧的同源子 iframe——嵌套帧由 SW 的 getAllFrames 平铺枚举各自采集，避免重复
 * @returns url 查找时所在帧的地址（SW 借此枚举需要聚合检索的跨域帧）；
 *          query/role 原样回传；roleRelaxed 表示 role 限定后零匹配已放宽；
 *          count 命中总数；truncated 是否超过 MAX_FIND_MATCHES；
 *          matches 为 serializeAINodes 逐行文本（含 ref，可直接用于后续点击/输入）。
 *          acc 池零命中时启用文本召回兜底（collectTextFallbackMatches）：命中行
 *          role 为 text，其 ref 可直接喂 browser_read_region 展开所在区域
 */
export function findNodesByText(
  query: string,
  role?: string,
  options?: { frameOnly?: boolean }
): {
  url: string
  query: string
  role?: string
  roleRelaxed: boolean
  count: number
  truncated: boolean
  matches: string
} {
  const keyword = query.replace(/\s+/g, ' ').trim().toLowerCase()
  const roleFilter = role?.trim().toLowerCase()
  const snapshot = captureAccessibilityTree({
    includeIframes: !options?.frameOnly,
    maxElements: FIND_MAX_CAPTURE_ELEMENTS,
  })
  // 先按文本取全量命中池（不过 role）——文本命中是召回底线，role 只影响精度
  const pool = snapshot.nodes.filter((node) => {
    const name = (node.name || '').replace(/\s+/g, ' ').toLowerCase()
    const value = (node.value || '').replace(/\s+/g, ' ').toLowerCase()
    return name.includes(keyword) || value.includes(keyword)
  })
  // role 命中非空 → 返回 role 子集（精确优先）；命中为空 → 放宽为全量池，不因猜测漏检
  let hit = pool
  let roleRelaxed = false
  if (roleFilter) {
    const inRole = pool.filter((node) => node.role.toLowerCase() === roleFilter)
    if (inRole.length > 0) {
      hit = inRole
    } else {
      roleRelaxed = true
    }
  }
  // 召回兜底（docs/perception-data-read.md §4）：快照只采集交互元素，纯文本容器
  //（表格单元格/卡片字段/段落）不产生节点——acc 池零命中时改搜全文档文本，
  // 用带 ref 的伪节点返回（ref 已写入 snapshotCache，可直接喂 browser_read_region）
  if (hit.length === 0) {
    hit = collectTextFallbackMatches(keyword, snapshot)
  }
  hit.sort((a, b) => matchTier(a, keyword) - matchTier(b, keyword))
  return {
    url: window.location.href,
    query,
    role,
    roleRelaxed,
    count: hit.length,
    truncated: hit.length > MAX_FIND_MATCHES,
    matches: serializeAINodes(hit.slice(0, MAX_FIND_MATCHES)),
  }
}

/**
 * 计算节点对关键词的匹配档位（值越小越精确）。
 * 0 = 名称与关键词完全相等；1 = 名称以关键词开头；2 = 其它包含命中（含仅 value 命中）。
 * 配合稳定的 Array.sort 实现"精确优先、档内保持文档序"。
 *
 * @param node 候选节点
 * @param keyword 已归一化的小写关键词
 * @returns 档位数字
 */
function matchTier(node: AccessibilityNode, keyword: string): number {
  const name = (node.name || '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (name === keyword) return 0
  if (name.startsWith(keyword)) return 1
  return 2
}

/** 兜底摘录在命中关键词前后各保留的上下文字符数 */
const FALLBACK_EXCERPT_RADIUS = 40

/**
 * 文本召回兜底：在实时 DOM 上收集包含关键词的"最深命中元素"，生成带 ref 的伪节点。
 * 触发条件是 acc 池零命中——快照的交互门限/aria-hidden 剪枝看不到的纯文本数据
 *（表格单元格、卡片字段等）在这里被找回。剪枝语义与快照刻意不同：只滤未渲染
 *（0×0 rect），**不滤 aria-hidden**——数据读取场景要看见组件库藏在 aria-hidden 里的内容。
 * 伪节点 ref 续接快照计数并追加进 snapshotCache：findElementByRef 可解析，
 * AI 可拿它直接调 browser_read_region 展开所在行/卡片。
 *
 * @param keyword 已归一化的小写关键词
 * @param snapshot 本次 find 刚采集并写入缓存的快照（伪节点追加进去保证 ref 可解析）
 * @returns 伪节点列表（文档序；不在本函数截断，与 acc 路径同由 findNodesByText
 *          统一按 MAX_FIND_MATCHES 收口，保证 truncated 如实上报；无可见命中返回空数组）
 */
function collectTextFallbackMatches(keyword: string, snapshot: PageSnapshot): AccessibilityNode[] {
  const matches: Element[] = []

  /**
   * 递归收集子树内的最深命中元素：textContent 含关键词且子元素无一命中。
   * 只下探命中的子树，整页遍历成本与命中规模线性相关；shadow DOM 同步下探。
   * @param el 当前元素
   */
  const collectDeepest = (el: Element): void => {
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').toLowerCase()
    if (!text.includes(keyword)) return
    const before = matches.length
    for (const child of Array.from(el.children)) {
      collectDeepest(child)
    }
    if (el.shadowRoot) {
      for (const child of Array.from(el.shadowRoot.children)) {
        collectDeepest(child)
      }
    }
    // 子元素无一命中 → 当前元素就是承载该文本的最深容器
    if (matches.length === before) {
      matches.push(el)
    }
  }
  if (document.body) {
    collectDeepest(document.body)
  }

  /** 伪节点 ref 续接快照计数（与既有 ref 不冲突，findElementByRef 可解析） */
  let nextRef = snapshot.totalElements
  const nodes: AccessibilityNode[] = []
  for (const el of matches) {
    const rect = el.getBoundingClientRect()
    // 未渲染（display:none 子树整体 0×0）：数据读取要的是用户能看见的内容
    if (rect.width === 0 && rect.height === 0) continue
    const normalized = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    const idx = normalized.toLowerCase().indexOf(keyword)
    const start = Math.max(0, idx - FALLBACK_EXCERPT_RADIUS)
    const end = Math.min(normalized.length, idx + keyword.length + FALLBACK_EXCERPT_RADIUS)
    const excerpt =
      (start > 0 ? '…' : '') + normalized.slice(start, end) + (end < normalized.length ? '…' : '')
    const node: AccessibilityNode = {
      role: 'text',
      name: excerpt.slice(0, 200),
      ref: `[ref=e${nextRef++}]`,
      depth: 0,
      tagName: el.tagName.toLowerCase(),
      xpath: getXPath(el as HTMLElement),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    }
    nodes.push(node)
    // 伪节点同样保留活元素弱引用（§15）：ref 解析直取优先，xpath 仅兜底
    nodeElements.set(node, new WeakRef(el as HTMLElement))
  }
  if (nodes.length > 0) {
    // 原地追加进快照缓存（find 刚刚刷新过缓存），保证伪节点 ref 可被 findElementByRef 解析
    snapshot.nodes.push(...nodes)
    snapshot.totalElements = nextRef
  }
  return nodes
}

// ========== 图片资源盘点（browser_list_images，docs/image-download-capability.md §3.2） ==========

/** 单个图片资源（仅可下载的 http(s) 资源；data:/blob: 只计数不列出） */
export interface ImageResource {
  /** 绝对地址 */
  url: string
  /** 来源：img = <img> 元素；css-bg = CSS background-image */
  origin: 'img' | 'css-bg'
  /** img 的 alt 文本 */
  alt?: string
  /** 显示宽（CSS 像素，naturalWidth 优先） */
  width?: number
  /** 显示高（CSS 像素，naturalHeight 优先） */
  height?: number
  /** 同一 URL 出现次数 */
  count: number
}

/** 图片资源盘点报告（imagesText 为 AI 阅读的逐行文本视图） */
export interface ImageResourceReport {
  /** 盘点时的页面地址 */
  baseUrl: string
  /** 逐行文本视图，上限 MAX_IMAGE_RESOURCES 行 */
  imagesText: string
  /** 可下载的 <img> 资源数（去重后） */
  imgCount: number
  /** 可下载的 CSS 背景图资源数（去重后） */
  cssBgCount: number
  /** 内联 <svg> 数量（无地址，不可直接下载，仅计数） */
  svgCount: number
  /** data:/blob: 地址的图片数量（不可直接下载，仅计数） */
  inlineDataCount: number
  /** 资源数是否超过 MAX_IMAGE_RESOURCES 被截断 */
  truncated: boolean
}

/** 列表最大行数（逐行文本约 60-140 字符/行，控制在 sanitize 的 8000 字符回灌预算内） */
const MAX_IMAGE_RESOURCES = 100
/** CSS 背景图扫描的最大元素数（全页 getComputedStyle 很贵，按需触发也要设上限） */
const MAX_CSS_SCAN_ELEMENTS = 3000

/**
 * 盘点页面全部图片资源，专供"下载图片"场景（对标"概览负责看、按需检索负责查"原则）。
 * <img> 含隐藏图片（display:none / 轮播未展示帧）——这是资源清单而非交互树，
 * 用户想下载的图可能不在可见区；尺寸供 AI 判断目标（如过滤 1px 跟踪像素）。
 * data:/blob: 与内联 SVG 不可直接下载，只计数并在提示词约定下如实告知用户。
 *
 * @param query 可选过滤关键词（匹配地址或 alt，大小写不敏感包含匹配），图片很多时缩小范围
 * @returns 资源盘点报告（含逐行文本视图）
 */
export function listImageResources(query?: string): ImageResourceReport {
  const keyword = query?.replace(/\s+/g, ' ').trim().toLowerCase()
  const byUrl = new Map<string, ImageResource>()
  let inlineDataCount = 0

  /** 登记一个资源地址：data:/blob: 计数不列出；同 URL 累计出现次数 */
  const addResource = (
    url: string,
    origin: ImageResource['origin'],
    alt?: string,
    width?: number,
    height?: number
  ): void => {
    const raw = (url || '').trim()
    if (!raw) return
    if (/^(data|blob):/i.test(raw)) {
      inlineDataCount++
      return
    }
    const absolute = normalizeResourceUrl(raw)
    if (!absolute) return
    const existing = byUrl.get(absolute)
    if (existing) {
      existing.count++
      return
    }
    byUrl.set(absolute, { url: absolute, origin, alt, width, height, count: 1 })
  }

  for (const img of Array.from(document.querySelectorAll('img'))) {
    const rect = img.getBoundingClientRect()
    addResource(
      img.getAttribute('src') || '',
      'img',
      img.getAttribute('alt') || undefined,
      Math.round(img.naturalWidth || rect.width),
      Math.round(img.naturalHeight || rect.height)
    )
  }

  const elements = Array.from(document.querySelectorAll('*'))
  const scanEnd = Math.min(elements.length, MAX_CSS_SCAN_ELEMENTS)
  for (let i = 0; i < scanEnd; i++) {
    const el = elements[i] as HTMLElement
    if (el instanceof HTMLImageElement) continue
    let bg: string
    try {
      bg = window.getComputedStyle(el).backgroundImage
    } catch {
      continue
    }
    if (!bg || bg === 'none') continue
    for (const m of bg.matchAll(/url\((['"]?)([^'")]+)\1\)/g)) {
      addResource(m[2], 'css-bg')
    }
  }

  const svgCount = document.querySelectorAll('svg').length
  const all = Array.from(byUrl.values())
  const resources = keyword
    ? all.filter(
        (r) =>
          r.url.toLowerCase().includes(keyword) || (r.alt || '').toLowerCase().includes(keyword)
      )
    : all
  const truncated = resources.length > MAX_IMAGE_RESOURCES
  const shown = resources.slice(0, MAX_IMAGE_RESOURCES)

  const lines = shown.map((r) => {
    let line = `- ${r.origin}`
    if (r.alt) line += ` "${toLineSafeText(r.alt)}"`
    if (r.width && r.height) line += ` ${r.width}×${r.height}`
    line += ` src="${toLineSafeText(r.url)}"`
    if (r.count > 1) line += ` (出现${r.count}次)`
    return line
  })

  return {
    baseUrl: window.location.href,
    imagesText: lines.join('\n'),
    imgCount: resources.filter((r) => r.origin === 'img').length,
    cssBgCount: resources.filter((r) => r.origin === 'css-bg').length,
    svgCount,
    inlineDataCount,
    truncated,
  }
}

// ========== 网络请求只读观测（browser_network_requests，docs/browser-capability-p0p1.md §6） ==========

/** 网络请求清单报告（requestsText 为 AI 阅读的逐行文本视图） */
export interface NetworkRequestsReport {
  /** 盘点时的页面地址 */
  baseUrl: string
  /** 逐行文本视图，上限 MAX_NETWORK_LINES 行 */
  requestsText: string
  /** 符合过滤条件的请求总数 */
  totalCount: number
  /** 实际列出的请求数（≤ MAX_NETWORK_LINES） */
  shownCount: number
  /** 请求总数是否超过 MAX_NETWORK_LINES 被截断 */
  truncated: boolean
  /** 主文档导航条目（页面整体加载耗时，无值省略） */
  navDurationMs?: number
}

/** 列表最大行数（逐行约 80-160 字符，控制在 sanitize 的 8000 字符回灌预算内） */
const MAX_NETWORK_LINES = 80
/** 动态请求 initiatorType 集合：默认只列动态请求，静态资源按需 includeStatic 开启 */
const DYNAMIC_INITIATORS = new Set(['xmlhttprequest', 'fetch', 'beacon'])
/** URL 展示最大长度（超长 URL 截断，正常业务 URL 远短于该值） */
const MAX_NETWORK_URL = 200

/**
 * 只读盘点页面网络请求（对标 Playwright MCP browser_network_requests 的观测语义）。
 * 数据来自 performance resource timing——只能拿到 URL/发起类型/耗时/传输大小/HTTP 状态码，
 * **拿不到请求头、响应体与 HTTP 方法**（业界全量方案走 CDP，本扩展不引入 debugger，见审计文档 P2 #10）。
 * 默认只列动态请求（xhr/fetch/beacon），静态资源（img/script/css 等）由 includeStatic 开启——
 * 与 Playwright 的 static:false 默认值一致，防止图片字体淹没 AI 视野。
 *
 * @param filter 可选过滤关键词（URL 大小写不敏感包含匹配）
 * @param includeStatic 是否包含静态资源（img/script/css/link 等），默认 false
 * @returns 网络请求清单报告（含逐行文本视图）
 */
export function listNetworkRequests(
  filter?: string,
  includeStatic?: boolean
): NetworkRequestsReport {
  const keyword = filter?.replace(/\s+/g, ' ').trim().toLowerCase()
  const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
  const matched = entries.filter((entry) => {
    if (!includeStatic && !DYNAMIC_INITIATORS.has(entry.initiatorType)) return false
    if (keyword && !entry.name.toLowerCase().includes(keyword)) return false
    return true
  })
  const truncated = matched.length > MAX_NETWORK_LINES
  const shown = matched.slice(0, MAX_NETWORK_LINES)

  const lines = shown.map((entry) => {
    let line = `- ${entry.initiatorType || 'other'} ${entry.name.slice(0, MAX_NETWORK_URL)}`
    if (entry.duration > 0) line += ` ${Math.round(entry.duration)}ms`
    if (entry.transferSize > 0) line += ` ${entry.transferSize}B`
    // responseStatus（Chrome 109+，TS lib 未收录故局部断言）为 0 表示非 HTTP 获取（如 data:/缓存），有值才展示
    const responseStatus = (entry as PerformanceResourceTiming & { responseStatus?: number })
      .responseStatus
    if (responseStatus && responseStatus > 0) line += ` [${responseStatus}]`
    return line
  })

  const navEntry = performance.getEntriesByType('navigation')[0] as
    PerformanceNavigationTiming | undefined

  return {
    baseUrl: window.location.href,
    requestsText: lines.join('\n'),
    totalCount: matched.length,
    shownCount: shown.length,
    truncated,
    navDurationMs: navEntry && navEntry.duration > 0 ? Math.round(navEntry.duration) : undefined,
  }
}

/**
 * 构建 AI 视图节点列表：瘦身 + 全局 role 预算 + 总量收口。
 *
 * 预算规则：非 form role 最多出现 MAX_ROLE_TOTAL 次（侧边栏历史列表等长列表降噪；
 * 真实列表项常夹杂隐藏按钮导致 role 交替，按全局计数比"连续同 role"更稳）。
 * 被省略的节点按 role 汇总，在末尾追加无 ref 的标记节点（AI 不可点击，纯信息）。
 * 表单 role 豁免预算，永远保留。
 *
 * @param nodes 采集到的完整交互节点（文档序）
 * @returns 瘦身 + 预算收口后的 AI 视图节点列表
 */
function buildAINodes(nodes: AccessibilityNode[]): AccessibilityNode[] {
  const result: AccessibilityNode[] = []
  /** 各 role 已保留的节点数 */
  const keptByRole = new Map<string, number>()
  /** 各 role 已省略的节点数（仅超预算的记录） */
  const omittedByRole = new Map<string, number>()

  for (const node of nodes) {
    if (result.length >= MAX_AI_NODES) break
    if (!FORM_ROLES.has(node.role)) {
      const kept = keptByRole.get(node.role) ?? 0
      if (kept >= MAX_ROLE_TOTAL) {
        omittedByRole.set(node.role, (omittedByRole.get(node.role) ?? 0) + 1)
        continue
      }
      keptByRole.set(node.role, kept + 1)
    }
    result.push(toSlimNode(node))
  }

  // 末尾按 role 汇总省略标记，让 AI 知道视图不完整及省略规模
  for (const [role, count] of omittedByRole) {
    result.push({ role: 'text', name: `（已省略 ${count} 个 ${role} 元素）`, ref: '' })
  }
  return result
}

/**
 * 剥离定位类字段，生成 AI 决策用的瘦节点。
 *
 * @param node 完整节点
 * @returns 只含决策字段的瘦节点
 */
function toSlimNode(node: AccessibilityNode): AccessibilityNode {
  return {
    role: node.role,
    name: node.name,
    ref: node.ref,
    depth: node.depth,
    level: node.level,
    checked: node.checked,
    disabled: node.disabled,
    required: node.required,
    selected: node.selected,
    expanded: node.expanded,
    value: node.value,
    src: node.src,
    href: node.href,
    iframeSrc: node.iframeSrc,
  }
}

/**
 * 按 ref 解析出当前 DOM 中的活元素（click/type/select 等操作的定位入口）。
 *
 * 解析顺序（docs/perception-data-read.md §15）：
 * 1. **直取采集时的活元素**（nodeElements WeakRef）：同源 iframe / Shadow DOM /
 *    SVG camelCase 元素的 xpath 是子树局部路径，主文档 document.evaluate 恒失配——
 *    直取一次性消除这三类"find 稳定命中、操作稳定失败"的结构性断裂；
 * 2. **xpath 兜底**：元素被 remount（翻页/重渲染）后 WeakRef 断链，落回位置式
 *    xpath 重解析——按位编号的既有语义（元素换位则 ref 失效重采）保持不变。
 *
 * @param ref AI 提供的 ref 字符串，兼容 `[ref=eN]` 包装与裸 `eN` 两种形式
 * @returns 活元素；快照缺失/URL 已变/节点不存在/直取断链且 xpath 失配时返回 null
 */
export function findElementByRef(ref: string): HTMLElement | null {
  const snapshot = snapshotCache
  if (!snapshot) return null

  // 跨页面导航后 snapshot 过期，避免使用旧页面的元素引用。
  // 只比对 origin+pathname：SPA 常用 query/hash 微调（replaceState 记录选中态）
  // 并不代表导航，元素仍在原位——存活由直取 + isConnected 自证；真正的文档更换
  // 会让所有活引用断链，放宽判定不降低安全性（§15.7）
  if (stripUrlFingerprint(snapshot.url) !== stripUrlFingerprint(window.location.href)) {
    return null
  }

  const cleanRef = ref.replace('[ref=', '').replace(']', '')
  const node = snapshot.nodes.find((n) => n.ref === `[ref=${cleanRef}]`)
  if (!node) return null

  // 直取活元素：未随 DOM 移除（isConnected 跨 shadow/iframe 边界正确）即命中
  const cached = nodeElements.get(node)?.deref()
  if (cached instanceof HTMLElement && cached.isConnected) {
    return cached
  }

  if (!node.xpath) return null
  try {
    const xpathResult = document.evaluate(
      node.xpath,
      document,
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
      null
    )
    return xpathResult.singleNodeValue as HTMLElement | null
  } catch {
    return null
  }
}

/**
 * 诊断 ref 解析失败的确切原因（真机定位用，docs/perception-data-read.md §15.6）。
 *
 * findElementByRef/validateRef 的失败被折叠成同一句 "Ref 无效"，真机日志无法区分
 * 是无缓存、URL 跳转、ref 过期、活引用断链还是路径失配。本函数逐段复现解析链，
 * 返回人可读的原因描述，由调用方（content/index.ts 五处操作失败分支）附进回传
 * message——AI 日志直接可见，用户无需打开 DevTools。
 *
 * @param ref AI 提供的 ref 字符串（兼容 `[ref=eN]` 包装与裸 `eN`）
 * @returns 失败原因描述（解析正常时也返回状态说明，便于排查下游环节）
 */
export function describeRefResolutionFailure(ref: string): string {
  const snapshot = snapshotCache
  if (!snapshot) return '无快照缓存（本帧尚未采集）'
  if (stripUrlFingerprint(snapshot.url) !== stripUrlFingerprint(window.location.href)) {
    return `页面已跳转（快照于 ${snapshot.url}，当前 ${window.location.href}）`
  }
  const cleanRef = ref.replace('[ref=', '').replace(']', '')
  const node = snapshot.nodes.find((n) => n.ref === `[ref=${cleanRef}]`)
  if (!node) {
    return `ref 不在最近一次快照中（已过期；该快照共 ${snapshot.nodes.length} 节点）`
  }
  // 与 findElementByRef 相同的直取检查：区分"活引用还在但状态异常"与"引用已断"
  const cached = nodeElements.get(node)?.deref()
  if (cached instanceof HTMLElement) {
    if (!cached.isConnected) return '元素已被移出 DOM（页面重渲染，需重新采集）'
    const rect = cached.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return '元素在 DOM 中但尺寸为 0（未渲染）'
    return '解析正常（失败发生在其它环节）'
  }
  if (!node.xpath) return '节点缺少 xpath（采集异常）'
  try {
    const hit = document.evaluate(
      node.xpath,
      document,
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
      null
    ).singleNodeValue
    return hit
      ? '活引用已断且路径重解析命中其它元素（DOM 已重排）'
      : `活引用已断且路径重解析失配（xpath=${node.xpath.slice(0, 120)}）`
  } catch (error) {
    return `路径解析异常（${error instanceof Error ? error.message : String(error)}）`
  }
}

/**
 * 校验 ref 可操作性（点击/输入前的门槛检查）。
 *
 * @param ref AI 提供的 ref 字符串
 * @returns valid + 三类失败码：ELEMENT_NOT_FOUND（解析不到）/ ELEMENT_NOT_VISIBLE
 *          （isConnected 为 false——跨 shadow/iframe 边界的在树判断，替代仅覆盖主文档
 *          的 body.contains；或 0×0 未渲染）。均通过则可操作
 */
export function validateRef(ref: string): { valid: boolean; error?: string } {
  const el = findElementByRef(ref)
  if (!el) {
    return { valid: false, error: 'ELEMENT_NOT_FOUND' }
  }
  if (!el.isConnected) {
    return { valid: false, error: 'ELEMENT_NOT_VISIBLE' }
  }
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    return { valid: false, error: 'ELEMENT_NOT_VISIBLE' }
  }
  return { valid: true }
}

// ========== 内部工具函数 ==========

/**
 * 剥掉 URL 的 query/hash，只留 origin+pathname。
 * 用作"是否跨页导航"的判定基准：SPA 的 query/hash 微调（replaceState 记录选中态）
 * 不更换文档、元素仍在原位，不应判死整份快照的 ref（§15.7）。
 *
 * @param url 完整 URL 字符串
 * @returns origin+pathname；解析失败的非法 URL 原样返回（退化为全串比对）
 */
function stripUrlFingerprint(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.origin + parsed.pathname
  } catch {
    return url
  }
}

/**
 * 判断元素子树是否未渲染（对标 Chrome 无障碍树 / Playwright aria snapshot 的剔除规则）。
 *
 * display:none 的后代必然全部未渲染，可整体剪枝；
 * aria-hidden="true" 的子树按无障碍语义不进入快照。
 * 注意：visibility:hidden 不在此剪枝——后代可能单独声明 visibility:visible，
 * 交由 0×0 采集守卫兜底。
 *
 * @param el 待判定元素
 * @returns true 表示该子树整体不进入快照
 */
function isHiddenSubtree(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') {
    return true
  }
  try {
    return window.getComputedStyle(el).display === 'none'
  } catch {
    // getComputedStyle 可能失败，按可见处理
    return false
  }
}

/**
 * 判断元素是否为交互元素（快照采集门限；browser_read_region 的行格式判定也复用）。
 * 覆盖：原生交互标签、contenteditable、交互 role、onclick 绑定、tabindex 可聚焦、
 * 点击类 data 属性、pointer 光标、label[for]。
 *
 * @param el 待判定元素
 * @returns true 表示按交互元素采集/渲染
 */
export function isInteractive(el: HTMLElement): boolean {
  const tag = el.tagName.toLowerCase()

  if (['a', 'button', 'input', 'select', 'textarea'].includes(tag)) {
    return true
  }

  // contenteditable 元素（富文本编辑器、可编辑 div 等）
  if (el.getAttribute('contenteditable') === 'true' || el.isContentEditable) {
    return true
  }

  const role = el.getAttribute('role')
  if (role && isInteractiveRole(role)) {
    return true
  }

  if (el.onclick !== null || el.getAttribute('onclick') !== null) {
    return true
  }

  if (el.tabIndex >= 0) {
    return true
  }

  const datasetKeys = Object.keys(el.dataset)
  if (datasetKeys.some((k) => /click|tap|action|event|handler|submit|toggle/i.test(k))) {
    return true
  }

  try {
    const style = window.getComputedStyle(el)
    if (style.cursor === 'pointer') {
      return true
    }
  } catch {
    // getComputedStyle 可能失败，忽略
  }

  if (el.tagName.toLowerCase() === 'label' && el.getAttribute('for')) {
    return true
  }

  return false
}

function isInteractiveRole(role: string): boolean {
  const interactiveRoles = new Set([
    'link',
    'button',
    'textbox',
    'checkbox',
    'radio',
    'combobox',
    'tab',
    'menuitem',
    'switch',
    'slider',
    'treeitem',
    'tabpanel',
    'dialog',
    'alert',
    'alertdialog',
    'application',
    'article',
    'banner',
    'cell',
    'columnheader',
    'definition',
    'directory',
    'document',
    'feed',
    'figure',
    'form',
    'grid',
    'gridcell',
    'group',
    'heading',
    'img',
    'list',
    'listbox',
    'listitem',
    'math',
    'meter',
    'navigation',
    'option',
    'progressbar',
    'radiogroup',
    'region',
    'row',
    'rowgroup',
    'rowheader',
    'scrollbar',
    'search',
    'searchbox',
    'separator',
    'spinbutton',
    'status',
    'table',
    'term',
    'timer',
    'toolbar',
    'tooltip',
    'tree',
    'treegrid',
  ])
  return interactiveRoles.has(role)
}

/**
 * 读取元素的无障碍 role（显式 role 属性优先，回退到标签隐含 role）。
 * @param el 目标元素
 * @returns role 字符串（无隐含 role 的标签为 generic）
 */
export function getRole(el: HTMLElement): string {
  const role = el.getAttribute('role')
  if (role) return role

  const tag = el.tagName.toLowerCase()
  const implicitRoles: Record<string, string> = {
    a: 'link',
    button: 'button',
    input: getInputRole(el),
    select: 'listbox',
    textarea: 'textbox',
    img: 'img',
    form: 'form',
    header: 'banner',
    footer: 'contentinfo',
    nav: 'navigation',
    main: 'main',
    aside: 'complementary',
    section: 'region',
    article: 'article',
    details: 'group',
    dialog: 'dialog',
    figure: 'figure',
    figcaption: 'caption',
    video: 'video',
    audio: 'audio',
    canvas: 'canvas',
    table: 'table',
    fieldset: 'group',
    dl: 'list',
    dd: 'listitem',
    dt: 'listitem',
    ol: 'list',
    ul: 'list',
    li: 'listitem',
    h1: 'heading',
    h2: 'heading',
    h3: 'heading',
    h4: 'heading',
    h5: 'heading',
    h6: 'heading',
  }

  return implicitRoles[tag] || 'generic'
}

function getInputRole(el: HTMLElement): string {
  if (!(el instanceof HTMLInputElement)) return 'textbox'
  const type = el.type?.toLowerCase()
  const roleMap: Record<string, string> = {
    text: 'textbox',
    password: 'textbox',
    email: 'textbox',
    tel: 'textbox',
    search: 'searchbox',
    number: 'spinbutton',
    checkbox: 'checkbox',
    radio: 'radio',
    range: 'slider',
    file: 'button',
    submit: 'button',
    reset: 'button',
    image: 'button',
    button: 'button',
    date: 'textbox',
    'datetime-local': 'textbox',
    month: 'textbox',
    week: 'textbox',
    time: 'textbox',
    color: 'color-swatch',
    hidden: '',
  }
  return roleMap[type] || 'textbox'
}

/**
 * 读取元素的可访问名（aria-label > aria-labelledby > alt/placeholder/title/textContent）。
 * @param el 目标元素
 * @returns 空白归一化、截断到 200 字符的可访问名
 */
export function getAccessibleName(el: HTMLElement): string {
  let name = ''

  const ariaLabel = el.getAttribute('aria-label')
  if (ariaLabel) {
    name = ariaLabel
  } else {
    const labelledBy = el.getAttribute('aria-labelledby')
    const labelledEl = labelledBy ? document.getElementById(labelledBy) : null
    if (labelledEl) {
      name = labelledEl.textContent?.trim() || ''
    } else if (el.tagName.toLowerCase() === 'img') {
      name = el.getAttribute('alt') || ''
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      name = el.getAttribute('placeholder') || ''
    } else if (el.isContentEditable) {
      // contenteditable 元素的 placeholder
      name = el.getAttribute('placeholder') || ''
    } else {
      name = el.getAttribute('title') || el.textContent?.trim() || ''
    }
  }

  // 出口统一空白归一化：textContent 常含换行/连续空格，原样进入会破坏 nodesText
  // 的逐行格式，并干扰模型阅读与 browser_find 匹配
  return name.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** 资源 URL 最大保留长度（正常 http(s) URL 远短于该值，超出截断兜底） */
const MAX_RESOURCE_URL = 300

/**
 * 归一化资源地址（img src / a href），快照采集与图片资源列表共用。
 * 1. 相对地址用页面地址绝对化（downloads_download 需要绝对 URL）；
 * 2. data:/blob: 内联地址只给前缀标记——完整值动辄数十 KB，回灌会爆 token，
 *    且 blob URL 跨上下文不可下载，如实标注"不可直接下载"比回灌半截数据诚实；
 * 3. 超长 http(s) URL 截断。
 *
 * @param raw 元素上的原始属性值（可能为 null/undefined）
 * @returns 归一化后的地址；无值返回 undefined
 */
function normalizeResourceUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^(data|blob):/i.test(trimmed)) {
    const head = trimmed.slice(0, 40)
    const kb = Math.max(1, Math.round(trimmed.length / 1024))
    return `${head}…[内联数据 ${kb}KB，不可直接下载]`
  }
  let absolute = trimmed
  try {
    absolute = new URL(trimmed, window.location.href).href
  } catch {
    // 非法 URL 原样截断返回（仍可读，AI 不会把非法值当可用地址用）
  }
  return absolute.length > MAX_RESOURCE_URL ? absolute.slice(0, MAX_RESOURCE_URL) + '…' : absolute
}

function getXPath(el: HTMLElement): string {
  const parts: string[] = []
  let current: HTMLElement | null = el
  while (current && current.nodeType === Node.ELEMENT_NODE) {
    let index = 1
    let sibling = current.previousElementSibling
    while (sibling) {
      if (sibling.tagName === current.tagName) index++
      sibling = sibling.previousElementSibling
    }
    parts.unshift(`${current.tagName.toLowerCase()}[${index}]`)
    current = current.parentElement
  }
  return '/' + parts.join('/')
}
