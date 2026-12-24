/** Restricted HTTP surface for the public inspiration snapshot and its images. */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome } from './dsh-home.js'
import {
  BUNDLED_INSPIRATION_CATALOG,
  HANDDRAW_SOURCE_ID,
  HANDDRAW_SOURCE_VERSION,
  COMMUNITY_SOURCE_ID,
  INSPIRATION_SOURCE_ID,
  INSPIRATION_SOURCE_IMAGE_MIRROR,
  INSPIRATION_SOURCE_VERSION,
  MAX_INSPIRATION_CASES,
  findInspirationCase,
  parseInspirationSnapshot,
  publicInspirationCatalog,
  type ResolvedInspirationCatalog,
  type ResolvedSource,
} from './inspiration.js'
import {
  CHARACTER_REFERENCE_SOURCE_VERSION,
  characterReferenceImageCandidates,
  publicCharacterReferenceCatalog,
  type CharacterReferenceImageVariant,
  type CharacterReferenceKind,
} from './character-reference.js'
import {
  createSubscription,
  exportSubscriptions,
  importSubscriptions,
  listSubscriptions,
  loadSubscriptionSource,
  loadSubscriptionSources,
  refreshAllSubscriptions,
  refreshSubscription,
  removeSubscription,
  SUBSCRIPTION_ID_PATTERN,
} from './inspiration-subscriptions.js'

const MAX_INDEX_BYTES = 3 * 1024 * 1024
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_SUBSCRIPTION_BODY_BYTES = 16 * 1024
const MAX_SUBSCRIPTION_IMPORT_BODY_BYTES = 128 * 1024
/** Upper bound on one prefetch call so a huge subscription cannot pin the server. */
const MAX_PREFETCH_IMAGES = 200
/** 磁盘缓存上限 200MB，LRU 淘汰最旧文件 */
const CACHE_MAX_BYTES = 200 * 1024 * 1024
const REMOTE_API = 'https://api.github.com/repos/freestylefly/awesome-gpt-image-2/commits/main'
const REMOTE_RAW = 'https://raw.githubusercontent.com/freestylefly/awesome-gpt-image-2'

export interface InspirationRouteDeps {
  fetch?: typeof fetch
  /** Resolve the transport for each request so settings changes take effect without a restart. */
  getFetch?: () => typeof fetch
}

/**
 * The browser can request only catalog metadata or a `(sourceId, caseId)` pair.
 * It cannot provide a URL, filename, host or image path to proxy.
 */
let diskCacheEpoch = 0

