import type { ProxyPoolItem } from './proxy-pool.contract'
import type { RunningBrowserWindowInfo } from './anti-leak.contract'
import type { CollectorConfig, CollectorRunState } from './collector.contract'
import type { ExchangeRatesSnapshot } from './billing.contract'
import type { VtApiCredentialRecord, VtApiTaskState } from './vt-api.contract'
import type { VtSaCredentialRecord, VtSaTaskState } from './vt-sa.contract'
import type { TwoFaLiveItem } from './twofa.contract'
import type { SavedAddressRecord } from './address.contract'
import type { TelegramDeliveryLogEntry, TelegramNotifyConfig } from './telegram.contract'

// CloudDock 共享契约层（纯 TypeScript 类型与常量，零运行时依赖，主进程/Preload/渲染层共用）

export type CloudDockViewId = 'workbench' | 'proxies' | 'billing' | 'scheduler' | 'settings'

export type ProxyKind = 'static_residential' | 'isp_residential' | 'dynamic_residential' | 'mobile'
export type ProxyPoolProtocol = 'socks5' | 'http' | 'https'
export type ProxyHealthStatus = 'online' | 'offline' | 'unchecked'
export type AccountHealthStatus = 'active' | 'need_login' | 'suspended' | 'disabled'
export type NewWindowProxyMode = 'auto' | 'direct_bypass' | 'unbound'
export type BrowserKernelMode = 'fingerprint' | 'genuine_chrome'

/** 规范化新建窗口默认打开的网址列表（支持数组或多行文本，自动补全 https://，仅保留 http/https，去重并限制最多 10 条） */
export function normalizeStartupUrls(raw: unknown): string[] {
  const lines: string[] = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === 'string')
    : typeof raw === 'string'
      ? raw.split(/[\r\n]+/)
      : []

  const seen = new Set<string>()
  const out: string[] = []
  for (const item of lines) {
    const trimmed = item.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      const normalized = parsed.toString().slice(0, 500)
      const key = normalized.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(normalized)
      if (out.length >= 10) break
    } catch {
      // ignore invalid URL lines
    }
  }
  return out
}

/** 同一谷歌账号单窗口内置快捷直达地址 */
export const GOOGLE_QUICK_URLS = {
  gcpBilling: 'https://console.cloud.google.com/billing',
  vertexAi: 'https://console.cloud.google.com/vertex-ai',
  aiStudio: 'https://aistudio.google.com/',
  gmail: 'https://mail.google.com/'
} as const

export type GoogleQuickTarget = keyof typeof GOOGLE_QUICK_URLS

export interface QuickLinkItem {
  id: string
  label: string
  url: string
  icon: string
}

export const DEFAULT_QUICK_LINKS: QuickLinkItem[] = [
  {
    id: 'ql-gcp-billing',
    label: 'GCP 结算',
    url: GOOGLE_QUICK_URLS.gcpBilling,
    icon: '☁️'
  },
  {
    id: 'ql-vertex-ai',
    label: 'Vertex AI',
    url: GOOGLE_QUICK_URLS.vertexAi,
    icon: '🧠'
  },
  {
    id: 'ql-ai-studio',
    label: 'AI Studio',
    url: GOOGLE_QUICK_URLS.aiStudio,
    icon: '✨'
  },
  {
    id: 'ql-gmail',
    label: 'Gmail',
    url: GOOGLE_QUICK_URLS.gmail,
    icon: '📧'
  }
]

/** 系统与防关联全局设置（支持自定义更改软件/工作台显示名称） */
export interface CloudDockSettings {
  appName: string
  defaultMaxBindings: number
  lruMaxActive: number
  /** @deprecated 兼容历史字段；实际由 defaultStartupUrls 控制新建窗口默认打开的网站 */
  autoOpenDualTabs: boolean
  /** 新建窗口默认打开的网站列表（空数组 [] = 不默认打开网站，仅空白新标签页） */
  defaultStartupUrls?: string[]
  /** 新建窗口默认代理绑定策略：direct_bypass = 不默认绑定（本地直连），unbound = 不默认绑定（留空受熔断），auto = 自动匹配代理空位 */
  defaultNewWindowProxyMode?: NewWindowProxyMode
  /** 新建窗口默认开启「仅手动指定 IP」（开启后新建账号绝不参与一键自动/随机分配代理） */
  defaultNewWindowManualProxyOnly?: boolean
  /** 默认浏览器内核：fingerprint = C++ 指纹内核（推荐防关联）；genuine_chrome = 本机正版 Chrome */
  defaultBrowserKernel?: BrowserKernelMode
  /** 正版 Chrome 是否开启严格 DNS 拦截（--host-resolver-rules）；关闭可消除 Chrome 顶栏灰条提示（代理桥本身已走远端 DNS 解析 + 禁 QUIC + 禁 WebRTC UDP） */
  strictDnsOnGenuineChrome?: boolean
  killSwitchEnabled: boolean
  blockWebRtcLeak: boolean
  autoGeoSync: boolean
  browserLanguage?: 'zh-CN' | 'auto_proxy' | 'en-US'
  externalKernelPath: string
  autoTranslateHosts?: string[]
  quickLinks?: QuickLinkItem[]
  /** 左侧账号列表展示模式：card = 详细卡片，compact = 收起模式（仅名称+备注） */
  sidebarDensity?: 'card' | 'compact'
  /** 顶部历史凭证栏（JSON / VT Key）默认展开状态（false = 默认收起释放浏览器高度） */
  vtCredBarDefaultOpen?: boolean
  /** 启动工作台时是否默认进入「左右分屏联动模式」（左侧账号切换 + 右侧自动贴靠显示真内核浏览器，默认 true） */
  defaultSplitDock?: boolean
}

