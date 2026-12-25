import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUNDLED_INSPIRATION_CATALOG, findInspirationCase, parseInspirationSnapshot, publicInspirationCatalog, searchInspirationCases } from '../src/inspiration.js'
import { createInspirationRoute, drainCacheWrites } from '../src/inspiration-route.js'
import { drainSubscriptionWrites, mergeSubscriptionSources, parseSubscriptionDocument } from '../src/inspiration-subscriptions.js'
import { resolveActiveCatalog } from '../src/client/inspiration-view.js'

describe('inspiration snapshot contract', () => {
  it('ships a valid, public catalog without image paths', () => {
    const catalog = publicInspirationCatalog(BUNDLED_INSPIRATION_CATALOG)
    expect(catalog.schemaVersion).toBe(1)
    expect(catalog.sources[0]?.cases.length).toBeGreaterThan(500)
    expect(catalog.sources[0]?.cases[0]).not.toHaveProperty('imagePath')
  })

  it('rejects unsafe image paths while retaining valid source data', () => {
    const catalog = parseInspirationSnapshot({
      repository: 'https://example.com/source',
      categories: ['Art'], styles: ['Poster'], scenes: ['Creative'],
      cases: [
        { id: 'safe', title: 'Safe', image: '/images/safe.png', prompt: 'A safe prompt', category: 'Art', styles: ['Poster'], scenes: ['Creative'] },
        { id: 'unsafe', title: 'Unsafe', image: 'https://internal.example/private.png', prompt: 'Bad path', category: 'Art' },
      ],
    }, 'a'.repeat(40))
    expect(catalog.sources[0]?.cases.map(item => item.id)).toEqual(['safe'])
    expect(findInspirationCase(catalog, 'awesome-gpt-image-2', 'safe')?.imagePath).toBe('/images/safe.png')
  })
})

