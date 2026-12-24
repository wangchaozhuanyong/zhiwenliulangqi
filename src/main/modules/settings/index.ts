// 模块 1：系统设置与自定义软件名称服务
import { app, BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions } from 'electron'
import { lstat, readdir, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
  CLOUDDOCK_CHANNELS,
  type CleanupOrphanPartitionsResult,
  type CloudDockSettings,
  type OrphanPartitionItem,
  type QuickLinkItem,
  type StorageDiagnosticsSnapshot
} from '../../../shared/modules'
import { loadSnapshot } from '../../store'
import { assertMainWindowSender } from '../ipc-guard'
import { normalizeQuickLinks, type CloudDockStorage } from '../storage'

const ORPHAN_PARTITION_DIR_RE = /^sess-[a-zA-Z0-9_-]{3,80}$/

async function measureDirBytes(rootDir: string, maxDepth = 16): Promise<number> {
  if (maxDepth <= 0) return 0
  let total = 0
  let entries
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const fullPath = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      total += await measureDirBytes(fullPath, maxDepth - 1)
    } else if (entry.isFile()) {
      try {
        const st = await lstat(fullPath)
        total += st.size
      } catch {
        // ignore transient cache files disappearing during scan
      }
    }
  }
  return total
}

export interface CloudDockSettingsModule {
  get(): Promise<CloudDockSettings>
  update(patch: Partial<CloudDockSettings>): Promise<CloudDockSettings>
  inspectPartitions(): Promise<StorageDiagnosticsSnapshot>
  cleanupOrphanPartitions(): Promise<CleanupOrphanPartitionsResult>
  registerIpc(): void
}

