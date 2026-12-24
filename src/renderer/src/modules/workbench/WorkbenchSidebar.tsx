// 百号谷歌账号左侧管理侧栏：搜索 / 分组新增与改名 / CSV 批量导入 / 双击与按钮原地改名 / Pin 常驻 / LRU 运行态指示
import { useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Input, Modal } from 'antd'
import {
  WORKSPACE_VIEW_ALL,
  WORKSPACE_VIEW_UNGROUPED,
  type StoredSession
} from '../../../../shared/sessions'
import {
  GOOGLE_QUICK_URLS,
  convertToUsd,
  formatCurrencyAmount,
  normalizeStartupUrls,
  resolveAisCurrency,
  resolveGcpCurrency,
  type BatchImportAccountRow,
  type NewWindowProxyMode
} from '../../../../shared/modules'
import { confirmSessionDelete, showWorkspacePicker } from '../../dialogs'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'
import PaginationBar from '../components/PaginationBar'
import CreateAccountModal from './CreateAccountModal'
import WorkbenchExpandedTable, { type ExpandedStatusFilter } from './WorkbenchExpandedTable'
import {
  assessAccountLifecycle,
  type AccountLifecycleAssessment,
  type AccountLifecycleCounts
} from './accountLifecycle'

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

export interface WorkbenchSidebarProps {
  /** 当前侧栏像素宽度（>= 430px 自动切换为两行完整卡片布局 + 单行底部常驻分页） */
  sidebarWidth?: number
}

