import { ipcRenderer, type IpcRendererEvent } from 'electron'
import {
  ANTI_LEAK_CHANNELS,
  BILLING_CHANNELS,
  CLOUDDOCK_CHANNELS,
  COLLECTOR_CHANNELS,
  PROXY_POOL_CHANNELS,
  VT_API_CHANNELS,
  type AccountMeta,
  type AutoMatchProxiesPayload,
  type AutoMatchProxiesResult,
  type BatchImportAccountsPayload,
  type BatchImportAccountsResult,
  type BatchImportProxiesPayload,
  type BatchImportProxiesResult,
  type BillingHistoryEntry,
  type BillingSnapshot,
  type BindProxyPayload,
  type BindProxyResult,
  type CloudDockBootstrapSnapshot,
  type CloudDockSettings,
  type CollectorConfig,
  type CollectorRunState,
  type CollectorStartPayload,
  type CollectorWebhookTestResult,
  type ExchangeRatesSnapshot,
  type ExportBillingCsvResult,
  type ExternalKernelCheckResult,
  type ImportRawCookiesPayload,
  type ImportRawCookiesResult,
  type LaunchExternalBrowserPayload,
  type LaunchExternalBrowserResult,
  type LruLifecycleSnapshot,
  type ManualUpsertBillingPayload,
  type ProxyHealthStatus,
  type ProxyPoolItem,
  type ProxyProbeResult,
  type QuickLinkItem,
  type ReadActivePageBillingResult,
  type RefreshExchangeRatesResult,
  type SessionEnvProfile,
  type SyncExternalCookiesResult,
  type UpdateAccountMetaPayload,
  type UpdateProxyPayload,
  type VtApiActionResult,
  type VtApiCredentialRecord,
  type VtApiRecordManualTestPayload,
  type VtApiTaskState
} from '../../shared/modules'

