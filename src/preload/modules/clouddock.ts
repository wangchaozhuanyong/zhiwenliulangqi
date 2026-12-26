import { ipcRenderer, type IpcRendererEvent } from 'electron'
import {
  ADDRESS_CHANNELS,
  ANTI_LEAK_CHANNELS,
  BILLING_CHANNELS,
  CLOUDDOCK_CHANNELS,
  COLLECTOR_CHANNELS,
  PROXY_POOL_CHANNELS,
  TELEGRAM_CHANNELS,
  TWO_FA_CHANNELS,
  VT_API_CHANNELS,
  VT_SA_CHANNELS,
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
  type CleanupOrphanPartitionsResult,
  type CloseExternalBrowserResult,
  type CloudDockBootstrapSnapshot,
  type CloudDockSettings,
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
  type QuickLinkItem,
  type ReadActivePageBillingResult,
  type RunningBrowserWindowInfo,
  type RefreshExchangeRatesResult,
  type RevealTwoFaSecretResult,
  type RotateSessionIpResult,
  type SavedAddressActionResult,
  type SavedAddressRecord,
  type SessionEnvProfile,
  type SplitDockState,
  type StorageDiagnosticsSnapshot,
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
  type VaultExportPayload,
  type VaultExportResult,
  type VaultImportPayload,
  type VaultImportResult,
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
    inspectPartitions: () => Promise<StorageDiagnosticsSnapshot>
    cleanupOrphanPartitions: () => Promise<CleanupOrphanPartitionsResult>
    exportVault: (payload: VaultExportPayload) => Promise<VaultExportResult>
    importVault: (payload: VaultImportPayload) => Promise<VaultImportResult>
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
    rotateSessionIp: (sessionId: string) => Promise<RotateSessionIpResult>
    simulateStatus: (proxyId: string, status: ProxyHealthStatus) => Promise<ProxyPoolItem>
    onChanged: (callback: (items: ProxyPoolItem[]) => void) => () => void
  }
  antiLeak: {
    getSessionEnv: (sessionId: string) => Promise<SessionEnvProfile>
    inspectKernel: (customPath?: string) => Promise<ExternalKernelCheckResult>
    launchExternal: (payload: LaunchExternalBrowserPayload) => Promise<LaunchExternalBrowserResult>
    listRunning: () => Promise<RunningBrowserWindowInfo[]>
    syncFrontmost: () => Promise<RunningBrowserWindowInfo[]>
    closeExternal: (sessionId: string) => Promise<CloseExternalBrowserResult>
    closeAllExternal: () => Promise<CloseExternalBrowserResult>
    focusExternal: (sessionId: string) => Promise<boolean>
    openUrlInExternal: (payload: OpenUrlInExternalPayload) => Promise<OpenUrlInExternalResult>
    arrangeWindows: (mode: ArrangeExternalWindowsMode) => Promise<ArrangeExternalWindowsResult>
    setSplitDock: (
      enabled: boolean,
      preferredSessionId?: string,
      persist?: boolean
    ) => Promise<SplitDockState>
    getSplitDock: () => Promise<SplitDockState>
    snapRightBrowser: (sessionId?: string) => Promise<boolean>
    migrateLegacyCookies: (sessionId: string) => Promise<MigrateLegacyCookiesResult>
    syncExternalCookies: (sessionId: string) => Promise<SyncExternalCookiesResult>
    importRawCookies: (payload: ImportRawCookiesPayload) => Promise<ImportRawCookiesResult>
    toggleTranslatePage: (
      preferredSessionId?: string | null
    ) => Promise<ToggleTranslateExternalPageResult>
    onCookiesSynced: (callback: (result: SyncExternalCookiesResult) => void) => () => void
    onRunningChanged: (callback: (items: RunningBrowserWindowInfo[]) => void) => () => void
    onSplitDockChanged: (callback: (state: SplitDockState) => void) => () => void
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
    removeRecord: (sessionId: string) => Promise<VtApiActionResult>
    onStateChanged: (callback: (state: VtApiTaskState | null) => void) => () => void
    onRecordsChanged: (
      callback: (records: Record<string, VtApiCredentialRecord>) => void
    ) => () => void
  }
  vtSa: {
    getState: () => Promise<VtSaTaskState | null>
    listRecords: () => Promise<Record<string, VtSaCredentialRecord[]>>
    start: (sessionId: string) => Promise<VtSaActionResult>
    startAutoBatch: (payload: VtSaStartAutoBatchPayload) => Promise<VtSaActionResult>
    resume: (taskId: string) => Promise<VtSaActionResult>
    recheckReadback: (taskId: string) => Promise<VtSaActionResult>
    cancel: (taskId: string) => Promise<VtSaActionResult>
    dismiss: () => Promise<VtSaActionResult>
    revealInFinder: (payload: VtSaRevealFilePayload) => Promise<VtSaActionResult>
    openOutputDir: (payload: VtSaOpenOutputDirPayload) => Promise<VtSaActionResult>
    openKeysConsole: (payload: VtSaOpenConsolePayload) => Promise<VtSaActionResult>
    testCall: (payload: VtSaTestCallPayload) => Promise<VtSaActionResult>
    cancelTestCall: () => Promise<VtSaActionResult>
    copyForNewApi: (payload: VtSaCopyNewApiPayload) => Promise<VtSaCopyNewApiResult>
    removeRecord: (payload: VtSaRemoveRecordPayload) => Promise<VtSaActionResult>
    clearRecords: (payload: VtSaClearRecordsPayload) => Promise<VtSaActionResult>
    pruneMissing: (sessionId?: string) => Promise<VtSaPruneMissingResult>
    onStateChanged: (callback: (state: VtSaTaskState | null) => void) => () => void
    onRecordsChanged: (
      callback: (records: Record<string, VtSaCredentialRecord[]>) => void
    ) => () => void
  }
  twoFa: {
    list: () => Promise<TwoFaLiveItem[]>
    preview: (payload: PreviewTwoFaPayload) => Promise<PreviewTwoFaResult>
    create: (payload: CreateTwoFaPayload) => Promise<TwoFaActionResult>
    update: (payload: UpdateTwoFaPayload) => Promise<TwoFaActionResult>
    delete: (id: string) => Promise<TwoFaActionResult>
    revealSecret: (id: string) => Promise<RevealTwoFaSecretResult>
    batchImport: (payload: BatchImportTwoFaPayload) => Promise<BatchImportTwoFaResult>
    exportUris: () => Promise<ExportTwoFaResult>
    fillActive: (id: string, preferredSessionId?: string | null) => Promise<FillTwoFaResult>
    fillCode: (code: string, preferredSessionId?: string | null) => Promise<FillTwoFaResult>
    onChanged: (callback: (items: TwoFaLiveItem[]) => void) => () => void
  }
  address: {
    listCountries: () => Promise<AddressCountryOption[]>
    generate: (payload?: GenerateAddressPayload) => Promise<AddressProfileData>
    generateByIp: (payload?: GenerateByIpPayload) => Promise<GenerateByIpResult>
    listSaved: () => Promise<SavedAddressRecord[]>
    createSaved: (payload: CreateSavedAddressPayload) => Promise<SavedAddressActionResult>
    updateSaved: (payload: UpdateSavedAddressPayload) => Promise<SavedAddressActionResult>
    deleteSaved: (id: string) => Promise<SavedAddressActionResult>
    fillText: (
      text: string,
      preferredSessionId?: string | null,
      fieldHint?: FillAddressFieldHint
    ) => Promise<FillAddressFieldResult>
    onSavedChanged: (callback: (items: SavedAddressRecord[]) => void) => () => void
  }
  telegram: {
    getConfig: () => Promise<TelegramNotifyConfig>
    updateConfig: (payload: TelegramUpdateConfigPayload) => Promise<TelegramNotifyConfig>
    listLogs: () => Promise<TelegramDeliveryLogEntry[]>
    clearLogs: () => Promise<TelegramDeliveryLogEntry[]>
    testBot: (override?: TelegramConnectionOverride) => Promise<TelegramTestBotResult>
    discoverChats: (override?: TelegramConnectionOverride) => Promise<TelegramDiscoverChatsResult>
    sendTest: (payload?: TelegramTestSendPayload) => Promise<TelegramTestSendResult>
    onConfigChanged: (callback: (cfg: TelegramNotifyConfig) => void) => () => void
    onLogsChanged: (callback: (logs: TelegramDeliveryLogEntry[]) => void) => () => void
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
      inspectPartitions: () => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.storageInspectPartitions),
      cleanupOrphanPartitions: () =>
        ipcRenderer.invoke(CLOUDDOCK_CHANNELS.storageCleanupOrphanPartitions),
      exportVault: (payload) => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.vaultExport, payload),
      importVault: (payload) => ipcRenderer.invoke(CLOUDDOCK_CHANNELS.vaultImport, payload),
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
      rotateSessionIp: (sessionId) =>
        ipcRenderer.invoke(PROXY_POOL_CHANNELS.rotateSessionIp, sessionId),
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
      listRunning: () => ipcRenderer.invoke(ANTI_LEAK_CHANNELS.listRunning),
      syncFrontmost: () => ipcRenderer.invoke(ANTI_LEAK_CHANNELS.syncFrontmost),
      closeExternal: (sessionId) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.closeExternal, sessionId),
      closeAllExternal: () => ipcRenderer.invoke(ANTI_LEAK_CHANNELS.closeAllExternal),
      focusExternal: (sessionId) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.focusExternal, sessionId),
      openUrlInExternal: (payload) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.openUrlInExternal, payload),
      arrangeWindows: (mode) => ipcRenderer.invoke(ANTI_LEAK_CHANNELS.arrangeWindows, mode),
      setSplitDock: (enabled, preferredSessionId, persist) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.setSplitDock, {
          enabled,
          preferredSessionId,
          persist
        }),
      getSplitDock: () => ipcRenderer.invoke(ANTI_LEAK_CHANNELS.getSplitDock),
      snapRightBrowser: (sessionId) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.snapRightBrowser, sessionId),
      migrateLegacyCookies: (sessionId) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.migrateLegacyCookies, sessionId),
      syncExternalCookies: (sessionId) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.syncExternalCookies, sessionId),
      importRawCookies: (payload) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.importRawCookies, payload),
      toggleTranslatePage: (preferredSessionId) =>
        ipcRenderer.invoke(ANTI_LEAK_CHANNELS.toggleTranslatePage, preferredSessionId),
      onCookiesSynced: (callback) => {
        const listener = (_event: IpcRendererEvent, res: SyncExternalCookiesResult): void => {
          callback(res)
        }
        ipcRenderer.on(ANTI_LEAK_CHANNELS.cookiesSynced, listener)
        return () => ipcRenderer.removeListener(ANTI_LEAK_CHANNELS.cookiesSynced, listener)
      },
      onRunningChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, items: RunningBrowserWindowInfo[]): void => {
          callback(items)
        }
        ipcRenderer.on(ANTI_LEAK_CHANNELS.runningChanged, listener)
        return () => ipcRenderer.removeListener(ANTI_LEAK_CHANNELS.runningChanged, listener)
      },
      onSplitDockChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, state: SplitDockState): void => {
          callback(state)
        }
        ipcRenderer.on(ANTI_LEAK_CHANNELS.splitDockChanged, listener)
        return () => ipcRenderer.removeListener(ANTI_LEAK_CHANNELS.splitDockChanged, listener)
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
      removeRecord: (sessionId) => ipcRenderer.invoke(VT_API_CHANNELS.removeRecord, sessionId),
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
    },
    vtSa: {
      getState: () => ipcRenderer.invoke(VT_SA_CHANNELS.getState),
      listRecords: () => ipcRenderer.invoke(VT_SA_CHANNELS.listRecords),
      start: (sessionId) => ipcRenderer.invoke(VT_SA_CHANNELS.start, sessionId),
      startAutoBatch: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.startAutoBatch, payload),
      resume: (taskId) => ipcRenderer.invoke(VT_SA_CHANNELS.resume, taskId),
      recheckReadback: (taskId) => ipcRenderer.invoke(VT_SA_CHANNELS.recheckReadback, taskId),
      cancel: (taskId) => ipcRenderer.invoke(VT_SA_CHANNELS.cancel, taskId),
      dismiss: () => ipcRenderer.invoke(VT_SA_CHANNELS.dismiss),
      revealInFinder: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.revealInFinder, payload),
      openOutputDir: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.openOutputDir, payload),
      openKeysConsole: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.openKeysConsole, payload),
      testCall: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.testCall, payload),
      cancelTestCall: () => ipcRenderer.invoke(VT_SA_CHANNELS.cancelTestCall),
      copyForNewApi: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.copyForNewApi, payload),
      removeRecord: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.removeRecord, payload),
      clearRecords: (payload) => ipcRenderer.invoke(VT_SA_CHANNELS.clearRecords, payload),
      pruneMissing: (sessionId) => ipcRenderer.invoke(VT_SA_CHANNELS.pruneMissing, sessionId),
      onStateChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, state: VtSaTaskState | null): void => {
          callback(state)
        }
        ipcRenderer.on(VT_SA_CHANNELS.stateChanged, listener)
        return () => ipcRenderer.removeListener(VT_SA_CHANNELS.stateChanged, listener)
      },
      onRecordsChanged: (callback) => {
        const listener = (
          _event: IpcRendererEvent,
          records: Record<string, VtSaCredentialRecord[]>
        ): void => {
          callback(records)
        }
        ipcRenderer.on(VT_SA_CHANNELS.recordsChanged, listener)
        return () => ipcRenderer.removeListener(VT_SA_CHANNELS.recordsChanged, listener)
      }
    },
    twoFa: {
      list: () => ipcRenderer.invoke(TWO_FA_CHANNELS.list),
      preview: (payload) => ipcRenderer.invoke(TWO_FA_CHANNELS.preview, payload),
      create: (payload) => ipcRenderer.invoke(TWO_FA_CHANNELS.create, payload),
      update: (payload) => ipcRenderer.invoke(TWO_FA_CHANNELS.update, payload),
      delete: (id) => ipcRenderer.invoke(TWO_FA_CHANNELS.delete, id),
      revealSecret: (id) => ipcRenderer.invoke(TWO_FA_CHANNELS.revealSecret, id),
      batchImport: (payload) => ipcRenderer.invoke(TWO_FA_CHANNELS.batchImport, payload),
      exportUris: () => ipcRenderer.invoke(TWO_FA_CHANNELS.exportUris),
      fillActive: (id, preferredSessionId) =>
        ipcRenderer.invoke(TWO_FA_CHANNELS.fillActive, id, preferredSessionId),
      fillCode: (code, preferredSessionId) =>
        ipcRenderer.invoke(TWO_FA_CHANNELS.fillCode, code, preferredSessionId),
      onChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, items: TwoFaLiveItem[]): void => {
          callback(items)
        }
        ipcRenderer.on(TWO_FA_CHANNELS.changed, listener)
        return () => ipcRenderer.removeListener(TWO_FA_CHANNELS.changed, listener)
      }
    },
    address: {
      listCountries: () => ipcRenderer.invoke(ADDRESS_CHANNELS.listCountries),
      generate: (payload) => ipcRenderer.invoke(ADDRESS_CHANNELS.generate, payload),
      generateByIp: (payload) => ipcRenderer.invoke(ADDRESS_CHANNELS.generateByIp, payload),
      listSaved: () => ipcRenderer.invoke(ADDRESS_CHANNELS.listSaved),
      createSaved: (payload) => ipcRenderer.invoke(ADDRESS_CHANNELS.createSaved, payload),
      updateSaved: (payload) => ipcRenderer.invoke(ADDRESS_CHANNELS.updateSaved, payload),
      deleteSaved: (id) => ipcRenderer.invoke(ADDRESS_CHANNELS.deleteSaved, id),
      fillText: (text, preferredSessionId, fieldHint) =>
        ipcRenderer.invoke(ADDRESS_CHANNELS.fillText, text, preferredSessionId, fieldHint),
      onSavedChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, items: SavedAddressRecord[]): void => {
          callback(items)
        }
        ipcRenderer.on(ADDRESS_CHANNELS.savedChanged, listener)
        return () => ipcRenderer.removeListener(ADDRESS_CHANNELS.savedChanged, listener)
      }
    },
    telegram: {
      getConfig: () => ipcRenderer.invoke(TELEGRAM_CHANNELS.getConfig),
      updateConfig: (payload) => ipcRenderer.invoke(TELEGRAM_CHANNELS.updateConfig, payload),
      listLogs: () => ipcRenderer.invoke(TELEGRAM_CHANNELS.listLogs),
      clearLogs: () => ipcRenderer.invoke(TELEGRAM_CHANNELS.clearLogs),
      testBot: (override) => ipcRenderer.invoke(TELEGRAM_CHANNELS.testBot, override),
      discoverChats: (override) => ipcRenderer.invoke(TELEGRAM_CHANNELS.discoverChats, override),
      sendTest: (payload) => ipcRenderer.invoke(TELEGRAM_CHANNELS.sendTest, payload),
      onConfigChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, cfg: TelegramNotifyConfig): void => {
          callback(cfg)
        }
        ipcRenderer.on(TELEGRAM_CHANNELS.configChanged, listener)
        return () => ipcRenderer.removeListener(TELEGRAM_CHANNELS.configChanged, listener)
      },
      onLogsChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, logs: TelegramDeliveryLogEntry[]): void => {
          callback(logs)
        }
        ipcRenderer.on(TELEGRAM_CHANNELS.logsChanged, listener)
        return () => ipcRenderer.removeListener(TELEGRAM_CHANNELS.logsChanged, listener)
      }
    }
  }
}
