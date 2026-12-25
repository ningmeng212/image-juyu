/**
 * User-owned inspiration subscriptions.
 *
 * A subscription is a public URL returning a snapshot document in the same
 * shape as the bundled sources (`repository`, `categories`, `styles`, `scenes`,
 * `cases[]`). Each subscription has its own fixed source id (`sub-<slug>`) and
 * its validated `ResolvedSource` snapshot is stored next to the metadata, so
 * the browser only ever addresses `(sourceId, caseId)` pairs while the server
 * owns fetching, validation, and image proxying.
 *
 * Metadata lives in one atomically-written JSON file under DSH's user data
 * directory; one snapshot JSON per subscription sits beside it. Writes go
 * through a serialized chain so concurrent add/refresh/remove calls cannot
 * interleave.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './dsh-home.js'
import type { InspirationCase, ResolvedSource } from './inspiration.js'

export const MAX_SUBSCRIPTIONS = 20
export const MAX_SUBSCRIPTION_CASES = 500
export const MAX_SUBSCRIPTION_INDEX_BYTES = 3 * 1024 * 1024
export const SUBSCRIPTION_ID_PREFIX = 'sub-'

/** Subscription ids are lowercase, URL-safe, and prefixed so they can never shadow a built-in source id. */
export const SUBSCRIPTION_ID_PATTERN = /^sub-[a-z0-9][a-z0-9-]{0,47}$/

/** One persisted subscription as exposed to the browser. */
export interface InspirationSubscription {
  id: string
  label: string
  /** Public snapshot document URL (http or https). */
  url: string
  /** Optional base URL for relative images when the snapshot's image paths are not absolute. */
  imageBaseUrl?: string | undefined
  createdAt: number
  updatedAt: number
  version: string
  cases: number
  status: 'ok' | 'error'
  error?: string | undefined
}

interface PersistedFile {
  schemaVersion: 1
  subscriptions: InspirationSubscription[]
}

function subscriptionsDir(): string {
  return join(resolveDshHome(), 'plugins', 'dsh-image-gen', 'inspiration-subscriptions')
}

function subscriptionsPath(): string {
  return join(subscriptionsDir(), 'subscriptions.json')
}

function snapshotPath(id: string): string {
  return join(subscriptionsDir(), `${id}.json`)
}

/** Normalize a label to an id suffix; non-ASCII labels fall back to a random suffix. */
function slugify(label: string): string {
  const slug = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug.length > 0 ? slug : randomUUID().replace(/-/g, '').slice(0, 8)
}

/** http(s) only, no embedded credentials, bounded length, fragment dropped. */
export function normalizeSubscriptionUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 2_000) return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    url.hash = ''
    return url.toString()
  } catch {
    return undefined
  }
}

function normalizeImageBaseUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return normalizeSubscriptionUrl(value)
}

function parseRecord(value: unknown): InspirationSubscription | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  const label = typeof record.label === 'string' ? record.label.trim().slice(0, 120) : ''
  const url = normalizeSubscriptionUrl(record.url)
  if (!SUBSCRIPTION_ID_PATTERN.test(id) || label.length === 0 || url === undefined) return undefined
  const imageBaseUrl = normalizeImageBaseUrl(record.imageBaseUrl)
  return {
    id,
    label,
    url,
    ...(imageBaseUrl === undefined ? {} : { imageBaseUrl }),
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
    version: typeof record.version === 'string' ? record.version : '',
    cases: typeof record.cases === 'number' ? record.cases : 0,
    status: record.status === 'error' ? 'error' : 'ok',
    ...(typeof record.error === 'string' && record.error.length > 0 ? { error: record.error } : {}),
  }
}

let writeChain: Promise<void> = Promise.resolve()

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const next = writeChain.then(operation)
  writeChain = next.then(() => {}, () => {})
  return next
}

export function drainSubscriptionWrites(): Promise<void> {
  return writeChain
}

