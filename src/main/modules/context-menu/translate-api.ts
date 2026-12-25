// 共享批量翻译核心引擎（零 Electron 运行时依赖，供旧内置页与方案 A1 零扩展真内核 CDP 翻译共用）
// 1. 优先走 Chrome 官方批量接口 translate_a/t?client=dict-chrome-ex（POST 1:1 JSON 精确映射）
// 2. 自动多节点兜底：translate.googleapis.com → clients5.google.com → translate_a/single?client=gtx
// 3. 跨百个窗口共享 8000 条全局 LRU 词典缓存，重复界面词条毫秒级命中

export type TranslateHttpFetcher = (url: string, init: RequestInit) => Promise<Response>

const FALLBACK_DELIM_RE = /\s*[⟪<«]{1,2}\s*CD\s*(\d+)\s*[⟫>»]{1,2}\s*/gi
const MAX_CACHE_ENTRIES = 8000
const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

/** 主进程跨窗口共享翻译缓存（key = `${targetLang}\0${src}`） */
const globalDictCache = new Map<string, string>()

function cacheGet(lang: string, src: string): string | undefined {
  return globalDictCache.get(`${lang}\0${src}`)
}

function cacheSet(lang: string, src: string, dst: string): void {
  if (globalDictCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = globalDictCache.keys().next().value
    if (firstKey !== undefined) globalDictCache.delete(firstKey)
  }
  globalDictCache.set(`${lang}\0${src}`, dst)
}

async function translateChunkViaChromeBatch(
  fetcher: TranslateHttpFetcher,
  host: string,
  items: string[],
  targetLang: string,
  out: Map<string, string>
): Promise<number> {
  const url = `https://${host}/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(targetLang)}`
  const body = new URLSearchParams()
  for (const item of items) {
    body.append('q', item)
  }

  const resp = await fetcher(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'User-Agent': CHROME_UA,
      Accept: 'application/json, text/plain, */*'
    },
    body: body.toString()
  })

  const rawText = await resp.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error(`${host} 返回非 JSON 内容`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${host} 返回数据结构异常`)
  }

  if (
    items.length === 1 &&
    parsed.length >= 1 &&
    typeof parsed[0] === 'string' &&
    (parsed.length === 1 ||
      (parsed.length === 2 && typeof parsed[1] === 'string' && parsed[1].length <= 12))
  ) {
    const translated = parsed[0].trim()
    if (translated) {
      out.set(items[0], translated)
      cacheSet(targetLang, items[0], translated)
      return 1
    }
    return 0
  }

  let matched = 0
  for (let i = 0; i < items.length && i < parsed.length; i += 1) {
    const entry = parsed[i]
    let translated = ''
    if (typeof entry === 'string') {
      translated = entry.trim()
    } else if (Array.isArray(entry) && typeof entry[0] === 'string') {
      translated = entry[0].trim()
    }
    if (translated) {
      out.set(items[i], translated)
      cacheSet(targetLang, items[i], translated)
      matched += 1
    }
  }
  if (matched === 0 && items.length > 0) {
    throw new Error(`${host} 未返回有效译文`)
  }
  return matched
}

async function translateChunkViaGtxFallback(
  fetcher: TranslateHttpFetcher,
  items: string[],
  targetLang: string,
  out: Map<string, string>
): Promise<number> {
  const payload = items.map((s, idx) => `⟪CD${idx}⟫ ${s}`).join('\n')
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(payload)}`
  const resp = await fetcher(url, {
    method: 'GET',
    headers: { 'User-Agent': CHROME_UA }
  })

  const rawText = await resp.text()
  let data: unknown
  try {
    data = JSON.parse(rawText)
  } catch {
    throw new Error('gtx 接口返回验证拦截页')
  }
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('gtx 返回结构无效')
  }

  const fullText = (data[0] as unknown[])
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
    .join('')

  const matches = [...fullText.matchAll(FALLBACK_DELIM_RE)]
  if (matches.length === 0) {
    if (items.length === 1 && fullText.trim()) {
      const val = fullText.trim()
      out.set(items[0], val)
      cacheSet(targetLang, items[0], val)
      return 1
    }
    throw new Error('gtx 分隔符匹配失败')
  }

  let matched = 0
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]
    const idx = Number(m[1])
    const start = (m.index ?? 0) + m[0].length
    const end =
      i + 1 < matches.length ? (matches[i + 1].index ?? fullText.length) : fullText.length
    const translated = fullText.slice(start, end).trim()
    if (Number.isInteger(idx) && idx >= 0 && idx < items.length && translated) {
      out.set(items[idx], translated)
      cacheSet(targetLang, items[idx], translated)
      matched += 1
    }
  }
  return matched
}

export async function fetchTranslateBatchWithFetcher(
  fetcher: TranslateHttpFetcher,
  texts: string[],
  targetLang = 'zh-CN'
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (texts.length === 0) return result

  const uniqueTexts = [...new Set(texts)]
  const missing: string[] = []
  for (const t of uniqueTexts) {
    const hit = cacheGet(targetLang, t)
    if (hit !== undefined) {
      result.set(t, hit)
    } else {
      missing.push(t)
    }
  }
  if (missing.length === 0) return result

  const chunks: string[][] = []
  let current: string[] = []
  let currentLen = 0
  for (const t of missing) {
    const pieceLen = t.length + 12
    if (current.length > 0 && (currentLen + pieceLen > 2200 || current.length >= 24)) {
      chunks.push(current)
      current = []
      currentLen = 0
    }
    current.push(t)
    currentLen += pieceLen
  }
  if (current.length > 0) chunks.push(current)

  let succeededChunks = 0
  let lastError = ''

  const translateChunk = async (items: string[]): Promise<void> => {
    const providers: Array<() => Promise<number>> = [
      () =>
        translateChunkViaChromeBatch(fetcher, 'translate.googleapis.com', items, targetLang, result),
      () => translateChunkViaChromeBatch(fetcher, 'clients5.google.com', items, targetLang, result),
      () => translateChunkViaGtxFallback(fetcher, items, targetLang, result)
    ]

    let errMsg = ''
    for (const run of providers) {
      try {
        const count = await run()
        if (count > 0) {
          succeededChunks += 1
          return
        }
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err)
      }
    }
    lastError = errMsg || '翻译服务无响应'
    console.warn('[clouddock:translate] 分片翻译全部节点失败:', lastError)
  }

  const queue = [...chunks]
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift()
      if (next) {
        await translateChunk(next)
      }
    }
  })
  await Promise.all(workers)

  if (chunks.length > 0 && succeededChunks === 0 && result.size === 0) {
    throw new Error(lastError || '翻译服务不可达，请检查网络或代理')
  }
  return result
}