export function createInspirationRoute(deps: InspirationRouteDeps = {}) {
  const getRequest = () => deps.getFetch?.() ?? deps.fetch ?? fetch
  let activeCatalog = BUNDLED_INSPIRATION_CATALOG
  let triedRefreshForUnknownCase = false
  /** Built-in sources plus every user subscription, read fresh so edits apply without a restart. */
  const currentCatalog = async (): Promise<ResolvedInspirationCatalog> => {
    const subscriptions = await loadSubscriptionSources()
    if (subscriptions.length === 0) return activeCatalog
    return { schemaVersion: 1, sources: [...activeCatalog.sources, ...subscriptions] }
  }

  return async function serveInspiration(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!sameOrigin(req)) return jsonError(res, 403, 'origin-rejected')
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    if (req.method === 'GET' && url.pathname === '/catalog') {
      return json(res, 200, publicInspirationCatalog(await currentCatalog()))
    }
    if (req.method === 'GET' && url.pathname === '/subscriptions') {
      return json(res, 200, { subscriptions: await listSubscriptions() })
    }
    if (req.method === 'GET' && url.pathname === '/subscriptions/export') {
      return json(res, 200, await exportSubscriptions())
    }
    if (req.method === 'POST' && url.pathname === '/subscriptions/import') {
      try {
        const body = JSON.parse(await readSmallBody(req, MAX_SUBSCRIPTION_IMPORT_BODY_BYTES)) as unknown
        const entries = Array.isArray(body)
          ? body
          : (body !== null && typeof body === 'object' && Array.isArray((body as { subscriptions?: unknown }).subscriptions)
            ? (body as { subscriptions: unknown[] }).subscriptions
            : undefined)
        if (entries === undefined) return jsonError(res, 400, 'invalid-import-payload')
        const result = await importSubscriptions(getRequest(), entries)
        return json(res, 200, {
          result,
          subscriptions: await listSubscriptions(),
          catalog: publicInspirationCatalog(await currentCatalog()),
        })
      } catch (error) {
        return jsonError(res, 400, message(error, 'subscription-import-failed'))
      }
    }
    if (req.method === 'POST' && url.pathname === '/subscriptions/refresh-all') {
      const results = await refreshAllSubscriptions(getRequest())
      for (const result of results) {
        if (!result.ok) continue
        const current = (await listSubscriptions()).find(record => record.id === result.id)
        if (current !== undefined) await pruneSourceImageCache(result.id, current.version.slice(0, 12))
      }
      return json(res, 200, {
        results,
        subscriptions: await listSubscriptions(),
        catalog: publicInspirationCatalog(await currentCatalog()),
      })
    }
    const subscriptionPrefetch = /^\/subscriptions\/(sub-[a-z0-9][a-z0-9-]{0,47})\/prefetch$/u.exec(url.pathname)
    if (req.method === 'POST' && subscriptionPrefetch !== null) {
      const id = subscriptionPrefetch[1]!
      try {
        const result = await prefetchSubscriptionImages(getRequest(), id)
        return json(res, 200, result)
      } catch (error) {
        const code = message(error, 'subscription-prefetch-failed')
        return jsonError(res, code === 'subscription-not-found' ? 404 : 502, code)
      }
    }
    if (req.method === 'POST' && url.pathname === '/subscriptions') {
      try {
        const body = JSON.parse(await readSmallBody(req, MAX_SUBSCRIPTION_BODY_BYTES)) as Record<string, unknown>
        const record = await createSubscription(getRequest(), {
          label: body?.label,
          url: body?.url,
          imageBaseUrl: body?.imageBaseUrl,
        })
        return json(res, 200, { subscription: record, catalog: publicInspirationCatalog(await currentCatalog()) })
      } catch (error) {
        return jsonError(res, 400, message(error, 'subscription-add-failed'))
      }
    }
    const subscriptionRefresh = /^\/subscriptions\/(sub-[a-z0-9][a-z0-9-]{0,47})\/refresh$/u.exec(url.pathname)
    if (req.method === 'POST' && subscriptionRefresh !== null) {
      const id = subscriptionRefresh[1]!
      try {
        const record = await refreshSubscription(getRequest(), id)
        await pruneSourceImageCache(id, record.version.slice(0, 12))
        return json(res, 200, { subscription: record, catalog: publicInspirationCatalog(await currentCatalog()) })
      } catch (error) {
        const code = message(error, 'subscription-refresh-failed')
        return jsonError(res, code === 'subscription-not-found' ? 404 : 502, code)
      }
    }
    const subscriptionMatch = /^\/subscriptions\/(sub-[a-z0-9][a-z0-9-]{0,47})$/u.exec(url.pathname)
    if (req.method === 'DELETE' && subscriptionMatch !== null) {
      const removed = await removeSubscription(subscriptionMatch[1]!)
      if (!removed) return jsonError(res, 404, 'subscription-not-found')
      return json(res, 200, { ok: true, catalog: publicInspirationCatalog(await currentCatalog()) })
    }
    if (req.method === 'GET' && url.pathname === '/character/catalog') {
      return json(res, 200, publicCharacterReferenceCatalog())
    }
    if (req.method === 'POST' && url.pathname === '/refresh') {
      try {
        const refreshed = await fetchSnapshot(getRequest())
        // Only the awesome-gpt-image-2 source is refreshable at runtime; the
        // handraw-style source is pinned to the bundled snapshot.
        const pinned = BUNDLED_INSPIRATION_CATALOG.sources.filter(source =>
          source.id === HANDDRAW_SOURCE_ID || source.id === COMMUNITY_SOURCE_ID)
        activeCatalog = { schemaVersion: 1, sources: [...refreshed.sources, ...pinned] }
        return json(res, 200, publicInspirationCatalog(await currentCatalog()))
      } catch (error) {
        return jsonError(res, 502, message(error, 'refresh-failed'))
      }
    }
    if (req.method === 'POST' && url.pathname === '/cache/clear') {
      diskCacheEpoch += 1
      await clearDiskCache()
      return json(res, 200, { ok: true })
    }
    const characterMatch = /^\/character\/(portrait|costume|pose)\/([a-zA-Z0-9_-]{1,120})\/(thumbnail|original|depth-thumbnail|depth-original)$/u.exec(url.pathname)
    if (req.method === 'GET' && characterMatch !== null) {
      const [, rawKind, id, rawVariant] = characterMatch
      const kind = rawKind as CharacterReferenceKind | undefined
      const variant = rawVariant as CharacterReferenceImageVariant | undefined
      if (kind === undefined || id === undefined || variant === undefined) return jsonError(res, 404, 'character-reference-not-found')
      const urls = characterReferenceImageCandidates(kind, id, variant)
      if (urls.length === 0) return jsonError(res, 404, 'character-reference-not-found')
      const result = await serveRemoteImage(req, res, getRequest(), `character_${CHARACTER_REFERENCE_SOURCE_VERSION}_${kind}_${id}_${variant}`, urls)
      if (result.served) return
      return jsonError(res, 502, result.failure === undefined ? 'source-image-unavailable' : `source-image-unavailable: ${result.failure}`)
    }
    const match = /^\/image\/([a-z0-9-]{1,80})\/([a-zA-Z0-9_-]{1,120})$/u.exec(url.pathname)
    if (req.method !== 'GET' || match === null) return jsonError(res, 404, 'not-found')
    const [, sourceId, caseId] = match
    if (sourceId === undefined || caseId === undefined) return jsonError(res, 404, 'source-not-found')
    const builtinSource = [INSPIRATION_SOURCE_ID, HANDDRAW_SOURCE_ID, COMMUNITY_SOURCE_ID].includes(sourceId)
    const subscriptionSource = !builtinSource && SUBSCRIPTION_ID_PATTERN.test(sourceId)
    if (!builtinSource && !subscriptionSource) return jsonError(res, 404, 'source-not-found')
    const imageCatalog = await currentCatalog()
    let item = findInspirationCase(imageCatalog, sourceId, caseId)
    // A browser can retain a manually refreshed catalog across a plugin restart.
    // Resolve one unknown case against the fixed upstream source, then keep the
    // result in this process. Do not retry arbitrary misses indefinitely.
    if (item === undefined && sourceId === INSPIRATION_SOURCE_ID && !triedRefreshForUnknownCase) {
      triedRefreshForUnknownCase = true
      try {
        activeCatalog = await fetchSnapshot(getRequest())
        item = findInspirationCase(activeCatalog, sourceId, caseId)
      } catch { /* best effort */ }
    }
    if (item === undefined) return jsonError(res, 404, 'case-not-found')
    const source = imageCatalog.sources.find(candidate => candidate.id === sourceId)
    const cacheKey = `${sourceId}_${source?.version.slice(0, 12) ?? ''}_${caseId}`
    let result
    if (sourceId === COMMUNITY_SOURCE_ID) {
      result = await serveLocalImage(req, res, cacheKey, item.imagePath)
    } else if (subscriptionSource) {
      // Subscription image paths are absolute http(s) URLs validated at parse time.
      result = await serveRemoteImage(req, res, getRequest(), cacheKey, [item.imagePath])
    } else {
      result = await serveRemoteImage(req, res, getRequest(), cacheKey, imageUrls(source, item.imagePath))
    }
    if (result.served) return
    const failure = (result as { failure?: string }).failure
    jsonError(res, 502, failure === undefined ? 'source-image-unavailable' : `source-image-unavailable: ${failure}`)
  }
}

