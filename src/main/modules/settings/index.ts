// 模块 1：系统设置与自定义软件名称服务
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions
} from 'electron'
import { chmod, copyFile, lstat, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  CLOUDDOCK_CHANNELS,
  DEFAULT_CLOUDDOCK_SETTINGS,
  normalizeStartupUrls,
  type CleanupOrphanPartitionsResult,
  type CloudDockSettings,
  type OrphanPartitionItem,
  type QuickLinkItem,
  type StorageDiagnosticsSnapshot,
  type VaultContentsSummary,
  type VaultExportPayload,
  type VaultExportResult,
  type VaultImportMode,
  type VaultImportPayload,
  type VaultImportResult
} from '../../../shared/modules'
import {
  SESSION_ID_RE,
  SESSIONS_CHANNELS,
  WORKSPACE_VIEW_ALL,
  type StoredSession,
  type StoredWorkspace
} from '../../../shared/sessions'
import { loadSnapshot, mutateSnapshot } from '../../store'
import { assertMainWindowSender } from '../ipc-guard'
import {
  decryptSecret,
  encryptSecret,
  generateFingerprintSeed,
  normalizeQuickLinks,
  type CloudDockStorage,
  type StoredProxyRecord,
  type StoredTwoFaRecord
} from '../storage'
import {
  decryptVaultPayload,
  encryptVaultPayload,
  VAULT_PAYLOAD_SCHEMA_VERSION,
  validateVaultPassphrase,
  type PortableProxyItem,
  type PortableSessionItem,
  type PortableTwoFaItem,
  type VaultPayloadV1
} from './vault-crypto'

const ORPHAN_PARTITION_DIR_RE = /^sess-[a-zA-Z0-9_-]{3,80}$/
const EXTERNAL_PROFILE_DIR_RE = /^sess-[a-zA-Z0-9_-]{3,80}(?:-(?:fp|chrome))?$/
const EXTERNAL_ORPHAN_PREFIX = 'ExternalProfiles/'
const MAX_VAULT_FILE_BYTES = 20 * 1024 * 1024

