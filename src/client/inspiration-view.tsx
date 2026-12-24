import { useEffect, useMemo, useRef, useState, type FC } from 'react'
import { AlertTriangle, Check, Clipboard, ExternalLink, ImageIcon, ImagePlus, LoaderCircle, Maximize2, Plus, RefreshCw, Search, Shuffle, Sparkles, Star, Trash2, X } from 'lucide-react'
import { Download } from 'lucide-react'
import { INSPIRATION_ROUTE } from '../shared.js'
import { type InspirationCase, type InspirationCatalog, type InspirationSource } from '../inspiration.js'
import { clearInspirationImageCache, evictInspirationImage, fetchInspirationImage } from './inspiration-image-cache.js'
import { loadCachedInspirationCatalog, saveCachedInspirationCatalog } from './inspiration-catalog-cache.js'
import { uiLanguage } from './locale-language.js'
import {
  BAOYU_COMPOSER_SOURCE_ID,
  BAOYU_DEFAULT_SELECTION,
  BAOYU_LABELS_ZH,
  BAOYU_MOODS,
  BAOYU_PALETTES,
  BAOYU_RENDERINGS,
  BAOYU_TEXT_LEVELS,
  BAOYU_TYPES,
  composeBaoyuPrompt,
  randomBaoyuSelection,
  type BaoyuSelection,
} from '../baoyu-compose.js'
import type { LocaleService } from './gallery-view.js'
import { CharacterReferenceView } from './character-reference-view.js'
import type { CharacterRecipeSelection } from '../character-reference-contract.js'

import { pickLocaleText, type UiLanguage } from './locale-language.js'

type Language = UiLanguage

const FAVORITES_STORAGE_KEY = 'dsh-ig-inspiration-favorites'

function loadInspirationFavorites(): Set<string> {
  if (typeof localStorage === 'undefined') return new Set()
  try {
    const raw = localStorage.getItem(FAVORITES_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return new Set(parsed)
    }
  } catch { /* best effort */ }
  return new Set()
}

function saveInspirationFavorites(favorites: Set<string>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(Array.from(favorites)))
  } catch { /* best effort */ }
}

const TAG_MAP_ZH: Record<string, string> = {
  // ── 全部分类 (Categories) ──────────────────────────
  'Architecture & Spaces': '建筑空间',
  'Brand & Logos': '品牌 Logo',
  'Characters & People': '角色人物',
  'Charts & Infographics': '图表信息图',
  'Documents & Publishing': '文档出版',
  'History & Classical Themes': '历史古典',
  'Illustration & Art': '插画艺术',
  'Other Use Cases': '其他案例',
  'Photography & Realism': '摄影写真',
  'Posters & Typography': '海报排版',
  'Products & E-commerce': '产品电商',
  'Scenes & Storytelling': '场景故事',
  'UI & Interfaces': 'UI 界面',

  // ── 全部风格 (Styles) ──────────────────────────────
  '3D': '3D 渲染',
  'Architecture': '建筑空间',
  'Brand': '品牌视觉',
  'Character': '角色人物',
  'Characters': '人物群像',
  'Charts': '图表图解',
  'Classical': '古典艺术',
  'Documents': '文档出版',
  'History': '历史人文',
  'Illustration': '插画手绘',
  'Infographic': '信息图表',
  'Photography': '摄影写真',
  'Poster': '海报封面',
  'Product': '产品设计',
  'Products': '商业产品',
  'Realistic': '写实逼真',
  'Scenes': '场景概念',
  'UI': 'UI 界面',

  // ── 全部场景 (Scenes) ──────────────────────────────
  'Commerce': '商业电商',
  'Creative': '创意设计',
  'Education': '教育科普',
  'Fashion': '时尚潮流',
  'Food': '美食餐饮',
  'Social': '社媒传播',
  'Story': '故事剧情',
  'Tech': '科技未来',
  'Travel': '旅游出行',

  // ── 兼顾其他常见标签与测试用例 ────────────────────────
  'Art': '艺术创作',
  'Minimalist': '极简主义',
  'Vintage': '复古胶片',
  'Cyberpunk': '赛博朋克',
  'Anime': '二次元日系',
  'Watercolor': '水彩手绘',
  'Oil Painting': '油画质感',
}

function translateTag(name: string, lang: Language): string {
  if (lang !== 'zh') return name
  return TAG_MAP_ZH[name] ?? name
}

