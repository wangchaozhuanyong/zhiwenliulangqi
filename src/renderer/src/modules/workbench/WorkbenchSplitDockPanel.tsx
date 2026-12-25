// 左右分屏联动模式下的左侧紧凑账号切换面板（点击左侧任意账号：已运行秒切右侧真浏览器置顶，未运行自动在右侧启动并贴齐）
import { useCallback, useMemo, useState } from 'react'
import {
  WORKSPACE_VIEW_ALL,
  WORKSPACE_VIEW_UNGROUPED,
  type StoredSession,
  type StoredWorkspace
} from '../../../../shared/sessions'
import {
  DEFAULT_QUICK_LINKS,
  formatCurrencyAmount,
  resolveGcpCurrency,
  type ProxyPoolItem,
  type RunningBrowserWindowInfo
} from '../../../../shared/modules'
import { useCloudDockStore } from '../store'
import type { ExpandedStatusFilter } from './WorkbenchExpandedTable'

export interface WorkbenchSplitDockPanelProps {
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
  onOpenQuickLink: (url: string) => void
  onOpenManageQuickLinks: () => void
  onOpenCreate: () => void
  onOpenEditMeta: (session: StoredSession) => void
  onOpenManageGroups: () => void
  editingId: string | null
  editingName: string
  onEditingNameChange: (name: string) => void
  onCommitInlineRename: () => void
  onCancelInlineRename: () => void
}

