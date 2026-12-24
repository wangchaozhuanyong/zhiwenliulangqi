// 左侧「⤢ 展开全宽账号大表」视图：一行一账号、列排序、分页、勾选批量移分组/配代理/休眠，双击或点「打开」秒回右侧真浏览器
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
  type ProxyPoolItem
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
type SortKey = 'default' | 'debt_desc' | 'balance_desc' | 'trial_asc' | 'name_asc'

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
  liveSet: Set<string>
  cardUsageMap: Map<string, number>
  debtCount: number
  onSearchChange: (q: string) => void
  onWorkspaceChange: (wsId: string) => void
  onStatusFilterChange: (f: ExpandedStatusFilter) => void
  onCollapse: () => void
  onOpenAccount: (sessionId: string) => void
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
    liveSet,
    cardUsageMap,
    debtCount,
    onSearchChange,
    onWorkspaceChange,
    onStatusFilterChange,
    onCollapse,
    onOpenAccount,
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
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const billing = useCloudDockStore((s) => s.billing)
  const exchangeRates = useCloudDockStore((s) => s.exchangeRates)
  const lru = useCloudDockStore((s) => s.lru)
  const vtApiRecords = useCloudDockStore((s) => s.vtApiRecords)
  const vtSaRecords = useCloudDockStore((s) => s.vtSaRecords)
  const togglePin = useCloudDockStore((s) => s.togglePin)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const sleepSession = useCloudDockStore((s) => s.sleepSession)

  const [sortBy, setSortBy] = useState<SortKey>('default')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [batchMoveTarget, setBatchMoveTarget] = useState<string>('')
  const [batchBusy, setBatchBusy] = useState(false)

  const rates = exchangeRates.rates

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
      if (sortBy === 'debt_desc') {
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
    liveSet,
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
      message.success(`已将 ${validSelectedIds.length} 个账号批量移入「${label}」`)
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
      message.info(`所选 ${skippedManual} 个账号均已锁定「🔒 仅手动指定 IP」，已跳过自动分配`)
      return
    }
    setBatchBusy(true)
    try {
      const res = await autoMatchProxies({
        sessionIds: eligibleIds,
        onlyUnboundOrOffline: true
      })
      const skipTail =
        skippedManual > 0 ? `，已跳过 ${skippedManual} 个「仅手动指定 IP」账号` : ''
      message.success(
        `批量配代理完成：成功绑定 ${res.assignedCount} 个${res.insufficientCount > 0 ? `，另有 ${res.insufficientCount} 个缺少空位` : ''}${skipTail}`
      )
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
          ? `已将 ${validSelectedIds.length} 个账号设为「🔒 仅手动指定 IP」，不参与随机/一键自动分配`
          : `已为 ${validSelectedIds.length} 个账号恢复允许自动分配代理`
      )
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchSleep = async (): Promise<void> => {
    const liveTargets = validSelectedIds.filter((id) => liveSet.has(id))
    if (liveTargets.length === 0) {
      message.info('勾选的账号均已处于休眠状态')
      return
    }
    setBatchBusy(true)
    try {
      let count = 0
      for (const id of liveTargets) {
        const ok = await sleepSession(id)
        if (ok) count += 1
      }
      message.success(`已休眠 ${count} 个活跃窗口释放内存，Cookie 完整保留`)
    } finally {
      setBatchBusy(false)
    }
  }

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
            <span style={{ fontSize: 15, fontWeight: 700 }}>谷歌账号总览大表（一行一账号）</span>
            <span className="cd-badge cd-badge-blue cd-num">
              命中 {filteredAndSorted.length} / 总 {sessions.length} 个账号
            </span>
            <span style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
              双击任意行或点「打开」自动收回并进入右侧真浏览器（按 Esc 也可快速返回）
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="cd-btn" style={{ height: 28 }} onClick={onOpenCreate}>
              + 新建
            </button>
            <button type="button" className="cd-btn" style={{ height: 28 }} onClick={onOpenImport}>
              批量导入
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 28, padding: '0 12px' }}
              onClick={onCollapse}
            >
              ⤡ 收回回浏览器 (Esc)
            </button>
          </div>
        </div>

        {/* 账号状态智能待办看板（点击卡片一键筛选当前分组对应账号） */}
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

        {/* 筛选、分组、排序工具栏 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <input
            className="cd-input"
            style={{ width: 250 }}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索窗口名、邮箱、备注、银行卡或代理 IP..."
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
                ['debt', debtCount > 0 ? `有欠款 (${debtCount})` : '有欠款'],
                ['live', `运行中 (${lru.liveSessionIds.length})`],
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
            style={{ width: 155, marginLeft: 'auto' }}
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortKey)}
          >
            <option value="default">排序：默认（置顶优先）</option>
            <option value="debt_desc">排序：欠款最多优先</option>
            <option value="balance_desc">排序：余额最高优先</option>
            <option value="trial_asc">排序：赠金最少优先</option>
            <option value="name_asc">排序：名称 A → Z</option>
          </select>
        </div>
      </div>

      {/* 勾选批量操作栏（支持一键归组配合按分组定向采集） */}
      {validSelectedIds.length > 0 && (
        <div className="cd-expanded-batch-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>已勾选 {validSelectedIds.length} 个账号</strong>
            <select
              className="cd-select"
              style={{ width: 170, height: 26 }}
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
              className="cd-btn cd-btn-primary"
              style={{ height: 26 }}
              disabled={batchBusy || !batchMoveTarget}
              onClick={() => void handleBatchMove()}
            >
              批量移入分组
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy}
              onClick={() => void handleBatchAutoProxy()}
            >
              ⚡ 批量自动配代理
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy}
              title="将勾选账号锁定为「仅手动指定 IP」，不会参与一键/随机自动分配"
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
            <button
              type="button"
              className="cd-btn"
              style={{ height: 26 }}
              disabled={batchBusy}
              onClick={() => void handleBatchSleep()}
            >
              批量休眠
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

      {/* 一行一账号主表格 */}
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
              <th style={{ width: 58 }}># / 状态</th>
              <th>窗口名称 / 邮箱 / 备注</th>
              <th style={{ width: 108 }}>待办阶段</th>
              <th>分组</th>
              <th>绑定银行卡（原样）</th>
              <th>代理出口</th>
              <th>GCP 余额/欠款</th>
              <th>AI Studio</th>
              <th>赠金</th>
              <th>凭证</th>
              <th style={{ width: 165 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {pagedRows.length === 0 ? (
              <tr>
                <td
                  colSpan={12}
                  style={{ textAlign: 'center', padding: 36, color: 'var(--cd-text-faint)' }}
                >
                  当前筛选条件下暂无匹配的谷歌账号窗口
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
                const isLive = liveSet.has(s.id)
                const isPinned = Boolean(meta?.pinned)
                const wsLabel = s.workspaceId ? (wsNameMap.get(s.workspaceId) ?? '未分组') : '未分组'
                const pxOffline = Boolean(boundPx && (!boundPx.enabled || boundPx.status === 'offline'))
                const cardKey = normalizeCardKey(meta?.bankCard)
                const sameCardCount = cardKey ? (cardUsageMap.get(cardKey) ?? 1) : 1
                const vtRec = vtApiRecords[s.id]
                const saList = vtSaRecords[s.id] ?? []
                const life = lifecycleById.get(s.id)

                return (
                  <tr
                    key={s.id}
                    className={isSelected ? 'selected' : ''}
                    onDoubleClick={() => onOpenAccount(s.id)}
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
                          title={isLive ? '运行中' : '已休眠'}
                        />
                        <button
                          type="button"
                          className={`cd-btn-icon ${isPinned ? 'pinned' : ''}`}
                          style={{ width: 20, height: 20 }}
                          title={isPinned ? '已置顶（点击取消）' : '点击置顶常驻'}
                          onClick={(e) => {
                            e.stopPropagation()
                            void togglePin(s.id)
                          }}
                        >
                          {isPinned ? '📌' : '☆'}
                        </button>
                      </div>
                    </td>
                    <td style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis' }}>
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
                            if (e.key === 'Enter') onCommitInlineRename()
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
                              email && !s.name.toLowerCase().includes(email.toLowerCase()) ? email : ''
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
                                title={[showEmail ? `邮箱: ${showEmail}` : '', s.note ? `备注: ${s.note}` : ''].filter(Boolean).join(' · ')}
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
                    <td>
                      {life && (
                        <span className={`cd-badge ${life.badgeClass}`} title={life.detail}>
                          {life.label}
                        </span>
                      )}
                    </td>
                    <td>
                      <span className="cd-mini-tag">{wsLabel}</span>
                    </td>
                    <td>
                      {meta?.bankCard ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <span
                            className="cd-mini-tag card cd-mono"
                            style={{ maxWidth: 165 }}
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
                    <td>
                      <div style={{ display: 'flex', gap: 4 }}>
                        {vtRec && (
                          <span className="cd-mini-tag" style={{ background: 'var(--cd-brand-soft)', color: 'var(--cd-brand)' }}>
                            VT
                          </span>
                        )}
                        {saList.length > 0 && (
                          <span className="cd-mini-tag" style={{ background: 'rgba(139,92,246,0.16)', color: 'var(--cd-purple)' }}>
                            JSON×{saList.length}
                          </span>
                        )}
                        {!vtRec && saList.length === 0 && (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        )}
                      </div>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          className="cd-btn cd-btn-primary"
                          style={{ height: 24, fontSize: 11, padding: '0 8px' }}
                          onClick={() => onOpenAccount(s.id)}
                        >
                          打开窗口
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, fontSize: 11, padding: '0 7px' }}
                          onClick={() => onOpenEditMeta(s)}
                        >
                          资料
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, fontSize: 11, padding: '0 6px' }}
                          title="更多操作（VT API / 生成 3 份 JSON / 代理 / 重命名 / 删除）"
                          onClick={(e) => {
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
          unitLabel="个账号"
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
