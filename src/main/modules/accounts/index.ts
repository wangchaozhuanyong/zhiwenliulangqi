// 模块 2：百号谷歌账号扩展元数据与 CSV 批量导入服务
import { BrowserWindow, ipcMain } from 'electron'
import {
  CLOUDDOCK_CHANNELS,
  GOOGLE_QUICK_URLS,
  normalizeStartupUrls,
  type AccountMeta,
  type BatchImportAccountsPayload,
  type BatchImportAccountsResult,
  type UpdateAccountMetaPayload
} from '../../../shared/modules'
import {
  SESSIONS_CHANNELS,
  SESSION_NOTE_MAX,
  WORKSPACE_NAME_MAX,
  type SessionsSnapshot,
  type StoredSession,
  type StoredWorkspace
} from '../../../shared/sessions'
import { mutateSnapshot } from '../../store'
import { assertMainWindowSender } from '../ipc-guard'
import { generateFingerprintSeed, type CloudDockStorage } from '../storage'

let importSeq = 0

function makeSessionId(existing: Set<string>): string {
  let id: string
  do {
    importSeq += 1
    id = `sess-${Date.now().toString(36)}-cd${importSeq}`
  } while (existing.has(id))
  return id
}

function makeWorkspaceId(existing: Set<string>): string {
  let id: string
  do {
    importSeq += 1
    id = `ws-${Date.now().toString(36)}-cd${importSeq}`
  } while (existing.has(id))
  return id
}

function clamp(v: string, max: number): string {
  return v.length > max ? v.slice(0, max) : v
}

export interface CloudDockAccountsModule {
  listMeta(): Promise<Record<string, AccountMeta>>
  updateMeta(payload: UpdateAccountMetaPayload): Promise<AccountMeta>
  togglePin(sessionId: string): Promise<AccountMeta>
  cloneMeta(srcId: string, dstId: string): Promise<void>
  removeMeta(sessionIds: string[]): Promise<void>
  batchImport(payload: BatchImportAccountsPayload): Promise<BatchImportAccountsResult>
  isPinned(sessionId: string): boolean
  registerIpc(): void
}

