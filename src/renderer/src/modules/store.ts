// CloudDock 渲染进程独立状态模块（与上游 browser/sessions store 解耦，通过 IPC 订阅主进程权威快照）
import { create } from 'zustand'
import {
  DEFAULT_CLOUDDOCK_SETTINGS,
  DEFAULT_COLLECTOR_CONFIG,
  DEFAULT_EXCHANGE_RATES_SNAPSHOT,
  DEFAULT_TELEGRAM_NOTIFY_CONFIG,
  type AccountMeta,
  type AddressCountryOption,
  type AddressProfileData,
  type ArrangeExternalWindowsMode,
  type ArrangeExternalWindowsResult,
  type AutoMatchProxiesPayload,
  type AutoMatchProxiesResult,
  type BatchImportAccountsPayload,
  type BatchImportAccountsResult,
  type BatchImportProxiesPayload,
  type BatchImportProxiesResult,
  type BatchImportTwoFaPayload,
  type BatchImportTwoFaResult,
  type BillingHistoryEntry,
  type BillingSnapshot,
  type BindProxyPayload,
  type BindProxyResult,
  type CloseExternalBrowserResult,
  type CloudDockSettings,
  type CloudDockViewId,
  type CollectorConfig,
  type CollectorRunState,
  type CollectorStartPayload,
  type CreateSavedAddressPayload,
  type CreateTwoFaPayload,
  type ExchangeRatesSnapshot,
  type ExportBillingCsvResult,
  type ExportTwoFaResult,
  type ExternalKernelCheckResult,
  type FillAddressFieldHint,
  type FillAddressFieldResult,
  type FillTwoFaResult,
  type GenerateAddressPayload,
  type GenerateByIpPayload,
  type GenerateByIpResult,
  type ImportRawCookiesPayload,
  type ImportRawCookiesResult,
  type LaunchExternalBrowserPayload,
  type LaunchExternalBrowserResult,
  type LruLifecycleSnapshot,
  type ManualUpsertBillingPayload,
  type MigrateLegacyCookiesResult,
  type OpenUrlInExternalPayload,
  type OpenUrlInExternalResult,
  type PreviewTwoFaPayload,
  type PreviewTwoFaResult,
  type ProxyHealthStatus,
  type ProxyPoolItem,
  type ProxyProbeResult,
  type ReadActivePageBillingResult,
  type RefreshExchangeRatesResult,
  type RevealTwoFaSecretResult,
  type RotateSessionIpResult,
  type RunningBrowserWindowInfo,
  type SavedAddressActionResult,
  type SavedAddressRecord,
  type SessionEnvProfile,
  type SplitDockState,
  type SyncExternalCookiesResult,
  type ToggleTranslateExternalPageResult,
  type TelegramConnectionOverride,
  type TelegramDeliveryLogEntry,
  type TelegramDiscoverChatsResult,
  type TelegramNotifyConfig,
  type TelegramTestBotResult,
  type TelegramTestSendPayload,
  type TelegramTestSendResult,
  type TelegramUpdateConfigPayload,
  type TwoFaActionResult,
  type TwoFaLiveItem,
  type UpdateAccountMetaPayload,
  type UpdateProxyPayload,
  type UpdateSavedAddressPayload,
  type UpdateTwoFaPayload,
  type VtApiActionResult,
  type VtApiCredentialRecord,
  type VtApiRecordManualTestPayload,
  type VtApiTaskState,
  type VtSaActionResult,
  type VtSaClearRecordsPayload,
  type VtSaCopyNewApiPayload,
  type VtSaCopyNewApiResult,
  type VtSaCredentialRecord,
  type VtSaOpenConsolePayload,
  type VtSaOpenOutputDirPayload,
  type VtSaPruneMissingResult,
  type VtSaRemoveRecordPayload,
  type VtSaRevealFilePayload,
  type VtSaStartAutoBatchPayload,
  type VtSaTaskState,
  type VtSaTestCallPayload
} from '../../../shared/modules'