export default function WorkbenchSplitDockPanel(
  props: WorkbenchSplitDockPanelProps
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
    onOpenQuickLink,
    onOpenManageQuickLinks,
    onOpenCreate,
    onOpenEditMeta,
    onOpenManageGroups,
    editingId,
    editingName,
    onEditingNameChange,
    onCommitInlineRename,
    onCancelInlineRename
  } = props

  const settings = useCloudDockStore((s) => s.settings)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const billing = useCloudDockStore((s) => s.billing)
  const sidebarDensity = useCloudDockStore((s) => s.sidebarDensity)
  const setSidebarDensity = useCloudDockStore((s) => s.setSidebarDensity)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const closeAllExternalBrowsers = useCloudDockStore((s) => s.closeAllExternalBrowsers)

  const isCompact = sidebarDensity === 'compact'
  const globalDefaultKernel = settings.defaultBrowserKernel ?? 'fingerprint'
  const quickLinks = settings.quickLinks ?? DEFAULT_QUICK_LINKS

  // 左侧分组折叠/展开视图状态（默认开启分组折叠树，并记忆用户展开/收起偏好）
  const [groupTreeMode, setGroupTreeMode] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('cd-split-group-tree') !== '0'
    } catch {
      return true
    }
  })

  const [collapsedGroupIds, setCollapsedGroupIds] = useState<string[] | null>(() => {
    try {
      const raw = window.localStorage.getItem('cd-split-collapsed-groups')
      if (!raw) return null
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : null
    } catch {
      return null
    }
  })

  const persistCollapsed = useCallback((next: string[]): void => {
    setCollapsedGroupIds(next)
    try {
      window.localStorage.setItem('cd-split-collapsed-groups', JSON.stringify(next))
    } catch {
      // ignore storage quota errors
    }
  }, [])

  const toggleGroupTreeMode = useCallback((): void => {
    setGroupTreeMode((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem('cd-split-group-tree', next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase()
    const base = sessions.filter((s) => {
      // 分组折叠树模式下展示全部分组文件夹，不受旧下拉单选过滤限制；切回平铺列表时沿用分组下拉筛选
      if (!groupTreeMode) {
        if (activeWorkspaceId === WORKSPACE_VIEW_UNGROUPED && s.workspaceId !== null) return false
        if (
          activeWorkspaceId !== WORKSPACE_VIEW_ALL &&
          activeWorkspaceId !== WORKSPACE_VIEW_UNGROUPED &&
          s.workspaceId !== activeWorkspaceId
        ) {
          return false
        }
      }
      const meta = accountMeta[s.id]
      const b = billing[s.id]
      const boundPx = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
      const hasDebt =
        (b?.gcpBalance !== null && b?.gcpBalance !== undefined && b.gcpBalance < 0) ||
        (b?.aisBalance !== null && b?.aisBalance !== undefined && b.aisBalance < 0)
      if (statusFilter === 'live' && !runningMap.has(s.id)) return false
      if (statusFilter === 'debt' && !hasDebt) return false
      if (statusFilter === 'pinned' && !meta?.pinned) return false
      if (statusFilter === 'proxied' && !boundPx && !s.proxy) return false
      if (statusFilter === 'unbound' && (boundPx || s.proxy)) return false
      if (q) {
        const hay =
          `${s.name} ${s.note} ${meta?.email ?? ''} ${meta?.bankCard ?? ''} ${boundPx?.host ?? ''} ${boundPx?.name ?? ''} ${wsNameMap.get(s.workspaceId ?? '') ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    return [...base].sort((a, b) => {
      const ap = accountMeta[a.id]?.pinned ? 1 : 0
      const bp = accountMeta[b.id]?.pinned ? 1 : 0
      if (ap !== bp) return bp - ap
      return 0
    })
  }, [
    sessions,
    groupTreeMode,
    activeWorkspaceId,
    accountMeta,
    billing,
    proxyById,
    statusFilter,
    runningMap,
    search,
    wsNameMap
  ])

  const hasActiveFilter = Boolean(search.trim()) || statusFilter !== 'all'

  // 按分组归类（支持自定义分组 + 未分组）
  const groupedSections = useMemo(() => {
    const validWsIds = new Set(workspaces.map((w) => w.id))
    const byGroup = new Map<string, StoredSession[]>()
    for (const w of workspaces) {
      byGroup.set(w.id, [])
    }
    const ungrouped: StoredSession[] = []
    for (const s of filteredSessions) {
      if (s.workspaceId && validWsIds.has(s.workspaceId)) {
        byGroup.get(s.workspaceId)!.push(s)
      } else {
        ungrouped.push(s)
      }
    }

    const list: Array<{
      key: string
      name: string
      items: StoredSession[]
      liveCount: number
      hasSelected: boolean
      isUngrouped?: boolean
    }> = []

    for (const w of workspaces) {
      const items = byGroup.get(w.id) ?? []
      if (hasActiveFilter && items.length === 0) continue
      const liveCount = items.filter((s) => runningMap.has(s.id)).length
      const hasSelected = Boolean(activeId && items.some((s) => s.id === activeId))
      list.push({ key: w.id, name: w.name, items, liveCount, hasSelected })
    }

    if (ungrouped.length > 0 || (!hasActiveFilter && list.length === 0)) {
      const liveCount = ungrouped.filter((s) => runningMap.has(s.id)).length
      const hasSelected = Boolean(activeId && ungrouped.some((s) => s.id === activeId))
      list.push({
        key: WORKSPACE_VIEW_UNGROUPED,
        name: '未分组',
        items: ungrouped,
        liveCount,
        hasSelected,
        isUngrouped: true
      })
    }
    return list
  }, [workspaces, filteredSessions, hasActiveFilter, runningMap, activeId])

  // 首次使用时默认仅展开当前选中/有运行中浏览器的分组，其余收起，一目了然
  const effectiveCollapsedSet = useMemo(() => {
    if (hasActiveFilter) return new Set<string>()
    if (collapsedGroupIds !== null) return new Set(collapsedGroupIds)
    const defaultOpenKey =
      groupedSections.find((g) => g.hasSelected || g.liveCount > 0)?.key ??
      groupedSections.find((g) => g.items.length > 0)?.key ??
      null
    return new Set(groupedSections.filter((g) => g.key !== defaultOpenKey).map((g) => g.key))
  }, [hasActiveFilter, collapsedGroupIds, groupedSections])

  const allGroupsExpanded =
    groupedSections.length > 0 && groupedSections.every((g) => !effectiveCollapsedSet.has(g.key))

  const handleToggleGroupCollapse = useCallback(
    (groupKey: string): void => {
      const next = new Set(effectiveCollapsedSet)
      if (next.has(groupKey)) {
        next.delete(groupKey)
      } else {
        next.add(groupKey)
      }
      persistCollapsed([...next])
    },
    [effectiveCollapsedSet, persistCollapsed]
  )

  const handleExpandAllGroups = useCallback((): void => {
    persistCollapsed([])
  }, [persistCollapsed])

  const handleCollapseAllGroups = useCallback((): void => {
    persistCollapsed(groupedSections.map((g) => g.key))
  }, [groupedSections, persistCollapsed])

  const handleCardClick = (s: StoredSession): void => {
    if (editingId === s.id) return
    onSelectRow(s.id)
    if (runningMap.has(s.id)) {
      onFocusAccount(s.id)
    } else if (!openingIds.has(s.id)) {
      onLaunchAccount(s.id, 'auto')
    }
  }

  return (
    <div className="cd-split-dock">
      {/* 顶部控制区 */}
      <div className="cd-split-head">
        <div className="cd-sb-row">
          <div className="cd-sb-title">
            <span>账号切换</span>
            <span className="cd-count-pill cd-num">
              {runningMap.size > 0 ? `运行 ${runningMap.size} / ` : ''}
              {filteredSessions.length}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className={`cd-btn ${isCompact ? 'cd-btn-primary' : ''}`}
              style={{ height: 24, padding: '0 7px', fontSize: 11 }}
              title={isCompact ? '当前为极简收起模式；点击切回详细卡片' : '切换为收起模式：仅看名称与备注'}
              onClick={() => setSidebarDensity(isCompact ? 'card' : 'compact')}
            >
              {isCompact ? '详细' : '收起'}
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
              onClick={onOpenCreate}
            >
              + 新建
            </button>
          </div>
        </div>

        <input
          className="cd-input"
          style={{ height: 27, fontSize: 11.5 }}
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="搜索账号名、邮箱、备注、银行卡或 IP..."
        />

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {groupTreeMode ? (
            <>
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 25, padding: '0 8px', fontSize: 11 }}
                title="当前为左侧折叠分组视图（点击分组名即可展开/收起）；点此切回平铺列表"
                onClick={toggleGroupTreeMode}
              >
                📂 分组 ({groupedSections.length})
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 25, padding: '0 7px', fontSize: 11 }}
                title={allGroupsExpanded ? '一键收起所有分组' : '一键展开所有分组'}
                onClick={() => (allGroupsExpanded ? handleCollapseAllGroups() : handleExpandAllGroups())}
              >
                {allGroupsExpanded ? '▴ 全部收起' : '▾ 全部展开'}
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 25, padding: '0 8px', fontSize: 11, marginLeft: 'auto' }}
                title="新建、重命名或删除分组"
                onClick={onOpenManageGroups}
              >
                ⚙ 分组管理
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 26, padding: '0 7px', fontSize: 11, flexShrink: 0 }}
                title="切换为左侧可点击展开/收起的分组文件夹视图"
                onClick={toggleGroupTreeMode}
              >
                📂 折叠分组
              </button>
              <select
                className="cd-select"
                style={{ height: 26, fontSize: 11.5, flex: 1, minWidth: 0 }}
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
                style={{ height: 26, padding: '0 7px', fontSize: 11, flexShrink: 0 }}
                title="新建、重命名或删除分组"
                onClick={onOpenManageGroups}
              >
                ⚙
              </button>
            </>
          )}
        </div>

        <div className="cd-split-chips">
          {(
            [
              ['all', '全部'],
              ['live', `运行(${runningMap.size})`],
              ['debt', debtCount > 0 ? `欠款(${debtCount})` : '欠款'],
              ['pinned', '置顶']
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`cd-chip ${statusFilter === key ? 'active' : ''}`}
              onClick={() => onStatusFilterChange(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="cd-split-tip">
          ✨ 左侧切换 · 右侧显示：单击已运行秒切右侧置顶，未运行自动在右侧打开真内核
        </div>
      </div>

      {/* 快捷操作网页直达栏（支持自由添加、修改、排序与删除） */}
      <div className="cd-split-quicklinks">
        {quickLinks.map((ql) => (
          <button
            key={ql.id}
            type="button"
            className="cd-split-ql-pill"
            title={`在当前账号右侧浏览器中打开：${ql.url}`}
            onClick={() => onOpenQuickLink(ql.url)}
          >
            <span>{ql.icon || '🌐'}</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{ql.label}</span>
          </button>
        ))}
        <button
          type="button"
          className="cd-split-ql-pill manage"
          title="添加、修改或删除快捷操作网页"
          onClick={onOpenManageQuickLinks}
        >
          {quickLinks.length === 0 ? '+ 添加快捷网页' : '⚙ 快捷管理'}
        </button>
      </div>

      {/* 账号列表区（支持左侧分组点击展开/收起） */}
      <div className="cd-split-list">
        {filteredSessions.length === 0 && (!groupTreeMode || groupedSections.length === 0) ? (
          <div style={{ textAlign: 'center', padding: '28px 12px', color: 'var(--cd-text-faint)', fontSize: 12 }}>
            当前筛选条件下暂无账号
          </div>
        ) : (
          (() => {
            const renderSessionItem = (s: StoredSession): React.JSX.Element => {
            const meta = accountMeta[s.id]
            const b = billing[s.id]
            const gCur = resolveGcpCurrency(b)
            const boundPx = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
            const pxOffline = Boolean(boundPx && (!boundPx.enabled || boundPx.status === 'offline'))
            const runningInfo = runningMap.get(s.id)
            const isLive = Boolean(runningInfo)
            const isOpening = openingIds.has(s.id)
            const isCollecting = collectingIds.has(s.id)
            const isSelected = s.id === activeId
            const isPinned = Boolean(meta?.pinned)
            const effectiveKernel = runningInfo?.kernelMode ?? meta?.kernelMode ?? globalDefaultKernel
            const desiredKernel = meta?.kernelMode ?? globalDefaultKernel
            const needsProxyRestart = Boolean(
              runningInfo &&
                runningInfo.launchedProxyMode === 'direct' &&
                (boundPx || (settings.killSwitchEnabled && !meta?.allowDirectBypass))
            )
            const needsKernelRestart = Boolean(
              runningInfo && runningInfo.kernelMode !== desiredKernel
            )
            const needsRestart = needsProxyRestart || needsKernelRestart

            if (isCompact) {
              return (
                <div
                  key={s.id}
                  className={`cd-split-row-compact ${isSelected ? 'selected' : ''} ${isLive ? 'live' : ''}`}
                  title={`${s.name}${meta?.email ? `\n邮箱: ${meta.email}` : ''}${s.note ? `\n备注: ${s.note}` : ''}\n${isLive ? '点击秒切右侧置顶' : '点击直接在右侧启动真内核浏览器'}`}
                  onClick={() => handleCardClick(s)}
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
                  <span
                    className={`cd-dot ${isOpening ? 'cd-dot-amber' : isLive ? 'cd-dot-green' : 'cd-dot-gray'}`}
                  />
                  {isPinned && <span style={{ fontSize: 10, flexShrink: 0 }}>📌</span>}
                  {editingId === s.id ? (
                    <input
                      className="cd-input"
                      style={{ height: 22, padding: '0 6px', fontSize: 11.5, flex: 1 }}
                      value={editingName}
                      autoFocus
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onEditingNameChange(e.target.value)}
                      onBlur={onCommitInlineRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) onCommitInlineRename()
                        if (e.key === 'Escape') onCancelInlineRename()
                      }}
                    />
                  ) : (
                    <>
                      <span className="cd-split-compact-name">{s.name}</span>
                      {s.note && <span className="cd-split-compact-note">{s.note}</span>}
                    </>
                  )}
                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: 3, marginLeft: 'auto', flexShrink: 0 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {isOpening && (
                      <span className="cd-mini-tag" style={{ color: 'var(--cd-amber)' }}>
                        启动…
                      </span>
                    )}
                    {needsRestart && (
                      <button
                        type="button"
                        className="cd-btn cd-btn-amber"
                        style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                        title={
                          needsProxyRestart
                            ? '当前窗口以直连启动，点击安全重启使新代理/熔断生效'
                            : '已切换浏览器内核，点击安全重启生效'
                        }
                        onClick={() => onRestartAccount(s.id)}
                      >
                        ⚠重开
                      </button>
                    )}
                    {isLive && (
                      <button
                        type="button"
                        className="cd-btn-icon"
                        style={{ width: 20, height: 20, fontSize: 12, color: 'var(--cd-red)' }}
                        title="安全关闭该真内核浏览器"
                        onClick={() => onCloseAccount(s.id)}
                      >
                        ×
                      </button>
                    )}
                  </div>
                </div>
              )
            }

            const email = (meta?.email ?? '').trim()
            const showEmail = email && !s.name.toLowerCase().includes(email.toLowerCase()) ? email : ''

            return (
              <div
                key={s.id}
                className={`cd-acc-card cd-split-card ${isSelected ? 'selected' : ''} ${isLive ? 'live' : ''}`}
                onClick={() => handleCardClick(s)}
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
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span
                    className={`cd-dot ${isOpening ? 'cd-dot-amber' : isLive ? 'cd-dot-green' : 'cd-dot-gray'}`}
                    title={isLive ? `运行中 · ${runningInfo?.engineName}` : '未运行（点击自动打开）'}
                  />
                  {isPinned && <span style={{ fontSize: 10.5, flexShrink: 0 }}>📌</span>}
                  {editingId === s.id ? (
                    <input
                      className="cd-input"
                      style={{ height: 22, padding: '0 6px', fontSize: 11.5, flex: 1 }}
                      value={editingName}
                      autoFocus
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onEditingNameChange(e.target.value)}
                      onBlur={onCommitInlineRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) onCommitInlineRename()
                        if (e.key === 'Escape') onCancelInlineRename()
                      }}
                    />
                  ) : (
                    <span className="cd-acc-name" style={{ flex: 1 }} title={s.name}>
                      {s.name}
                    </span>
                  )}

                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span
                      className="cd-mini-tag"
                      style={{
                        padding: '0 4px',
                        fontSize: 10,
                        cursor: 'pointer',
                        background:
                          effectiveKernel === 'genuine_chrome'
                            ? 'var(--cd-brand-soft)'
                            : 'rgba(139,92,246,0.14)',
                        color:
                          effectiveKernel === 'genuine_chrome'
                            ? 'var(--cd-brand)'
                            : 'var(--cd-purple)'
                      }}
                      title="点击编辑资料或切换浏览器内核"
                      onClick={() => onOpenEditMeta(s)}
                    >
                      {effectiveKernel === 'genuine_chrome' ? '🌐' : '🧬'}
                    </span>

                    {isOpening ? (
                      <span className="cd-mini-tag" style={{ color: 'var(--cd-amber)' }}>
                        启动中
                      </span>
                    ) : needsRestart ? (
                      <button
                        type="button"
                        className="cd-btn cd-btn-amber"
                        style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                        title={
                          needsProxyRestart
                            ? '当前窗口以直连运行中，点击重启以应用新代理/硬熔断'
                            : '已切换浏览器内核，点击重启生效'
                        }
                        onClick={() => onRestartAccount(s.id)}
                      >
                        ⚠ 重开
                      </button>
                    ) : isLive ? (
                      <button
                        type="button"
                        className="cd-btn"
                        style={{
                          height: 20,
                          padding: '0 5px',
                          fontSize: 10,
                          color: 'var(--cd-red)',
                          borderColor: 'rgba(239,68,68,0.3)'
                        }}
                        title="安全关闭该真内核浏览器"
                        onClick={() => onCloseAccount(s.id)}
                      >
                        关闭
                      </button>
                    ) : null}

                    <button
                      type="button"
                      className="cd-btn-icon"
                      style={{ width: 20, height: 20, fontSize: 11 }}
                      disabled={isCollecting}
                      title="静默采集该账号余额"
                      onClick={() => onCollectOne(s.id)}
                    >
                      {isCollecting ? '…' : '⚡'}
                    </button>
                    <button
                      type="button"
                      className="cd-btn-icon"
                      style={{ width: 20, height: 20, fontSize: 12 }}
                      title="更多操作（VT API / 3 份 JSON / 换新 IP / 资料 / 删除）"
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
                </div>

                {(showEmail || s.note) && (
                  <div className="cd-acc-inline-note" style={{ fontSize: 10.5 }}>
                    {showEmail && (
                      <span style={{ color: 'var(--cd-brand)', marginRight: s.note ? 6 : 0 }}>
                        ✉ {showEmail}
                      </span>
                    )}
                    {s.note}
                  </div>
                )}

                <div className="cd-acc-sub" style={{ marginTop: 1 }}>
                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, overflow: 'hidden' }}
                    onClick={(e) => {
                      e.stopPropagation()
                      openProxyPicker(s.id)
                    }}
                  >
                    <span
                      className={`cd-mini-tag cd-num ${boundPx && !pxOffline ? 'proxy' : ''}`}
                      style={
                        pxOffline
                          ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)', cursor: 'pointer' }
                          : !boundPx
                            ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)', cursor: 'pointer' }
                            : { cursor: 'pointer' }
                      }
                      title="点击更换或绑定代理"
                    >
                      {meta?.manualProxyOnly ? '🔒 ' : ''}
                      {!boundPx
                        ? meta?.allowDirectBypass
                          ? '直连'
                          : '未绑代理'
                        : pxOffline
                          ? `⚠ ${boundPx.country}离线`
                          : `${boundPx.country} ${boundPx.host}:${boundPx.port}`}
                    </span>
                    {meta?.bankCard && (
                      <span
                        className="cd-mini-tag card cd-mono"
                        style={{ maxWidth: 88 }}
                        title={`银行卡：${meta.bankCard}`}
                      >
                        💳 {meta.bankCard.slice(-4)}
                      </span>
                    )}
                  </div>

                  {b?.gcpBalance !== null && b?.gcpBalance !== undefined && (
                    <span
                      className="cd-mini-tag cd-num"
                      style={
                        b.gcpBalance < 0
                          ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                          : { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                      }
                    >
                      {b.gcpBalance < 0
                        ? `欠${formatCurrencyAmount(Math.abs(b.gcpBalance), gCur, { compact: true })}`
                        : `余${formatCurrencyAmount(b.gcpBalance, gCur, { compact: true })}`}
                    </span>
                  )}
                </div>
              </div>
            )
            }

            if (!groupTreeMode) {
              return filteredSessions.map(renderSessionItem)
            }

            return groupedSections.map((group) => {
              const isExpanded = !effectiveCollapsedSet.has(group.key)
              return (
                <div
                  key={group.key}
                  className={`cd-split-group ${isExpanded ? 'expanded' : 'collapsed'} ${group.hasSelected ? 'has-selected' : ''}`}
                >
                  <button
                    type="button"
                    className="cd-split-group-head"
                    onClick={() => handleToggleGroupCollapse(group.key)}
                    title={isExpanded ? `点击收起「${group.name}」` : `点击展开「${group.name}」（共 ${group.items.length} 个账号）`}
                  >
                    <span className="cd-split-group-arrow" aria-hidden="true">
                      {isExpanded ? '▾' : '▸'}
                    </span>
                    <span className="cd-split-group-icon" aria-hidden="true">
                      {group.isUngrouped ? '🗂' : isExpanded ? '📂' : '📁'}
                    </span>
                    <span className="cd-split-group-name">{group.name}</span>
                    <div className="cd-split-group-meta">
                      {group.liveCount > 0 && (
                        <span className="cd-split-group-live cd-num">
                          ● 运行 {group.liveCount}
                        </span>
                      )}
                      <span className="cd-split-group-count cd-num">{group.items.length}</span>
                    </div>
                  </button>
                  {isExpanded && (
                    <div className="cd-split-group-body">
                      {group.items.length === 0 ? (
                        <div className="cd-split-group-empty">暂无账号（右键账号可移入此分组）</div>
                      ) : (
                        group.items.map(renderSessionItem)
                      )}
                    </div>
                  )}
                </div>
              )
            })
          })()
        )}
      </div>

      {/* 底部快捷切回宽屏各模块导航 */}
      <div className="cd-split-footer">
        <button type="button" className="cd-split-nav-btn" onClick={() => setActiveView('proxies')}>
          代理池
        </button>
        <button type="button" className="cd-split-nav-btn" onClick={() => setActiveView('billing')}>
          对账
        </button>
        <button type="button" className="cd-split-nav-btn" onClick={() => setActiveView('scheduler')}>
          定时采
        </button>
        <button type="button" className="cd-split-nav-btn" onClick={() => setActiveView('settings')}>
          设置
        </button>
        {runningMap.size > 0 && (
          <button
            type="button"
            className="cd-split-nav-btn danger"
            title="一键安全关闭所有运行中的真内核浏览器"
            onClick={() => void closeAllExternalBrowsers()}
          >
            ⏹ 全关
          </button>
        )}
      </div>
    </div>
  )
}
