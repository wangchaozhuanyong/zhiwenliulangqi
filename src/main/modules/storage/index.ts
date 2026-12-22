// 模块 0：统一本地持久化底座（原子 JSON 落盘 + 串行写队列 + safeStorage 加密抽象）
// 独立落盘至 userData/clouddock-db.json，与上游 sessions.json 物理隔离、互不污染。

import { app, safeStorage } from 'electron'
import { chmod, copyFile, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicWriteJson } from '../../fs-utils'
import {
  DEFAULT_CLOUDDOCK_SETTINGS,
  DEFAULT_COLLECTOR_CONFIG,
  DEFAULT_EXCHANGE_RATES_SNAPSHOT,
  DEFAULT_QUICK_LINKS,
  DEFAULT_USD_EXCHANGE_RATES,
  type AccountMeta,
  type BillingHistoryEntry,
  type BillingSnapshot,
  type CloudDockSettings,
  type CollectorConfig,
  type ExchangeRatesSnapshot,
  type ProxyRecord,
  type QuickLinkItem,
  type SavedAddressRecord,
  type TwoFaRecord,
  type VtApiCredentialRecord,
  type VtSaCredentialRecord
} from '../../../shared/modules'

export const CLOUDDOCK_DB_VERSION = 1

export interface StoredProxyRecord extends ProxyRecord {
  passwordEnc: string
}

export interface StoredTwoFaRecord extends TwoFaRecord {
  secretEnc: string
}

export interface CloudDockDbSchema {
  version: number
  settings: CloudDockSettings
  accountMeta: Record<string, AccountMeta>
  proxies: StoredProxyRecord[]
  billingLatest: Record<string, BillingSnapshot>
  billingHistory: BillingHistoryEntry[]
  exchangeRates: ExchangeRatesSnapshot
  collectorConfig: CollectorConfig
  /** 各账号最近一次 Vertex API Key 非敏感交付元数据（严禁存储密钥明文） */
  vtApiRecords: Record<string, VtApiCredentialRecord>
  /** 各账号已下载的 Vertex 服务账号 JSON 非敏感元数据（支持同一账号多项目多份 JSON，严禁存储私钥正文） */
  vtSaRecords: Record<string, VtSaCredentialRecord[]>
  /** 2FA 验证器条目（密钥统一经 safeStorage 加密存盘） */
  twoFaEntries: StoredTwoFaRecord[]
  /** 常用地址收藏库 */
  savedAddresses: SavedAddressRecord[]
}

function normalizeExchangeRates(raw: Partial<ExchangeRatesSnapshot> | undefined): ExchangeRatesSnapshot {
  const rates: Record<string, number> = { ...DEFAULT_USD_EXCHANGE_RATES }
  if (raw?.rates && typeof raw.rates === 'object') {
    for (const [k, v] of Object.entries(raw.rates)) {
      const code = k.trim().toUpperCase()
      if (!code || code.length > 6) continue
      const num = Number(v)
      if (Number.isFinite(num) && num > 0 && num < 10_000_000) {
        rates[code] = num
      }
    }
  }
  rates.USD = 1
  return {
    base: 'USD',
    rates,
    updatedAt: typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
    source: raw?.source === 'online' || raw?.source === 'manual' ? raw.source : 'default'
  }
}

function createEmptyDb(): CloudDockDbSchema {
  return {
    version: CLOUDDOCK_DB_VERSION,
    settings: { ...DEFAULT_CLOUDDOCK_SETTINGS },
    accountMeta: {},
    proxies: [],
    billingLatest: {},
    billingHistory: [],
    exchangeRates: normalizeExchangeRates(DEFAULT_EXCHANGE_RATES_SNAPSHOT),
    collectorConfig: { ...DEFAULT_COLLECTOR_CONFIG },
    vtApiRecords: {},
    vtSaRecords: {},
    twoFaEntries: [],
    savedAddresses: []
  }
}

function getDbPath(): string {
  return join(app.getPath('userData'), 'clouddock-db.json')
}

function getBackupPath(): string {
  return `${getDbPath()}.bak`
}

async function tightenFilePermission(filePath: string): Promise<void> {
  if (process.platform === 'win32') return
  await chmod(filePath, 0o600).catch(() => undefined)
}