interface CloudDockState {
  initialized: boolean
  activeView: CloudDockViewId
  /** 当工作台打开渲染层弹窗时临时收起原生 WebContentsView 防止遮挡（按来源键独立维护防互覆盖） */
  overlayModalSources: Record<string, boolean>
  overlayModalOpen: boolean
  /** 全局智能代理选择弹窗当前绑定的目标窗口 sessionId（非空即弹出） */
  proxyPickerSessionId: string | null
  /** 右侧停靠 2FA 验证器抽屉显隐状态 */
  twoFaDrawerOpen: boolean
  /** 右侧停靠多国地址生成器抽屉显隐状态（与 2FA 抽屉互斥切换） */
  addressDrawerOpen: boolean
  /** 工作台左侧账号栏全宽展开大表状态（展开时收起右侧原生浏览层，双击/打开账号自动收回） */
  sidebarExpanded: boolean
  /** 左侧账号列表展示密度：card = 丰富卡片，compact = 极简单行（一屏 20+ 账号） */
  sidebarDensity: 'card' | 'compact'
  /** 全局 ⌘K / Ctrl+K 极速搜号跳转弹窗状态 */
  quickJumpOpen: boolean
  /** 顶部历史凭证交付栏（服务账号 JSON / Vertex API Key）展开状态（默认收起释放右侧浏览空间） */
  vtCredBarOpen: boolean
  /** 左右分屏联动模式：主程序自动靠左停靠，点击左侧账号右侧自动贴靠切出真内核浏览器 */
  splitDockActive: boolean
  /** 从分屏模式临时切到代理池/对账/设置宽页后，点回「工作台」时自动恢复分屏联动 */
  returnToSplitDockOnWorkbench: boolean
  settings: CloudDockSettings
  accountMeta: Record<string, AccountMeta>
  proxies: ProxyPoolItem[]
  lru: LruLifecycleSnapshot
  billing: Record<string, BillingSnapshot>
  exchangeRates: ExchangeRatesSnapshot
  collectorConfig: CollectorConfig
  collectorState: CollectorRunState
  vtApiState: VtApiTaskState | null
  vtApiRecords: Record<string, VtApiCredentialRecord>
  vtSaState: VtSaTaskState | null
  vtSaRecords: Record<string, VtSaCredentialRecord[]>
  twoFaItems: TwoFaLiveItem[]
  savedAddresses: SavedAddressRecord[]
  runningBrowsers: RunningBrowserWindowInfo[]
  telegramConfig: TelegramNotifyConfig
  telegramLogs: TelegramDeliveryLogEntry[]
  init: () => Promise<void>
  refreshBootstrap: () => Promise<void>
  setActiveView: (view: CloudDockViewId) => void
  setOverlayModalOpen: (open: boolean, source?: string) => void
  openProxyPicker: (sessionId: string) => void
  closeProxyPicker: () => void
  setTwoFaDrawerOpen: (open: boolean) => void
  toggleTwoFaDrawer: () => void
  setAddressDrawerOpen: (open: boolean) => void
  toggleAddressDrawer: () => void
  setSidebarExpanded: (expanded: boolean) => void
  toggleSidebarExpanded: () => void
  setSidebarDensity: (density: 'card' | 'compact') => void
  setQuickJumpOpen: (open: boolean) => void
  toggleQuickJump: () => void
  setVtCredBarOpen: (open: boolean) => void
  toggleVtCredBarOpen: () => void
  updateSettings: (patch: Partial<CloudDockSettings>) => Promise<CloudDockSettings>
  updateAccountMeta: (payload: UpdateAccountMetaPayload) => Promise<AccountMeta>
  togglePin: (sessionId: string) => Promise<AccountMeta>
  batchImportAccounts: (payload: BatchImportAccountsPayload) => Promise<BatchImportAccountsResult>
  sleepInactive: () => Promise<number>
  sleepSession: (sessionId: string) => Promise<boolean>
  // Phase 2 Proxy Pool Actions
  refreshProxies: () => Promise<ProxyPoolItem[]>
  batchImportProxies: (payload: BatchImportProxiesPayload) => Promise<BatchImportProxiesResult>
  updateProxy: (payload: UpdateProxyPayload) => Promise<ProxyPoolItem>
  deleteProxy: (proxyId: string) => Promise<void>
  batchDeleteProxies: (proxyIds: string[]) => Promise<number>
  bindProxyToSession: (payload: BindProxyPayload) => Promise<BindProxyResult>
  autoMatchProxies: (payload?: AutoMatchProxiesPayload) => Promise<AutoMatchProxiesResult>
  testProxyOne: (proxyId: string) => Promise<ProxyProbeResult>
  testProxyAll: () => Promise<ProxyProbeResult[]>
  rotateSessionIp: (sessionId: string) => Promise<RotateSessionIpResult>
  simulateProxyStatus: (proxyId: string, status: ProxyHealthStatus) => Promise<ProxyPoolItem>
  // Phase 3 Anti-Leak & External Chrome/Fingerprint Kernel Actions
  getSessionEnv: (sessionId: string) => Promise<SessionEnvProfile>
  inspectExternalKernel: (customPath?: string) => Promise<ExternalKernelCheckResult>
  launchExternalBrowser: (
    payload: LaunchExternalBrowserPayload
  ) => Promise<LaunchExternalBrowserResult>
  closeExternalBrowser: (sessionId: string) => Promise<CloseExternalBrowserResult>
  closeAllExternalBrowsers: () => Promise<CloseExternalBrowserResult>
  focusExternalBrowser: (sessionId: string) => Promise<boolean>
  syncFrontmostBrowsers: () => Promise<RunningBrowserWindowInfo[]>
  openUrlInExternalBrowser: (
    payload: OpenUrlInExternalPayload
  ) => Promise<OpenUrlInExternalResult>
  arrangeExternalWindows: (
    mode: ArrangeExternalWindowsMode
  ) => Promise<ArrangeExternalWindowsResult>
  setSplitDock: (
    enabled: boolean,
    preferredSessionId?: string,
    persist?: boolean
  ) => Promise<SplitDockState>
  snapRightBrowser: (sessionId?: string) => Promise<boolean>
  migrateLegacyCookies: (sessionId: string) => Promise<MigrateLegacyCookiesResult>
  syncExternalCookies: (sessionId: string) => Promise<SyncExternalCookiesResult>
  importRawCookies: (payload: ImportRawCookiesPayload) => Promise<ImportRawCookiesResult>
  toggleTranslateExternalPage: (
    preferredSessionId?: string | null
  ) => Promise<ToggleTranslateExternalPageResult>
  // Phase 4 Billing Actions
  readActivePageBilling: (sessionId: string) => Promise<ReadActivePageBillingResult>
  manualUpsertBilling: (payload: ManualUpsertBillingPayload) => Promise<BillingSnapshot>
  exportBillingCsv: () => Promise<ExportBillingCsvResult>
  listBillingHistory: (sessionId?: string) => Promise<BillingHistoryEntry[]>
  refreshExchangeRates: () => Promise<RefreshExchangeRatesResult>
  updateExchangeRates: (patch: Record<string, number>) => Promise<ExchangeRatesSnapshot>
  // Phase 5 Scheduled Collector Actions
  updateCollectorConfig: (patch: Partial<CollectorConfig>) => Promise<CollectorConfig>
  startCollectorNow: (payload?: CollectorStartPayload) => Promise<CollectorRunState>
  stopCollector: () => Promise<CollectorRunState>
  clearCollectorLogs: () => Promise<CollectorRunState>
  // Phase 6 Vertex API Key Automation Actions
  startVtApi: (sessionId: string) => Promise<VtApiActionResult>
  resumeVtApi: (taskId: string) => Promise<VtApiActionResult>
  retryVtApiCreate: (taskId: string) => Promise<VtApiActionResult>
  reverifyVtApi: (taskId: string) => Promise<VtApiActionResult>
  cancelVtApi: (taskId: string) => Promise<VtApiActionResult>
  dismissVtApi: () => Promise<VtApiActionResult>
  openVtApiKeyDetails: (sessionId: string) => Promise<VtApiActionResult>
  recordVtApiManualTest: (payload: VtApiRecordManualTestPayload) => Promise<VtApiActionResult>
  removeVtApiRecord: (sessionId: string) => Promise<VtApiActionResult>
  // Phase 6b Vertex Service Account JSON Automation Actions
  startVtSa: (sessionId: string) => Promise<VtSaActionResult>
  startVtSaAutoBatch: (payload: VtSaStartAutoBatchPayload) => Promise<VtSaActionResult>
  resumeVtSa: (taskId: string) => Promise<VtSaActionResult>
  recheckVtSaReadback: (taskId: string) => Promise<VtSaActionResult>
  cancelVtSa: (taskId: string) => Promise<VtSaActionResult>
  dismissVtSa: () => Promise<VtSaActionResult>
  revealVtSaInFinder: (payload: VtSaRevealFilePayload) => Promise<VtSaActionResult>
  openVtSaOutputDir: (payload: VtSaOpenOutputDirPayload) => Promise<VtSaActionResult>
  openVtSaKeysConsole: (payload: VtSaOpenConsolePayload) => Promise<VtSaActionResult>
  testVtSaCall: (payload: VtSaTestCallPayload) => Promise<VtSaActionResult>
  cancelVtSaTestCall: () => Promise<VtSaActionResult>
  copyVtSaForNewApi: (payload: VtSaCopyNewApiPayload) => Promise<VtSaCopyNewApiResult>
  removeVtSaRecord: (payload: VtSaRemoveRecordPayload) => Promise<VtSaActionResult>
  clearVtSaRecords: (payload: VtSaClearRecordsPayload) => Promise<VtSaActionResult>
  pruneMissingVtSa: (sessionId?: string) => Promise<VtSaPruneMissingResult>
  // Phase 7 Built-in 2FA Authenticator Actions
  refreshTwoFa: () => Promise<TwoFaLiveItem[]>
  previewTwoFa: (payload: PreviewTwoFaPayload) => Promise<PreviewTwoFaResult>
  createTwoFa: (payload: CreateTwoFaPayload) => Promise<TwoFaActionResult>
  updateTwoFa: (payload: UpdateTwoFaPayload) => Promise<TwoFaActionResult>
  deleteTwoFa: (id: string) => Promise<TwoFaActionResult>
  revealTwoFaSecret: (id: string) => Promise<RevealTwoFaSecretResult>
  batchImportTwoFa: (payload: BatchImportTwoFaPayload) => Promise<BatchImportTwoFaResult>
  exportTwoFaUris: () => Promise<ExportTwoFaResult>
  fillActiveTwoFa: (id: string, preferredSessionId?: string | null) => Promise<FillTwoFaResult>
  fillTwoFaCode: (code: string, preferredSessionId?: string | null) => Promise<FillTwoFaResult>
  // Phase 8 Multi-Country Address Generator & Favorite Addresses Actions
  listAddressCountries: () => Promise<AddressCountryOption[]>
  generateAddress: (payload?: GenerateAddressPayload) => Promise<AddressProfileData>
  generateAddressByIp: (payload?: GenerateByIpPayload) => Promise<GenerateByIpResult>
  refreshSavedAddresses: () => Promise<SavedAddressRecord[]>
  createSavedAddress: (payload: CreateSavedAddressPayload) => Promise<SavedAddressActionResult>
  updateSavedAddress: (payload: UpdateSavedAddressPayload) => Promise<SavedAddressActionResult>
  deleteSavedAddress: (id: string) => Promise<SavedAddressActionResult>
  fillAddressText: (
    text: string,
    preferredSessionId?: string | null,
    fieldHint?: FillAddressFieldHint
  ) => Promise<FillAddressFieldResult>
  // Phase 9 Telegram Auto Notifications & Group Alerts
  updateTelegramConfig: (payload: TelegramUpdateConfigPayload) => Promise<TelegramNotifyConfig>
  clearTelegramLogs: () => Promise<TelegramDeliveryLogEntry[]>
  testTelegramBot: (override?: TelegramConnectionOverride) => Promise<TelegramTestBotResult>
  discoverTelegramChats: (
    override?: TelegramConnectionOverride
  ) => Promise<TelegramDiscoverChatsResult>
  sendTelegramTest: (payload?: TelegramTestSendPayload) => Promise<TelegramTestSendResult>
}

