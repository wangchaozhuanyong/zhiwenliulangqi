// Phase 2 智能代理池中心：支持千条级代理池流畅分页管理 + 单 IP 限绑 1~1000 + 文件/文本/API 批量导入 + 10 并发测活（可中途停止）+ 清理离线
import { useMemo, useRef, useState } from 'react'
import { App as AntdApp, Checkbox, Input, InputNumber, Modal, Popconfirm, Select, Switch } from 'antd'
import {
  MAJOR_COUNTRIES,
  computeProxyPoolStats,
  formatCountryDisplay,
  type ProxyKind,
  type ProxyPoolItem,
  type ProxyPoolProtocol
} from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'
import PaginationBar from '../components/PaginationBar'
import PageHeaderInfoButton from '../components/PageHeaderInfoButton'

const TYPE_META: Record<ProxyKind, { label: string; cls: string }> = {
  static_residential: { label: '静态住宅', cls: 'cd-badge-blue' },
  isp_residential: { label: '机房住宅', cls: 'cd-badge-green' },
  dynamic_residential: { label: '动态住宅', cls: 'cd-badge-ais' },
  mobile: { label: '移动代理', cls: 'cd-badge-purple' }
}

const UNSET_COUNTRY_KEY = '__UNSET__'

const COUNTRY_SELECT_OPTIONS = MAJOR_COUNTRIES.map((c) => ({
  value: c.code,
  label: `${c.flag} ${c.zh} (${c.code})`,
  searchText: `${c.code} ${c.zh} ${c.en} ${c.pinyin}`.toLowerCase()
}))

function normalizeProxyCountry(raw: string | undefined): string {
  const clean = (raw ?? '').trim().toUpperCase()
  return clean || UNSET_COUNTRY_KEY
}

function formatProxyCountryLabel(code: string): string {
  if (code === UNSET_COUNTRY_KEY) return '未标国家'
  return formatCountryDisplay(code)
}