export function createCloudDockSettingsModule(deps: {
  storage: CloudDockStorage
  getMainWindow: () => BrowserWindow | null
  getLiveSessionIds?: () => string[]
  onLruMaxChanged?: (nextMax: number) => void
  onKillSwitchChanged?: (enabled: boolean) => Promise<void> | void
  onAntiLeakChanged?: () => void
}): CloudDockSettingsModule {
  function broadcast(settings: CloudDockSettings): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.setTitle(settings.appName)
      win.webContents.send(CLOUDDOCK_CHANNELS.settingsChanged, settings)
    }
  }

  async function get(): Promise<CloudDockSettings> {
    const db = await deps.storage.load()
    return { ...db.settings }
  }

  async function update(patch: Partial<CloudDockSettings>): Promise<CloudDockSettings> {
    let prevLruMax = 4
    let prevKillSwitch = true
    let prevWebRtc = true
    let prevGeoSync = true
    let prevBrowserLang = 'en-US'
    const updated = await deps.storage.mutate((db) => {
      prevLruMax = db.settings.lruMaxActive
      prevKillSwitch = db.settings.killSwitchEnabled
      prevWebRtc = db.settings.blockWebRtcLeak
      prevGeoSync = db.settings.autoGeoSync
      prevBrowserLang = db.settings.browserLanguage ?? 'en-US'
      if (typeof patch.appName === 'string' && patch.appName.trim()) {
        db.settings.appName = patch.appName.trim().slice(0, 40)
      }
      if (typeof patch.defaultMaxBindings === 'number' && Number.isFinite(patch.defaultMaxBindings)) {
        db.settings.defaultMaxBindings = Math.max(
          1,
          Math.min(1000, Math.round(patch.defaultMaxBindings))
        )
      }
      if (typeof patch.lruMaxActive === 'number' && Number.isFinite(patch.lruMaxActive)) {
        db.settings.lruMaxActive = Math.max(2, Math.min(12, Math.round(patch.lruMaxActive)))
      }
      if (typeof patch.autoOpenDualTabs === 'boolean') {
        db.settings.autoOpenDualTabs = patch.autoOpenDualTabs
      }
      if (typeof patch.killSwitchEnabled === 'boolean') {
        db.settings.killSwitchEnabled = patch.killSwitchEnabled
      }
      if (typeof patch.blockWebRtcLeak === 'boolean') {
        db.settings.blockWebRtcLeak = patch.blockWebRtcLeak
      }
      if (typeof patch.autoGeoSync === 'boolean') {
        db.settings.autoGeoSync = patch.autoGeoSync
      }
      if (
        patch.browserLanguage === 'zh-CN' ||
        patch.browserLanguage === 'auto_proxy' ||
        patch.browserLanguage === 'en-US'
      ) {
        db.settings.browserLanguage = patch.browserLanguage
        db.settings.autoGeoSync = patch.browserLanguage === 'auto_proxy'
      }
      if (typeof patch.externalKernelPath === 'string') {
        db.settings.externalKernelPath = patch.externalKernelPath.trim().slice(0, 400)
      }
      if (Array.isArray(patch.autoTranslateHosts)) {
        db.settings.autoTranslateHosts = [
          ...new Set(
            patch.autoTranslateHosts
              .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
              .map((h) => h.trim().toLowerCase())
          )
        ].slice(0, 200)
      }
      if (Array.isArray(patch.quickLinks)) {
        db.settings.quickLinks = normalizeQuickLinks(patch.quickLinks)
      }
      return { ...db.settings }
    })

    if (updated.killSwitchEnabled !== prevKillSwitch) {
      await deps.onKillSwitchChanged?.(updated.killSwitchEnabled)
    }
    broadcast(updated)
    if (updated.lruMaxActive !== prevLruMax) {
      deps.onLruMaxChanged?.(updated.lruMaxActive)
    }
    if (
      updated.blockWebRtcLeak !== prevWebRtc ||
      updated.autoGeoSync !== prevGeoSync ||
      (updated.browserLanguage ?? 'en-US') !== prevBrowserLang
    ) {
      deps.onAntiLeakChanged?.()
    }
    return updated
  }

  async function inspectPartitions(): Promise<StorageDiagnosticsSnapshot> {
    // 严格以权威 sessions.json + 内存活跃会话为唯一保留集合；读取失败时直接抛错绝不误判孤儿
    const snap = await loadSnapshot()
    const sessions = Array.isArray(snap.sessions) ? snap.sessions : []
    const activeDirNames = new Set<string>(sessions.map((s) => `sess-${s.id}`))
    for (const liveId of deps.getLiveSessionIds?.() ?? []) {
      if (liveId) activeDirNames.add(`sess-${liveId}`)
    }

    const partitionsRoot = join(app.getPath('userData'), 'Partitions')
    let entries
    try {
      entries = await readdir(partitionsRoot, { withFileTypes: true })
    } catch {
      return {
        activeSessionCount: sessions.length,
        activePartitionCount: 0,
        activePartitionBytes: 0,
        orphanPartitions: [],
        orphanTotalBytes: 0,
        scannedAt: Date.now()
      }
    }

    let activePartitionCount = 0
    let activePartitionBytes = 0
    const orphanPartitions: OrphanPartitionItem[] = []
    let orphanTotalBytes = 0

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (!ORPHAN_PARTITION_DIR_RE.test(entry.name)) continue
      const fullPath = join(partitionsRoot, entry.name)
      const sizeBytes = await measureDirBytes(fullPath)
      if (activeDirNames.has(entry.name)) {
        activePartitionCount += 1
        activePartitionBytes += sizeBytes
      } else {
        let mtimeMs = 0
        try {
          mtimeMs = (await lstat(fullPath)).mtimeMs
        } catch {
          mtimeMs = 0
        }
        orphanPartitions.push({
          dirName: entry.name,
          sizeBytes,
          mtimeMs
        })
        orphanTotalBytes += sizeBytes
      }
    }

    orphanPartitions.sort((a, b) => b.sizeBytes - a.sizeBytes)

    return {
      activeSessionCount: sessions.length,
      activePartitionCount,
      activePartitionBytes,
      orphanPartitions,
      orphanTotalBytes,
      scannedAt: Date.now()
    }
  }

  let cleanupInFlight = false

  async function cleanupOrphanPartitions(): Promise<CleanupOrphanPartitionsResult> {
    if (cleanupInFlight) {
      const current = await inspectPartitions()
      return {
        removedCount: 0,
        freedBytes: 0,
        failedDirNames: [],
        snapshot: current
      }
    }
    cleanupInFlight = true
    try {
      // 删除前实时重扫权威会话集，不信任任何渲染层入参路径
      const before = await inspectPartitions()
      const partitionsRootResolved = resolve(join(app.getPath('userData'), 'Partitions'))
      const snapFresh = await loadSnapshot()
      const freshActive = new Set<string>(snapFresh.sessions.map((s) => `sess-${s.id}`))
      for (const liveId of deps.getLiveSessionIds?.() ?? []) {
        if (liveId) freshActive.add(`sess-${liveId}`)
      }

      let removedCount = 0
      let freedBytes = 0
      const failedDirNames: string[] = []

      for (const item of before.orphanPartitions) {
        if (!ORPHAN_PARTITION_DIR_RE.test(item.dirName)) continue
        if (freshActive.has(item.dirName)) continue
        const target = resolve(join(partitionsRootResolved, item.dirName))
        if (!target.startsWith(`${partitionsRootResolved}${sep}`)) continue
        try {
          const st = await lstat(target)
          if (st.isSymbolicLink() || !st.isDirectory()) continue
          await rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 })
          removedCount += 1
          freedBytes += item.sizeBytes
        } catch (error) {
          console.warn(`[clouddock:settings] 清理孤儿分区 ${item.dirName} 失败:`, error)
          failedDirNames.push(item.dirName)
        }
      }

      const after = await inspectPartitions()
      return {
        removedCount,
        freedBytes,
        failedDirNames,
        snapshot: after
      }
    } finally {
      cleanupInFlight = false
    }
  }

  function registerIpc(): void {
    ipcMain.handle(CLOUDDOCK_CHANNELS.settingsGet, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return get()
    })
    ipcMain.handle(CLOUDDOCK_CHANNELS.settingsUpdate, (event, patch: Partial<CloudDockSettings>) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (!patch || typeof patch !== 'object') return get()
      return update(patch)
    })
    ipcMain.handle(CLOUDDOCK_CHANNELS.storageInspectPartitions, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return inspectPartitions()
    })
    ipcMain.handle(CLOUDDOCK_CHANNELS.storageCleanupOrphanPartitions, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return cleanupOrphanPartitions()
    })
    ipcMain.handle(CLOUDDOCK_CHANNELS.windowFullscreenGet, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      const win = deps.getMainWindow()
      return Boolean(win && !win.isDestroyed() && win.isFullScreen())
    })

    const bindFullscreenEvents = (win: BrowserWindow): void => {
      const push = (full: boolean): void => {
        if (!win.isDestroyed()) {
          win.webContents.send(CLOUDDOCK_CHANNELS.windowFullscreenChanged, full)
        }
      }
      win.on('enter-full-screen', () => push(true))
      win.on('leave-full-screen', () => push(false))
    }

    const existingWin = deps.getMainWindow()
    if (existingWin && !existingWin.isDestroyed()) {
      bindFullscreenEvents(existingWin)
    }
    app.on('browser-window-created', (_e, win) => {
      bindFullscreenEvents(win)
    })

    // 原生 OS 下拉菜单：100% 浮于 Chromium WebContentsView 之上，永不被右侧网页遮挡
    ipcMain.handle(
      CLOUDDOCK_CHANNELS.showQuickLinksMenu,
      (
        event,
        payload: {
          items: QuickLinkItem[]
          x?: number
          y?: number
        }
      ): Promise<
        | { action: 'open'; link: QuickLinkItem }
        | { action: 'add' }
        | { action: 'manage' }
        | null
      > => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        const win = deps.getMainWindow()
        const items = Array.isArray(payload?.items) ? payload.items : []
        return new Promise((resolve) => {
          let settled = false
          const done = (
            val:
              | { action: 'open'; link: QuickLinkItem }
              | { action: 'add' }
              | { action: 'manage' }
              | null
          ): void => {
            if (settled) return
            settled = true
            resolve(val)
          }

          const template: MenuItemConstructorOptions[] = items.map((link) => ({
            label: `${link.icon ? `${link.icon} ` : ''}${link.label}`,
            sublabel: link.url.replace(/^https?:\/\//i, '').slice(0, 46),
            click: () => done({ action: 'open', link })
          }))

          if (template.length > 0) {
            template.push({ type: 'separator' })
          }
          template.push(
            {
              label: '＋ 新增直达链接…',
              click: () => done({ action: 'add' })
            },
            {
              label: '✎ 管理全部直达链接（排序 / 修改 / 删除）…',
              click: () => done({ action: 'manage' })
            }
          )

          const menu = Menu.buildFromTemplate(template)
          menu.popup({
            window: win && !win.isDestroyed() ? win : undefined,
            x: typeof payload?.x === 'number' ? Math.round(payload.x) : undefined,
            y: typeof payload?.y === 'number' ? Math.round(payload.y) : undefined,
            callback: () => done(null)
          })
        })
      }
    )
  }

  return { get, update, inspectPartitions, cleanupOrphanPartitions, registerIpc }
}
