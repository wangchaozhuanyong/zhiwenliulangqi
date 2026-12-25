// 专业指纹浏览器核心工作台（全宽环境管理大表）：一键启动/聚焦/关闭真内核浏览器、多窗平铺/层叠、内核切换、代理与余额总览、勾选批量操作
import { useMemo, useState } from 'react'
import { App as AntdApp, Checkbox } from 'antd'
import {
  WORKSPACE_VIEW_ALL,
  WORKSPACE_VIEW_UNGROUPED,
  type StoredSession,
  type StoredWorkspace
} from '../../../../shared/sessions'
import {
  convertToUsd,
  formatCurrencyAmount,
  resolveAisCurrency,
  resolveGcpCurrency,
  type ProxyPoolItem,
  type RunningBrowserWindowInfo
} from '../../../../shared/modules'
import { useCloudDockStore } from '../store'
import PaginationBar from '../components/PaginationBar'
import {
  assessAccountLifecycle,
  type AccountLifecycleAssessment,
  type AccountLifecycleCounts
} from './accountLifecycle'

export type ExpandedStatusFilter =
  | 'all'
  | 'debt'
  | 'live'
  | 'pinned'
  | 'proxied'
  | 'unbound'
  | 'crm_attention'
  | 'crm_setup'
  | 'crm_healthy'
  | 'crm_trial'
type SortKey = 'default' | 'running_first' | 'debt_desc' | 'balance_desc' | 'trial_asc' | 'name_asc'

function normalizeCardKey(card: string | undefined): string {
  return (card ?? '').replace(/[\s-]+/g, '').toLowerCase()
}

export interface WorkbenchExpandedTableProps {
  sessions: StoredSession[]
  workspaces: StoredWorkspace[]
  activeId: string | null
  activeWorkspaceId: string
  search: string
  statusFilter: ExpandedStatusFilter
  proxyById: Map<string, ProxyPoolItem>
  wsNameMap: Map<string, string>
  runningMap: Map<string, RunningBrowserWindowInfo>
  openingIds: Set<string>
  collectingIds: Set<string>
  cardUsageMap: Map<string, number>
  debtCount: number
  onSearchChange: (q: string) => void
  onWorkspaceChange: (wsId: string) => void
  onStatusFilterChange: (f: ExpandedStatusFilter) => void
  onSelectRow: (sessionId: string) => void
  onLaunchAccount: (sessionId: string, mode?: 'auto' | 'google_login' | 'external_kernel') => void
  onFocusAccount: (sessionId: string) => void
  onRestartAccount: (sessionId: string) => void
  onCloseAccount: (sessionId: string) => void
  onCollectOne: (sessionId: string) => void
  onBatchLaunch: (sessionIds: string[]) => Promise<void>
  onBatchClose: (sessionIds: string[]) => Promise<void>
  onOpenCreate: () => void
  onOpenImport: () => void
  onOpenEditMeta: (session: StoredSession) => void
  onOpenManageGroups: () => void
  onBatchMoveToWorkspace: (sessionIds: string[], targetWorkspaceId: string | null) => Promise<void>
  editingId: string | null
  editingName: string
  onEditingNameChange: (name: string) => void
  onCommitInlineRename: () => void
  onCancelInlineRename: () => void
}