/**
 * Serve one community-source image from disk. The images ship inside the
 * plugin package (`lib/inspiration/images/` next to the bundle), and users
 * can drop their own files into `~/.dsh/plugins/dsh-image-gen/images/`
 * without rebuilding. The browser still only supplies a `(sourceId, caseId)`
 * pair: the catalog resolves it to a fixed `/images/<file>` path, which is
 * validated here against traversal before any filesystem access. Falls back
 * to an inline SVG placeholder when no file exists for the case.
 */
async function serveLocalImage(
  req: IncomingMessage,
  res: ServerResponse,
  _cacheKey: string,
  imagePath: string,
): Promise<{ served: true } | { served: false; failure?: string }> {
  const match = /^\/images\/([a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:png|jpe?g|webp))$/i.exec(imagePath)
  if (match === null) return { served: false, failure: 'invalid-local-path' }
  const fileName = match[1]!
  const mimeType = EXT_TO_MIME[`.${fileName.split('.').pop()!.toLowerCase()}`]
  if (mimeType === undefined) return { served: false, failure: 'unsupported-local-type' }
  for (const root of localImageRoots()) {
    try {
      const info = await stat(join(root, fileName))
      if (!info.isFile() || info.size === 0 || info.size > MAX_IMAGE_BYTES) continue
      const data = await readFile(join(root, fileName))
      if (data.byteLength === 0) continue
      sendImage(req, res, 200, new Uint8Array(data.buffer, data.byteOffset, data.byteLength), mimeType)
      return { served: true }
    } catch { /* try the next root */ }
  }
  // No file on disk: keep the gallery usable with a keyed placeholder.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="#f3f4f6"/><text x="200" y="150" font-family="sans-serif" font-size="16" fill="#6b7280" text-anchor="middle" dominant-baseline="middle">Community image: ${escapeHtml(fileName)}</text></svg>`
  const data = new TextEncoder().encode(svg)
  sendImage(req, res, 200, data, 'image/svg+xml')
  return { served: true }
}