describe('inspiration HTTP route', () => {
  let server: Server | undefined
  let tmpHome: string | undefined
  const savedUserProfile = process.env.USERPROFILE
  const savedHome = process.env.HOME
  const savedDshHome = process.env.DSH_HOME

  afterEach(async () => {
    vi.restoreAllMocks()
    await drainCacheWrites()
    // 恢复环境变量，清理临时缓存目录
    process.env.USERPROFILE = savedUserProfile
    process.env.HOME = savedHome
    if (savedDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedDshHome
    if (tmpHome !== undefined) {
      try { rmSync(tmpHome, { recursive: true, force: true }) } catch {}
      tmpHome = undefined
    }
    if (server === undefined) return
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = undefined
  })

  async function start(fetchMock?: typeof fetch): Promise<string> {
    // 每个测试用独立临时目录，避免磁盘缓存干扰断言
    tmpHome = mkdtempSync(join(tmpdir(), 'dsh-ig-test-'))
    process.env.USERPROFILE = tmpHome
    process.env.HOME = tmpHome
    process.env.DSH_HOME = join(tmpHome, '.dsh')
    const route = createInspirationRoute(fetchMock === undefined ? {} : { fetch: fetchMock })
    server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address() as AddressInfo
    return `http://127.0.0.1:${String(address.port)}`
  }

  it('serves catalog metadata and refuses unknown source IDs without proxying', async () => {
    const upstream = vi.fn<typeof fetch>()
    const url = await start(upstream)
    const catalog = await fetch(`${url}/catalog`, { headers: { origin: url } })
    expect(catalog.status).toBe(200)
    const sources = (await catalog.json() as { sources: { id: string; cases: unknown[] }[] }).sources
    expect(sources.map(source => source.id)).toEqual(['awesome-gpt-image-2', 'handraw-style'])
    expect(sources[1]!.cases.length).toBeGreaterThan(0)
    const blocked = await fetch(`${url}/image/not-an-allowed-source/1`, { headers: { origin: url } })
    expect(blocked.status).toBe(404)
    expect(upstream).not.toHaveBeenCalled()
  })

  it('pins handdraw-style images, including per-style individuals, to the snapshot commit', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([7]), {
      status: 200,
      headers: { 'content-type': 'image/webp', 'content-length': '1' },
    }))
    const url = await start(upstream)
    const handdraw = BUNDLED_INSPIRATION_CATALOG.sources.find(source => source.id === 'handraw-style')
    const styleCase = handdraw!.cases.find(candidate => candidate.imagePath.startsWith('/images/individual/'))!
    const remoteCase = handdraw!.cases.find(candidate => candidate.imagePath.startsWith('/images/colors/'))!
    expect(styleCase.imagePath).toBe('/images/individual/001-200/001.webp')
    for (const testCase of [styleCase, remoteCase]) {
      const response = await fetch(`${url}/image/handraw-style/${testCase.id}`, { headers: { origin: url } })
      expect(response.status).toBe(200)
      expect(upstream).toHaveBeenCalledWith(`https://cdn.jsdelivr.net/gh/yang0/handraw-style@50998b094866e22007001161bca12c892a3796b1${testCase.imagePath}`, expect.objectContaining({ redirect: 'error' }))
    }
  })

  it('resolves a known case server-side and proxies only an allowed image response', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': '3' },
    }))
    const url = await start(upstream)
    const item = BUNDLED_INSPIRATION_CATALOG.sources[0]!.cases[0]!
    const response = await fetch(`${url}/image/awesome-gpt-image-2/${item.id}`, { headers: { origin: url } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(upstream).toHaveBeenCalledWith('https://cdn.jsdelivr.net/gh/freestylefly/awesome-gpt-image-2@c7d293963b21c60bf338003915438cc5c39dd3ca/data/images/case544.jpg', expect.objectContaining({ redirect: 'error' }))
  })

  it('falls back through all three sources when earlier mirrors are unavailable', async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/jpeg' } }))
    const url = await start(upstream)
    const response = await fetch(`${url}/image/awesome-gpt-image-2/544`, { headers: { origin: url } })
    expect(response.status).toBe(200)
    expect(upstream).toHaveBeenCalledTimes(3)
    expect(upstream.mock.calls[2]?.[0]).toBe('https://raw.githubusercontent.com/freestylefly/awesome-gpt-image-2/c7d293963b21c60bf338003915438cc5c39dd3ca/data/images/case544.jpg')
  })

  it('resolves the outbound fetch transport for each request', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-type': 'image/jpeg' },
    }))
    const alternate = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([2]), {
      status: 200, headers: { 'content-type': 'image/jpeg' },
    }))
    const getFetch = vi.fn(() => alternate)
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-ig-test-'))
    tmpHome = tmp
    process.env.USERPROFILE = tmp
    process.env.HOME = tmp
    process.env.DSH_HOME = join(tmp, '.dsh')
    const route = createInspirationRoute({ fetch: upstream, getFetch })
    server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address() as AddressInfo
    const item = BUNDLED_INSPIRATION_CATALOG.sources[0]!.cases[0]!
    const response = await fetch(`http://127.0.0.1:${String(address.port)}/image/awesome-gpt-image-2/${item.id}`)
    expect(response.status).toBe(200)
    expect(getFetch).toHaveBeenCalled()
    expect(alternate).toHaveBeenCalled()
    expect(upstream).not.toHaveBeenCalled()
  })

  it('accepts a schema-valid manual refresh and publishes its immutable version', async () => {
    const version = 'b'.repeat(40)
    const upstream = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url.includes('/commits/main')) {
        return new Response(JSON.stringify({ sha: version, commit: { author: { date: '2026-09-03T00:00:00.000Z' } } }), { status: 200 })
      }
      return new Response(JSON.stringify({
        repository: 'https://github.com/freestylefly/awesome-gpt-image-2', categories: ['Art'], styles: ['Poster'], scenes: ['Creative'],
        cases: [{ id: '900', title: 'Fresh case', image: '/images/case900.jpg', prompt: 'A newly refreshed prompt', category: 'Art', styles: ['Poster'], scenes: ['Creative'] }],
      }), { status: 200 })
    })
    const url = await start(upstream)
    const response = await fetch(`${url}/refresh`, { method: 'POST', headers: { origin: url } })
    expect(response.status).toBe(200)
    const catalog = await response.json() as { sources: Array<{ version: string; integritySha256?: string; updatedAt?: string; cases: unknown[] }> }
    expect(catalog.sources[0]).toMatchObject({ version, updatedAt: '2026-09-03T00:00:00.000Z', cases: [{ id: '900' }] })
    expect(catalog.sources[0]?.integritySha256).toMatch(/^[a-f0-9]{64}$/)
  })

  it('serves from async disk cache on repeated requests without hitting upstream', async () => {
    const dummyImage = new Uint8Array(128).fill(42)
    const upstream = vi.fn<typeof fetch>(async () => new Response(dummyImage, {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'content-length': '128' },
    }))
    const url = await start(upstream)
    const item = BUNDLED_INSPIRATION_CATALOG.sources[0]!.cases[0]!
    // 第一次请求：拉取并写入磁盘
    const first = await fetch(`${url}/image/awesome-gpt-image-2/${item.id}`, { headers: { origin: url } })
    expect(first.status).toBe(200)
    expect(upstream).toHaveBeenCalledTimes(1)
    // 等待写盘完成
    await drainCacheWrites()
    // 第二次请求：命中磁盘缓存，不再调用 upstream
    const second = await fetch(`${url}/image/awesome-gpt-image-2/${item.id}`, { headers: { origin: url } })
    expect(second.status).toBe(200)
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('rejects oversized images exceeding MAX_IMAGE_BYTES via streaming', async () => {
    // 构造超过 12MB 的响应流
    const hugeChunk = new Uint8Array(13 * 1024 * 1024)
    const upstream = vi.fn<typeof fetch>(async () => new Response(hugeChunk, {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    }))
    const url = await start(upstream)
    const item = BUNDLED_INSPIRATION_CATALOG.sources[0]!.cases[0]!
    const response = await fetch(`${url}/image/awesome-gpt-image-2/${item.id}`, { headers: { origin: url } })
    expect(response.status).toBe(502)
  })

  it('clears disk cache and removes image files on POST /cache/clear', async () => {
    const dummyImage = new Uint8Array(128).fill(42)
    const upstream = vi.fn<typeof fetch>(async () => new Response(dummyImage, {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'content-length': '128' },
    }))
    const url = await start(upstream)
    const item = BUNDLED_INSPIRATION_CATALOG.sources[0]!.cases[0]!
    await fetch(`${url}/image/awesome-gpt-image-2/${item.id}`, { headers: { origin: url } })
    await drainCacheWrites()

    const cacheDir = join(tmpHome!, '.dsh', 'cache', 'dsh-image-gen', 'inspiration')
    const filesBefore = readdirSync(cacheDir).filter(name => /\.(jpg|png|webp)$/i.test(name))
    expect(filesBefore.length).toBeGreaterThan(0)

    const clearRes = await fetch(`${url}/cache/clear`, { method: 'POST', headers: { origin: url } })
    expect(clearRes.status).toBe(200)
    expect(await clearRes.json()).toEqual({ ok: true })

    const filesAfter = readdirSync(cacheDir).filter(name => /\.(jpg|png|webp)$/i.test(name))
    expect(filesAfter).toHaveLength(0)
  })

  it('does not write in-flight images to disk cache if /cache/clear was called before completion', async () => {
    let resolveSlowFetch: ((res: Response) => void) | undefined
    const dummyImage = new Uint8Array(128).fill(42)
    const upstream = vi.fn<typeof fetch>(async () => new Promise<Response>(resolve => {
      resolveSlowFetch = () => resolve(new Response(dummyImage, {
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'content-length': '128' },
      }))
    }))
    const url = await start(upstream)
    const item = BUNDLED_INSPIRATION_CATALOG.sources[0]!.cases[0]!

    // Start slow in-flight fetch
    const slowReq = fetch(`${url}/image/awesome-gpt-image-2/${item.id}`, { headers: { origin: url } })
    await vi.waitFor(() => expect(resolveSlowFetch).toBeTypeOf('function'))

    // User triggers clear cache while request is in flight
    await fetch(`${url}/cache/clear`, { method: 'POST', headers: { origin: url } })

    // Now resolve the slow in-flight request
    resolveSlowFetch!(new Response(dummyImage, {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'content-length': '128' },
    }))
    const res = await slowReq
    expect(res.status).toBe(200)
    await drainCacheWrites()

    // The disk cache should NOT contain the image because epoch changed
    const cacheDir = join(tmpHome!, '.dsh', 'cache', 'dsh-image-gen', 'inspiration')
    const files = existsSync(cacheDir) ? readdirSync(cacheDir).filter(name => /\.(jpg|png|webp)$/i.test(name)) : []
    expect(files).toHaveLength(0)
  })
})