export function createCloudDockAccountsModule(deps: {
  storage: CloudDockStorage
  getMainWindow: () => BrowserWindow | null
  onSessionsChanged?: (snapshot: SessionsSnapshot) => void
  onPinChanged?: () => void
  onDirectBypassChanged?: (sessionId: string) => Promise<void> | void
}): CloudDockAccountsModule {
  function pushMetaChanged(metaMap: Record<string, AccountMeta>): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(CLOUDDOCK_CHANNELS.accountsMetaChanged, metaMap)
    }
  }

  function ensureMetaEntry(dbMap: Record<string, AccountMeta>, sessionId: string): AccountMeta {
    const existing = dbMap[sessionId]
    if (existing) return existing
    const now = Date.now()
    const created: AccountMeta = {
      sessionId,
      email: '',
      bankCard: '',
      preferredCountry: 'US',
      pinned: false,
      proxyId: null,
      fingerprintSeed: generateFingerprintSeed(),
      accountStatus: 'active',
      createdAt: now,
      updatedAt: now
    }
    dbMap[sessionId] = created
    return created
  }

  async function listMeta(): Promise<Record<string, AccountMeta>> {
    const db = await deps.storage.load()
    return { ...db.accountMeta }
  }

  async function updateMeta(payload: UpdateAccountMetaPayload): Promise<AccountMeta> {
    if (!payload || typeof payload.sessionId !== 'string' || !payload.sessionId) {
      throw new Error('缺少有效的 sessionId')
    }
    const { item, all } = await deps.storage.mutate((db) => {
      const entry = ensureMetaEntry(db.accountMeta, payload.sessionId)
      if (typeof payload.email === 'string') entry.email = payload.email.trim().slice(0, 120)
      if (typeof payload.bankCard === 'string') entry.bankCard = payload.bankCard.trim().slice(0, 64)
      if (typeof payload.preferredCountry === 'string' && payload.preferredCountry.trim()) {
        entry.preferredCountry = payload.preferredCountry.trim().toUpperCase().slice(0, 12)
      }
      if (typeof payload.pinned === 'boolean') entry.pinned = payload.pinned
      if (typeof payload.allowDirectBypass === 'boolean') {
        entry.allowDirectBypass = payload.allowDirectBypass
      }
      if (typeof payload.manualProxyOnly === 'boolean') {
        entry.manualProxyOnly = payload.manualProxyOnly
      }
      if (payload.kernelMode === 'fingerprint' || payload.kernelMode === 'genuine_chrome') {
        entry.kernelMode = payload.kernelMode
      } else if (payload.kernelMode === null) {
        delete entry.kernelMode
      }
      if (Array.isArray(payload.startupUrls)) {
        entry.startupUrls = normalizeStartupUrls(payload.startupUrls)
      } else if (payload.startupUrls === null) {
        delete entry.startupUrls
      }
      if (
        payload.accountStatus === 'active' ||
        payload.accountStatus === 'need_login' ||
        payload.accountStatus === 'suspended' ||
        payload.accountStatus === 'disabled'
      ) {
        entry.accountStatus = payload.accountStatus
      }
      entry.updatedAt = Date.now()
      return { item: { ...entry }, all: { ...db.accountMeta } }
    })
    if (typeof payload.allowDirectBypass === 'boolean') {
      await deps.onDirectBypassChanged?.(payload.sessionId)
    }
    pushMetaChanged(all)
    if (typeof payload.pinned === 'boolean') deps.onPinChanged?.()
    return item
  }

  async function togglePin(sessionId: string): Promise<AccountMeta> {
    const { item, all } = await deps.storage.mutate((db) => {
      const entry = ensureMetaEntry(db.accountMeta, sessionId)
      entry.pinned = !entry.pinned
      entry.updatedAt = Date.now()
      return { item: { ...entry }, all: { ...db.accountMeta } }
    })
    pushMetaChanged(all)
    deps.onPinChanged?.()
    return item
  }

  async function cloneMeta(srcId: string, dstId: string): Promise<void> {
    if (!srcId || !dstId || srcId === dstId) return
    const all = await deps.storage.mutate((db) => {
      const src = db.accountMeta[srcId]
      const now = Date.now()
      db.accountMeta[dstId] = {
        sessionId: dstId,
        email: '',
        bankCard: '',
        preferredCountry: src?.preferredCountry || 'US',
        pinned: false,
        proxyId: null,
        allowDirectBypass: src?.allowDirectBypass,
        manualProxyOnly: src?.manualProxyOnly,
        ...(src?.kernelMode ? { kernelMode: src.kernelMode } : {}),
        ...(Array.isArray(src?.startupUrls) ? { startupUrls: [...src.startupUrls] } : {}),
        fingerprintSeed: generateFingerprintSeed(),
        accountStatus: 'active',
        createdAt: now,
        updatedAt: now
      }
      return { ...db.accountMeta }
    })
    pushMetaChanged(all)
  }

  async function removeMeta(sessionIds: string[]): Promise<void> {
    if (sessionIds.length === 0) return
    const all = await deps.storage.mutate((db) => {
      for (const id of sessionIds) {
        delete db.accountMeta[id]
        delete db.billingLatest[id]
      }
      return { ...db.accountMeta }
    })
    pushMetaChanged(all)
  }

  async function batchImport(
    payload: BatchImportAccountsPayload
  ): Promise<BatchImportAccountsResult> {
    const rows = Array.isArray(payload?.rows) ? payload.rows : []
    if (rows.length === 0) {
      return { createdCount: 0, createdSessionIds: [], createdWorkspaces: [] }
    }
    const dbNow = await deps.storage.load()
    const resolvedStartupUrls: string[] = Array.isArray(payload.startupUrls)
      ? normalizeStartupUrls(payload.startupUrls)
      : payload.autoOpenDualTabs === true
        ? [GOOGLE_QUICK_URLS.gcpBilling, GOOGLE_QUICK_URLS.aiStudio]
        : normalizeStartupUrls(dbNow.settings.defaultStartupUrls)

    const createdSessionIds: string[] = []
    const createdWorkspaces: string[] = []
    const metaToInsert: Array<{
      sessionId: string
      email: string
      bankCard: string
      preferredCountry: string
    }> = []

    const nextSnapshot = await mutateSnapshot((snap) => {
      const sessionIds = new Set(snap.sessions.map((s) => s.id))
      const workspaceIds = new Set(snap.workspaces.map((w) => w.id))
      const workspaceByName = new Map(
        snap.workspaces.map((w) => [w.name.trim().toLowerCase(), w.id])
      )

      const fallbackWsId =
        typeof payload.defaultWorkspaceId === 'string' && workspaceIds.has(payload.defaultWorkspaceId)
          ? payload.defaultWorkspaceId
          : null

      for (const row of rows) {
        const rawName = typeof row.name === 'string' ? row.name.trim() : ''
        const rawEmail = typeof row.email === 'string' ? row.email.trim() : ''
        const finalName = clamp(rawName || rawEmail.split('@')[0] || `GCP-${sessionIds.size + 1}`, 50)
        if (!finalName) continue

        let workspaceId: string | null = fallbackWsId
        const groupName = typeof row.groupName === 'string' ? clamp(row.groupName.trim(), WORKSPACE_NAME_MAX) : ''
        if (groupName) {
          const key = groupName.toLowerCase()
          const hit = workspaceByName.get(key)
          if (hit) {
            workspaceId = hit
          } else {
            const newWsId = makeWorkspaceId(workspaceIds)
            workspaceIds.add(newWsId)
            const ws: StoredWorkspace = {
              id: newWsId,
              name: groupName,
              lastActiveSessionId: null
            }
            snap.workspaces.push(ws)
            workspaceByName.set(key, newWsId)
            createdWorkspaces.push(groupName)
            workspaceId = newWsId
          }
        }

        const newId = makeSessionId(sessionIds)
        sessionIds.add(newId)
        const tabs = resolvedStartupUrls.map((url) => ({ url }))

        const stored: StoredSession = {
          id: newId,
          name: finalName,
          note: clamp(typeof row.note === 'string' ? row.note.trim() : rawEmail, SESSION_NOTE_MAX),
          pageTitle: '',
          lastUrl: tabs[0]?.url ?? '',
          tabs,
          activeTabIndex: 0,
          workspaceId,
          proxy: null
        }
        snap.sessions.push(stored)
        createdSessionIds.push(newId)
        metaToInsert.push({
          sessionId: newId,
          email: rawEmail,
          bankCard: typeof row.bankCard === 'string' ? row.bankCard.trim().slice(0, 64) : '',
          preferredCountry:
            typeof row.preferredCountry === 'string' && row.preferredCountry.trim()
              ? row.preferredCountry.trim().toUpperCase().slice(0, 12)
              : 'US'
        })
      }

      return snap
    })

    const allMeta = await deps.storage.mutate((db) => {
      const now = Date.now()
      for (const item of metaToInsert) {
        db.accountMeta[item.sessionId] = {
          sessionId: item.sessionId,
          email: item.email,
          bankCard: item.bankCard,
          preferredCountry: item.preferredCountry,
          pinned: false,
          proxyId: null,
          manualProxyOnly: Boolean(db.settings.defaultNewWindowManualProxyOnly),
          startupUrls: [...resolvedStartupUrls],
          fingerprintSeed: generateFingerprintSeed(),
          accountStatus: 'active',
          createdAt: now,
          updatedAt: now
        }
      }
      return { ...db.accountMeta }
    })

    // 推送主进程权威会话快照与扩展元数据快照
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(SESSIONS_CHANNELS.changed, nextSnapshot)
    }
    deps.onSessionsChanged?.(nextSnapshot)
    pushMetaChanged(allMeta)

    return {
      createdCount: createdSessionIds.length,
      createdSessionIds,
      createdWorkspaces
    }
  }

  function isPinned(sessionId: string): boolean {
    return Boolean(deps.storage.getCached().accountMeta[sessionId]?.pinned)
  }

  function registerIpc(): void {
    ipcMain.handle(CLOUDDOCK_CHANNELS.accountsListMeta, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return listMeta()
    })
    ipcMain.handle(
      CLOUDDOCK_CHANNELS.accountsUpdateMeta,
      (event, payload: UpdateAccountMetaPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return updateMeta(payload)
      }
    )
    ipcMain.handle(CLOUDDOCK_CHANNELS.accountsTogglePin, (event, sessionId: string) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return togglePin(sessionId)
    })
    ipcMain.handle(
      CLOUDDOCK_CHANNELS.accountsBatchImport,
      (event, payload: BatchImportAccountsPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return batchImport(payload)
      }
    )
  }

  return {
    listMeta,
    updateMeta,
    togglePin,
    cloneMeta,
    removeMeta,
    batchImport,
    isPinned,
    registerIpc
  }
}
