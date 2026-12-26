// 模块 0：统一本地持久化底座（原子 JSON 落盘 + 串行写队列 + safeStorage 加密抽象）
// 独立落盘至 userData/clouddock-db.json，与上游 sessions.json 物理隔离、互不污染。

import { app, safeStorage } from 'electron'
import { chmod, copyFile, readFile, rename } from 'node:fs/promises'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { atomicWriteJson } from '../../fs-utils'
import {
  DEFAULT_CLOUDDOCK_SETTINGS,
  DEFAULT_COLLECTOR_CONFIG,
  DEFAULT_EXCHANGE_RATES_SNAPSHOT,
  DEFAULT_QUICK_LINKS,
  DEFAULT_TELEGRAM_NOTIFY_CONFIG,
  DEFAULT_USD_EXCHANGE_RATES,
  normalizeStartupUrls,
  type AccountMeta,
  type BillingHistoryEntry,
  type BillingSnapshot,
  type CloudDockSettings,
  type CollectorConfig,
  type ExchangeRatesSnapshot,
  type ProxyRecord,
  type QuickLinkItem,
  type SavedAddressRecord,
  type TelegramChatTarget,
  type TelegramDeliveryLogEntry,
  type TelegramNotifyConfig,
  type TwoFaRecord,
  type VtApiCredentialRecord,
  type VtSaCredentialRecord
} from '../../../shared/modules'

export const CLOUDDOCK_DB_VERSION = 2

export interface StoredProxyRecord extends ProxyRecord {
  passwordEnc: string
}

export interface StoredTwoFaRecord extends TwoFaRecord {
  secretEnc: string
}

export interface TelegramAlertCooldownEntry {
  lastAlertAt: number
  lastDebtUsd: number
}