export default function ProxyPoolView(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const proxies = useCloudDockStore((s) => s.proxies)
  const settings = useCloudDockStore((s) => s.settings)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const runningBrowsers = useCloudDockStore((s) => s.runningBrowsers)
  const batchImportProxies = useCloudDockStore((s) => s.batchImportProxies)
  const updateProxy = useCloudDockStore((s) => s.updateProxy)
  const deleteProxy = useCloudDockStore((s) => s.deleteProxy)
  const batchDeleteProxies = useCloudDockStore((s) => s.batchDeleteProxies)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const testProxyOne = useCloudDockStore((s) => s.testProxyOne)
  const simulateProxyStatus = useCloudDockStore((s) => s.simulateProxyStatus)
  const launchExternalBrowser = useCloudDockStore((s) => s.launchExternalBrowser)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)

  const sessions = useSessionsStore((s) => s.sessions)
  const selectSession = useSessionsStore((s) => s.selectSession)

  const [search, setSearch] = useState('')
  const [countryFilter, setCountryFilter] = useState<string>('all')
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [availFilter, setAvailFilter] = useState<string>('all')

  // 千条级分页状态（避免一次性渲染上千 DOM 节点卡顿）
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)

  // 批量选择状态（支持本页全选、全选当前筛选与 Shift 范围连选）
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [batchDeleting, setBatchDeleting] = useState(false)
  const lastClickedIdRef = useRef<string | null>(null)

  // 并发测活状态 + 中途停止控制
  const [testingAll, setTestingAll] = useState(false)
  const [testAllProgress, setTestAllProgress] = useState<{ done: number; total: number } | null>(
    null
  )
  const [testingIds, setTestingIds] = useState<Record<string, boolean>>({})
  const stopTestRef = useRef(false)

  // 行内改名状态、单行国家修改态 & 单行上限快捷输入态
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renamingVal, setRenamingVal] = useState('')
  const [editingCountryId, setEditingCountryId] = useState<string | null>(null)
  const [editingLimitId, setEditingLimitId] = useState<string | null>(null)
  const [editingLimitVal, setEditingLimitVal] = useState<number>(3)

  // 批量导入弹窗
  const [importOpen, setImportOpen] = useState(false)
  const [importType, setImportType] = useState<ProxyKind>('dynamic_residential')
  const [importProto, setImportProto] = useState<ProxyPoolProtocol>('socks5')
  const [importCountry, setImportCountry] = useState('US')
  const [importMax, setImportMax] = useState<number>(settings.defaultMaxBindings)
  const [importAutoTest, setImportAutoTest] = useState(false)
  const [importText, setImportText] = useState(
    'socks5://user01:pass01@198.51.100.12:1080\nhttp://user02:pass02@198.51.100.24:8080\n203.0.113.15:1080:jp_user:jp_pass'
  )
  const [importing, setImporting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  // 单条代理完整编辑弹窗
  const [editingProxy, setEditingProxy] = useState<ProxyPoolItem | null>(null)
  const [editName, setEditName] = useState('')
  const [editType, setEditType] = useState<ProxyKind>('dynamic_residential')
  const [editProto, setEditProto] = useState<ProxyPoolProtocol>('socks5')
  const [editHost, setEditHost] = useState('')
  const [editPort, setEditPort] = useState<number>(1080)
  const [editUser, setEditUser] = useState('')
  const [editPass, setEditPass] = useState('')
  const [editCountry, setEditCountry] = useState('US')
  const [editMax, setEditMax] = useState<number>(1)
  const [editApiUrl, setEditApiUrl] = useState('')
  const [editEnabled, setEditEnabled] = useState(true)
  const [editManualOnly, setEditManualOnly] = useState(false)
  const [savingEdit, setSavingEdit] = useState(false)

  const sessionNameMap = useMemo(() => new Map(sessions.map((s) => [s.id, s.name])), [sessions])

  const stats = useMemo(() => {
    const slotStats = computeProxyPoolStats(proxies)
    const proxyById = new Map(proxies.map((p) => [p.id, p]))
    let unboundOrOfflineAccs = 0
    let directBypassAccs = 0
    let manualOnlyAccs = 0
    for (const s of sessions) {
      const m = accountMeta[s.id]
      if (m?.manualProxyOnly) manualOnlyAccs += 1
      if (m?.allowDirectBypass && !m?.proxyId) directBypassAccs += 1
      if (m?.allowDirectBypass || m?.manualProxyOnly) continue
      const p = m?.proxyId ? proxyById.get(m.proxyId) : undefined
      if (!p || !p.enabled || p.status === 'offline') {
        unboundOrOfflineAccs += 1
      }
    }
    return {
      ...slotStats,
      total: slotStats.totalProxies,
      onlineCnt: slotStats.onlineCount,
      offlineCnt: slotStats.offlineCount,
      staticCnt: slotStats.staticCount,
      ispCnt: slotStats.ispCount,
      dynCnt: slotStats.dynamicCount,
      mobCnt: slotStats.mobileCount,
      unboundOrOfflineAccs,
      directBypassAccs,
      manualOnlyAccs
    }
  }, [proxies, sessions, accountMeta])

  const countryGroups = useMemo(() => {
    const map = new Map<
      string,
      { code: string; label: string; total: number; online: number; freeSlots: number }
    >()
    for (const p of proxies) {
      const code = normalizeProxyCountry(p.country)
      const entry = map.get(code) ?? {
        code,
        label: formatProxyCountryLabel(code),
        total: 0,
        online: 0,
        freeSlots: 0
      }
      entry.total += 1
      if (p.status === 'online') entry.online += 1
      if (p.enabled && p.status !== 'offline') {
        entry.freeSlots += Math.max(0, p.maxBindings - p.boundCount)
      }
      map.set(code, entry)
    }
    return [...map.values()].sort((a, b) => {
      if (a.code === UNSET_COUNTRY_KEY) return 1
      if (b.code === UNSET_COUNTRY_KEY) return -1
      return b.total - a.total || a.code.localeCompare(b.code)
    })
  }, [proxies])

  const effectiveCountryFilter =
    countryFilter !== 'all' && !countryGroups.some((g) => g.code === countryFilter)
      ? 'all'
      : countryFilter

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return proxies.filter((p) => {
      if (
        effectiveCountryFilter !== 'all' &&
        normalizeProxyCountry(p.country) !== effectiveCountryFilter
      ) {
        return false
      }
      if (typeFilter !== 'all' && p.type !== typeFilter) return false
      if (
        availFilter === 'available' &&
        (!p.enabled || p.status === 'offline' || p.boundCount >= p.maxBindings)
      ) {
        return false
      }
      if (availFilter === 'full' && p.boundCount < p.maxBindings) return false
      if (availFilter === 'offline' && p.status !== 'offline') return false
      if (q) {
        const hay = `${p.name} ${p.host} ${p.port} ${p.country} ${formatProxyCountryLabel(normalizeProxyCountry(p.country))} ${p.region} ${p.exitIp}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [proxies, search, effectiveCountryFilter, typeFilter, availFilter])

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const safePage = Math.min(page, totalPages)

  const filterKey = `${search}\0${effectiveCountryFilter}\0${typeFilter}\0${availFilter}\0${pageSize}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey)
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey)
    setPage(1)
  }

  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, safePage, pageSize])

  const proxyIdSet = useMemo(() => new Set(proxies.map((p) => p.id)), [proxies])
  const validSelectedIds = useMemo(
    () => selectedIds.filter((id) => proxyIdSet.has(id)),
    [selectedIds, proxyIdSet]
  )
  const selectedIdSet = useMemo(() => new Set(validSelectedIds), [validSelectedIds])
  const pagedSelectedCount = useMemo(
    () => pagedRows.reduce((cnt, r) => cnt + (selectedIdSet.has(r.id) ? 1 : 0), 0),
    [pagedRows, selectedIdSet]
  )
  const allPagedSelected = pagedRows.length > 0 && pagedSelectedCount === pagedRows.length
  const somePagedSelected = pagedSelectedCount > 0 && pagedSelectedCount < pagedRows.length

  const selectedBoundCount = useMemo(
    () =>
      proxies.reduce(
        (cnt, p) => cnt + (selectedIdSet.has(p.id) && p.boundCount > 0 ? 1 : 0),
        0
      ),
    [proxies, selectedIdSet]
  )
  const filteredBoundCount = useMemo(
    () => filtered.reduce((cnt, p) => cnt + (p.boundCount > 0 ? 1 : 0), 0),
    [filtered]
  )
  const totalBoundProxiesCount = useMemo(
    () => proxies.reduce((cnt, p) => cnt + (p.boundCount > 0 ? 1 : 0), 0),
    [proxies]
  )

  const toggleSelectRow = (id: string, checked: boolean, shiftKey: boolean): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev.filter((x) => proxyIdSet.has(x)))
      if (shiftKey && lastClickedIdRef.current) {
        const idxA = pagedRows.findIndex((r) => r.id === lastClickedIdRef.current)
        const idxB = pagedRows.findIndex((r) => r.id === id)
        if (idxA !== -1 && idxB !== -1) {
          const [lo, hi] = idxA < idxB ? [idxA, idxB] : [idxB, idxA]
          for (let i = lo; i <= hi; i += 1) {
            if (checked) next.add(pagedRows[i].id)
            else next.delete(pagedRows[i].id)
          }
          lastClickedIdRef.current = id
          return [...next]
        }
      }
      if (checked) next.add(id)
      else next.delete(id)
      lastClickedIdRef.current = id
      return [...next]
    })
  }

  const toggleSelectAllPaged = (checked: boolean): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev.filter((x) => proxyIdSet.has(x)))
      for (const row of pagedRows) {
        if (checked) next.add(row.id)
        else next.delete(row.id)
      }
      return [...next]
    })
  }

  const handleSelectAllFiltered = (): void => {
    setSelectedIds(filtered.map((p) => p.id))
  }

  const runBatchDelete = async (ids: string[], label: string): Promise<void> => {
    if (ids.length === 0 || batchDeleting) return
    setBatchDeleting(true)
    try {
      const removed = await batchDeleteProxies(ids)
      const removedSet = new Set(ids)
      setSelectedIds((prev) => prev.filter((id) => !removedSet.has(id)))
      message.success(`${label}：已原子删除 ${removed} 条代理`)
    } finally {
      setBatchDeleting(false)
    }
  }

  const importLineCount = useMemo(
    () =>
      importText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#')).length,
    [importText]
  )

  const handleLoadImportFile = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const content = await file.text()
      setImportText(content)
      const cnt = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#')).length
      message.success(`已载入文件「${file.name}」，共 ${cnt} 行待导入`)
    } catch {
      message.error('读取文件失败')
    }
  }

  const handleBatchImport = async (): Promise<void> => {
    setImporting(true)
    try {
      const res = await batchImportProxies({
        rawText: importText,
        type: importType,
        defaultProtocol: importProto,
        maxBindings: importMax || settings.defaultMaxBindings || 1,
        country: importCountry,
        autoTest: importAutoTest
      })
      if (res.importedCount === 0) {
        const errTail = res.apiErrors?.length ? `（${res.apiErrors.join('；')}）` : ''
        const dupTail = res.duplicateCount ? `，跳过已存在重复项 ${res.duplicateCount} 条` : ''
        message.warning(`未新增有效代理${dupTail}${errTail}`)
        return
      }
      setImportOpen(false)
      const extras: string[] = []
      if (res.fetchedFromApiCount) extras.push(`从提取链接拉取 ${res.fetchedFromApiCount} 条`)
      if (res.duplicateCount) extras.push(`自动去重 ${res.duplicateCount} 条`)
      if (res.skippedLines) extras.push(`跳过无效行 ${res.skippedLines} 条`)
      message.success(
        `成功导入 ${res.importedCount} 条代理（单 IP 限绑 ${importMax} 窗口）${extras.length ? ` · ${extras.join('，')}` : ''}`
      )
    } finally {
      setImporting(false)
    }
  }

  const handleAutoAssignAll = async (): Promise<void> => {
    const res = await autoMatchProxies({ onlyUnboundOrOffline: true })
    const directRunningAssigned = res.assignments.filter((a) =>
      runningBrowsers.some(
        (inst) => inst.sessionId === a.sessionId && inst.launchedProxyMode === 'direct'
      )
    ).length
    const skipDetails: string[] = []
    if (res.skippedManualOnlyCount) skipDetails.push(`仅手动指定 ${res.skippedManualOnlyCount} 个`)
    if (res.skippedDirectBypassCount) skipDetails.push(`直连免熔断 ${res.skippedDirectBypassCount} 个`)
    const skipTail = skipDetails.length > 0 ? `（已自动跳过：${skipDetails.join('、')}）` : ''
    const restartTail =
      directRunningAssigned > 0
        ? `；其中 ${directRunningAssigned} 个正在以本地直连运行，请在工作台点击「⚠ 重开生效」切换走代理`
        : ''
    if (res.assignedCount === 0 && res.insufficientCount === 0) {
      message.info(`所有参与自动分配的窗口均已就绪，无需补配${skipTail}`)
    } else if (res.insufficientCount > 0 || directRunningAssigned > 0) {
      message.warning(
        `已自动分配 ${res.assignedCount} 个窗口${res.insufficientCount > 0 ? `，仍有 ${res.insufficientCount} 个窗口因可自动分配的代理空位不足未分配` : ''}${skipTail}${restartTail}`
      )
    } else {
      message.success(`自动匹配完成：已为 ${res.assignedCount} 个窗口均衡分配可用代理${skipTail}`)
    }
  }

  const openEditProxy = (p: ProxyPoolItem): void => {
    setEditingProxy(p)
    setEditName(p.name)
    setEditType(p.type)
    setEditProto(p.protocol)
    setEditHost(p.host)
    setEditPort(p.port)
    setEditUser(p.username)
    setEditPass('')
    setEditCountry(p.country || 'US')
    setEditMax(p.maxBindings)
    setEditApiUrl(p.refreshApiUrl || '')
    setEditEnabled(p.enabled)
    setEditManualOnly(Boolean(p.manualOnly))
  }

  const handleSaveEditProxy = async (): Promise<void> => {
    if (!editingProxy) return
    const host = editHost.trim()
    if (!host) {
      message.warning('代理主机地址不能为空')
      return
    }
    setSavingEdit(true)
    try {
      await updateProxy({
        id: editingProxy.id,
        name: editName.trim() || editingProxy.name,
        type: editType,
        protocol: editProto,
        host,
        port: Math.max(1, Math.min(65535, Math.round(editPort || 1080))),
        username: editUser.trim(),
        ...(editPass ? { password: editPass } : {}),
        country: editCountry || 'US',
        maxBindings: Math.max(1, Math.min(1000, Math.round(editMax || 1))),
        refreshApiUrl: editApiUrl.trim(),
        enabled: editEnabled,
        manualOnly: editManualOnly
      })
      message.success(`代理「${editName.trim() || editingProxy.name}」配置已保存并热生效`)
      setEditingProxy(null)
    } catch (err) {
      message.error(`保存代理失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSavingEdit(false)
    }
  }

  const handleTestOne = async (id: string): Promise<void> => {
    setTestingIds((prev) => ({ ...prev, [id]: true }))
    try {
      const res = await testProxyOne(id)
      if (res.status === 'online') {
        message.success(`测活通过：出口 ${res.exitIp} (${res.country}) · ${res.latencyMs}ms`)
      } else {
        message.error(`测活失败：${res.error || '代理无法连通，已置离线并触发硬熔断'}`)
      }
    } finally {
      setTestingIds((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    }
  }

  const runBatchProbe = async (targetIds: string[], label: string): Promise<void> => {
    if (targetIds.length === 0 || testingAll) return
    stopTestRef.current = false
    setTestingAll(true)
    setTestAllProgress({ done: 0, total: targetIds.length })
    let ok = 0
    let done = 0
    try {
      const queue = [...targetIds]
      // 10 路并发适配百条/千条代理池极速测活，随时响应中途停止
      const workers = Array.from({ length: Math.min(10, queue.length) }, async () => {
        while (queue.length > 0 && !stopTestRef.current) {
          const id = queue.shift()
          if (!id) break
          setTestingIds((prev) => ({ ...prev, [id]: true }))
          try {
            const res = await testProxyOne(id)
            if (res.status === 'online') ok += 1
          } finally {
            setTestingIds((prev) => {
              const next = { ...prev }
              delete next[id]
              return next
            })
            done += 1
            setTestAllProgress({ done, total: targetIds.length })
          }
        }
      })
      await Promise.all(workers)
      if (stopTestRef.current) {
        message.info(`已手动停止测活：已完成 ${done}/${targetIds.length} 条（在线 ${ok} 条）`)
      } else {
        message.success(`${label}完成：在线 ${ok} 条，离线 ${done - ok} 条`)
      }
    } finally {
      setTestingAll(false)
      setTestAllProgress(null)
    }
  }

  const handleTestAll = (): Promise<void> =>
    runBatchProbe(
      proxies.map((p) => p.id),
      '一键全部测活'
    )

  const handleTestFiltered = (): Promise<void> =>
    runBatchProbe(
      filtered.map((p) => p.id),
      effectiveCountryFilter !== 'all'
        ? `测活 ${formatProxyCountryLabel(effectiveCountryFilter)}`
        : '测活当前筛选代理'
    )

  const handleRetestOffline = (): Promise<void> =>
    runBatchProbe(
      proxies.filter((p) => p.status !== 'online').map((p) => p.id),
      '重测未在线代理'
    )

  const handleClearOffline = async (): Promise<void> => {
    const offlineIds = proxies.filter((p) => p.status === 'offline').map((p) => p.id)
    if (offlineIds.length === 0) return
    const removed = await batchDeleteProxies(offlineIds)
    message.success(`已原子批量清理 ${removed} 条离线代理`)
  }

  const commitRename = async (): Promise<void> => {
    if (!renamingId) return
    const id = renamingId
    const next = renamingVal.trim()
    setRenamingId(null)
    if (!next) return
    await updateProxy({ id, name: next })
    message.success(`代理已重命名为「${next}」`)
  }

  const commitLimitEdit = async (): Promise<void> => {
    if (!editingLimitId) return
    const id = editingLimitId
    const clamped = Math.max(1, Math.min(1000, Math.round(editingLimitVal || 1)))
    setEditingLimitId(null)
    await updateProxy({ id, maxBindings: clamped })
  }

  return (
    <div className="cd-page">
      <div className="cd-page-head">
        <h2>
          <span>智能代理池中心</span>
          <span className="cd-badge cd-badge-green">SOCKS5/HTTP 本地认证桥运行中</span>
          <span className="cd-badge cd-badge-blue">支持千条池 · 单 IP 上限 1000</span>
          <PageHeaderInfoButton
            title="智能代理池说明"
            description="统一管理静态住宅、动态住宅与移动代理（流畅支持 1000+ 条代理池与分页检索）· 单 IP 限绑 1~1000 窗口 · 断连硬熔断 0 泄漏本机 IP"
          />
        </h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {testingAll ? (
            <button
              type="button"
              className="cd-btn"
              style={{
                height: 30,
                background: 'var(--cd-red-soft)',
                borderColor: 'var(--cd-red)',
                color: 'var(--cd-red)',
                fontWeight: 600
              }}
              onClick={() => {
                stopTestRef.current = true
              }}
            >
              ⏹ 停止测活 ({testAllProgress ? `${testAllProgress.done}/${testAllProgress.total}` : '...'})
            </button>
          ) : (
            <button
              type="button"
              className="cd-btn"
              style={{
                height: 30,
                background: 'var(--cd-green-soft)',
                borderColor: 'var(--cd-green)',
                color: 'var(--cd-green)',
                fontWeight: 600
              }}
              disabled={proxies.length === 0}
              onClick={() => void handleTestAll()}
            >
              ⚡ 一键测活全部 ({proxies.length})
            </button>
          )}
          {!testingAll && stats.total > stats.onlineCnt && stats.onlineCnt > 0 && (
            <button
              type="button"
              className="cd-btn"
              style={{ height: 30 }}
              onClick={() => void handleRetestOffline()}
            >
              ↻ 重测未在线 ({stats.total - stats.onlineCnt})
            </button>
          )}
          {!testingAll && stats.offlineCnt > 0 && (
            <Popconfirm
              title={`确认一键清理全部 ${stats.offlineCnt} 条离线代理？`}
              okText="清理"
              cancelText="取消"
              onConfirm={() => void handleClearOffline()}
            >
              <button type="button" className="cd-btn" style={{ height: 30, color: 'var(--cd-red)' }}>
                🗑 清理离线 ({stats.offlineCnt})
              </button>
            </Popconfirm>
          )}
          {proxies.length > 0 && (
            <Popconfirm
              title={`确认一键清空全部 ${proxies.length} 条代理？`}
              description={
                totalBoundProxiesCount > 0
                  ? `其中有 ${totalBoundProxiesCount} 条已绑定谷歌账号，删除后将自动解绑且不可恢复。`
                  : '删除后不可恢复，请确认操作。'
              }
              okText="确认清空"
              okButtonProps={{ danger: true }}
              cancelText="取消"
              onConfirm={() =>
                void runBatchDelete(
                  proxies.map((p) => p.id),
                  '一键清空代理池'
                )
              }
            >
              <button
                type="button"
                className="cd-btn"
                disabled={batchDeleting || testingAll}
                style={{
                  height: 30,
                  color: 'var(--cd-red)',
                  borderColor: 'rgba(239, 68, 68, 0.35)'
                }}
              >
                🗑 一键清空 ({proxies.length})
              </button>
            </Popconfirm>
          )}
          <button
            type="button"
            className="cd-btn cd-btn-soft"
            style={{ height: 30 }}
            onClick={() => void handleAutoAssignAll()}
          >
            ⚡ 一键自动分配空位给未绑账号
          </button>
          <button
            type="button"
            className="cd-btn cd-btn-primary"
            style={{ height: 30 }}
            onClick={() => {
              setImportMax(settings.defaultMaxBindings)
              setImportOpen(true)
            }}
          >
            + 批量导入代理 IP
          </button>
        </div>
      </div>

      {/* 4 KPI Cards */}
      <div className="cd-kpi-grid">
        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>代理池总量 / 实测在线</span>
            <span className="cd-badge cd-badge-green cd-num">
              {stats.onlineCnt}/{stats.total} 在线
            </span>
          </div>
          <div className="cd-kpi-val cd-num">
            {stats.total}{' '}
            <span style={{ fontSize: 13, color: 'var(--cd-text-muted)', fontWeight: 500 }}>
              条（支持 1000+）
            </span>
          </div>
          <div className="cd-kpi-sub">
            静态 {stats.staticCnt} · 机房住宅 {stats.ispCnt} · 动态 {stats.dynCnt} · 移动 {stats.mobCnt}
          </div>
        </div>

        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>窗口绑定总容量</span>
            <span className={`cd-badge cd-num ${stats.onlineFreeSlots > 0 ? 'cd-badge-green' : 'cd-badge-amber'}`}>
              在线空位 {stats.onlineFreeSlots}
            </span>
          </div>
          <div className="cd-kpi-val cd-num">
            {stats.usedSlots}{' '}
            <span style={{ fontSize: 13, color: 'var(--cd-text-muted)', fontWeight: 500 }}>
              / 总 {stats.allTotalSlots} 位
            </span>
          </div>
          <div className="cd-kpi-sub">
            待测活潜力 {stats.uncheckedFreeSlots} 位 · 默认 {settings.defaultMaxBindings} 窗口/IP
          </div>
        </div>

        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>本地认证桥 & 硬熔断</span>
            <span className={`cd-badge ${settings.killSwitchEnabled ? 'cd-badge-green' : 'cd-badge-amber'}`}>
              {settings.killSwitchEnabled ? '硬熔断已开启' : '硬熔断已关闭'}
            </span>
          </div>
          <div className="cd-kpi-val" style={{ fontSize: 17, paddingTop: 3 }}>
            SOCKS5 + HTTP
          </div>
          <div className="cd-kpi-sub">远端 DNS 解析 · 账密本地 safeStorage 加密</div>
        </div>

        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>待自动分配 / 离线账号</span>
            <span
              className={`cd-badge ${stats.unboundOrOfflineAccs > 0 ? 'cd-badge-amber' : 'cd-badge-green'}`}
            >
              {stats.unboundOrOfflineAccs > 0 ? '需关注' : '全部就绪'}
            </span>
          </div>
          <div className="cd-kpi-val cd-num">{stats.unboundOrOfflineAccs}</div>
          <div className="cd-kpi-sub">
            直连免熔断 {stats.directBypassAccs} · 仅手动指定 {stats.manualOnlyAccs}（均不参与随机分配）
          </div>
        </div>
      </div>

      {/* Main Proxy Pool Table */}
      <div className="cd-table-card">
        {/* 按国家 / 地区快捷分组筛选条 */}
        {countryGroups.length > 0 && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              padding: '10px 14px',
              borderBottom: '1px solid var(--cd-border)',
              background: 'var(--cd-bg-subtle)'
            }}
          >
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--cd-text-muted)', marginRight: 2 }}>
              国家筛选：
            </span>
            <button
              type="button"
              className={`cd-btn ${effectiveCountryFilter === 'all' ? 'cd-btn-primary' : ''}`}
              style={{ height: 26, padding: '0 10px', fontSize: 12 }}
              onClick={() => setCountryFilter('all')}
            >
              全部国家 ({proxies.length})
            </button>
            {countryGroups.map((g) => {
              const active = effectiveCountryFilter === g.code
              return (
                <button
                  key={g.code}
                  type="button"
                  className={`cd-btn ${active ? 'cd-btn-primary' : ''}`}
                  style={{ height: 26, padding: '0 10px', fontSize: 12 }}
                  title={`${g.label}：共 ${g.total} 条，在线 ${g.online} 条，剩余空位 ${g.freeSlots}`}
                  onClick={() => setCountryFilter(active ? 'all' : g.code)}
                >
                  <span>{g.label}</span>
                  <span style={{ opacity: active ? 0.92 : 0.72, marginLeft: 4 }} className="cd-num">
                    {g.total}
                    {g.freeSlots > 0 ? ` · 空${g.freeSlots}` : ''}
                  </span>
                </button>
              )
            })}
            {!testingAll && filtered.length > 0 && filtered.length < proxies.length && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
                <button
                  type="button"
                  className="cd-btn cd-btn-soft"
                  style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                  onClick={() => void handleTestFiltered()}
                >
                  ⚡ 测活当前筛选 ({filtered.length})
                </button>
                <Popconfirm
                  title={`确认删除当前筛选的全部 ${filtered.length} 条代理？`}
                  description={
                    filteredBoundCount > 0
                      ? `其中有 ${filteredBoundCount} 条已绑定账号，删除后会自动解除绑定。`
                      : '将一次性原子删除当前筛选命中的所有代理。'
                  }
                  okText="确认删除"
                  okButtonProps={{ danger: true }}
                  cancelText="取消"
                  onConfirm={() =>
                    void runBatchDelete(
                      filtered.map((p) => p.id),
                      '批量删除当前筛选'
                    )
                  }
                >
                  <button
                    type="button"
                    className="cd-btn"
                    disabled={batchDeleting}
                    style={{
                      height: 26,
                      padding: '0 10px',
                      fontSize: 11.5,
                      color: 'var(--cd-red)',
                      borderColor: 'rgba(239, 68, 68, 0.35)'
                    }}
                  >
                    🗑 删除当前筛选 ({filtered.length})
                  </button>
                </Popconfirm>
              </div>
            )}
          </div>
        )}

        <div className="cd-table-toolbar">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              className="cd-input"
              style={{ width: 220 }}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索备注、IP、国家或出口 IP..."
            />
            <select
              className="cd-select"
              style={{ width: 145 }}
              value={effectiveCountryFilter}
              onChange={(e) => setCountryFilter(e.target.value)}
            >
              <option value="all">全部国家 ({proxies.length})</option>
              {countryGroups.map((g) => (
                <option key={g.code} value={g.code}>
                  {g.label} ({g.total})
                </option>
              ))}
            </select>
            <select
              className="cd-select"
              style={{ width: 130 }}
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
            >
              <option value="all">全部代理类型</option>
              <option value="static_residential">静态住宅</option>
              <option value="isp_residential">机房住宅 (ISP)</option>
              <option value="dynamic_residential">动态住宅</option>
              <option value="mobile">移动代理 (4G/5G)</option>
            </select>
            <select
              className="cd-select"
              style={{ width: 135 }}
              value={availFilter}
              onChange={(e) => setAvailFilter(e.target.value)}
            >
              <option value="all">全部占用状态</option>
              <option value="available">仅有空位</option>
              <option value="full">已满 / 超绑</option>
              <option value="offline">离线异常</option>
            </select>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
              点击上限数字可直接输入 1~1000
            </span>
            <select
              className="cd-select"
              style={{ width: 105 }}
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value) || 50)}
            >
              <option value={50}>50 条/页</option>
              <option value={100}>100 条/页</option>
              <option value={200}>200 条/页</option>
            </select>
          </div>
        </div>

        {validSelectedIds.length > 0 && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              padding: '8px 14px',
              borderBottom: '1px solid var(--cd-border)',
              background: 'rgba(59, 130, 246, 0.08)'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
              <span>
                已选择 <strong className="cd-num">{validSelectedIds.length}</strong> 条代理
                {selectedBoundCount > 0 && (
                  <span style={{ color: 'var(--cd-amber)', marginLeft: 6 }}>
                    （含 {selectedBoundCount} 条已绑账号）
                  </span>
                )}
              </span>
              {filtered.length > validSelectedIds.length && (
                <button
                  type="button"
                  className="cd-btn cd-btn-soft"
                  style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                  onClick={handleSelectAllFiltered}
                >
                  全选当前筛选全部 {filtered.length} 条
                </button>
              )}
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                onClick={() => setSelectedIds([])}
              >
                取消选择
              </button>
              <span style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>
                提示：按住 Shift 点击复选框可快速范围连选
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {!testingAll && (
                <button
                  type="button"
                  className="cd-btn cd-btn-soft"
                  style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                  onClick={() => void runBatchProbe(validSelectedIds, '测活已选代理')}
                >
                  ⚡ 测活已选 ({validSelectedIds.length})
                </button>
              )}
              <Popconfirm
                title={`确认批量删除已勾选的 ${validSelectedIds.length} 条代理？`}
                description={
                  selectedBoundCount > 0
                    ? `其中有 ${selectedBoundCount} 条已绑定谷歌账号，删除后会自动解绑且不可恢复。`
                    : '将一次性原子删除所有已勾选代理，不可恢复。'
                }
                okText="确认删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
                onConfirm={() => void runBatchDelete(validSelectedIds, '批量删除已选代理')}
              >
                <button
                  type="button"
                  className="cd-btn"
                  disabled={batchDeleting}
                  style={{
                    height: 26,
                    padding: '0 12px',
                    fontSize: 11.5,
                    fontWeight: 600,
                    background: 'var(--cd-red-soft)',
                    borderColor: 'var(--cd-red)',
                    color: 'var(--cd-red)'
                  }}
                >
                  🗑 删除已选 ({validSelectedIds.length})
                </button>
              </Popconfirm>
            </div>
          </div>
        )}

        <div className="cd-table-wrap">
          <table className="cd-table">
            <thead>
              <tr>
                <th style={{ width: 38, textAlign: 'center', paddingLeft: 10, paddingRight: 4 }}>
                  <Checkbox
                    checked={allPagedSelected}
                    indeterminate={somePagedSelected}
                    disabled={pagedRows.length === 0}
                    title="全选 / 取消全选本页代理"
                    onChange={(e) => toggleSelectAllPaged(e.target.checked)}
                  />
                </th>
                <th>代理名称 / 类型</th>
                <th>协议与入口地址</th>
                <th>地区 / 出口 IP</th>
                <th>连通状态</th>
                <th>已绑窗口 / 上限微调</th>
                <th>当前已绑谷歌账号</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {pagedRows.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: 32, color: 'var(--cd-text-faint)' }}>
                    {proxies.length === 0
                      ? '代理池暂无记录，点击右上角「+ 批量导入代理 IP」开始录入（支持一次导入 1000+ 条）'
                      : '没有匹配的代理 IP'}
                  </td>
                </tr>
              ) : (
                pagedRows.map((p) => {
                  const meta = TYPE_META[p.type]
                  const isOver = p.boundCount > p.maxBindings
                  const isFull = p.boundCount >= p.maxBindings
                  const pct = Math.min(100, Math.round((p.boundCount / Math.max(1, p.maxBindings)) * 100))
                  const barColor = isOver
                    ? 'var(--cd-amber)'
                    : isFull
                      ? 'var(--cd-red)'
                      : 'var(--cd-green)'
                  const isSelected = selectedIdSet.has(p.id)

                  return (
                    <tr
                      key={p.id}
                      style={isSelected ? { background: 'rgba(59, 130, 246, 0.08)' } : undefined}
                    >
                      <td style={{ textAlign: 'center', paddingLeft: 10, paddingRight: 4 }}>
                        <Checkbox
                          checked={isSelected}
                          onChange={(e) => {
                            const nativeEv = e.nativeEvent as MouseEvent | undefined
                            toggleSelectRow(p.id, e.target.checked, Boolean(nativeEv?.shiftKey))
                          }}
                        />
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          {renamingId === p.id ? (
                            <input
                              className="cd-input"
                              style={{ height: 22, width: 165 }}
                              value={renamingVal}
                              autoFocus
                              onChange={(e) => setRenamingVal(e.target.value)}
                              onBlur={() => void commitRename()}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void commitRename()
                                if (e.key === 'Escape') setRenamingId(null)
                              }}
                            />
                          ) : (
                            <>
                              <strong
                                style={{ cursor: 'pointer' }}
                                title="双击自定义改名"
                                onDoubleClick={() => {
                                  setRenamingId(p.id)
                                  setRenamingVal(p.name)
                                }}
                              >
                                {p.name}
                              </strong>
                              <button
                                type="button"
                                className="cd-btn-icon"
                                title="修改代理名称"
                                onClick={() => {
                                  setRenamingId(p.id)
                                  setRenamingVal(p.name)
                                }}
                              >
                                ✎
                              </button>
                            </>
                          )}
                        </div>
                        <div style={{ marginTop: 4, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          <span className={`cd-badge ${meta.cls}`}>{meta.label}</span>
                          {p.manualOnly && (
                            <span
                              className="cd-badge cd-badge-purple"
                              title="专用 IP：不参与自动/随机分配，仅允许手动指定绑定"
                            >
                              🔒 专用
                            </span>
                          )}
                          {!p.enabled && (
                            <span
                              className="cd-badge"
                              style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}
                            >
                              已停用
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="cd-mono">
                        <div>
                          <span className="cd-mini-tag">{p.protocol.toUpperCase()}</span> {p.host}:{p.port}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--cd-text-faint)', marginTop: 3 }}>
                          {p.username ? `账密：${p.username} / ${p.hasPassword ? '••••••' : '无密码'}` : '无认证'}
                        </div>
                      </td>

                      <td className="cd-mono">
                        <div>
                          {editingCountryId === p.id ? (
                            <Select
                              size="small"
                              showSearch
                              autoFocus
                              defaultOpen
                              style={{ width: 142 }}
                              value={p.country || undefined}
                              options={COUNTRY_SELECT_OPTIONS}
                              filterOption={(input, opt) =>
                                (opt?.searchText ?? '').includes(input.trim().toLowerCase())
                              }
                              onChange={(val) => {
                                setEditingCountryId(null)
                                if (val && val !== p.country) {
                                  void updateProxy({ id: p.id, country: val })
                                  message.success(`已修改「${p.name}」国家为 ${formatCountryDisplay(val, { withFlag: true })}`)
                                }
                              }}
                              onBlur={() => setEditingCountryId(null)}
                            />
                          ) : (
                            <span
                              style={{ cursor: 'pointer' }}
                              title="点击快速切换该代理的国家/地区（自动同步时区）"
                              onClick={() => setEditingCountryId(p.id)}
                            >
                              {formatCountryDisplay(p.country, { withFlag: true })}
                              {p.region ? ` · ${p.region}` : ''}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--cd-text-muted)', marginTop: 2 }}>
                          {p.exitIp ? `出口 ${p.exitIp}` : '待测活获取出口'}
                        </div>
                      </td>

                      <td>
                        {testingIds[p.id] ? (
                          <span className="cd-badge cd-badge-blue">◌ 测活中...</span>
                        ) : p.status === 'online' ? (
                          <span className="cd-badge cd-badge-green cd-num">● {p.latencyMs}ms</span>
                        ) : p.status === 'offline' ? (
                          <div>
                            <span
                              className="cd-badge"
                              style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}
                              title={p.lastError || '测活失败'}
                            >
                              ● 离线熔断
                            </span>
                            {p.lastError && (
                              <div
                                style={{
                                  fontSize: 10.5,
                                  color: 'var(--cd-red)',
                                  marginTop: 3,
                                  maxWidth: 150,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap'
                                }}
                                title={p.lastError}
                              >
                                {p.lastError}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="cd-mini-tag">待测活</span>
                        )}
                      </td>

                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span
                            className={`cd-badge cd-num ${isOver ? 'cd-badge-amber' : isFull ? 'cd-badge-amber' : 'cd-badge-green'}`}
                          >
                            {isOver ? '超额 ' : ''}
                            {p.boundCount}/{p.maxBindings}
                          </span>
                          <div className="cd-mini-bar">
                            <div style={{ width: `${pct}%`, background: barColor }} />
                          </div>
                          <div className="cd-stepper" title="点击数字可直接输入 1~1000，或点 − / + 微调">
                            <button
                              type="button"
                              onClick={() =>
                                void updateProxy({ id: p.id, maxBindings: Math.max(1, p.maxBindings - 1) })
                              }
                            >
                              −
                            </button>
                            {editingLimitId === p.id ? (
                              <input
                                type="number"
                                min={1}
                                max={1000}
                                autoFocus
                                value={editingLimitVal}
                                onChange={(e) => setEditingLimitVal(Number(e.target.value) || 1)}
                                onBlur={() => void commitLimitEdit()}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') void commitLimitEdit()
                                  if (e.key === 'Escape') setEditingLimitId(null)
                                }}
                                style={{
                                  width: 44,
                                  height: 18,
                                  border: 'none',
                                  background: 'transparent',
                                  color: 'inherit',
                                  textAlign: 'center',
                                  fontSize: 11.5,
                                  outline: 'none'
                                }}
                              />
                            ) : (
                              <span
                                className="cd-num"
                                style={{ cursor: 'pointer', minWidth: 24, textAlign: 'center' }}
                                title="点击直接输入上限（1~1000）"
                                onClick={() => {
                                  setEditingLimitId(p.id)
                                  setEditingLimitVal(p.maxBindings)
                                }}
                              >
                                {p.maxBindings}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                void updateProxy({
                                  id: p.id,
                                  maxBindings: Math.min(1000, p.maxBindings + 1)
                                })
                              }
                            >
                              +
                            </button>
                          </div>
                        </div>
                      </td>

                      <td>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', maxWidth: 230 }}>
                          {p.boundSessionIds.length === 0 ? (
                            <span style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>空闲可分配</span>
                          ) : (
                            p.boundSessionIds.slice(0, 6).map((sid) => (
                              <span
                                key={sid}
                                className="cd-mini-tag"
                                style={{ cursor: 'pointer' }}
                                title="点击切回工作台并聚焦/打开该账号右侧真内核浏览器"
                                onClick={() => {
                                  void selectSession(sid)
                                  setActiveView('workbench')
                                  void launchExternalBrowser({ sessionId: sid, mode: 'auto' }).then(
                                    (res) => {
                                      if (!res.ok) {
                                        message.warning(res.error || '打开该账号真内核浏览器失败')
                                      }
                                    }
                                  )
                                }}
                              >
                                {sessionNameMap.get(sid) ?? sid}
                              </span>
                            ))
                          )}
                          {p.boundSessionIds.length > 6 && (
                            <span className="cd-mini-tag">+{p.boundSessionIds.length - 6}</span>
                          )}
                        </div>
                      </td>

                      <td>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="cd-btn"
                            disabled={Boolean(testingIds[p.id])}
                            onClick={() => void handleTestOne(p.id)}
                          >
                            {testingIds[p.id] ? '测活中...' : '测活'}
                          </button>
                          <button
                            type="button"
                            className="cd-btn"
                            title="编辑类型、协议、主机端口、账密、提取链接、启停与专用锁"
                            onClick={() => openEditProxy(p)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="cd-btn"
                            onClick={() =>
                              void simulateProxyStatus(p.id, p.status === 'offline' ? 'online' : 'offline')
                            }
                            title="用于离线熔断测试或手动恢复"
                          >
                            {p.status === 'offline' ? '标在线' : '标离线'}
                          </button>
                          <Popconfirm
                            title="确认删除该代理？已绑定的窗口将被解绑。"
                            okText="删除"
                            cancelText="取消"
                            onConfirm={() => void deleteProxy(p.id)}
                          >
                            <button type="button" className="cd-btn" style={{ color: 'var(--cd-red)' }}>
                              删除
                            </button>
                          </Popconfirm>
                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>

        {/* 千条级统一分页条（支持页码直达与每页条数切换） */}
        <PaginationBar
          total={filtered.length}
          page={safePage}
          pageSize={pageSize}
          pageSizeOptions={[50, 100, 200]}
          unitLabel="条"
          alwaysShow={filtered.length > 0}
          onPageChange={setPage}
          onPageSizeChange={(sz) => {
            setPageSize(sz)
            setPage(1)
          }}
        />
      </div>

      {/* 批量导入代理弹窗（支持直接粘贴 1000+ 行或导入 TXT/CSV 文件） */}
      <Modal
        title="批量导入代理 IP 到智能代理池（支持 1000+ 条）"
        open={importOpen}
        confirmLoading={importing}
        onOk={() => void handleBatchImport()}
        onCancel={() => setImportOpen(false)}
        okText={`确认导入 (${importLineCount} 行)`}
        cancelText="取消"
        width={640}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 8 }}>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>代理类型</div>
              <Select
                style={{ width: '100%' }}
                value={importType}
                onChange={setImportType}
                options={[
                  { value: 'dynamic_residential', label: '动态住宅' },
                  { value: 'static_residential', label: '静态住宅' },
                  { value: 'isp_residential', label: '机房住宅 (ISP)' },
                  { value: 'mobile', label: '移动代理' }
                ]}
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>默认协议</div>
              <Select
                style={{ width: '100%' }}
                value={importProto}
                onChange={setImportProto}
                options={[
                  { value: 'socks5', label: 'SOCKS5' },
                  { value: 'http', label: 'HTTP' },
                  { value: 'https', label: 'HTTPS' }
                ]}
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>默认国家</div>
              <Select
                showSearch
                style={{ width: '100%' }}
                value={importCountry}
                onChange={setImportCountry}
                placeholder="搜中文/拼音/代码"
                options={COUNTRY_SELECT_OPTIONS}
                filterOption={(input, opt) =>
                  (opt?.searchText ?? '').includes(input.trim().toLowerCase())
                }
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                单 IP 限绑窗口 (1~1000)
              </div>
              <InputNumber
                min={1}
                max={1000}
                style={{ width: '100%' }}
                value={importMax}
                onChange={(v) => setImportMax(v || 3)}
              />
            </div>
          </div>

          <div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 6
              }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 600 }}>
                支持粘贴多行（<code className="cd-mono">host:port:user:pass</code> /{' '}
                <code className="cd-mono">socks5://...</code>）或 <strong>API 提取链接</strong>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <span className="cd-mini-tag cd-num">已识别 {importLineCount} 行</span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.csv,.list"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleLoadImportFile(e)}
                />
                <button
                  type="button"
                  className="cd-btn cd-btn-soft"
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => fileInputRef.current?.click()}
                >
                  📂 导入 TXT/CSV 文件
                </button>
              </div>
            </div>
            <Input.TextArea
              rows={7}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 12 }}
            />
          </div>

          <Checkbox checked={importAutoTest} onChange={(e) => setImportAutoTest(e.target.checked)}>
            导入后在后台自动并发测活并识别出口 IP 与国家时区（千条导入建议先不勾，导入后再按需测活）
          </Checkbox>
        </div>
      </Modal>

      {/* 单条代理完整编辑弹窗 */}
      <Modal
        title={`编辑代理 IP${editingProxy ? ` · ${editingProxy.name}` : ''}`}
        open={editingProxy !== null}
        confirmLoading={savingEdit}
        onOk={() => void handleSaveEditProxy()}
        onCancel={() => {
          if (!savingEdit) setEditingProxy(null)
        }}
        okText="保存并热生效"
        cancelText="取消"
        width={580}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>代理名称</div>
              <Input value={editName} maxLength={60} onChange={(e) => setEditName(e.target.value)} />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>国家 / 地区</div>
              <Select
                showSearch
                style={{ width: '100%' }}
                value={editCountry}
                onChange={setEditCountry}
                options={COUNTRY_SELECT_OPTIONS}
                filterOption={(input, opt) =>
                  (opt?.searchText ?? '').includes(input.trim().toLowerCase())
                }
              />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>代理类型</div>
              <Select
                style={{ width: '100%' }}
                value={editType}
                onChange={setEditType}
                options={[
                  { value: 'dynamic_residential', label: '动态住宅' },
                  { value: 'static_residential', label: '静态住宅' },
                  { value: 'isp_residential', label: '机房住宅 (ISP)' },
                  { value: 'mobile', label: '移动代理' }
                ]}
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>协议</div>
              <Select
                style={{ width: '100%' }}
                value={editProto}
                onChange={setEditProto}
                options={[
                  { value: 'socks5', label: 'SOCKS5' },
                  { value: 'http', label: 'HTTP' },
                  { value: 'https', label: 'HTTPS' }
                ]}
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>单 IP 限绑窗口</div>
              <InputNumber
                min={1}
                max={1000}
                style={{ width: '100%' }}
                value={editMax}
                onChange={(v) => setEditMax(v || 3)}
              />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>主机 / 网关地址</div>
              <Input
                value={editHost}
                onChange={(e) => setEditHost(e.target.value)}
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 12 }}
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>端口</div>
              <InputNumber
                min={1}
                max={65535}
                style={{ width: '100%' }}
                value={editPort}
                onChange={(v) => setEditPort(v || 1080)}
              />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>用户名（可选）</div>
              <Input
                value={editUser}
                onChange={(e) => setEditUser(e.target.value)}
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                密码（留空则保持原密码不变）
              </div>
              <Input.Password
                value={editPass}
                onChange={(e) => setEditPass(e.target.value)}
                placeholder="留空不修改原密码"
              />
            </div>
          </div>

          <div>
            <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
              代理商提取 / 刷新 API 链接（可选 · 右键「一键换新 IP」时自动调用）
            </div>
            <Input
              value={editApiUrl}
              onChange={(e) => setEditApiUrl(e.target.value)}
              placeholder="https://api.example.com/getip?..."
              style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
            />
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--cd-bg-subtle)',
              border: '1px solid var(--cd-border)'
            }}
          >
            <div>
              <div style={{ fontSize: 12, fontWeight: 600 }}>🔒 设为专用 IP（不参与自动/随机分配）</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                开启后，其他账号点击「一键自动分配」绝不会抢占此 IP，只有手动指定时才会绑定
              </div>
            </div>
            <Switch checked={editManualOnly} onChange={setEditManualOnly} />
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--cd-bg-subtle)',
              border: '1px solid var(--cd-border)'
            }}
          >
            <div>
              <div style={{ fontSize: 12, fontWeight: 600 }}>启用该代理</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                停用后该代理不可被分配，已绑定的窗口在硬熔断开启时会自动拦截直连
              </div>
            </div>
            <Switch checked={editEnabled} onChange={setEditEnabled} />
          </div>
        </div>
      </Modal>
    </div>
  )
}