let inited = false
let unsubSettings: (() => void) | null = null
let unsubMeta: (() => void) | null = null
let unsubLru: (() => void) | null = null
let unsubProxies: (() => void) | null = null
let unsubBilling: (() => void) | null = null
let unsubRates: (() => void) | null = null
let unsubCollectorState: (() => void) | null = null
let unsubCollectorConfig: (() => void) | null = null
let unsubVtApiState: (() => void) | null = null
let unsubVtApiRecords: (() => void) | null = null
let unsubVtSaState: (() => void) | null = null
let unsubVtSaRecords: (() => void) | null = null
let unsubTwoFa: (() => void) | null = null
let unsubSavedAddresses: (() => void) | null = null
let unsubRunningBrowsers: (() => void) | null = null
let unsubSplitDock: (() => void) | null = null
let unsubTelegramConfig: (() => void) | null = null
let unsubTelegramLogs: (() => void) | null = null

function readInitialSidebarDensity(): 'card' | 'compact' {
  try {
    return window.localStorage.getItem('cd-sidebar-density') === 'compact' ? 'compact' : 'card'
  } catch {
    return 'card'
  }
}

function readInitialVtCredBarOpen(): boolean {
  try {
    return window.localStorage.getItem('cd-vt-cred-bar-open') === '1'
  } catch {
    return false
  }
}