export interface StoredTelegramConfig
  extends Omit<TelegramNotifyConfig, 'hasBotToken' | 'botTokenPreview'> {
  botTokenEnc: string
  customProxyUrlEnc?: string
  cooldownState: Record<string, TelegramAlertCooldownEntry>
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
  /** Telegram 自动通知与群告警配置（Bot Token 经 safeStorage 加密存盘） */
  telegramConfig: StoredTelegramConfig
  /** Telegram 最近推送记录（仅留脱敏摘要，最多 50 条） */
  telegramLogs: TelegramDeliveryLogEntry[]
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

function createDefaultStoredTelegramConfig(): StoredTelegramConfig {
  return {
    enabled: DEFAULT_TELEGRAM_NOTIFY_CONFIG.enabled,
    botTokenEnc: '',
    proxyMode: DEFAULT_TELEGRAM_NOTIFY_CONFIG.proxyMode,
    customProxyUrl: DEFAULT_TELEGRAM_NOTIFY_CONFIG.customProxyUrl,
    customProxyUrlEnc: '',
    poolProxyId: DEFAULT_TELEGRAM_NOTIFY_CONFIG.poolProxyId,
    apiRoot: DEFAULT_TELEGRAM_NOTIFY_CONFIG.apiRoot,
    targets: [],
    notifyOnScheduledRun: DEFAULT_TELEGRAM_NOTIFY_CONFIG.notifyOnScheduledRun,
    notifyOnManualBatchRun: DEFAULT_TELEGRAM_NOTIFY_CONFIG.notifyOnManualBatchRun,
    notifyDebtOnSingleRead: DEFAULT_TELEGRAM_NOTIFY_CONFIG.notifyDebtOnSingleRead,
    includeTrialCredits: DEFAULT_TELEGRAM_NOTIFY_CONFIG.includeTrialCredits,
    gcpDebtAlertEnabled: DEFAULT_TELEGRAM_NOTIFY_CONFIG.gcpDebtAlertEnabled,
    gcpDebtThresholdUsd: DEFAULT_TELEGRAM_NOTIFY_CONFIG.gcpDebtThresholdUsd,
    aisDebtAlertEnabled: DEFAULT_TELEGRAM_NOTIFY_CONFIG.aisDebtAlertEnabled,
    aisDebtThresholdUsd: DEFAULT_TELEGRAM_NOTIFY_CONFIG.aisDebtThresholdUsd,
    anomalyAlertEnabled: DEFAULT_TELEGRAM_NOTIFY_CONFIG.anomalyAlertEnabled,
    trialAlertEnabled: DEFAULT_TELEGRAM_NOTIFY_CONFIG.trialAlertEnabled,
    trialAlertMinUsd: DEFAULT_TELEGRAM_NOTIFY_CONFIG.trialAlertMinUsd,
    trialAlertMaxDays: DEFAULT_TELEGRAM_NOTIFY_CONFIG.trialAlertMaxDays,
    alertCooldownMinutes: DEFAULT_TELEGRAM_NOTIFY_CONFIG.alertCooldownMinutes,
    cooldownState: {}
  }
}

function normalizeTelegramTargets(raw: unknown): TelegramChatTarget[] {
  if (!Array.isArray(raw)) return []
  const out: TelegramChatTarget[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const t = item as Partial<TelegramChatTarget>
    const chatId = typeof t.chatId === 'string' ? t.chatId.trim().slice(0, 64) : ''
    if (!chatId) continue
    const id =
      typeof t.id === 'string' && t.id.trim()
        ? t.id.trim().slice(0, 48)
        : `tg-${out.length + 1}-${Date.now().toString(36)}`
    if (seen.has(id)) continue
    seen.add(id)
    const threadId =
      typeof t.threadId === 'number' && Number.isInteger(t.threadId) && t.threadId > 0
        ? t.threadId
        : null
    out.push({
      id,
      name: typeof t.name === 'string' && t.name.trim() ? t.name.trim().slice(0, 40) : chatId,
      chatId,
      threadId,
      enabled: typeof t.enabled === 'boolean' ? t.enabled : true,
      receiveSummary: typeof t.receiveSummary === 'boolean' ? t.receiveSummary : true,
      receiveDebtAlert: typeof t.receiveDebtAlert === 'boolean' ? t.receiveDebtAlert : true,
      receiveAnomalyAlert:
        typeof t.receiveAnomalyAlert === 'boolean' ? t.receiveAnomalyAlert : true,
      cardDisplayMode: t.cardDisplayMode === 'last4' ? 'last4' : 'raw'
    })
    if (out.length >= 30) break
  }
  return out
}

export function normalizeStoredTelegramConfig(
  raw: Partial<StoredTelegramConfig> | undefined
): StoredTelegramConfig {
  const base = createDefaultStoredTelegramConfig()
  if (!raw || typeof raw !== 'object') return base
  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled
  if (typeof raw.botTokenEnc === 'string') base.botTokenEnc = raw.botTokenEnc
  if (
    raw.proxyMode === 'system' ||
    raw.proxyMode === 'custom_proxy' ||
    raw.proxyMode === 'pool_proxy' ||
    raw.proxyMode === 'custom_api_root'
  ) {
    base.proxyMode = raw.proxyMode
  }
  if (typeof raw.customProxyUrlEnc === 'string' && raw.customProxyUrlEnc) {
    const dec = decryptSecret(raw.customProxyUrlEnc).trim().slice(0, 300)
    if (dec) {
      base.customProxyUrl = dec
      base.customProxyUrlEnc = raw.customProxyUrlEnc.startsWith('enc:') ? '' : raw.customProxyUrlEnc
    } else if (raw.customProxyUrlEnc.startsWith('enc:')) {
      // 若用户临时拒绝旧版钥匙串授权，保留原 enc: 密文防丢失
      base.customProxyUrlEnc = raw.customProxyUrlEnc
    }
  } else if (typeof raw.customProxyUrl === 'string') {
    base.customProxyUrl = raw.customProxyUrl.trim().slice(0, 300)
  }
  base.poolProxyId =
    typeof raw.poolProxyId === 'string' && raw.poolProxyId.trim()
      ? raw.poolProxyId.trim().slice(0, 64)
      : 'auto'
  if (typeof raw.apiRoot === 'string') {
    base.apiRoot = raw.apiRoot.trim().replace(/\/+$/, '').slice(0, 300)
  }
  base.targets = normalizeTelegramTargets(raw.targets)
  if (typeof raw.notifyOnScheduledRun === 'boolean') {
    base.notifyOnScheduledRun = raw.notifyOnScheduledRun
  }
  if (typeof raw.notifyOnManualBatchRun === 'boolean') {
    base.notifyOnManualBatchRun = raw.notifyOnManualBatchRun
  }
  if (typeof raw.notifyDebtOnSingleRead === 'boolean') {
    base.notifyDebtOnSingleRead = raw.notifyDebtOnSingleRead
  }
  if (typeof raw.includeTrialCredits === 'boolean') {
    base.includeTrialCredits = raw.includeTrialCredits
  }
  if (typeof raw.gcpDebtAlertEnabled === 'boolean') {
    base.gcpDebtAlertEnabled = raw.gcpDebtAlertEnabled
  }
  if (typeof raw.gcpDebtThresholdUsd === 'number' && Number.isFinite(raw.gcpDebtThresholdUsd)) {
    base.gcpDebtThresholdUsd = Math.max(0, Math.min(1_000_000, Math.round(raw.gcpDebtThresholdUsd * 100) / 100))
  }
  if (typeof raw.aisDebtAlertEnabled === 'boolean') {
    base.aisDebtAlertEnabled = raw.aisDebtAlertEnabled
  }
  if (typeof raw.aisDebtThresholdUsd === 'number' && Number.isFinite(raw.aisDebtThresholdUsd)) {
    base.aisDebtThresholdUsd = Math.max(0, Math.min(1_000_000, Math.round(raw.aisDebtThresholdUsd * 100) / 100))
  }
  if (typeof raw.anomalyAlertEnabled === 'boolean') {
    base.anomalyAlertEnabled = raw.anomalyAlertEnabled
  }
  if (typeof raw.trialAlertEnabled === 'boolean') {
    base.trialAlertEnabled = raw.trialAlertEnabled
  }
  if (typeof raw.trialAlertMinUsd === 'number' && Number.isFinite(raw.trialAlertMinUsd)) {
    base.trialAlertMinUsd = Math.max(0, Math.min(100_000, Math.round(raw.trialAlertMinUsd * 100) / 100))
  }
  if (typeof raw.trialAlertMaxDays === 'number' && Number.isFinite(raw.trialAlertMaxDays)) {
    base.trialAlertMaxDays = Math.max(0, Math.min(365, Math.round(raw.trialAlertMaxDays)))
  }
  if (typeof raw.alertCooldownMinutes === 'number' && Number.isFinite(raw.alertCooldownMinutes)) {
    base.alertCooldownMinutes = Math.max(0, Math.min(10_080, Math.round(raw.alertCooldownMinutes)))
  }
  if (raw.cooldownState && typeof raw.cooldownState === 'object' && !Array.isArray(raw.cooldownState)) {
    const cleanMap: Record<string, TelegramAlertCooldownEntry> = {}
    for (const [k, v] of Object.entries(raw.cooldownState)) {
      if (!v || typeof v !== 'object') continue
      const lastAlertAt = Number((v as TelegramAlertCooldownEntry).lastAlertAt)
      const lastDebtUsd = Number((v as TelegramAlertCooldownEntry).lastDebtUsd)
      if (Number.isFinite(lastAlertAt) && Number.isFinite(lastDebtUsd)) {
        cleanMap[k] = { lastAlertAt, lastDebtUsd }
      }
    }
    base.cooldownState = cleanMap
  }
  return base
}

type StoredDiskAccountMeta = AccountMeta & { bankCardEnc?: string }

function decryptAccountMetaMap(raw: unknown): Record<string, AccountMeta> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, AccountMeta> = {}
  for (const [sid, value] of Object.entries(raw as Record<string, StoredDiskAccountMeta>)) {
    if (!value || typeof value !== 'object') continue
    const copy: StoredDiskAccountMeta = { ...value }
    if (typeof copy.bankCardEnc === 'string' && copy.bankCardEnc) {
      const dec = decryptSecret(copy.bankCardEnc).trim().slice(0, 64)
      if (dec) {
        copy.bankCard = dec
        delete copy.bankCardEnc
      } else if (!copy.bankCardEnc.startsWith('enc:')) {
        delete copy.bankCardEnc
      }
      // 若旧版 enc: 暂未获钥匙串授权，保留 copy.bankCardEnc 防止写回时丢数据
    } else {
      if (typeof copy.bankCard === 'string') {
        copy.bankCard = copy.bankCard.trim().slice(0, 64)
      }
      delete copy.bankCardEnc
    }
    out[sid] = copy
  }
  return out
}