export const DEFAULT_CLOUDDOCK_SETTINGS: CloudDockSettings = {
  appName: 'CloudDock',
  defaultMaxBindings: 1,
  lruMaxActive: 4,
  autoOpenDualTabs: false,
  defaultStartupUrls: [],
  defaultNewWindowProxyMode: 'direct_bypass',
  defaultNewWindowManualProxyOnly: false,
  defaultBrowserKernel: 'fingerprint',
  strictDnsOnGenuineChrome: false,
  killSwitchEnabled: true,
  blockWebRtcLeak: true,
  autoGeoSync: false,
  browserLanguage: 'en-US',
  externalKernelPath: '/Applications/FingerprintChromium.app/Contents/MacOS/Chromium',
  autoTranslateHosts: [],
  quickLinks: DEFAULT_QUICK_LINKS,
  sidebarDensity: 'card',
  vtCredBarDefaultOpen: false,
  defaultSplitDock: true
}

/** 1:1 映射上游 StoredSession.id 的谷歌账号扩展元数据 */
export interface AccountMeta {
  sessionId: string
  email: string
  /** 账号绑定的银行卡（支持全卡号、尾号4位或自定义标签，界面与 Telegram 默认原样显示不脱敏；落盘经 safeStorage 加密） */
  bankCard?: string
  preferredCountry: string
  pinned: boolean
  proxyId: string | null
  /** 仅针对当前窗口放行本机直连（豁免全局断连硬熔断拦截；默认为 false） */
  allowDirectBypass?: boolean
  /** 锁定为「仅手动指定 IP」：不参与任何一键自动/随机分配代理，只有手动绑定时才调用指定代理 */
  manualProxyOnly?: boolean
  /** 该账号专属浏览器内核（未设置时继承全局 settings.defaultBrowserKernel，默认 C++ 指纹内核） */
  kernelMode?: BrowserKernelMode
  /** 该账号专属启动默认打开网站（未设置时兼容历史 tabs 或继承全局 defaultStartupUrls；[] = 仅空白页） */
  startupUrls?: string[]
  fingerprintSeed: string
  accountStatus: AccountHealthStatus
  createdAt: number
  updatedAt: number
}

/** Phase 2 代理池数据结构（预先定型 Schema，Phase 2 无缝启用） */
export interface ProxyRecord {
  id: string
  name: string
  type: ProxyKind
  protocol: ProxyPoolProtocol
  host: string
  port: number
  username: string
  /** 加密后的密码密文（主进程 safeStorage 维护，渲染层不暴露明文） */
  hasPassword: boolean
  country: string
  region: string
  timezone: string
  maxBindings: number
  refreshApiUrl: string
  status: ProxyHealthStatus
  exitIp: string
  latencyMs: number
  lastCheckedAt: number | null
  lastError?: string
  enabled: boolean
  /** 专用代理锁：开启后仅允许手动指派绑定，不参与任何自动/随机分配 */
  manualOnly?: boolean
  createdAt: number
}

/** Phase 4/5 统一双平台账单快照（严格保留原始值与统一换算余额）
 * - GCP/VT：页面原始负数 = 账户剩余余款；页面原始正数 = 当前欠款
 * - AI Studio：页面原始正数 = 账户剩余余款；页面原始负数 = 当前欠款
 * - 统一标准字段（gcpBalance / aisBalance）：正数 = 还有余款，负数 = 欠款
 */
export interface BillingSnapshot {
  sessionId: string
  /** 兜底默认币种（向后兼容历史数据） */
  currency: string
  /** GCP/VT 独立结算币种（如 MYR / USD / JPY） */
  gcpCurrency?: string
  /** AI Studio 独立结算币种（常见 USD，避免与 GCP 马币互相覆盖） */
  aisCurrency?: string
  gcpRawText: string | null
  gcpRawAmount: number | null
  gcpBalance: number | null
  gcpDebt: number | null
  gcpTrialRemaining: number | null
  gcpTrialDaysLeft: number | null
  gcpBillingStatus: string | null
  /** 缓存的 18 位 GCP 结算账号 ID（XXXXXX-XXXXXX-XXXXXX），避免后续每次采集都先跳转 /billing 入口页 */
  gcpBillingAccountId?: string | null
  gcpCollectedAt: number | null
  aisRawText: string | null
  aisRawAmount: number | null
  aisBalance: number | null
  aisDebt: number | null
  aisCollectedAt: number | null
  lastError: string | null
}