function parseRawDbContent(content: string): CloudDockDbSchema | null {
  const parsed = JSON.parse(content) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Partial<CloudDockDbSchema>
  return {
    version: typeof rec.version === 'number' ? rec.version : CLOUDDOCK_DB_VERSION,
    settings: normalizeSettings(rec.settings),
    accountMeta: rec.accountMeta && typeof rec.accountMeta === 'object' ? rec.accountMeta : {},
    proxies: Array.isArray(rec.proxies) ? rec.proxies : [],
    billingLatest:
      rec.billingLatest && typeof rec.billingLatest === 'object' ? rec.billingLatest : {},
    billingHistory: Array.isArray(rec.billingHistory) ? rec.billingHistory : [],
    exchangeRates: normalizeExchangeRates(rec.exchangeRates),
    collectorConfig: {
      ...DEFAULT_COLLECTOR_CONFIG,
      ...(rec.collectorConfig && typeof rec.collectorConfig === 'object'
        ? rec.collectorConfig
        : {})
    },
    vtApiRecords:
      rec.vtApiRecords && typeof rec.vtApiRecords === 'object'
        ? (rec.vtApiRecords as Record<string, VtApiCredentialRecord>)
        : {},
    vtSaRecords:
      rec.vtSaRecords && typeof rec.vtSaRecords === 'object'
        ? (rec.vtSaRecords as Record<string, VtSaCredentialRecord[]>)
        : {},
    twoFaEntries: Array.isArray(rec.twoFaEntries) ? (rec.twoFaEntries as StoredTwoFaRecord[]) : [],
    savedAddresses: Array.isArray(rec.savedAddresses)
      ? (rec.savedAddresses as SavedAddressRecord[])
      : []
  }
}

export function encryptSecret(plain: string): string {
  if (!plain) return ''
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return `enc:${safeStorage.encryptString(plain).toString('base64')}`
    }
  } catch (error) {
    console.warn('[clouddock:storage] safeStorage 加密失败，回退 base64 存储:', error)
  }
  return `b64:${Buffer.from(plain, 'utf8').toString('base64')}`
}

export function decryptSecret(encoded: string): string {
  if (!encoded) return ''
  try {
    if (encoded.startsWith('enc:') && safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(encoded.slice(4), 'base64'))
    }
    if (encoded.startsWith('b64:')) {
      return Buffer.from(encoded.slice(4), 'base64').toString('utf8')
    }
  } catch (error) {
    console.warn('[clouddock:storage] 密钥解密失败:', error)
  }
  return ''
}

export function generateFingerprintSeed(): string {
  return randomBytes(6).toString('hex')
}

export interface CloudDockStorage {
  load(): Promise<CloudDockDbSchema>
  getCached(): CloudDockDbSchema
  mutate<T>(fn: (db: CloudDockDbSchema) => T | Promise<T>): Promise<T>
}

export function normalizeQuickLinks(raw: unknown): QuickLinkItem[] {
  if (!Array.isArray(raw)) return DEFAULT_QUICK_LINKS.map((item) => ({ ...item }))
  const out: QuickLinkItem[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Partial<QuickLinkItem>
    const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 28) : ''
    let url = typeof rec.url === 'string' ? rec.url.trim().slice(0, 500) : ''
    if (!label || !url) continue
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim().slice(0, 48)
        : `ql-${out.length + 1}-${Date.now().toString(36)}`
    if (seen.has(id)) continue
    seen.add(id)
    const icon = typeof rec.icon === 'string' && rec.icon.trim() ? rec.icon.trim().slice(0, 4) : '🔗'
    out.push({ id, label, url, icon })
    if (out.length >= 40) break
  }
  return out
}