/** Bundled images next to the server bundle first, then the user drop-in dir. */
function localImageRoots(): string[] {
  const roots: string[] = []
  try {
    roots.push(join(dirname(fileURLToPath(import.meta.url)), 'inspiration', 'images'))
  } catch { /* import.meta unavailable in this output format */ }
  roots.push(join(resolveDshHome(), 'plugins', 'dsh-image-gen', 'images'))
  return roots
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

async function serveRemoteImage(
  req: IncomingMessage,
  res: ServerResponse,
  request: typeof fetch,
  cacheKey: string,
  urls: readonly string[],
): Promise<{ served: true } | { served: false; failure?: string }> {
  const cached = await readImageCache(cacheKey)
  if (cached !== undefined) {
    sendImage(req, res, 200, cached.data, cached.type)
    return { served: true }
  }
  const requestEpoch = diskCacheEpoch
  let lastFailure: string | undefined
  for (const imageUrl of urls) {
    try {
      const upstream = await request(imageUrl, {
        signal: AbortSignal.timeout(12_000),
        redirect: 'error',
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg' },
      })
      if (!upstream.ok) continue
      const type = upstream.headers.get('content-type')?.toLowerCase().split(';')[0] ?? ''
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) continue
      const declaredBytes = Number(upstream.headers.get('content-length') ?? '0')
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_IMAGE_BYTES) continue
      const body = await readLimitedStream(upstream, MAX_IMAGE_BYTES)
      if (body === null || body.byteLength === 0) continue
      if (requestEpoch === diskCacheEpoch) writeImageCache(cacheKey, type, body)
      sendImage(req, res, 200, body, type)
      return { served: true }
    } catch (error) {
      lastFailure = upstreamFailure(error, imageUrl)
    }
  }
  return { served: false, ...(lastFailure === undefined ? {} : { failure: lastFailure }) }
}