export interface CloudDockPreloadApi {
  bootstrap: () => Promise<CloudDockBootstrapSnapshot>
  toggleTranslateActive: () => Promise<{ ok: boolean; mode: 'translated' | 'original' }>
  showQuickLinksMenu: (payload: {
    items: QuickLinkItem[]
    x?: number
    y?: number
  }) => Promise<
    | { action: 'open'; link: QuickLinkItem }
    | { action: 'add' }
    | { action: 'manage' }
    | null
  >
  getWindowFullscreen: () => Promise<boolean>
  onWindowFullscreenChanged: (callback: (isFullScreen: boolean) => void) => () => void
  settings: {
    get: () => Promise<CloudDockSettings>
    update: (patch: Partial<CloudDockSettings>) => Promise<CloudDockSettings>
    onChanged: (callback: (settings: CloudDockSettings) => void) => () => void
  }
  accounts: {
    listMeta: () => Promise<Record<string, AccountMeta>>
    updateMeta: (payload: UpdateAccountMetaPayload) => Promise<AccountMeta>
    togglePin: (sessionId: string) => Promise<AccountMeta>
    batchImport: (payload: BatchImportAccountsPayload) => Promise<BatchImportAccountsResult>
    onMetaChanged: (callback: (metaMap: Record<string, AccountMeta>) => void) => () => void
  }
  lru: {
    getSnapshot: () => Promise<LruLifecycleSnapshot>
    sleepInactive: () => Promise<number>
    sleepSession: (sessionId: string) => Promise<boolean>
    onChanged: (callback: (snapshot: LruLifecycleSnapshot) => void) => () => void
  }
  proxyPool: {
    list: () => Promise<ProxyPoolItem[]>
    batchImport: (payload: BatchImportProxiesPayload) => Promise<BatchImportProxiesResult>
    update: (payload: UpdateProxyPayload) => Promise<ProxyPoolItem>
    delete: (proxyId: string) => Promise<void>
    batchDelete: (proxyIds: string[]) => Promise<number>
    bindSession: (payload: BindProxyPayload) => Promise<BindProxyResult>
    autoMatch: (payload?: AutoMatchProxiesPayload) => Promise<AutoMatchProxiesResult>
    testOne: (proxyId: string) => Promise<ProxyProbeResult>
    testAll: () => Promise<ProxyProbeResult[]>
    simulateStatus: (proxyId: string, status: ProxyHealthStatus) => Promise<ProxyPoolItem>
    onChanged: (callback: (items: ProxyPoolItem[]) => void) => () => void
  }
  antiLeak: {
    getSessionEnv: (sessionId: string) => Promise<SessionEnvProfile>
    inspectKernel: (customPath?: string) => Promise<ExternalKernelCheckResult>
    launchExternal: (payload: LaunchExternalBrowserPayload) => Promise<LaunchExternalBrowserResult>
    syncExternalCookies: (sessionId: string) => Promise<SyncExternalCookiesResult>
    importRawCookies: (payload: ImportRawCookiesPayload) => Promise<ImportRawCookiesResult>
    onCookiesSynced: (callback: (result: SyncExternalCookiesResult) => void) => () => void
  }
  billing: {
    listLatest: () => Promise<Record<string, BillingSnapshot>>
    listHistory: (sessionId?: string) => Promise<BillingHistoryEntry[]>
    readActivePage: (sessionId: string) => Promise<ReadActivePageBillingResult>
    manualUpsert: (payload: ManualUpsertBillingPayload) => Promise<BillingSnapshot>
    exportCsv: () => Promise<ExportBillingCsvResult>
    getExchangeRates: () => Promise<ExchangeRatesSnapshot>
    refreshExchangeRates: () => Promise<RefreshExchangeRatesResult>
    updateExchangeRates: (patch: Record<string, number>) => Promise<ExchangeRatesSnapshot>
    onExchangeRatesChanged: (callback: (snap: ExchangeRatesSnapshot) => void) => () => void
    onChanged: (callback: (map: Record<string, BillingSnapshot>) => void) => () => void
  }
  collector: {
    getConfig: () => Promise<CollectorConfig>
    updateConfig: (patch: Partial<CollectorConfig>) => Promise<CollectorConfig>
    getState: () => Promise<CollectorRunState>
    startNow: (payload?: CollectorStartPayload) => Promise<CollectorRunState>
    stop: () => Promise<CollectorRunState>
    clearLogs: () => Promise<CollectorRunState>
    testWebhook: (urlOverride?: string) => Promise<CollectorWebhookTestResult>
    onStateChanged: (callback: (state: CollectorRunState) => void) => () => void
    onConfigChanged: (callback: (cfg: CollectorConfig) => void) => () => void
  }
  vtApi: {
    getState: () => Promise<VtApiTaskState | null>
    listRecords: () => Promise<Record<string, VtApiCredentialRecord>>
    start: (sessionId: string) => Promise<VtApiActionResult>
    resume: (taskId: string) => Promise<VtApiActionResult>
    retryCreate: (taskId: string) => Promise<VtApiActionResult>
    reverify: (taskId: string) => Promise<VtApiActionResult>
    cancel: (taskId: string) => Promise<VtApiActionResult>
    dismiss: () => Promise<VtApiActionResult>
    openKeyDetails: (sessionId: string) => Promise<VtApiActionResult>
    recordManualTest: (payload: VtApiRecordManualTestPayload) => Promise<VtApiActionResult>
    onStateChanged: (callback: (state: VtApiTaskState | null) => void) => () => void
    onRecordsChanged: (
      callback: (records: Record<string, VtApiCredentialRecord>) => void
    ) => () => void
  }
}