describe('resolveActiveCatalog cache arbitration', () => {
  const baseCatalog = publicInspirationCatalog(BUNDLED_INSPIRATION_CATALOG)

  it('prefers bundled when version is identical', () => {
    const cached = structuredClone(baseCatalog)
    const result = resolveActiveCatalog(baseCatalog, cached)
    expect(result).toBe(baseCatalog)
  })

  it('picks cached if cached has newer updatedAt timestamp', () => {
    const bundled = {
      ...baseCatalog,
      sources: [{ ...baseCatalog.sources[0]!, version: 'v1', updatedAt: '2026-08-01T00:00:00Z' }],
    }
    const cached = {
      ...baseCatalog,
      sources: [{ ...baseCatalog.sources[0]!, version: 'v2', updatedAt: '2026-09-01T00:00:00Z' }],
    }
    expect(resolveActiveCatalog(bundled, cached)).toBe(cached)
  })

  it('picks bundled if plugin upgrade brings newer updatedAt timestamp', () => {
    const oldCached = {
      ...baseCatalog,
      sources: [{ ...baseCatalog.sources[0]!, version: 'v1', updatedAt: '2026-08-01T00:00:00Z' }],
    }
    const newBundled = {
      ...baseCatalog,
      sources: [{ ...baseCatalog.sources[0]!, version: 'v2', updatedAt: '2026-09-02T00:00:00Z' }],
    }
    expect(resolveActiveCatalog(newBundled, oldCached)).toBe(newBundled)
  })

  it('falls back to the catalog with more cases if timestamps are absent or unparseable', () => {
    const bundled = {
      ...baseCatalog,
      sources: [{ ...baseCatalog.sources[0]!, version: 'v1', updatedAt: undefined, cases: baseCatalog.sources[0]!.cases.slice(0, 10) }],
    }
    const cached = {
      ...baseCatalog,
      sources: [{ ...baseCatalog.sources[0]!, version: 'v2', updatedAt: undefined, cases: baseCatalog.sources[0]!.cases.slice(0, 20) }],
    }
    expect(resolveActiveCatalog(bundled, cached)).toBe(cached)
  })

  it('gracefully handles missing bundled or cached catalog', () => {
    expect(resolveActiveCatalog(undefined, baseCatalog)).toBe(baseCatalog)
    expect(resolveActiveCatalog(baseCatalog, undefined)).toBe(baseCatalog)
    expect(resolveActiveCatalog(undefined, undefined)).toBeUndefined()
  })

  it('keeps bundled-only sources when a cached refresh replaces the refreshable source', () => {
    // 旧版本前端刷新过后保存的缓存只有可刷新的源
    const cached = {
      schemaVersion: 1 as const,
      sources: baseCatalog.sources
        .filter(source => source.id === 'awesome-gpt-image-2')
        .map(source => ({ ...source, version: 'v-refreshed', updatedAt: '2027-01-01T00:00:00Z' })),
    }
    const result = resolveActiveCatalog(baseCatalog, cached)!
    expect(result.sources.map(source => source.id)).toEqual(['awesome-gpt-image-2', 'handraw-style'])
    // 可刷新的源用缓存的更新版本
    expect(result.sources[0]?.version).toBe('v-refreshed')
    // 固定源保留随插件发布的快照
    expect(result.sources[1]).toBe(baseCatalog.sources[1])
  })
})

