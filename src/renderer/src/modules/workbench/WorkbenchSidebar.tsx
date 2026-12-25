// 专业指纹浏览器工作台编排容器：托管全宽环境管理大表 + 新建/批量导入/分组管理/统一编辑资料/Cookie 导入弹窗 + 真内核启动/聚焦/关闭/单采
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Input, Modal } from 'antd'
import {
  WORKSPACE_VIEW_ALL,
  WORKSPACE_VIEW_UNGROUPED,
  type StoredSession
} from '../../../../shared/sessions'
import {
  DEFAULT_QUICK_LINKS,
  GOOGLE_QUICK_URLS,
  normalizeStartupUrls,
  type BatchImportAccountRow,
  type BrowserKernelMode,
  type NewWindowProxyMode
} from '../../../../shared/modules'
import { confirmSessionDelete, showWorkspacePicker } from '../../dialogs'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'
import CreateAccountModal from './CreateAccountModal'
import QuickLinksManageModal from './QuickLinksManageModal'
import WorkbenchExpandedTable, { type ExpandedStatusFilter } from './WorkbenchExpandedTable'
import WorkbenchSplitDockPanel from './WorkbenchSplitDockPanel'

type StatusFilter = ExpandedStatusFilter

function parseCsvLines(text: string): BatchImportAccountRow[] {
  const rows: BatchImportAccountRow[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/[,\t|]/).map((p) => p.trim())
    const name = parts[0] || ''
    const email = parts[1] || ''
    const groupName = parts[2] || ''
    const preferredCountry = parts[3] || 'US'
    const bankCard = parts[4] || ''
    if (!name && !email) continue
    rows.push({
      name: name || email.split('@')[0],
      email,
      groupName: groupName || undefined,
      preferredCountry,
      bankCard: bankCard || undefined
    })
  }
  return rows
}

function normalizeCardKey(card: string | undefined): string {
  return (card ?? '').replace(/[\s-]+/g, '').toLowerCase()
}