/**
 * 发送图片字节。缓存策略是 ETag 协商而非长 max-age：同一 URL 的图片内容
 * 会随包更新（风格瓦片重裁、上游重拉），浏览器必须每次带 If-None-Match
 * 回源确认，未变化时以 304 复用本地副本。
 */
function sendImage(req: IncomingMessage, res: ServerResponse, status: number, data: Uint8Array, type: string): void {
  const etag = `"${createHash('sha1').update(data).digest('hex').slice(0, 16)}"`
  const headers: Record<string, string> = {
    etag,
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
  }
  if (status === 200) {
    headers['content-type'] = type
    headers['content-length'] = String(data.byteLength)
  }
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  res.writeHead(status, headers)
  res.end(data)
}

/**
 * 边下边读的流式防爆读取器：累计超过 maxBytes 立刻 cancel reader 并返回 null。
 * 防御 chunked 传输缺失 content-length 时的内存尖峰。
 */
async function readLimitedStream(upstream: Response, maxBytes: number): Promise<Uint8Array | null> {
  const stream = upstream.body
  if (!stream) {
    try {
      const buffer = await upstream.arrayBuffer()
      return buffer.byteLength <= maxBytes ? new Uint8Array(buffer) : null
    } catch {
      return null
    }
  }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel('exceeded-max-bytes')
          return null
        }
        chunks.push(value)
      }
    }
  } catch {
    return null
  }
  const result = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

async function fetchSnapshot(request: typeof fetch): Promise<ResolvedInspirationCatalog> {
  const commitResponse = await requestUpstream(request, REMOTE_API, { cache: 'no-store', signal: AbortSignal.timeout(10_000), headers: { accept: 'application/vnd.github+json' } })
  if (!commitResponse.ok) throw new Error(`素材源不可用 (${String(commitResponse.status)})`)
  const commit = await commitResponse.json() as { sha?: unknown; commit?: { author?: { date?: unknown } } }
  const sha = typeof commit.sha === 'string' && /^[a-f0-9]{40}$/i.test(commit.sha) ? commit.sha : undefined
  if (sha === undefined) throw new Error('素材源版本无效')
  const rawUrl = `${REMOTE_RAW}/${sha}/data/cases.json`
  const response = await requestUpstream(request, rawUrl, { cache: 'no-store', signal: AbortSignal.timeout(15_000), redirect: 'error' })
  if (!response.ok) throw new Error(`素材索引不可用 (${String(response.status)})`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_INDEX_BYTES) throw new Error('素材索引体积无效')
  const catalog = parseInspirationSnapshot(JSON.parse(new TextDecoder().decode(bytes)), sha)
  if (catalog.sources[0]?.cases.length === 0 || catalog.sources[0]!.cases.length > MAX_INSPIRATION_CASES) {
    throw new Error('素材索引校验失败')
  }
  // The upstream repository does not publish a manifest yet. Keep the digest
  // with the versioned catalog so a later manifest can verify it before publish.
  catalog.sources[0]!.integritySha256 = createHash('sha256').update(bytes).digest('hex')
  const updatedAt = commit.commit?.author?.date
  if (typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt))) catalog.sources[0]!.updatedAt = updatedAt
  return catalog
}

async function requestUpstream(request: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await request(url, init)
  } catch (error) {
    throw new Error(upstreamFailure(error, url), { cause: error })
  }
}

function upstreamFailure(error: unknown, url: string): string {
  let host = url
  try { host = new URL(url).host } catch { /* keep the safe input */ }
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined
  const detail = error instanceof Error && error.message.trim() ? error.message.trim() : 'request failed'
  return `${host}${code === undefined ? '' : ` (${code})`}: ${detail.slice(0, 160)}`
}