describe('searchInspirationCases', () => {
  it('matches prompts, categories, and tags across both bundled libraries', () => {
    const result = searchInspirationCases(BUNDLED_INSPIRATION_CATALOG, { query: '信息图', category: '排版 · 信息图' })
    expect(result.total).toBeGreaterThan(0)
    for (const hit of result.hits) expect(hit.category).toBe('排版 · 信息图')
    const english = searchInspirationCases(BUNDLED_INSPIRATION_CATALOG, { query: 'logo' })
    expect(english.total).toBeGreaterThan(0)
    expect(english.hits.some(hit => hit.sourceId === 'awesome-gpt-image-2')).toBe(true)
  })

  it('respects source, category, and limit bounds', () => {
    const handdraw = searchInspirationCases(BUNDLED_INSPIRATION_CATALOG, { query: '', sourceId: 'handraw-style', limit: 3 })
    expect(handdraw.hits).toHaveLength(3)
    expect(handdraw.total).toBeGreaterThanOrEqual(435)
    expect(searchInspirationCases(BUNDLED_INSPIRATION_CATALOG, { query: '', limit: 99 }).hits.length).toBeLessThanOrEqual(20)
    const exact = searchInspirationCases(BUNDLED_INSPIRATION_CATALOG, { query: '', category: '单色 · 中性色系' })
    expect(exact.hits.every(hit => hit.category === '单色 · 中性色系')).toBe(true)
  })
})