export default function WorkbenchSidebar({
  sidebarWidth = 304
}: WorkbenchSidebarProps): React.JSX.Element {
  const isWide = sidebarWidth >= 430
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
  const exchangeRates = useCloudDockStore((s) => s.exchangeRates)
  const lru = useCloudDockStore((s) => s.lru)
  const settings = useCloudDockStore((s) => s.settings)
  const togglePin = useCloudDockStore((s) => s.togglePin)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const batchImportAccounts = useCloudDockStore((s) => s.batchImportAccounts)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const bindProxyToSession = useCloudDockStore((s) => s.bindProxyToSession)
  const rotateSessionIp = useCloudDockStore((s) => s.rotateSessionIp)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const setOverlayModalOpen = useCloudDockStore((s) => s.setOverlayModalOpen)
  const sidebarExpanded = useCloudDockStore((s) => s.sidebarExpanded)
  const setSidebarExpanded = useCloudDockStore((s) => s.setSidebarExpanded)
  const sidebarDensity = useCloudDockStore((s) => s.sidebarDensity)
  const setSidebarDensity = useCloudDockStore((s) => s.setSidebarDensity)
  const vtApiState = useCloudDockStore((s) => s.vtApiState)
  const vtApiRecords = useCloudDockStore((s) => s.vtApiRecords)
  const startVtApi = useCloudDockStore((s) => s.startVtApi)
  const vtSaState = useCloudDockStore((s) => s.vtSaState)
  const vtSaRecords = useCloudDockStore((s) => s.vtSaRecords)
  const startVtSa = useCloudDockStore((s) => s.startVtSa)
  const startVtSaAutoBatch = useCloudDockStore((s) => s.startVtSaAutoBatch)
  const setVtCredBarOpen = useCloudDockStore((s) => s.setVtCredBarOpen)
  const toggleVtCredBarOpen = useCloudDockStore((s) => s.toggleVtCredBarOpen)

  const proxyById = useMemo(() => new Map(proxies.map((p) => [p.id, p])), [proxies])

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const rotatingIpIdsRef = useRef<Set<string>>(new Set())

  // 新建单个账号窗口预设弹窗状态
  const [createOpen, setCreateOpen] = useState(false)

  // 批量导入弹窗状态
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState(
    'gcp-us-001,account01@gmail.com,主力中转 A 组,US,******6352\ngcp-us-002,account02@gmail.com,主力中转 A 组,US,4532 1234 5678 6352\ngcp-jp-003,account03@gmail.com,客户 B 组,JP,8821'
  )
  const [importStartupText, setImportStartupText] = useState('')
  const [importProxyMode, setImportProxyMode] = useState<NewWindowProxyMode>('direct_bypass')
  const [importing, setImporting] = useState(false)

  // 分组创建/改名/管理/删除弹窗状态
  const [groupModalMode, setGroupModalMode] = useState<'create' | 'rename' | null>(null)
  const [groupInput, setGroupInput] = useState('')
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

  // 备注、关联邮箱与绑定银行卡编辑弹窗
  const [noteTarget, setNoteTarget] = useState<StoredSession | null>(null)
  const [noteInput, setNoteInput] = useState('')
  const [emailInput, setEmailInput] = useState('')
  const [bankCardInput, setBankCardInput] = useState('')

  const openNoteEditModal = (target: StoredSession): void => {
    const meta = useCloudDockStore.getState().accountMeta[target.id]
    setNoteTarget(target)
    setNoteInput(target.note || '')
    setEmailInput(meta?.email || '')
    setBankCardInput(meta?.bankCard || '')
  }

  const anyModalOpen =
    createOpen ||
    importOpen ||
    groupModalMode !== null ||
    groupManageOpen ||
    deleteGroupTarget !== null ||
    noteTarget !== null
  useEffect(() => {
    setOverlayModalOpen(anyModalOpen, 'sidebar')
    return () => setOverlayModalOpen(false, 'sidebar')
  }, [anyModalOpen, setOverlayModalOpen])

  // 订阅上游原生行右键菜单动作（系统级弹窗不会被 WebContentsView 遮挡）
  useEffect(() => {
    const off = window.api.sessions.onRowMenuAction((payload) => {
      const target = useSessionsStore.getState().sessions.find((s) => s.id === payload.id)
      if (!target) return
      if (payload.key === 'rename') {
        setEditingId(target.id)
        setEditingName(target.name)
      } else if (payload.key === 'editNote') {
        openNoteEditModal(target)
      } else if (payload.key === 'clone') {
        void cloneSession(target.id, target.workspaceId)
      } else if (payload.key === 'delete') {
        void confirmSessionDelete(target.name).then(async (confirmed) => {
          if (!confirmed) return
          await removeSession(target.id)
          message.success(`已删除窗口「${target.name}」`)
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
            message.success(
              `${modePrefix}：${ipChange}${metaTail ? `（${metaTail}）` : ''}，连接池已热重置`
            )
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
        useCloudDockStore.getState().setSidebarExpanded(false)
        void startVtApi(target.id).then((res) => {
          if (res.alreadyRunning) {
            message.info('当前已有一项 VT API 任务在运行，已定位到同一任务进度')
          } else if (!res.ok && res.error) {
            message.warning(res.error)
          }
        })
      } else if (payload.key === 'runVtSaJson') {
        useCloudDockStore.getState().setSidebarExpanded(false)
        void startVtSa(target.id).then((res) => {
          if (res.alreadyRunning) {
            message.info('当前已有一项服务账号 JSON 任务在进行中，已定位到同一任务进度')
          } else if (!res.ok && res.error) {
            message.warning(res.error)
          }
        })
      } else if (payload.key === 'runVtSaAuto3') {
        useCloudDockStore.getState().setSidebarExpanded(false)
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
    message,
    moveSessionToWorkspace,
    openProxyPicker,
    removeSession,
    rotateSessionIp,
    startVtApi,
    startVtSa,
    startVtSaAutoBatch,
    updateAccountMeta
  ])

  const liveSet = useMemo(() => new Set(lru.liveSessionIds), [lru.liveSessionIds])
  const wsNameMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces])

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

  const workspaceScopedSessions = useMemo(
    () =>
      sessions.filter((s) => {
        if (activeWorkspaceId === WORKSPACE_VIEW_UNGROUPED && s.workspaceId !== null) return false
        if (
          activeWorkspaceId !== WORKSPACE_VIEW_ALL &&
          activeWorkspaceId !== WORKSPACE_VIEW_UNGROUPED &&
          s.workspaceId !== activeWorkspaceId
        ) {
          return false
        }
        return true
      }),
    [sessions, activeWorkspaceId]
  )

  const { lifecycleById, crmCounts } = useMemo(() => {
    const map = new Map<string, AccountLifecycleAssessment>()
    const counts: AccountLifecycleCounts = {
      attention: 0,
      setup: 0,
      healthy: 0,
      trial: 0
    }
    for (const s of workspaceScopedSessions) {
      const meta = accountMeta[s.id]
      const boundPx = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
      const info = assessAccountLifecycle({
        session: s,
        meta,
        billing: billing[s.id],
        boundProxy: boundPx
      })
      map.set(s.id, info)
      counts[info.stage] += 1
      if (info.hasTrialCredits) counts.trial += 1
    }
    return { lifecycleById: map, crmCounts: counts }
  }, [workspaceScopedSessions, accountMeta, billing, proxyById])

  const visibleSessions = useMemo(() => {
    const q = search.trim().toLowerCase()
    const base = workspaceScopedSessions.filter((s) => {
      const meta = accountMeta[s.id]
      const b = billing[s.id]
      const boundPx = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
      const life = lifecycleById.get(s.id)
      const hasDebt =
        (b?.gcpBalance !== null && b?.gcpBalance !== undefined && b.gcpBalance < 0) ||
        (b?.aisBalance !== null && b?.aisBalance !== undefined && b.aisBalance < 0)
      if (statusFilter === 'debt' && !hasDebt) return false
      if (statusFilter === 'live' && !liveSet.has(s.id)) return false
      if (statusFilter === 'pinned' && !meta?.pinned) return false
      if (statusFilter === 'proxied' && !boundPx && !s.proxy) return false
      if (statusFilter === 'unbound' && (boundPx || s.proxy)) return false
      if (statusFilter === 'crm_attention' && life?.stage !== 'attention') return false
      if (statusFilter === 'crm_setup' && life?.stage !== 'setup') return false
      if (statusFilter === 'crm_healthy' && life?.stage !== 'healthy') return false
      if (statusFilter === 'crm_trial' && !life?.hasTrialCredits) return false
      if (q) {
        const hay =
          `${s.name} ${s.note} ${meta?.email ?? ''} ${meta?.bankCard ?? ''} ${boundPx?.host ?? ''} ${boundPx?.name ?? ''} ${s.proxy?.host ?? ''} ${wsNameMap.get(s.workspaceId ?? '') ?? ''} ${life?.label ?? ''} ${life?.reasons.join(' ') ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    // Pin 常驻置顶，其余保留原顺序
    return [...base].sort((a, b) => {
      const ap = accountMeta[a.id]?.pinned ? 1 : 0
      const bp = accountMeta[b.id]?.pinned ? 1 : 0
      return bp - ap
    })
  }, [
    workspaceScopedSessions,
    accountMeta,
    billing,
    proxyById,
    lifecycleById,
    statusFilter,
    liveSet,
    search,
    wsNameMap
  ])

  const totalPages = Math.max(1, Math.ceil(visibleSessions.length / pageSize))
  const safePage = Math.min(page, totalPages)

  // 搜索 / 切分组 / 筛选状态变化时自动回第 1 页
  const filterResetKey = `${search}\0${activeWorkspaceId}\0${statusFilter}\0${pageSize}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterResetKey)
  if (prevFilterKey !== filterResetKey) {
    setPrevFilterKey(filterResetKey)
    setPage(1)
  }

  // 选中或从「对账大盘 / 代理池 / 定时采」跳转到某个账号时，自动翻到该账号所在页
  const [prevActiveId, setPrevActiveId] = useState<string | null>(activeId)
  if (prevActiveId !== activeId) {
    setPrevActiveId(activeId)
    if (activeId) {
      const idx = visibleSessions.findIndex((s) => s.id === activeId)
      if (idx >= 0) {
        const targetPage = Math.floor(idx / pageSize) + 1
        if (targetPage !== page) setPage(targetPage)
      }
    }
  }

  const pagedSessions = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return visibleSessions.slice(start, start + pageSize)
  }, [visibleSessions, safePage, pageSize])

  const commitInlineRename = async (): Promise<void> => {
    if (!editingId) return
    const next = editingName.trim()
    const id = editingId
    setEditingId(null)
    if (!next) return
    const ok = await renameSession(id, next)
    if (ok) message.success(`窗口已重命名为「${next}」`)
    else message.error('重命名失败')
  }

  const handleOpenCreateModal = (): void => {
    setCreateOpen(true)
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
        `成功批量导入 ${res.createdCount} 个谷歌账号窗口${autoBoundMsg}${res.createdWorkspaces.length > 0 ? `（新建分组：${res.createdWorkspaces.join('、')}）` : ''}`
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

  const handleGroupModalOk = async (): Promise<void> => {
    const name = groupInput.trim()
    if (!name) return
    if (groupModalMode === 'create') {
      const created = await createWorkspace(name)
      if (created) {
        await switchWorkspace(created.id)
        message.success(`已创建分组「${created.name}」`)
      }
    } else if (
      groupModalMode === 'rename' &&
      activeWorkspaceId !== WORKSPACE_VIEW_ALL &&
      activeWorkspaceId !== WORKSPACE_VIEW_UNGROUPED
    ) {
      const ok = await renameWorkspace(activeWorkspaceId, name)
      if (ok) message.success(`分组已重命名为「${name}」`)
    }
    setGroupModalMode(null)
  }

  const canRenameCurrentGroup =
    activeWorkspaceId !== WORKSPACE_VIEW_ALL && activeWorkspaceId !== WORKSPACE_VIEW_UNGROUPED

  const workspaceCountMap = useMemo(() => {
    const counts = new Map<string, number>()
    for (const s of sessions) {
      if (s.workspaceId) {
        counts.set(s.workspaceId, (counts.get(s.workspaceId) ?? 0) + 1)
      }
    }
    return counts
  }, [sessions])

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
            ? `已删除分组「${name}」，组内 ${count} 个账号已自动移入「未分组」`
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
    if (ok) {
      message.success(`分组已重命名为「${name}」`)
    }
    setGroupManageEditingId(null)
    setGroupManageEditingName('')
  }

  const handleOpenFromExpanded = (sessionId: string): void => {
    setSidebarExpanded(false)
    void selectSession(sessionId)
  }

  const handleBatchMoveToWorkspace = async (
    sessionIds: string[],
    targetWorkspaceId: string | null
  ): Promise<void> => {
    for (const sid of sessionIds) {
      await moveSessionToWorkspace(sid, targetWorkspaceId)
    }
  }

  const sharedModals = (
    <>
      {/* 新建谷歌账号窗口预设弹窗 */}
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
        title="批量导入谷歌账号窗口"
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
            每行一个谷歌账号，格式：
            <code className="cd-mono">窗口名称,谷歌邮箱,分组名(可选),国家代码(可选),绑定银行卡(可选)</code>
            <br />
            1 个账号 = 1 个独立持久化 Cookie 窗口（默认不自动打开网站，可在下方自定义）。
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

      {/* 新建/重命名分组弹窗 */}
      <Modal
        title={groupModalMode === 'rename' ? '重命名当前分组' : '新建账号分组'}
        open={groupModalMode !== null}
        onOk={() => void handleGroupModalOk()}
        onCancel={() => setGroupModalMode(null)}
        okText="确定"
        cancelText="取消"
        width={380}
      >
        <Input
          value={groupInput}
          maxLength={20}
          placeholder="例如：主力中转 A 组、客户 B 组..."
          onChange={(e) => setGroupInput(e.target.value)}
          onPressEnter={() => void handleGroupModalOk()}
        />
      </Modal>

      {/* 分组管理弹窗（查看全部分组、新建、原地重命名、一键删除） */}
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
            说明：删除分组只会移除分组标签，不会删除任何谷歌账号窗口、Cookie 或账单数据，组内账号会自动归入「未分组」。
          </div>

          {workspaces.length === 0 ? (
            <div style={{ padding: '20px 0', textAlign: 'center', color: 'var(--cd-text-faint)' }}>
              暂无自定义分组，可在上方输入名称新建
            </div>
          ) : (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                maxHeight: 340,
                overflowY: 'auto'
              }}
            >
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
                          <span
                            style={{
                              fontWeight: 600,
                              fontSize: 13,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            {w.name}
                          </span>
                          <span className="cd-badge cd-badge-blue cd-num">{cnt} 个账号</span>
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
              该分组内目前有 <strong>{deleteGroupTarget.count} 个账号</strong>。删除分组
              <strong>不会删除任何账号或登录数据</strong>，它们会自动安全移入「未分组」。
            </>
          ) : (
            <>该分组内当前没有账号，删除后将立即移除该分组。</>
          )}
        </div>
      </Modal>

      {/* 备注、关联邮箱与绑定银行卡编辑弹窗 */}
      <Modal
        title={noteTarget ? `编辑资料：${noteTarget.name}` : '编辑资料'}
        open={noteTarget !== null}
        onOk={async () => {
          if (!noteTarget) return
          await setSessionNote(noteTarget.id, noteInput.trim())
          await updateAccountMeta({
            sessionId: noteTarget.id,
            email: emailInput.trim(),
            bankCard: bankCardInput.trim()
          })
          setNoteTarget(null)
          message.success('备注、邮箱与绑定银行卡已保存并实时同步')
        }}
        onCancel={() => setNoteTarget(null)}
        okText="保存"
        cancelText="取消"
        width={460}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              窗口备注（优先显示在左侧列表）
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
              关联谷歌邮箱（可选，清空即移除旧邮箱显示）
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
        </div>
      </Modal>
    </>
  )

  if (sidebarExpanded) {
    return (
      <>
        <WorkbenchExpandedTable
          sessions={sessions}
          workspaces={workspaces}
          activeId={activeId}
          activeWorkspaceId={activeWorkspaceId}
          search={search}
          statusFilter={statusFilter}
          proxyById={proxyById}
          wsNameMap={wsNameMap}
          liveSet={liveSet}
          cardUsageMap={cardUsageMap}
          debtCount={debtCount}
          onSearchChange={setSearch}
          onWorkspaceChange={(wsId) => void switchWorkspace(wsId)}
          onStatusFilterChange={setStatusFilter}
          onCollapse={() => setSidebarExpanded(false)}
          onOpenAccount={handleOpenFromExpanded}
          onOpenCreate={handleOpenCreateModal}
          onOpenImport={handleOpenImportModal}
          onOpenEditMeta={openNoteEditModal}
          onOpenManageGroups={() => setGroupManageOpen(true)}
          onBatchMoveToWorkspace={handleBatchMoveToWorkspace}
          editingId={editingId}
          editingName={editingName}
          onEditingNameChange={setEditingName}
          onCommitInlineRename={() => void commitInlineRename()}
          onCancelInlineRename={() => setEditingId(null)}
        />
        {sharedModals}
      </>
    )
  }

  return (
    <aside className="cd-workbench-sidebar" style={{ width: '100%' }}>
      <div className="cd-sb-head">
        <div className="cd-sb-row">
          <div className="cd-sb-title">
            <span>谷歌账号窗口</span>
            <span className="cd-count-pill cd-num">
              {visibleSessions.length}/{sessions.length}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button type="button" className="cd-btn" onClick={handleOpenCreateModal}>
              + 新建
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              onClick={handleOpenImportModal}
            >
              批量导入
            </button>
          </div>
        </div>

        <div className="cd-sb-row" style={{ gap: 4 }}>
          <input
            className="cd-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索窗口名、邮箱、备注、银行卡或 IP..."
          />
          <button
            type="button"
            className={`cd-btn ${sidebarDensity === 'compact' ? 'cd-btn-primary' : ''}`}
            style={{ height: 28, padding: '0 7px', flexShrink: 0, fontSize: 11 }}
            title={
              sidebarDensity === 'compact'
                ? '当前为收起模式（仅显示项目名称+备注，一屏看 22~28 个）；点击切回详细模式'
                : '切换为收起模式：仅显示项目名称与备注，隐藏余额/代理/银行卡，一屏展示更多项目'
            }
            onClick={() =>
              setSidebarDensity(sidebarDensity === 'compact' ? 'card' : 'compact')
            }
          >
            {sidebarDensity === 'compact' ? '详细模式' : '收起模式'}
          </button>
          <button
            type="button"
            className="cd-btn cd-btn-soft"
            style={{ height: 28, width: 28, padding: 0, flexShrink: 0, fontSize: 13 }}
            title="展开为全宽账号大表（一行一账号 + 分页 + 排序 + 批量移分组）"
            onClick={() => setSidebarExpanded(true)}
          >
            ⤢
          </button>
        </div>

        <div className="cd-sb-row">
          <select
            className="cd-select"
            value={activeWorkspaceId}
            onChange={(e) => void switchWorkspace(e.target.value)}
          >
            <option value={WORKSPACE_VIEW_ALL}>全部分组（{sessions.length}）</option>
            <option value={WORKSPACE_VIEW_UNGROUPED}>未分组</option>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="cd-btn-icon"
            title="新建分组"
            onClick={() => {
              setGroupInput('')
              setGroupModalMode('create')
            }}
          >
            +
          </button>
          <button
            type="button"
            className="cd-btn-icon"
            title="管理全部分组（新建 / 重命名 / 删除分组）"
            onClick={() => setGroupManageOpen(true)}
          >
            ⚙
          </button>
          {canRenameCurrentGroup && (
            <>
              <button
                type="button"
                className="cd-btn-icon"
                title="重命名当前分组"
                onClick={() => {
                  setGroupInput(wsNameMap.get(activeWorkspaceId) ?? '')
                  setGroupModalMode('rename')
                }}
              >
                ✎
              </button>
              <button
                type="button"
                className="cd-btn-icon"
                style={{ color: 'var(--cd-red)' }}
                title="删除当前分组（组内账号会安全移入未分组，不删号）"
                onClick={() => requestDeleteGroup(activeWorkspaceId)}
              >
                🗑
              </button>
            </>
          )}
        </div>

        <div className="cd-chips">
          {(
            [
              ['all', '全部', '显示当前分组全部账号', false],
              [
                'crm_attention',
                `待处理${crmCounts.attention > 0 ? ` ${crmCounts.attention}` : ''}`,
                `需处理异常（欠款/掉登录/停用/代理离线/赠金≤7天）：${crmCounts.attention} 个`,
                crmCounts.attention > 0
              ],
              [
                'crm_setup',
                `待配${crmCounts.setup > 0 ? ` ${crmCounts.setup}` : ''}`,
                `待补齐独立代理或银行卡：${crmCounts.setup} 个`,
                false
              ],
              [
                'live',
                `运行${lru.liveSessionIds.length}`,
                `当前活跃运行中窗口（${lru.liveSessionIds.length} 个）`,
                false
              ],
              ['pinned', '置顶', '仅看已置顶常驻窗口', false]
            ] as const
          ).map(([key, label, tooltip, showDot]) => {
            const active = statusFilter === key
            return (
              <button
                key={key}
                type="button"
                className={`cd-chip ${active ? 'active' : ''}`}
                title={tooltip}
                onClick={() => setStatusFilter(active && key !== 'all' ? 'all' : key)}
              >
                {showDot && <span className="cd-chip-dot" />}
                <span className="cd-num">{label}</span>
              </button>
            )
          })}
        </div>

        {(statusFilter === 'debt' ||
          statusFilter === 'proxied' ||
          statusFilter === 'unbound' ||
          statusFilter === 'crm_healthy' ||
          statusFilter === 'crm_trial') && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '3px 8px',
              borderRadius: 6,
              background: 'var(--cd-brand-soft)',
              color: 'var(--cd-brand)',
              fontSize: 11
            }}
          >
            <span>
              已筛选：
              {statusFilter === 'debt'
                ? '有欠款'
                : statusFilter === 'proxied'
                  ? '已配代理'
                  : statusFilter === 'unbound'
                    ? '未绑代理'
                    : statusFilter === 'crm_healthy'
                      ? '健康就绪'
                      : '含赠金可用'}
            </span>
            <button
              type="button"
              style={{
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                fontSize: 11,
                fontWeight: 600,
                padding: '0 2px'
              }}
              onClick={() => setStatusFilter('all')}
            >
              清除 ×
            </button>
          </div>
        )}

        {sidebarDensity !== 'compact' && (
          <button
            type="button"
            className="cd-btn cd-btn-soft"
            style={{ width: '100%' }}
            onClick={async () => {
              const res = await autoMatchProxies({ onlyUnboundOrOffline: true })
              const skipParts: string[] = []
              if ((res.skippedManualOnlyCount ?? 0) > 0) {
                skipParts.push(`已跳过 ${res.skippedManualOnlyCount} 个「仅手动指定 IP」账号`)
              }
              if ((res.skippedDirectBypassCount ?? 0) > 0) {
                skipParts.push(`已跳过 ${res.skippedDirectBypassCount} 个直连免熔断账号`)
              }
              const skipText = skipParts.length > 0 ? `（${skipParts.join('，')}）` : ''
              if (res.assignedCount === 0 && res.insufficientCount === 0) {
                message.info(`当前没有需要自动匹配的窗口${skipText}`)
              } else {
                message.success(
                  `自动匹配完成：已绑定 ${res.assignedCount} 个窗口${res.insufficientCount > 0 ? `，另有 ${res.insufficientCount} 个缺少空位` : ''}${skipText}`
                )
              }
            }}
          >
            ⚡ 一键自动匹配空位代理
          </button>
        )}
      </div>

      <div className="cd-acc-list">
        {visibleSessions.length === 0 ? (
          <div style={{ padding: '28px 12px', textAlign: 'center', color: 'var(--cd-text-faint)' }}>
            <div style={{ marginBottom: 8 }}>暂无匹配的谷歌账号窗口</div>
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              onClick={handleOpenImportModal}
            >
              批量导入谷歌账号
            </button>
          </div>
        ) : (
          pagedSessions.map((s) => {
            const meta = accountMeta[s.id]
            const b = billing[s.id]
            const life = lifecycleById.get(s.id)
            const gCur = resolveGcpCurrency(b)
            const aCur = resolveAisCurrency(b)
            const trialUsd =
              b?.gcpTrialRemaining !== null && b?.gcpTrialRemaining !== undefined
                ? convertToUsd(b.gcpTrialRemaining, gCur, exchangeRates.rates)
                : 0
            const boundPx = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
            const isSelected = s.id === activeId
            const isLive = liveSet.has(s.id)
            const isPinned = Boolean(meta?.pinned)
            const isEditing = editingId === s.id
            const wsLabel = s.workspaceId ? wsNameMap.get(s.workspaceId) : null
            const pxOffline = Boolean(boundPx && (!boundPx.enabled || boundPx.status === 'offline'))
            const pxOver = Boolean(boundPx && boundPx.boundCount > boundPx.maxBindings)
            const shortType =
              boundPx?.type === 'static_residential'
                ? '静'
                : boundPx?.type === 'isp_residential'
                  ? '机住'
                  : boundPx?.type === 'mobile'
                    ? '移'
                    : '动'
            const trimmedEmail = (meta?.email ?? '').trim()
            const distinctEmail =
              trimmedEmail && !s.name.toLowerCase().includes(trimmedEmail.toLowerCase())
                ? trimmedEmail
                : ''

            if (sidebarDensity === 'compact') {
              const tipParts = [
                s.name,
                s.note ? `备注: ${s.note}` : '',
                trimmedEmail ? `邮箱: ${trimmedEmail}` : '',
                meta?.bankCard ? `银行卡: ${meta.bankCard}` : '',
                meta?.manualProxyOnly ? '代理策略: 🔒 仅手动指定 IP（不参与自动分配）' : '',
                b?.gcpBalance !== null && b?.gcpBalance !== undefined
                  ? `GCP: ${b.gcpBalance < 0 ? '欠' : '余'}${formatCurrencyAmount(Math.abs(b.gcpBalance), gCur, { compact: true })}`
                  : '',
                b?.aisBalance !== null && b?.aisBalance !== undefined
                  ? `AIS: ${b.aisBalance < 0 ? '欠' : '余'}${formatCurrencyAmount(Math.abs(b.aisBalance), aCur, { compact: true })}`
                  : '',
                wsLabel ? `分组: ${wsLabel}` : '',
                life?.stage === 'attention' ? life.detail : ''
              ].filter(Boolean)
              const hasAttention = life?.stage === 'attention'
              return (
                <div
                  key={s.id}
                  className={`cd-acc-row-compact ${isSelected ? 'selected' : ''}`}
                  title={tipParts.join('\n')}
                  onClick={() => {
                    if (!isEditing) void selectSession(s.id)
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    setEditingId(s.id)
                    setEditingName(s.name)
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    window.api.sessions.popupRowMenu({
                      id: s.id,
                      x: Math.round(e.clientX),
                      y: Math.round(e.clientY),
                      context: 'workbench'
                    })
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flex: 1 }}>
                    <span
                      className={`cd-dot ${hasAttention ? 'cd-dot-red' : isLive ? 'cd-dot-green' : 'cd-dot-gray'}`}
                      title={
                        hasAttention
                          ? life.detail
                          : isLive
                            ? 'LRU 运行中'
                            : '已休眠'
                      }
                    />
                    {isPinned && <span style={{ fontSize: 10, flexShrink: 0 }}>📌</span>}
                    {isEditing ? (
                      <input
                        className="cd-input"
                        style={{ height: 22, padding: '0 6px', fontSize: 11.5, flex: 1 }}
                        value={editingName}
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditingName(e.target.value)}
                        onBlur={() => void commitInlineRename()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitInlineRename()
                          if (e.key === 'Escape') setEditingId(null)
                        }}
                      />
                    ) : (
                      <>
                        <span className="cd-acc-name">{s.name}</span>
                        {s.note && <span className="cd-acc-compact-note">· {s.note}</span>}
                      </>
                    )}
                  </div>
                </div>
              )
            }

            return (
              <div
                key={s.id}
                className={`cd-acc-card ${isWide ? 'wide' : ''} ${isSelected ? 'selected' : ''}`}
                onClick={() => {
                  if (!isEditing) void selectSession(s.id)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  window.api.sessions.popupRowMenu({
                    id: s.id,
                    x: Math.round(e.clientX),
                    y: Math.round(e.clientY),
                    context: 'workbench'
                  })
                }}
              >
                <div className="cd-sb-row">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      minWidth: 0,
                      flex: 1
                    }}
                  >
                    <span
                      className={`cd-dot ${isLive ? 'cd-dot-green' : 'cd-dot-gray'}`}
                      title={isLive ? 'LRU 运行中' : '休眠省内存（Cookie 完整保留）'}
                    />
                    {isEditing ? (
                      <input
                        className="cd-input"
                        style={{ height: 22, padding: '0 6px', fontSize: 12 }}
                        value={editingName}
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditingName(e.target.value)}
                        onBlur={() => void commitInlineRename()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitInlineRename()
                          if (e.key === 'Escape') setEditingId(null)
                        }}
                      />
                    ) : (
                      <>
                        <span
                          className="cd-acc-name"
                          style={isWide ? { flexShrink: 0, maxWidth: '58%' } : undefined}
                          title="双击或点铅笔自定义改名"
                          onDoubleClick={(e) => {
                            e.stopPropagation()
                            setEditingId(s.id)
                            setEditingName(s.name)
                          }}
                        >
                          {s.name}
                        </span>
                        {isWide && (distinctEmail || s.note || s.pageTitle) && (
                          <span
                            className="cd-acc-inline-note cd-mono"
                            title={[distinctEmail ? `邮箱: ${distinctEmail}` : '', s.note ? `备注: ${s.note}` : ''].filter(Boolean).join(' · ') || s.pageTitle || undefined}
                          >
                            {distinctEmail && (
                              <span style={{ color: 'var(--cd-brand)', marginRight: s.note ? 6 : 0 }}>
                                ✉ {distinctEmail}
                              </span>
                            )}
                            {s.note ? `· ${s.note}` : !distinctEmail && s.pageTitle ? `· ${s.pageTitle}` : ''}
                          </span>
                        )}
                      </>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    {isWide && (
                      <span
                        className={`cd-mini-tag cd-num ${boundPx && !pxOffline ? 'proxy' : ''}`}
                        style={
                          pxOffline
                            ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)', cursor: 'pointer' }
                            : pxOver || !boundPx
                              ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)', cursor: 'pointer' }
                              : { cursor: 'pointer' }
                        }
                        title={
                          meta?.manualProxyOnly
                            ? '🔒 已锁定「仅手动指定 IP」（不参与自动/随机分配），点击手动指定或修改代理'
                            : '点击打开智能代理选择器（自动匹配或手动查看每条 IP 已绑数）'
                        }
                        onClick={(e) => {
                          e.stopPropagation()
                          openProxyPicker(s.id)
                        }}
                      >
                        {meta?.manualProxyOnly ? '🔒 ' : ''}
                        {!boundPx
                          ? meta?.allowDirectBypass
                            ? '直连·免熔断'
                            : '未绑代理'
                          : pxOffline
                            ? `⚠ ${boundPx.country} 离线`
                            : pxOver
                              ? `${boundPx.country}·超额 ${boundPx.boundCount}/${boundPx.maxBindings}`
                              : `${boundPx.country}·${shortType} ${boundPx.boundCount}/${boundPx.maxBindings}`}
                      </span>
                    )}
                    <button
                      type="button"
                      className="cd-btn-icon"
                      title="自定义修改窗口名称"
                      onClick={(e) => {
                        e.stopPropagation()
                        setEditingId(s.id)
                        setEditingName(s.name)
                      }}
                    >
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      className={`cd-btn-icon ${isPinned ? 'pinned' : ''}`}
                      title={isPinned ? '已常驻（点击取消 Pin）' : 'Pin 常驻内存（防 LRU 自动休眠）'}
                      onClick={(e) => {
                        e.stopPropagation()
                        void togglePin(s.id)
                      }}
                    >
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill={isPinned ? 'currentColor' : 'none'}
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path d="M12 17v5" />
                        <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                      </svg>
                    </button>
                  </div>
                </div>

                {!isWide && distinctEmail && (
                  <div
                    className="cd-mono"
                    style={{
                      fontSize: 11,
                      color: 'var(--cd-brand)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      cursor: 'pointer'
                    }}
                    title={`关联谷歌邮箱：${distinctEmail}（点击修改备注/邮箱/银行卡）`}
                    onClick={(e) => {
                      e.stopPropagation()
                      openNoteEditModal(s)
                    }}
                  >
                    ✉ {distinctEmail}
                  </div>
                )}

                {!isWide && (
                  <div className="cd-acc-sub">
                    <span
                      className="cd-mono"
                      style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      title={[distinctEmail ? `邮箱: ${distinctEmail}` : '', s.note ? `备注: ${s.note}` : ''].filter(Boolean).join(' · ') || s.pageTitle || undefined}
                    >
                      {s.note || (!distinctEmail ? s.pageTitle : '') || '点击打开右侧真浏览器'}
                    </span>
                    <span
                      className={`cd-mini-tag cd-num ${boundPx && !pxOffline ? 'proxy' : ''}`}
                      style={
                        pxOffline
                          ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)', cursor: 'pointer' }
                          : pxOver || !boundPx
                            ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)', cursor: 'pointer' }
                            : { cursor: 'pointer' }
                      }
                      title={
                        meta?.manualProxyOnly
                          ? '🔒 已锁定「仅手动指定 IP」（不参与自动/随机分配），点击手动指定或修改代理'
                          : '点击打开智能代理选择器（自动匹配或手动查看每条 IP 已绑数）'
                      }
                      onClick={(e) => {
                        e.stopPropagation()
                        openProxyPicker(s.id)
                      }}
                    >
                      {meta?.manualProxyOnly ? '🔒 ' : ''}
                      {!boundPx
                        ? meta?.allowDirectBypass
                          ? '直连·免熔断'
                          : '未绑代理'
                        : pxOffline
                          ? `⚠ ${boundPx.country} 离线`
                          : pxOver
                            ? `${boundPx.country}·超额 ${boundPx.boundCount}/${boundPx.maxBindings}`
                            : `${boundPx.country}·${shortType} ${boundPx.boundCount}/${boundPx.maxBindings}`}
                    </span>
                  </div>
                )}

                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                  {life?.stage === 'attention' &&
                    life.nonDebtAttentionReasons.map((reason) => (
                      <span
                        key={reason}
                        className="cd-mini-tag"
                        style={{
                          background: 'var(--cd-red-soft)',
                          color: 'var(--cd-red)',
                          fontWeight: 600
                        }}
                        title={life.detail}
                      >
                        ⚠ {reason}
                      </span>
                    ))}
                  {statusFilter === 'crm_setup' && !meta?.bankCard && (
                    <span
                      className="cd-mini-tag"
                      style={{
                        background: 'var(--cd-amber-soft)',
                        color: 'var(--cd-amber)',
                        cursor: 'pointer'
                      }}
                      title="该账号尚未填写绑定银行卡，点击立即补充"
                      onClick={(e) => {
                        e.stopPropagation()
                        openNoteEditModal(s)
                      }}
                    >
                      + 待填银行卡
                    </span>
                  )}
                  {b?.gcpBalance !== null && b?.gcpBalance !== undefined && (
                    <span
                      className="cd-mini-tag cd-num"
                      style={
                        b.gcpBalance < 0
                          ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                          : { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                      }
                      title={`GCP 原始值 (${gCur}): ${b.gcpRawText ?? '—'}`}
                    >
                      GCP{' '}
                      {b.gcpBalance < 0
                        ? `欠${formatCurrencyAmount(Math.abs(b.gcpBalance), gCur, { compact: true })}`
                        : `余${formatCurrencyAmount(b.gcpBalance, gCur, { compact: true })}`}
                    </span>
                  )}
                  {b?.aisBalance !== null && b?.aisBalance !== undefined && (
                    <span
                      className="cd-mini-tag cd-num"
                      style={
                        b.aisBalance < 0
                          ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                          : { background: 'var(--cd-ais-soft)', color: 'var(--cd-ais)' }
                      }
                      title={`AI Studio 原始值 (${aCur}): ${b.aisRawText ?? '—'}`}
                    >
                      AIS{' '}
                      {b.aisBalance < 0
                        ? `欠${formatCurrencyAmount(Math.abs(b.aisBalance), aCur, { compact: true })}`
                        : `余${formatCurrencyAmount(b.aisBalance, aCur, { compact: true })}`}
                    </span>
                  )}
                  {b?.gcpTrialRemaining !== null &&
                    b?.gcpTrialRemaining !== undefined &&
                    b.gcpTrialRemaining > 0 && (
                      <span
                        className="cd-mini-tag cd-num"
                        style={
                          trialUsd < 30
                            ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)' }
                            : { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                        }
                      >
                        赠{formatCurrencyAmount(b.gcpTrialRemaining, gCur, { compact: true, decimals: 0 })}
                      </span>
                    )}
                  {(() => {
                    const isVtActive =
                      vtApiState &&
                      vtApiState.sessionId === s.id &&
                      vtApiState.status !== 'cancelled' &&
                      vtApiState.status !== 'failed' &&
                      vtApiState.status !== 'idle'
                    const vtRec = vtApiRecords[s.id]
                    if (isVtActive && vtApiState.status === 'paused') {
                      return (
                        <span
                          className="cd-mini-tag"
                          style={{ background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)' }}
                          title={vtApiState.statusMessage}
                        >
                          VT已暂停
                        </span>
                      )
                    }
                    if (
                      isVtActive &&
                      vtApiState.status !== 'created' &&
                      vtApiState.status !== 'created_syncing' &&
                      vtApiState.status !== 'verified_call' &&
                      vtApiState.status !== 'verified_manual'
                    ) {
                      return (
                        <span
                          className="cd-mini-tag"
                          style={{ background: 'var(--cd-brand-soft)', color: 'var(--cd-brand)' }}
                          title={vtApiState.statusMessage}
                        >
                          VT执行中
                        </span>
                      )
                    }
                    if (vtRec) {
                      const verified =
                        vtRec.verificationStatus === 'verified_call' ||
                        vtRec.verificationStatus === 'verified_manual'
                      const syncing = vtRec.verificationStatus === 'created_syncing'
                      return (
                        <span
                          className="cd-mini-tag"
                          style={{
                            cursor: 'pointer',
                            ...(verified
                              ? { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                              : syncing
                                ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)' }
                                : { background: 'var(--cd-brand-soft)', color: 'var(--cd-brand)' })
                          }}
                          title={`项目 ${vtRec.projectId} · ${vtRec.displayName}\n点击展开/收起顶部凭证交付栏`}
                          onClick={(e) => {
                            e.stopPropagation()
                            if (s.id === activeId) {
                              toggleVtCredBarOpen()
                            } else {
                              void selectSession(s.id)
                              setVtCredBarOpen(true)
                            }
                          }}
                        >
                          {verified ? 'VT已测通' : syncing ? 'VT同步中' : 'VT已创建'}
                        </span>
                      )
                    }
                    return null
                  })()}
                  {(() => {
                    const isSaForSession =
                      vtSaState &&
                      vtSaState.sessionId === s.id &&
                      vtSaState.status !== 'cancelled' &&
                      vtSaState.status !== 'failed' &&
                      vtSaState.status !== 'idle'
                    const saList = vtSaRecords[s.id] ?? []
                    if (
                      isSaForSession &&
                      (vtSaState.status === 'paused' || vtSaState.status === 'pending_readback')
                    ) {
                      return (
                        <span
                          className="cd-mini-tag"
                          style={{ background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)' }}
                          title={vtSaState.statusMessage}
                        >
                          SA待处理
                        </span>
                      )
                    }
                    if (isSaForSession && vtSaState.status === 'key_created_file_missing') {
                      return (
                        <span
                          className="cd-mini-tag"
                          style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}
                          title={vtSaState.statusMessage}
                        >
                          SA未收件
                        </span>
                      )
                    }
                    if (
                      isSaForSession &&
                      vtSaState.status !== 'downloaded' &&
                      vtSaState.status !== 'verified_call'
                    ) {
                      return (
                        <span
                          className="cd-mini-tag"
                          style={{ background: 'rgba(139,92,246,0.18)', color: 'var(--cd-purple)' }}
                          title={vtSaState.statusMessage}
                        >
                          SA生成中
                        </span>
                      )
                    }
                    if (saList.length > 0) {
                      const verifiedCount = saList.filter((r) => r.deliveryStatus === 'verified_call').length
                      return (
                        <span
                          className="cd-mini-tag"
                          style={{
                            cursor: 'pointer',
                            ...(verifiedCount > 0
                              ? { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                              : { background: 'rgba(139,92,246,0.16)', color: 'var(--cd-purple)' })
                          }}
                          title={`${saList.map((r) => `${r.projectId}: ${r.fileName}`).join('\n')}\n点击展开/收起顶部 JSON 交付栏`}
                          onClick={(e) => {
                            e.stopPropagation()
                            if (s.id === activeId) {
                              toggleVtCredBarOpen()
                            } else {
                              void selectSession(s.id)
                              setVtCredBarOpen(true)
                            }
                          }}
                        >
                          {saList.length > 1 ? `JSON×${saList.length}` : verifiedCount > 0 ? 'JSON已测通' : 'JSON已下载'}
                        </span>
                      )
                    }
                    return null
                  })()}
                  <span className={`cd-mini-tag ${isLive ? 'live' : ''}`}>
                    {isLive ? '运行中' : '已休眠'}
                  </span>
                  {meta?.bankCard && (() => {
                    const cardKey = normalizeCardKey(meta.bankCard)
                    const sameCount = cardKey ? (cardUsageMap.get(cardKey) ?? 1) : 1
                    return (
                      <>
                        <span
                          className="cd-mini-tag card cd-mono"
                          title={`绑定银行卡：${meta.bankCard}（点击编辑备注与银行卡）`}
                          onClick={(e) => {
                            e.stopPropagation()
                            openNoteEditModal(s)
                          }}
                        >
                          💳 {meta.bankCard}
                        </span>
                        {sameCount > 1 && (
                          <span
                            className="cd-mini-tag card-shared cd-num"
                            title={`共有 ${sameCount} 个账号绑定了相同银行卡（注意关联风控）`}
                          >
                            同卡×{sameCount}
                          </span>
                        )}
                      </>
                    )
                  })()}
                  {wsLabel && <span className="cd-mini-tag">{wsLabel}</span>}
                </div>
              </div>
            )
          })
        )}
      </div>

      {/* 左侧底部分页栏（拉宽时自动单行紧凑排布且常驻显示，支持 10/20/50/100/200 条每页与页码直达） */}
      <PaginationBar
        compact
        singleRow={isWide}
        total={visibleSessions.length}
        page={safePage}
        pageSize={pageSize}
        pageSizeOptions={[10, 20, 50, 100, 200]}
        alwaysShow={isWide || visibleSessions.length > 10}
        unitLabel="个"
        onPageChange={setPage}
        onPageSizeChange={(sz) => {
          setPageSize(sz)
          setPage(1)
        }}
      />

      {sharedModals}
    </aside>
  )
}