export function createCloudDockPreloadApi(): CloudDockPreloadApi {
  return {
    bootstrap: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.bootstrap),
    toggleTranslateActive: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.translateActiveToggle),
    showQuickLinksMenu: (payload) =>
      ipcRenderer.invoke(CLOUDDOCK_CHANNELS.showQuickLinksMenu, payload),
    getWindowFullscreen: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.windowFullscreenGet),
    onWindowFullscreenChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, full: boolean): void => callback(full)
      ipcRenderer.on(CLOUDDOCK_CHANNELS.windowFullscreenChanged, listener)
      return () => ipcRenderer.removeListener(CLOUDDOCK_CHANNELS.windowFullscreenChanged, listener)
    },
    settings: {
      get: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.settingsGet),
      update: (patch) => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.settingsUpdate, patch),
      onChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, settings: CloudDockSettings): void => {
          callback(settings)
        }
        ipcRenderer.on(CLOUDDOCK_CHANNELS.settingsChanged, listener)
        return () => ipcRenderer.removeListener(CLOUDDOCK_CHANNELS.settingsChanged, listener)
      }
    },
    accounts: {
      listMeta: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.accountsListMeta),
      updateMeta: (payload) => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.accountsUpdateMeta, payload),
      togglePin: (sessionId) => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.accountsTogglePin, sessionId),
      batchImport: (payload) => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.accountsBatchImport, payload),
      onMetaChanged: (callback) => {
        const listener = (
          _event: IpcRendererEvent,
          metaMap: Record<string, AccountMeta>
        ): void => {
          callback(metaMap)
        }
        ipcRenderer.on(CLOUDDOCK_CHANNELS.accountsMetaChanged, listener)
        return () => ipcRenderer.removeListener(CLOUDDOCK_CHANNELS.accountsMetaChanged, listener)
      }
    },
    lru: {
      getSnapshot: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.lruGetSnapshot),
      sleepInactive: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.lruSleepInactive),
      sleepSession: (sessionId) => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.lruSleepSession, sessionId),
      onChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, snapshot: LruLifecycleSnapshot): void => {
          callback(snapshot)
        }
        ipcRenderer.on(CLOUDDOCK_CHANNELS.lruChanged, listener)
        return () => ipcRenderer.removeListener(CLOUDDOCK_CHANNELS.lruChanged, listener)
      }
    },
    proxyPool: {
      list: () => ipcRenderer.invoke(PROXY_POOL_CHANNELS.list),
      batchImport: (payload) => ipcRenderer.invoke(PROXY_POOL_CHANNELS.batchImport, payload),
      update: (payload) => ipcRenderer.invoke(PROXY_POOL_CHANNELS.update, payload),
      delete: (proxyId) => ipcRenderer.invoke(PROXY_POOL_CHANNELS.delete, proxyId),
      batchDelete: (proxyIds) => ipcRenderer.invoke(PROXY_POOL_CHANNELS.batchDelete, proxyIds),
      bindSession: (payload) => ipcRenderer.invoke(PROXY_POOL_CHANNELS.bindSession, payload),
      autoMatch: (payload) => ipcRenderer.invoke(PROXY_POOL_CHANNELS.autoMatch, payload),
      testOne: (proxyId) => ipcRenderer.invoke(PROXY_POOL_CHANNELS.testOne, proxyId),
      testAll: () => ipcRenderer.invoke(PROXY_POOL_CHANNELS.testAll),
      simulateStatus: (proxyId, status) =>
        ipcRenderer.invoke(PROXY_POOL_CHANNELS.simulateStatus, { proxyId, status }),
      onChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, items: ProxyPoolItem[]): void => {
          callback(items)
        }
        ipcRenderer.on(PROXY_POOL_CHANNELS.changed, listener)
        return () => ipcRenderer.removeListener(PROXY_POOL_CHANNELS.changed, listener)
      }
    },
    antiLeak: {
      getSessionEnv: (sessionId) => ipcRenderer.invoke(ANTI_LEAK_CHANNELS.getSessionEnv, sessionId),
      inspectKernel: (customPath) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.inspectKernel, customPath),
      launchExternal: (payload) => ipcRenderer.invoke(ANTI_LEAK_CHANNELS.launchExternal, payload),
      syncExternalCookies: (sessionId) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.syncExternalCookies, sessionId),
      importRawCookies: (payload) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.importRawCookies, payload),
      onCookiesSynced: (callback) => {
        const listener = (_event: IpcRendererEvent, res: SyncExternalCookiesResult): void => {
          callback(res)
        }
        ipcRenderer.on(ANTI_LEAK_CHANNELS.cookiesSynced, listener)
        return () => ipcRenderer.removeListener(ANTI_LEAK_CHANNELS.cookiesSynced, listener)
      }
    },
    billing: {
      listLatest: () => ipcRenderer.invoke(BILLING_CHANNELS.listLatest),
      listHistory: (sessionId) => ipcRenderer.invoke(BILLING_CHANNELS.listHistory, sessionId),
      readActivePage: (sessionId) => ipcRenderer.invoke(BILLING_CHANNELS.readActivePage, sessionId),
      manualUpsert: (payload) => ipcRenderer.invoke(BILLING_CHANNELS.manualUpsert, payload),
      exportCsv: () => ipcRenderer.invoke(BILLING_CHANNELS.exportCsv),
      getExchangeRates: () => ipcRenderer.invoke(BILLING_CHANNELS.getExchangeRates),
      refreshExchangeRates: () => ipcRenderer.invoke(BILLING_CHANNELS.refreshExchangeRates),
      updateExchangeRates: (patch) =>
        ipcRenderer.invoke(BILLING_CHANNELS.updateExchangeRates, patch),
      onExchangeRatesChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, snap: ExchangeRatesSnapshot): void => {
          callback(snap)
        }
        ipcRenderer.on(BILLING_CHANNELS.exchangeRatesChanged, listener)
        return () =>
          ipcRenderer.removeListener(BILLING_CHANNELS.exchangeRatesChanged, listener)
      },
      onChanged: (callback) => {
        const listener = (
          _event: IpcRendererEvent,
          map: Record<string, BillingSnapshot>
        ): void => {
          callback(map)
        }
        ipcRenderer.on(BILLING_CHANNELS.changed, listener)
        return () => ipcRenderer.removeListener(BILLING_CHANNELS.changed, listener)
      }
    },
    collector: {
      getConfig: () => ipcRenderer.invoke(COLLECTOR_CHANNELS.getConfig),
      updateConfig: (patch) => ipcRenderer.invoke(COLLECTOR_CHANNELS.updateConfig, patch),
      getState: () => ipcRenderer.invoke(COLLECTOR_CHANNELS.getState),
      startNow: (payload) => ipcRenderer.invoke(COLLECTOR_CHANNELS.startNow, payload),
      stop: () => ipcRenderer.invoke(COLLECTOR_CHANNELS.stop),
      clearLogs: () => ipcRenderer.invoke(COLLECTOR_CHANNELS.clearLogs),
      testWebhook: (urlOverride) => ipcRenderer.invoke(COLLECTOR_CHANNELS.testWebhook, urlOverride),
      onStateChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, st: CollectorRunState): void => {
          callback(st)
        }
        ipcRenderer.on(COLLECTOR_CHANNELS.stateChanged, listener)
        return () => ipcRenderer.removeListener(COLLECTOR_CHANNELS.stateChanged, listener)
      },
      onConfigChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, cfg: CollectorConfig): void => {
          callback(cfg)
        }
        ipcRenderer.on(COLLECTOR_CHANNELS.configChanged, listener)
        return () => ipcRenderer.removeListener(COLLECTOR_CHANNELS.configChanged, listener)
      }
    },
    vtApi: {
      getState: () => ipcRenderer.invoke(VT_API_CHANNELS.getState),
      listRecords: () => ipcRenderer.invoke(VT_API_CHANNELS.listRecords),
      start: (sessionId) => ipcRenderer.invoke(VT_API_CHANNELS.start, sessionId),
      resume: (taskId) => ipcRenderer.invoke(VT_API_CHANNELS.resume, taskId),
      retryCreate: (taskId) => ipcRenderer.invoke(VT_API_CHANNELS.retryCreate, taskId),
      reverify: (taskId) => ipcRenderer.invoke(VT_API_CHANNELS.reverify, taskId),
      cancel: (taskId) => ipcRenderer.invoke(VT_API_CHANNELS.cancel, taskId),
      dismiss: () => ipcRenderer.invoke(VT_API_CHANNELS.dismiss),
      openKeyDetails: (sessionId) => ipcRenderer.invoke(VT_API_CHANNELS.openKeyDetails, sessionId),
      recordManualTest: (payload) => ipcRenderer.invoke(VT_API_CHANNELS.recordManualTest, payload),
      onStateChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, state: VtApiTaskState | null): void => {
          callback(state)
        }
        ipcRenderer.on(VT_API_CHANNELS.stateChanged, listener)
        return () => ipcRenderer.removeListener(VT_API_CHANNELS.stateChanged, listener)
      },
      onRecordsChanged: (callback) => {
        const listener = (
          _event: IpcRendererEvent,
          records: Record<string, VtApiCredentialRecord>
        ): void => {
          callback(records)
        }
        ipcRenderer.on(VT_API_CHANNELS.recordsChanged, listener)
        return () => ipcRenderer.removeListener(VT_API_CHANNELS.recordsChanged, listener)
      }
    }
  }
}