function imageUrls(source: ResolvedSource | undefined, imagePath: string): string[] {
  if (source?.id === HANDDRAW_SOURCE_ID) {
    // handraw-style 静态仓库：jsDelivr CDN 优先，GitHub Raw 兜底；版本钉死在快照提交。
    return [
      `https://cdn.jsdelivr.net/gh/yang0/handraw-style@${HANDDRAW_SOURCE_VERSION}${imagePath}`,
      `https://raw.githubusercontent.com/yang0/handraw-style/${HANDDRAW_SOURCE_VERSION}${imagePath}`,
    ]
  }
  const commit = typeof source?.version === 'string' && /^[a-f0-9]{40}$/i.test(source.version)
    ? source.version
    : INSPIRATION_SOURCE_VERSION
  // 三源瀑布降级：jsDelivr 国内有网宿 CDN 节点可直连 → 苍何镜像 → GitHub Raw（需 VPN）
  // imagePath 形如 /images/case544.jpg，GitHub 仓库实际路径为 data/images/...
  return [
    `https://cdn.jsdelivr.net/gh/freestylefly/awesome-gpt-image-2@${commit}/data${imagePath}`,
    `${INSPIRATION_SOURCE_IMAGE_MIRROR}${imagePath}`,
    `https://raw.githubusercontent.com/freestylefly/awesome-gpt-image-2/${commit}/data${imagePath}`,
  ]
}

function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  const host = req.headers.host
  return origin === undefined || host === undefined || origin === `http://${host}` || origin === `https://${host}`
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback
}

function json(res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(value))
}

function jsonError(res: ServerResponse, status: number, error: string): void {
  json(res, status, { error })
}

/** Read a bounded JSON request body; throws on overflow or timeout. */
async function readSmallBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.byteLength
    if (bytes > maxBytes) throw new Error('request-too-large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// ── 磁盘 LRU 缓存 (全异步非阻塞) ────────────────────────────────────
// 缓存目录跟随 DSH 用户数据目录 (~/.dsh/cache/dsh-image-gen/inspiration/)
// 读写不阻塞 Node.js 事件循环；Windows NTFS 默认不记录 atime，使用 mtime（修改时间）作为 FIFO 淘汰基准。

const MIME_TO_EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }
const EXT_TO_MIME: Record<string, string> = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }

async function getCacheDir(): Promise<string> {
  const dir = join(resolveDshHome(), 'cache', 'dsh-image-gen', 'inspiration')
  try {
    await mkdir(dir, { recursive: true })
    return dir
  } catch {
    return ''
  }
}

