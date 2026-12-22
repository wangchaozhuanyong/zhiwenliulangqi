// 模块 3：百号级 LRU 活跃视图自动休眠引擎
// 监听上游 SessionBrowserRegistry 生命周期：当活跃窗口数超过设定上限（默认 4）时，
// 自动调用 closeSession 销毁最久未访问且未 Pin 的窗口释放 Chromium 内存，同时 100% 保留磁盘 Cookie 与恢复集。

import { BrowserWindow, ipcMain } from 'electron'
import { CLOUDDOCK_CHANNELS, type LruLifecycleSnapshot } from '../../../shared/modules'
import type { SessionBrowserRegistry } from '../../browser/registry'
import { assertMainWindowSender } from '../ipc-guard'
import type { CloudDockStorage } from '../storage'

export interface CloudDockLruModule {
  attach(): () => void
  getSnapshot(): LruLifecycleSnapshot
  enforceLimit(): Promise<void>
  sleepInactive(): Promise<number>
  sleepSession(sessionId: string): Promise<boolean>
  registerIpc(): void
}

export function createCloudDockLruModule(deps: {
  registry: SessionBrowserRegistry
  storage: CloudDockStorage
  getMainWindow: () => BrowserWindow | null
  isPinned: (sessionId: string) => boolean
}): CloudDockLruModule {
  // 按最近访问时间升序排列（队头 = 最久未用，队尾 = 最新激活）
  const liveOrder: string[] = []
  let currentActiveId: string | null = null
  const closingIds = new Set<string>()

  function getMaxActive(): number {
    return deps.storage.getCached().settings.lruMaxActive || 4
  }

  function getSnapshot(): LruLifecycleSnapshot {
    const liveCount = liveOrder.length
    return {
      liveSessionIds: [...liveOrder],
      activeSessionId: currentActiveId,
      maxActive: getMaxActive(),
      estimatedMemoryMb: 140 + liveCount * 125
    }
  }

  function broadcast(): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(CLOUDDOCK_CHANNELS.lruChanged, getSnapshot())
    }
  }

  function touch(id: string): void {
    const idx = liveOrder.indexOf(id)
    if (idx !== -1) liveOrder.splice(idx, 1)
    liveOrder.push(id)
  }

  function remove(id: string): void {
    const idx = liveOrder.indexOf(id)
    if (idx !== -1) liveOrder.splice(idx, 1)
  }

  async function sleepSession(sessionId: string): Promise<boolean> {
    if (!sessionId || sessionId === currentActiveId || closingIds.has(sessionId)) return false
    if (!liveOrder.includes(sessionId)) return false
    closingIds.add(sessionId)
    try {
      await deps.registry.closeSession(sessionId)
      remove(sessionId)
      broadcast()
      return true
    } catch (error) {
      console.warn(`[clouddock:lru] 休眠会话 ${sessionId} 失败:`, error)
      return false
    } finally {
      closingIds.delete(sessionId)
    }
  }

  async function enforceLimit(): Promise<void> {
    const max = getMaxActive()
    if (liveOrder.length <= max) {
      broadcast()
      return
    }
    const candidates: string[] = []
    for (const id of liveOrder) {
      if (liveOrder.length - candidates.length <= max) break
      if (id === currentActiveId) continue
      if (deps.isPinned(id)) continue
      if (closingIds.has(id)) continue
      candidates.push(id)
    }
    for (const id of candidates) {
      await sleepSession(id)
    }
    broadcast()
  }

  async function sleepInactive(): Promise<number> {
    const targets = liveOrder.filter(
      (id) => id !== currentActiveId && !deps.isPinned(id) && !closingIds.has(id)
    )
    let count = 0
    for (const id of targets) {
      if (await sleepSession(id)) count += 1
    }
    broadcast()
    return count
  }

  function attach(): () => void {
    const initialActive = deps.registry.getActiveSessionId()
    if (initialActive) {
      currentActiveId = initialActive
      touch(initialActive)
    }
    return deps.registry.onBrowserLifecycle((kind, sessionId) => {
      if (kind === 'session-switched') {
        currentActiveId = sessionId
        if (sessionId) {
          touch(sessionId)
          void enforceLimit()
        } else {
          broadcast()
        }
      } else if (kind === 'session-gone' && sessionId) {
        remove(sessionId)
        if (currentActiveId === sessionId) currentActiveId = null
        broadcast()
      }
    })
  }

  function registerIpc(): void {
    ipcMain.handle(CLOUDDOCK_CHANNELS.lruGetSnapshot, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return getSnapshot()
    })
    ipcMain.handle(CLOUDDOCK_CHANNELS.lruSleepInactive, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return sleepInactive()
    })
    ipcMain.handle(CLOUDDOCK_CHANNELS.lruSleepSession, (event, sessionId: string) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return sleepSession(sessionId)
    })
  }

  return {
    attach,
    getSnapshot,
    enforceLimit,
    sleepInactive,
    sleepSession,
    registerIpc
  }
}
