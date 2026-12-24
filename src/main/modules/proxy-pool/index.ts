// 模块 3：智能代理池核心服务
// 负责代理池 CRUD、多格式批量解析导入、单 IP 最大绑定窗口数校验、自动负载均衡匹配、手动占用聚合与测活探针。

import { BrowserWindow, ipcMain } from 'electron'
import { randomBytes } from 'node:crypto'
import {
  CLOUDDOCK_CHANNELS,
  PROXY_POOL_CHANNELS,
  getDefaultTimezoneForCountry,
  type AutoMatchProxiesPayload,
  type AutoMatchProxiesResult,
  type BatchImportProxiesPayload,
  type BatchImportProxiesResult,
  type BindProxyPayload,
  type BindProxyResult,
  type ProxyHealthStatus,
  type ProxyPoolItem,
  type ProxyPoolProtocol,
  type ProxyProbeResult,
  type RotateSessionIpResult,
  type UpdateProxyPayload
} from '../../../shared/modules'
import { loadSnapshot } from '../../store'
import { assertMainWindowSender } from '../ipc-guard'
import {
  decryptSecret,
  encryptSecret,
  generateFingerprintSeed,
  type CloudDockStorage,
  type StoredProxyRecord
} from '../storage'
import {
  probeUpstreamProxy,
  type ProxyBridgeService,
  type UpstreamProxyCredentials
} from '../proxy-bridge'

interface ParsedProxyLine {
  protocol: ProxyPoolProtocol
  host: string
  port: number
  username: string
  password: string
  country?: string
  sessionTag?: string
  name?: string
}