describe('inspiration subscriptions', () => {
  let server: Server | undefined
  let tmpHome: string | undefined
  const savedDshHome = process.env.DSH_HOME

  afterEach(async () => {
    vi.restoreAllMocks()
    await drainSubscriptionWrites()
    if (savedDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedDshHome
    if (tmpHome !== undefined) {
      try { rmSync(tmpHome, { recursive: true, force: true }) } catch {}
      tmpHome = undefined
    }
    if (server !== undefined) {
      await new Promise<void>(resolve => server!.close(() => resolve()))
      server = undefined
    }
  })

  async function start(fetchMock?: typeof fetch): Promise<string> {
    tmpHome = mkdtempSync(join(tmpdir(), 'dsh-ig-sub-'))
    process.env.DSH_HOME = join(tmpHome, '.dsh')
    const route = createInspirationRoute(fetchMock === undefined ? {} : { fetch: fetchMock })
    server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address() as AddressInfo
    return `http://127.0.0.1:${String(address.port)}`
  }

  const snapshot = {
    repository: 'https://example.com/prompts',
    categories: ['Art'],
    styles: ['Watercolor'],
    scenes: ['Nature'],
    cases: [
      { id: 'c1', title: 'Wash', image: 'https://cdn.example.com/a.jpg', prompt: 'watercolor wash', category: 'Art', styles: ['Watercolor'], scenes: ['Nature'], featured: true },
      { id: 'c2', title: 'Ink', image: '/images/b.png', prompt: 'ink sketch', category: 'Art' },
    ],
  }

  it('parses a subscription document, resolves relative images, and drops invalid cases', () => {
    const source = parseSubscriptionDocument(snapshot, {
      id: 'sub-demo', label: 'Demo', url: 'https://example.com/prompts.snapshot.json', imageBaseUrl: 'https://img.example.com',
    }, 'v1')
    expect(source.id).toBe('sub-demo')
    expect(source.categories).toEqual(['Art'])
    expect(source.cases.map(item => item.id)).toEqual(['c1', 'c2'])
    expect(source.cases[0]?.imagePath).toBe('https://cdn.example.com/a.jpg')
    expect(source.cases[1]?.imagePath).toBe('https://img.example.com/images/b.png')
  })

  it('adds, lists, refreshes, and removes a subscription over HTTP', async () => {
    let body = JSON.stringify(snapshot)
    const upstream = vi.fn<typeof fetch>(async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
    const url = await start(upstream)

    const added = await fetch(`${url}/subscriptions`, {
      method: 'POST',
      headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'My Library', url: 'https://example.com/prompts.snapshot.json', imageBaseUrl: 'https://img.example.com' }),
    })
    expect(added.status).toBe(200)
    const addedBody = await added.json() as { subscription: { id: string; cases: number }; catalog: { sources: { id: string; cases: unknown[] }[] } }
    expect(addedBody.subscription.id).toBe('sub-my-library')
    expect(addedBody.subscription.cases).toBe(2)
    // subscriptions are merged into one virtual source
    expect(addedBody.catalog.sources.map(source => source.id)).toContain('sub-merged')
    const merged = addedBody.catalog.sources.find(source => source.id === 'sub-merged')
    expect(merged?.cases).toHaveLength(2)

    const listed = await fetch(`${url}/subscriptions`, { headers: { origin: url } })
    expect((await listed.json() as { subscriptions: unknown[] }).subscriptions).toHaveLength(1)

    const catalog = await fetch(`${url}/catalog`, { headers: { origin: url } })
    const catalogBody = await catalog.json() as { sources: { id: string; cases: unknown[] }[] }
    const mergedSource = catalogBody.sources.find(source => source.id === 'sub-merged')
    expect(mergedSource?.cases).toHaveLength(2)
    // public catalog must not leak image paths or resolved image URLs
    expect(mergedSource?.cases[0]).not.toHaveProperty('imagePath')

    body = JSON.stringify({ ...snapshot, cases: [...snapshot.cases, { id: 'c3', title: 'New', image: 'https://cdn.example.com/c.jpg', prompt: 'new prompt', category: 'Art' }] })
    const refreshed = await fetch(`${url}/subscriptions/sub-my-library/refresh`, { method: 'POST', headers: { origin: url } })
    expect(refreshed.status).toBe(200)
    expect((await refreshed.json() as { subscription: { cases: number } }).subscription.cases).toBe(3)

    const removed = await fetch(`${url}/subscriptions/sub-my-library`, { method: 'DELETE', headers: { origin: url } })
    expect(removed.status).toBe(200)
    const after = await fetch(`${url}/catalog`, { headers: { origin: url } })
    expect((await after.json() as { sources: { id: string }[] }).sources.map(source => source.id)).not.toContain('sub-my-library')
  })

  it('proxies subscription images through the validated absolute URL', async () => {
    const image = new Uint8Array(128).fill(7)
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('.json')) {
        return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '128' } })
    })
    const url = await start(upstream)
    await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Img', url: 'https://example.com/prompts.snapshot.json' }),
    })
    const response = await fetch(`${url}/image/sub-merged/c1`, { headers: { origin: url } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    expect(upstream).toHaveBeenCalledWith('https://cdn.example.com/a.jpg', expect.objectContaining({ redirect: 'error' }))
  })

  it('exports and imports subscription lists while skipping duplicates', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } }))
    const url = await start(upstream)
    await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'One', url: 'https://example.com/one.json', imageBaseUrl: 'https://img.example.com' }),
    })
    const exported = await fetch(`${url}/subscriptions/export`, { headers: { origin: url } })
    expect(exported.status).toBe(200)
    const exportBody = await exported.json() as { schemaVersion: number; subscriptions: Array<{ label: string; url: string; imageBaseUrl?: string }> }
    expect(exportBody.schemaVersion).toBe(1)
    expect(exportBody.subscriptions).toEqual([{ label: 'One', url: 'https://example.com/one.json', imageBaseUrl: 'https://img.example.com/' }])

    const imported = await fetch(`${url}/subscriptions/import`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ ...exportBody, subscriptions: [...exportBody.subscriptions, { label: 'Two', url: 'https://example.com/two.json' }] }),
    })
    expect(imported.status).toBe(200)
    const importBody = await imported.json() as { result: { created: Array<{ id: string }>; skipped: Array<{ url: string }>; failed: unknown[] } }
    expect(importBody.result.created).toHaveLength(1)
    expect(importBody.result.skipped.map(item => item.url)).toEqual(['https://example.com/one.json'])
    expect(importBody.result.failed).toHaveLength(0)
  })

  it('refreshes all subscriptions in one call and reports per-source failures', async () => {
    let badFails = false
    const upstream = vi.fn<typeof fetch>(async (input) => {
      const target = String(input)
      if (target.endsWith('bad.json') && badFails) return new Response('nope', { status: 500 })
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const url = await start(upstream)
    await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Good', url: 'https://example.com/good.json' }),
    })
    await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Bad', url: 'https://example.com/bad.json' }),
    })
    badFails = true
    const refreshed = await fetch(`${url}/subscriptions/refresh-all`, { method: 'POST', headers: { origin: url } })
    expect(refreshed.status).toBe(200)
    const body = await refreshed.json() as {
      results: Array<{ id: string; ok: boolean; error?: string; cases?: number }>
      subscriptions: Array<{ id: string; status: string }>
      catalog: { sources: Array<{ id: string }> }
    }
    const good = body.results.find(item => item.id === 'sub-good')
    const bad = body.results.find(item => item.id === 'sub-bad')
    expect(good).toMatchObject({ ok: true, cases: 2 })
    expect(bad?.ok).toBe(false)
    expect(bad?.error).toContain('HTTP 500')
    expect(body.catalog.sources.map(source => source.id)).toContain('sub-merged')
    expect(body.subscriptions.find(record => record.id === 'sub-bad')?.status).toBe('error')
  })

  it('prefetches a subscription source into the disk image cache', async () => {
    const image = new Uint8Array(128).fill(9)
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('.json')) {
        return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '128' } })
    })
    const url = await start(upstream)
    await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Cache', url: 'https://example.com/cache.json', imageBaseUrl: 'https://img.example.com' }),
    })
    const prefetched = await fetch(`${url}/subscriptions/sub-cache/prefetch`, { method: 'POST', headers: { origin: url } })
    expect(prefetched.status).toBe(200)
    const body = await prefetched.json() as { total: number; cached: number; failed: number }
    expect(body).toMatchObject({ total: 2, cached: 2, failed: 0 })
    await drainCacheWrites()
    const cacheDir = join(tmpHome!, '.dsh', 'cache', 'dsh-image-gen', 'inspiration')
    const files = readdirSync(cacheDir).filter(name => /^sub-cache_.*\.(jpg|png|webp)$/i.test(name))
    expect(files).toHaveLength(2)
  })

  it('drops stale cached images after a subscription refresh', async () => {
    const image = new Uint8Array(128).fill(5)
    let body = JSON.stringify(snapshot)
    const upstream = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('.json')) {
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '128' } })
    })
    const url = await start(upstream)
    await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Prune', url: 'https://example.com/prune.json', imageBaseUrl: 'https://img.example.com' }),
    })
    await fetch(`${url}/subscriptions/sub-prune/prefetch`, { method: 'POST', headers: { origin: url } })
    await drainCacheWrites()
    const cacheDir = join(tmpHome!, '.dsh', 'cache', 'dsh-image-gen', 'inspiration')
    expect(readdirSync(cacheDir).filter(name => name.startsWith('sub-prune_'))).toHaveLength(2)

    // change the snapshot so its version digest differs
    body = JSON.stringify({ ...snapshot, updatedAt: '2027-02-02T00:00:00Z', cases: [...snapshot.cases, { id: 'c3', title: 'New', image: 'https://cdn.example.com/c.jpg', prompt: 'new prompt', category: 'Art' }] })
    await fetch(`${url}/subscriptions/sub-prune/refresh`, { method: 'POST', headers: { origin: url } })
    expect(readdirSync(cacheDir).filter(name => name.startsWith('sub-prune_'))).toHaveLength(0)
  })

  it('rejects an invalid subscription URL and an empty case list', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ cases: [] }), { status: 200 }))
    const url = await start(upstream)
    const invalidUrl = await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Bad', url: 'ftp://example.com/x.json' }),
    })
    expect(invalidUrl.status).toBe(400)
    const empty = await fetch(`${url}/subscriptions`, {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Empty', url: 'https://example.com/x.json' }),
    })
    expect(empty.status).toBe(400)
  })
})