function normalizeSettings(raw: Partial<CloudDockSettings> | undefined): CloudDockSettings {
  const base = { ...DEFAULT_CLOUDDOCK_SETTINGS }
  if (!raw || typeof raw !== 'object') return base
  if (typeof raw.appName === 'string' && raw.appName.trim().length > 0) {
    base.appName = raw.appName.trim().slice(0, 40)
  }
  if (typeof raw.defaultMaxBindings === 'number' && Number.isFinite(raw.defaultMaxBindings)) {
    base.defaultMaxBindings = Math.max(1, Math.min(1000, Math.round(raw.defaultMaxBindings)))
  }
  if (typeof raw.lruMaxActive === 'number' && Number.isFinite(raw.lruMaxActive)) {
    base.lruMaxActive = Math.max(2, Math.min(12, Math.round(raw.lruMaxActive)))
  }
  if (typeof raw.autoOpenDualTabs === 'boolean') base.autoOpenDualTabs = raw.autoOpenDualTabs
  if (typeof raw.killSwitchEnabled === 'boolean') base.killSwitchEnabled = raw.killSwitchEnabled
  if (typeof raw.blockWebRtcLeak === 'boolean') base.blockWebRtcLeak = raw.blockWebRtcLeak
  if (typeof raw.autoGeoSync === 'boolean') base.autoGeoSync = raw.autoGeoSync
  if (
    raw.browserLanguage === 'zh-CN' ||
    raw.browserLanguage === 'auto_proxy' ||
    raw.browserLanguage === 'en-US'
  ) {
    base.browserLanguage = raw.browserLanguage
  }
  if (typeof raw.externalKernelPath === 'string') {
    base.externalKernelPath = raw.externalKernelPath.trim().slice(0, 400)
  }
  if (Array.isArray(raw.autoTranslateHosts)) {
    base.autoTranslateHosts = [
      ...new Set(
        raw.autoTranslateHosts
          .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
          .map((h) => h.trim().toLowerCase())
      )
    ].slice(0, 200)
  }
  base.quickLinks =
    raw.quickLinks !== undefined
      ? normalizeQuickLinks(raw.quickLinks)
      : DEFAULT_QUICK_LINKS.map((item) => ({ ...item }))
  return base
}

export function createCloudDockStorage(): CloudDockStorage {
  let cache: CloudDockDbSchema | null = null
  let writeChain: Promise<void> = Promise.resolve()

  async function tryRecoverFromBackup(): Promise<CloudDockDbSchema | null> {
    try {
      const content = await readFile(getBackupPath(), 'utf8')
      const recovered = parseRawDbContent(content)
      if (recovered) {
        console.warn('[clouddock:storage] 已从 clouddock-db.json.bak 自动恢复本地数据库')
        return recovered
      }
    } catch {
      // 无可用备份时忽略
    }
    return null
  }

  async function readFromDisk(): Promise<CloudDockDbSchema> {
    const dbPath = getDbPath()
    try {
      const content = await readFile(dbPath, 'utf8')
      const parsed = parseRawDbContent(content)
      if (!parsed) {
        throw new Error('数据库根节点不是合法 JSON 对象')
      }
      // 首次读取即收敛既有文件权限（0o600，仅当前用户可读）
      await tightenFilePermission(dbPath)
      return parsed
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (code === 'ENOENT') {
        const recovered = await tryRecoverFromBackup()
        return recovered ?? createEmptyDb()
      }
      // 损坏隔离：保留坏文件为 .corrupt-<时间戳>，绝不直接用空库覆盖丢失历史数据
      const corruptPath = `${dbPath}.corrupt-${Date.now()}`
      try {
        await rename(dbPath, corruptPath)
        await tightenFilePermission(corruptPath)
        console.warn(
          `[clouddock:storage] 读取 clouddock-db.json 失败，已隔离损坏原件至 ${corruptPath}:`,
          error
        )
      } catch (quarantineErr) {
        console.warn('[clouddock:storage] 隔离损坏 clouddock-db.json 失败:', quarantineErr)
      }
      const recovered = await tryRecoverFromBackup()
      if (recovered) return recovered
      return createEmptyDb()
    }
  }

  async function load(): Promise<CloudDockDbSchema> {
    if (!cache) {
      cache = await readFromDisk()
    }
    return cache
  }

  function getCached(): CloudDockDbSchema {
    return cache ?? createEmptyDb()
  }

  function mutate<T>(fn: (db: CloudDockDbSchema) => T | Promise<T>): Promise<T> {
    let result!: T
    const next = writeChain.then(async () => {
      const db = await load()
      result = await fn(db)
      db.settings = normalizeSettings(db.settings)
      db.exchangeRates = normalizeExchangeRates(db.exchangeRates)
      db.version = CLOUDDOCK_DB_VERSION
      const dbPath = getDbPath()
      const backupPath = getBackupPath()
      // 写入前将上一份正常落盘文件滚动备份为 .bak（权限同锁 0o600）
      await copyFile(dbPath, backupPath)
        .then(() => tightenFilePermission(backupPath))
        .catch(() => undefined)
      await atomicWriteJson(dbPath, db, 0o600)
      await tightenFilePermission(dbPath)
    })
    writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next.then(() => result)
  }

  return { load, getCached, mutate }
}