/** 检测一行文本是否是代理商提取 API 链接（含路径或查询参数的 http(s) URL） */
export function isProxyExtractApiUrl(raw: string): boolean {
  const cleaned = raw.trim().replace(/[。，,;]+$/, '')
  if (!/^https?:\/\//i.test(cleaned)) return false
  try {
    const u = new URL(cleaned)
    // 真正的代理配置如 http://user:pass@host:port 没有 query 且 pathname 仅为 '/'
    if (u.username || u.password) return false
    return u.search.length > 0 || (u.pathname.length > 1 && !/^\d+$/.test(u.pathname.slice(1)))
  } catch {
    return false
  }
}

/** 从用户名中自动提取国家代码与粘性会话 ID（适配 ipdeep / BrightData / Oxylabs / Smartproxy 等网关格式） */
function extractHintsFromUsername(username: string): { country?: string; sessionTag?: string } {
  if (!username) return {}
  const countryMatch = /(?:^|[-_])(?:country|cc|geo|region)[-_]([a-z]{2})(?:[-_]|$)/i.exec(username)
  const sessMatch = /(?:^|[-_])(?:session|sess|sid|sessid|sessionid)[-_]([a-z0-9]{3,24})(?:[-_]|$)/i.exec(
    username
  )
  return {
    country: countryMatch ? countryMatch[1].toUpperCase() : undefined,
    sessionTag: sessMatch ? sessMatch[1] : undefined
  }
}

/** 对粘性会话型代理用户名随机轮换 session ID（保持原风格：纯数字维持同位数字，混合字符维持字母数字） */
function rotateStickySessionUsername(
  username: string
): { nextUsername: string; oldTag: string; newTag: string } | null {
  if (!username) return null
  const re = /(^|[-_])(session|sess|sid|sessid|sessionid)([-_])([a-z0-9]{3,24})(?=$|[-_])/i
  const match = re.exec(username)
  if (!match) return null
  const oldTag = match[4]
  const isDigitsOnly = /^\d+$/.test(oldTag)
  const targetLen = Math.max(6, Math.min(12, oldTag.length))

  const makeTag = (): string => {
    if (isDigitsOnly) {
      let out = ''
      while (out.length < targetLen) {
        const bytes = randomBytes(targetLen)
        for (const b of bytes) {
          if (out.length >= targetLen) break
          const digit = out.length === 0 ? (b % 9) + 1 : b % 10
          out += String(digit)
        }
      }
      return out
    }
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
    let out = ''
    const bytes = randomBytes(targetLen)
    for (const b of bytes) {
      out += alphabet[b % alphabet.length]
    }
    return out
  }

  let newTag = makeTag()
  for (let i = 0; i < 6 && newTag.toLowerCase() === oldTag.toLowerCase(); i += 1) {
    newTag = makeTag()
  }

  const start = match.index + match[1].length + match[2].length + match[3].length
  const end = start + oldTag.length
  const nextUsername = `${username.slice(0, start)}${newTag}${username.slice(end)}`
  return { nextUsername, oldTag, newTag }
}

/** 兼容多种代理商导出格式：
 * 1. socks5://user:pass@host:port
 * 2. http://user:pass@host:port
 * 3. host:port:user:pass（完整支持 ipdeep 粘性动态住宅格式）
 * 4. host:port@user:pass
 * 5. host:port
 */
export function parseProxyLine(
  raw: string,
  defaultProtocol: ProxyPoolProtocol
): ParsedProxyLine | null {
  // 自动清理末尾误粘贴的中文/英文标点
  const line = raw.trim().replace(/[。，,;\s]+$/, '')
  if (!line || line.startsWith('#')) return null
  if (isProxyExtractApiUrl(line)) return null

  let protocol: ProxyPoolProtocol = defaultProtocol
  let body = line
  const schemeMatch = /^(socks5h?|https?):\/\//i.exec(body)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    protocol = scheme.startsWith('socks5') ? 'socks5' : scheme === 'https' ? 'https' : 'http'
    body = body.slice(schemeMatch[0].length)
  }

  // 去掉尾部路径/注释
  body = body.split(/[/?#]/)[0].trim()

  // 格式 A: user:pass@host:port 或 host:port@user:pass
  if (body.includes('@')) {
    const atIdx = body.lastIndexOf('@')
    const left = body.slice(0, atIdx)
    const right = body.slice(atIdx + 1)
    const leftParts = left.split(':')
    const rightParts = right.split(':')

    // 判断哪边是 host:port（端口应为纯数字 1-65535）
    const rightPort = Number(rightParts[rightParts.length - 1])
    if (rightParts.length >= 2 && Number.isInteger(rightPort) && rightPort >= 1 && rightPort <= 65535) {
      const host = rightParts.slice(0, -1).join(':')
      const username = decodeURIComponent(leftParts[0] || '')
      const password = decodeURIComponent(leftParts.slice(1).join(':') || '')
      const hints = extractHintsFromUsername(username)
      return { protocol, host, port: rightPort, username, password, ...hints }
    }
    const leftPort = Number(leftParts[leftParts.length - 1])
    if (leftParts.length >= 2 && Number.isInteger(leftPort) && leftPort >= 1 && leftPort <= 65535) {
      const host = leftParts.slice(0, -1).join(':')
      const username = decodeURIComponent(rightParts[0] || '')
      const password = decodeURIComponent(rightParts.slice(1).join(':') || '')
      const hints = extractHintsFromUsername(username)
      return { protocol, host, port: leftPort, username, password, ...hints }
    }
    return null
  }

  // 格式 B: host:port:user:pass 或 host:port
  const parts = body.split(':')
  if (parts.length >= 2) {
    const host = parts[0].trim()
    const port = Number(parts[1])
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
    const username = parts[2] ? parts[2].trim() : ''
    const password = parts.length > 3 ? parts.slice(3).join(':').trim() : ''
    const hints = extractHintsFromUsername(username)
    return { protocol, host, port, username, password, ...hints }
  }
  return null
}

/** 解析代理商提取 API 返回体（支持纯文本换行/空白分隔、JSON 字符串数组或对象数组） */
export function extractProxyLinesFromApiBody(bodyText: string): string[] {
  const trimmed = bodyText.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const json = JSON.parse(trimmed) as unknown
      const collected: string[] = []
      const walk = (node: unknown): void => {
        if (typeof node === 'string') {
          for (const part of node.split(/[\r\n]+/)) {
            if (part.trim()) collected.push(part.trim())
          }
          return
        }
        if (Array.isArray(node)) {
          for (const item of node) walk(item)
          return
        }
        if (node && typeof node === 'object') {
          const rec = node as Record<string, unknown>
          // 常见结构：{ ip/host, port, user/username, pass/password }
          const host = rec.host ?? rec.ip ?? rec.server
          const port = rec.port
          if (typeof host === 'string' && (typeof port === 'number' || typeof port === 'string')) {
            const user = rec.username ?? rec.user ?? ''
            const pass = rec.password ?? rec.pass ?? rec.pwd ?? ''
            const line = user
              ? `${host}:${port}:${String(user)}:${String(pass)}`
              : `${host}:${port}`
            collected.push(line)
            return
          }
          for (const val of Object.values(rec)) walk(val)
        }
      }
      walk(json)
      if (collected.length > 0) return collected
    } catch {
      // 非合法 JSON，退回按行切分
    }
  }
  return trimmed
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function toPublicItem(record: StoredProxyRecord, boundSessionIds: string[]): ProxyPoolItem {
  const clone: Partial<StoredProxyRecord> = { ...record }
  delete clone.passwordEnc
  return {
    ...(clone as Omit<StoredProxyRecord, 'passwordEnc'>),
    boundSessionIds,
    boundCount: boundSessionIds.length
  }
}

export interface ProxyPoolModule {
  list(): Promise<ProxyPoolItem[]>
  refreshAndBroadcast(): Promise<void>
  batchImport(payload: BatchImportProxiesPayload): Promise<BatchImportProxiesResult>
  update(payload: UpdateProxyPayload): Promise<ProxyPoolItem>
  remove(proxyId: string): Promise<void>
  batchRemove(proxyIds: string[]): Promise<number>
  bindSession(payload: BindProxyPayload): Promise<BindProxyResult>
  autoMatch(payload?: AutoMatchProxiesPayload): Promise<AutoMatchProxiesResult>
  testOne(proxyId: string): Promise<ProxyProbeResult>
  testAll(): Promise<ProxyProbeResult[]>
  rotateSessionIp(sessionId: string): Promise<RotateSessionIpResult>
  simulateStatus(proxyId: string, status: ProxyHealthStatus): Promise<ProxyPoolItem>
  resolveSessionUpstream(sessionId: string): {
    proxy: UpstreamProxyCredentials | null
    killSwitchEnabled: boolean
  }
  registerIpc(): void
}

export function createProxyPoolModule(deps: {
  storage: CloudDockStorage
  getBridge: () => ProxyBridgeService | null
  getMainWindow: () => BrowserWindow | null
}): ProxyPoolModule {
  async function getValidSessionIds(): Promise<Set<string>> {
    const snap = await loadSnapshot()
    return new Set(snap.sessions.map((s) => s.id))
  }

  async function buildList(): Promise<ProxyPoolItem[]> {
    const db = await deps.storage.load()
    const validIds = await getValidSessionIds()
    const boundByProxy = new Map<string, string[]>()

    for (const [sessionId, meta] of Object.entries(db.accountMeta)) {
      if (!validIds.has(sessionId) || !meta.proxyId) continue
      const arr = boundByProxy.get(meta.proxyId)
      if (arr) arr.push(sessionId)
      else boundByProxy.set(meta.proxyId, [sessionId])
    }

    return db.proxies.map((p) => toPublicItem(p, boundByProxy.get(p.id) ?? []))
  }

  async function broadcastPoolAndMeta(): Promise<void> {
    const win = deps.getMainWindow()
    if (!win || win.isDestroyed()) return
    const items = await buildList()
    const db = deps.storage.getCached()
    win.webContents.send(PROXY_POOL_CHANNELS.changed, items)
    win.webContents.send(CLOUDDOCK_CHANNELS.accountsMetaChanged, { ...db.accountMeta })
  }

  function resolveSessionUpstream(sessionId: string): {
    proxy: UpstreamProxyCredentials | null
    killSwitchEnabled: boolean
  } {
    const db = deps.storage.getCached()
    const meta = db.accountMeta[sessionId]
    // 支持按单窗口豁免硬熔断：当该窗口开启 allowDirectBypass 且未绑定代理（或代理不可用）时允许直连，不影响其余窗口熔断保护
    const killSwitchEnabled = Boolean(db.settings.killSwitchEnabled && !meta?.allowDirectBypass)
    if (!meta?.proxyId) {
      return { proxy: null, killSwitchEnabled }
    }
    const found = db.proxies.find((p) => p.id === meta.proxyId)
    if (!found) {
      return { proxy: null, killSwitchEnabled }
    }
    return {
      killSwitchEnabled,
      proxy: {
        id: found.id,
        protocol: found.protocol,
        host: found.host,
        port: found.port,
        username: found.username,
        password: decryptSecret(found.passwordEnc),
        enabled: found.enabled,
        status: found.status
      }
    }
  }

  async function list(): Promise<ProxyPoolItem[]> {
    return buildList()
  }

  async function batchImport(
    payload: BatchImportProxiesPayload
  ): Promise<BatchImportProxiesResult> {
    // 支持混粘：同一行若有中文句号分隔的提取 API 链接（如 xxx。https://api...）也能自动拆分识别
    const rawTokens = (payload.rawText || '')
      .replace(/。+\s*(https?:\/\/)/gi, '\n$1')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'))

    const defaultMax = Math.max(
      1,
      Math.min(
        1000,
        Math.round(payload.maxBindings || deps.storage.getCached().settings.defaultMaxBindings || 3)
      )
    )
    const fallbackCountry = (payload.country || '').trim().toUpperCase().slice(0, 12) || 'US'
    const typeLabel =
      payload.type === 'static_residential'
        ? '静态住宅'
        : payload.type === 'isp_residential'
          ? '机房住宅'
          : payload.type === 'mobile'
            ? '移动代理'
            : '动态住宅'

    const candidateEntries: Array<{ line: string; sourceApiUrl: string }> = []
    const apiErrors: string[] = []
    let fetchedFromApiCount = 0

    for (const token of rawTokens) {
      if (isProxyExtractApiUrl(token)) {
        const apiUrl = token.replace(/[。，,;]+$/, '')
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 15_000)
          const resp = await fetch(apiUrl, { signal: controller.signal })
          clearTimeout(timer)
          if (!resp.ok) {
            apiErrors.push(`提取链接返回 HTTP ${resp.status}`)
            continue
          }
          const text = await resp.text()
          const extracted = extractProxyLinesFromApiBody(text)
          fetchedFromApiCount += extracted.length
          for (const line of extracted) {
            candidateEntries.push({ line, sourceApiUrl: apiUrl })
          }
        } catch (err) {
          apiErrors.push(
            `拉取提取链接失败：${err instanceof Error ? err.message : String(err)}`
          )
        }
      } else {
        candidateEntries.push({ line: token, sourceApiUrl: '' })
      }
    }

    const importedIds: string[] = []
    let skippedLines = 0
    let duplicateCount = 0

    await deps.storage.mutate((db) => {
      const now = Date.now()
      let counter = db.proxies.length
      const dedupeSet = new Set(
        db.proxies.map((p) => `${p.protocol}://${p.username}@${p.host}:${p.port}`.toLowerCase())
      )

      for (const entry of candidateEntries) {
        const parsed = parseProxyLine(entry.line, payload.defaultProtocol)
        if (!parsed) {
          skippedLines += 1
          continue
        }
        const dedupeKey =
          `${parsed.protocol}://${parsed.username}@${parsed.host}:${parsed.port}`.toLowerCase()
        if (dedupeSet.has(dedupeKey)) {
          duplicateCount += 1
          continue
        }
        dedupeSet.add(dedupeKey)
        counter += 1

        const itemCountry = parsed.country || fallbackCountry
        const defaultTz = getDefaultTimezoneForCountry(itemCountry)

        const autoName = parsed.sessionTag
          ? `${itemCountry}-${typeLabel} · S${parsed.sessionTag}`
          : `${itemCountry}-${typeLabel} #${String(counter).padStart(2, '0')}`

        const id = `px-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
        const rec: StoredProxyRecord = {
          id,
          name: parsed.name || autoName,
          type: payload.type,
          protocol: parsed.protocol,
          host: parsed.host,
          port: parsed.port,
          username: parsed.username,
          passwordEnc: encryptSecret(parsed.password),
          hasPassword: parsed.password.length > 0,
          country: itemCountry,
          region: '',
          timezone: defaultTz,
          maxBindings: defaultMax,
          refreshApiUrl: entry.sourceApiUrl,
          status: 'unchecked',
          exitIp: '',
          latencyMs: 0,
          lastCheckedAt: null,
          enabled: true,
          createdAt: now
        }
        db.proxies.push(rec)
        importedIds.push(id)
      }
    })

    await broadcastPoolAndMeta()

    if (payload.autoTest && importedIds.length > 0) {
      void (async () => {
        const queue = [...importedIds]
        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
          while (queue.length > 0) {
            const nextId = queue.shift()
            if (nextId) await testOne(nextId).catch(() => undefined)
          }
        })
        await Promise.all(workers)
      })()
    }

    return {
      importedCount: importedIds.length,
      skippedLines,
      duplicateCount,
      fetchedFromApiCount,
      apiErrors: apiErrors.length > 0 ? apiErrors : undefined,
      importedIds
    }
  }

  async function update(payload: UpdateProxyPayload): Promise<ProxyPoolItem> {
    let affectedSessionIds: string[] = []
    await deps.storage.mutate((db) => {
      const target = db.proxies.find((p) => p.id === payload.id)
      if (!target) throw new Error('代理不存在')
      if (typeof payload.name === 'string' && payload.name.trim()) {
        target.name = payload.name.trim().slice(0, 60)
      }
      if (payload.type) target.type = payload.type
      if (payload.protocol) target.protocol = payload.protocol
      if (typeof payload.host === 'string' && payload.host.trim()) target.host = payload.host.trim()
      if (typeof payload.port === 'number' && payload.port >= 1 && payload.port <= 65535) {
        target.port = Math.round(payload.port)
      }
      if (typeof payload.username === 'string') target.username = payload.username
      if (typeof payload.password === 'string') {
        target.passwordEnc = encryptSecret(payload.password)
        target.hasPassword = payload.password.length > 0
      }
      if (typeof payload.country === 'string' && payload.country.trim()) {
        const nextCountry = payload.country.trim().toUpperCase().slice(0, 12)
        target.country = nextCountry
        target.timezone = getDefaultTimezoneForCountry(nextCountry)
      }
      if (typeof payload.region === 'string') target.region = payload.region.trim().slice(0, 60)
      if (typeof payload.maxBindings === 'number' && Number.isFinite(payload.maxBindings)) {
        target.maxBindings = Math.max(1, Math.min(1000, Math.round(payload.maxBindings)))
      }
      if (typeof payload.refreshApiUrl === 'string') {
        target.refreshApiUrl = payload.refreshApiUrl.trim().slice(0, 300)
      }
      if (typeof payload.enabled === 'boolean') target.enabled = payload.enabled
      if (typeof payload.manualOnly === 'boolean') target.manualOnly = payload.manualOnly

      affectedSessionIds = Object.values(db.accountMeta)
        .filter((m) => m.proxyId === payload.id)
        .map((m) => m.sessionId)
    })

    if (affectedSessionIds.length > 0) {
      await deps.getBridge()?.refreshSessions(affectedSessionIds)
    }
    await broadcastPoolAndMeta()
    const items = await buildList()
    const hit = items.find((i) => i.id === payload.id)
    if (!hit) throw new Error('代理不存在')
    return hit
  }

  async function remove(proxyId: string): Promise<void> {
    await batchRemove([proxyId])
  }

  /** 原子批量删除代理（如一键清理 300 条离线代理仅写盘一次、广播一次，零卡顿） */
  async function batchRemove(proxyIds: string[]): Promise<number> {
    const idSet = new Set((proxyIds || []).filter(Boolean))
    if (idSet.size === 0) return 0
    let removedCount = 0
    const affectedSessionIds: string[] = []
    await deps.storage.mutate((db) => {
      const before = db.proxies.length
      db.proxies = db.proxies.filter((p) => !idSet.has(p.id))
      removedCount = before - db.proxies.length
      for (const meta of Object.values(db.accountMeta)) {
        if (meta.proxyId && idSet.has(meta.proxyId)) {
          meta.proxyId = null
          meta.updatedAt = Date.now()
          affectedSessionIds.push(meta.sessionId)
        }
      }
    })
    if (affectedSessionIds.length > 0) {
      await deps.getBridge()?.refreshSessions(affectedSessionIds)
    }
    await broadcastPoolAndMeta()
    return removedCount
  }

  async function bindSession(payload: BindProxyPayload): Promise<BindProxyResult> {
    const validIds = await getValidSessionIds()
    if (!validIds.has(payload.sessionId)) {
      return { ok: false, sessionId: payload.sessionId, proxyId: null, error: '目标窗口不存在' }
    }

    let overbound = false
    let errorMsg: string | undefined

    await deps.storage.mutate((db) => {
      if (payload.proxyId !== null) {
        const target = db.proxies.find((p) => p.id === payload.proxyId)
        if (!target) {
          errorMsg = '所选代理不存在'
          return
        }
        if (!target.enabled) {
          errorMsg = '该代理已被禁用，请先启用或选择其他代理'
          return
        }
        const currentBound = Object.values(db.accountMeta).filter(
          (m) => validIds.has(m.sessionId) && m.proxyId === target.id && m.sessionId !== payload.sessionId
        ).length
        if (currentBound >= target.maxBindings && !payload.forceOverbind) {
          errorMsg = `该代理已达绑定上限（${currentBound}/${target.maxBindings}），如需超绑请勾选强制超绑`
          return
        }
        if (currentBound >= target.maxBindings) {
          overbound = true
        }
      }

      const now = Date.now()
      const existing = db.accountMeta[payload.sessionId]
      if (existing) {
        existing.proxyId = payload.proxyId
        // 一旦为窗口显式绑定了真实代理 IP，自动收回单窗口直连豁免，确保代理掉线时立刻恢复硬熔断保护
        if (payload.proxyId !== null) {
          existing.allowDirectBypass = false
        }
        existing.updatedAt = now
      } else {
        db.accountMeta[payload.sessionId] = {
          sessionId: payload.sessionId,
          email: '',
          preferredCountry: 'US',
          pinned: false,
          proxyId: payload.proxyId,
          allowDirectBypass: false,
          fingerprintSeed: generateFingerprintSeed(),
          accountStatus: 'active',
          createdAt: now,
          updatedAt: now
        }
      }
    })

    if (errorMsg) {
      return { ok: false, sessionId: payload.sessionId, proxyId: payload.proxyId, error: errorMsg }
    }

    const applied = await deps.getBridge()?.refreshSessions([payload.sessionId])
    await broadcastPoolAndMeta()
    if (
      !applied?.has(payload.sessionId) ||
      deps.storage.getCached().accountMeta[payload.sessionId]?.proxyId !== payload.proxyId
    ) {
      return {
        ok: false,
        sessionId: payload.sessionId,
        proxyId: payload.proxyId,
        error: '窗口代理路由未生效，请重试应用代理'
      }
    }
    return { ok: true, sessionId: payload.sessionId, proxyId: payload.proxyId, overbound }
  }

  async function autoMatch(payload?: AutoMatchProxiesPayload): Promise<AutoMatchProxiesResult> {
    const snap = await loadSnapshot()
    const validIds = new Set(snap.sessions.map((s) => s.id))
    const onlyUnboundOrOffline = payload?.onlyUnboundOrOffline ?? true
    const targetSessionIds = (payload?.sessionIds ?? snap.sessions.map((s) => s.id)).filter((id) =>
      validIds.has(id)
    )

    const assignments: Array<{ sessionId: string; proxyId: string; proxyName: string }> = []
    let skippedCount = 0
    let skippedManualOnlyCount = 0
    let skippedDirectBypassCount = 0
    let insufficientCount = 0

    await deps.storage.mutate((db) => {
      // 实时统计每条代理的当前有效占用数
      const counts = new Map<string, number>()
      for (const p of db.proxies) counts.set(p.id, 0)
      for (const m of Object.values(db.accountMeta)) {
        if (validIds.has(m.sessionId) && m.proxyId && counts.has(m.proxyId)) {
          counts.set(m.proxyId, (counts.get(m.proxyId) ?? 0) + 1)
        }
      }
      const proxyById = new Map(db.proxies.map((p) => [p.id, p]))

      for (const sessionId of targetSessionIds) {
        const now = Date.now()
        let meta = db.accountMeta[sessionId]
        if (!meta) {
          meta = {
            sessionId,
            email: '',
            preferredCountry: 'US',
            pinned: false,
            proxyId: null,
            fingerprintSeed: generateFingerprintSeed(),
            accountStatus: 'active',
            createdAt: now,
            updatedAt: now
          }
          db.accountMeta[sessionId] = meta
        }

        // 批量一键自动匹配时，严格跳过两类账号：① 显式标记为「本窗口直连（免熔断）」；② 锁定为「仅手动指定 IP」
        if (!payload?.sessionIds && meta.allowDirectBypass) {
          skippedCount += 1
          skippedDirectBypassCount += 1
          continue
        }
        if (!payload?.sessionIds && meta.manualProxyOnly) {
          skippedCount += 1
          skippedManualOnlyCount += 1
          continue
        }

        const currentPx = meta.proxyId ? proxyById.get(meta.proxyId) : undefined
        const needsMatch =
          !onlyUnboundOrOffline ||
          !currentPx ||
          !currentPx.enabled ||
          currentPx.status === 'offline'

        if (!needsMatch) {
          skippedCount += 1
          continue
        }

        // 挑选候选代理：启用 + 非离线 + 非专用锁（manualOnly 代理仅允许手动绑定）+ 未满上限
        const candidates = db.proxies
          .filter((p) => {
            if (!p.enabled || p.status === 'offline' || p.manualOnly) return false
            if (p.id === meta.proxyId) return false
            return (counts.get(p.id) ?? 0) < p.maxBindings
          })
          .sort((a, b) => {
            const pref = meta.preferredCountry
            const aGeo = pref && a.country === pref ? 0 : 1
            const bGeo = pref && b.country === pref ? 0 : 1
            if (aGeo !== bGeo) return aGeo - bGeo
            const aCnt = counts.get(a.id) ?? 0
            const bCnt = counts.get(b.id) ?? 0
            if (aCnt !== bCnt) return aCnt - bCnt
            const aOnline = a.status === 'online' ? 0 : 1
            const bOnline = b.status === 'online' ? 0 : 1
            if (aOnline !== bOnline) return aOnline - bOnline
            return (a.latencyMs || 9999) - (b.latencyMs || 9999)
          })

        const chosen = candidates[0]
        if (!chosen) {
          insufficientCount += 1
          continue
        }

        // 释放旧代理计数，累加新代理计数
        if (meta.proxyId && counts.has(meta.proxyId)) {
          counts.set(meta.proxyId, Math.max(0, (counts.get(meta.proxyId) ?? 1) - 1))
        }
        meta.proxyId = chosen.id
        meta.allowDirectBypass = false
        meta.updatedAt = now
        counts.set(chosen.id, (counts.get(chosen.id) ?? 0) + 1)
        assignments.push({ sessionId, proxyId: chosen.id, proxyName: chosen.name })
      }
    })

    if (assignments.length === 0) {
      return {
        assignedCount: 0,
        skippedCount,
        skippedManualOnlyCount,
        skippedDirectBypassCount,
        insufficientCount,
        assignments
      }
    }

    const applied = await deps.getBridge()?.refreshSessions(assignments.map((a) => a.sessionId))
    await broadcastPoolAndMeta()
    const currentMeta = deps.storage.getCached().accountMeta
    const verified = assignments.filter(
      ({ sessionId, proxyId }) =>
        applied?.has(sessionId) && currentMeta[sessionId]?.proxyId === proxyId
    )
    return {
      assignedCount: verified.length,
      skippedCount,
      skippedManualOnlyCount,
      skippedDirectBypassCount,
      insufficientCount,
      assignments: verified
    }
  }

  async function testOne(proxyId: string): Promise<ProxyProbeResult> {
    const db = await deps.storage.load()
    const target = db.proxies.find((p) => p.id === proxyId)
    if (!target) {
      return {
        proxyId,
        status: 'offline',
        latencyMs: 0,
        exitIp: '',
        country: '',
        region: '',
        timezone: '',
        error: '代理不存在'
      }
    }

    const baseCreds: UpstreamProxyCredentials = {
      id: target.id,
      protocol: target.protocol,
      host: target.host,
      port: target.port,
      username: target.username,
      password: decryptSecret(target.passwordEnc),
      enabled: target.enabled,
      status: target.status
    }

    let finalProtocol = target.protocol
    let outcome = await probeUpstreamProxy(baseCreds)

    // 智能协议自纠偏：若 SOCKS5 返回非标准协议（实际是 HTTP 端口）或 HTTP 握手无状态行（实际是 SOCKS5），自动尝试切换协议
    if (!outcome.ok && outcome.error) {
      const shouldTryHttp =
        target.protocol === 'socks5' && outcome.error.includes('非标准 SOCKS5')
      const shouldTrySocks5 =
        target.protocol === 'http' &&
        (outcome.error.includes('无有效状态行') || outcome.error.includes('提前断开'))
      if (shouldTryHttp || shouldTrySocks5) {
        const altProtocol: ProxyPoolProtocol = shouldTryHttp ? 'http' : 'socks5'
        const altOutcome = await probeUpstreamProxy({ ...baseCreds, protocol: altProtocol })
        if (altOutcome.ok) {
          outcome = altOutcome
          finalProtocol = altProtocol
        }
      }
    }

    let affectedSessionIds: string[] = []
    await deps.storage.mutate((cur) => {
      const p = cur.proxies.find((x) => x.id === proxyId)
      if (!p) return
      p.protocol = finalProtocol
      p.status = outcome.ok ? 'online' : 'offline'
      p.latencyMs = outcome.latencyMs
      p.lastCheckedAt = Date.now()
      p.lastError = outcome.ok ? '' : outcome.error || '测活失败'
      if (outcome.ok) {
        if (outcome.exitIp) p.exitIp = outcome.exitIp
        if (outcome.country) p.country = outcome.country
        if (outcome.region) p.region = outcome.region
        if (outcome.timezone) p.timezone = outcome.timezone
      }
      affectedSessionIds = Object.values(cur.accountMeta)
        .filter((m) => m.proxyId === proxyId)
        .map((m) => m.sessionId)
    })

    if (affectedSessionIds.length > 0) {
      await deps.getBridge()?.refreshSessions(affectedSessionIds)
    }
    await broadcastPoolAndMeta()

    return {
      proxyId,
      status: outcome.ok ? 'online' : 'offline',
      latencyMs: outcome.latencyMs,
      exitIp: outcome.exitIp,
      country: outcome.country,
      region: outcome.region,
      timezone: outcome.timezone,
      error: outcome.error
    }
  }

  async function probeWithFallback(creds: UpstreamProxyCredentials): Promise<{
    outcome: Awaited<ReturnType<typeof probeUpstreamProxy>>
    protocol: ProxyPoolProtocol
  }> {
    let finalProtocol = creds.protocol
    let outcome = await probeUpstreamProxy(creds)

    // 智能协议自纠偏：若 SOCKS5 返回非标准协议（实际是 HTTP 端口）或 HTTP 握手无状态行（实际是 SOCKS5），自动尝试切换协议
    if (!outcome.ok && outcome.error) {
      const shouldTryHttp =
        creds.protocol === 'socks5' && outcome.error.includes('非标准 SOCKS5')
      const shouldTrySocks5 =
        creds.protocol === 'http' &&
        (outcome.error.includes('无有效状态行') || outcome.error.includes('提前断开'))
      if (shouldTryHttp || shouldTrySocks5) {
        const altProtocol: ProxyPoolProtocol = shouldTryHttp ? 'http' : 'socks5'
        const altOutcome = await probeUpstreamProxy({ ...creds, protocol: altProtocol })
        if (altOutcome.ok) {
          outcome = altOutcome
          finalProtocol = altProtocol
        }
      }
    }

    return { outcome, protocol: finalProtocol }
  }

  async function rotateSessionIp(sessionId: string): Promise<RotateSessionIpResult> {
    const validIds = await getValidSessionIds()
    if (!validIds.has(sessionId)) {
      return { ok: false, sessionId, error: '目标窗口不存在' }
    }

    const db = await deps.storage.load()
    const meta = db.accountMeta[sessionId]
    const currentProxy = meta?.proxyId ? db.proxies.find((p) => p.id === meta.proxyId) : undefined
    const oldExitIp = currentProxy?.exitIp || ''

    const countOtherBindings = (proxyId: string): number =>
      Object.values(db.accountMeta).filter(
        (m) => validIds.has(m.sessionId) && m.proxyId === proxyId && m.sessionId !== sessionId
      ).length

    const typeLabelOf = (kind: StoredProxyRecord['type']): string =>
      kind === 'static_residential'
        ? '静态住宅'
        : kind === 'isp_residential'
          ? '机房住宅'
          : kind === 'mobile'
            ? '移动代理'
            : '动态住宅'

    // 策略 1：粘性会话型动态代理（如 ipdeep -session-XXXX）——先探活新 session，再原子提交（若多窗口共用则克隆独立条目不牵连其他号）
    if (currentProxy && currentProxy.enabled && rotateStickySessionUsername(currentProxy.username)) {
      const password = decryptSecret(currentProxy.passwordEnc)
      let best: {
        nextUsername: string
        oldTag: string
        newTag: string
        protocol: ProxyPoolProtocol
        outcome: Awaited<ReturnType<typeof probeUpstreamProxy>>
      } | null = null
      let lastError = ''

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const rotated = rotateStickySessionUsername(currentProxy.username)
        if (!rotated) break
        const { outcome, protocol } = await probeWithFallback({
          id: currentProxy.id,
          protocol: currentProxy.protocol,
          host: currentProxy.host,
          port: currentProxy.port,
          username: rotated.nextUsername,
          password,
          enabled: true,
          status: 'online'
        })
        if (outcome.ok) {
          best = { ...rotated, protocol, outcome }
          if (!oldExitIp || outcome.exitIp !== oldExitIp) break
        } else {
          lastError = outcome.error || '新会话探活失败'
        }
      }

      if (!best) {
        return {
          ok: false,
          sessionId,
          oldExitIp,
          error: `刷新动态会话失败（已保留原可用 IP）：${lastError || '网关响应超时'}`
        }
      }

      const otherCount = countOtherBindings(currentProxy.id)
      const now = Date.now()
      let finalProxyId = currentProxy.id
      let finalProxyName = currentProxy.name
      const nextCountry = best.outcome.country || currentProxy.country || 'US'
      const nextTz = best.outcome.timezone || getDefaultTimezoneForCountry(nextCountry)

      await deps.storage.mutate((cur) => {
        const liveProxy = cur.proxies.find((p) => p.id === currentProxy.id)
        if (!liveProxy) return
        if (otherCount === 0) {
          liveProxy.username = best.nextUsername
          liveProxy.protocol = best.protocol
          liveProxy.status = 'online'
          liveProxy.latencyMs = best.outcome.latencyMs
          liveProxy.lastCheckedAt = now
          liveProxy.lastError = ''
          if (best.outcome.exitIp) liveProxy.exitIp = best.outcome.exitIp
          liveProxy.country = nextCountry
          if (best.outcome.region) liveProxy.region = best.outcome.region
          liveProxy.timezone = nextTz
          if (liveProxy.name.includes(`S${best.oldTag}`)) {
            liveProxy.name = liveProxy.name.replace(`S${best.oldTag}`, `S${best.newTag}`)
          }
          finalProxyId = liveProxy.id
          finalProxyName = liveProxy.name
        } else {
          const clonedId = `px-${now.toString(36)}-${randomBytes(3).toString('hex')}`
          const clonedName = `${nextCountry}-${typeLabelOf(liveProxy.type)} · S${best.newTag}`
          cur.proxies.push({
            ...liveProxy,
            id: clonedId,
            name: clonedName,
            protocol: best.protocol,
            username: best.nextUsername,
            country: nextCountry,
            region: best.outcome.region || '',
            timezone: nextTz,
            status: 'online',
            exitIp: best.outcome.exitIp || '',
            latencyMs: best.outcome.latencyMs,
            lastCheckedAt: now,
            lastError: '',
            createdAt: now
          })
          finalProxyId = clonedId
          finalProxyName = clonedName
        }

        const targetMeta = cur.accountMeta[sessionId]
        if (targetMeta) {
          targetMeta.proxyId = finalProxyId
          targetMeta.allowDirectBypass = false
          targetMeta.updatedAt = now
        } else {
          cur.accountMeta[sessionId] = {
            sessionId,
            email: '',
            preferredCountry: nextCountry,
            pinned: false,
            proxyId: finalProxyId,
            allowDirectBypass: false,
            fingerprintSeed: generateFingerprintSeed(),
            accountStatus: 'active',
            createdAt: now,
            updatedAt: now
          }
        }
      })

      await deps.getBridge()?.refreshSessions([sessionId])
      await broadcastPoolAndMeta()
      return {
        ok: true,
        sessionId,
        mode: 'session_rotated',
        proxyId: finalProxyId,
        proxyName: finalProxyName,
        oldExitIp,
        newExitIp: best.outcome.exitIp,
        country: nextCountry,
        latencyMs: best.outcome.latencyMs,
        clonedForIsolation: otherCount > 0
      }
    }

    // 策略 2：通过代理商提取 API 链接（refreshApiUrl）拉取全新 IP，探活成功后再原子落盘
    if (currentProxy && currentProxy.refreshApiUrl && isProxyExtractApiUrl(currentProxy.refreshApiUrl)) {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 15_000)
        const resp = await fetch(currentProxy.refreshApiUrl, { signal: controller.signal })
        clearTimeout(timer)
        if (!resp.ok) {
          return {
            ok: false,
            sessionId,
            oldExitIp,
            error: `提取新 IP 失败：代理商接口返回 HTTP ${resp.status}`
          }
        }
        const extractedLines = extractProxyLinesFromApiBody(await resp.text())
        const parsedList = extractedLines
          .map((line) => parseProxyLine(line, currentProxy.protocol))
          .filter((x): x is ParsedProxyLine => Boolean(x))

        const currentKey =
          `${currentProxy.protocol}://${currentProxy.username}@${currentProxy.host}:${currentProxy.port}`.toLowerCase()
        const picked =
          parsedList.find(
            (p) => `${p.protocol}://${p.username}@${p.host}:${p.port}`.toLowerCase() !== currentKey
          ) ?? parsedList[0]

        if (!picked) {
          return {
            ok: false,
            sessionId,
            oldExitIp,
            error: '提取接口未返回有效代理行，请检查代理商提取链接配额或白名单'
          }
        }

        const { outcome, protocol } = await probeWithFallback({
          id: currentProxy.id,
          protocol: picked.protocol,
          host: picked.host,
          port: picked.port,
          username: picked.username,
          password: picked.password,
          enabled: true,
          status: 'online'
        })
        if (!outcome.ok) {
          return {
            ok: false,
            sessionId,
            oldExitIp,
            error: `提取的新 IP 探活失败（已保留原代理）：${outcome.error || '无法连通'}`
          }
        }

        const otherCount = countOtherBindings(currentProxy.id)
        const now = Date.now()
        const nextCountry = outcome.country || picked.country || currentProxy.country || 'US'
        const nextTz = outcome.timezone || getDefaultTimezoneForCountry(nextCountry)
        let finalProxyId = currentProxy.id
        let finalProxyName = currentProxy.name

        await deps.storage.mutate((cur) => {
          const liveProxy = cur.proxies.find((p) => p.id === currentProxy.id)
          if (!liveProxy) return
          if (otherCount === 0) {
            liveProxy.protocol = protocol
            liveProxy.host = picked.host
            liveProxy.port = picked.port
            liveProxy.username = picked.username
            liveProxy.passwordEnc = encryptSecret(picked.password)
            liveProxy.hasPassword = picked.password.length > 0
            liveProxy.country = nextCountry
            if (outcome.region) liveProxy.region = outcome.region
            liveProxy.timezone = nextTz
            liveProxy.status = 'online'
            liveProxy.exitIp = outcome.exitIp || ''
            liveProxy.latencyMs = outcome.latencyMs
            liveProxy.lastCheckedAt = now
            liveProxy.lastError = ''
            finalProxyId = liveProxy.id
            finalProxyName = liveProxy.name
          } else {
            const newId = `px-${now.toString(36)}-${randomBytes(3).toString('hex')}`
            const newName = picked.sessionTag
              ? `${nextCountry}-${typeLabelOf(liveProxy.type)} · S${picked.sessionTag}`
              : `${nextCountry}-${typeLabelOf(liveProxy.type)} · 新提取`
            cur.proxies.push({
              ...liveProxy,
              id: newId,
              name: newName,
              protocol,
              host: picked.host,
              port: picked.port,
              username: picked.username,
              passwordEnc: encryptSecret(picked.password),
              hasPassword: picked.password.length > 0,
              country: nextCountry,
              region: outcome.region || '',
              timezone: nextTz,
              status: 'online',
              exitIp: outcome.exitIp || '',
              latencyMs: outcome.latencyMs,
              lastCheckedAt: now,
              lastError: '',
              createdAt: now
            })
            finalProxyId = newId
            finalProxyName = newName
          }

          const targetMeta = cur.accountMeta[sessionId]
          if (targetMeta) {
            targetMeta.proxyId = finalProxyId
            targetMeta.allowDirectBypass = false
            targetMeta.updatedAt = now
          } else {
            cur.accountMeta[sessionId] = {
              sessionId,
              email: '',
              preferredCountry: nextCountry,
              pinned: false,
              proxyId: finalProxyId,
              allowDirectBypass: false,
              fingerprintSeed: generateFingerprintSeed(),
              accountStatus: 'active',
              createdAt: now,
              updatedAt: now
            }
          }
        })

        await deps.getBridge()?.refreshSessions([sessionId])
        await broadcastPoolAndMeta()
        return {
          ok: true,
          sessionId,
          mode: 'api_extracted',
          proxyId: finalProxyId,
          proxyName: finalProxyName,
          oldExitIp,
          newExitIp: outcome.exitIp,
          country: nextCountry,
          latencyMs: outcome.latencyMs,
          clonedForIsolation: otherCount > 0
        }
      } catch (err) {
        return {
          ok: false,
          sessionId,
          oldExitIp,
          error: `调用提取接口失败：${err instanceof Error ? err.message : String(err)}`
        }
      }
    }

    // 策略 3：从智能代理池切换到另一条健康空位代理（优先同国家、在线、最少占用、低延迟；切换前先探活前 3 候选防止切到死 IP）
    const preferredCountry = (currentProxy?.country || meta?.preferredCountry || '').toUpperCase()
    const boundCounts = new Map<string, number>()
    for (const p of db.proxies) boundCounts.set(p.id, 0)
    for (const m of Object.values(db.accountMeta)) {
      if (validIds.has(m.sessionId) && m.proxyId && boundCounts.has(m.proxyId)) {
        boundCounts.set(m.proxyId, (boundCounts.get(m.proxyId) ?? 0) + 1)
      }
    }

    const candidates = db.proxies
      .filter((p) => {
        if (!p.enabled || p.status === 'offline' || p.manualOnly) return false
        if (currentProxy && p.id === currentProxy.id) return false
        return (boundCounts.get(p.id) ?? 0) < p.maxBindings
      })
      .sort((a, b) => {
        const aGeo = preferredCountry && a.country.toUpperCase() === preferredCountry ? 0 : 1
        const bGeo = preferredCountry && b.country.toUpperCase() === preferredCountry ? 0 : 1
        if (aGeo !== bGeo) return aGeo - bGeo
        const aOnline = a.status === 'online' ? 0 : 1
        const bOnline = b.status === 'online' ? 0 : 1
        if (aOnline !== bOnline) return aOnline - bOnline
        const aCnt = boundCounts.get(a.id) ?? 0
        const bCnt = boundCounts.get(b.id) ?? 0
        if (aCnt !== bCnt) return aCnt - bCnt
        return (a.latencyMs || 9999) - (b.latencyMs || 9999)
      })

    for (const cand of candidates.slice(0, 3)) {
      const probeRes = await testOne(cand.id)
      if (probeRes.status !== 'online') continue
      const bindRes = await bindSession({ sessionId, proxyId: cand.id })
      if (!bindRes.ok) continue
      return {
        ok: true,
        sessionId,
        mode: 'pool_switched',
        proxyId: cand.id,
        proxyName: cand.name,
        oldExitIp,
        newExitIp: probeRes.exitIp,
        country: probeRes.country || cand.country,
        latencyMs: probeRes.latencyMs
      }
    }

    // 策略 4：池内无其他空位但当前是动态住宅/移动轮换网关（无 session 参数）→ 强制刷新连接池并重新测活获取新出口 IP
    if (
      currentProxy &&
      currentProxy.enabled &&
      (currentProxy.type === 'dynamic_residential' || currentProxy.type === 'mobile')
    ) {
      await deps.getBridge()?.refreshSessions([sessionId])
      const probeRes = await testOne(currentProxy.id)
      if (probeRes.status === 'online') {
        return {
          ok: true,
          sessionId,
          mode: 'dynamic_reprobed',
          proxyId: currentProxy.id,
          proxyName: currentProxy.name,
          oldExitIp,
          newExitIp: probeRes.exitIp,
          country: probeRes.country || currentProxy.country,
          latencyMs: probeRes.latencyMs
        }
      }
      return {
        ok: false,
        sessionId,
        oldExitIp,
        error: `刷新动态代理失败：${probeRes.error || '网关无法连通'}`
      }
    }

    return {
      ok: false,
      sessionId,
      oldExitIp,
      error:
        '当前代理不支持自动换 session，且代理池暂无其他可用在线空位；请先在「代理池」导入新 IP 或粘贴代理商提取链接。'
    }
  }

  async function testAll(): Promise<ProxyProbeResult[]> {
    const db = await deps.storage.load()
    const ids = db.proxies.map((p) => p.id)
    const results: ProxyProbeResult[] = []
    const queue = [...ids]
    const workers = Array.from({ length: Math.min(10, queue.length) }, async () => {
      while (queue.length > 0) {
        const nextId = queue.shift()
        if (nextId) results.push(await testOne(nextId))
      }
    })
    await Promise.all(workers)
    return results
  }

  async function simulateStatus(
    proxyId: string,
    status: ProxyHealthStatus
  ): Promise<ProxyPoolItem> {
    let affectedSessionIds: string[] = []
    await deps.storage.mutate((db) => {
      const p = db.proxies.find((x) => x.id === proxyId)
      if (!p) throw new Error('代理不存在')
      p.status = status
      p.latencyMs = status === 'online' ? p.latencyMs || 120 : 0
      p.lastCheckedAt = Date.now()
      affectedSessionIds = Object.values(db.accountMeta)
        .filter((m) => m.proxyId === proxyId)
        .map((m) => m.sessionId)
    })
    if (affectedSessionIds.length > 0) {
      await deps.getBridge()?.refreshSessions(affectedSessionIds)
    }
    await broadcastPoolAndMeta()
    const items = await buildList()
    const hit = items.find((i) => i.id === proxyId)
    if (!hit) throw new Error('代理不存在')
    return hit
  }

  function registerIpc(): void {
    ipcMain.handle(PROXY_POOL_CHANNELS.list, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return list()
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.batchImport, (e, p: BatchImportProxiesPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return batchImport(p)
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.update, (e, p: UpdateProxyPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return update(p)
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.delete, (e, proxyId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return remove(proxyId)
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.batchDelete, (e, proxyIds: string[]) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return batchRemove(proxyIds)
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.bindSession, (e, p: BindProxyPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return bindSession(p)
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.autoMatch, (e, p?: AutoMatchProxiesPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return autoMatch(p)
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.testOne, (e, proxyId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return testOne(proxyId)
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.testAll, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return testAll()
    })
    ipcMain.handle(PROXY_POOL_CHANNELS.rotateSessionIp, (e, sessionId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return rotateSessionIp(sessionId)
    })
    ipcMain.handle(
      PROXY_POOL_CHANNELS.simulateStatus,
      (e, payload: { proxyId: string; status: ProxyHealthStatus }) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return simulateStatus(payload.proxyId, payload.status)
      }
    )
  }

  return {
    list,
    refreshAndBroadcast: broadcastPoolAndMeta,
    batchImport,
    update,
    remove,
    batchRemove,
    bindSession,
    autoMatch,
    testOne,
    testAll,
    rotateSessionIp,
    simulateStatus,
    resolveSessionUpstream,
    registerIpc
  }
}