/** 百号 LRU 活跃视图生命周期快照 */
export interface LruLifecycleSnapshot {
  liveSessionIds: string[]
  activeSessionId: string | null
  maxActive: number
  estimatedMemoryMb: number
}

export interface BatchImportAccountRow {
  name: string
  email?: string
  groupName?: string
  preferredCountry?: string
  note?: string
  bankCard?: string
}

export interface BatchImportAccountsPayload {
  rows: BatchImportAccountRow[]
  defaultWorkspaceId?: string | null
  autoOpenDualTabs?: boolean
  /** 显式指定新窗口打开的初始网址列表（空数组 [] = 不打开任何网站，仅空白新标签页） */
  startupUrls?: string[]
}

export interface BatchImportAccountsResult {
  createdCount: number
  createdSessionIds: string[]
  createdWorkspaces: string[]
}

export interface UpdateAccountMetaPayload {
  sessionId: string
  email?: string
  bankCard?: string
  preferredCountry?: string
  pinned?: boolean
  allowDirectBypass?: boolean
  manualProxyOnly?: boolean
  kernelMode?: BrowserKernelMode | null
  startupUrls?: string[] | null
  accountStatus?: AccountHealthStatus
}

export interface OrphanPartitionItem {
  dirName: string
  sizeBytes: number
  mtimeMs: number
}

export interface StorageDiagnosticsSnapshot {
  activeSessionCount: number
  activePartitionCount: number
  activePartitionBytes: number
  orphanPartitions: OrphanPartitionItem[]
  orphanTotalBytes: number
  scannedAt: number
}

export interface CleanupOrphanPartitionsResult {
  removedCount: number
  freedBytes: number
  failedDirNames: string[]
  snapshot: StorageDiagnosticsSnapshot
}

export type VaultImportMode = 'merge' | 'replace'

export interface VaultContentsSummary {
  sessionsCount: number
  workspacesCount: number
  proxiesCount: number
  twoFaCount: number
  bankCardsCount: number
  addressesCount: number
  hasTelegramBot: boolean
}

export interface VaultExportPayload {
  passphrase: string
}

export interface VaultExportResult {
  ok: boolean
  cancelled?: boolean
  filePath?: string
  fileName?: string
  summary?: VaultContentsSummary
  error?: string
}

export interface VaultImportPayload {
  passphrase: string
  mode: VaultImportMode
}

export interface VaultImportResult {
  ok: boolean
  cancelled?: boolean
  fileName?: string
  mode?: VaultImportMode
  sourcePlatform?: string
  exportedAt?: number
  summary?: VaultContentsSummary
  error?: string
}

export interface CloudDockBootstrapSnapshot {
  settings: CloudDockSettings
  accountMeta: Record<string, AccountMeta>
  proxies: ProxyPoolItem[]
  lru: LruLifecycleSnapshot
  billing: Record<string, BillingSnapshot>
  exchangeRates?: ExchangeRatesSnapshot
  collectorConfig: CollectorConfig
  collectorState: CollectorRunState
  vtApiState?: VtApiTaskState | null
  vtApiRecords?: Record<string, VtApiCredentialRecord>
  vtSaState?: VtSaTaskState | null
  vtSaRecords?: Record<string, VtSaCredentialRecord[]>
  twoFaItems?: TwoFaLiveItem[]
  savedAddresses?: SavedAddressRecord[]
  runningBrowsers?: RunningBrowserWindowInfo[]
  telegramConfig?: TelegramNotifyConfig
  telegramLogs?: TelegramDeliveryLogEntry[]
}

export const CLOUDDOCK_CHANNELS = {
  bootstrap: 'clouddock:bootstrap',
  // Settings
  settingsGet: 'clouddock:settings:get',
  settingsUpdate: 'clouddock:settings:update',
  settingsChanged: 'clouddock:settings:changed',
  // Accounts
  accountsListMeta: 'clouddock:accounts:list-meta',
  accountsUpdateMeta: 'clouddock:accounts:update-meta',
  accountsTogglePin: 'clouddock:accounts:toggle-pin',
  accountsBatchImport: 'clouddock:accounts:batch-import',
  accountsMetaChanged: 'clouddock:accounts:meta-changed',
  // LRU Lifecycle
  lruGetSnapshot: 'clouddock:lru:get-snapshot',
  lruSleepInactive: 'clouddock:lru:sleep-inactive',
  lruSleepSession: 'clouddock:lru:sleep-session',
  lruChanged: 'clouddock:lru:changed',
  translateActiveToggle: 'clouddock:translate:active-toggle',
  showQuickLinksMenu: 'clouddock:quick-links:show-menu',
  windowFullscreenGet: 'clouddock:window:fullscreen-get',
  windowFullscreenChanged: 'clouddock:window:fullscreen-changed',
  // Storage / Orphan Partition Cleanup
  storageInspectPartitions: 'clouddock:storage:inspect-partitions',
  storageCleanupOrphanPartitions: 'clouddock:storage:cleanup-orphan-partitions',
  // Cross-Machine Encrypted Vault (.cdvault)
  vaultExport: 'clouddock:vault:export',
  vaultImport: 'clouddock:vault:import'
} as const
