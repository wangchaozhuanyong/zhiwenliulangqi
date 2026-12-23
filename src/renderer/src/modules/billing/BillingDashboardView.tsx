// Phase 4 双平台多币种财务对账大盘：支持全球 24 币种（含马币 RM/MYR）原币忠实记录 + 实时/自定义汇率折算统一 USD 汇总、分页检索、手工校准与双轨 CSV 导出
import { useMemo, useState } from 'react'
import { App as AntdApp, Input, InputNumber, Modal, Select } from 'antd'
import {
  SUPPORTED_CURRENCIES,
  convertToUsd,
  formatCurrencyAmount,
  normalizeAiStudioAmount,
  normalizeGcpBillingAmount,
  resolveAisCurrency,
  resolveGcpCurrency,
  type BillingSnapshot
} from '../../../../shared/modules'
import { WORKSPACE_VIEW_UNGROUPED, type StoredSession } from '../../../../shared/sessions'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'
import PaginationBar from '../components/PaginationBar'
import PageHeaderInfoButton from '../components/PageHeaderInfoButton'

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '未采集'
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export default function BillingDashboardView(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const sessions = useSessionsStore((s) => s.sessions)
  const workspaces = useSessionsStore((s) => s.workspaces)
  const selectSession = useSessionsStore((s) => s.selectSession)

  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const proxies = useCloudDockStore((s) => s.proxies)
  const billing = useCloudDockStore((s) => s.billing)
  const exchangeRates = useCloudDockStore((s) => s.exchangeRates)
  const collectorConfig = useCloudDockStore((s) => s.collectorConfig)
  const collectorState = useCloudDockStore((s) => s.collectorState)
  const manualUpsertBilling = useCloudDockStore((s) => s.manualUpsertBilling)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const readActivePageBilling = useCloudDockStore((s) => s.readActivePageBilling)
  const exportBillingCsv = useCloudDockStore((s) => s.exportBillingCsv)
  const refreshExchangeRates = useCloudDockStore((s) => s.refreshExchangeRates)
  const updateExchangeRates = useCloudDockStore((s) => s.updateExchangeRates)
  const updateCollectorConfig = useCloudDockStore((s) => s.updateCollectorConfig)
  const startCollectorNow = useCloudDockStore((s) => s.startCollectorNow)
  const stopCollector = useCloudDockStore((s) => s.stopCollector)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)

  const [search, setSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [currencyFilter, setCurrencyFilter] = useState<string>('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [exporting, setExporting] = useState(false)
  const [startingCollect, setStartingCollect] = useState(false)
  const [dismissedFinishTs, setDismissedFinishTs] = useState<number | null>(null)
  const [readingIds, setReadingIds] = useState<Record<string, boolean>>({})

  // 手工校准弹窗（支持 GCP 与 AI Studio 独立选币种）
  const [editTarget, setEditTarget] = useState<StoredSession | null>(null)
  const [gcpCurrencyInput, setGcpCurrencyInput] = useState('USD')
  const [aisCurrencyInput, setAisCurrencyInput] = useState('USD')
  const [gcpRawInput, setGcpRawInput] = useState<number | null>(null)
  const [gcpTrialInput, setGcpTrialInput] = useState<number | null>(null)
  const [gcpTrialDaysInput, setGcpTrialDaysInput] = useState<number | null>(null)
  const [aisRawInput, setAisRawInput] = useState<number | null>(null)
  const [bankCardInput, setBankCardInput] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)

  // 汇率管理弹窗
  const [ratesModalOpen, setRatesModalOpen] = useState(false)
  const [ratesDraft, setRatesDraft] = useState<Record<string, number>>({})
  const [refreshingRates, setRefreshingRates] = useState(false)
  const [savingRates, setSavingRates] = useState(false)

  const rates = exchangeRates.rates
  const wsNameMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces])
  const proxyById = useMemo(() => new Map(proxies.map((p) => [p.id, p])), [proxies])

  const currencyOptions = useMemo(
    () => SUPPORTED_CURRENCIES.map((c) => ({ value: c.code, label: c.label })),
    []
  )

  // 顶部 4 项总计 KPI：全部先按各自币种实时汇率折算为 USD 再汇总，杜绝多币种 1:1 裸加虚高
  const stats = useMemo(() => {
    let totalCreditUsd = 0
    let totalDebtUsd = 0
    let totalTrialUsd = 0
    let warnAccounts = 0
    let trialAccounts = 0
    const usedCurrencies = new Set<string>()

    for (const s of sessions) {
      const b: BillingSnapshot | undefined = billing[s.id]
      const meta = accountMeta[s.id]
      const px = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined

      const gCur = resolveGcpCurrency(b)
      const aCur = resolveAisCurrency(b)
      const gBal = b?.gcpBalance ?? null
      const aBal = b?.aisBalance ?? null

      if (gBal !== null) {
        usedCurrencies.add(gCur)
        const gUsd = convertToUsd(gBal, gCur, rates)
        if (gUsd > 0) totalCreditUsd += gUsd
        else if (gUsd < 0) totalDebtUsd += Math.abs(gUsd)
      }
      if (aBal !== null) {
        usedCurrencies.add(aCur)
        const aUsd = convertToUsd(aBal, aCur, rates)
        if (aUsd > 0) totalCreditUsd += aUsd
        else if (aUsd < 0) totalDebtUsd += Math.abs(aUsd)
      }
      if (b?.gcpTrialRemaining && b.gcpTrialRemaining > 0) {
        usedCurrencies.add(gCur)
        totalTrialUsd += convertToUsd(b.gcpTrialRemaining, gCur, rates)
        trialAccounts += 1
      }

      const hasDebt = (gBal !== null && gBal < 0) || (aBal !== null && aBal < 0)
      const hasIssue =
        meta?.accountStatus === 'need_login' ||
        meta?.accountStatus === 'suspended' ||
        Boolean(b?.lastError) ||
        Boolean(px && (!px.enabled || px.status === 'offline'))
      if (hasDebt || hasIssue) warnAccounts += 1
    }

    return {
      totalCreditUsd,
      totalDebtUsd,
      totalTrialUsd,
      warnAccounts,
      trialAccounts,
      currencyCount: usedCurrencies.size
    }
  }, [sessions, billing, accountMeta, proxyById, rates])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return sessions.filter((s) => {
      if (groupFilter !== 'all') {
        if (groupFilter === 'ungrouped' && s.workspaceId !== null) return false
        if (groupFilter !== 'ungrouped' && s.workspaceId !== groupFilter) return false
      }
      const b = billing[s.id]
      const meta = accountMeta[s.id]
      const gCur = resolveGcpCurrency(b)
      const aCur = resolveAisCurrency(b)

      if (currencyFilter !== 'all') {
        const hasMatch =
          (b?.gcpBalance !== null && b?.gcpBalance !== undefined && gCur === currencyFilter) ||
          (b?.gcpTrialRemaining !== null && b?.gcpTrialRemaining !== undefined && gCur === currencyFilter) ||
          (b?.aisBalance !== null && b?.aisBalance !== undefined && aCur === currencyFilter)
        if (!hasMatch) return false
      }

      const gBal = b?.gcpBalance ?? null
      const aBal = b?.aisBalance ?? null
      const hasDebt = (gBal !== null && gBal < 0) || (aBal !== null && aBal < 0)
      const totalAvailUsd =
        convertToUsd(gBal ?? 0, gCur, rates) +
        convertToUsd(aBal ?? 0, aCur, rates) +
        convertToUsd(b?.gcpTrialRemaining ?? 0, gCur, rates)
      const hasAnyData = gBal !== null || aBal !== null || (b?.gcpTrialRemaining ?? null) !== null
      const hasIssue =
        meta?.accountStatus === 'need_login' ||
        meta?.accountStatus === 'suspended' ||
        Boolean(b?.lastError)

      if (statusFilter === 'debt' && !hasDebt) return false
      if (statusFilter === 'low' && !(hasAnyData && totalAvailUsd < 50)) return false
      if (statusFilter === 'issue' && !hasIssue) return false
      if (statusFilter === 'uncollected' && hasAnyData) return false

      if (q) {
        const hay = `${s.name} ${meta?.email ?? ''} ${meta?.bankCard ?? ''} ${s.note} ${gCur} ${aCur} ${wsNameMap.get(s.workspaceId ?? '') ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [sessions, groupFilter, statusFilter, currencyFilter, billing, accountMeta, search, wsNameMap, rates])

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const safePage = Math.min(page, totalPages)

  const filterResetKey = `${search}\0${groupFilter}\0${statusFilter}\0${currencyFilter}\0${pageSize}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterResetKey)
  if (prevFilterKey !== filterResetKey) {
    setPrevFilterKey(filterResetKey)
    setPage(1)
  }

  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, safePage, pageSize])

  const openEditModal = (s: StoredSession): void => {
    const b = billing[s.id]
    const meta = accountMeta[s.id]
    setEditTarget(s)
    setGcpCurrencyInput(resolveGcpCurrency(b))
    setAisCurrencyInput(resolveAisCurrency(b))
    setGcpRawInput(b?.gcpRawAmount ?? null)
    setGcpTrialInput(b?.gcpTrialRemaining ?? null)
    setGcpTrialDaysInput(b?.gcpTrialDaysLeft ?? null)
    setAisRawInput(b?.aisRawAmount ?? null)
    setBankCardInput(meta?.bankCard ?? '')
  }

  const handleSaveEdit = async (): Promise<void> => {
    if (!editTarget) return
    setSavingEdit(true)
    try {
      await manualUpsertBilling({
        sessionId: editTarget.id,
        gcpCurrency: gcpCurrencyInput,
        aisCurrency: aisCurrencyInput,
        gcpRawAmount: gcpRawInput,
        gcpTrialRemaining: gcpTrialInput,
        gcpTrialDaysLeft: gcpTrialDaysInput,
        aisRawAmount: aisRawInput
      })
      const currentCard = accountMeta[editTarget.id]?.bankCard ?? ''
      if (bankCardInput.trim() !== currentCard) {
        await updateAccountMeta({ sessionId: editTarget.id, bankCard: bankCardInput.trim() })
      }
      message.success(`已更新「${editTarget.name}」账单与绑定银行卡并自动折算 USD`)
      setEditTarget(null)
    } finally {
      setSavingEdit(false)
    }
  }

  const openRatesModal = (): void => {
    setRatesDraft({ ...exchangeRates.rates })
    setRatesModalOpen(true)
  }

  const handleRefreshRatesOnline = async (): Promise<void> => {
    setRefreshingRates(true)
    try {
      const res = await refreshExchangeRates()
      if (res.ok) {
        setRatesDraft({ ...res.snapshot.rates })
        message.success(
          `已同步最新在线参考汇率（$1 ≈ RM ${(res.snapshot.rates.MYR ?? 4.45).toFixed(2)} / CN¥ ${(res.snapshot.rates.CNY ?? 7.25).toFixed(2)}）`
        )
      } else {
        message.warning(res.error || '在线拉取汇率失败，已保留本地参考汇率')
      }
    } finally {
      setRefreshingRates(false)
    }
  }

  const handleSaveRates = async (): Promise<void> => {
    setSavingRates(true)
    try {
      await updateExchangeRates(ratesDraft)
      message.success('自定义汇率已保存，大盘总计与低余额预警已实时重算')
      setRatesModalOpen(false)
    } finally {
      setSavingRates(false)
    }
  }

  const handleExportCsv = async (): Promise<void> => {
    setExporting(true)
    try {
      const res = await exportBillingCsv()
      if (res.canceled) return
      if (res.ok) {
        message.success(`已导出 ${res.rowCount} 条多币种对账单至 ${res.filePath}`)
      } else {
        message.error(res.error || '导出 CSV 失败')
      }
    } finally {
      setExporting(false)
    }
  }

  const handleReadOneRow = async (s: StoredSession): Promise<void> => {
    setReadingIds((prev) => ({ ...prev, [s.id]: true }))
    const msgKey = `dash-read-${s.id}`
    message.loading({
      key: msgKey,
      content: `正在后台自动读取「${s.name}」GCP 结算、赠金与 AI Studio 账单…`,
      duration: 0
    })
    try {
      const res = await readActivePageBilling(s.id)
      if (!res.ok) {
        message.warning({ key: msgKey, content: res.error || '未读取到有效账单', duration: 6 })
      } else {
        message.success({
          key: msgKey,
          content: res.summaryText || `「${s.name}」账单已更新`,
          duration: 6
        })
      }
    } catch (error) {
      message.error({
        key: msgKey,
        content: `「${s.name}」读取失败：${error instanceof Error ? error.message : String(error)}`,
        duration: 6
      })
    } finally {
      setReadingIds((prev) => {
        const next = { ...prev }
        delete next[s.id]
        return next
      })
    }
  }

  const activeSessionIdSet = useMemo(
    () => new Set(collectorState.activeSessionIds ?? []),
    [collectorState.activeSessionIds]
  )
  const activeAccountNameSet = useMemo(
    () => new Set(collectorState.activeAccountNames),
    [collectorState.activeAccountNames]
  )
  const flaggedBySessionId = useMemo(
    () => new Map(collectorState.flaggedAccounts.map((item) => [item.sessionId, item])),
    [collectorState.flaggedAccounts]
  )

  const configuredWorkspaceIds = useMemo(
    () => collectorConfig.targetWorkspaceIds ?? [],
    [collectorConfig.targetWorkspaceIds]
  )
  const scopedDefaultSessions = useMemo(() => {
    if (configuredWorkspaceIds.length === 0) return sessions
    const idSet = new Set(configuredWorkspaceIds)
    return sessions.filter((s) =>
      s.workspaceId === null ? idSet.has(WORKSPACE_VIEW_UNGROUPED) : idSet.has(s.workspaceId)
    )
  }, [sessions, configuredWorkspaceIds])

  const isFilteredSubset =
    filtered.length < sessions.length &&
    (search.trim().length > 0 ||
      groupFilter !== 'all' ||
      statusFilter !== 'all' ||
      currencyFilter !== 'all')

  const defaultCollectTargets = isFilteredSubset ? filtered : scopedDefaultSessions

  const handleStartCollectInPlace = async (): Promise<void> => {
    if (sessions.length === 0) {
      message.warning('当前还没有谷歌账号窗口，请先在工作台导入或创建账号')
      return
    }
    if (!collectorConfig.collectGcpVt && !collectorConfig.collectAiStudio) {
      message.warning('尚未勾选任何采集平台（GCP / AI Studio），请先点「定时策略」开启采集平台')
      return
    }
    const targetList = defaultCollectTargets
    if (targetList.length === 0) {
      message.warning(
        isFilteredSubset
          ? '当前筛选条件下没有可采集的账号'
          : '「定时策略」配置的采集目标分组下没有账号，请检查分组范围'
      )
      return
    }
    setStartingCollect(true)
    setDismissedFinishTs(null)
    try {
      await startCollectorNow(
        isFilteredSubset ? { sessionIds: targetList.map((s) => s.id) } : undefined
      )
      message.info(
        isFilteredSubset
          ? `已在本页启动采集当前筛选的 ${targetList.length} 个账号，表格和汇总将实时刷新`
          : configuredWorkspaceIds.length > 0
            ? `已按「定时策略」分组范围启动采集 ${targetList.length}/${sessions.length} 个账号（自动跳过其余 ${sessions.length - targetList.length} 个）`
            : `已在本页启动一键采集全部 ${targetList.length} 个账号，表格和汇总将实时刷新`
      )
    } finally {
      setStartingCollect(false)
    }
  }

  const handleStopCollectInPlace = async (): Promise<void> => {
    await stopCollector()
    message.info('已中止本轮采集队列')
  }

  const collectPct =
    collectorState.totalCount > 0
      ? Math.min(100, Math.round((collectorState.processedCount / collectorState.totalCount) * 100))
      : 0
  const showCollectBanner =
    collectorState.running ||
    (collectorState.totalCount > 0 &&
      collectorState.finishedAt !== null &&
      collectorState.finishedAt !== dismissedFinishTs)
  const latestCollectLog =
    collectorState.recentLogs.length > 0
      ? collectorState.recentLogs[collectorState.recentLogs.length - 1]
      : null

  const previewGcp =
    gcpRawInput !== null && Number.isFinite(gcpRawInput)
      ? normalizeGcpBillingAmount(gcpRawInput)
      : null
  const previewAis =
    aisRawInput !== null && Number.isFinite(aisRawInput)
      ? normalizeAiStudioAmount(aisRawInput)
      : null

  const myrRate = rates.MYR ?? 4.45

  return (
    <div className="cd-page">
      <div className="cd-page-head">
        <h2>
          <span>双平台财务对账大盘</span>
          <span className="cd-badge cd-badge-green">24 币种双轨 · 统一折算 USD</span>
          <PageHeaderInfoButton
            title="财务对账大盘说明"
            description="明细忠实保留原币种（含马币 RM/MYR、新币、港币、日元等），顶部总计、净额与预警按汇率统一折算为美元 (USD)"
          />
        </h2>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 30 }}
            onClick={openRatesModal}
            title="查看、在线刷新或手动微调各币种兑换美元汇率"
          >
            💱 汇率设置 ($1 ≈ RM {myrRate.toFixed(2)})
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 30 }}
            disabled={exporting}
            onClick={() => void handleExportCsv()}
          >
            {exporting ? '导出中...' : '导出 CSV 对账单'}
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{
              height: 30,
              borderColor: collectorConfig.fastPaymentOnly ? 'rgba(26, 115, 232, 0.45)' : undefined,
              color: collectorConfig.fastPaymentOnly ? 'var(--cd-brand)' : undefined
            }}
            disabled={collectorState.running}
            onClick={() =>
              void updateCollectorConfig({ fastPaymentOnly: !collectorConfig.fastPaymentOnly })
            }
            title={
              collectorConfig.fastPaymentOnly
                ? '当前为「极速 1 页模式」：利用缓存结算 ID 仅开 /payment 1 页读 GCP+内嵌 AI Studio 余额（点击切换为完整采集）'
                : '当前为「完整模式」：每号依次采集付款页 + 赠金页 + AI Studio（点击切换为极速 1 页模式）'
            }
          >
            {collectorConfig.fastPaymentOnly ? '⚡ 极速1页' : '📋 完整模式'}
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 30 }}
            onClick={() => setActiveView('scheduler')}
            title="前往配置自动定时周期、采集目标分组、并发数与 Telegram 欠费通知"
          >
            ⚙ 定时策略{collectorConfig.enabled ? '（已开）' : ''}
          </button>
          {collectorState.running ? (
            <button
              type="button"
              className="cd-btn"
              style={{
                height: 30,
                padding: '0 12px',
                background: 'var(--cd-red-soft)',
                borderColor: 'var(--cd-red)',
                color: 'var(--cd-red)',
                fontWeight: 600
              }}
              onClick={() => void handleStopCollectInPlace()}
            >
              ⏹ 中止采集 ({collectorState.processedCount}/{collectorState.totalCount})
            </button>
          ) : (
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 30, padding: '0 12px' }}
              disabled={startingCollect || defaultCollectTargets.length === 0}
              title={
                isFilteredSubset
                  ? '停留在当前财务大盘直接采集当前筛选命中的账号'
                  : configuredWorkspaceIds.length > 0
                    ? `已按「定时策略」锁定仅采指定分组的 ${defaultCollectTargets.length}/${sessions.length} 个账号（若要采集其他分组，可在下方筛选分组后点此按钮）`
                    : '停留在当前财务大盘直接执行批量采集，实时看着每一行余额与顶部总额刷新'
              }
              onClick={() => void handleStartCollectInPlace()}
            >
              {startingCollect
                ? '启动中…'
                : isFilteredSubset
                  ? `▶ 采集当前筛选 (${filtered.length})`
                  : configuredWorkspaceIds.length > 0
                    ? `▶ 按分组采集 (${defaultCollectTargets.length}/${sessions.length})`
                    : `▶ 一键采集全部 (${sessions.length})`}
            </button>
          )}
        </div>
      </div>

      {/* 财务口径与多币种说明 */}
      <div
        className="cd-card"
        style={{
          padding: '10px 14px',
          background: 'var(--cd-brand-soft)',
          borderColor: 'rgba(26, 115, 232, 0.24)',
          fontSize: 12
        }}
      >
        <strong>双平台多币种换算规则：</strong>
        谷歌云（GCP / VT）原值 <span className="cd-badge cd-badge-green">负数 = 余款</span> /{' '}
        <span className="cd-badge" style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}>
          正数 = 欠款
        </span>
        ；AI Studio 原值 <span className="cd-badge cd-badge-green">正数 = 余款</span> /{' '}
        <span className="cd-badge" style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}>
          负数 = 欠款
        </span>
        。GCP 与 AI Studio 独立记录币种（例如同号内 GCP 用马币 RM、AI Studio 用美金 $），大盘汇总自动按汇率折算为 USD。
      </div>

      {/* 4 KPI Cards (Unified USD) */}
      <div className="cd-kpi-grid">
        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>双平台折算总可用余额 (USD)</span>
            <span className="cd-badge cd-badge-green">正数 = 还有钱</span>
          </div>
          <div className="cd-kpi-val cd-mono" style={{ color: 'var(--cd-green)' }}>
            {formatCurrencyAmount(stats.totalCreditUsd, 'USD')}
          </div>
          <div className="cd-kpi-sub">
            跨 {Math.max(1, stats.currencyCount)} 种币种实时折算美元汇总
          </div>
        </div>

        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>双平台总欠款预警 (USD)</span>
            <span
              className="cd-badge"
              style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}
            >
              需及时结清
            </span>
          </div>
          <div className="cd-kpi-val cd-mono" style={{ color: 'var(--cd-red)' }}>
            -{formatCurrencyAmount(stats.totalDebtUsd, 'USD')}
          </div>
          <div className="cd-kpi-sub">合并多币种 GCP 正数欠款 + AI Studio 负数欠款</div>
        </div>

        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>赠金池折算总剩余 (USD)</span>
            <span className="cd-badge cd-badge-blue">Free Trial</span>
          </div>
          <div className="cd-kpi-val cd-mono" style={{ color: 'var(--cd-brand)' }}>
            {formatCurrencyAmount(stats.totalTrialUsd, 'USD')}
          </div>
          <div className="cd-kpi-sub">跨 {stats.trialAccounts} 个含赠金账号（含 RM 1,300 等非美元赠金）</div>
        </div>

        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>欠款 / 异常需关注账号</span>
            <span className="cd-badge cd-badge-amber">核查</span>
          </div>
          <div className="cd-kpi-val cd-num" style={{ color: 'var(--cd-amber)' }}>
            {stats.warnAccounts}{' '}
            <span style={{ fontSize: 13, color: 'var(--cd-text-muted)', fontWeight: 500 }}>
              / {sessions.length}
            </span>
          </div>
          <div className="cd-kpi-sub">含欠款、掉登录、结算停用或代理离线</div>
        </div>
      </div>

      {/* 本页实时采集进度条（点击一键采集后直接停留在当前大盘盯着看） */}
      {showCollectBanner && (
        <div
          className="cd-card"
          style={{
            padding: '10px 14px',
            borderColor: collectorState.running
              ? 'rgba(26, 115, 232, 0.45)'
              : 'rgba(16, 185, 129, 0.35)',
            background: collectorState.running ? 'var(--cd-brand-soft)' : 'var(--cd-green-soft)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
              <span
                className={`cd-badge ${collectorState.running ? 'cd-badge-blue' : 'cd-badge-green'}`}
              >
                {collectorState.running ? '● 正在本页实时采集' : '✓ 本轮采集完成'}
              </span>
              <span className="cd-mono" style={{ fontWeight: 700 }}>
                {collectorState.processedCount} / {collectorState.totalCount} ({collectPct}%)
              </span>
              <span style={{ color: 'var(--cd-green)', fontWeight: 600 }}>
                成功 {collectorState.okCount}
              </span>
              {collectorState.needLoginCount > 0 && (
                <span style={{ color: 'var(--cd-amber)', fontWeight: 600 }}>
                  · 待人工 {collectorState.needLoginCount}
                </span>
              )}
              {collectorState.skippedProxyCount > 0 && (
                <span style={{ color: 'var(--cd-red)', fontWeight: 600 }}>
                  · 熔断跳过 {collectorState.skippedProxyCount}
                </span>
              )}
              {collectorState.failedCount > 0 && (
                <span style={{ color: 'var(--cd-text-muted)' }}>
                  · 未读到 {collectorState.failedCount}
                </span>
              )}
              {collectorState.running && collectorState.activeAccountNames.length > 0 && (
                <span className="cd-mono" style={{ color: 'var(--cd-brand)', fontWeight: 600 }}>
                  · 正在读取：{collectorState.activeAccountNames.join('、')}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 8px' }}
                onClick={() => setActiveView('scheduler')}
              >
                查看完整日志
              </button>
              {collectorState.running ? (
                <button
                  type="button"
                  className="cd-btn"
                  style={{
                    height: 24,
                    fontSize: 11,
                    padding: '0 8px',
                    background: 'var(--cd-red-soft)',
                    borderColor: 'var(--cd-red)',
                    color: 'var(--cd-red)'
                  }}
                  onClick={() => void handleStopCollectInPlace()}
                >
                  ⏹ 中止
                </button>
              ) : (
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 24, fontSize: 11, padding: '0 8px' }}
                  onClick={() => setDismissedFinishTs(collectorState.finishedAt)}
                >
                  收起
                </button>
              )}
            </div>
          </div>

          <div
            style={{
              height: 5,
              borderRadius: 999,
              background: 'rgba(128, 128, 128, 0.22)',
              overflow: 'hidden'
            }}
          >
            <div
              style={{
                width: `${collectPct}%`,
                height: '100%',
                borderRadius: 999,
                background: collectorState.running ? 'var(--cd-brand)' : 'var(--cd-green)',
                transition: 'width 0.35s ease'
              }}
            />
          </div>

          {latestCollectLog && (
            <div
              className="cd-mono"
              style={{
                fontSize: 11.5,
                color: 'var(--cd-text-sec)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis'
              }}
              title={latestCollectLog.text}
            >
              最新进度：{latestCollectLog.text}
            </div>
          )}
        </div>
      )}

      {/* Billing Table with Pagination */}
      <div className="cd-table-card">
        <div className="cd-table-toolbar">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              className="cd-input"
              style={{ width: 220 }}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索账号名、邮箱、银行卡、币种或分组..."
            />
            <select
              className="cd-select"
              style={{ width: 130 }}
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
            >
              <option value="all">全部分组</option>
              <option value="ungrouped">未分组</option>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <select
              className="cd-select"
              style={{ width: 145 }}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">全部财务状态</option>
              <option value="debt">仅看欠款账号</option>
              <option value="low">折算可用低于 $50</option>
              <option value="issue">异常 / 需人工处理</option>
              <option value="uncollected">尚未采集</option>
            </select>
            <select
              className="cd-select"
              style={{ width: 130 }}
              value={currencyFilter}
              onChange={(e) => setCurrencyFilter(e.target.value)}
            >
              <option value="all">全部币种</option>
              {SUPPORTED_CURRENCIES.slice(0, 15).map((c) => (
                <option key={c.code} value={c.code}>
                  {c.code} ({c.symbol.trim()})
                </option>
              ))}
            </select>
          </div>
          <span style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
            筛选命中 {filtered.length} / {sessions.length} 个账号
          </span>
        </div>

        <div className="cd-table-wrap">
          <table className="cd-table">
            <thead>
              <tr>
                <th>谷歌账号 / 分组</th>
                <th>绑定银行卡</th>
                <th>GCP 原始显示</th>
                <th>GCP 原币余额 (≈USD)</th>
                <th>赠金剩余 (原币)</th>
                <th>AI Studio 原始显示</th>
                <th>AI Studio 余额 (≈USD)</th>
                <th>综合净额 (USD)</th>
                <th>更新时间 / 操作</th>
              </tr>
            </thead>
            <tbody>
              {pagedRows.length === 0 ? (
                <tr>
                  <td colSpan={9} style={{ textAlign: 'center', padding: 32, color: 'var(--cd-text-faint)' }}>
                    没有匹配的账号账单记录
                  </td>
                </tr>
              ) : (
                pagedRows.map((s) => {
                  const meta = accountMeta[s.id]
                  const b = billing[s.id]
                  const gCur = resolveGcpCurrency(b)
                  const aCur = resolveAisCurrency(b)
                  const gBal = b?.gcpBalance ?? null
                  const aBal = b?.aisBalance ?? null
                  const gUsd = gBal !== null ? convertToUsd(gBal, gCur, rates) : null
                  const aUsd = aBal !== null ? convertToUsd(aBal, aCur, rates) : null
                  const hasNet = gUsd !== null || aUsd !== null
                  const netUsd = (gUsd ?? 0) + (aUsd ?? 0)
                  const trialUsd =
                    b?.gcpTrialRemaining !== null && b?.gcpTrialRemaining !== undefined
                      ? convertToUsd(b.gcpTrialRemaining, gCur, rates)
                      : null
                  const latestTs = Math.max(b?.gcpCollectedAt ?? 0, b?.aisCollectedAt ?? 0)
                  const isBatchActive =
                    collectorState.running &&
                    (activeSessionIdSet.size > 0
                      ? activeSessionIdSet.has(s.id)
                      : activeAccountNameSet.has(s.name))
                  const isRowReading = Boolean(readingIds[s.id]) || isBatchActive
                  const flaggedItem = flaggedBySessionId.get(s.id)

                  return (
                    <tr
                      key={s.id}
                      style={
                        isRowReading
                          ? {
                              background: 'var(--cd-brand-soft)',
                              boxShadow: 'inset 3px 0 0 var(--cd-brand)'
                            }
                          : undefined
                      }
                    >
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600 }}>{s.name}</span>
                          {isRowReading && (
                            <span
                              className="cd-badge cd-badge-blue"
                              style={{ fontSize: 10, padding: '1px 6px' }}
                            >
                              ● 采集中…
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }} className="cd-mono">
                          {s.note || meta?.email || '未填备注/邮箱'} ·{' '}
                          {s.workspaceId ? (wsNameMap.get(s.workspaceId) ?? '未分组') : '未分组'}
                        </div>
                        {b?.lastError ? (
                          <div style={{ fontSize: 10.5, color: 'var(--cd-amber)', marginTop: 2 }}>
                            ⚠ {b.lastError}
                          </div>
                        ) : flaggedItem && flaggedItem.ts >= latestTs ? (
                          <div
                            style={{
                              fontSize: 10.5,
                              color:
                                flaggedItem.reason === 'proxy_offline' || flaggedItem.reason === 'suspended'
                                  ? 'var(--cd-red)'
                                  : 'var(--cd-amber)',
                              marginTop: 2
                            }}
                          >
                            ⚠ {flaggedItem.detail}
                          </div>
                        ) : null}
                      </td>

                      <td className="cd-mono">
                        {meta?.bankCard ? (
                          <span
                            className="cd-mini-tag card cd-mono"
                            style={{ fontSize: 11, padding: '2px 7px', maxWidth: 180 }}
                            title={`绑定银行卡：${meta.bankCard}（点击修改）`}
                            onClick={() => openEditModal(s)}
                          >
                            💳 {meta.bankCard}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="cd-btn"
                            style={{ height: 22, fontSize: 10.5, padding: '0 7px', color: 'var(--cd-text-faint)' }}
                            onClick={() => openEditModal(s)}
                          >
                            + 填卡号
                          </button>
                        )}
                      </td>

                      <td className="cd-mono" style={{ color: 'var(--cd-text-sec)' }}>
                        <div>{b?.gcpRawText ?? '—'}</div>
                        {b?.gcpRawText && gCur !== 'USD' && (
                          <div style={{ fontSize: 10.5, color: 'var(--cd-text-faint)', marginTop: 2 }}>
                            {gCur}
                          </div>
                        )}
                      </td>

                      <td className="cd-mono">
                        {gBal === null ? (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        ) : (
                          <div>
                            {gBal < 0 ? (
                              <span
                                className="cd-badge"
                                style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}
                              >
                                欠 {formatCurrencyAmount(Math.abs(gBal), gCur)}
                              </span>
                            ) : (
                              <span className="cd-badge cd-badge-green">
                                余 {formatCurrencyAmount(gBal, gCur)}
                              </span>
                            )}
                            {gCur !== 'USD' && gUsd !== null && (
                              <div style={{ fontSize: 10.5, color: 'var(--cd-text-muted)', marginTop: 3 }}>
                                ≈ {formatCurrencyAmount(gUsd, 'USD', { signed: true })}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="cd-mono">
                        {b?.gcpTrialRemaining !== null && b?.gcpTrialRemaining !== undefined ? (
                          <div>
                            <span
                              className={`cd-badge ${(trialUsd ?? 0) < 30 ? 'cd-badge-amber' : 'cd-badge-blue'}`}
                            >
                              {formatCurrencyAmount(b.gcpTrialRemaining, gCur)}
                              {b.gcpTrialDaysLeft !== null ? ` (${b.gcpTrialDaysLeft}天)` : ''}
                            </span>
                            {gCur !== 'USD' && trialUsd !== null && (
                              <div style={{ fontSize: 10.5, color: 'var(--cd-text-muted)', marginTop: 3 }}>
                                ≈ {formatCurrencyAmount(trialUsd, 'USD')}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        )}
                      </td>

                      <td className="cd-mono">
                        {meta?.bankCard ? (
                          <span
                            className="cd-mini-tag card cd-mono"
                            style={{ fontSize: 11, padding: '2px 7px', maxWidth: 180 }}
                            title={`绑定银行卡：${meta.bankCard}（点击修改）`}
                            onClick={() => openEditModal(s)}
                          >
                            💳 {meta.bankCard}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="cd-btn"
                            style={{ height: 22, fontSize: 10.5, padding: '0 7px', color: 'var(--cd-text-faint)' }}
                            onClick={() => openEditModal(s)}
                          >
                            + 填卡号
                          </button>
                        )}
                      </td>

                      <td className="cd-mono" style={{ color: 'var(--cd-text-sec)' }}>
                        <div>{b?.aisRawText ?? '—'}</div>
                        {b?.aisRawText && aCur !== 'USD' && (
                          <div style={{ fontSize: 10.5, color: 'var(--cd-text-faint)', marginTop: 2 }}>
                            {aCur}
                          </div>
                        )}
                      </td>

                      <td className="cd-mono">
                        {aBal === null ? (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        ) : (
                          <div>
                            {aBal < 0 ? (
                              <span
                                className="cd-badge"
                                style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}
                              >
                                欠 {formatCurrencyAmount(Math.abs(aBal), aCur)}
                              </span>
                            ) : (
                              <span className="cd-badge cd-badge-ais">
                                余 {formatCurrencyAmount(aBal, aCur)}
                              </span>
                            )}
                            {aCur !== 'USD' && aUsd !== null && (
                              <div style={{ fontSize: 10.5, color: 'var(--cd-text-muted)', marginTop: 3 }}>
                                ≈ {formatCurrencyAmount(aUsd, 'USD', { signed: true })}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      <td
                        className="cd-mono"
                        style={{
                          fontWeight: 700,
                          color: !hasNet
                            ? 'var(--cd-text-faint)'
                            : netUsd < 0
                              ? 'var(--cd-red)'
                              : 'var(--cd-green)'
                        }}
                      >
                        {hasNet ? formatCurrencyAmount(netUsd, 'USD', { signed: true }) : '—'}
                      </td>

                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>
                            {fmtTime(latestTs)}
                          </span>
                          <button
                            type="button"
                            className="cd-btn cd-btn-soft"
                            disabled={isRowReading}
                            title="无需打开窗口，直接后台自动读取该号 GCP 余额、赠金与 AI Studio 余额"
                            onClick={() => void handleReadOneRow(s)}
                          >
                            {isRowReading ? '采集中…' : '⚡ 读账单'}
                          </button>
                          <button type="button" className="cd-btn" onClick={() => openEditModal(s)}>
                            校准
                          </button>
                          <button
                            type="button"
                            className="cd-btn"
                            onClick={() => {
                              void selectSession(s.id)
                              setActiveView('workbench')
                            }}
                          >
                            打开窗口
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

        <PaginationBar
          total={filtered.length}
          page={safePage}
          pageSize={pageSize}
          pageSizeOptions={[20, 50, 100, 200]}
          unitLabel="个账号"
          alwaysShow={filtered.length > 0}
          onPageChange={setPage}
          onPageSizeChange={(sz) => {
            setPageSize(sz)
            setPage(1)
          }}
        />
      </div>

      {/* 手工录入 / 校准双平台多币种账单弹窗 */}
      <Modal
        open={editTarget !== null}
        title={editTarget ? `手工校准双平台账单：${editTarget.name}` : '校准账单'}
        confirmLoading={savingEdit}
        onOk={() => void handleSaveEdit()}
        onCancel={() => setEditTarget(null)}
        okText="保存并按汇率折算"
        cancelText="取消"
        width={560}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="cd-card" style={{ padding: 12 }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>
              绑定银行卡（原样显示不脱敏，用于大盘核对与 Telegram 通知）
            </div>
            <Input
              maxLength={64}
              value={bankCardInput}
              className="cd-mono"
              placeholder="可填全卡号 / ******6352 / 尾号 6352 / 招商Visa 6352"
              onChange={(e) => setBankCardInput(e.target.value)}
            />
          </div>

          <div className="cd-card" style={{ padding: 12 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 8
              }}
            >
              <div style={{ fontWeight: 700 }}>
                谷歌云 (GCP / VT) — 原值负数=余款，原值正数=欠款
              </div>
              <Select
                size="small"
                showSearch
                optionFilterProp="label"
                style={{ width: 210 }}
                value={gcpCurrencyInput}
                onChange={setGcpCurrencyInput}
                options={currencyOptions}
              />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
              <div>
                <div style={{ fontSize: 11, color: 'var(--cd-text-muted)', marginBottom: 4 }}>
                  页面原始金额 ({gcpCurrencyInput})
                </div>
                <InputNumber
                  style={{ width: '100%' }}
                  placeholder={gcpCurrencyInput === 'MYR' ? '如 -1280.50' : '如 -285.40'}
                  value={gcpRawInput}
                  onChange={setGcpRawInput}
                />
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--cd-text-muted)', marginBottom: 4 }}>
                  赠金剩余 ({gcpCurrencyInput})
                </div>
                <InputNumber
                  style={{ width: '100%' }}
                  min={0}
                  placeholder={gcpCurrencyInput === 'MYR' ? '如 1300.00' : '如 185.00'}
                  value={gcpTrialInput}
                  onChange={setGcpTrialInput}
                />
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--cd-text-muted)', marginBottom: 4 }}>
                  赠金剩余天数
                </div>
                <InputNumber
                  style={{ width: '100%' }}
                  min={0}
                  max={365}
                  placeholder="如 68"
                  value={gcpTrialDaysInput}
                  onChange={setGcpTrialDaysInput}
                />
              </div>
            </div>
            {previewGcp && (
              <div style={{ marginTop: 8, fontSize: 11.5 }}>
                实时换算预览：
                <strong
                  style={{
                    color: previewGcp.normalizedBalance < 0 ? 'var(--cd-red)' : 'var(--cd-green)'
                  }}
                >
                  {previewGcp.normalizedBalance < 0
                    ? `欠款 ${formatCurrencyAmount(previewGcp.debtAmount, gcpCurrencyInput)}`
                    : `可用余额 ${formatCurrencyAmount(previewGcp.normalizedBalance, gcpCurrencyInput)}`}
                </strong>
                {gcpCurrencyInput !== 'USD' && (
                  <span style={{ color: 'var(--cd-text-muted)', marginLeft: 8 }}>
                    （折算 ≈ {formatCurrencyAmount(convertToUsd(previewGcp.normalizedBalance, gcpCurrencyInput, rates), 'USD', { signed: true })}）
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="cd-card" style={{ padding: 12 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 8
              }}
            >
              <div style={{ fontWeight: 700 }}>
                Google AI Studio — 原值正数=余款，原值负数=欠款
              </div>
              <Select
                size="small"
                showSearch
                optionFilterProp="label"
                style={{ width: 210 }}
                value={aisCurrencyInput}
                onChange={setAisCurrencyInput}
                options={currencyOptions}
              />
            </div>
            <InputNumber
              style={{ width: 220 }}
              placeholder="如 150.00 或 -12.30"
              value={aisRawInput}
              onChange={setAisRawInput}
            />
            {previewAis && (
              <div style={{ marginTop: 8, fontSize: 11.5 }}>
                实时换算预览：
                <strong
                  style={{
                    color: previewAis.normalizedBalance < 0 ? 'var(--cd-red)' : 'var(--cd-green)'
                  }}
                >
                  {previewAis.normalizedBalance < 0
                    ? `欠款 ${formatCurrencyAmount(previewAis.debtAmount, aisCurrencyInput)}`
                    : `可用余额 ${formatCurrencyAmount(previewAis.normalizedBalance, aisCurrencyInput)}`}
                </strong>
                {aisCurrencyInput !== 'USD' && (
                  <span style={{ color: 'var(--cd-text-muted)', marginLeft: 8 }}>
                    （折算 ≈ {formatCurrencyAmount(convertToUsd(previewAis.normalizedBalance, aisCurrencyInput, rates), 'USD', { signed: true })}）
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </Modal>

      {/* 多币种汇率管理弹窗（基准 1 USD） */}
      <Modal
        open={ratesModalOpen}
        title="多币种折算汇率管理（基准：1 USD 美元）"
        confirmLoading={savingRates}
        onOk={() => void handleSaveRates()}
        onCancel={() => setRatesModalOpen(false)}
        okText="保存自定义汇率"
        cancelText="关闭"
        width={620}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--cd-surface-subtle)',
              fontSize: 12
            }}
          >
            <div style={{ color: 'var(--cd-text-muted)' }}>
              当前来源：
              <strong>
                {exchangeRates.source === 'online'
                  ? '在线最新汇率'
                  : exchangeRates.source === 'manual'
                    ? '手动自定义'
                    : '内置基准参考汇率'}
              </strong>
              {exchangeRates.updatedAt && ` · 更新于 ${fmtTime(exchangeRates.updatedAt)}`}
            </div>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 28 }}
              disabled={refreshingRates}
              onClick={() => void handleRefreshRatesOnline()}
            >
              {refreshingRates ? '拉取中...' : '⚡ 一键拉取最新在线汇率'}
            </button>
          </div>

          <div style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
            下方数字表示 <strong>1 美元 (USD) 等于多少对应外币</strong>（例如马币填 <code>4.45</code>，表示 <code>RM 445 = $100</code>）。可按你的实际结汇成本随时微调：
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 8,
              maxHeight: 340,
              overflowY: 'auto',
              paddingRight: 4
            }}
          >
            {SUPPORTED_CURRENCIES.filter((c) => c.code !== 'USD').map((c) => (
              <div
                key={c.code}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '6px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--cd-border)'
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>{c.code}</div>
                  <div
                    style={{
                      fontSize: 10.5,
                      color: 'var(--cd-text-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {c.label.replace(`${c.code} `, '')}
                  </div>
                </div>
                <InputNumber
                  size="small"
                  min={0.0001}
                  max={10000000}
                  step={0.01}
                  style={{ width: 105 }}
                  value={ratesDraft[c.code] ?? c.defaultPerUsd}
                  onChange={(v) => {
                    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
                      setRatesDraft((prev) => ({ ...prev, [c.code]: v }))
                    }
                  }}
                />
              </div>
            ))}
          </div>
        </div>
      </Modal>
    </div>
  )
}