/** Aspect ratio declared inside a prompt (`--ar 3:4` / `aspect_ratio: 16:9`); '' when absent. */
function caseRatio(prompt: string): string {
  const match = /(?:--ar\b|aspect[_ ]?ratio["'\s:=]+)\s*(\d{1,2}:\d{1,2})/i.exec(prompt)
  return match === null ? '' : match[1]!
}

const COPY = {
  zh: {
    kicker: 'Prompt inspiration', title: '灵感素材', subtitle: '从公开案例中找构图、质感和文字处理，再带回工作台继续调整。',
    refresh: '检查更新', refreshing: '正在更新…', clearCache: '清理缓存', clearingCache: '正在清理…', cacheCleared: '已清空本地图片缓存', cacheClearFailed: '清理缓存失败', clearCacheRestart: '后端未就绪，请重启 DSH 后生效',
    clearModalTitle: '清理本地图片缓存？', clearModalDesc: '将删除本地保存的灵感素材图片以释放磁盘空间。案例列表、Prompt 和您的收藏夹不会受到任何影响，后续浏览时会自动重新拉取。', cancel: '取消', confirmClear: '确认清理',
    allCategories: '全部分类', allStyles: '全部风格', allScenes: '全部场景', categoryNav: '分类导航',
    search: '搜索案例、Prompt、风格…', results: '找到 {count} 个案例', noResults: '没有匹配的素材，换个关键词或筛选条件试试。',
    selectHint: '选择一张素材，查看完整 Prompt 并带回工作台。', prompt: '完整 Prompt', copy: '复制 Prompt', copied: '已复制', use: '使用这个 Prompt', source: '查看原来源',
    useReference: '提示词 + 参考图', referenceLoading: '获取参考图中…', referenceFailed: '参考图获取失败，请重试',
    loading: '正在读取素材库…', loadFailed: '素材库读取失败，请稍后重试。', copyFailed: '复制失败', retry: '重新加载', imageFailed: '图片暂时无法读取', featured: '精选', updated: '素材已更新（{count} 条）', updateFailed: '更新失败，仍在使用当前内置素材。',
    allLoaded: '已展示全部 {count} 个案例', onlyFavorites: '仅看收藏', noFavorites: '暂无收藏的灵感案例，浏览时点击星标即可收藏。',
    favorite: '收藏', favorited: '已收藏', zoomHint: '点击放大查看', close: '关闭',
    allRatios: '全部比例', exportFavorites: '导出收藏', exportDone: '已导出 {count} 条收藏', exportNone: '暂无收藏可导出',
    addSubscription: '添加订阅源', subscriptionUrl: '订阅源 JSON 地址', subscriptionUrlPlaceholder: 'https://example.com/prompts.json',
    subscriptionLabel: '名称', subscriptionLabelPlaceholder: '例如：我的提示词库',
    subscriptionImageBase: '图片根地址（可选）', subscriptionImageBasePlaceholder: 'https://example.com（相对图片路径时填写）',
    subscriptionAdd: '添加', subscriptionAdding: '添加中…', subscriptionAdded: '订阅源已添加', subscriptionAddFailed: '添加失败：{error}',
    subscriptionRemove: '删除订阅源', subscriptionRemoveConfirm: '删除订阅源「{name}」？', subscriptionRemoved: '订阅源已删除',
    subscriptionRefresh: '刷新', subscriptionRefreshed: '已刷新（{count} 条）', subscriptionRefreshFailed: '刷新失败：{error}',
    subscriptionHint: '填写返回 {cases, categories, styles, scenes} 结构的 JSON 地址；图片可为绝对地址或站内相对路径。',
    subscriptionLoadFailed: '订阅源读取失败',
    subscriptionRefreshAll: '刷新全部订阅源', subscriptionRefreshingAll: '正在刷新全部…',
    subscriptionRefreshAllDone: '已刷新 {ok} 个订阅源，{failed} 个失败',
    subscriptionImport: '导入订阅源', subscriptionImporting: '导入中…',
    subscriptionImportDone: '导入完成：新增 {created}，跳过 {skipped}，失败 {failed}',
    subscriptionExport: '导出订阅源', subscriptionExportDone: '已导出 {count} 个订阅源', subscriptionExportNone: '没有订阅源可导出',
    subscriptionImportFailed: '导入失败：{error}',
    subscriptionStatusError: '订阅源出错：{error}',
    subscriptionPrefetch: '预缓存图片', subscriptionPrefetching: '预缓存中…',
    subscriptionPrefetchDone: '已缓存 {cached}/{total} 张图片', subscriptionPrefetchFailed: '预缓存失败：{error}',
    composeTab: '宝玉维度组合',
    composeHint: '五个维度自由拼接封面 Prompt，数据源自宝玉封图 skill（JimLiu/baoyu-skills，MIT）。',
    composeType: '类型', composePalette: '色板', composeRendering: '渲染', composeText: '文字', composeMood: '情绪',
    composeTitleLabel: '标题文字', composeTitlePlaceholder: '输入封面标题（文字层级含标题时必填）', composeTitleRequired: '该文字层级需要先填写标题。',
    composeRandomize: '随机组合', composeUse: '用此 Prompt 去生成', composeCombos: '共 {count} 种组合', composePreview: '拼接结果预览',
  },
  en: {
    kicker: 'Prompt inspiration', title: 'Inspiration', subtitle: 'Explore public examples, then bring a prompt back to Studio to make it your own.',
    refresh: 'Check updates', refreshing: 'Updating…', clearCache: 'Clear cache', clearingCache: 'Clearing…', cacheCleared: 'Local image cache cleared', cacheClearFailed: 'Failed to clear cache', clearCacheRestart: 'Backend not ready, please restart DSH',
    clearModalTitle: 'Clear local image cache?', clearModalDesc: 'This will delete locally cached inspiration images to free up disk space. The catalog, prompts, and your bookmarks will remain intact. Images will be re-fetched on demand.', cancel: 'Cancel', confirmClear: 'Clear Cache',
    allCategories: 'All categories', allStyles: 'All styles', allScenes: 'All scenes', categoryNav: 'Categories',
    search: 'Search examples, prompts, styles…', results: '{count} examples', noResults: 'No matching examples. Try another keyword or filter.',
    selectHint: 'Choose an example to read its full prompt and use it in Studio.', prompt: 'Full prompt', copy: 'Copy prompt', copied: 'Copied', use: 'Use this prompt', source: 'View source',
    useReference: 'Prompt + reference', referenceLoading: 'Fetching image…', referenceFailed: 'Failed to load the reference image',
    loading: 'Loading inspiration…', loadFailed: 'Could not load the inspiration library.', copyFailed: 'Failed to copy', retry: 'Retry', imageFailed: 'Image is temporarily unavailable', featured: 'Featured', updated: 'Updated ({count} examples)', updateFailed: 'Update failed. The current bundled library is still available.',
    allLoaded: 'All {count} examples displayed', onlyFavorites: 'Favorites only', noFavorites: 'No favorited examples yet. Click the star icon on any card to save.',
    favorite: 'Favorite', favorited: 'Favorited', zoomHint: 'Click to zoom in', close: 'Close',
    allRatios: 'All ratios', exportFavorites: 'Export favorites', exportDone: 'Exported {count} favorites', exportNone: 'No favorites to export',
    addSubscription: 'Add source', subscriptionUrl: 'Subscription JSON URL', subscriptionUrlPlaceholder: 'https://example.com/prompts.json',
    subscriptionLabel: 'Name', subscriptionLabelPlaceholder: 'e.g. My prompt library',
    subscriptionImageBase: 'Image base URL (optional)', subscriptionImageBasePlaceholder: 'https://example.com (for relative image paths)',
    subscriptionAdd: 'Add', subscriptionAdding: 'Adding…', subscriptionAdded: 'Source added', subscriptionAddFailed: 'Failed to add: {error}',
    subscriptionRemove: 'Remove source', subscriptionRemoveConfirm: 'Remove source "{name}"?', subscriptionRemoved: 'Source removed',
    subscriptionRefresh: 'Refresh', subscriptionRefreshed: 'Refreshed ({count} cases)', subscriptionRefreshFailed: 'Refresh failed: {error}',
    subscriptionHint: 'A JSON document with {cases, categories, styles, scenes}; images may be absolute URLs or site-relative paths.',
    subscriptionLoadFailed: 'Could not load subscription sources',
    subscriptionRefreshAll: 'Refresh all sources', subscriptionRefreshingAll: 'Refreshing all…',
    subscriptionRefreshAllDone: 'Refreshed {ok} sources, {failed} failed',
    subscriptionImport: 'Import sources', subscriptionImporting: 'Importing…',
    subscriptionImportDone: 'Imported: {created} added, {skipped} skipped, {failed} failed',
    subscriptionExport: 'Export sources', subscriptionExportDone: 'Exported {count} sources', subscriptionExportNone: 'No sources to export',
    subscriptionImportFailed: 'Import failed: {error}',
    subscriptionStatusError: 'Source error: {error}',
    subscriptionPrefetch: 'Cache images', subscriptionPrefetching: 'Caching…',
    subscriptionPrefetchDone: 'Cached {cached}/{total} images', subscriptionPrefetchFailed: 'Cache failed: {error}',
    composeTab: 'Baoyu Composer',
    composeHint: 'Stitch a cover prompt from five dimensions, based on the baoyu cover-image skill (JimLiu/baoyu-skills, MIT).',
    composeType: 'Type', composePalette: 'Palette', composeRendering: 'Rendering', composeText: 'Text', composeMood: 'Mood',
    composeTitleLabel: 'Title text', composeTitlePlaceholder: 'Cover title (required when the text level includes a title)', composeTitleRequired: 'This text level needs a title first.',
    composeRandomize: 'Randomize', composeUse: 'Generate with this prompt', composeCombos: '{count} combinations', composePreview: 'Composed prompt preview',
  },
} as const

type CopyKey = keyof typeof COPY.zh

export const InspirationView: FC<{
  locale?: LocaleService | undefined
  onUsePrompt(prompt: string): void
  onUseReference?: ((file: File, prompt: string) => void) | undefined
  characterRecipe?: CharacterRecipeSelection | undefined
  onCharacterRecipeChange?(selection: CharacterRecipeSelection): void
  onUseCharacterRecipe?(selection: CharacterRecipeSelection, prompt: string): Promise<void>
  onUseCharacterRecipeToSession?(selection: CharacterRecipeSelection, prompt: string): Promise<void>
}> = ({ locale, onUsePrompt, onUseReference, characterRecipe = {}, onCharacterRecipeChange, onUseCharacterRecipe, onUseCharacterRecipeToSession }) => {
  const [language, setLanguage] = useState<Language>(() => uiLanguage(locale?.getSnapshot?.().active))
  const [catalog, setCatalog] = useState<InspirationCatalog | null>(null)
  const [activeSourceId, setActiveSourceId] = useState('')
  const [baoyuSelection, setBaoyuSelection] = useState<BaoyuSelection>(BAOYU_DEFAULT_SELECTION)
  const [catalogError, setCatalogError] = useState(false)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('')
  const [style, setStyle] = useState('')
  const [scene, setScene] = useState('')
  const [visibleLimit, setVisibleLimit] = useState(60)
  const [selected, setSelected] = useState<InspirationCase | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [favorites, setFavorites] = useState<Set<string>>(() => loadInspirationFavorites())
  const [onlyFavorites, setOnlyFavorites] = useState(false)
  const [onlyFeatured, setOnlyFeatured] = useState(false)
  const [ratio, setRatio] = useState('')
  const [subscriptionOpen, setSubscriptionOpen] = useState(false)
  const [subscriptionLabel, setSubscriptionLabel] = useState('')
  const [subscriptionUrl, setSubscriptionUrl] = useState('')
  const [subscriptionImageBase, setSubscriptionImageBase] = useState('')
  const [subscriptionBusy, setSubscriptionBusy] = useState(false)
  const [subscriptionError, setSubscriptionError] = useState('')
  const [subscriptionRefreshId, setSubscriptionRefreshId] = useState('')
  const [subscriptionRefreshingAll, setSubscriptionRefreshingAll] = useState(false)
  const [subscriptionImporting, setSubscriptionImporting] = useState(false)
  const [subscriptionPrefetchId, setSubscriptionPrefetchId] = useState('')
  const [subscriptionRecords, setSubscriptionRecords] = useState<Record<string, { status: 'ok' | 'error'; error?: string; updatedAt: number; cases: number }>>({})
  const [lightboxCase, setLightboxCase] = useState<{ sourceId: string; caseId: string; revision: string; title: string; alt: string } | null>(null)
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null)
  const [referenceBusy, setReferenceBusy] = useState(false)
  const [pendingJump, setPendingJump] = useState('')
  const [activeCategory, setActiveCategory] = useState('')
  const toastTimerRef = useRef<number | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!locale?.subscribe) return
    return locale.subscribe(() => setLanguage(uiLanguage(locale.getSnapshot?.().active)))
  }, [locale])

  const t = (key: CopyKey, values?: Record<string, string>) => {
    const copy = language === 'zh' ? COPY.zh : COPY.en
    let value: string = copy[key] ?? COPY.en[key]
    for (const [name, replacement] of Object.entries(values ?? {})) value = value.replace(`{${name}}`, replacement)
    return value
  }

  const showToast = (text: string, isError = false) => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    setToast({ text, isError })
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
      toastTimerRef.current = null
    }, 2400)
  }

  const toggleFavorite = (id: string) => {
    setFavorites(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      saveInspirationFavorites(next)
      return next
    })
  }

  // 收藏夹跨源导出：把所有源里已收藏的案例整理成一个 txt 下载
  const exportFavorites = () => {
    if (catalog === null) return
    const lines: string[] = []
    for (const item of catalog.sources) {
      for (const caseItem of item.cases) {
        if (!favorites.has(caseItem.id)) continue
        lines.push(`# [${item.label} · ${caseItem.category}] ${caseItem.title}`, caseItem.prompt, '')
      }
    }
    if (lines.length === 0) {
      showToast(t('exportNone'), true)
      return
    }
    const header = `# ${language === 'zh' ? '灵感收藏导出' : 'Inspiration favorites export'} · ${new Date().toISOString().slice(0, 10)}\n\n`
    const blob = new Blob([header + lines.join('\n')], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `dsh-inspiration-favorites-${new Date().toISOString().slice(0, 10)}.txt`
    anchor.click()
    URL.revokeObjectURL(url)
    showToast(t('exportDone', { count: String(lines.length / 3) }))
  }

  const loadCatalog = async (method: 'GET' | 'POST' = 'GET') => {
    const response = await fetch(`${INSPIRATION_ROUTE}/${method === 'GET' ? 'catalog' : 'refresh'}`, {
      method,
      credentials: 'same-origin',
    })
    const payload = (await response.json().catch(() => null)) as InspirationCatalog | { error?: string } | null
    if (!response.ok || payload === null || !('schemaVersion' in payload) || payload.schemaVersion !== 1) {
      throw new Error(payload && 'error' in payload && payload.error ? payload.error : t('loadFailed'))
    }
    return payload
  }

  const retryCatalog = async () => {
    setCatalogError(false)
    try {
      const data = await loadCatalog('GET')
      setCatalog(data)
      setSelected(previous => previous === null ? data.sources[0]?.cases.find(item => item.featured) ?? data.sources[0]?.cases[0] ?? null : previous)
    } catch {
      setCatalogError(true)
      showToast(t('loadFailed'), true)
    }
  }

  const loadSubscriptionRecords = async () => {
    try {
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions`, { credentials: 'same-origin' })
      if (!response.ok) return
      const payload = await response.json().catch(() => null) as { subscriptions?: Array<{ id: string; status: 'ok' | 'error'; error?: string; updatedAt: number; cases: number }> } | null
      if (payload === null || !Array.isArray(payload.subscriptions)) return
      const next: Record<string, { status: 'ok' | 'error'; error?: string; updatedAt: number; cases: number }> = {}
      for (const record of payload.subscriptions) {
        next[record.id] = { status: record.status, ...(record.error === undefined ? {} : { error: record.error }), updatedAt: record.updatedAt, cases: record.cases }
      }
      setSubscriptionRecords(next)
    } catch { /* best effort; the catalog still loads without status metadata */ }
  }

  useEffect(() => {
    let mounted = true
    setCatalogError(false)
    void loadSubscriptionRecords()
    void Promise.allSettled([loadCatalog(), loadCachedInspirationCatalog()]).then(([server, cache]) => {
      if (!mounted) return
      const cached = cache.status === 'fulfilled' ? cache.value : undefined
      const bundled = server.status === 'fulfilled' ? server.value : undefined
      const next = resolveActiveCatalog(bundled, cached)
      if (next === undefined) {
        setCatalogError(true)
        showToast(t('loadFailed'), true)
        return
      }
      setCatalogError(false)
      setCatalog(next)
      setSelected(previous => previous === null ? next.sources[0]?.cases.find(item => item.featured) ?? next.sources[0]?.cases[0] ?? null : previous)
    })
    return () => { mounted = false }
  }, [])

  const source = catalog?.sources.find(candidate => candidate.id === activeSourceId) ?? catalog?.sources[0] ?? null
  const composerActive = activeSourceId === BAOYU_COMPOSER_SOURCE_ID
  const characterActive = activeSourceId === 'character-reference'

  /** Switch the active library; each source owns its own category/style/scene vocabularies. */
  const switchSource = (id: string) => {
    if (id === activeSourceId) return
    setActiveSourceId(id)
    setCategory('')
    setStyle('')
    setScene('')
    setOnlyFavorites(false)
    setSelected(null)
    setPendingJump('')
    setActiveCategory('')
  }

  const useSelectedReference = async () => {
    if (selected === null || source === null || onUseReference === undefined) return
    setReferenceBusy(true)
    try {
      const blob = await fetchInspirationImage(source.id, selected.id, source.imageRevision ?? source.version)
      const ext = blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png'
      onUseReference(new File([blob], `inspiration-${selected.id}.${ext}`, { type: blob.type.startsWith('image/') ? blob.type : 'image/webp' }), selected.prompt)
    } catch {
      showToast(t('referenceFailed'), true)
    } finally {
      setReferenceBusy(false)
    }
  }

  const matchingCases = useMemo(() => {
    if (source === null) return []
    const query = search.trim().toLowerCase()
    return source.cases.filter(item => {
      if (onlyFavorites && !favorites.has(item.id)) return false
      if (onlyFeatured && !item.featured) return false
      if (ratio !== '' && caseRatio(item.prompt) !== ratio) return false
      if (category && item.category !== category) return false
      if (style && !item.styles.includes(style)) return false
      if (scene && !item.scenes.includes(scene)) return false
      if (!query) return true
      const translatedCat = translateTag(item.category, language)
      const translatedStyles = item.styles.map(s => translateTag(s, language))
      const translatedScenes = item.scenes.map(s => translateTag(s, language))
      return [item.title, item.prompt, item.category, translatedCat, ...item.styles, ...translatedStyles, ...item.scenes, ...translatedScenes].some(value => value.toLowerCase().includes(query))
    })
  }, [source, search, category, style, scene, onlyFavorites, onlyFeatured, ratio, favorites, language])

  useEffect(() => setVisibleLimit(60), [search, category, style, scene, onlyFavorites, onlyFeatured, ratio])
  const visibleCases = matchingCases.slice(0, visibleLimit)

  // 当前源里声明了比例的案例所用到的比例清单；没有比例数据时不渲染下拉
  const ratioOptions = useMemo(() => {
    if (source === null) return []
    const seen = new Set<string>()
    for (const item of source.cases) {
      const value = caseRatio(item.prompt)
      if (value !== '') seen.add(value)
    }
    const toFraction = (value: string): number => {
      const [w, h] = value.split(':').map(Number)
      return w !== undefined && h !== undefined && h !== 0 ? w / h : Number.NaN
    }
    return [...seen].sort((a, b) => toFraction(a) - toFraction(b))
  }, [source])

  // 每个分类在当前筛选下的命中数：驱动导航芯片的计数与可用性
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of matchingCases) counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
    return counts
  }, [matchingCases])

  // 可见案例按分类分组（沿用素材库的分类顺序），渲染成带粘性标题的“样例区”
  const visibleGroups = useMemo(() => {
    if (source === null) return []
    const byCategory = new Map<string, InspirationCase[]>()
    for (const item of visibleCases) {
      const bucket = byCategory.get(item.category)
      if (bucket !== undefined) bucket.push(item)
      else byCategory.set(item.category, [item])
    }
    return source.categories.flatMap(name => {
      const items = byCategory.get(name)
      return items !== undefined ? [{ name, items }] : []
    })
  }, [source, visibleCases])
  const visibleGroupSignature = visibleGroups.map(group => group.name).join('\u0000')

  // 点击导航：清掉单分类下拉（保证目标区可见），等待筛选与虚拟列表补齐后平滑滚动
  const jumpToCategory = (name: string) => {
    if (category !== '') setCategory('')
    setPendingJump(name)
  }

  useEffect(() => {
    if (pendingJump === '') return
    const index = matchingCases.findIndex(item => item.category === pendingJump)
    if (index < 0) return
    if (index >= visibleLimit) {
      setVisibleLimit(index + 60)
      return
    }
    const raf = requestAnimationFrame(() => {
      document.getElementById(`dsh-ig-cat-${encodeURIComponent(pendingJump)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setPendingJump('')
    })
    return () => cancelAnimationFrame(raf)
  }, [pendingJump, matchingCases, visibleLimit])

  // 滚动监听：当前停留在视口上部的样例区即为导航高亮项
  useEffect(() => {
    const root = listRef.current
    if (root === null) return
    const headers = Array.from(root.querySelectorAll<HTMLElement>('.dsh-ig-inspiration-group-head'))
    if (headers.length === 0) return
    const categoryByTarget = new Map<Element, string>()
    for (const header of headers) categoryByTarget.set(header, header.dataset.category ?? '')
    const observer = new IntersectionObserver(entries => {
      const visible = entries.find(entry => entry.isIntersecting)
      if (visible !== undefined) setActiveCategory(categoryByTarget.get(visible.target) ?? '')
    }, { rootMargin: '0px 0px -75% 0px' })
    for (const header of headers) observer.observe(header)
    return () => observer.disconnect()
  }, [visibleGroupSignature])

  // 现代感应式无限滚动：滑近底部时自动追加批次
  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          setVisibleLimit(limit => Math.min(limit + 48, matchingCases.length))
        }
      },
      { rootMargin: '360px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [matchingCases.length, visibleCases.length])

  // ESC 关闭大图预览
  useEffect(() => {
    if (lightboxCase === null) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxCase(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightboxCase])

  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      const next = await loadCatalog('POST')
      setCatalog(next)
      void saveCachedInspirationCatalog(next)
      setSelected(previous => previous === null ? next.sources[0]?.cases[0] ?? null : next.sources[0]?.cases.find(item => item.id === previous.id) ?? next.sources[0]?.cases[0] ?? null)
      showToast(t('updated', { count: String(next.sources[0]?.cases.length ?? 0) }))
    } catch {
      showToast(t('updateFailed'), true)
    } finally {
      setRefreshing(false)
    }
  }

  const applyCatalog = (next: InspirationCatalog, selectId?: string) => {
    setCatalog(next)
    void saveCachedInspirationCatalog(next)
    if (selectId !== undefined) setActiveSourceId(selectId)
  }

  const addSubscription = async () => {
    if (subscriptionBusy) return
    const label = subscriptionLabel.trim()
    const url = subscriptionUrl.trim()
    if (label.length === 0 || url.length === 0) {
      setSubscriptionError(t('subscriptionAddFailed', { error: 'label/url required' }))
      return
    }
    setSubscriptionBusy(true)
    setSubscriptionError('')
    try {
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label, url, imageBaseUrl: subscriptionImageBase.trim() }),
      })
      const payload = await response.json().catch(() => null) as { subscription?: { id: string }; catalog?: InspirationCatalog; error?: string } | null
      if (!response.ok || payload === null || payload.catalog === undefined) {
        throw new Error(payload?.error ?? `HTTP ${String(response.status)}`)
      }
      applyCatalog(payload.catalog, payload.subscription?.id)
      setSubscriptionOpen(false)
      setSubscriptionLabel('')
      setSubscriptionUrl('')
      setSubscriptionImageBase('')
      showToast(t('subscriptionAdded'))
    } catch (error: unknown) {
      setSubscriptionError(t('subscriptionAddFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSubscriptionBusy(false)
    }
  }

  const refreshSubscriptionSource = async (id: string) => {
    if (subscriptionRefreshId !== '') return
    setSubscriptionRefreshId(id)
    try {
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions/${encodeURIComponent(id)}/refresh`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      const payload = await response.json().catch(() => null) as { catalog?: InspirationCatalog; subscription?: { cases: number }; error?: string } | null
      if (!response.ok || payload === null || payload.catalog === undefined) {
        throw new Error(payload?.error ?? `HTTP ${String(response.status)}`)
      }
      applyCatalog(payload.catalog)
      setSubscriptionRecords(previous => {
        const next = { ...previous }
        next[id] = { status: 'ok', updatedAt: Date.now(), cases: payload.subscription?.cases ?? 0 }
        return next
      })
      showToast(t('subscriptionRefreshed', { count: String(payload.subscription?.cases ?? 0) }))
    } catch (error: unknown) {
      await loadSubscriptionRecords()
      showToast(t('subscriptionRefreshFailed', { error: error instanceof Error ? error.message : String(error) }), true)
    } finally {
      setSubscriptionRefreshId('')
    }
  }

  const removeSubscriptionSource = async (id: string, name: string) => {
    if (typeof window !== 'undefined' && !window.confirm(t('subscriptionRemoveConfirm', { name }))) return
    try {
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      const payload = await response.json().catch(() => null) as { catalog?: InspirationCatalog; error?: string } | null
      if (!response.ok || payload === null || payload.catalog === undefined) {
        throw new Error(payload?.error ?? `HTTP ${String(response.status)}`)
      }
      applyCatalog(payload.catalog)
      if (activeSourceId === id) switchSource(payload.catalog.sources[0]?.id ?? '')
      showToast(t('subscriptionRemoved'))
    } catch (error: unknown) {
      showToast(t('subscriptionAddFailed', { error: error instanceof Error ? error.message : String(error) }), true)
    }
  }

  const refreshAllSubscriptions = async () => {
    if (subscriptionRefreshingAll) return
    setSubscriptionRefreshingAll(true)
    try {
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions/refresh-all`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      const payload = await response.json().catch(() => null) as {
        results?: Array<{ id: string; ok: boolean; cases?: number; error?: string }>
        catalog?: InspirationCatalog
        subscriptions?: Array<{ id: string; status: 'ok' | 'error'; error?: string; updatedAt: number; cases: number }>
      } | null
      if (!response.ok || payload === null || payload.catalog === undefined) {
        throw new Error(payload && 'error' in payload && payload.error ? String((payload as { error?: string }).error) : `HTTP ${String(response.status)}`)
      }
      applyCatalog(payload.catalog)
      if (Array.isArray(payload.subscriptions)) {
        const next: Record<string, { status: 'ok' | 'error'; error?: string; updatedAt: number; cases: number }> = {}
        for (const record of payload.subscriptions) {
          next[record.id] = { status: record.status, ...(record.error === undefined ? {} : { error: record.error }), updatedAt: record.updatedAt, cases: record.cases }
        }
        setSubscriptionRecords(next)
      }
      const ok = payload.results?.filter(item => item.ok).length ?? 0
      const failed = payload.results?.filter(item => !item.ok).length ?? 0
      showToast(t('subscriptionRefreshAllDone', { ok: String(ok), failed: String(failed) }), failed > 0)
    } catch (error: unknown) {
      showToast(t('subscriptionRefreshFailed', { error: error instanceof Error ? error.message : String(error) }), true)
    } finally {
      setSubscriptionRefreshingAll(false)
    }
  }

  const importSubscriptions = async (file: File) => {
    if (subscriptionImporting) return
    setSubscriptionImporting(true)
    try {
      const text = await file.text()
      const parsed = JSON.parse(text) as unknown
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions/import`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsed),
      })
      const payload = await response.json().catch(() => null) as {
        result?: { created: unknown[]; skipped: unknown[]; failed: unknown[] }
        catalog?: InspirationCatalog
        subscriptions?: Array<{ id: string; status: 'ok' | 'error'; error?: string; updatedAt: number; cases: number }>
        error?: string
      } | null
      if (!response.ok || payload === null || payload.catalog === undefined || payload.result === undefined) {
        throw new Error(payload?.error ?? `HTTP ${String(response.status)}`)
      }
      applyCatalog(payload.catalog)
      if (Array.isArray(payload.subscriptions)) {
        const next: Record<string, { status: 'ok' | 'error'; error?: string; updatedAt: number; cases: number }> = {}
        for (const record of payload.subscriptions) {
          next[record.id] = { status: record.status, ...(record.error === undefined ? {} : { error: record.error }), updatedAt: record.updatedAt, cases: record.cases }
        }
        setSubscriptionRecords(next)
      }
      showToast(t('subscriptionImportDone', {
        created: String(payload.result.created.length),
        skipped: String(payload.result.skipped.length),
        failed: String(payload.result.failed.length),
      }), payload.result.failed.length > 0)
    } catch (error: unknown) {
      showToast(t('subscriptionImportFailed', { error: error instanceof Error ? error.message : String(error) }), true)
    } finally {
      setSubscriptionImporting(false)
    }
  }

  const exportSubscriptions = async () => {
    try {
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions/export`, { credentials: 'same-origin' })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const payload = await response.json() as { subscriptions?: unknown[] }
      const count = payload.subscriptions?.length ?? 0
      if (count === 0) {
        showToast(t('subscriptionExportNone'), true)
        return
      }
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `dsh-inspiration-subscriptions-${new Date().toISOString().slice(0, 10)}.json`
      anchor.click()
      URL.revokeObjectURL(url)
      showToast(t('subscriptionExportDone', { count: String(count) }))
    } catch (error: unknown) {
      showToast(t('subscriptionImportFailed', { error: error instanceof Error ? error.message : String(error) }), true)
    }
  }

  const prefetchSubscriptionSource = async (id: string) => {
    if (subscriptionPrefetchId !== '') return
    setSubscriptionPrefetchId(id)
    try {
      const response = await fetch(`${INSPIRATION_ROUTE}/subscriptions/${encodeURIComponent(id)}/prefetch`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      const payload = await response.json().catch(() => null) as { total?: number; cached?: number; failed?: number; error?: string } | null
      if (!response.ok || payload === null) throw new Error(payload?.error ?? `HTTP ${String(response.status)}`)
      showToast(t('subscriptionPrefetchDone', { cached: String(payload.cached ?? 0), total: String(payload.total ?? 0) }), (payload.failed ?? 0) > 0)
    } catch (error: unknown) {
      showToast(t('subscriptionPrefetchFailed', { error: error instanceof Error ? error.message : String(error) }), true)
    } finally {
      setSubscriptionPrefetchId('')
    }
  }

  const clearCache = async () => {
    if (clearingCache) return
    setClearingCache(true)
    setConfirmClearOpen(false)
    try {
      await clearInspirationImageCache()
      const res = await fetch(`${INSPIRATION_ROUTE}/cache/clear`, { method: 'POST', credentials: 'same-origin' })
      if (!res.ok) {
        if (res.status === 404) throw new Error(t('clearCacheRestart'))
        throw new Error(`HTTP ${res.status}`)
      }
      showToast(t('cacheCleared'))
    } catch (err: unknown) {
      const msg = err instanceof Error && err.message ? err.message : t('cacheClearFailed')
      showToast(msg, true)
    } finally {
      setClearingCache(false)
    }
  }

  const copyPrompt = async () => {
    if (selected === null) return
    try {
      await copyText(selected.prompt)
      setCopied(true)
      showToast(t('copied'))
      window.setTimeout(() => setCopied(false), 1_800)
    } catch {
      showToast(t('copyFailed'), true)
    }
  }

  return <section className="dsh-ig-inspiration" aria-label={t('title')}>
    <header className="dsh-ig-inspiration-head">
      <div><p className="dsh-ig-inspiration-kicker">{t('kicker')}</p><h1>{t('title')}</h1><p className="dsh-ig-inspiration-subtitle">{t('subtitle')}</p></div>
      <div className="dsh-ig-inspiration-head-actions">
        <button
          type="button"
          className="dsh-ig-inspiration-clear-cache"
          onClick={() => setConfirmClearOpen(true)}
          disabled={clearingCache}
          title={t('clearCache')}
        >
          {clearingCache ? <LoaderCircle className="dsh-ig-spin" size={13} /> : <Trash2 size={13} />}
          {clearingCache ? t('clearingCache') : t('clearCache')}
        </button>
        <button
          type="button"
          className="dsh-ig-inspiration-refresh"
          onClick={() => void refresh()}
          disabled={refreshing}
          title={t('refresh')}
        >
          {refreshing ? <LoaderCircle className="dsh-ig-spin" size={13} /> : <Sparkles size={13} />}
          {refreshing ? t('refreshing') : t('refresh')}
        </button>
      </div>
    </header>
    {catalogError ? (
      <div className="dsh-ig-inspiration-empty is-catalog-error">
        <AlertTriangle size={28} />
        <p>{t('loadFailed')}</p>
        <button type="button" className="dsh-ig-inspiration-retry-btn" onClick={() => void retryCatalog()}>
          {t('retry')}
        </button>
      </div>
    ) : source === null ? (
      <div className="dsh-ig-inspiration-empty"><LoaderCircle className="dsh-ig-spin" size={23} /><span>{t('loading')}</span></div>
    ) : <>
      {catalog !== null ? (
        <div className="dsh-ig-inspiration-sources" role="tablist">
          {catalog.sources.map(item => (
            <span key={item.id} className="dsh-ig-inspiration-source-wrap">
              <button
                type="button"
                role="tab"
                aria-selected={!composerActive && !characterActive && item.id === source?.id}
                className={`dsh-ig-inspiration-source-chip ${!composerActive && !characterActive && item.id === source?.id ? 'is-active' : ''} ${item.id.startsWith('sub-') && subscriptionRecords[item.id]?.status === 'error' ? 'is-error' : ''}`}
                onClick={() => switchSource(item.id)}
                title={item.id.startsWith('sub-') && subscriptionRecords[item.id]?.status === 'error'
                  ? t('subscriptionStatusError', { error: subscriptionRecords[item.id]?.error ?? 'error' })
                  : undefined}
              >
                {item.label}
                {item.id.startsWith('sub-') && subscriptionRecords[item.id]?.status === 'error' ? <AlertTriangle size={10} /> : null}
              </button>
              {item.id.startsWith('sub-') ? (
                <span className="dsh-ig-inspiration-source-actions">
                  <button
                    type="button"
                    className="dsh-ig-inspiration-source-action"
                    title={t('subscriptionRefresh')}
                    aria-label={t('subscriptionRefresh')}
                    disabled={subscriptionRefreshId === item.id}
                    onClick={() => void refreshSubscriptionSource(item.id)}
                  >
                    {subscriptionRefreshId === item.id ? <LoaderCircle className="dsh-ig-spin" size={11} /> : <RefreshCw size={11} />}
                  </button>
                  <button
                    type="button"
                    className="dsh-ig-inspiration-source-action"
                    title={t('subscriptionPrefetch')}
                    aria-label={t('subscriptionPrefetch')}
                    disabled={subscriptionPrefetchId === item.id}
                    onClick={() => void prefetchSubscriptionSource(item.id)}
                  >
                    {subscriptionPrefetchId === item.id ? <LoaderCircle className="dsh-ig-spin" size={11} /> : <Download size={11} />}
                  </button>
                  <button
                    type="button"
                    className="dsh-ig-inspiration-source-action is-danger"
                    title={t('subscriptionRemove')}
                    aria-label={t('subscriptionRemove')}
                    onClick={() => void removeSubscriptionSource(item.id, item.label)}
                  >
                    <Trash2 size={11} />
                  </button>
                </span>
              ) : null}
            </span>
          ))}
          <button
            type="button"
            role="tab"
            aria-selected={composerActive}
            className={`dsh-ig-inspiration-source-chip ${composerActive ? 'is-active' : ''}`}
            onClick={() => switchSource(BAOYU_COMPOSER_SOURCE_ID)}
          >
            <Sparkles size={11} />
            {t('composeTab')}
          </button>
          {onCharacterRecipeChange !== undefined && onUseCharacterRecipe !== undefined ? (
            <button
              type="button"
              role="tab"
              aria-selected={characterActive}
              className={`dsh-ig-inspiration-source-chip ${characterActive ? 'is-active' : ''}`}
              onClick={() => switchSource('character-reference')}
            >
              <Sparkles size={11} />
              {pickLocaleText(language, { zh: '角色制作', en: 'Character maker', fr: 'Créateur de personnage', ru: 'Конструктор персонажа' })}
            </button>
          ) : null}
          <button
            type="button"
            role="tab"
            aria-selected={false}
            className="dsh-ig-inspiration-source-chip dsh-ig-inspiration-source-add"
            title={t('addSubscription')}
            onClick={() => { setSubscriptionError(''); setSubscriptionOpen(true) }}
          >
            <Plus size={11} />
            {t('addSubscription')}
          </button>
          {catalog.sources.some(item => item.id.startsWith('sub-')) ? (
            <>
              <button
                type="button"
                className="dsh-ig-inspiration-source-chip"
                title={t('subscriptionRefreshAll')}
                onClick={() => void refreshAllSubscriptions()}
                disabled={subscriptionRefreshingAll}
              >
                {subscriptionRefreshingAll ? <LoaderCircle className="dsh-ig-spin" size={11} /> : <RefreshCw size={11} />}
                {subscriptionRefreshingAll ? t('subscriptionRefreshingAll') : t('subscriptionRefreshAll')}
              </button>
              <button
                type="button"
                className="dsh-ig-inspiration-source-chip"
                title={t('subscriptionExport')}
                onClick={() => void exportSubscriptions()}
              >
                <Download size={11} />
                {t('subscriptionExport')}
              </button>
            </>
          ) : null}
          <label
            className="dsh-ig-inspiration-source-chip dsh-ig-inspiration-source-add"
            title={t('subscriptionImport')}
          >
            {subscriptionImporting ? <LoaderCircle className="dsh-ig-spin" size={11} /> : <ImagePlus size={11} />}
            {subscriptionImporting ? t('subscriptionImporting') : t('subscriptionImport')}
            <input
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              disabled={subscriptionImporting}
              onChange={event => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file !== undefined) void importSubscriptions(file)
              }}
            />
          </label>
        </div>
      ) : null}
      {composerActive ? (
        <BaoyuComposerPanel
          language={language}
          selection={baoyuSelection}
          onChange={setBaoyuSelection}
          onUsePrompt={onUsePrompt}
        />
      ) : characterActive && onCharacterRecipeChange !== undefined && onUseCharacterRecipe !== undefined ? (
        <CharacterReferenceView
          locale={locale}
          selection={characterRecipe}
          onSelectionChange={onCharacterRecipeChange}
          onUseRecipe={onUseCharacterRecipe}
            onUseSession={onUseCharacterRecipeToSession}
        />
      ) : <>
      <div className="dsh-ig-inspiration-toolbar">
        <label className="dsh-ig-inspiration-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder={t('search')} /></label>
        <button
          type="button"
          className={`dsh-ig-inspiration-fav-filter ${onlyFavorites ? 'is-active' : ''}`}
          onClick={() => setOnlyFavorites(prev => !prev)}
          title={t('onlyFavorites')}
        >
          <Star size={14} className={onlyFavorites ? 'fill-star' : ''} />
          <span>{t('onlyFavorites')}{favorites.size > 0 ? ` (${favorites.size})` : ''}</span>
        </button>
        <button
          type="button"
          className={`dsh-ig-inspiration-fav-filter ${onlyFeatured ? 'is-active' : ''}`}
          onClick={() => setOnlyFeatured(prev => !prev)}
          title={t('featured')}
        >
          <Sparkles size={14} />
          <span>{t('featured')}</span>
        </button>
        <button
          type="button"
          className="dsh-ig-inspiration-fav-filter"
          onClick={exportFavorites}
          title={t('exportFavorites')}
        >
          <Download size={14} />
          <span>{t('exportFavorites')}</span>
        </button>
        <select value={category} onChange={event => setCategory(event.target.value)} aria-label={t('allCategories')}>
          <option value="">{t('allCategories')}</option>
          {source.categories.map(item => <option key={item} value={item}>{translateTag(item, language)}</option>)}
        </select>
        <select value={style} onChange={event => setStyle(event.target.value)} aria-label={t('allStyles')}>
          <option value="">{t('allStyles')}</option>
          {source.styles.map(item => <option key={item} value={item}>{translateTag(item, language)}</option>)}
        </select>
        <select value={scene} onChange={event => setScene(event.target.value)} aria-label={t('allScenes')}>
          <option value="">{t('allScenes')}</option>
          {source.scenes.map(item => <option key={item} value={item}>{translateTag(item, language)}</option>)}
        </select>
        {ratioOptions.length > 0 ? (
          <select value={ratio} onChange={event => setRatio(event.target.value)} aria-label={t('allRatios')}>
            <option value="">{t('allRatios')}</option>
            {ratioOptions.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        ) : null}
      </div>
      <nav className="dsh-ig-inspiration-catnav" aria-label={t('categoryNav')}>
        <button
          type="button"
          className={`dsh-ig-inspiration-catnav-chip ${category === '' && activeCategory === '' ? 'is-active' : ''}`}
          onClick={() => {
            if (category !== '') setCategory('')
            listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          }}
        >
          <span>{t('allCategories')}</span>
          <em>{matchingCases.length}</em>
        </button>
        {source.categories.map(name => {
          const count = categoryCounts.get(name) ?? 0
          const isActive = category === name || (category === '' && activeCategory === name)
          return (
            <button
              key={name}
              type="button"
              disabled={count === 0}
              aria-current={isActive || undefined}
              className={`dsh-ig-inspiration-catnav-chip ${isActive ? 'is-active' : ''}`}
              onClick={() => jumpToCategory(name)}
            >
              <span>{translateTag(name, language)}</span>
              <em>{count}</em>
            </button>
          )
        })}
      </nav>
      <div className="dsh-ig-inspiration-layout">
        <div>
          <div className="dsh-ig-inspiration-summary">
            <strong>{t('results', { count: String(matchingCases.length) })}</strong>
            <span>{source.version.slice(0, 8)}</span>
          </div>
          {matchingCases.length === 0 ? (
            <div className="dsh-ig-inspiration-empty">{onlyFavorites ? t('noFavorites') : t('noResults')}</div>
          ) : (
            <>
              <div ref={listRef} className="dsh-ig-inspiration-list">
                {visibleGroups.map(group => (
                  <section key={group.name} className="dsh-ig-inspiration-group">
                    <h3
                      id={`dsh-ig-cat-${encodeURIComponent(group.name)}`}
                      data-category={group.name}
                      className="dsh-ig-inspiration-group-head"
                    >
                      <span>{translateTag(group.name, language)}</span>
                      <em>{categoryCounts.get(group.name) ?? group.items.length}</em>
                    </h3>
                    <div className="dsh-ig-inspiration-grid">
                      {group.items.map(item => (
                        <InspirationCard
                          key={item.id}
                          item={item}
                          sourceId={source.id}
                          sourceRevision={source.imageRevision ?? source.version}
                          selected={selected?.id === item.id}
                          isFavorited={favorites.has(item.id)}
                          language={language}
                          featuredLabel={t('featured')}
                          retryLabel={t('retry')}
                          onSelect={() => { setSelected(item); setCopied(false) }}
                          onToggleFavorite={() => toggleFavorite(item.id)}
                        />
                      ))}
                    </div>
                  </section>
                ))}
              </div>
              {visibleCases.length < matchingCases.length ? (
                <div ref={sentinelRef} style={{ height: 32, margin: '16px 0' }} />
              ) : (
                <div className="dsh-ig-inspiration-end-hint">{t('allLoaded', { count: String(matchingCases.length) })}</div>
              )}
            </>
          )}
        </div>
        <aside className="dsh-ig-inspiration-inspector">
          {selected === null ? (
            <div className="dsh-ig-inspiration-inspector-empty"><ImageIcon size={28} /><span>{t('selectHint')}</span></div>
          ) : (
            <>
              <div
                className="dsh-ig-inspiration-inspector-image"
                onClick={() => setLightboxCase({ sourceId: source.id, caseId: selected.id, revision: source.imageRevision ?? source.version, title: selected.title, alt: selected.imageAlt })}
                title={t('zoomHint')}
              >
                <InspirationImage sourceId={source.id} caseId={selected.id} revision={source.imageRevision ?? source.version} alt={selected.imageAlt} retryLabel={t('retry')} />
                <span className="dsh-ig-inspiration-inspector-zoom-hint">
                  <Maximize2 size={11} />
                  {t('zoomHint')}
                </span>
              </div>
              <div className="dsh-ig-inspiration-inspector-body">
                <div className="dsh-ig-inspiration-inspector-head">
                  <h2>{selected.title}</h2>
                  <button
                    type="button"
                    className={`dsh-ig-inspiration-inspector-fav ${favorites.has(selected.id) ? 'is-favorited' : ''}`}
                    onClick={() => toggleFavorite(selected.id)}
                    title={favorites.has(selected.id) ? t('favorited') : t('favorite')}
                  >
                    <Star size={15} className={favorites.has(selected.id) ? 'fill-star' : ''} />
                  </button>
                </div>
                {selected.sourceLabel && <p className="dsh-ig-inspiration-origin">{selected.sourceLabel}</p>}
                <div className="dsh-ig-inspiration-tags">
                  <span>{translateTag(selected.category, language)}</span>
                  {selected.styles.slice(0, 3).map(item => <span key={item}>{translateTag(item, language)}</span>)}
                </div>
                <div className="dsh-ig-inspiration-prompt-label"><span>{t('prompt')}</span><span>{selected.prompt.length}</span></div>
                <p className="dsh-ig-inspiration-prompt">{selected.prompt}</p>
                <div className="dsh-ig-inspiration-actions">
                  <button type="button" onClick={() => void copyPrompt()}>{copied ? <Check size={14} /> : <Clipboard size={14} />}{copied ? t('copied') : t('copy')}</button>
                  {selected.sourceUrl ?? selected.githubUrl ? <a className="dsh-ig-inspiration-source-link" href={selected.sourceUrl ?? selected.githubUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} />{t('source')}</a> : <span /> }
                  <button type="button" className="dsh-ig-inspiration-use" onClick={() => onUsePrompt(selected.prompt)}><Sparkles size={14} />{t('use')}</button>
                  {onUseReference !== undefined ? (
                    <button type="button" className="dsh-ig-inspiration-use is-secondary" disabled={referenceBusy} onClick={() => { void useSelectedReference() }}>
                      <ImagePlus size={14} />{referenceBusy ? t('referenceLoading') : t('useReference')}
                    </button>
                  ) : null}
                </div>
              </div>
            </>
          )}
        </aside>
      </div>
      </>}
    </>}

    {/* 大图弹窗全屏查看 (Lightbox Modal) */}
    {lightboxCase !== null && (
      <div className="dsh-ig-inspiration-lightbox" onClick={() => setLightboxCase(null)}>
        <div className="dsh-ig-inspiration-lightbox-content" onClick={e => e.stopPropagation()}>
          <button type="button" className="dsh-ig-inspiration-lightbox-close" onClick={() => setLightboxCase(null)} aria-label={t('close')}>
            <X size={18} />
          </button>
          <div className="dsh-ig-inspiration-lightbox-img-wrap">
            <InspirationImage sourceId={lightboxCase.sourceId} caseId={lightboxCase.caseId} revision={lightboxCase.revision} alt={lightboxCase.alt} retryLabel={t('retry')} />
          </div>
          <div className="dsh-ig-inspiration-lightbox-caption">{lightboxCase.title}</div>
        </div>
      </div>
    )}

    {/* 清理缓存二次确认弹窗 */}
    {confirmClearOpen && (
      <div className="dsh-ig-inspiration-modal-backdrop" onClick={() => setConfirmClearOpen(false)}>
        <div className="dsh-ig-inspiration-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
          <h3>{t('clearModalTitle')}</h3>
          <p>{t('clearModalDesc')}</p>
          <div className="dsh-ig-inspiration-modal-actions">
            <button
              type="button"
              className="dsh-ig-inspiration-modal-btn"
              onClick={() => setConfirmClearOpen(false)}
              disabled={clearingCache}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="dsh-ig-inspiration-modal-btn is-danger"
              onClick={() => void clearCache()}
              disabled={clearingCache}
            >
              {clearingCache ? <LoaderCircle className="dsh-ig-spin" size={13} /> : null}
              {t('confirmClear')}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* 添加订阅源弹窗 */}
    {subscriptionOpen && (
      <div className="dsh-ig-inspiration-modal-backdrop" onClick={() => setSubscriptionOpen(false)}>
        <div className="dsh-ig-inspiration-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={t('addSubscription')}>
          <h3>{t('addSubscription')}</h3>
          <p className="dsh-ig-inspiration-modal-hint">{t('subscriptionHint')}</p>
          <label className="dsh-ig-inspiration-modal-field">
            <span>{t('subscriptionLabel')}</span>
            <input
              value={subscriptionLabel}
              onChange={event => setSubscriptionLabel(event.target.value)}
              placeholder={t('subscriptionLabelPlaceholder')}
              disabled={subscriptionBusy}
            />
          </label>
          <label className="dsh-ig-inspiration-modal-field">
            <span>{t('subscriptionUrl')}</span>
            <input
              value={subscriptionUrl}
              onChange={event => setSubscriptionUrl(event.target.value)}
              placeholder={t('subscriptionUrlPlaceholder')}
              inputMode="url"
              disabled={subscriptionBusy}
            />
          </label>
          <label className="dsh-ig-inspiration-modal-field">
            <span>{t('subscriptionImageBase')}</span>
            <input
              value={subscriptionImageBase}
              onChange={event => setSubscriptionImageBase(event.target.value)}
              placeholder={t('subscriptionImageBasePlaceholder')}
              inputMode="url"
              disabled={subscriptionBusy}
            />
          </label>
          {subscriptionError !== '' ? <p className="dsh-ig-inspiration-modal-error">{subscriptionError}</p> : null}
          <div className="dsh-ig-inspiration-modal-actions">
            <button
              type="button"
              className="dsh-ig-inspiration-modal-btn"
              onClick={() => setSubscriptionOpen(false)}
              disabled={subscriptionBusy}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="dsh-ig-inspiration-modal-btn is-primary"
              onClick={() => void addSubscription()}
              disabled={subscriptionBusy}
            >
              {subscriptionBusy ? <LoaderCircle className="dsh-ig-spin" size={13} /> : <Plus size={13} />}
              {subscriptionBusy ? t('subscriptionAdding') : t('subscriptionAdd')}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* 全局浮动轻量 Toast 提示（2.4 秒自动消失） */}
    {toast !== null && (
      <div className={`dsh-ig-inspiration-toast ${toast.isError ? 'is-error' : 'is-success'}`} role="status">
        {toast.isError ? <X size={14} /> : <Check size={14} />}
        <span>{toast.text}</span>
      </div>
    )}
  </section>
}

const BaoyuComposerPanel: FC<{
  language: Language
  selection: BaoyuSelection
  onChange(next: BaoyuSelection): void
  onUsePrompt(prompt: string): void
}> = ({ language, selection, onChange, onUsePrompt }) => {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const tr = (key: CopyKey, params?: Record<string, string>): string => {
    const copy = language === 'zh' ? COPY.zh : COPY.en
    let text: string = copy[key] ?? COPY.en[key]
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, v)
      }
    }
    return text
  }
  const label = (id: string): string => (language === 'zh' ? BAOYU_LABELS_ZH[id] ?? id : id)
  const needsTitle = selection.text !== 'none'
  const titleReady = !needsTitle || selection.title.trim() !== ''
  let prompt = ''
  if (titleReady) {
    try {
      prompt = composeBaoyuPrompt(selection)
    } catch {
      prompt = ''
    }
  }
  const combos = BAOYU_TYPES.length * BAOYU_PALETTES.length * BAOYU_RENDERINGS.length * BAOYU_TEXT_LEVELS.length * BAOYU_MOODS.length

  const dimension = (name: string, key: 'type' | 'palette' | 'rendering' | 'text' | 'mood', options: { id: string }[]) => (
    <div className="dsh-ig-baoyu-dim" key={name}>
      <div className="dsh-ig-baoyu-dim-head">{name}</div>
      <div className="dsh-ig-baoyu-chips">
        {options.map(option => {
          const palette = key === 'palette' ? BAOYU_PALETTES.find(item => item.id === option.id) : undefined
          return (
            <button
              key={option.id}
              type="button"
              className={`dsh-ig-baoyu-chip ${selection[key] === option.id ? 'is-active' : ''}`}
              onClick={() => {
                onChange({ ...selection, [key]: option.id })
                setCopied(false)
              }}
              title={language === 'zh' ? (palette?.tagline ?? option.id) : option.id}
            >
              <span>{label(option.id)}</span>
              {palette !== undefined ? (
                <span className="dsh-ig-baoyu-swatch">
                  {[palette.colors[0], palette.colors.find(color => color.role === 'Background'), palette.colors.find(color => color.role === 'Accent 1')].map((color, index) =>
                    color === undefined ? null : <i key={index} style={{ background: color.hex }} />,
                  )}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )

  const copyPrompt = async (): Promise<void> => {
    if (prompt === '') return
    try {
      await navigator.clipboard.writeText(prompt)
      setCopied(true)
      setCopyFailed(false)
    } catch {
      setCopyFailed(true)
    }
  }

  return (
    <div className="dsh-ig-baoyu-panel">
      <div className="dsh-ig-baoyu-intro">
        <strong className="dsh-ig-baoyu-combos">{tr('composeCombos', { count: String(combos) })}</strong>
        <span className="dsh-ig-baoyu-hint">{tr('composeHint')}</span>
      </div>
      {dimension(tr('composeType'), 'type', BAOYU_TYPES)}
      {dimension(tr('composePalette'), 'palette', BAOYU_PALETTES)}
      {dimension(tr('composeRendering'), 'rendering', BAOYU_RENDERINGS)}
      {dimension(tr('composeText'), 'text', BAOYU_TEXT_LEVELS)}
      {dimension(tr('composeMood'), 'mood', BAOYU_MOODS)}
      <div className="dsh-ig-baoyu-dim">
        <div className="dsh-ig-baoyu-dim-head">{tr('composeTitleLabel')}</div>
        <input
          className="dsh-ig-baoyu-title-input"
          value={selection.title}
          placeholder={tr('composeTitlePlaceholder')}
          disabled={selection.text === 'none'}
          onChange={event => {
            onChange({ ...selection, title: event.target.value })
            setCopied(false)
          }}
        />
        {needsTitle && !titleReady ? <div className="dsh-ig-baoyu-required">{tr('composeTitleRequired')}</div> : null}
      </div>
      <div className="dsh-ig-baoyu-actions">
        <button type="button" className="dsh-ig-baoyu-btn" onClick={() => onChange(randomBaoyuSelection(selection))}>
          <Shuffle size={13} />
          <span>{tr('composeRandomize')}</span>
        </button>
        <button type="button" className="dsh-ig-baoyu-btn" disabled={prompt === ''} onClick={() => { void copyPrompt() }}>
          {copied ? <Check size={13} /> : <Clipboard size={13} />}
          <span>{copied ? tr('copied') : tr('copy')}</span>
        </button>
        <button type="button" className="dsh-ig-baoyu-btn is-primary" disabled={prompt === ''} onClick={() => onUsePrompt(prompt)}>
          <Sparkles size={13} />
          <span>{tr('composeUse')}</span>
        </button>
        {copyFailed ? <span className="dsh-ig-baoyu-required">{tr('copyFailed')}</span> : null}
      </div>
      {prompt !== '' ? (
        <div className="dsh-ig-baoyu-preview-block">
          <div className="dsh-ig-baoyu-preview-head">{tr('composePreview')}</div>
          <pre className="dsh-ig-baoyu-preview">{prompt}</pre>
        </div>
      ) : null}
    </div>
  )
}

const InspirationCard: FC<{
  item: InspirationCase
  sourceId: string
  sourceRevision: string
  selected: boolean
  isFavorited: boolean
  language: Language
  featuredLabel: string
  retryLabel?: string | undefined
  onSelect(): void
  onToggleFavorite(): void
}> = ({ item, sourceId, sourceRevision, selected, isFavorited, language, featuredLabel, retryLabel, onSelect, onToggleFavorite }) => (
  <button type="button" className={`dsh-ig-inspiration-card ${selected ? 'is-selected' : ''}`} onClick={onSelect}>
    <div className="dsh-ig-inspiration-visual">
      {item.featured && <span className="dsh-ig-inspiration-featured"><Sparkles size={10} />{featuredLabel}</span>}
      <button
        type="button"
        className={`dsh-ig-inspiration-card-star ${isFavorited ? 'is-favorited' : ''}`}
        onClick={e => {
          e.stopPropagation()
          onToggleFavorite()
        }}
        aria-label="收藏"
      >
        <Star size={13} className={isFavorited ? 'fill-star' : ''} />
      </button>
      <InspirationImage sourceId={sourceId} caseId={item.id} revision={sourceRevision} alt={item.imageAlt} retryLabel={retryLabel} />
    </div>
    <div className="dsh-ig-inspiration-card-copy">
      <strong>{item.title}</strong>
      <span>{translateTag(item.category, language)}</span>
    </div>
  </button>
)

const InspirationImage: FC<{ sourceId: string; caseId: string; revision: string; alt: string; retryLabel?: string | undefined }> = ({ sourceId, caseId, revision, alt, retryLabel = 'Retry' }) => {
  const [node, setNode] = useState<HTMLDivElement | null>(null)
  const [visible, setVisible] = useState(false)
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const urlRef = useRef<string | null>(null)

  useEffect(() => {
    if (node === null) return
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)), { rootMargin: '320px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [node])

  useEffect(() => {
    if (!visible) return
    let active = true
    setFailed(false)
    if (urlRef.current !== null) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
    setUrl(null)
    void fetchInspirationImage(sourceId, caseId, revision).then(blob => {
      if (!active) return
      const next = URL.createObjectURL(blob)
      if (urlRef.current !== null) {
        URL.revokeObjectURL(urlRef.current)
      }
      urlRef.current = next
      setUrl(next)
    }).catch(() => { if (active) setFailed(true) })
    return () => {
      active = false
    }
  }, [visible, sourceId, caseId, revision])

  useEffect(() => {
    return () => {
      if (urlRef.current !== null) {
        URL.revokeObjectURL(urlRef.current)
        urlRef.current = null
      }
    }
  }, [])

  return (
    <div ref={setNode} style={{ width: '100%', height: '100%' }}>
      {url !== null && !failed ? (
        <img
          src={url}
          alt={alt}
          loading="lazy"
          onError={() => {
            setFailed(true)
            void evictInspirationImage(sourceId, caseId)
          }}
        />
      ) : (
        <div className={`dsh-ig-inspiration-image-placeholder ${failed ? 'is-error' : ''}`}>
          {failed ? (
            <button
              type="button"
              className="dsh-ig-inspiration-retry-btn"
              onClick={e => {
                e.stopPropagation()
                setFailed(false)
                if (urlRef.current !== null) {
                  URL.revokeObjectURL(urlRef.current)
                  urlRef.current = null
                }
                setUrl(null)
                void evictInspirationImage(sourceId, caseId, revision)
                  .then(() => fetchInspirationImage(sourceId, caseId, revision))
                  .then(blob => {
                    const next = URL.createObjectURL(blob)
                    if (urlRef.current !== null) {
                      URL.revokeObjectURL(urlRef.current)
                    }
                    urlRef.current = next
                    setUrl(next)
                  })
                  .catch(() => setFailed(true))
              }}
            >
              {retryLabel}
            </button>
          ) : (
            <LoaderCircle className="dsh-ig-spin" size={18} />
          )}
        </div>
      )}
    </div>
  )
}

async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(value)
  const textarea = document.createElement('textarea')
  textarea.value = value
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  textarea.remove()
  if (!copied) throw new Error('copy-failed')
}

export function resolveActiveCatalog(bundled?: InspirationCatalog, cached?: InspirationCatalog): InspirationCatalog | undefined {
  if (!bundled) return cached
  if (!cached) return bundled

  const bundledSource = bundled.sources[0]
  const cachedSource = cached.sources[0]
  if (!bundledSource) return cached
  if (!cachedSource) return bundled

  // 1. 版本一致时优先 bundled（包内静态对象）
  if (bundledSource.version === cachedSource.version) {
    return bundled
  }

  // 2. 只有 awesome-gpt-image-2 可在运行时刷新，因此只有它可能比 bundled 新。
  // 其余源（handraw-style、community-prompts 等）随插件包发布：缓存里可能缺少
  // 新版本新增的源，或留着旧快照，所以一律以 bundled 为准。
  const bundledTime = bundledSource.updatedAt ? Date.parse(bundledSource.updatedAt) : NaN
  const cachedTime = cachedSource.updatedAt ? Date.parse(cachedSource.updatedAt) : NaN
  let cachedIsNewer: boolean
  if (Number.isFinite(bundledTime) && Number.isFinite(cachedTime)) {
    cachedIsNewer = cachedTime > bundledTime
  } else {
    // 3. 缺少有效时间戳时：若缓存的案例数更多，说明是用户手动拉取的新快照，保留缓存；否则优先随插件发版的 bundled
    cachedIsNewer = cachedSource.cases.length > bundledSource.cases.length
  }
  if (!cachedIsNewer) return bundled

  // 用缓存的刷新源替换 bundled 的对应源；固定源保持 bundled 版本；
  // 缓存里 bundled 未提供的源不再保留：它们只能是已删除的订阅源，复活会让
  // 用户删掉的源重新出现。
  const sources = bundled.sources.map(source => source.id === bundledSource.id ? cachedSource : source)
  if (sources.length === cached.sources.length
    && sources.every((source, index) => source === cached.sources[index])) {
    return cached
  }
  return { schemaVersion: 1, sources }
}