export default function WorkbenchExpandedTable(
  props: WorkbenchExpandedTableProps
): React.JSX.Element {
  const {
    sessions,
    workspaces,
    activeId,
    activeWorkspaceId,
    search,
    statusFilter,
    proxyById,
    wsNameMap,
    runningMap,
    openingIds,
    collectingIds,
    cardUsageMap,
    debtCount,
    onSearchChange,
    onWorkspaceChange,
    onStatusFilterChange,
    onSelectRow,
    onLaunchAccount,
    onFocusAccount,
    onRestartAccount,
    onCloseAccount,
    onCollectOne,
    onBatchLaunch,
    onBatchClose,
    onOpenCreate,
    onOpenImport,
    onOpenEditMeta,
    onOpenManageGroups,
    onBatchMoveToWorkspace,
    editingId,
    editingName,
    onEditingNameChange,
    onCommitInlineRename,
    onCancelInlineRename
  } = props

  const { message } = AntdApp.useApp()
  const settings = useCloudDockStore((s) => s.settings)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const billing = useCloudDockStore((s) => s.billing)
  const exchangeRates = useCloudDockStore((s) => s.exchangeRates)
  const vtApiRecords = useCloudDockStore((s) => s.vtApiRecords)
  const vtSaRecords = useCloudDockStore((s) => s.vtSaRecords)
  const sidebarDensity = useCloudDockStore((s) => s.sidebarDensity)
  const setSidebarDensity = useCloudDockStore((s) => s.setSidebarDensity)
  const togglePin = useCloudDockStore((s) => s.togglePin)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const setVtCredBarOpen = useCloudDockStore((s) => s.setVtCredBarOpen)
  const toggleVtCredBarOpen = useCloudDockStore((s) => s.toggleVtCredBarOpen)

  const [sortBy, setSortBy] = useState<SortKey>('default')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [batchMoveTarget, setBatchMoveTarget] = useState<string>('')
  const [batchBusy, setBatchBusy] = useState(false)

  const isCompact = sidebarDensity === 'compact'
  const rates = exchangeRates.rates
  const globalDefaultKernel = settings.defaultBrowserKernel ?? 'fingerprint'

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

  const filteredAndSorted = useMemo(() => {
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
      if (statusFilter === 'live' && !runningMap.has(s.id)) return false
      if (statusFilter === 'pinned' && !meta?.pinned) return false
      if (statusFilter === 'proxied' && !boundPx && !s.proxy) return false
      if (statusFilter === 'unbound' && (boundPx || s.proxy)) return false
      if (statusFilter === 'crm_attention' && life?.stage !== 'attention') return false
      if (statusFilter === 'crm_setup' && life?.stage !== 'setup') return false
      if (statusFilter === 'crm_healthy' && life?.stage !== 'healthy') return false
      if (statusFilter === 'crm_trial' && !life?.hasTrialCredits) return false
      if (q) {
        const hay =
          `${s.name} ${s.note} ${meta?.email ?? ''} ${meta?.bankCard ?? ''} ${boundPx?.host ?? ''} ${boundPx?.name ?? ''} ${s.proxy?.host ?? ''} ${wsNameMap.get(s.workspaceId ?? '') ?? ''} ${life?.label ?? ''} ${life?.detail ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    const rowDebtUsd = (s: StoredSession): number => {
      const b = billing[s.id]
      if (!b) return 0
      const gCur = resolveGcpCurrency(b)
      const aCur = resolveAisCurrency(b)
      const g = b.gcpBalance !== null && b.gcpBalance < 0 ? convertToUsd(Math.abs(b.gcpBalance), gCur, rates) : 0
      const a = b.aisBalance !== null && b.aisBalance < 0 ? convertToUsd(Math.abs(b.aisBalance), aCur, rates) : 0
      return g + a
    }

    const rowNetUsd = (s: StoredSession): number => {
      const b = billing[s.id]
      if (!b) return -Infinity
      const gCur = resolveGcpCurrency(b)
      const aCur = resolveAisCurrency(b)
      const hasData = b.gcpBalance !== null || b.aisBalance !== null
      if (!hasData) return -Infinity
      return (
        convertToUsd(b.gcpBalance ?? 0, gCur, rates) + convertToUsd(b.aisBalance ?? 0, aCur, rates)
      )
    }

    const rowTrialUsd = (s: StoredSession): number => {
      const b = billing[s.id]
      if (!b || b.gcpTrialRemaining === null || b.gcpTrialRemaining === undefined) return Infinity
      return convertToUsd(b.gcpTrialRemaining, resolveGcpCurrency(b), rates)
    }

    return [...base].sort((a, b) => {
      if (sortBy === 'running_first') {
        const ar = runningMap.has(a.id) ? 1 : 0
        const br = runningMap.has(b.id) ? 1 : 0
        if (ar !== br) return br - ar
      } else if (sortBy === 'debt_desc') {
        const diff = rowDebtUsd(b) - rowDebtUsd(a)
        if (Math.abs(diff) > 0.001) return diff
      } else if (sortBy === 'balance_desc') {
        const diff = rowNetUsd(b) - rowNetUsd(a)
        if (diff !== 0) return diff
      } else if (sortBy === 'trial_asc') {
        const diff = rowTrialUsd(a) - rowTrialUsd(b)
        if (diff !== 0) return diff
      } else if (sortBy === 'name_asc') {
        return a.name.localeCompare(b.name)
      }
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
    runningMap,
    search,
    wsNameMap,
    sortBy,
    rates
  ])

  const totalPages = Math.max(1, Math.ceil(filteredAndSorted.length / pageSize))
  const safePage = Math.min(page, totalPages)

  const resetKey = `${search}\0${activeWorkspaceId}\0${statusFilter}\0${sortBy}\0${pageSize}`
  const [prevResetKey, setPrevResetKey] = useState(resetKey)
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey)
    setPage(1)
  }

  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filteredAndSorted.slice(start, start + pageSize)
  }, [filteredAndSorted, safePage, pageSize])

  const existingIdSet = useMemo(() => new Set(sessions.map((s) => s.id)), [sessions])
  const validSelectedIds = useMemo(
    () => selectedIds.filter((id) => existingIdSet.has(id)),
    [selectedIds, existingIdSet]
  )
  const selectedSet = useMemo(() => new Set(validSelectedIds), [validSelectedIds])
  const allPageChecked =
    pagedRows.length > 0 && pagedRows.every((row) => selectedSet.has(row.id))
  const somePageChecked =
    !allPageChecked && pagedRows.some((row) => selectedSet.has(row.id))

  const toggleSelectRow = (id: string, checked: boolean): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return [...next]
    })
  }

  const toggleSelectPage = (checked: boolean): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const row of pagedRows) {
        if (checked) next.add(row.id)
        else next.delete(row.id)
      }
      return [...next]
    })
  }

  const handleBatchMove = async (): Promise<void> => {
    if (validSelectedIds.length === 0) return
    if (!batchMoveTarget) {
      message.warning('请先选择要移入的目标分组')
      return
    }
    const targetWsId = batchMoveTarget === WORKSPACE_VIEW_UNGROUPED ? null : batchMoveTarget
    setBatchBusy(true)
    try {
      await onBatchMoveToWorkspace(validSelectedIds, targetWsId)
      const label = targetWsId ? (wsNameMap.get(targetWsId) ?? targetWsId) : '未分组'
      message.success(`已将 ${validSelectedIds.length} 个环境批量移入「${label}」`)
      setSelectedIds([])
      setBatchMoveTarget('')
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchAutoProxy = async (): Promise<void> => {
    if (validSelectedIds.length === 0) return
    const eligibleIds = validSelectedIds.filter((id) => !accountMeta[id]?.manualProxyOnly)
    const skippedManual = validSelectedIds.length - eligibleIds.length
    if (eligibleIds.length === 0) {
      message.info(`所选 ${skippedManual} 个环境均已锁定「🔒 仅手动指定 IP」，已跳过自动分配`)
      return
    }
    setBatchBusy(true)
    try {
      const res = await autoMatchProxies({
        sessionIds: eligibleIds,
        onlyUnboundOrOffline: true
      })
      const directRunningAssigned = res.assignments.filter(
        (a) => runningMap.get(a.sessionId)?.launchedProxyMode === 'direct'
      ).length
      const skipTail =
        skippedManual > 0 ? `，已跳过 ${skippedManual} 个「仅手动指定 IP」环境` : ''
      if (directRunningAssigned > 0) {
        message.warning(
          `批量配代理完成：成功绑定 ${res.assignedCount} 个${res.insufficientCount > 0 ? `，另有 ${res.insufficientCount} 个缺少空位` : ''}${skipTail}；其中 ${directRunningAssigned} 个正以本地直连运行，请点「⚠ 重开生效」切到新代理`
        )
      } else {
        message.success(
          `批量配代理完成：成功绑定 ${res.assignedCount} 个${res.insufficientCount > 0 ? `，另有 ${res.insufficientCount} 个缺少空位` : ''}${skipTail}`
        )
      }
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchSetManualProxyOnly = async (manualOnly: boolean): Promise<void> => {
    if (validSelectedIds.length === 0) return
    setBatchBusy(true)
    try {
      await Promise.all(
        validSelectedIds.map((sessionId) =>
          updateAccountMeta({ sessionId, manualProxyOnly: manualOnly })
        )
      )
      message.success(
        manualOnly
          ? `已将 ${validSelectedIds.length} 个环境设为「🔒 仅手动指定 IP」，不参与随机/一键自动分配`
          : `已为 ${validSelectedIds.length} 个环境恢复允许自动分配代理`
      )
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchLaunchClick = async (): Promise<void> => {
    if (validSelectedIds.length === 0) return
    setBatchBusy(true)
    try {
      await onBatchLaunch(validSelectedIds)
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchCloseClick = async (): Promise<void> => {
    if (validSelectedIds.length === 0) return
    setBatchBusy(true)
    try {
      await onBatchClose(validSelectedIds)
    } finally {
      setBatchBusy(false)
    }
  }

  const colCount = isCompact ? 8 : 13

  return (
    <div className="cd-expanded-wrap">
      {/* 顶部控制栏 */}
      <div className="cd-expanded-head">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 15, fontWeight: 700 }}>指纹浏览器环境工作台</span>
            <span className="cd-badge cd-badge-blue cd-num">
              命中 {filteredAndSorted.length} / 总 {sessions.length} 个环境
            </span>
            {runningMap.size > 0 && (
              <span className="cd-badge cd-badge-green cd-num">
                ● 运行中 {runningMap.size}
              </span>
            )}
            <span style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
              点「▶ 打开」或双击任意行直接启动独立真内核浏览器（默认{' '}
              {globalDefaultKernel === 'genuine_chrome' ? '🌐 本机正版 Chrome' : '🧬 C++ 指纹内核'}
              ，独立 Profile + 硬件级指纹隔离）
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`cd-btn ${isCompact ? 'cd-btn-primary' : ''}`}
              style={{ height: 28, padding: '0 10px' }}
              title={
                isCompact
                  ? '当前为极简紧凑视图（收起待办卡与次要列，一屏展示更多环境）；点击切回完整视图'
                  : '切换为极简紧凑视图：收起待办卡与次要列，一屏直看更多项目名称与备注'
              }
              onClick={() => setSidebarDensity(isCompact ? 'card' : 'compact')}
            >
              {isCompact ? '完整视图' : '收起模式'}
            </button>
            <button type="button" className="cd-btn" style={{ height: 28 }} onClick={onOpenImport}>
              批量导入
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 28, padding: '0 12px' }}
              onClick={onOpenCreate}
            >
              + 新建环境
            </button>
          </div>
        </div>

        {/* 账号状态智能待办看板（紧凑收起模式下折叠以腾出更多表格行） */}
        {!isCompact && (
          <div className="cd-crm-grid">
            {(
              [
                {
                  key: 'crm_attention' as const,
                  title: '需处理异常',
                  count: crmCounts.attention,
                  badge: crmCounts.attention > 0 ? '优先处理' : '全部正常',
                  badgeCls: crmCounts.attention > 0 ? 'cd-badge-red' : 'cd-badge-green',
                  numColor: crmCounts.attention > 0 ? 'var(--cd-red)' : 'var(--cd-text)',
                  sub: '欠款 / 掉登录 / 停用 / 代理离线 / 赠金≤7天'
                },
                {
                  key: 'crm_setup' as const,
                  title: '待配代理 / 卡',
                  count: crmCounts.setup,
                  badge: '补齐配置',
                  badgeCls: 'cd-badge-amber',
                  numColor: crmCounts.setup > 0 ? 'var(--cd-amber)' : 'var(--cd-text)',
                  sub: '未绑独立代理（含直连免熔断）或未填银行卡'
                },
                {
                  key: 'crm_healthy' as const,
                  title: '健康就绪',
                  count: crmCounts.healthy,
                  badge: '运行健康',
                  badgeCls: 'cd-badge-green',
                  numColor: 'var(--cd-green)',
                  sub: '账号正常、独立代理与银行卡已配齐'
                },
                {
                  key: 'crm_trial' as const,
                  title: '含赠金可用',
                  count: crmCounts.trial,
                  badge: '剩余赠金',
                  badgeCls: 'cd-badge-blue',
                  numColor: crmCounts.trial > 0 ? 'var(--cd-brand)' : 'var(--cd-text)',
                  sub: '当前账号仍有剩余 GCP 赠金余额可消耗'
                }
              ]
            ).map((card) => {
              const active = statusFilter === card.key
              return (
                <button
                  key={card.key}
                  type="button"
                  className={`cd-crm-card ${active ? 'active' : ''}`}
                  onClick={() => onStatusFilterChange(active ? 'all' : card.key)}
                >
                  <div className="cd-crm-card-head">
                    <span>{card.title}</span>
                    <span className={`cd-badge ${card.badgeCls}`}>{card.badge}</span>
                  </div>
                  <div className="cd-crm-card-num cd-num" style={{ color: card.numColor }}>
                    {card.count}
                  </div>
                  <div className="cd-crm-card-sub" title={card.sub}>
                    {card.sub}
                  </div>
                </button>
              )
            })}
          </div>
        )}

        {/* 筛选、分组、排序工具栏 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input
            className="cd-input"
            style={{ width: 250 }}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索环境名、邮箱、备注、银行卡或代理 IP..."
          />
          <select
            className="cd-select"
            style={{ width: 155 }}
            value={activeWorkspaceId}
            onChange={(e) => onWorkspaceChange(e.target.value)}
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
            className="cd-btn"
            style={{ height: 28, padding: '0 10px' }}
            title="新建、重命名或删除账号分组"
            onClick={onOpenManageGroups}
          >
            ⚙ 管理分组
          </button>

          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {(
              [
                ['all', '全部'],
                ['live', `运行中 (${runningMap.size})`],
                ['debt', debtCount > 0 ? `有欠款 (${debtCount})` : '有欠款'],
                ['pinned', '已置顶'],
                ['proxied', '已配代理'],
                ['unbound', '未绑代理']
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`cd-btn ${statusFilter === key ? 'cd-btn-primary' : ''}`}
                style={{ height: 28 }}
                onClick={() => onStatusFilterChange(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            className="cd-select"
            style={{ width: 165, marginLeft: 'auto' }}
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortKey)}
          >
            <option value="default">排序：默认（置顶优先）</option>
            <option value="running_first">排序：运行中优先</option>
            <option value="debt_desc">排序：欠款最多优先</option>
            <option value="balance_desc">排序：余额最高优先</option>
            <option value="trial_asc">排序：赠金最少优先</option>
            <option value="name_asc">排序：名称 A → Z</option>
          </select>
        </div>
      </div>

      {/* 勾选批量操作栏 */}
      {validSelectedIds.length > 0 && (
        <div className="cd-expanded-batch-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>已勾选 {validSelectedIds.length} 个环境</strong>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 26 }}
              disabled={batchBusy}
              onClick={() => void handleBatchLaunchClick()}
            >
              ▶ 批量打开
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy}
              onClick={() => void handleBatchCloseClick()}
            >
              ⏹ 批量关闭
            </button>
            <select
              className="cd-select"
              style={{ width: 165, height: 26 }}
              value={batchMoveTarget}
              onChange={(e) => setBatchMoveTarget(e.target.value)}
            >
              <option value="">选择批量移入的目标分组…</option>
              <option value={WORKSPACE_VIEW_UNGROUPED}>移出到「未分组」</option>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  分组：{w.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy || !batchMoveTarget}
              onClick={() => void handleBatchMove()}
            >
              移入分组
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy}
              onClick={() => void handleBatchAutoProxy()}
            >
              ⚡ 批量配代理
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy}
              title="将勾选环境锁定为「仅手动指定 IP」，不会参与一键/随机自动分配"
              onClick={() => void handleBatchSetManualProxyOnly(true)}
            >
              🔒 仅手动IP
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy}
              title="解除「仅手动指定 IP」锁定，恢复允许自动分配代理"
              onClick={() => void handleBatchSetManualProxyOnly(false)}
            >
              🔓 允许自动IP
            </button>
          </div>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 24, fontSize: 11 }}
            onClick={() => setSelectedIds([])}
          >
            取消勾选
          </button>
        </div>
      )}

      {/* 一行一环境主表格 */}
      <div className="cd-expanded-table-scroll">
        <table className="cd-expanded-table">
          <thead>
            <tr>
              <th style={{ width: 34 }}>
                <Checkbox
                  checked={allPageChecked}
                  indeterminate={somePageChecked}
                  onChange={(e) => toggleSelectPage(e.target.checked)}
                />
              </th>
              <th style={{ width: 60 }}># / 状态</th>
              <th>环境名称 / 邮箱 / 备注</th>
              <th style={{ width: 102 }}>浏览器内核</th>
              {!isCompact && <th style={{ width: 104 }}>待办阶段</th>}
              {!isCompact && <th>分组</th>}
              <th>绑定银行卡</th>
              <th>代理出口</th>
              <th>GCP 余额/欠款</th>
              {!isCompact && <th>AI Studio</th>}
              {!isCompact && <th>赠金</th>}
              {!isCompact && <th>凭证</th>}
              <th style={{ width: 215 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {pagedRows.length === 0 ? (
              <tr>
                <td
                  colSpan={colCount}
                  style={{ textAlign: 'center', padding: 36, color: 'var(--cd-text-faint)' }}
                >
                  当前筛选条件下暂无匹配的指纹浏览器环境
                </td>
              </tr>
            ) : (
              pagedRows.map((s, idx) => {
                const rowNum = (safePage - 1) * pageSize + idx + 1
                const meta = accountMeta[s.id]
                const b = billing[s.id]
                const gCur = resolveGcpCurrency(b)
                const aCur = resolveAisCurrency(b)
                const boundPx = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
                const isSelected = s.id === activeId
                const runningInfo = runningMap.get(s.id)
                const isLive = Boolean(runningInfo)
                const isOpening = openingIds.has(s.id)
                const isCollecting = collectingIds.has(s.id)
                const isPinned = Boolean(meta?.pinned)
                const wsLabel = s.workspaceId ? (wsNameMap.get(s.workspaceId) ?? '未分组') : '未分组'
                const pxOffline = Boolean(boundPx && (!boundPx.enabled || boundPx.status === 'offline'))
                const cardKey = normalizeCardKey(meta?.bankCard)
                const sameCardCount = cardKey ? (cardUsageMap.get(cardKey) ?? 1) : 1
                const vtRec = vtApiRecords[s.id]
                const saList = vtSaRecords[s.id] ?? []
                const life = lifecycleById.get(s.id)
                const effectiveKernel = runningInfo?.kernelMode ?? meta?.kernelMode ?? globalDefaultKernel
                const desiredKernel = meta?.kernelMode ?? globalDefaultKernel
                const isKernelCustom = Boolean(meta?.kernelMode)
                const needsProxyRestart = Boolean(
                  runningInfo &&
                    runningInfo.launchedProxyMode === 'direct' &&
                    (boundPx || (settings.killSwitchEnabled && !meta?.allowDirectBypass))
                )
                const needsKernelRestart = Boolean(
                  runningInfo && runningInfo.kernelMode !== desiredKernel
                )
                const needsRestart = needsProxyRestart || needsKernelRestart

                return (
                  <tr
                    key={s.id}
                    className={isSelected ? 'selected' : ''}
                    onClick={() => onSelectRow(s.id)}
                    onDoubleClick={() => {
                      if (isLive) onFocusAccount(s.id)
                      else onLaunchAccount(s.id, 'auto')
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      onSelectRow(s.id)
                      window.api.sessions.popupRowMenu({
                        id: s.id,
                        x: Math.round(e.clientX),
                        y: Math.round(e.clientY),
                        context: 'workbench'
                      })
                    }}
                  >
                    <td onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={selectedSet.has(s.id)}
                        onChange={(e) => toggleSelectRow(s.id, e.target.checked)}
                      />
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                        <span className="cd-num" style={{ color: 'var(--cd-text-faint)', fontSize: 11, minWidth: 20 }}>
                          {rowNum}
                        </span>
                        <span
                          className={`cd-dot ${isLive ? 'cd-dot-green' : 'cd-dot-gray'}`}
                          title={
                            runningInfo
                              ? `运行中：${runningInfo.engineName}（PID ${runningInfo.pid} · CDP ${runningInfo.cdpPort}）`
                              : '未启动'
                          }
                        />
                        <button
                          type="button"
                          className={`cd-btn-icon ${isPinned ? 'pinned' : ''}`}
                          style={{ width: 20, height: 20 }}
                          title={isPinned ? '已置顶（点击取消）' : '点击置顶'}
                          onClick={(e) => {
                            e.stopPropagation()
                            void togglePin(s.id)
                          }}
                        >
                          {isPinned ? '📌' : '☆'}
                        </button>
                      </div>
                    </td>
                    <td style={{ maxWidth: isCompact ? 420 : 310, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {editingId === s.id ? (
                        <input
                          className="cd-input"
                          style={{ height: 24, padding: '0 7px', fontSize: 12, width: 220 }}
                          value={editingName}
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                          onDoubleClick={(e) => e.stopPropagation()}
                          onChange={(e) => onEditingNameChange(e.target.value)}
                          onBlur={onCommitInlineRename}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) onCommitInlineRename()
                            if (e.key === 'Escape') onCancelInlineRename()
                          }}
                        />
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <strong
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              color: isSelected ? 'var(--cd-brand)' : 'var(--cd-text)'
                            }}
                            title={s.name}
                          >
                            {s.name}
                          </strong>
                          {(() => {
                            const email = (meta?.email ?? '').trim()
                            const showEmail =
                              !isCompact &&
                              email &&
                              !s.name.toLowerCase().includes(email.toLowerCase())
                                ? email
                                : ''
                            if (!showEmail && !s.note) return null
                            return (
                              <span
                                className="cd-mono"
                                style={{
                                  fontSize: 11,
                                  color: 'var(--cd-text-muted)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis'
                                }}
                                title={[email ? `邮箱: ${email}` : '', s.note ? `备注: ${s.note}` : ''].filter(Boolean).join(' · ')}
                              >
                                {showEmail && (
                                  <span style={{ color: 'var(--cd-brand)', marginRight: s.note ? 6 : 0 }}>
                                    ✉ {showEmail}
                                  </span>
                                )}
                                {s.note}
                              </span>
                            )
                          })()}
                        </div>
                      )}
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <span
                        className="cd-mini-tag"
                        style={
                          effectiveKernel === 'genuine_chrome'
                            ? {
                                background: 'var(--cd-brand-soft)',
                                color: 'var(--cd-brand)',
                                cursor: 'pointer'
                              }
                            : {
                                background: 'rgba(139, 92, 246, 0.14)',
                                color: 'var(--cd-purple)',
                                cursor: 'pointer'
                              }
                        }
                        title={
                          `${effectiveKernel === 'genuine_chrome' ? '本机正版 Google Chrome' : 'C++ 指纹内核 (FingerprintChromium)'}${isKernelCustom ? '（此环境专属指定）' : '（跟随全局默认）'}\n点击编辑资料切换内核`
                        }
                        onClick={() => onOpenEditMeta(s)}
                      >
                        {effectiveKernel === 'genuine_chrome' ? '🌐 正版Chrome' : '🧬 C++指纹'}
                      </span>
                    </td>
                    {!isCompact && (
                      <td>
                        {life && (
                          <span className={`cd-badge ${life.badgeClass}`} title={life.detail}>
                            {life.label}
                          </span>
                        )}
                      </td>
                    )}
                    {!isCompact && (
                      <td>
                        <span className="cd-mini-tag">{wsLabel}</span>
                      </td>
                    )}
                    <td>
                      {meta?.bankCard ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <span
                            className="cd-mini-tag card cd-mono"
                            style={{ maxWidth: 160 }}
                            title={`绑定银行卡：${meta.bankCard}（点击修改）`}
                            onClick={(e) => {
                              e.stopPropagation()
                              onOpenEditMeta(s)
                            }}
                          >
                            💳 {meta.bankCard}
                          </span>
                          {sameCardCount > 1 && (
                            <span className="cd-mini-tag card-shared cd-num">同卡×{sameCardCount}</span>
                          )}
                        </div>
                      ) : (
                        <span
                          style={{ color: 'var(--cd-text-faint)', fontSize: 11, cursor: 'pointer' }}
                          onClick={(e) => {
                            e.stopPropagation()
                            onOpenEditMeta(s)
                          }}
                        >
                          + 填卡
                        </span>
                      )}
                    </td>
                    <td>
                      <span
                        className={`cd-mini-tag cd-num ${boundPx && !pxOffline ? 'proxy' : ''}`}
                        style={
                          pxOffline
                            ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)', cursor: 'pointer' }
                            : !boundPx
                              ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)', cursor: 'pointer' }
                              : { cursor: 'pointer' }
                        }
                        title={
                          meta?.manualProxyOnly
                            ? '🔒 已锁定「仅手动指定 IP」（不参与自动分配），点击手动更换或绑定代理'
                            : '点击更换或绑定代理'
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
                            : `${boundPx.country} ${boundPx.host}:${boundPx.port}`}
                      </span>
                    </td>
                    <td className="cd-mono">
                      {b?.gcpBalance !== null && b?.gcpBalance !== undefined ? (
                        <span
                          className="cd-mini-tag cd-num"
                          style={
                            b.gcpBalance < 0
                              ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                              : { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                          }
                          title={`折算 ≈ ${formatCurrencyAmount(convertToUsd(b.gcpBalance, gCur, rates), 'USD', { signed: true })}`}
                        >
                          {b.gcpBalance < 0
                            ? `欠${formatCurrencyAmount(Math.abs(b.gcpBalance), gCur, { compact: true })}`
                            : `余${formatCurrencyAmount(b.gcpBalance, gCur, { compact: true })}`}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                      )}
                    </td>
                    {!isCompact && (
                      <td className="cd-mono">
                        {b?.aisBalance !== null && b?.aisBalance !== undefined ? (
                          <span
                            className="cd-mini-tag cd-num"
                            style={
                              b.aisBalance < 0
                                ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                                : { background: 'var(--cd-ais-soft)', color: 'var(--cd-ais)' }
                            }
                            title={`折算 ≈ ${formatCurrencyAmount(convertToUsd(b.aisBalance, aCur, rates), 'USD', { signed: true })}`}
                          >
                            {b.aisBalance < 0
                              ? `欠${formatCurrencyAmount(Math.abs(b.aisBalance), aCur, { compact: true })}`
                              : `余${formatCurrencyAmount(b.aisBalance, aCur, { compact: true })}`}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        )}
                      </td>
                    )}
                    {!isCompact && (
                      <td className="cd-mono">
                        {b?.gcpTrialRemaining !== null &&
                        b?.gcpTrialRemaining !== undefined &&
                        b.gcpTrialRemaining > 0 ? (
                          <span className="cd-mini-tag cd-num" style={{ background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }}>
                            {formatCurrencyAmount(b.gcpTrialRemaining, gCur, { compact: true, decimals: 0 })}
                            {b.gcpTrialDaysLeft !== null ? ` (${b.gcpTrialDaysLeft}天)` : ''}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        )}
                      </td>
                    )}
                    {!isCompact && (
                      <td onClick={(e) => e.stopPropagation()}>
                        <div style={{ display: 'flex', gap: 4 }}>
                          {vtRec && (
                            <span
                              className="cd-mini-tag"
                              style={{ background: 'var(--cd-brand-soft)', color: 'var(--cd-brand)', cursor: 'pointer' }}
                              title="点击展开顶部 Vertex API Key 凭证栏"
                              onClick={() => {
                                if (activeId === s.id) toggleVtCredBarOpen()
                                else {
                                  onSelectRow(s.id)
                                  setVtCredBarOpen(true)
                                }
                              }}
                            >
                              VT
                            </span>
                          )}
                          {saList.length > 0 && (
                            <span
                              className="cd-mini-tag"
                              style={{ background: 'rgba(139,92,246,0.16)', color: 'var(--cd-purple)', cursor: 'pointer' }}
                              title={`点击展开查看 ${saList.length} 份已交付服务账号 JSON`}
                              onClick={() => {
                                if (activeId === s.id) toggleVtCredBarOpen()
                                else {
                                  onSelectRow(s.id)
                                  setVtCredBarOpen(true)
                                }
                              }}
                            >
                              JSON×{saList.length}
                            </span>
                          )}
                          {!vtRec && saList.length === 0 && (
                            <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                          )}
                        </div>
                      </td>
                    )}
                    <td onClick={(e) => e.stopPropagation()}>
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                        {isLive ? (
                          <>
                            {needsRestart ? (
                              <button
                                type="button"
                                className="cd-btn cd-btn-amber"
                                style={{
                                  height: 24,
                                  fontSize: 11,
                                  padding: '0 8px',
                                  fontWeight: 600
                                }}
                                disabled={isOpening}
                                title={
                                  needsProxyRestart
                                    ? '该窗口当前以「本地直连」模式运行中，刚绑定的新代理或硬熔断需重启窗口才能走代理桥'
                                    : '已切换该环境的浏览器内核，需重启窗口生效'
                                }
                                onClick={() => onRestartAccount(s.id)}
                              >
                                {isOpening ? '重启中…' : '⚠ 重开生效'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="cd-btn"
                                style={{
                                  height: 24,
                                  fontSize: 11,
                                  padding: '0 8px',
                                  background: 'var(--cd-green-soft)',
                                  borderColor: 'rgba(34, 197, 94, 0.35)',
                                  color: 'var(--cd-green)',
                                  fontWeight: 600
                                }}
                                title="将已打开的真内核浏览器窗口提到前台"
                                onClick={() => onFocusAccount(s.id)}
                              >
                                ● 聚焦
                              </button>
                            )}
                            <button
                              type="button"
                              className="cd-btn"
                              style={{
                                height: 24,
                                fontSize: 11,
                                padding: '0 7px',
                                color: 'var(--cd-red)',
                                borderColor: 'rgba(239, 68, 68, 0.3)'
                              }}
                              title="安全关闭该真内核浏览器窗口（登录态永久保留）"
                              onClick={() => onCloseAccount(s.id)}
                            >
                              关闭
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="cd-btn cd-btn-primary"
                            style={{ height: 24, fontSize: 11, padding: '0 10px' }}
                            disabled={isOpening}
                            onClick={() => onLaunchAccount(s.id, 'auto')}
                          >
                            {isOpening ? '启动中…' : '▶ 打开'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, fontSize: 11, padding: '0 6px' }}
                          disabled={isCollecting}
                          title="使用真内核静默采集该账号最新的 GCP / AI Studio 余额与赠金"
                          onClick={() => onCollectOne(s.id)}
                        >
                          {isCollecting ? '…' : '⚡'}
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, fontSize: 11, padding: '0 7px' }}
                          title="编辑窗口名称、备注、邮箱、银行卡与浏览器内核"
                          onClick={() => onOpenEditMeta(s)}
                        >
                          资料
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, fontSize: 11, padding: '0 6px' }}
                          title="更多操作（VT API / 生成 3 份 JSON / 换新 IP / 导入 Cookie / 迁移旧登录态 / 删除）"
                          onClick={(e) => {
                            onSelectRow(s.id)
                            const rect = e.currentTarget.getBoundingClientRect()
                            window.api.sessions.popupRowMenu({
                              id: s.id,
                              x: Math.round(rect.left),
                              y: Math.round(rect.bottom + 2),
                              context: 'workbench'
                            })
                          }}
                        >
                          ⋮
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 常驻底部分页栏 */}
      <div style={{ background: 'var(--cd-bg-surface)', flexShrink: 0 }}>
        <PaginationBar
          total={filteredAndSorted.length}
          page={safePage}
          pageSize={pageSize}
          pageSizeOptions={[20, 50, 100, 200]}
          unitLabel="个环境"
          alwaysShow
          onPageChange={setPage}
          onPageSizeChange={(sz) => {
            setPageSize(sz)
            setPage(1)
          }}
        />
      </div>
    </div>
  )
}
