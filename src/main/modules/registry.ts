// CloudDock 主进程模块总装配中心（唯一与上游 main/index.ts 对接的极薄入口）
import { BrowserWindow, ipcMain } from 'electron'
import { CLOUDDOCK_CHANNELS, type CloudDockBootstrapSnapshot } from '../../shared/modules'
import type { ResolvedTheme } from '../../shared/appearance'
import type { SessionBrowserRegistry } from '../browser/registry'
import type { ManagedSessionProxyRoute, SessionProxyEngine } from '../browser/proxy'
import { createCloudDockStorage } from './storage'
import { createCloudDockSettingsModule } from './settings'
import { createCloudDockAccountsModule } from './accounts'
import { createCloudDockLruModule } from './lru-lifecycle'
import { createProxyPoolModule } from './proxy-pool'
import { createProxyBridgeService, type ProxyBridgeService } from './proxy-bridge'
import { createAntiLeakModule } from './anti-leak'
import { createBillingLedgerModule } from './billing'
import { createCollectorModule } from './collector'
import { createVtApiModule } from './vt-api'
import { createVtSaModule } from './vt-sa'
import { createTwoFaModule } from './twofa'
import { createAddressModule } from './address'
import { createTelegramNotifyModule } from './telegram'
import { attachBrowserContextMenuHook } from './context-menu'
import { assertMainWindowSender } from './ipc-guard'

export interface CloudDockMainRuntime {
  getAppDisplayName(): string
  isManualProxyOnly(sessionId: string): boolean
  applyCustomProxy(sessionId: string): Promise<boolean>
  resolveManagedProxy(sessionId: string): Promise<ManagedSessionProxyRoute | null>
  cloneSessionProfiles(srcId: string, dstId: string): Promise<void>
  shouldStartInSplitDock(): boolean
  syncInitialSplitDockWindow(win: BrowserWindow): void
  getRunningBrowserCount(): number
  closeAllExternalBrowsers(): Promise<void>
  onSessionsDeleted(ids: string[]): void
  dispose(): void
}