export default function WorkbenchSidebar(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const sessions = useSessionsStore((s) => s.sessions)
  const activeId = useSessionsStore((s) => s.activeId)
  const workspaces = useSessionsStore((s) => s.workspaces)
  const activeWorkspaceId = useSessionsStore((s) => s.activeWorkspaceId)
  const selectSession = useSessionsStore((s) => s.selectSession)
  const renameSession = useSessionsStore((s) => s.renameSession)
  const removeSession = useSessionsStore((s) => s.removeSession)
  const cloneSession = useSessionsStore((s) => s.cloneSession)
  const setSessionNote = useSessionsStore((s) => s.setSessionNote)
  const moveSessionToWorkspace = useSessionsStore((s) => s.moveSessionToWorkspace)
  const switchWorkspace = useSessionsStore((s) => s.switchWorkspace)
  const createWorkspace = useSessionsStore((s) => s.createWorkspace)
  const renameWorkspace = useSessionsStore((s) => s.renameWorkspace)
  const deleteWorkspace = useSessionsStore((s) => s.deleteWorkspace)

  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const proxies = useCloudDockStore((s) => s.proxies)
  const billing = useCloudDockStore((s) => s.billing)
  const settings = useCloudDockStore((s) => s.settings)
  const runningBrowsers = useCloudDockStore((s) => s.runningBrowsers)
  const splitDockActive = useCloudDockStore((s) => s.splitDockActive)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const batchImportAccounts = useCloudDockStore((s) => s.batchImportAccounts)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const bindProxyToSession = useCloudDockStore((s) => s.bindProxyToSession)
  const rotateSessionIp = useCloudDockStore((s) => s.rotateSessionIp)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const setOverlayModalOpen = useCloudDockStore((s) => s.setOverlayModalOpen)
  const launchExternalBrowser = useCloudDockStore((s) => s.launchExternalBrowser)
  const focusExternalBrowser = useCloudDockStore((s) => s.focusExternalBrowser)
  const closeExternalBrowser = useCloudDockStore((s) => s.closeExternalBrowser)
  const openUrlInExternalBrowser = useCloudDockStore((s) => s.openUrlInExternalBrowser)
  const migrateLegacyCookies = useCloudDockStore((s) => s.migrateLegacyCookies)
  const importRawCookies = useCloudDockStore((s) => s.importRawCookies)
  const readActivePageBilling = useCloudDockStore((s) => s.readActivePageBilling)
  const startVtApi = useCloudDockStore((s) => s.startVtApi)
  const startVtSa = useCloudDockStore((s) => s.startVtSa)
  const startVtSaAutoBatch = useCloudDockStore((s) => s.startVtSaAutoBatch)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)

  const proxyById = useMemo(() => new Map(proxies.map((p) => [p.id, p])), [proxies])
  const runningMap = useMemo(
    () => new Map(runningBrowsers.map((inst) => [inst.sessionId, inst])),
    [runningBrowsers]
  )
  const wsNameMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces])

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [openingIds, setOpeningIds] = useState<Set<string>>(() => new Set())
  const [collectingIds, setCollectingIds] = useState<Set<string>>(() => new Set())
  const rotatingIpIdsRef = useRef<Set<string>>(new Set())

  // 新建单个账号环境弹窗
  const [createOpen, setCreateOpen] = useState(false)

  // 批量导入弹窗
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState(
    'gcp-us-001,account01@gmail.com,主力中转 A 组,US,******6352\ngcp-us-002,account02@gmail.com,主力中转 A 组,US,4532 1234 5678 6352\ngcp-jp-003,account03@gmail.com,客户 B 组,JP,8821'
  )
  const [importStartupText, setImportStartupText] = useState('')
  const [importProxyMode, setImportProxyMode] = useState<NewWindowProxyMode>('direct_bypass')
  const [importing, setImporting] = useState(false)

  // 分组管理弹窗
  const [groupManageOpen, setGroupManageOpen] = useState(false)
  const [groupManageCreateInput, setGroupManageCreateInput] = useState('')
  const [groupManageEditingId, setGroupManageEditingId] = useState<string | null>(null)
  const [groupManageEditingName, setGroupManageEditingName] = useState('')
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<{
    id: string
    name: string
    count: number
  } | null>(null)
  const [deletingGroup, setDeletingGroup] = useState(false)

  // 统一编辑资料弹窗（窗口名称 + 备注 + 谷歌邮箱 + 银行卡 + 启动网址 + 浏览器内核）
  const [editTarget, setEditTarget] = useState<StoredSession | null>(null)
  const [editNameInput, setEditNameInput] = useState('')
  const [noteInput, setNoteInput] = useState('')
  const [emailInput, setEmailInput] = useState('')
  const [bankCardInput, setBankCardInput] = useState('')
  const [editStartupUrlsInput, setEditStartupUrlsInput] = useState('')
  const [kernelModeInput, setKernelModeInput] = useState<'' | BrowserKernelMode>('')
  const [savingProfile, setSavingProfile] = useState(false)
  const [quickLinksManageOpen, setQuickLinksManageOpen] = useState(false)

  // 导入 Cookie 弹窗（直接写入真内核 Profile）
  const [cookieTarget, setCookieTarget] = useState<StoredSession | null>(null)
  const [cookieText, setCookieText] = useState('')
  const [importingCookies, setImportingCookies] = useState(false)

  const openProfileEditModal = useCallback((target: StoredSession): void => {
    const meta = useCloudDockStore.getState().accountMeta[target.id]
    setEditTarget(target)
    setEditNameInput(target.name || '')
    setNoteInput(target.note || '')
    setEmailInput(meta?.email || '')
    setBankCardInput(meta?.bankCard || '')
    const initialStartup = Array.isArray(meta?.startupUrls)
      ? meta.startupUrls
      : Array.isArray(target.tabs)
        ? target.tabs.map((t) => t.url).filter((u) => /^https?:\/\//i.test(u))
        : []
    setEditStartupUrlsInput(initialStartup.join('\n'))
    setKernelModeInput(meta?.kernelMode ?? '')
  }, [])

  const anyModalOpen =
    createOpen ||
    importOpen ||
    groupManageOpen ||
    deleteGroupTarget !== null ||
    editTarget !== null ||
    cookieTarget !== null ||
    quickLinksManageOpen
  useEffect(() => {
    setOverlayModalOpen(anyModalOpen, 'sidebar')
    return () => setOverlayModalOpen(false, 'sidebar')
  }, [anyModalOpen, setOverlayModalOpen])

  const handleLaunchAccount = useCallback(
    async (
      sessionId: string,
      mode: 'auto' | 'google_login' | 'external_kernel' = 'auto'
    ): Promise<void> => {
      void selectSession(sessionId)
      setOpeningIds((prev) => {
        const next = new Set(prev)
        next.add(sessionId)
        return next
      })
      try {
        const res = await launchExternalBrowser({ sessionId, mode })
        if (!res.ok) {
          if (res.needKernelSetup) {
            message.warning(res.error || '未检测到可用的真内核浏览器，请前往设置页检查内核路径')
            setActiveView('settings')
            return
          }
          message.warning(res.error || '启动浏览器失败')
          if (res.error && (res.error.includes('硬熔断') || res.error.includes('代理'))) {
            openProxyPicker(sessionId)
          }
          return
        }
        if (res.reusedExisting) {
          message.success(`已聚焦运行中的 ${res.engineName || '真内核浏览器'} 窗口`)
        } else {
          const migrateTail =
            res.pushedCookieCount && res.pushedCookieCount > 0
              ? `（已首次自动迁入旧内置浏览器 ${res.pushedCookieCount} 条 Cookie）`
              : ''
          message.success(
            `已启动 ${res.engineName || '真内核浏览器'}${res.pid ? ` · PID ${res.pid}` : ''}${migrateTail}`
          )
        }
      } catch (err) {
        message.error(`启动浏览器异常：${err instanceof Error ? err.message : String(err)}`)
      } finally {
        setOpeningIds((prev) => {
          const next = new Set(prev)
          next.delete(sessionId)
          return next
        })
      }
    },
    [launchExternalBrowser, message, openProxyPicker, selectSession, setActiveView]
  )

  const handleFocusAccount = useCallback(
    async (sessionId: string): Promise<void> => {
      void selectSession(sessionId)
      const ok = await focusExternalBrowser(sessionId)
      if (!ok) {
        await handleLaunchAccount(sessionId, 'auto')
      }
    },
    [focusExternalBrowser, handleLaunchAccount, selectSession]
  )

  const handleCloseAccount = useCallback(
    async (sessionId: string): Promise<void> => {
      const target = useSessionsStore.getState().sessions.find((s) => s.id === sessionId)
      const res = await closeExternalBrowser(sessionId)
      if (!res.ok) {
        message.warning(res.error || '关闭浏览器窗口失败')
      } else if (res.closedCount > 0) {
        message.success(`已安全关闭「${target?.name ?? sessionId}」的真内核浏览器`)
      }
    },
    [closeExternalBrowser, message]
  )

  const handleRestartAccount = useCallback(
    async (sessionId: string): Promise<void> => {
      const target = useSessionsStore.getState().sessions.find((s) => s.id === sessionId)
      setOpeningIds((prev) => {
        const next = new Set(prev)
        next.add(sessionId)
        return next
      })
      try {
        await closeExternalBrowser(sessionId)
        const res = await launchExternalBrowser({ sessionId, mode: 'auto' })
        if (!res.ok) {
          message.warning(res.error || '重启浏览器失败')
          if (res.error && (res.error.includes('硬熔断') || res.error.includes('代理'))) {
            openProxyPicker(sessionId)
          }
          return
        }
        message.success(
          `已安全重启「${target?.name ?? sessionId}」的 ${res.engineName || '真内核浏览器'}，新代理与内核配置已生效`
        )
      } finally {
        setOpeningIds((prev) => {
          const next = new Set(prev)
          next.delete(sessionId)
          return next
        })
      }
    },
    [closeExternalBrowser, launchExternalBrowser, message, openProxyPicker]
  )

  const handleCollectOne = useCallback(
    async (sessionId: string): Promise<void> => {
      const target = useSessionsStore.getState().sessions.find((s) => s.id === sessionId)
      setCollectingIds((prev) => {
        const next = new Set(prev)
        next.add(sessionId)
        return next
      })
      const hide = message.loading(`正在使用真内核静默采集「${target?.name ?? sessionId}」余额...`, 0)
      try {
        const res = await readActivePageBilling(sessionId)
        if (!res.ok) {
          message.warning(res.error || '采集失败，请确认账号登录状态与代理可用')
        } else {
          message.success(res.summaryText || `「${target?.name ?? sessionId}」余额采集完成`)
        }
      } catch (err) {
        message.error(`采集异常：${err instanceof Error ? err.message : String(err)}`)
      } finally {
        hide()
        setCollectingIds((prev) => {
          const next = new Set(prev)
          next.delete(sessionId)
          return next
        })
      }
    },
    [message, readActivePageBilling]
  )

  const handleBatchLaunch = useCallback(
    async (sessionIds: string[]): Promise<void> => {
      const toLaunch = sessionIds.filter((id) => !runningMap.has(id))
      if (toLaunch.length === 0) {
        message.info('所选环境均已在运行中')
        return
      }
      let okCount = 0
      let failCount = 0
      for (const sid of toLaunch) {
        const res = await launchExternalBrowser({ sessionId: sid, mode: 'auto' })
        if (res.ok) okCount += 1
        else failCount += 1
        await new Promise((resolve) => setTimeout(resolve, 350))
      }
      if (failCount === 0) {
        message.success(`批量启动完成：已打开 ${okCount} 个真内核浏览器窗口`)
      } else {
        message.warning(`批量启动完成：成功 ${okCount} 个，失败/受熔断拦截 ${failCount} 个`)
      }
    },
    [launchExternalBrowser, message, runningMap]
  )

  const handleBatchClose = useCallback(
    async (sessionIds: string[]): Promise<void> => {
      const liveIds = sessionIds.filter((id) => runningMap.has(id))
      if (liveIds.length === 0) {
        message.info('勾选的环境当前均未运行')
        return
      }
      let closed = 0
      for (const sid of liveIds) {
        const res = await closeExternalBrowser(sid)
        if (res.ok) closed += res.closedCount
      }
      message.success(`已安全关闭 ${closed} 个真内核浏览器窗口`)
    },
    [closeExternalBrowser, message, runningMap]
  )

  // 订阅原生行右键菜单动作
  useEffect(() => {
    const off = window.api.sessions.onRowMenuAction((payload) => {
      const target = useSessionsStore.getState().sessions.find((s) => s.id === payload.id)
      if (!target) return
      if (payload.key === 'openExternal') {
        void handleLaunchAccount(target.id, 'auto')
      } else if (payload.key === 'rename') {
        setEditingId(target.id)
        setEditingName(target.name)
      } else if (payload.key === 'editNote') {
        openProfileEditModal(target)
      } else if (payload.key === 'importCookies') {
        setCookieTarget(target)
        setCookieText('')
      } else if (payload.key === 'migrateLegacyCookies') {
        const hide = message.loading(`正在为「${target.name}」从旧内置浏览器迁入登录态 Cookie...`, 0)
        void migrateLegacyCookies(target.id)
          .then((res) => {
            if (!res.ok) {
              message.warning(res.error || res.hint || '迁移旧 Cookie 失败')
            } else {
              message.success(
                res.hint ||
                  `已将旧内置浏览器 ${res.migratedCount} 条 Cookie 迁入真内核配置目录（含 ${res.googleAuthCount} 条谷歌凭证）`
              )
            }
          })
          .catch((err) => {
            message.error(`迁移异常：${err instanceof Error ? err.message : String(err)}`)
          })
          .finally(() => hide())
      } else if (payload.key === 'clone') {
        void cloneSession(target.id, target.workspaceId)
      } else if (payload.key === 'delete') {
        void confirmSessionDelete(target.name).then(async (confirmed) => {
          if (!confirmed) return
          await removeSession(target.id)
          message.success(`已删除环境「${target.name}」`)
        })
      } else if (payload.key === 'move') {
        void showWorkspacePicker({ kind: 'workspace-move-single', sessionId: target.id }).then(
          async (res) => {
            if (res.status === 'picked') {
              await moveSessionToWorkspace(target.id, res.workspaceId)
            }
          }
        )
      } else if (payload.key === 'proxy') {
        openProxyPicker(target.id)
      } else if (payload.key === 'rotateIp') {
        if (rotatingIpIdsRef.current.has(target.id)) {
          message.info(`「${target.name}」正在换新 IP，请稍候...`)
          return
        }
        rotatingIpIdsRef.current.add(target.id)
        const hideLoading = message.loading(`正在为「${target.name}」提取并测活新 IP...`, 0)
        void rotateSessionIp(target.id)
          .then((res) => {
            if (!res.ok) {
              message.warning(res.error || '换新 IP 失败，请重试')
              return
            }
            const ipChange =
              res.oldExitIp && res.newExitIp && res.oldExitIp !== res.newExitIp
                ? `${res.oldExitIp} → ${res.newExitIp}`
                : res.newExitIp || res.proxyName || '新出口'
            const metaTail = [
              res.country || '',
              res.latencyMs ? `${res.latencyMs}ms` : '',
              res.clonedForIsolation ? '已独立分叉不干扰其他号' : ''
            ]
              .filter(Boolean)
              .join(' · ')
            const modePrefix =
              res.mode === 'session_rotated'
                ? '已刷新动态会话并切到新 IP'
                : res.mode === 'api_extracted'
                  ? '已从提取接口拉取新 IP'
                  : res.mode === 'pool_switched'
                    ? `已切换至代理「${res.proxyName || '新代理'}」`
                    : '已刷新动态代理出口'
            const isRunningDirect = useCloudDockStore
              .getState()
              .runningBrowsers.some(
                (inst) => inst.sessionId === target.id && inst.launchedProxyMode === 'direct'
              )
            if (isRunningDirect) {
              message.warning(
                `${modePrefix}：${ipChange}${metaTail ? `（${metaTail}）` : ''}，但该环境正以本地直连运行中，请点击「⚠ 重开生效」重启窗口以走新代理`
              )
            } else {
              message.success(
                `${modePrefix}：${ipChange}${metaTail ? `（${metaTail}）` : ''}，连接池已热重置`
              )
            }
          })
          .catch((err) => {
            message.error(`换新 IP 异常：${err instanceof Error ? err.message : String(err)}`)
          })
          .finally(() => {
            hideLoading()
            rotatingIpIdsRef.current.delete(target.id)
          })
      } else if (payload.key === 'directConnect') {
        const curMeta = useCloudDockStore.getState().accountMeta[target.id]
        const hadProxy = Boolean(curMeta?.proxyId)
        if (!hadProxy && curMeta?.allowDirectBypass) {
          message.info(`「${target.name}」当前已是本地直连（不走代理）`)
          return
        }
        void (async () => {
          try {
            await updateAccountMeta({ sessionId: target.id, allowDirectBypass: true })
            if (hadProxy) {
              const res = await bindProxyToSession({ sessionId: target.id, proxyId: null })
              if (!res.ok) {
                message.error(res.error || '解除原代理失败')
                return
              }
            }
            message.success(
              `「${target.name}」已改为本地直连（不走代理，原代理空位已释放，其他账号仍受硬熔断保护）`
            )
          } catch (err) {
            message.error(`切换本地直连失败：${err instanceof Error ? err.message : String(err)}`)
          }
        })()
      } else if (payload.key === 'toggleManualProxyOnly') {
        const curMeta = useCloudDockStore.getState().accountMeta[target.id]
        const nextManual = !curMeta?.manualProxyOnly
        void updateAccountMeta({ sessionId: target.id, manualProxyOnly: nextManual })
          .then(() => {
            if (nextManual) {
              message.success(
                `「${target.name}」已锁定为「🔒 仅手动指定 IP」，不再参与随机 / 一键自动分配`
              )
            } else {
              message.success(`「${target.name}」已恢复允许自动分配代理`)
            }
          })
          .catch((err) => {
            message.error(`更新代理锁定状态失败：${err instanceof Error ? err.message : String(err)}`)
          })
      } else if (payload.key === 'runVtApi') {
        void selectSession(target.id)
        void startVtApi(target.id).then((res) => {
          if (res.alreadyRunning) {
            message.info('当前已有一项 VT API 任务在运行，已定位到同一任务进度')
          } else if (!res.ok && res.error) {
            message.warning(res.error)
          }
        })
      } else if (payload.key === 'runVtSaJson') {
        void selectSession(target.id)
        void startVtSa(target.id).then((res) => {
          if (res.alreadyRunning) {
            message.info('当前已有一项服务账号 JSON 任务在进行中，已定位到同一任务进度')
          } else if (!res.ok && res.error) {
            message.warning(res.error)
          }
        })
      } else if (payload.key === 'runVtSaAuto3') {
        void selectSession(target.id)
        void startVtSaAutoBatch({ sessionId: target.id, count: 3, autoTestCall: true }).then((res) => {
          if (res.alreadyRunning) {
            message.info('当前已有一项服务账号 JSON 任务在进行中，已定位到同一任务进度')
          } else if (!res.ok && res.error) {
            message.warning(res.error)
          }
        })
      }
    })
    return () => off()
  }, [
    bindProxyToSession,
    cloneSession,
    handleLaunchAccount,
    message,
    migrateLegacyCookies,
    moveSessionToWorkspace,
    openProfileEditModal,
    openProxyPicker,
    removeSession,
    rotateSessionIp,
    selectSession,
    startVtApi,
    startVtSa,
    startVtSaAutoBatch,
    updateAccountMeta
  ])

  const debtCount = useMemo(
    () =>
      sessions.reduce((cnt, s) => {
        const b = billing[s.id]
        const hasDebt =
          (b?.gcpBalance !== null && b?.gcpBalance !== undefined && b.gcpBalance < 0) ||
          (b?.aisBalance !== null && b?.aisBalance !== undefined && b.aisBalance < 0)
        return cnt + (hasDebt ? 1 : 0)
      }, 0),
    [sessions, billing]
  )

  const cardUsageMap = useMemo(() => {
    const map = new Map<string, number>()
    for (const s of sessions) {
      const key = normalizeCardKey(accountMeta[s.id]?.bankCard)
      if (!key) continue
      map.set(key, (map.get(key) ?? 0) + 1)
    }
    return map
  }, [sessions, accountMeta])

  const workspaceCountMap = useMemo(() => {
    const counts = new Map<string, number>()
    for (const s of sessions) {
      if (s.workspaceId) {
        counts.set(s.workspaceId, (counts.get(s.workspaceId) ?? 0) + 1)
      }
    }
    return counts
  }, [sessions])

  const commitInlineRename = async (): Promise<void> => {
    if (!editingId) return
    const next = editingName.trim()
    const id = editingId
    setEditingId(null)
    if (!next) return
    const ok = await renameSession(id, next)
    if (ok) message.success(`环境已重命名为「${next}」`)
    else message.error('重命名失败，请重试')
  }

  const handleOpenImportModal = (): void => {
    setImportStartupText((settings.defaultStartupUrls ?? []).join('\n'))
    setImportProxyMode(settings.defaultNewWindowProxyMode ?? 'direct_bypass')
    setImportOpen(true)
  }

  const handleBatchImport = async (): Promise<void> => {
    const rows = parseCsvLines(importText)
    if (rows.length === 0) {
      message.warning('请输入至少一行账号（格式：窗口名,邮箱,分组名,国家）')
      return
    }
    setImporting(true)
    try {
      const defaultWs =
        activeWorkspaceId === WORKSPACE_VIEW_ALL || activeWorkspaceId === WORKSPACE_VIEW_UNGROUPED
          ? null
          : activeWorkspaceId
      const res = await batchImportAccounts({
        rows,
        defaultWorkspaceId: defaultWs,
        startupUrls: normalizeStartupUrls(importStartupText)
      })
      let autoBoundMsg = ''
      if (importProxyMode === 'auto' && res.createdSessionIds.length > 0) {
        const matchRes = await autoMatchProxies({
          sessionIds: res.createdSessionIds,
          onlyUnboundOrOffline: true
        })
        autoBoundMsg = `，自动匹配空位代理 ${matchRes.assignedCount} 个${matchRes.insufficientCount > 0 ? `（${matchRes.insufficientCount} 个余量不足待补配）` : ''}`
      } else if (importProxyMode === 'direct_bypass' && res.createdSessionIds.length > 0) {
        await Promise.all(
          res.createdSessionIds.map((sid) =>
            updateAccountMeta({ sessionId: sid, allowDirectBypass: true })
          )
        )
        autoBoundMsg = '，已设为本地直连（不绑代理）'
      } else if (importProxyMode === 'unbound') {
        autoBoundMsg = '，暂未绑定代理（受全局硬熔断保护）'
      }
      setImportOpen(false)
      message.success(
        `成功批量导入 ${res.createdCount} 个指纹浏览器环境${autoBoundMsg}${res.createdWorkspaces.length > 0 ? `（新建分组：${res.createdWorkspaces.join('、')}）` : ''}`
      )
      if (res.createdSessionIds[0]) {
        await selectSession(res.createdSessionIds[0])
      }
    } catch (error) {
      console.error(error)
      message.error('批量导入失败，请检查输入格式')
    } finally {
      setImporting(false)
    }
  }

  const requestDeleteGroup = (id: string): void => {
    const name = wsNameMap.get(id) ?? id
    const count = workspaceCountMap.get(id) ?? 0
    setDeleteGroupTarget({ id, name, count })
  }

  const handleConfirmDeleteGroup = async (): Promise<void> => {
    if (!deleteGroupTarget) return
    setDeletingGroup(true)
    try {
      const { id, name, count } = deleteGroupTarget
      const ok = await deleteWorkspace(id)
      if (ok) {
        if (groupManageEditingId === id) {
          setGroupManageEditingId(null)
          setGroupManageEditingName('')
        }
        message.success(
          count > 0
            ? `已删除分组「${name}」，组内 ${count} 个环境已自动移入「未分组」`
            : `已删除空分组「${name}」`
        )
        setDeleteGroupTarget(null)
      } else {
        message.error(`删除分组「${name}」失败，请重试`)
      }
    } finally {
      setDeletingGroup(false)
    }
  }

  const handleManageCreateGroup = async (): Promise<void> => {
    const name = groupManageCreateInput.trim()
    if (!name) return
    const created = await createWorkspace(name)
    if (created) {
      setGroupManageCreateInput('')
      message.success(`已新建分组「${created.name}」`)
    }
  }

  const handleManageCommitRename = async (): Promise<void> => {
    if (!groupManageEditingId) return
    const name = groupManageEditingName.trim()
    if (!name) return
    const ok = await renameWorkspace(groupManageEditingId, name)
    if (ok) message.success(`分组已重命名为「${name}」`)
    setGroupManageEditingId(null)
    setGroupManageEditingName('')
  }

  const handleBatchMoveToWorkspace = async (
    sessionIds: string[],
    targetWorkspaceId: string | null
  ): Promise<void> => {
    for (const sid of sessionIds) {
      await moveSessionToWorkspace(sid, targetWorkspaceId)
    }
  }

  const handleSaveProfileEdit = async (): Promise<void> => {
    if (!editTarget) return
    const trimmedName = editNameInput.trim()
    if (!trimmedName) {
      message.warning('环境名称不能为空')
      return
    }
    setSavingProfile(true)
    try {
      if (trimmedName !== editTarget.name) {
        const renameOk = await renameSession(editTarget.id, trimmedName)
        if (!renameOk) {
          message.error('修改环境名称失败，请重试')
          return
        }
      }
      const trimmedNote = noteInput.trim()
      if (trimmedNote !== (editTarget.note || '')) {
        const noteOk = await setSessionNote(editTarget.id, trimmedNote)
        if (!noteOk) {
          message.error('修改备注失败，请重试')
          return
        }
      }
      await updateAccountMeta({
        sessionId: editTarget.id,
        email: emailInput.trim(),
        bankCard: bankCardInput.trim(),
        startupUrls: normalizeStartupUrls(editStartupUrlsInput),
        kernelMode: kernelModeInput === '' ? null : kernelModeInput
      })
      setEditTarget(null)
      message.success('环境资料、启动网址与内核设置已保存并实时同步')
    } finally {
      setSavingProfile(false)
    }
  }

  const handleImportCookies = async (): Promise<void> => {
    if (!cookieTarget) return
    if (!cookieText.trim()) {
      message.warning('请粘贴 JSON 数组、Netscape 文本或 Cookie 请求头')
      return
    }
    setImportingCookies(true)
    try {
      const res = await importRawCookies({
        sessionId: cookieTarget.id,
        rawText: cookieText
      })
      if (!res.ok) {
        message.warning(res.error || '导入 Cookie 失败')
        return
      }
      message.success(
        `已成功向「${cookieTarget.name}」的真内核浏览器写入 ${res.importedCount} 条 Cookie${res.failedCount > 0 ? `（跳过 ${res.failedCount} 条无效项）` : ''}`
      )
      setCookieTarget(null)
      setCookieText('')
    } finally {
      setImportingCookies(false)
    }
  }

  const handleOpenQuickLink = useCallback(
    async (url: string): Promise<void> => {
      const targetSessionId = activeId ?? runningBrowsers[0]?.sessionId ?? sessions[0]?.id ?? null
      if (!targetSessionId) {
        message.warning('请先创建一个账号环境')
        return
      }
      const res = await openUrlInExternalBrowser({
        sessionId: targetSessionId,
        url,
        activate: true
      })
      if (!res.ok) {
        message.warning(res.error || '打开快捷网页失败')
        if (res.error && (res.error.includes('硬熔断') || res.error.includes('代理'))) {
          openProxyPicker(targetSessionId)
        }
      }
    },
    [activeId, runningBrowsers, sessions, openUrlInExternalBrowser, message, openProxyPicker]
  )

  const globalDefaultKernelLabel =
    (settings.defaultBrowserKernel ?? 'fingerprint') === 'genuine_chrome'
      ? '🌐 本机正版 Chrome'
      : '🧬 C++ 指纹内核'
  const quickLinks = settings.quickLinks ?? DEFAULT_QUICK_LINKS

  return (
    <>
      {splitDockActive ? (
        <WorkbenchSplitDockPanel
          sessions={sessions}
          workspaces={workspaces}
          activeId={activeId}
          activeWorkspaceId={activeWorkspaceId}
          search={search}
          statusFilter={statusFilter}
          proxyById={proxyById}
          wsNameMap={wsNameMap}
          runningMap={runningMap}
          openingIds={openingIds}
          collectingIds={collectingIds}
          debtCount={debtCount}
          onSearchChange={setSearch}
          onWorkspaceChange={(wsId) => void switchWorkspace(wsId)}
          onStatusFilterChange={setStatusFilter}
          onSelectRow={(sid) => void selectSession(sid)}
          onLaunchAccount={(sid, mode) => void handleLaunchAccount(sid, mode)}
          onFocusAccount={(sid) => void handleFocusAccount(sid)}
          onRestartAccount={(sid) => void handleRestartAccount(sid)}
          onCloseAccount={(sid) => void handleCloseAccount(sid)}
          onCollectOne={(sid) => void handleCollectOne(sid)}
          onOpenQuickLink={(url) => void handleOpenQuickLink(url)}
          onOpenManageQuickLinks={() => setQuickLinksManageOpen(true)}
          onOpenCreate={() => setCreateOpen(true)}
          onOpenEditMeta={openProfileEditModal}
          onOpenManageGroups={() => setGroupManageOpen(true)}
          editingId={editingId}
          editingName={editingName}
          onEditingNameChange={setEditingName}
          onCommitInlineRename={() => void commitInlineRename()}
          onCancelInlineRename={() => setEditingId(null)}
        />
      ) : (
        <WorkbenchExpandedTable
          sessions={sessions}
          workspaces={workspaces}
          activeId={activeId}
          activeWorkspaceId={activeWorkspaceId}
          search={search}
          statusFilter={statusFilter}
          proxyById={proxyById}
          wsNameMap={wsNameMap}
          runningMap={runningMap}
          openingIds={openingIds}
          collectingIds={collectingIds}
          cardUsageMap={cardUsageMap}
          debtCount={debtCount}
          onSearchChange={setSearch}
          onWorkspaceChange={(wsId) => void switchWorkspace(wsId)}
          onStatusFilterChange={setStatusFilter}
          onSelectRow={(sid) => void selectSession(sid)}
          onLaunchAccount={(sid, mode) => void handleLaunchAccount(sid, mode)}
          onFocusAccount={(sid) => void handleFocusAccount(sid)}
          onRestartAccount={(sid) => void handleRestartAccount(sid)}
          onCloseAccount={(sid) => void handleCloseAccount(sid)}
          onCollectOne={(sid) => void handleCollectOne(sid)}
          onBatchLaunch={handleBatchLaunch}
          onBatchClose={handleBatchClose}
          onOpenCreate={() => setCreateOpen(true)}
          onOpenImport={handleOpenImportModal}
          onOpenEditMeta={openProfileEditModal}
          onOpenManageGroups={() => setGroupManageOpen(true)}
          onBatchMoveToWorkspace={handleBatchMoveToWorkspace}
          editingId={editingId}
          editingName={editingName}
          onEditingNameChange={setEditingName}
          onCommitInlineRename={() => void commitInlineRename()}
          onCancelInlineRename={() => setEditingId(null)}
        />
      )}

      {/* 新建环境弹窗 */}
      {createOpen && (
        <CreateAccountModal
          open={createOpen}
          activeWorkspaceId={activeWorkspaceId}
          workspaces={workspaces}
          sessionCount={sessions.length}
          onClose={() => setCreateOpen(false)}
        />
      )}

      {/* 批量导入弹窗 */}
      <Modal
        title="批量导入指纹浏览器环境"
        open={importOpen}
        confirmLoading={importing}
        onOk={() => void handleBatchImport()}
        onCancel={() => setImportOpen(false)}
        okText="立即导入"
        cancelText="取消"
        width={560}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-muted)' }}>
            每行一个环境，格式：
            <code className="cd-mono">窗口名称,谷歌邮箱,分组名(可选),国家代码(可选),绑定银行卡(可选)</code>
            <br />
            1 个环境 = 1 个独立持久化真内核 Profile + 独立硬件指纹（默认不自动打开网站）。
          </div>
          <Input.TextArea
            rows={5}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 12 }}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>默认打开网站（留空 = 不打开网站）</span>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  className={`cd-btn ${!importStartupText.trim() ? 'cd-btn-primary' : ''}`}
                  style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                  onClick={() => setImportStartupText('')}
                >
                  空白页
                </button>
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                  onClick={() => setImportStartupText(GOOGLE_QUICK_URLS.gcpBilling)}
                >
                  GCP 结算
                </button>
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                  onClick={() =>
                    setImportStartupText(
                      `${GOOGLE_QUICK_URLS.gcpBilling}\n${GOOGLE_QUICK_URLS.aiStudio}`
                    )
                  }
                >
                  GCP + AIS
                </button>
              </div>
            </div>
            <Input.TextArea
              autoSize={{ minRows: 1, maxRows: 3 }}
              value={importStartupText}
              onChange={(e) => setImportStartupText(e.target.value)}
              placeholder="留空 = 不打开网站（空白页）；如需默认打开，每行一个网址"
              style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
            />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600 }}>导入后代理绑定方式</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`cd-btn ${importProxyMode === 'direct_bypass' ? 'cd-btn-primary' : ''}`}
                style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                onClick={() => setImportProxyMode('direct_bypass')}
              >
                不默认绑定（本地直连）
              </button>
              <button
                type="button"
                className={`cd-btn ${importProxyMode === 'unbound' ? 'cd-btn-primary' : ''}`}
                style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                onClick={() => setImportProxyMode('unbound')}
              >
                不默认绑定（留空受熔断）
              </button>
              <button
                type="button"
                className={`cd-btn ${importProxyMode === 'auto' ? 'cd-btn-primary' : ''}`}
                style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                onClick={() => setImportProxyMode('auto')}
              >
                自动匹配代理空位
              </button>
            </div>
          </div>
        </div>
      </Modal>

      {/* 分组管理弹窗 */}
      <Modal
        title={`管理账号分组（共 ${workspaces.length} 个）`}
        open={groupManageOpen}
        onCancel={() => {
          setGroupManageOpen(false)
          setGroupManageEditingId(null)
          setGroupManageEditingName('')
        }}
        footer={null}
        width={480}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <Input
              value={groupManageCreateInput}
              maxLength={20}
              placeholder="输入新分组名称，回车新建..."
              onChange={(e) => setGroupManageCreateInput(e.target.value)}
              onPressEnter={() => void handleManageCreateGroup()}
            />
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 32, padding: '0 14px', flexShrink: 0 }}
              disabled={!groupManageCreateInput.trim()}
              onClick={() => void handleManageCreateGroup()}
            >
              + 新建分组
            </button>
          </div>
          <div
            style={{
              fontSize: 11.5,
              color: 'var(--cd-text-muted)',
              padding: '6px 10px',
              borderRadius: 6,
              background: 'var(--cd-bg-soft)'
            }}
          >
            说明：删除分组只会移除分组标签，不会删除任何环境、Cookie 或账单数据，组内环境会自动归入「未分组」。
          </div>
          {workspaces.length === 0 ? (
            <div style={{ padding: '20px 0', textAlign: 'center', color: 'var(--cd-text-faint)' }}>
              暂无自定义分组，可在上方输入名称新建
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 340, overflowY: 'auto' }}>
              {workspaces.map((w) => {
                const cnt = workspaceCountMap.get(w.id) ?? 0
                const isEditingRow = groupManageEditingId === w.id
                const isCurrent = activeWorkspaceId === w.id
                return (
                  <div
                    key={w.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: `1px solid ${isCurrent ? 'var(--cd-brand)' : 'var(--cd-border)'}`,
                      background: 'var(--cd-bg-elev)'
                    }}
                  >
                    {isEditingRow ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}>
                        <Input
                          size="small"
                          maxLength={20}
                          autoFocus
                          value={groupManageEditingName}
                          onChange={(e) => setGroupManageEditingName(e.target.value)}
                          onPressEnter={() => void handleManageCommitRename()}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              setGroupManageEditingId(null)
                              setGroupManageEditingName('')
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="cd-btn cd-btn-primary"
                          style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                          onClick={() => void handleManageCommitRename()}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                          onClick={() => {
                            setGroupManageEditingId(null)
                            setGroupManageEditingName('')
                          }}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span style={{ fontWeight: 600, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {w.name}
                          </span>
                          <span className="cd-badge cd-badge-blue cd-num">{cnt} 个环境</span>
                          {isCurrent && <span className="cd-badge cd-badge-green">当前</span>}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="cd-btn"
                            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                            onClick={() => {
                              setGroupManageEditingId(w.id)
                              setGroupManageEditingName(w.name)
                            }}
                          >
                            重命名
                          </button>
                          <button
                            type="button"
                            className="cd-btn cd-btn-danger"
                            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                            onClick={() => requestDeleteGroup(w.id)}
                          >
                            删除
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </Modal>

      {/* 删除分组二次确认弹窗 */}
      <Modal
        title={deleteGroupTarget ? `确认删除分组「${deleteGroupTarget.name}」？` : '确认删除分组'}
        open={deleteGroupTarget !== null}
        onOk={() => void handleConfirmDeleteGroup()}
        onCancel={() => setDeleteGroupTarget(null)}
        confirmLoading={deletingGroup}
        okText="确认删除"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        width={400}
      >
        <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--cd-text)' }}>
          {deleteGroupTarget && deleteGroupTarget.count > 0 ? (
            <>
              该分组内目前有 <strong>{deleteGroupTarget.count} 个环境</strong>。删除分组
              <strong>不会删除任何环境或登录数据</strong>，它们会自动安全移入「未分组」。
            </>
          ) : (
            <>该分组内当前没有环境，删除后将立即移除该分组。</>
          )}
        </div>
      </Modal>

      {/* 统一编辑资料弹窗（环境名 + 备注 + 邮箱 + 银行卡 + 浏览器内核） */}
      <Modal
        title={editTarget ? `编辑环境资料：${editTarget.name}` : '编辑环境资料'}
        open={editTarget !== null}
        confirmLoading={savingProfile}
        onOk={() => void handleSaveProfileEdit()}
        onCancel={() => setEditTarget(null)}
        okText="保存"
        cancelText="取消"
        width={500}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>环境名称</div>
            <Input
              maxLength={50}
              value={editNameInput}
              placeholder="环境显示名称（如项目名或邮箱）"
              onChange={(e) => setEditNameInput(e.target.value)}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              环境备注（紧邻名称显示，支持搜索）
            </div>
            <Input.TextArea
              rows={2}
              maxLength={200}
              value={noteInput}
              placeholder="填写客户名、用途说明或自定义备注..."
              onChange={(e) => setNoteInput(e.target.value)}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              关联谷歌邮箱（可选）
            </div>
            <Input
              maxLength={120}
              value={emailInput}
              placeholder="例如：account@gmail.com（可留空）"
              onChange={(e) => setEmailInput(e.target.value)}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              绑定银行卡（可选 · 界面与 Telegram 通知原样显示不脱敏，本地加密存盘）
            </div>
            <Input
              maxLength={64}
              value={bankCardInput}
              className="cd-mono"
              placeholder="可填全卡号 / ******6352 / 尾号 6352 / 招商Visa 6352"
              onChange={(e) => setBankCardInput(e.target.value)}
            />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>
                启动默认打开网站（留空 = 不打开网站，下次打开生效）
              </span>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`cd-btn ${!editStartupUrlsInput.trim() ? 'cd-btn-primary' : ''}`}
                  style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                  onClick={() => setEditStartupUrlsInput('')}
                >
                  空白页
                </button>
                {quickLinks.map((ql) => {
                  const cur = normalizeStartupUrls(editStartupUrlsInput)
                  const selected = cur.some((u) => u.toLowerCase() === ql.url.toLowerCase())
                  return (
                    <button
                      key={ql.id}
                      type="button"
                      className={`cd-btn ${selected ? 'cd-btn-primary' : ''}`}
                      style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                      onClick={() => {
                        const next = selected
                          ? cur.filter((u) => u.toLowerCase() !== ql.url.toLowerCase())
                          : [...cur, ql.url]
                        setEditStartupUrlsInput(next.join('\n'))
                      }}
                    >
                      {ql.icon ? `${ql.icon} ` : ''}
                      {ql.label}
                    </button>
                  )
                })}
              </div>
            </div>
            <Input.TextArea
              autoSize={{ minRows: 1, maxRows: 3 }}
              value={editStartupUrlsInput}
              onChange={(e) => setEditStartupUrlsInput(e.target.value)}
              placeholder="留空 = 仅打开空白新标签页；如需自动打开，每行输入一个网址（如 https://ip.me）"
              style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
              浏览器内核（下次打开生效；不同内核独立 Profile 隔离）
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`cd-btn ${kernelModeInput === '' ? 'cd-btn-primary' : ''}`}
                style={{ height: 28, padding: '0 10px', fontSize: 11.5 }}
                onClick={() => setKernelModeInput('')}
              >
                跟随全局默认（{globalDefaultKernelLabel}）
              </button>
              <button
                type="button"
                className={`cd-btn ${kernelModeInput === 'fingerprint' ? 'cd-btn-primary' : ''}`}
                style={{ height: 28, padding: '0 10px', fontSize: 11.5 }}
                onClick={() => setKernelModeInput('fingerprint')}
              >
                🧬 C++ 指纹内核
              </button>
              <button
                type="button"
                className={`cd-btn ${kernelModeInput === 'genuine_chrome' ? 'cd-btn-primary' : ''}`}
                style={{ height: 28, padding: '0 10px', fontSize: 11.5 }}
                onClick={() => setKernelModeInput('genuine_chrome')}
              >
                🌐 本机正版 Chrome
              </button>
            </div>
          </div>
        </div>
      </Modal>

      {/* 导入 Cookie 弹窗 */}
      <Modal
        title={cookieTarget ? `导入 Cookie 到真内核：${cookieTarget.name}` : '导入 Cookie'}
        open={cookieTarget !== null}
        confirmLoading={importingCookies}
        onOk={() => void handleImportCookies()}
        onCancel={() => {
          setCookieTarget(null)
          setCookieText('')
        }}
        okText="写入真内核配置目录"
        cancelText="取消"
        width={540}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-muted)' }}>
            支持标准 Cookie JSON 数组（EditThisCookie / Cookie-Editor 导出）、Netscape 制表符格式或{' '}
            <code className="cd-mono">name=value; ...</code> 请求头文本。写入后将直接持久化到该账号的真内核 Profile 中。
          </div>
          <Input.TextArea
            rows={8}
            value={cookieText}
            onChange={(e) => setCookieText(e.target.value)}
            placeholder='粘贴 JSON 数组（如 [{"domain":".google.com","name":"...","value":"..."}]）或 Netscape 格式文本...'
            style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
          />
        </div>
      </Modal>
      <QuickLinksManageModal
        open={quickLinksManageOpen}
        onClose={() => setQuickLinksManageOpen(false)}
      />
    </>
  )
}