/** 落盘前对账号银行卡与 Telegram 自定义代理（可能含账密）做本地 AES-256-GCM 加密，不把明文敏感字段写进磁盘 JSON */
export function serializeDbForDisk(db: CloudDockDbSchema): Record<string, unknown> {
  const diskAccountMeta: Record<string, Record<string, unknown>> = {}
  for (const [sid, meta] of Object.entries(db.accountMeta)) {
    const rec: Record<string, unknown> = { ...meta }
    const rawCard = typeof meta.bankCard === 'string' ? meta.bankCard.trim().slice(0, 64) : ''
    const preservedLegacyEnc =
      typeof (meta as StoredDiskAccountMeta).bankCardEnc === 'string' &&
      (meta as StoredDiskAccountMeta).bankCardEnc!.startsWith('enc:')
        ? (meta as StoredDiskAccountMeta).bankCardEnc!
        : ''
    delete rec.bankCard
    if (rawCard) {
      rec.bankCardEnc = encryptSecret(rawCard)
    } else if (preservedLegacyEnc) {
      rec.bankCardEnc = preservedLegacyEnc
    } else {
      delete rec.bankCardEnc
    }
    diskAccountMeta[sid] = rec
  }

  const tgDisk: Record<string, unknown> = { ...db.telegramConfig }
  const rawProxyUrl = db.telegramConfig.customProxyUrl?.trim() || ''
  const preservedProxyEnc =
    typeof db.telegramConfig.customProxyUrlEnc === 'string' &&
    db.telegramConfig.customProxyUrlEnc.startsWith('enc:')
      ? db.telegramConfig.customProxyUrlEnc
      : ''
  delete tgDisk.customProxyUrl
  if (rawProxyUrl) {
    tgDisk.customProxyUrlEnc = encryptSecret(rawProxyUrl)
  } else if (preservedProxyEnc) {
    tgDisk.customProxyUrlEnc = preservedProxyEnc
  } else {
    delete tgDisk.customProxyUrlEnc
  }

  return {
    ...db,
    accountMeta: diskAccountMeta,
    telegramConfig: tgDisk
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
    savedAddresses: [],
    telegramConfig: createDefaultStoredTelegramConfig(),
    telegramLogs: []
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

export function parseRawDbContent(content: string): CloudDockDbSchema | null {
  const parsed = JSON.parse(content) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Partial<CloudDockDbSchema>
  const rawVersion = typeof rec.version === 'number' ? rec.version : 1
  const settings = normalizeSettings(rec.settings)
  // v1 -> v2 一次性迁移：将旧出厂默认值 defaultMaxBindings=3 平滑升级为 1（一 IP 一窗口），后续手动调整不再覆盖
  if (rawVersion < 2 && settings.defaultMaxBindings === 3) {
    settings.defaultMaxBindings = 1
  }
  return {
    version: rawVersion,
    settings,
    accountMeta: decryptAccountMetaMap(rec.accountMeta),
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
      : [],
    telegramConfig: normalizeStoredTelegramConfig(rec.telegramConfig),
    telegramLogs: Array.isArray(rec.telegramLogs)
      ? (rec.telegramLogs as TelegramDeliveryLogEntry[]).slice(0, 50)
      : []
  }
}

const LOCAL_VAULT_KEY_FILENAME = '.clouddock-local.key'
let cachedLocalVaultKey: Buffer | null = null
let cachedLocalVaultKeyPath: string | null = null

function getOrCreateLocalVaultKey(): Buffer {
  const keyPath = join(app.getPath('userData'), LOCAL_VAULT_KEY_FILENAME)
  if (cachedLocalVaultKey && cachedLocalVaultKeyPath === keyPath) {
    return cachedLocalVaultKey
  }
  try {
    if (existsSync(keyPath)) {
      const hex = readFileSync(keyPath, 'utf8').trim()
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        cachedLocalVaultKey = Buffer.from(hex, 'hex')
        cachedLocalVaultKeyPath = keyPath
        if (process.platform !== 'win32') {
          try {
            chmodSync(keyPath, 0o600)
          } catch {
            // ignore
          }
        }
        return cachedLocalVaultKey
      }
    }
  } catch {
    // 读取失败时尝试重建
  }

  const freshKey = randomBytes(32)
  try {
    mkdirSync(dirname(keyPath), { recursive: true })
    writeFileSync(keyPath, freshKey.toString('hex'), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') {
      try {
        chmodSync(keyPath, 0o600)
      } catch {
        // ignore
      }
    }
    cachedLocalVaultKey = freshKey
    cachedLocalVaultKeyPath = keyPath
    return freshKey
  } catch (err) {
    const code = (err as { code?: string })?.code
    if (code === 'EEXIST') {
      const hex = readFileSync(keyPath, 'utf8').trim()
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        cachedLocalVaultKey = Buffer.from(hex, 'hex')
        cachedLocalVaultKeyPath = keyPath
        return cachedLocalVaultKey
      }
    }
    throw err
  }
}