async function readImageCache(key: string): Promise<{ type: string; data: Uint8Array } | undefined> {
  const dir = await getCacheDir()
  if (!dir) return undefined
  try {
    for (const ext of Object.keys(EXT_TO_MIME)) {
      const file = join(dir, `${key}${ext}`)
      try {
        const data = await readFile(file)
        if (data.byteLength < 64) continue
        return { type: EXT_TO_MIME[ext]!, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
      } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
  return undefined
}

let cacheWriteChain: Promise<void> = Promise.resolve()

export function drainCacheWrites(): Promise<void> {
  return cacheWriteChain
}

function writeImageCache(key: string, mimeType: string, data: Uint8Array): void {
  const ext = MIME_TO_EXT[mimeType]
  if (ext === undefined || data.byteLength < 64) return
  // 串行队列异步落盘，吞掉全部错误，绝不触发 unhandledRejection 搞崩宿主进程
  cacheWriteChain = cacheWriteChain.then(async () => {
    try {
      const dir = await getCacheDir()
      if (!dir) return
      await writeFile(join(dir, `${key}${ext}`), data)
      await trimImageCache(dir)
    } catch { /* best effort */ }
  }).catch(() => {})
}

/** 淘汰算法：超标时删除最早写入的文件 (基于真实 mtime) */
async function trimImageCache(dir: string): Promise<void> {
  try {
    const names = await readdir(dir)
    const validNames = names.filter(name => /\.(jpg|png|webp)$/i.test(name))
    const entries = await Promise.all(
      validNames.map(async name => {
        const full = join(dir, name)
        try {
          const s = await stat(full)
          return { path: full, size: s.size, mtime: s.mtimeMs }
        } catch {
          return { path: full, size: 0, mtime: 0 }
        }
      })
    )
    const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0)
    if (totalBytes <= CACHE_MAX_BYTES) return
    // 按修改时间升序排列，优先淘汰最早写入的
    entries.sort((a, b) => a.mtime - b.mtime)
    let remaining = totalBytes
    for (const entry of entries) {
      if (remaining <= CACHE_MAX_BYTES) break
      try { await unlink(entry.path) } catch { /* best effort */ }
      remaining -= entry.size
    }
  } catch { /* best effort */ }
}

/** 清理全部已缓存的图片文件 */
async function clearDiskCache(): Promise<void> {
  try {
    const dir = await getCacheDir()
    if (!dir) return
    const names = await readdir(dir)
    const valid = names.filter(name => /\.(jpg|png|webp)$/i.test(name))
    await Promise.all(valid.map(name => unlink(join(dir, name)).catch(() => {})))
  } catch { /* best effort */ }
}

/**
 * Drop cached images for one subscription whose version no longer matches the
 * current snapshot. A refreshed subscription usually keeps the same case IDs
 * but may serve different image bytes; the version tag in the cache key lets
 * stale entries be removed without touching other sources.
 */
async function pruneSourceImageCache(sourceId: string, keepVersion: string): Promise<void> {
  try {
    const dir = await getCacheDir()
    if (!dir) return
    const names = await readdir(dir)
    const prefix = `${sourceId}_`
    const suffix = `_`
    const stale = names.filter(name => {
      if (!name.startsWith(prefix) || !/\.(jpg|png|webp)$/i.test(name)) return false
      // Cache key shape: `${sourceId}_${version12}_${caseId}.ext`
      const rest = name.slice(prefix.length)
      const version = rest.slice(0, rest.indexOf('_') >= 0 ? rest.indexOf('_') : suffix.length)
      return version.length > 0 && version !== keepVersion
    })
    await Promise.all(stale.map(name => unlink(join(dir, name)).catch(() => {})))
  } catch { /* best effort */ }
}

/**
 * Download every image of one subscription into the local disk cache so the
 * gallery keeps working offline and avoids re-fetching on each scroll. Each
 * image is fetched through the same response rules as a normal request; a
 * failure on one image is counted, never thrown, and the call is bounded by
 * the number of cases so it cannot run away on a huge source.
 */
async function prefetchSubscriptionImages(
  request: typeof fetch,
  sourceId: string,
): Promise<{ sourceId: string; total: number; cached: number; failed: number }> {
  const subscriptions = await listSubscriptions()
  const record = subscriptions.find(item => item.id === sourceId)
  if (record === undefined) throw new Error('subscription-not-found')
  const source = await loadSubscriptionSource(sourceId)
  if (source === undefined) throw new Error('subscription-not-found')
  const version = record.version.slice(0, 12)
  const cases = source.cases.slice(0, MAX_PREFETCH_IMAGES)
  let cached = 0
  let failed = 0
  for (const item of cases) {
    const cacheKey = `${sourceId}_${version}_${item.id}`
    if (await readImageCache(cacheKey) !== undefined) {
      cached += 1
      continue
    }
    try {
      const imagePath = item.imagePath
      if (!/^https?:\/\//i.test(imagePath)) {
        failed += 1
        continue
      }
      const upstream = await request(imagePath, {
        signal: AbortSignal.timeout(12_000),
        redirect: 'error',
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg' },
      })
      if (!upstream.ok) {
        failed += 1
        continue
      }
      const type = upstream.headers.get('content-type')?.toLowerCase().split(';')[0] ?? ''
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
        failed += 1
        continue
      }
      const body = await readLimitedStream(upstream, MAX_IMAGE_BYTES)
      if (body === null || body.byteLength === 0) {
        failed += 1
        continue
      }
      writeImageCache(cacheKey, type, body)
      cached += 1
    } catch {
      failed += 1
    }
  }
  await cacheWriteChain
  return { sourceId, total: cases.length, cached, failed }
}