function formatVaultFilenameStamp(date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`
}

function proxySignature(p: {
  protocol: string
  host: string
  port: number
  username: string
}): string {
  return `${p.protocol.toLowerCase()}|${p.host.trim().toLowerCase()}|${p.port}|${p.username.trim()}`
}

function addressSignature(a: {
  countryCode: string
  street: string
  postalCode: string
  city: string
}): string {
  return `${a.countryCode.trim().toUpperCase()}|${a.street.trim().toLowerCase()}|${a.postalCode.trim().toLowerCase()}|${a.city.trim().toLowerCase()}`
}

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
  exportVault(payload: VaultExportPayload): Promise<VaultExportResult>
  importVault(payload: VaultImportPayload): Promise<VaultImportResult>
  registerIpc(): void
}

export function createCloudDockSettingsModule(deps: {
  storage: CloudDockStorage
  getMainWindow: () => BrowserWindow | null
  getLiveSessionIds?: () => string[]
  onLruMaxChanged?: (nextMax: number) => void
  onKillSwitchChanged?: (enabled: boolean) => Promise<void> | void
  onAntiLeakChanged?: () => void
  onVaultImported?: () => Promise<void> | void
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
      if (Array.isArray(patch.defaultStartupUrls)) {
        db.settings.defaultStartupUrls = normalizeStartupUrls(patch.defaultStartupUrls)
        db.settings.autoOpenDualTabs = false
      }
      if (
        patch.defaultNewWindowProxyMode === 'auto' ||
        patch.defaultNewWindowProxyMode === 'direct_bypass' ||
        patch.defaultNewWindowProxyMode === 'unbound'
      ) {
        db.settings.defaultNewWindowProxyMode = patch.defaultNewWindowProxyMode
      }
      if (typeof patch.defaultNewWindowManualProxyOnly === 'boolean') {
        db.settings.defaultNewWindowManualProxyOnly = patch.defaultNewWindowManualProxyOnly
      }
      if (
        patch.defaultBrowserKernel === 'fingerprint' ||
        patch.defaultBrowserKernel === 'genuine_chrome'
      ) {
        db.settings.defaultBrowserKernel = patch.defaultBrowserKernel
      }
      if (typeof patch.strictDnsOnGenuineChrome === 'boolean') {
        db.settings.strictDnsOnGenuineChrome = patch.strictDnsOnGenuineChrome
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
      if (patch.sidebarDensity === 'card' || patch.sidebarDensity === 'compact') {
        db.settings.sidebarDensity = patch.sidebarDensity
      }
      if (typeof patch.vtCredBarDefaultOpen === 'boolean') {
        db.settings.vtCredBarDefaultOpen = patch.vtCredBarDefaultOpen
      }
      if (typeof patch.defaultSplitDock === 'boolean') {
        db.settings.defaultSplitDock = patch.defaultSplitDock
      }
      if (typeof patch.splitDockSingleFocus === 'boolean') {
        db.settings.splitDockSingleFocus = patch.splitDockSingleFocus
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
    const activePartitionNames = new Set<string>(sessions.map((s) => `sess-${s.id}`))
    const activeExternalNames = new Set<string>()
    const registerActiveId = (id: string): void => {
      if (!id) return
      activePartitionNames.add(`sess-${id}`)
      activeExternalNames.add(id)
      activeExternalNames.add(`${id}-fp`)
      activeExternalNames.add(`${id}-chrome`)
    }
    for (const s of sessions) registerActiveId(s.id)
    for (const liveId of deps.getLiveSessionIds?.() ?? []) registerActiveId(liveId)

    let activePartitionCount = 0
    let activePartitionBytes = 0
    const orphanPartitions: OrphanPartitionItem[] = []
    let orphanTotalBytes = 0

    // 1. 扫描旧版 Electron Partitions 目录
    const partitionsRoot = join(app.getPath('userData'), 'Partitions')
    try {
      const entries = await readdir(partitionsRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        if (!ORPHAN_PARTITION_DIR_RE.test(entry.name)) continue
        const fullPath = join(partitionsRoot, entry.name)
        const sizeBytes = await measureDirBytes(fullPath)
        if (activePartitionNames.has(entry.name)) {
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
    } catch {
      // Partitions 目录不存在时跳过
    }

    // 2. 扫描真内核浏览器 ExternalProfiles 目录（sess-xxx / sess-xxx-fp / sess-xxx-chrome）
    const externalRoot = join(app.getPath('userData'), 'ExternalProfiles')
    try {
      const extEntries = await readdir(externalRoot, { withFileTypes: true })
      for (const entry of extEntries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        if (!EXTERNAL_PROFILE_DIR_RE.test(entry.name)) continue
        const fullPath = join(externalRoot, entry.name)
        const sizeBytes = await measureDirBytes(fullPath)
        if (activeExternalNames.has(entry.name)) {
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
            dirName: `${EXTERNAL_ORPHAN_PREFIX}${entry.name}`,
            sizeBytes,
            mtimeMs
          })
          orphanTotalBytes += sizeBytes
        }
      }
    } catch {
      // ExternalProfiles 目录不存在时跳过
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
      const externalRootResolved = resolve(join(app.getPath('userData'), 'ExternalProfiles'))
      const snapFresh = await loadSnapshot()
      const freshActivePartitions = new Set<string>()
      const freshActiveExternals = new Set<string>()
      const markFresh = (id: string): void => {
        if (!id) return
        freshActivePartitions.add(`sess-${id}`)
        freshActiveExternals.add(id)
        freshActiveExternals.add(`${id}-fp`)
        freshActiveExternals.add(`${id}-chrome`)
      }
      for (const s of snapFresh.sessions) markFresh(s.id)
      for (const liveId of deps.getLiveSessionIds?.() ?? []) markFresh(liveId)

      let removedCount = 0
      let freedBytes = 0
      const failedDirNames: string[] = []

      for (const item of before.orphanPartitions) {
        let target: string
        if (item.dirName.startsWith(EXTERNAL_ORPHAN_PREFIX)) {
          const subName = item.dirName.slice(EXTERNAL_ORPHAN_PREFIX.length)
          if (!EXTERNAL_PROFILE_DIR_RE.test(subName)) continue
          if (freshActiveExternals.has(subName)) continue
          target = resolve(join(externalRootResolved, subName))
          if (!target.startsWith(`${externalRootResolved}${sep}`)) continue
        } else {
          if (!ORPHAN_PARTITION_DIR_RE.test(item.dirName)) continue
          if (freshActivePartitions.has(item.dirName)) continue
          target = resolve(join(partitionsRootResolved, item.dirName))
          if (!target.startsWith(`${partitionsRootResolved}${sep}`)) continue
        }
        try {
          const st = await lstat(target)
          if (st.isSymbolicLink() || !st.isDirectory()) continue
          await rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 })
          removedCount += 1
          freedBytes += item.sizeBytes
        } catch (error) {
          console.warn(`[clouddock:settings] 清理孤儿数据目录 ${item.dirName} 失败:`, error)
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

  async function exportVault(payload: VaultExportPayload): Promise<VaultExportResult> {
    const passErr = validateVaultPassphrase(payload?.passphrase ?? '')
    if (passErr) return { ok: false, error: passErr }

    const win = deps.getMainWindow()
    const defaultName = `clouddock-backup-${formatVaultFilenameStamp()}.cdvault`
    const saveRes = await dialog.showSaveDialog(win && !win.isDestroyed() ? win : undefined!, {
      title: '导出跨机加密备份包（.cdvault）',
      defaultPath: join(app.getPath('desktop'), defaultName),
      filters: [{ name: '模钥加密备份包 (.cdvault)', extensions: ['cdvault'] }],
      showsTagField: false
    })
    if (saveRes.canceled || !saveRes.filePath) {
      return { ok: false, cancelled: true }
    }

    const finalPath = saveRes.filePath.toLowerCase().endsWith('.cdvault')
      ? saveRes.filePath
      : `${saveRes.filePath}.cdvault`

    try {
      const [db, sessionsSnap] = await Promise.all([deps.storage.load(), loadSnapshot()])

      const portableProxies: PortableProxyItem[] = db.proxies.map((p) => {
        const { passwordEnc, ...rest } = p
        return {
          ...rest,
          passwordPlain: passwordEnc ? decryptSecret(passwordEnc) : ''
        }
      })

      const portableTwoFas: PortableTwoFaItem[] = db.twoFaEntries.map((entry) => {
        const { secretEnc, ...rest } = entry
        return {
          ...rest,
          secretPlain: secretEnc ? decryptSecret(secretEnc) : ''
        }
      })

      const {
        botTokenEnc,
        customProxyUrlEnc,
        cooldownState: _unusedCooldown,
        ...tgPublicFields
      } = db.telegramConfig
      void _unusedCooldown
      const botTokenPlain = botTokenEnc ? decryptSecret(botTokenEnc).trim() : ''
      const customProxyUrlPlain = customProxyUrlEnc
        ? decryptSecret(customProxyUrlEnc).trim()
        : (db.telegramConfig.customProxyUrl ?? '').trim()

      const portableSessions: PortableSessionItem[] = sessionsSnap.sessions.map((s) => ({
        id: s.id,
        name: s.name,
        note: s.note,
        workspaceId: s.workspaceId,
        lastUrl: s.lastUrl,
        tabs: s.tabs.map((t) => ({ url: t.url })),
        activeTabIndex: s.activeTabIndex,
        proxy: s.proxy
      }))

      const portableMeta: VaultPayloadV1['accountMeta'] = {}
      let bankCardsCount = 0
      for (const [sid, meta] of Object.entries(db.accountMeta)) {
        if (meta.bankCard?.trim()) bankCardsCount += 1
        portableMeta[sid] = { ...meta }
      }

      const vaultPayload: VaultPayloadV1 = {
        schemaVersion: VAULT_PAYLOAD_SCHEMA_VERSION,
        exportedAt: Date.now(),
        sourcePlatform: process.platform,
        appVersion: app.getVersion(),
        settings: { ...db.settings },
        workspaces: sessionsSnap.workspaces.map((w) => ({ ...w })),
        sessions: portableSessions,
        accountMeta: portableMeta,
        proxies: portableProxies,
        twoFaEntries: portableTwoFas,
        savedAddresses: db.savedAddresses.map((a) => ({ ...a })),
        exchangeRates: {
          ...db.exchangeRates,
          rates: { ...db.exchangeRates.rates }
        },
        collectorConfig: { ...db.collectorConfig },
        telegramConfig: {
          ...tgPublicFields,
          targets: db.telegramConfig.targets.map((t) => ({ ...t })),
          customProxyUrl: '',
          botTokenPlain,
          customProxyUrlPlain
        }
      }

      const encryptedText = encryptVaultPayload(vaultPayload, payload.passphrase)
      const tmpPath = `${finalPath}.tmp-${randomBytes(4).toString('hex')}`
      await writeFile(tmpPath, encryptedText, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') {
        await chmod(tmpPath, 0o600).catch(() => undefined)
      }
      await rename(tmpPath, finalPath)
      if (process.platform !== 'win32') {
        await chmod(finalPath, 0o600).catch(() => undefined)
      }

      const summary: VaultContentsSummary = {
        sessionsCount: portableSessions.length,
        workspacesCount: vaultPayload.workspaces.length,
        proxiesCount: portableProxies.length,
        twoFaCount: portableTwoFas.length,
        bankCardsCount,
        addressesCount: vaultPayload.savedAddresses.length,
        hasTelegramBot: botTokenPlain.length > 0
      }

      return {
        ok: true,
        filePath: finalPath,
        fileName: basename(finalPath),
        summary
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async function importVault(payload: VaultImportPayload): Promise<VaultImportResult> {
    const passErr = validateVaultPassphrase(payload?.passphrase ?? '')
    if (passErr) return { ok: false, error: passErr }
    const mode: VaultImportMode = payload?.mode === 'replace' ? 'replace' : 'merge'

    const win = deps.getMainWindow()
    const openRes = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined!, {
      title: '选择要恢复的跨机加密备份包（.cdvault）',
      properties: ['openFile'],
      filters: [{ name: '模钥加密备份包 (.cdvault)', extensions: ['cdvault'] }]
    })
    if (openRes.canceled || openRes.filePaths.length === 0) {
      return { ok: false, cancelled: true }
    }

    const chosenPath = openRes.filePaths[0]
    const fileName = basename(chosenPath)

    try {
      const fileStat = await stat(chosenPath)
      if (!fileStat.isFile() || fileStat.size === 0) {
        return { ok: false, error: '所选备份文件为空或无效' }
      }
      if (fileStat.size > MAX_VAULT_FILE_BYTES) {
        return { ok: false, error: '备份文件体积超过 20 MB 上限，已拒绝读取' }
      }

      const rawText = await readFile(chosenPath, 'utf8')
      const { envelope, payload: incoming } = decryptVaultPayload(rawText, payload.passphrase)

      // 写入前为本机原有数据库与会话列表自动留存安全备份
      const userDataDir = app.getPath('userData')
      const stamp = Date.now()
      for (const fname of ['clouddock-db.json', 'sessions.json']) {
        const src = join(userDataDir, fname)
        const dst = join(userDataDir, `${fname}.pre-vault-${stamp}.bak`)
        await copyFile(src, dst)
          .then(() => (process.platform !== 'win32' ? chmod(dst, 0o600).catch(() => undefined) : undefined))
          .catch(() => undefined)
      }

      const importedWorkspaces = Array.isArray(incoming.workspaces) ? incoming.workspaces : []
      const importedSessions = Array.isArray(incoming.sessions) ? incoming.sessions : []
      const importedProxies = Array.isArray(incoming.proxies) ? incoming.proxies : []
      const importedTwoFas = Array.isArray(incoming.twoFaEntries) ? incoming.twoFaEntries : []
      const importedAddresses = Array.isArray(incoming.savedAddresses) ? incoming.savedAddresses : []
      const importedMeta =
        incoming.accountMeta && typeof incoming.accountMeta === 'object' ? incoming.accountMeta : {}

      // 1. 先恢复/合并 sessions.json（分组 + 窗口列表 + 备注 + 预设标签）
      const validImportedSessions: StoredSession[] = []
      const validWsIds = new Set<string>()
      const cleanWorkspaces: StoredWorkspace[] = []
      for (const ws of importedWorkspaces) {
        if (!ws || typeof ws.id !== 'string' || !ws.id.trim() || typeof ws.name !== 'string') continue
        if (validWsIds.has(ws.id)) continue
        validWsIds.add(ws.id)
        cleanWorkspaces.push({
          id: ws.id.trim(),
          name: ws.name.trim().slice(0, 30) || '未命名分组',
          lastActiveSessionId: null
        })
      }

      for (const s of importedSessions) {
        if (!s || typeof s.id !== 'string' || !SESSION_ID_RE.test(s.id)) continue
        const tabs = Array.isArray(s.tabs)
          ? s.tabs
              .filter((t) => t && typeof t.url === 'string' && t.url.trim().length > 0)
              .map((t) => ({ url: t.url.trim() }))
          : []
        const safeTabs =
          tabs.length > 0
            ? tabs
            : s.lastUrl && typeof s.lastUrl === 'string'
              ? [{ url: s.lastUrl }]
              : []
        const activeIdx =
          typeof s.activeTabIndex === 'number' &&
          Number.isInteger(s.activeTabIndex) &&
          s.activeTabIndex >= 0 &&
          s.activeTabIndex < safeTabs.length
            ? s.activeTabIndex
            : 0
        validImportedSessions.push({
          id: s.id,
          name: (typeof s.name === 'string' && s.name.trim() ? s.name.trim() : s.id).slice(0, 80),
          note: typeof s.note === 'string' ? s.note.slice(0, 200) : '',
          pageTitle: '',
          lastUrl: safeTabs[activeIdx]?.url ?? '',
          tabs: safeTabs,
          activeTabIndex: activeIdx,
          workspaceId:
            typeof s.workspaceId === 'string' && validWsIds.has(s.workspaceId)
              ? s.workspaceId
              : null,
          proxy: s.proxy ?? null
        })
      }

      let restoredSessionsCount = 0
      let restoredWorkspacesCount = 0
      const updatedSessionsSnapshot = await mutateSnapshot((snap) => {
        if (mode === 'replace') {
          snap.workspaces = cleanWorkspaces
          snap.sessions = validImportedSessions
          snap.activeId = validImportedSessions[0]?.id ?? null
          snap.activeWorkspaceId = WORKSPACE_VIEW_ALL
          restoredWorkspacesCount = cleanWorkspaces.length
          restoredSessionsCount = validImportedSessions.length
          return { ...snap }
        }

        const existingWsIds = new Set(snap.workspaces.map((w) => w.id))
        for (const ws of cleanWorkspaces) {
          if (!existingWsIds.has(ws.id)) {
            snap.workspaces.push(ws)
            existingWsIds.add(ws.id)
            restoredWorkspacesCount += 1
          }
        }
        const existingSessionMap = new Map(snap.sessions.map((s) => [s.id, s]))
        for (const imp of validImportedSessions) {
          const cur = existingSessionMap.get(imp.id)
          if (!cur) {
            snap.sessions.push({
              ...imp,
              workspaceId: imp.workspaceId && existingWsIds.has(imp.workspaceId) ? imp.workspaceId : null
            })
            existingSessionMap.set(imp.id, imp)
            restoredSessionsCount += 1
          } else {
            if (!cur.note && imp.note) cur.note = imp.note
            if (cur.workspaceId === null && imp.workspaceId && existingWsIds.has(imp.workspaceId)) {
              cur.workspaceId = imp.workspaceId
            }
          }
        }
        if (!snap.activeId && snap.sessions.length > 0) {
          snap.activeId = snap.sessions[0].id
        }
        return { ...snap }
      })

      // 2. 恢复/合并 clouddock-db.json，并全部使用本机 safeStorage 重新加密落盘
      let restoredProxiesCount = 0
      let restoredTwoFaCount = 0
      let restoredBankCardsCount = 0
      let restoredAddressesCount = 0
      let restoredTelegramBot = false

      const samePlatform = envelope.sourcePlatform === process.platform

      await deps.storage.mutate((db) => {
        const proxyIdRemap = new Map<string, string>()

        if (mode === 'replace') {
          db.proxies = []
        }

        const existingProxyIds = new Set(db.proxies.map((p) => p.id))
        const existingProxyBySig = new Map<string, string>(
          db.proxies.map((p) => [proxySignature(p), p.id])
        )

        for (const imp of importedProxies) {
          if (!imp || typeof imp.host !== 'string' || !imp.host.trim()) continue
          const sig = proxySignature(imp)
          const matchedExistingId = existingProxyIds.has(imp.id)
            ? imp.id
            : existingProxyBySig.get(sig)
          if (matchedExistingId) {
            proxyIdRemap.set(imp.id, matchedExistingId)
            continue
          }
          const { passwordPlain, ...rest } = imp
          const storedProxy: StoredProxyRecord = {
            ...rest,
            hasPassword: Boolean(passwordPlain),
            passwordEnc: passwordPlain ? encryptSecret(passwordPlain) : '',
            status: rest.status === 'online' ? 'unchecked' : rest.status
          }
          db.proxies.push(storedProxy)
          existingProxyIds.add(storedProxy.id)
          existingProxyBySig.set(sig, storedProxy.id)
          proxyIdRemap.set(imp.id, storedProxy.id)
          restoredProxiesCount += 1
        }

        const validProxyIds = new Set(db.proxies.map((p) => p.id))
        if (mode === 'replace') {
          db.accountMeta = {}
        }
        for (const [sid, rawMeta] of Object.entries(importedMeta)) {
          if (!SESSION_ID_RE.test(sid) || !rawMeta || typeof rawMeta !== 'object') continue
          const mappedProxyId = rawMeta.proxyId
            ? (proxyIdRemap.get(rawMeta.proxyId) ??
              (validProxyIds.has(rawMeta.proxyId) ? rawMeta.proxyId : null))
            : null
          const cleanCard = typeof rawMeta.bankCard === 'string' ? rawMeta.bankCard.trim().slice(0, 64) : ''
          const existing = db.accountMeta[sid]
          const cleanStartupUrls = Array.isArray(rawMeta.startupUrls)
            ? normalizeStartupUrls(rawMeta.startupUrls)
            : undefined
          const cleanKernelMode =
            rawMeta.kernelMode === 'fingerprint' || rawMeta.kernelMode === 'genuine_chrome'
              ? rawMeta.kernelMode
              : undefined
          if (!existing || mode === 'replace') {
            db.accountMeta[sid] = {
              ...rawMeta,
              sessionId: sid,
              proxyId: mappedProxyId,
              bankCard: cleanCard || undefined,
              ...(cleanKernelMode ? { kernelMode: cleanKernelMode } : { kernelMode: undefined }),
              ...(cleanStartupUrls !== undefined ? { startupUrls: cleanStartupUrls } : {}),
              fingerprintSeed: rawMeta.fingerprintSeed || generateFingerprintSeed(),
              updatedAt: Date.now()
            }
            if (cleanCard) restoredBankCardsCount += 1
          } else {
            if (!existing.email && rawMeta.email) existing.email = rawMeta.email
            if (!existing.bankCard && cleanCard) {
              existing.bankCard = cleanCard
              restoredBankCardsCount += 1
            }
            if (!existing.proxyId && mappedProxyId) existing.proxyId = mappedProxyId
            if (!existing.preferredCountry && rawMeta.preferredCountry) {
              existing.preferredCountry = rawMeta.preferredCountry
            }
            if (!existing.kernelMode && cleanKernelMode) {
              existing.kernelMode = cleanKernelMode
            }
            if (existing.startupUrls === undefined && cleanStartupUrls !== undefined) {
              existing.startupUrls = cleanStartupUrls
            }
            if (existing.manualProxyOnly === undefined && typeof rawMeta.manualProxyOnly === 'boolean') {
              existing.manualProxyOnly = rawMeta.manualProxyOnly
            }
            if (
              existing.allowDirectBypass === undefined &&
              typeof rawMeta.allowDirectBypass === 'boolean' &&
              !existing.proxyId
            ) {
              existing.allowDirectBypass = rawMeta.allowDirectBypass
            }
            existing.updatedAt = Date.now()
          }
        }

        // 2FA 密钥去重并经新机 safeStorage 重加密
        if (mode === 'replace') {
          db.twoFaEntries = []
        }
        const existingTwoFaIds = new Set(db.twoFaEntries.map((t) => t.id))
        const existingTwoFaSecrets = new Set(
          db.twoFaEntries
            .map((t) => (t.secretEnc ? decryptSecret(t.secretEnc).replace(/\s+/g, '').toUpperCase() : ''))
            .filter(Boolean)
        )
        for (const imp of importedTwoFas) {
          if (!imp || typeof imp.secretPlain !== 'string') continue
          const cleanSecret = imp.secretPlain.replace(/\s+/g, '').toUpperCase()
          if (!cleanSecret) continue
          if (existingTwoFaIds.has(imp.id) || existingTwoFaSecrets.has(cleanSecret)) continue
          const { secretPlain: _s, ...rest } = imp
          void _s
          const storedEntry: StoredTwoFaRecord = {
            ...rest,
            secretEnc: encryptSecret(cleanSecret)
          }
          db.twoFaEntries.push(storedEntry)
          existingTwoFaIds.add(storedEntry.id)
          existingTwoFaSecrets.add(cleanSecret)
          restoredTwoFaCount += 1
        }

        // 常用地址去重恢复
        if (mode === 'replace') {
          db.savedAddresses = []
        }
        const existingAddrIds = new Set(db.savedAddresses.map((a) => a.id))
        const existingAddrSigs = new Set(db.savedAddresses.map((a) => addressSignature(a)))
        for (const imp of importedAddresses) {
          if (!imp || typeof imp.street !== 'string' || typeof imp.countryCode !== 'string') continue
          const sig = addressSignature(imp)
          if (existingAddrIds.has(imp.id) || existingAddrSigs.has(sig)) continue
          db.savedAddresses.push({ ...imp })
          existingAddrIds.add(imp.id)
          existingAddrSigs.add(sig)
          restoredAddressesCount += 1
        }

        // Telegram 配置（Bot Token 与自定义代理均走本机 safeStorage 重新加密）
        const impTg = incoming.telegramConfig
        if (impTg && typeof impTg === 'object') {
          const impToken = typeof impTg.botTokenPlain === 'string' ? impTg.botTokenPlain.trim() : ''
          const impProxyUrl =
            typeof impTg.customProxyUrlPlain === 'string' ? impTg.customProxyUrlPlain.trim() : ''
          const impPoolProxyId = impTg.poolProxyId
            ? (proxyIdRemap.get(impTg.poolProxyId) ??
              (validProxyIds.has(impTg.poolProxyId) ? impTg.poolProxyId : null))
            : null
          const targetHasToken = Boolean(db.telegramConfig.botTokenEnc)

          if (mode === 'replace' || !targetHasToken) {
            const {
              botTokenPlain: _t,
              customProxyUrlPlain: _p,
              ...tgRest
            } = impTg
            void _t
            void _p
            db.telegramConfig = {
              ...db.telegramConfig,
              ...tgRest,
              poolProxyId: impPoolProxyId,
              customProxyUrl: impProxyUrl,
              botTokenEnc: impToken ? encryptSecret(impToken) : db.telegramConfig.botTokenEnc,
              customProxyUrlEnc: impProxyUrl ? encryptSecret(impProxyUrl) : '',
              targets: Array.isArray(impTg.targets) ? impTg.targets.map((t) => ({ ...t })) : [],
              cooldownState: {}
            }
            if (impToken) restoredTelegramBot = true
          } else if (Array.isArray(impTg.targets)) {
            const existingTargetKeys = new Set(
              db.telegramConfig.targets.map((t) => `${t.chatId}|${t.threadId ?? ''}`)
            )
            for (const t of impTg.targets) {
              const key = `${t.chatId}|${t.threadId ?? ''}`
              if (!existingTargetKeys.has(key)) {
                db.telegramConfig.targets.push({ ...t })
                existingTargetKeys.add(key)
              }
            }
          }
        }

        // 系统设置、汇率与采集配置
        if (incoming.settings && typeof incoming.settings === 'object') {
          const curKernelPath = db.settings.externalKernelPath
          if (mode === 'replace') {
            db.settings = {
              ...DEFAULT_CLOUDDOCK_SETTINGS,
              ...incoming.settings,
              defaultStartupUrls:
                incoming.settings.defaultStartupUrls !== undefined
                  ? normalizeStartupUrls(incoming.settings.defaultStartupUrls)
                  : [],
              defaultNewWindowProxyMode:
                incoming.settings.defaultNewWindowProxyMode === 'auto' ||
                incoming.settings.defaultNewWindowProxyMode === 'direct_bypass' ||
                incoming.settings.defaultNewWindowProxyMode === 'unbound'
                  ? incoming.settings.defaultNewWindowProxyMode
                  : DEFAULT_CLOUDDOCK_SETTINGS.defaultNewWindowProxyMode,
              defaultNewWindowManualProxyOnly:
                typeof incoming.settings.defaultNewWindowManualProxyOnly === 'boolean'
                  ? incoming.settings.defaultNewWindowManualProxyOnly
                  : false,
              defaultBrowserKernel:
                incoming.settings.defaultBrowserKernel === 'genuine_chrome'
                  ? 'genuine_chrome'
                  : 'fingerprint',
              strictDnsOnGenuineChrome:
                typeof incoming.settings.strictDnsOnGenuineChrome === 'boolean'
                  ? incoming.settings.strictDnsOnGenuineChrome
                  : false,
              defaultSplitDock:
                typeof incoming.settings.defaultSplitDock === 'boolean'
                  ? incoming.settings.defaultSplitDock
                  : DEFAULT_CLOUDDOCK_SETTINGS.defaultSplitDock,
              splitDockSingleFocus:
                typeof incoming.settings.splitDockSingleFocus === 'boolean'
                  ? incoming.settings.splitDockSingleFocus
                  : DEFAULT_CLOUDDOCK_SETTINGS.splitDockSingleFocus,
              quickLinks: normalizeQuickLinks(incoming.settings.quickLinks),
              externalKernelPath: samePlatform
                ? incoming.settings.externalKernelPath || curKernelPath
                : curKernelPath
            }
          } else {
            if (
              (db.settings.defaultStartupUrls ?? []).length === 0 &&
              Array.isArray(incoming.settings.defaultStartupUrls) &&
              incoming.settings.defaultStartupUrls.length > 0
            ) {
              db.settings.defaultStartupUrls = normalizeStartupUrls(
                incoming.settings.defaultStartupUrls
              )
            }
            if (
              incoming.settings.defaultNewWindowProxyMode === 'auto' ||
              incoming.settings.defaultNewWindowProxyMode === 'direct_bypass' ||
              incoming.settings.defaultNewWindowProxyMode === 'unbound'
            ) {
              db.settings.defaultNewWindowProxyMode = incoming.settings.defaultNewWindowProxyMode
            }
            if (typeof incoming.settings.defaultNewWindowManualProxyOnly === 'boolean') {
              db.settings.defaultNewWindowManualProxyOnly =
                incoming.settings.defaultNewWindowManualProxyOnly
            }
            if (
              incoming.settings.defaultBrowserKernel === 'fingerprint' ||
              incoming.settings.defaultBrowserKernel === 'genuine_chrome'
            ) {
              db.settings.defaultBrowserKernel = incoming.settings.defaultBrowserKernel
            }
            if (typeof incoming.settings.strictDnsOnGenuineChrome === 'boolean') {
              db.settings.strictDnsOnGenuineChrome = incoming.settings.strictDnsOnGenuineChrome
            }
            if (typeof incoming.settings.defaultSplitDock === 'boolean') {
              db.settings.defaultSplitDock = incoming.settings.defaultSplitDock
            }
            if (typeof incoming.settings.splitDockSingleFocus === 'boolean') {
              db.settings.splitDockSingleFocus = incoming.settings.splitDockSingleFocus
            }
            if (
              db.settings.appName === DEFAULT_CLOUDDOCK_SETTINGS.appName &&
              incoming.settings.appName?.trim()
            ) {
              db.settings.appName = incoming.settings.appName.trim().slice(0, 40)
            }
            const curLinks = normalizeQuickLinks(db.settings.quickLinks)
            const curUrls = new Set(curLinks.map((l) => l.url.toLowerCase()))
            for (const l of normalizeQuickLinks(incoming.settings.quickLinks)) {
              if (!curUrls.has(l.url.toLowerCase())) {
                curLinks.push(l)
                curUrls.add(l.url.toLowerCase())
              }
            }
            db.settings.quickLinks = curLinks
            if (Array.isArray(incoming.settings.autoTranslateHosts)) {
              const mergedHosts = new Set([
                ...(db.settings.autoTranslateHosts ?? []),
                ...incoming.settings.autoTranslateHosts
                  .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
                  .map((h) => h.trim().toLowerCase())
              ])
              db.settings.autoTranslateHosts = [...mergedHosts].slice(0, 200)
            }
          }
        }

        if (mode === 'replace' && incoming.exchangeRates?.rates) {
          db.exchangeRates = {
            ...incoming.exchangeRates,
            rates: { ...incoming.exchangeRates.rates, USD: 1 }
          }
        }
        if (mode === 'replace' && incoming.collectorConfig) {
          db.collectorConfig = {
            ...db.collectorConfig,
            ...incoming.collectorConfig,
            lastCompletedRunAt: null
          }
        }
      })

      // 广播最新会话快照与设置给主窗口并触发全模块同步刷新
      const mainWin = deps.getMainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send(SESSIONS_CHANNELS.changed, updatedSessionsSnapshot)
      }
      const nextSettings = await get()
      broadcast(nextSettings)
      await deps.onVaultImported?.()

      return {
        ok: true,
        fileName,
        mode,
        sourcePlatform: envelope.sourcePlatform,
        exportedAt: envelope.createdAt,
        summary: {
          sessionsCount: restoredSessionsCount,
          workspacesCount: restoredWorkspacesCount,
          proxiesCount: restoredProxiesCount,
          twoFaCount: restoredTwoFaCount,
          bankCardsCount: restoredBankCardsCount,
          addressesCount: restoredAddressesCount,
          hasTelegramBot: restoredTelegramBot
        }
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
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
    ipcMain.handle(CLOUDDOCK_CHANNELS.vaultExport, (event, payload: VaultExportPayload) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return exportVault(payload)
    })
    ipcMain.handle(CLOUDDOCK_CHANNELS.vaultImport, (event, payload: VaultImportPayload) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return importVault(payload)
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

  return {
    get,
    update,
    inspectPartitions,
    cleanupOrphanPartitions,
    exportVault,
    importVault,
    registerIpc
  }
}