export function encryptSecret(plain: string): string {
  if (!plain) return ''
  try {
    const key = getOrCreateLocalVaultKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `aes:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
  } catch (error) {
    console.warn('[clouddock:storage] 本地 AES-256-GCM 加密失败，回退 base64 存储:', error)
  }
  return `b64:${Buffer.from(plain, 'utf8').toString('base64')}`
}

export function decryptSecret(encoded: string): string {
  if (!encoded) return ''
  try {
    if (encoded.startsWith('aes:')) {
      const parts = encoded.slice(4).split(':')
      if (parts.length !== 3) return ''
      const key = getOrCreateLocalVaultKey()
      const iv = Buffer.from(parts[0], 'base64')
      const tag = Buffer.from(parts[1], 'base64')
      const ciphertext = Buffer.from(parts[2], 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    }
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

/** 将历史遗留的 macOS Keychain enc: 密文一次性无损重加密为本地 0600 AES-256-GCM 密文（后续启动彻底免输电脑密码） */
function migrateLegacyKeychainEncInDb(db: CloudDockDbSchema): { migrated: number; failed: number } {
  let migrated = 0
  let failed = 0

  for (const meta of Object.values(db.accountMeta)) {
    const legacy = (meta as StoredDiskAccountMeta).bankCardEnc
    if (typeof legacy === 'string' && legacy.startsWith('enc:')) {
      failed += 1
    }
  }

  for (const p of db.proxies) {
    if (typeof p.passwordEnc === 'string' && p.passwordEnc.startsWith('enc:')) {
      const plain = decryptSecret(p.passwordEnc)
      if (plain) {
        p.passwordEnc = encryptSecret(plain)
        migrated += 1
      } else {
        failed += 1
      }
    }
  }

  for (const entry of db.twoFaEntries) {
    if (typeof entry.secretEnc === 'string' && entry.secretEnc.startsWith('enc:')) {
      const plain = decryptSecret(entry.secretEnc)
      if (plain) {
        entry.secretEnc = encryptSecret(plain)
        migrated += 1
      } else {
        failed += 1
      }
    }
  }

  if (typeof db.telegramConfig.botTokenEnc === 'string' && db.telegramConfig.botTokenEnc.startsWith('enc:')) {
    const plain = decryptSecret(db.telegramConfig.botTokenEnc)
    if (plain) {
      db.telegramConfig.botTokenEnc = encryptSecret(plain)
      migrated += 1
    } else {
      failed += 1
    }
  }

  if (
    typeof db.telegramConfig.customProxyUrlEnc === 'string' &&
    db.telegramConfig.customProxyUrlEnc.startsWith('enc:')
  ) {
    failed += 1
  }

  return { migrated, failed }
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
  base.defaultStartupUrls =
    raw.defaultStartupUrls !== undefined ? normalizeStartupUrls(raw.defaultStartupUrls) : []
  base.defaultNewWindowProxyMode =
    raw.defaultNewWindowProxyMode === 'auto' ||
    raw.defaultNewWindowProxyMode === 'direct_bypass' ||
    raw.defaultNewWindowProxyMode === 'unbound'
      ? raw.defaultNewWindowProxyMode
      : 'direct_bypass'
  base.defaultNewWindowManualProxyOnly =
    typeof raw.defaultNewWindowManualProxyOnly === 'boolean'
      ? raw.defaultNewWindowManualProxyOnly
      : false
  base.defaultBrowserKernel =
    raw.defaultBrowserKernel === 'genuine_chrome' ? 'genuine_chrome' : 'fingerprint'
  base.strictDnsOnGenuineChrome =
    typeof raw.strictDnsOnGenuineChrome === 'boolean' ? raw.strictDnsOnGenuineChrome : false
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
  base.sidebarDensity = raw.sidebarDensity === 'compact' ? 'compact' : 'card'
  base.vtCredBarDefaultOpen =
    typeof raw.vtCredBarDefaultOpen === 'boolean' ? raw.vtCredBarDefaultOpen : false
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

  async function readFromDisk(): Promise<{ db: CloudDockDbSchema; hadLegacyKeychainEnc: boolean }> {
    const dbPath = getDbPath()
    try {
      const content = await readFile(dbPath, 'utf8')
      const hadLegacyKeychainEnc = content.includes('"enc:')
      const parsed = parseRawDbContent(content)
      if (!parsed) {
        throw new Error('数据库根节点不是合法 JSON 对象')
      }
      // 首次读取即收敛既有文件权限（0o600，仅当前用户可读）
      await tightenFilePermission(dbPath)
      return { db: parsed, hadLegacyKeychainEnc }
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (code === 'ENOENT') {
        const recovered = await tryRecoverFromBackup()
        return { db: recovered ?? createEmptyDb(), hadLegacyKeychainEnc: false }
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
      if (recovered) return { db: recovered, hadLegacyKeychainEnc: false }
      return { db: createEmptyDb(), hadLegacyKeychainEnc: false }
    }
  }

  async function load(): Promise<CloudDockDbSchema> {
    if (!cache) {
      const { db: loaded, hadLegacyKeychainEnc } = await readFromDisk()
      let needsMigrationPersist = loaded.version < CLOUDDOCK_DB_VERSION
      loaded.version = CLOUDDOCK_DB_VERSION

      if (hadLegacyKeychainEnc) {
        const res = migrateLegacyKeychainEncInDb(loaded)
        if (res.failed === 0) {
          needsMigrationPersist = true
          console.info(
            `[clouddock:storage] 已将旧版钥匙串密文无损迁移至本地 AES-256-GCM 密钥库（${res.migrated} 项显式重加密 + 银行卡/代理字段），后续启动将自动启用免钥匙串模式`
          )
        } else {
          console.warn(
            `[clouddock:storage] 检测到 ${res.failed} 条旧版钥匙串密文未解密（可能拒绝了系统钥匙串授权），已保留原密文未覆盖`
          )
        }
      }

      cache = loaded
      if (needsMigrationPersist) {
        await mutate(() => undefined).catch(() => undefined)
      }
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
      db.telegramConfig = normalizeStoredTelegramConfig(db.telegramConfig)
      db.telegramLogs = Array.isArray(db.telegramLogs) ? db.telegramLogs.slice(0, 50) : []
      db.version = CLOUDDOCK_DB_VERSION
      const dbPath = getDbPath()
      const backupPath = getBackupPath()
      // 写入前将上一份正常落盘文件滚动备份为 .bak（权限同锁 0o600）
      await copyFile(dbPath, backupPath)
        .then(() => tightenFilePermission(backupPath))
        .catch(() => undefined)
      await atomicWriteJson(dbPath, serializeDbForDisk(db), 0o600)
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