export const useCloudDockStore = create<CloudDockState>((set, get) => ({
  initialized: false,
  activeView: 'workbench',
  overlayModalSources: {},
  overlayModalOpen: false,
  proxyPickerSessionId: null,
  twoFaDrawerOpen: false,
  addressDrawerOpen: false,
  sidebarExpanded: false,
  sidebarDensity: readInitialSidebarDensity(),
  quickJumpOpen: false,
  vtCredBarOpen: readInitialVtCredBarOpen(),
  splitDockActive: false,
  returnToSplitDockOnWorkbench: false,
  settings: { ...DEFAULT_CLOUDDOCK_SETTINGS },
  accountMeta: {},
  proxies: [],
  lru: {
    liveSessionIds: [],
    activeSessionId: null,
    maxActive: DEFAULT_CLOUDDOCK_SETTINGS.lruMaxActive,
    estimatedMemoryMb: 140
  },
  billing: {},
  exchangeRates: { ...DEFAULT_EXCHANGE_RATES_SNAPSHOT, rates: { ...DEFAULT_EXCHANGE_RATES_SNAPSHOT.rates } },
  collectorConfig: { ...DEFAULT_COLLECTOR_CONFIG },
  vtApiState: null,
  vtApiRecords: {},
  vtSaState: null,
  vtSaRecords: {},
  twoFaItems: [],
  savedAddresses: [],
  runningBrowsers: [],
  telegramConfig: { ...DEFAULT_TELEGRAM_NOTIFY_CONFIG, targets: [] },
  telegramLogs: [],
  collectorState: {
    running: false,
    startedAt: null,
    finishedAt: null,
    nextScheduledAt: null,
    totalCount: 0,
    processedCount: 0,
    okCount: 0,
    needLoginCount: 0,
    skippedProxyCount: 0,
    failedCount: 0,
    activeAccountNames: [],
    activeSessionIds: [],
    recentLogs: [],
    flaggedAccounts: []
  },

  init: async () => {
    if (inited) return
    inited = true
    try {
      unsubSettings = window.api.cloudDock.settings.onChanged((settings) => {
        set((state) => ({
          settings,
          sidebarDensity: settings.sidebarDensity ?? state.sidebarDensity,
          vtCredBarOpen:
            typeof settings.vtCredBarDefaultOpen === 'boolean'
              ? settings.vtCredBarDefaultOpen
              : state.vtCredBarOpen
        }))
      })
      unsubMeta = window.api.cloudDock.accounts.onMetaChanged((accountMeta) => {
        set({ accountMeta })
      })
      unsubLru = window.api.cloudDock.lru.onChanged((lru) => {
        set({ lru })
      })
      unsubProxies = window.api.cloudDock.proxyPool.onChanged((proxies) => {
        set({ proxies })
      })
      unsubBilling = window.api.cloudDock.billing.onChanged((billing) => {
        set({ billing })
      })
      unsubRates = window.api.cloudDock.billing.onExchangeRatesChanged((exchangeRates) => {
        set({ exchangeRates })
      })
      unsubCollectorState = window.api.cloudDock.collector.onStateChanged((collectorState) => {
        set({ collectorState })
      })
      unsubCollectorConfig = window.api.cloudDock.collector.onConfigChanged((collectorConfig) => {
        set({ collectorConfig })
      })
      unsubVtApiState = window.api.cloudDock.vtApi.onStateChanged((vtApiState) => {
        set({ vtApiState })
      })
      unsubVtApiRecords = window.api.cloudDock.vtApi.onRecordsChanged((vtApiRecords) => {
        set({ vtApiRecords })
      })
      unsubVtSaState = window.api.cloudDock.vtSa.onStateChanged((vtSaState) => {
        set({ vtSaState })
      })
      unsubVtSaRecords = window.api.cloudDock.vtSa.onRecordsChanged((vtSaRecords) => {
        set({ vtSaRecords })
      })
      unsubTwoFa = window.api.cloudDock.twoFa.onChanged((twoFaItems) => {
        set({ twoFaItems })
      })
      unsubSavedAddresses = window.api.cloudDock.address.onSavedChanged((savedAddresses) => {
        set({ savedAddresses })
      })
      unsubRunningBrowsers = window.api.cloudDock.antiLeak.onRunningChanged((runningBrowsers) => {
        set({ runningBrowsers })
      })
      unsubSplitDock = window.api.cloudDock.antiLeak.onSplitDockChanged((st) => {
        set({ splitDockActive: Boolean(st?.active) })
      })
      unsubTelegramConfig = window.api.cloudDock.telegram.onConfigChanged((telegramConfig) => {
        set({ telegramConfig })
      })
      unsubTelegramLogs = window.api.cloudDock.telegram.onLogsChanged((telegramLogs) => {
        set({ telegramLogs })
      })
      const [boot, splitState] = await Promise.all([
        window.api.cloudDock.bootstrap(),
        window.api.cloudDock.antiLeak.getSplitDock().catch(() => ({
          active: false,
          dockWidth: 380,
          rightBounds: null
        }))
      ])
      set({
        initialized: true,
        splitDockActive: Boolean(splitState?.active),
        settings: boot.settings,
        sidebarDensity: boot.settings.sidebarDensity ?? readInitialSidebarDensity(),
        vtCredBarOpen:
          typeof boot.settings.vtCredBarDefaultOpen === 'boolean'
            ? boot.settings.vtCredBarDefaultOpen
            : readInitialVtCredBarOpen(),
        accountMeta: boot.accountMeta,
        proxies: boot.proxies,
        lru: boot.lru,
        billing: boot.billing,
        exchangeRates: boot.exchangeRates ?? DEFAULT_EXCHANGE_RATES_SNAPSHOT,
        collectorConfig: boot.collectorConfig,
        collectorState: boot.collectorState,
        vtApiState: boot.vtApiState ?? null,
        vtApiRecords: boot.vtApiRecords ?? {},
        vtSaState: boot.vtSaState ?? null,
        vtSaRecords: boot.vtSaRecords ?? {},
        twoFaItems: boot.twoFaItems ?? [],
        savedAddresses: boot.savedAddresses ?? [],
        runningBrowsers: boot.runningBrowsers ?? [],
        telegramConfig: boot.telegramConfig ?? { ...DEFAULT_TELEGRAM_NOTIFY_CONFIG, targets: [] },
        telegramLogs: boot.telegramLogs ?? []
      })
    } catch (error) {
      inited = false
      unsubSettings?.()
      unsubMeta?.()
      unsubLru?.()
      unsubProxies?.()
      unsubBilling?.()
      unsubRates?.()
      unsubCollectorState?.()
      unsubCollectorConfig?.()
      unsubVtApiState?.()
      unsubVtApiRecords?.()
      unsubVtSaState?.()
      unsubVtSaRecords?.()
      unsubTwoFa?.()
      unsubSavedAddresses?.()
      unsubRunningBrowsers?.()
      unsubSplitDock?.()
      unsubTelegramConfig?.()
      unsubTelegramLogs?.()
      console.error('[clouddock] 初始化失败:', error)
    }
  },

  refreshBootstrap: async () => {
    const boot = await window.api.cloudDock.bootstrap()
    set({
      initialized: true,
      settings: boot.settings,
      sidebarDensity: boot.settings.sidebarDensity ?? readInitialSidebarDensity(),
      vtCredBarOpen:
        typeof boot.settings.vtCredBarDefaultOpen === 'boolean'
          ? boot.settings.vtCredBarDefaultOpen
          : readInitialVtCredBarOpen(),
      accountMeta: boot.accountMeta,
      proxies: boot.proxies,
      lru: boot.lru,
      billing: boot.billing,
      exchangeRates: boot.exchangeRates ?? DEFAULT_EXCHANGE_RATES_SNAPSHOT,
      collectorConfig: boot.collectorConfig,
      collectorState: boot.collectorState,
      vtApiState: boot.vtApiState ?? null,
      vtApiRecords: boot.vtApiRecords ?? {},
      vtSaState: boot.vtSaState ?? null,
      vtSaRecords: boot.vtSaRecords ?? {},
      twoFaItems: boot.twoFaItems ?? [],
      savedAddresses: boot.savedAddresses ?? [],
      telegramConfig: boot.telegramConfig ?? { ...DEFAULT_TELEGRAM_NOTIFY_CONFIG, targets: [] },
      telegramLogs: boot.telegramLogs ?? []
    })
  },

  setActiveView: (view) => {
    const state = get()
    if (view !== 'workbench' && state.splitDockActive) {
      set({ activeView: view, returnToSplitDockOnWorkbench: true })
      void state.setSplitDock(false, undefined, false)
      return
    }
    if (view === 'workbench' && state.returnToSplitDockOnWorkbench && !state.splitDockActive) {
      set({ activeView: view, returnToSplitDockOnWorkbench: false })
      void state.setSplitDock(true, undefined, false)
      return
    }
    set({ activeView: view })
  },

  setOverlayModalOpen: (open, source = 'default') =>
    set((state) => {
      const prev = Boolean(state.overlayModalSources[source])
      if (prev === open) return state
      const nextSources = { ...state.overlayModalSources }
      if (open) {
        nextSources[source] = true
      } else {
        delete nextSources[source]
      }
      return {
        overlayModalSources: nextSources,
        overlayModalOpen: Object.keys(nextSources).length > 0
      }
    }),

  openProxyPicker: (sessionId) => set({ proxyPickerSessionId: sessionId }),

  closeProxyPicker: () => set({ proxyPickerSessionId: null }),

  setTwoFaDrawerOpen: (open) =>
    set((state) => ({
      twoFaDrawerOpen: open,
      addressDrawerOpen: open ? false : state.addressDrawerOpen
    })),

  toggleTwoFaDrawer: () =>
    set((state) => {
      const next = !state.twoFaDrawerOpen
      return { twoFaDrawerOpen: next, addressDrawerOpen: next ? false : state.addressDrawerOpen }
    }),

  setAddressDrawerOpen: (open) =>
    set((state) => ({
      addressDrawerOpen: open,
      twoFaDrawerOpen: open ? false : state.twoFaDrawerOpen
    })),

  toggleAddressDrawer: () =>
    set((state) => {
      const next = !state.addressDrawerOpen
      return { addressDrawerOpen: next, twoFaDrawerOpen: next ? false : state.twoFaDrawerOpen }
    }),

  setSidebarExpanded: (expanded) => set({ sidebarExpanded: expanded }),

  toggleSidebarExpanded: () => set((state) => ({ sidebarExpanded: !state.sidebarExpanded })),

  setSidebarDensity: (density) => {
    try {
      window.localStorage.setItem('cd-sidebar-density', density)
    } catch {
      // ignore storage errors
    }
    set({ sidebarDensity: density })
    void window.api.cloudDock.settings.update({ sidebarDensity: density }).catch(() => undefined)
  },

  setQuickJumpOpen: (open) => set({ quickJumpOpen: open }),

  toggleQuickJump: () => set((state) => ({ quickJumpOpen: !state.quickJumpOpen })),

  setVtCredBarOpen: (open) => {
    try {
      window.localStorage.setItem('cd-vt-cred-bar-open', open ? '1' : '0')
    } catch {
      // ignore storage errors
    }
    set({ vtCredBarOpen: open })
    void window.api.cloudDock.settings.update({ vtCredBarDefaultOpen: open }).catch(() => undefined)
  },

  toggleVtCredBarOpen: () =>
    set((state) => {
      const next = !state.vtCredBarOpen
      try {
        window.localStorage.setItem('cd-vt-cred-bar-open', next ? '1' : '0')
      } catch {
        // ignore storage errors
      }
      void window.api.cloudDock.settings.update({ vtCredBarDefaultOpen: next }).catch(() => undefined)
      return { vtCredBarOpen: next }
    }),

  updateSettings: async (patch) => {
    const next = await window.api.cloudDock.settings.update(patch)
    set((state) => ({
      settings: next,
      ...(typeof patch.defaultSplitDock === 'boolean' && state.activeView !== 'workbench'
        ? { returnToSplitDockOnWorkbench: patch.defaultSplitDock }
        : {})
    }))
    return next
  },

  updateAccountMeta: async (payload) => {
    const item = await window.api.cloudDock.accounts.updateMeta(payload)
    set((state) => ({
      accountMeta: { ...state.accountMeta, [item.sessionId]: item }
    }))
    return item
  },

  togglePin: async (sessionId) => {
    const item = await window.api.cloudDock.accounts.togglePin(sessionId)
    set((state) => ({
      accountMeta: { ...state.accountMeta, [item.sessionId]: item }
    }))
    return item
  },

  batchImportAccounts: async (payload) => {
    return window.api.cloudDock.accounts.batchImport(payload)
  },

  sleepInactive: async () => {
    return window.api.cloudDock.lru.sleepInactive()
  },

  sleepSession: async (sessionId) => {
    return window.api.cloudDock.lru.sleepSession(sessionId)
  },

  refreshProxies: async () => {
    const proxies = await window.api.cloudDock.proxyPool.list()
    set({ proxies })
    return proxies
  },

  batchImportProxies: async (payload) => {
    return window.api.cloudDock.proxyPool.batchImport(payload)
  },

  updateProxy: async (payload) => {
    return window.api.cloudDock.proxyPool.update(payload)
  },

  deleteProxy: async (proxyId) => {
    return window.api.cloudDock.proxyPool.delete(proxyId)
  },

  batchDeleteProxies: async (proxyIds) => {
    return window.api.cloudDock.proxyPool.batchDelete(proxyIds)
  },

  bindProxyToSession: async (payload) => {
    return window.api.cloudDock.proxyPool.bindSession(payload)
  },

  autoMatchProxies: async (payload) => {
    return window.api.cloudDock.proxyPool.autoMatch(payload)
  },

  testProxyOne: async (proxyId) => {
    return window.api.cloudDock.proxyPool.testOne(proxyId)
  },

  testProxyAll: async () => {
    return window.api.cloudDock.proxyPool.testAll()
  },

  rotateSessionIp: async (sessionId) => {
    return window.api.cloudDock.proxyPool.rotateSessionIp(sessionId)
  },

  simulateProxyStatus: async (proxyId, status) => {
    return window.api.cloudDock.proxyPool.simulateStatus(proxyId, status)
  },

  getSessionEnv: async (sessionId) => {
    return window.api.cloudDock.antiLeak.getSessionEnv(sessionId)
  },

  inspectExternalKernel: async (customPath) => {
    return window.api.cloudDock.antiLeak.inspectKernel(customPath)
  },

  launchExternalBrowser: async (payload) => {
    return window.api.cloudDock.antiLeak.launchExternal(payload)
  },

  closeExternalBrowser: async (sessionId) => {
    return window.api.cloudDock.antiLeak.closeExternal(sessionId)
  },

  closeAllExternalBrowsers: async () => {
    return window.api.cloudDock.antiLeak.closeAllExternal()
  },

  focusExternalBrowser: async (sessionId) => {
    return window.api.cloudDock.antiLeak.focusExternal(sessionId)
  },

  syncFrontmostBrowsers: async () => {
    const list = await window.api.cloudDock.antiLeak.syncFrontmost()
    if (Array.isArray(list)) {
      set({ runningBrowsers: list })
      return list
    }
    return get().runningBrowsers
  },

  openUrlInExternalBrowser: async (payload) => {
    return window.api.cloudDock.antiLeak.openUrlInExternal(payload)
  },

  arrangeExternalWindows: async (mode) => {
    return window.api.cloudDock.antiLeak.arrangeWindows(mode)
  },

  setSplitDock: async (enabled, preferredSessionId, persist = true) => {
    if (enabled) {
      set({ activeView: 'workbench', returnToSplitDockOnWorkbench: false })
    } else if (persist) {
      set({ returnToSplitDockOnWorkbench: false })
    }
    const st = await window.api.cloudDock.antiLeak.setSplitDock(
      enabled,
      preferredSessionId,
      persist
    )
    set({ splitDockActive: Boolean(st?.active) })
    return st
  },

  snapRightBrowser: async (sessionId) => {
    return window.api.cloudDock.antiLeak.snapRightBrowser(sessionId)
  },

  migrateLegacyCookies: async (sessionId) => {
    return window.api.cloudDock.antiLeak.migrateLegacyCookies(sessionId)
  },

  syncExternalCookies: async (sessionId) => {
    return window.api.cloudDock.antiLeak.syncExternalCookies(sessionId)
  },

  importRawCookies: async (payload) => {
    return window.api.cloudDock.antiLeak.importRawCookies(payload)
  },

  toggleTranslateExternalPage: async (preferredSessionId) => {
    return window.api.cloudDock.antiLeak.toggleTranslatePage(preferredSessionId)
  },

  readActivePageBilling: async (sessionId) => {
    return window.api.cloudDock.billing.readActivePage(sessionId)
  },

  manualUpsertBilling: async (payload) => {
    return window.api.cloudDock.billing.manualUpsert(payload)
  },

  exportBillingCsv: async () => {
    return window.api.cloudDock.billing.exportCsv()
  },

  listBillingHistory: async (sessionId) => {
    return window.api.cloudDock.billing.listHistory(sessionId)
  },

  refreshExchangeRates: async () => {
    const res = await window.api.cloudDock.billing.refreshExchangeRates()
    if (res.snapshot) set({ exchangeRates: res.snapshot })
    return res
  },

  updateExchangeRates: async (patch) => {
    const snap = await window.api.cloudDock.billing.updateExchangeRates(patch)
    set({ exchangeRates: snap })
    return snap
  },

  updateCollectorConfig: async (patch) => {
    const collectorConfig = await window.api.cloudDock.collector.updateConfig(patch)
    set({ collectorConfig })
    return collectorConfig
  },

  startCollectorNow: async (payload) => {
    const collectorState = await window.api.cloudDock.collector.startNow(payload)
    set({ collectorState })
    return collectorState
  },

  stopCollector: async () => {
    const collectorState = await window.api.cloudDock.collector.stop()
    set({ collectorState })
    return collectorState
  },

  clearCollectorLogs: async () => {
    const collectorState = await window.api.cloudDock.collector.clearLogs()
    set({ collectorState })
    return collectorState
  },

  startVtApi: async (sessionId) => {
    const res = await window.api.cloudDock.vtApi.start(sessionId)
    if (res.state !== undefined) set({ vtApiState: res.state })
    return res
  },

  resumeVtApi: async (taskId) => {
    const res = await window.api.cloudDock.vtApi.resume(taskId)
    if (res.state !== undefined) set({ vtApiState: res.state })
    return res
  },

  retryVtApiCreate: async (taskId) => {
    const res = await window.api.cloudDock.vtApi.retryCreate(taskId)
    if (res.state !== undefined) set({ vtApiState: res.state })
    return res
  },

  reverifyVtApi: async (taskId) => {
    const res = await window.api.cloudDock.vtApi.reverify(taskId)
    if (res.state !== undefined) set({ vtApiState: res.state })
    return res
  },

  cancelVtApi: async (taskId) => {
    const res = await window.api.cloudDock.vtApi.cancel(taskId)
    if (res.state !== undefined) set({ vtApiState: res.state })
    return res
  },

  dismissVtApi: async () => {
    const res = await window.api.cloudDock.vtApi.dismiss()
    if (res.ok) set({ vtApiState: null })
    return res
  },

  openVtApiKeyDetails: async (sessionId) => {
    return window.api.cloudDock.vtApi.openKeyDetails(sessionId)
  },

  recordVtApiManualTest: async (payload) => {
    const res = await window.api.cloudDock.vtApi.recordManualTest(payload)
    if (res.state !== undefined) set({ vtApiState: res.state })
    return res
  },

  removeVtApiRecord: async (sessionId) => {
    return window.api.cloudDock.vtApi.removeRecord(sessionId)
  },

  startVtSa: async (sessionId) => {
    const res = await window.api.cloudDock.vtSa.start(sessionId)
    if (res.state !== undefined) set({ vtSaState: res.state })
    return res
  },

  startVtSaAutoBatch: async (payload) => {
    const res = await window.api.cloudDock.vtSa.startAutoBatch(payload)
    if (res.state !== undefined) set({ vtSaState: res.state })
    return res
  },

  resumeVtSa: async (taskId) => {
    const res = await window.api.cloudDock.vtSa.resume(taskId)
    if (res.state !== undefined) set({ vtSaState: res.state })
    return res
  },

  recheckVtSaReadback: async (taskId) => {
    const res = await window.api.cloudDock.vtSa.recheckReadback(taskId)
    if (res.state !== undefined) set({ vtSaState: res.state })
    return res
  },

  cancelVtSa: async (taskId) => {
    const res = await window.api.cloudDock.vtSa.cancel(taskId)
    if (res.state !== undefined) set({ vtSaState: res.state })
    return res
  },

  dismissVtSa: async () => {
    const res = await window.api.cloudDock.vtSa.dismiss()
    if (res.state !== undefined) set({ vtSaState: res.state })
    return res
  },

  revealVtSaInFinder: async (payload) => {
    return window.api.cloudDock.vtSa.revealInFinder(payload)
  },

  openVtSaOutputDir: async (payload) => {
    return window.api.cloudDock.vtSa.openOutputDir(payload)
  },

  openVtSaKeysConsole: async (payload) => {
    return window.api.cloudDock.vtSa.openKeysConsole(payload)
  },

  testVtSaCall: async (payload) => {
    const res = await window.api.cloudDock.vtSa.testCall(payload)
    if (res.state !== undefined) set({ vtSaState: res.state })
    return res
  },

  cancelVtSaTestCall: async () => {
    return window.api.cloudDock.vtSa.cancelTestCall()
  },

  copyVtSaForNewApi: async (payload) => {
    return window.api.cloudDock.vtSa.copyForNewApi(payload)
  },

  removeVtSaRecord: async (payload) => {
    return window.api.cloudDock.vtSa.removeRecord(payload)
  },

  clearVtSaRecords: async (payload) => {
    return window.api.cloudDock.vtSa.clearRecords(payload)
  },

  pruneMissingVtSa: async (sessionId) => {
    return window.api.cloudDock.vtSa.pruneMissing(sessionId)
  },

  refreshTwoFa: async () => {
    const twoFaItems = await window.api.cloudDock.twoFa.list()
    set({ twoFaItems })
    return twoFaItems
  },

  previewTwoFa: async (payload) => {
    return window.api.cloudDock.twoFa.preview(payload)
  },

  createTwoFa: async (payload) => {
    const res = await window.api.cloudDock.twoFa.create(payload)
    if (res.items) set({ twoFaItems: res.items })
    return res
  },

  updateTwoFa: async (payload) => {
    const res = await window.api.cloudDock.twoFa.update(payload)
    if (res.items) set({ twoFaItems: res.items })
    return res
  },

  deleteTwoFa: async (id) => {
    const res = await window.api.cloudDock.twoFa.delete(id)
    if (res.items) set({ twoFaItems: res.items })
    return res
  },

  revealTwoFaSecret: async (id) => {
    return window.api.cloudDock.twoFa.revealSecret(id)
  },

  batchImportTwoFa: async (payload) => {
    const res = await window.api.cloudDock.twoFa.batchImport(payload)
    if (res.items) set({ twoFaItems: res.items })
    return res
  },

  exportTwoFaUris: async () => {
    return window.api.cloudDock.twoFa.exportUris()
  },

  fillActiveTwoFa: async (id, preferredSessionId) => {
    return window.api.cloudDock.twoFa.fillActive(id, preferredSessionId)
  },

  fillTwoFaCode: async (code, preferredSessionId) => {
    return window.api.cloudDock.twoFa.fillCode(code, preferredSessionId)
  },

  listAddressCountries: async () => {
    return window.api.cloudDock.address.listCountries()
  },

  generateAddress: async (payload) => {
    return window.api.cloudDock.address.generate(payload)
  },

  generateAddressByIp: async (payload) => {
    return window.api.cloudDock.address.generateByIp(payload)
  },

  refreshSavedAddresses: async () => {
    const savedAddresses = await window.api.cloudDock.address.listSaved()
    set({ savedAddresses })
    return savedAddresses
  },

  createSavedAddress: async (payload) => {
    const res = await window.api.cloudDock.address.createSaved(payload)
    if (res.items) set({ savedAddresses: res.items })
    return res
  },

  updateSavedAddress: async (payload) => {
    const res = await window.api.cloudDock.address.updateSaved(payload)
    if (res.items) set({ savedAddresses: res.items })
    return res
  },

  deleteSavedAddress: async (id) => {
    const res = await window.api.cloudDock.address.deleteSaved(id)
    if (res.items) set({ savedAddresses: res.items })
    return res
  },

  fillAddressText: async (text, preferredSessionId, fieldHint) => {
    return window.api.cloudDock.address.fillText(text, preferredSessionId, fieldHint)
  },

  updateTelegramConfig: async (payload) => {
    const telegramConfig = await window.api.cloudDock.telegram.updateConfig(payload)
    set({ telegramConfig })
    return telegramConfig
  },

  clearTelegramLogs: async () => {
    const telegramLogs = await window.api.cloudDock.telegram.clearLogs()
    set({ telegramLogs })
    return telegramLogs
  },

  testTelegramBot: async (override) => {
    return window.api.cloudDock.telegram.testBot(override)
  },

  discoverTelegramChats: async (override) => {
    return window.api.cloudDock.telegram.discoverChats(override)
  },

  sendTelegramTest: async (payload) => {
    return window.api.cloudDock.telegram.sendTest(payload)
  }
}))

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unsubSettings?.()
    unsubMeta?.()
    unsubLru?.()
    unsubProxies?.()
    unsubBilling?.()
    unsubRates?.()
    unsubCollectorState?.()
    unsubCollectorConfig?.()
    unsubVtApiState?.()
    unsubVtApiRecords?.()
    unsubVtSaState?.()
    unsubVtSaRecords?.()
    unsubTwoFa?.()
    unsubSavedAddresses?.()
    unsubRunningBrowsers?.()
    unsubSplitDock?.()
    unsubTelegramConfig?.()
    unsubTelegramLogs?.()
    inited = false
  })
}