async function readSubscriptions(): Promise<InspirationSubscription[]> {
  try {
    const raw = await readFile(subscriptionsPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedFile>
    if (!Array.isArray(parsed.subscriptions)) return []
    return parsed.subscriptions
      .map(parseRecord)
      .filter((record): record is InspirationSubscription => record !== undefined)
      .slice(0, MAX_SUBSCRIPTIONS)
  } catch {
    return []
  }
}

async function writeSubscriptions(subscriptions: InspirationSubscription[]): Promise<void> {
  await mkdir(subscriptionsDir(), { recursive: true })
  const path = subscriptionsPath()
  const staging = `${path}.${randomUUID()}.tmp`
  const body = JSON.stringify({ schemaVersion: 1, subscriptions } satisfies PersistedFile, null, 2)
  await writeFile(staging, body, 'utf8')
  await rename(staging, path)
}

async function writeSnapshot(source: ResolvedSource): Promise<void> {
  await mkdir(subscriptionsDir(), { recursive: true })
  const path = snapshotPath(source.id)
  const staging = `${path}.${randomUUID()}.tmp`
  await writeFile(staging, JSON.stringify(source), 'utf8')
  await rename(staging, path)
}

export async function listSubscriptions(): Promise<InspirationSubscription[]> {
  await writeChain
  return readSubscriptions()
}

export async function loadSubscriptionSource(id: string): Promise<ResolvedSource | undefined> {
  if (!SUBSCRIPTION_ID_PATTERN.test(id)) return undefined
  try {
    const raw = await readFile(snapshotPath(id), 'utf8')
    const source = JSON.parse(raw) as ResolvedSource
    if (source.id !== id || !Array.isArray(source.cases)) return undefined
    return source
  } catch {
    return undefined
  }
}

/** Load every stored subscription source, skipping records whose snapshot is missing or invalid. */
export async function loadSubscriptionSources(): Promise<ResolvedSource[]> {
  const subscriptions = await listSubscriptions()
  const sources: ResolvedSource[] = []
  for (const record of subscriptions) {
    const source = await loadSubscriptionSource(record.id)
    if (source !== undefined) sources.push({ ...source, label: record.label })
  }
  return sources
}

// ── fetching & parsing ──────────────────────────────────────────────────

interface FetchedSubscription {
  source: ResolvedSource
  version: string
  cases: number
}

async function fetchSubscriptionDocument(
  request: typeof fetch,
  input: { id: string; label: string; url: string; imageBaseUrl?: string | undefined },
): Promise<FetchedSubscription> {
  const response = await request(input.url, {
    signal: AbortSignal.timeout(20_000),
    redirect: 'error',
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`subscription-fetch-failed: HTTP ${String(response.status)}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SUBSCRIPTION_INDEX_BYTES) {
    throw new Error('subscription-index-too-large')
  }
  let document: unknown
  try {
    document = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error('subscription-invalid-json')
  }
  const version = createHash('sha256').update(bytes).digest('hex')
  const source = parseSubscriptionDocument(document, input, version)
  return { source, version, cases: source.cases.length }
}

/**
 * Parse a subscription snapshot document. Invalid cases are dropped instead of
 * failing the whole source; an empty result is an error so the subscription
 * surfaces as `status: 'error'` rather than an empty tab.
 */
export function parseSubscriptionDocument(
  value: unknown,
  meta: { id: string; label: string; url: string; imageBaseUrl?: string | undefined },
  version: string,
): ResolvedSource {
  const document = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
  const rawCases = Array.isArray(document?.cases) ? document.cases : []
  if (rawCases.length === 0 || rawCases.length > MAX_SUBSCRIPTION_CASES) {
    throw new Error('subscription-cases-invalid')
  }
  const seen = new Set<string>()
  const cases: Array<InspirationCase & { imagePath: string }> = []
  for (const candidate of rawCases) {
    const entry = typeof candidate === 'object' && candidate !== null ? candidate as Record<string, unknown> : undefined
    const id = typeof entry?.id === 'string' ? entry.id.trim().slice(0, 120) : ''
    const title = typeof entry?.title === 'string' ? entry.title.trim().slice(0, 240) : ''
    const prompt = typeof entry?.prompt === 'string' ? entry.prompt.trim().slice(0, 8_000) : ''
    if (id.length === 0 || title.length === 0 || prompt.length === 0 || seen.has(id)) continue
    const imagePath = resolveSubscriptionImagePath(entry?.image, meta)
    if (imagePath === undefined) continue
    seen.add(id)
    const styles = stringList(entry?.styles)
    const scenes = stringList(entry?.scenes)
    const promptPreview = typeof entry?.promptPreview === 'string' && entry.promptPreview.trim().length > 0
      ? entry.promptPreview.trim().slice(0, 600)
      : prompt.slice(0, 280)
    const sourceLabel = typeof entry?.sourceLabel === 'string' && entry.sourceLabel.trim().length > 0
      ? entry.sourceLabel.trim().slice(0, 240)
      : undefined
    const sourceUrl = normalizeSubscriptionUrl(entry?.sourceUrl)
    cases.push({
      id,
      title,
      imageAlt: typeof entry?.imageAlt === 'string' && entry.imageAlt.trim().length > 0 ? entry.imageAlt.trim().slice(0, 320) : title,
      ...(sourceLabel === undefined ? {} : { sourceLabel }),
      ...(sourceUrl === undefined ? {} : { sourceUrl }),
      prompt,
      promptPreview,
      category: typeof entry?.category === 'string' && entry.category.trim().length > 0 ? entry.category.trim().slice(0, 120) : 'Other Use Cases',
      styles,
      scenes,
      featured: entry?.featured === true,
      imagePath,
    })
  }
  if (cases.length === 0) throw new Error('subscription-cases-invalid')
  return {
    id: meta.id,
    label: meta.label,
    repository: normalizeSubscriptionUrl(document?.repository) ?? meta.url,
    version,
    updatedAt: typeof document?.updatedAt === 'string' && Number.isFinite(Date.parse(document.updatedAt))
      ? document.updatedAt
      : new Date().toISOString(),
    categories: uniqueStrings(cases.map(item => item.category), 120),
    styles: uniqueStrings(cases.flatMap(item => item.styles), 120),
    scenes: uniqueStrings(cases.flatMap(item => item.scenes), 120),
    cases,
  }
}

/**
 * Subscription images may be absolute http(s) URLs or site-relative paths.
 * A relative path resolves against the optional per-subscription image base
 * URL, then the subscription URL's origin.
 */
const MAX_MERGED_CASES = 2_000

/** Stable fingerprint of a case: normalized prompt + title + image URL. */
function caseFingerprint(item: { title: string; prompt: string; imagePath: string }): string {
  const normalized = `${item.title.trim().toLowerCase()}\n${item.prompt.trim().toLowerCase()}\n${item.imagePath.trim().toLowerCase()}`
  return createHash('sha256').update(normalized).digest('hex')
}

/**
 * Merge all subscription sources into a single virtual source, deduplicating
 * cases across sources by fingerprint. The first occurrence of a duplicate
 * prompt/title/image wins; later ones are dropped. Returns undefined when no
 * sources are provided.
 */
export function mergeSubscriptionSources(sources: ResolvedSource[]): ResolvedSource | undefined {
  if (sources.length === 0) return undefined
  const seen = new Set<string>()
  const mergedCases: Array<InspirationCase & { imagePath: string }> = []
  const categories = new Set<string>()
  const styles = new Set<string>()
  const scenes = new Set<string>()
  for (const source of sources) {
    for (const item of source.cases) {
      const fingerprint = caseFingerprint(item)
      if (seen.has(fingerprint)) continue
      seen.add(fingerprint)
      mergedCases.push(item)
      categories.add(item.category)
      for (const style of item.styles) styles.add(style)
      for (const scene of item.scenes) scenes.add(scene)
      if (mergedCases.length >= MAX_MERGED_CASES) break
    }
    if (mergedCases.length >= MAX_MERGED_CASES) break
  }
  if (mergedCases.length === 0) return undefined
  const now = new Date().toISOString()
  const merged: ResolvedSource = {
    id: `${SUBSCRIPTION_ID_PREFIX}merged`,
    label: '整合订阅源',
    repository: sources.map(item => item.repository).filter(Boolean).join(' ; ') || '',
    version: createHash('sha256').update(sources.map(s => s.id).join('\n') + ':' + String(mergedCases.length)).digest('hex'),
    updatedAt: now,
    categories: Array.from(categories),
    styles: Array.from(styles),
    scenes: Array.from(scenes),
    cases: mergedCases,
  }
  return merged
}

function resolveSubscriptionImagePath(
  value: unknown,
  meta: { url: string; imageBaseUrl?: string | undefined },
): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw.length === 0 || raw.length > 2_000) return undefined
  if (/^https?:\/\//i.test(raw)) return normalizeSubscriptionUrl(raw)
  if (!raw.startsWith('/')) return undefined
  const base = meta.imageBaseUrl ?? originOf(meta.url)
  if (base === undefined) return undefined
  try {
    return normalizeSubscriptionUrl(new URL(raw, base.endsWith('/') ? base : base + '/').toString())
  } catch {
    return undefined
  }
}

function originOf(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : undefined
  } catch {
    return undefined
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim().slice(0, 60)
    if (text.length > 0 && !seen.has(text)) {
      seen.add(text)
      result.push(text)
      if (result.length === 60) break
    }
  }
  return result
}

function uniqueStrings(values: readonly string[], maxItems: number): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const text = value.trim().slice(0, 120)
    if (text.length === 0 || seen.has(text)) continue
    seen.add(text)
    result.push(text)
    if (result.length >= maxItems) break
  }
  return result
}

// ── mutations ───────────────────────────────────────────────────────────

export async function createSubscription(
  request: typeof fetch,
  input: { label?: unknown; url?: unknown; imageBaseUrl?: unknown },
): Promise<InspirationSubscription> {
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, 120) : ''
  if (label.length === 0) throw new Error('invalid-subscription-label')
  const url = normalizeSubscriptionUrl(input.url)
  if (url === undefined) throw new Error('invalid-subscription-url')
  const imageBaseUrl = normalizeImageBaseUrl(input.imageBaseUrl)
  if (imageBaseUrl === undefined && input.imageBaseUrl !== undefined && input.imageBaseUrl !== '') {
    throw new Error('invalid-subscription-image-base')
  }

  const existing = await listSubscriptions()
  if (existing.length >= MAX_SUBSCRIPTIONS) throw new Error('subscription-limit-reached')

  // Reserve an id before fetching? No: fetch first so a failed add leaves no
  // record behind, then allocate the id under the serialized chain.
  const fetched = await fetchSubscriptionDocument(request, { id: 'sub-pending', label, url, ...(imageBaseUrl === undefined ? {} : { imageBaseUrl }) })

  return serialize(async () => {
    const subscriptions = await readSubscriptions()
    if (subscriptions.length >= MAX_SUBSCRIPTIONS) throw new Error('subscription-limit-reached')
    // "sub-pending" can be a real id only if the label is literally "pending";
    // the final slug is computed from the label below.
    const base = `${SUBSCRIPTION_ID_PREFIX}${slugify(label)}`
    let id = base
    let suffix = 2
    while (subscriptions.some(record => record.id === id)) {
      id = `${base}-${String(suffix)}`
      suffix += 1
    }
    // Re-parse with the final id so the stored source carries its real id.
    const source: ResolvedSource = { ...fetched.source, id }
    const now = Date.now()
    const record: InspirationSubscription = {
      id,
      label,
      url,
      ...(imageBaseUrl === undefined ? {} : { imageBaseUrl }),
      createdAt: now,
      updatedAt: now,
      version: fetched.version,
      cases: fetched.cases,
      status: 'ok',
    }
    await writeSnapshot(source)
    subscriptions.push(record)
    await writeSubscriptions(subscriptions)
    return record
  })
}

export async function refreshSubscription(
  request: typeof fetch,
  id: string,
): Promise<InspirationSubscription> {
  const subscriptions = await listSubscriptions()
  const record = subscriptions.find(item => item.id === id)
  if (record === undefined) throw new Error('subscription-not-found')
  try {
    const fetched = await fetchSubscriptionDocument(request, {
      id,
      label: record.label,
      url: record.url,
      ...(record.imageBaseUrl === undefined ? {} : { imageBaseUrl: record.imageBaseUrl }),
    })
    return serialize(async () => {
      const current = await readSubscriptions()
      const index = current.findIndex(item => item.id === id)
      if (index < 0) throw new Error('subscription-not-found')
      const next: InspirationSubscription = {
        ...current[index]!,
        updatedAt: Date.now(),
        version: fetched.version,
        cases: fetched.cases,
        status: 'ok',
      }
      delete next.error
      await writeSnapshot({ ...fetched.source, id })
      current[index] = next
      await writeSubscriptions(current)
      return next
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await serialize(async () => {
      const current = await readSubscriptions()
      const index = current.findIndex(item => item.id === id)
      if (index < 0) return
      current[index] = { ...current[index]!, status: 'error', error: message.slice(0, 300), updatedAt: Date.now() }
      await writeSubscriptions(current)
    }).catch(() => {})
    throw error
  }
}

export async function removeSubscription(id: string): Promise<boolean> {
  return serialize(async () => {
    const subscriptions = await readSubscriptions()
    const next = subscriptions.filter(record => record.id !== id)
    if (next.length === subscriptions.length) return false
    await writeSubscriptions(next)
    await rm(snapshotPath(id), { force: true }).catch(() => {})
    return true
  })
}

// ── batch refresh / import / export ─────────────────────────────────────

export interface SubscriptionRefreshResult {
  id: string
  label: string
  ok: boolean
  cases?: number
  error?: string
}

/** Refresh every subscription in parallel; one failure never stops the rest. */
export async function refreshAllSubscriptions(request: typeof fetch): Promise<SubscriptionRefreshResult[]> {
  const subscriptions = await listSubscriptions()
  return Promise.all(subscriptions.map(async record => {
    try {
      const next = await refreshSubscription(request, record.id)
      return { id: record.id, label: record.label, ok: true, cases: next.cases }
    } catch (error) {
      return {
        id: record.id,
        label: record.label,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }))
}

export interface SubscriptionExportEntry {
  label: string
  url: string
  imageBaseUrl?: string
}

export interface SubscriptionExportFile {
  schemaVersion: 1
  exportedAt: string
  subscriptions: SubscriptionExportEntry[]
}

/** Portable subscription list: only what is needed to recreate a subscription elsewhere. */
export async function exportSubscriptions(): Promise<SubscriptionExportFile> {
  const subscriptions = await listSubscriptions()
  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    subscriptions: subscriptions.map(({ label, url, imageBaseUrl }) => ({
      label,
      url,
      ...(imageBaseUrl === undefined ? {} : { imageBaseUrl }),
    })),
  }
}

export interface SubscriptionImportResult {
  created: InspirationSubscription[]
  skipped: Array<{ label: string; url: string; reason: string }>
  failed: Array<{ label: string; url: string; error: string }>
}

/** Import a previously exported subscription list; duplicates by URL are skipped. */
export async function importSubscriptions(
  request: typeof fetch,
  entries: unknown,
): Promise<SubscriptionImportResult> {
  if (!Array.isArray(entries)) throw new Error('invalid-import-payload')
  const result: SubscriptionImportResult = { created: [], skipped: [], failed: [] }
  if (entries.length === 0) return result
  const existing = await listSubscriptions()
  const knownUrls = new Set(existing.map(record => record.url))
  for (const candidate of entries.slice(0, MAX_SUBSCRIPTIONS)) {
    const entry = typeof candidate === 'object' && candidate !== null ? candidate as Record<string, unknown> : undefined
    const rawLabel = typeof entry?.label === 'string' ? entry.label.trim().slice(0, 120) : ''
    const rawUrl = typeof entry?.url === 'string' ? entry.url.trim() : ''
    const url = normalizeSubscriptionUrl(rawUrl)
    if (url === undefined) {
      result.failed.push({ label: rawLabel, url: rawUrl, error: 'invalid-subscription-url' })
      continue
    }
    if (knownUrls.has(url)) {
      result.skipped.push({ label: rawLabel, url, reason: 'already-exists' })
      continue
    }
    const label = rawLabel.length > 0 ? rawLabel : defaultSubscriptionLabel(url)
    try {
      const created = await createSubscription(request, {
        label,
        url,
        imageBaseUrl: typeof entry?.imageBaseUrl === 'string' ? entry.imageBaseUrl : undefined,
      })
      knownUrls.add(url)
      result.created.push(created)
    } catch (error) {
      result.failed.push({ label, url, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}

function defaultSubscriptionLabel(url: string): string {
  try {
    const parsed = new URL(url)
    const last = parsed.pathname.split('/').filter(Boolean).pop()
    return (last === undefined ? parsed.hostname : `${parsed.hostname}/${last}`).slice(0, 120)
  } catch {
    return '订阅源'
  }
}