export async function registerCloudDockModules(deps: {
  registry: SessionBrowserRegistry
  proxyEngine: SessionProxyEngine
  getMainWindow: () => BrowserWindow | null
  getResolvedTheme: () => ResolvedTheme
}): Promise<CloudDockMainRuntime> {
  const storage = createCloudDockStorage()
  await storage.load()

  let lruRef: ReturnType<typeof createCloudDockLruModule> | null = null
  let vtApiRef: ReturnType<typeof createVtApiModule> | null = null
  let vtSaRef: ReturnType<typeof createVtSaModule> | null = null
  let bridgeRef: ProxyBridgeService | null = null

  const proxyPool = createProxyPoolModule({
    storage,
    getBridge: () => bridgeRef,
    getMainWindow: deps.getMainWindow
  })

  let antiLeakRef: ReturnType<typeof createAntiLeakModule> | null = null

  const proxyBridge = createProxyBridgeService({
    resolveUpstream: (sessionId) => proxyPool.resolveSessionUpstream(sessionId),
    refreshManagedProxy: (sessionId) => deps.proxyEngine.refreshManagedProxy(sessionId),
    onSessionApplied: (sessionId) => {
      antiLeakRef?.applyForSession(sessionId)
    },
    onSessionReadyToConnect: (sessionId) => {
      deps.registry.reloadFailedTabs(sessionId)
    }
  })
  bridgeRef = proxyBridge

  const antiLeak = createAntiLeakModule({
    storage,
    proxyPool,
    proxyBridge,
    getMainWindow: deps.getMainWindow
  })
  antiLeakRef = antiLeak

  const accounts = createCloudDockAccountsModule({
    storage,
    getMainWindow: deps.getMainWindow,
    onPinChanged: () => {
      void lruRef?.enforceLimit()
    },
    onDirectBypassChanged: async (sessionId) => {
      await proxyBridge.refreshSessions([sessionId])
    }
  })

  const getAllLiveSessionIds = (): string[] => {
    const runningIds = antiLeak.listRunning().map((item) => item.sessionId)
    const lruIds = lruRef?.getSnapshot().liveSessionIds ?? []
    return [...new Set([...runningIds, ...lruIds])]
  }

  const settings = createCloudDockSettingsModule({
    storage,
    getMainWindow: deps.getMainWindow,
    getLiveSessionIds: getAllLiveSessionIds,
    onLruMaxChanged: () => {
      void lruRef?.enforceLimit()
    },
    onKillSwitchChanged: async () => {
      const liveIds = getAllLiveSessionIds()
      if (liveIds.length > 0) {
        await proxyBridge.refreshSessions(liveIds)
      }
    },
    onAntiLeakChanged: () => {
      const liveIds = getAllLiveSessionIds()
      antiLeak.applyAllLiveSessions(liveIds)
    },
    onVaultImported: async () => {
      await proxyPool.refreshAndBroadcast()
      const liveIds = getAllLiveSessionIds()
      if (liveIds.length > 0) {
        antiLeak.applyAllLiveSessions(liveIds)
        await proxyBridge.refreshSessions(liveIds)
      }
    }
  })

  const lru = createCloudDockLruModule({
    registry: deps.registry,
    storage,
    getMainWindow: deps.getMainWindow,
    isPinned: (id) =>
      accounts.isPinned(id) ||
      Boolean(vtApiRef?.isSessionLocked(id)) ||
      Boolean(vtSaRef?.isSessionLocked(id))
  })
  lruRef = lru

  const billing = createBillingLedgerModule({
    storage,
    registry: deps.registry,
    getMainWindow: deps.getMainWindow
  })

  const telegram = createTelegramNotifyModule({
    storage,
    getMainWindow: deps.getMainWindow
  })

  const collector = createCollectorModule({
    storage,
    registry: deps.registry,
    proxyPool,
    proxyBridge,
    antiLeak,
    billing,
    telegram,
    getMainWindow: deps.getMainWindow,
    onBandwidthHookReleased: (targetSession) => {
      deps.proxyEngine?.reconcileRequestGuard(targetSession)
    }
  })
  billing.setAutoCollector((sessionId) => collector.collectOneAccountNow(sessionId))

  const vtApi = createVtApiModule({
    storage,
    registry: deps.registry,
    proxyBridge,
    antiLeak,
    getMainWindow: deps.getMainWindow,
    getResolvedTheme: deps.getResolvedTheme
  })
  vtApiRef = vtApi

  const vtSa = createVtSaModule({
    storage,
    registry: deps.registry,
    proxyBridge,
    antiLeak,
    getMainWindow: deps.getMainWindow,
    getResolvedTheme: deps.getResolvedTheme,
    isOtherAutomationBusy: () => {
      const st = vtApi.getState()
      return Boolean(
        st &&
          st.status !== 'idle' &&
          st.status !== 'created' &&
          st.status !== 'created_syncing' &&
          st.status !== 'verified_call' &&
          st.status !== 'verified_manual' &&
          st.status !== 'cancelled' &&
          st.status !== 'failed'
      )
    }
  })
  vtSaRef = vtSa

  const twoFa = createTwoFaModule({
    storage,
    getMainWindow: deps.getMainWindow,
    getActiveWebContents: () => deps.registry.getPreferredFillWebContents(),
    getTargetRunningBrowser: (preferredSessionId) => antiLeak.getRunningInstance(preferredSessionId),
    listRunningBrowsers: () => antiLeak.listRunning(),
    syncFrontmostBrowsers: () => antiLeak.syncFrontmostExternal(),
    focusRunningBrowser: (sessionId) => antiLeak.focusExternal(sessionId)
  })

  const address = createAddressModule({
    storage,
    getMainWindow: deps.getMainWindow,
    getActiveWebContents: () => deps.registry.getPreferredFillWebContents(),
    proxyPool,
    proxyBridge,
    getTargetRunningBrowser: (preferredSessionId) => antiLeak.getRunningInstance(preferredSessionId),
    listRunningBrowsers: () => antiLeak.listRunning(),
    syncFrontmostBrowsers: () => antiLeak.syncFrontmostExternal(),
    focusRunningBrowser: (sessionId) => antiLeak.focusExternal(sessionId)
  })

  settings.registerIpc()
  accounts.registerIpc()
  lru.registerIpc()
  proxyPool.registerIpc()
  antiLeak.registerIpc()
  billing.registerIpc()
  collector.registerIpc()
  vtApi.registerIpc()
  vtSa.registerIpc()
  twoFa.registerIpc()
  address.registerIpc()
  telegram.registerIpc()
  await collector.initScheduler()
  // 启动时自动清理本地已被用户在 Finder/资源管理器删掉的失效 JSON 记录，杜绝僵尸项堆积
  await vtSa.pruneMissingFiles().catch(() => undefined)

  ipcMain.handle(CLOUDDOCK_CHANNELS.bootstrap, async (event): Promise<CloudDockBootstrapSnapshot> => {
    assertMainWindowSender(event.sender, deps.getMainWindow)
    const db = await storage.load()
    const proxies = await proxyPool.list()
    return {
      settings: { ...db.settings },
      accountMeta: { ...db.accountMeta },
      proxies,
      lru: lru.getSnapshot(),
      billing: { ...db.billingLatest },
      exchangeRates: { ...db.exchangeRates, rates: { ...db.exchangeRates.rates } },
      collectorConfig: { ...db.collectorConfig },
      collectorState: collector.getState(),
      vtApiState: vtApi.getState(),
      vtApiRecords: { ...db.vtApiRecords },
      vtSaState: vtSa.getState(),
      vtSaRecords: { ...db.vtSaRecords },
      twoFaItems: twoFa.listLive(),
      savedAddresses: address.listSaved(),
      runningBrowsers: antiLeak.listRunning(),
      telegramConfig: telegram.getConfigSync(),
      telegramLogs: telegram.listLogsSync()
    }
  })

  const detachLru = lru.attach()
  const detachAntiLeak = antiLeak.attachGlobalWebContentsHook()
  const detachContextMenu = attachBrowserContextMenuHook({
    storage,
    settings,
    openInNewTab: (url, sourceWc) => {
      const targetWindowId = sourceWc ? deps.registry.findWindowIdByWebContents(sourceWc) : undefined
      deps.registry.newTab(url, targetWindowId)
    },
    getActiveWebContents: () => deps.registry.getActiveWebContents(),
    getHostWindow: deps.getMainWindow
  })

  return {
    getAppDisplayName: () => storage.getCached().settings.appName,
    isManualProxyOnly: (sessionId: string) =>
      Boolean(storage.getCached().accountMeta[sessionId]?.manualProxyOnly),
    resolveManagedProxy: proxyBridge.resolveManagedProxy,
    applyCustomProxy: async (sessionId: string) => {
      // 激活或换绑代理时同步执行防泄漏（WebRTC + 代理归属地语言对齐）
      antiLeak.applyForSession(sessionId)
      return proxyBridge.applyForSession(sessionId)
    },
    cloneSessionProfiles: async (srcId: string, dstId: string) => {
      await antiLeak.cloneProfiles(srcId, dstId)
      await accounts.cloneMeta(srcId, dstId)
    },
    shouldStartInSplitDock: () => antiLeak.shouldStartInSplitDock(),
    syncInitialSplitDockWindow: (win: BrowserWindow) => antiLeak.syncInitialSplitDockWindow(win),
    getRunningBrowserCount: () => antiLeak.listRunning().length,
    closeAllExternalBrowsers: async () => {
      await antiLeak.closeAllExternal().catch(() => undefined)
    },
    onSessionsDeleted: (ids: string[]) => {
      void antiLeak.onSessionsDeleted(ids)
      for (const id of ids) proxyBridge.disposeSession(id)
      vtApi.onSessionsDeleted(ids)
      vtSa.onSessionsDeleted(ids)
      void twoFa.onSessionsDeleted(ids)
      void address.onSessionsDeleted(ids)
      // 删除账号窗口后立即释放其代理占用并向顶栏与代理池广播最新空位计数
      void accounts.removeMeta(ids).then(() => proxyPool.refreshAndBroadcast())
    },
    dispose: () => {
      vtApi.dispose()
      vtSa.dispose()
      collector.dispose()
      detachContextMenu()
      detachLru()
      detachAntiLeak()
      proxyBridge.disposeAll()
    }
  }
}