describe('subscription merge', () => {
  const sourceA = {
    id: 'sub-a',
    label: 'Source A',
    repository: 'https://example.com/a',
    version: 'v1',
    updatedAt: '2026-01-01T00:00:00Z',
    categories: ['Art'],
    styles: ['Watercolor'],
    scenes: ['Nature'],
    cases: [
      { id: 'c1', title: 'Wash', imageAlt: 'Wash', prompt: 'watercolor wash', category: 'Art', styles: ['Watercolor'], scenes: ['Nature'], featured: true, imagePath: 'https://cdn.example.com/a.jpg' },
      { id: 'c2', title: 'Ink', imageAlt: 'Ink', prompt: 'ink sketch', category: 'Art', styles: ['Ink'], scenes: [], featured: false, imagePath: 'https://cdn.example.com/b.jpg' },
    ],
  }

  const sourceB = {
    id: 'sub-b',
    label: 'Source B',
    repository: 'https://example.com/b',
    version: 'v2',
    updatedAt: '2026-01-02T00:00:00Z',
    categories: ['Design'],
    styles: ['Poster'],
    scenes: ['Print'],
    cases: [
      { id: 'c3', title: 'Poster', imageAlt: 'Poster', prompt: 'poster design', category: 'Design', styles: ['Poster'], scenes: ['Print'], featured: false, imagePath: 'https://cdn.example.com/c.jpg' },
      // Duplicate fingerprint of c1 (title + prompt + image), different id/category/styles
      { id: 'c1-dup', title: 'Wash', imageAlt: 'Wash dup', prompt: 'watercolor wash', category: 'Design', styles: ['Poster'], scenes: ['Print'], featured: false, imagePath: 'https://cdn.example.com/a.jpg' },
    ],
  }

  it('merges multiple sources and deduplicates by fingerprint', () => {
    const merged = mergeSubscriptionSources([sourceA, sourceB])
    expect(merged).toBeDefined()
    expect(merged!.id).toBe('sub-merged')
    expect(merged!.cases.map(item => item.id).sort()).toEqual(['c1', 'c2', 'c3'])
    expect(merged!.categories.sort()).toEqual(['Art', 'Design'])
    expect(merged!.styles.sort()).toEqual(['Ink', 'Poster', 'Watercolor'])
  })

  it('returns undefined for empty input', () => {
    expect(mergeSubscriptionSources([])).toBeUndefined()
  })

  it('keeps first occurrence when fingerprint matches across sources', () => {
    const merged = mergeSubscriptionSources([sourceA, sourceB])!
    const wash = merged.cases.find(item => item.title === 'Wash')
    expect(wash?.id).toBe('c1')
    expect(wash?.category).toBe('Art')
  })
})
