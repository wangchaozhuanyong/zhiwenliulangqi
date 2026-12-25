// Phase 4 统一资产与余额数据表（严格单行一行一条数据 · 原地编辑邮箱/银行卡 · 表头排序 · 1卡1号防撞体检 · 筛选动态小计 · 批量补录与防科学计数法 CSV 导出）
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

type TableSortKey = 'default' | 'name' | 'gcp' | 'ais' | 'trial' | 'net' | 'updated'
type TableSortDir = 'asc' | 'desc'

interface ParsedBatchBackfillRow {
  lineNo: number
  key: string
  email: string
  bankCard: string
  matchedSession: StoredSession | null
  matchReason: string
}

const EMAIL_EXTRACT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '未采集'
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function normalizeCardKey(card: string | undefined): string {
  return (card ?? '').replace(/[\s-]+/g, '').toLowerCase()
}

function resolveRowEmail(sessionName: string, metaEmail?: string): { email: string; inferred: boolean } {
  const explicit = (metaEmail ?? '').trim()
  if (explicit) return { email: explicit, inferred: false }
  const m = sessionName.match(EMAIL_EXTRACT_RE)
  if (m) return { email: m[0], inferred: true }
  return { email: '', inferred: false }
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
  const launchExternalBrowser = useCloudDockStore((s) => s.launchExternalBrowser)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)

  const [search, setSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [currencyFilter, setCurrencyFilter] = useState<string>('all')
  const [sortKey, setSortKey] = useState<TableSortKey>('default')
  const [sortDir, setSortDir] = useState<TableSortDir>('desc')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [exporting, setExporting] = useState(false)
  const [startingCollect, setStartingCollect] = useState(false)
  const [dismissedFinishTs, setDismissedFinishTs] = useState<number | null>(null)
  const [readingIds, setReadingIds] = useState<Record<string, boolean>>({})

  // 智能功能 1：单元格原地秒改邮箱 / 银行卡
  const [inlineEdit, setInlineEdit] = useState<{
    sessionId: string
    field: 'email' | 'bankCard'
    value: string
  } | null>(null)
  const [savingInline, setSavingInline] = useState(false)

  // 手工校准弹窗（支持邮箱、银行卡、GCP 与 AI Studio 独立选币种）
  const [editTarget, setEditTarget] = useState<StoredSession | null>(null)
  const [emailInput, setEmailInput] = useState('')
  const [gcpCurrencyInput, setGcpCurrencyInput] = useState('USD')
  const [aisCurrencyInput, setAisCurrencyInput] = useState('USD')
  const [gcpRawInput, setGcpRawInput] = useState<number | null>(null)
  const [gcpTrialInput, setGcpTrialInput] = useState<number | null>(null)
  const [gcpTrialDaysInput, setGcpTrialDaysInput] = useState<number | null>(null)
  const [aisRawInput, setAisRawInput] = useState<number | null>(null)
  const [bankCardInput, setBankCardInput] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)

  // 智能功能 5：批量粘贴补录邮箱 / 银行卡弹窗
  const [backfillOpen, setBackfillOpen] = useState(false)
  const [backfillText, setBackfillText] = useState('')
  const [backfillSaving, setBackfillSaving] = useState(false)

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

  // 全库卡号占用统计（1 卡 1 号严格防撞检测）
  const cardUsageMap = useMemo(() => {
    const map = new Map<string, StoredSession[]>()
    for (const s of sessions) {
      const key = normalizeCardKey(accountMeta[s.id]?.bankCard)
      if (!key) continue
      const list = map.get(key)
      if (list) list.push(s)
      else map.set(key, [s])
    }
    return map
  }, [sessions, accountMeta])

  // 顶部 4 项总计 KPI：全部先按各自币种实时汇率折算为 USD 再汇总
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

  // 按当前分组计算的智能体检计数（缺邮箱 / 缺卡 / 撞卡 / 欠款 / 异常）
  const groupScopedSessions = useMemo(
    () =>
      sessions.filter((s) => {
        if (groupFilter === 'all') return true
        if (groupFilter === 'ungrouped') return s.workspaceId === null
        return s.workspaceId === groupFilter
      }),
    [sessions, groupFilter]
  )

  const healthCounts = useMemo(() => {
    let debt = 0
    let issue = 0
    let missingEmail = 0
    let missingCard = 0
    let dupCard = 0
    for (const s of groupScopedSessions) {
      const b = billing[s.id]
      const meta = accountMeta[s.id]
      const px = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
      const gBal = b?.gcpBalance ?? null
      const aBal = b?.aisBalance ?? null
      if ((gBal !== null && gBal < 0) || (aBal !== null && aBal < 0)) debt += 1
      if (
        meta?.accountStatus === 'need_login' ||
        meta?.accountStatus === 'suspended' ||
        Boolean(b?.lastError) ||
        Boolean(px && (!px.enabled || px.status === 'offline'))
      ) {
        issue += 1
      }
      const { email } = resolveRowEmail(s.name, meta?.email)
      if (!email) missingEmail += 1
      const cKey = normalizeCardKey(meta?.bankCard)
      if (!cKey) missingCard += 1
      else if ((cardUsageMap.get(cKey)?.length ?? 0) > 1) dupCard += 1
    }
    return { debt, issue, missingEmail, missingCard, dupCard }
  }, [groupScopedSessions, billing, accountMeta, proxyById, cardUsageMap])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const base = groupScopedSessions.filter((s) => {
      const b = billing[s.id]
      const meta = accountMeta[s.id]
      const px = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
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
        Boolean(b?.lastError) ||
        Boolean(px && (!px.enabled || px.status === 'offline'))
      const { email } = resolveRowEmail(s.name, meta?.email)
      const cKey = normalizeCardKey(meta?.bankCard)
      const isDupCard = Boolean(cKey && (cardUsageMap.get(cKey)?.length ?? 0) > 1)

      if (statusFilter === 'debt' && !hasDebt) return false
      if (statusFilter === 'low' && !(hasAnyData && totalAvailUsd < 50)) return false
      if (statusFilter === 'issue' && !hasIssue) return false
      if (statusFilter === 'uncollected' && hasAnyData) return false
      if (statusFilter === 'missing_email' && Boolean(email)) return false
      if (statusFilter === 'missing_card' && Boolean(cKey)) return false
      if (statusFilter === 'duplicate_card' && !isDupCard) return false

      if (q) {
        const hay =
          `${s.name} ${email} ${meta?.email ?? ''} ${meta?.bankCard ?? ''} ${s.note} ${gCur} ${aCur} ${wsNameMap.get(s.workspaceId ?? '') ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    if (sortKey === 'default') return base

    const getVal = (s: StoredSession): number | null => {
      const b = billing[s.id]
      const gCur = resolveGcpCurrency(b)
      const aCur = resolveAisCurrency(b)
      if (sortKey === 'gcp') {
        return b?.gcpBalance !== null && b?.gcpBalance !== undefined
          ? convertToUsd(b.gcpBalance, gCur, rates)
          : null
      }
      if (sortKey === 'ais') {
        return b?.aisBalance !== null && b?.aisBalance !== undefined
          ? convertToUsd(b.aisBalance, aCur, rates)
          : null
      }
      if (sortKey === 'trial') {
        return b?.gcpTrialRemaining !== null && b?.gcpTrialRemaining !== undefined
          ? convertToUsd(b.gcpTrialRemaining, gCur, rates)
          : null
      }
      if (sortKey === 'net') {
        const hasG = b?.gcpBalance !== null && b?.gcpBalance !== undefined
        const hasA = b?.aisBalance !== null && b?.aisBalance !== undefined
        if (!hasG && !hasA) return null
        return (
          (hasG ? convertToUsd(b!.gcpBalance!, gCur, rates) : 0) +
          (hasA ? convertToUsd(b!.aisBalance!, aCur, rates) : 0)
        )
      }
      if (sortKey === 'updated') {
        const ts = Math.max(b?.gcpCollectedAt ?? 0, b?.aisCollectedAt ?? 0)
        return ts > 0 ? ts : null
      }
      return null
    }

    const dir = sortDir === 'asc' ? 1 : -1
    return [...base].sort((a, b) => {
      if (sortKey === 'name') {
        return a.name.localeCompare(b.name) * dir
      }
      const va = getVal(a)
      const vb = getVal(b)
      if (va === null && vb === null) return 0
      if (va === null) return 1
      if (vb === null) return -1
      return (va - vb) * dir
    })
  }, [
    groupScopedSessions,
    statusFilter,
    currencyFilter,
    billing,
    accountMeta,
    proxyById,
    cardUsageMap,
    search,
    wsNameMap,
    rates,
    sortKey,
    sortDir
  ])

  // 智能功能 4：当前筛选命中的实时汇总底栏（全筛选集折算 USD 合计）
  const filteredTotals = useMemo(() => {
    let gcpUsd = 0
    let aisUsd = 0
    let trialUsd = 0
    let hasAnyGcp = false
    let hasAnyAis = false
    let hasAnyTrial = false
    for (const s of filtered) {
      const b = billing[s.id]
      if (!b) continue
      const gCur = resolveGcpCurrency(b)
      const aCur = resolveAisCurrency(b)
      if (b.gcpBalance !== null && b.gcpBalance !== undefined) {
        gcpUsd += convertToUsd(b.gcpBalance, gCur, rates)
        hasAnyGcp = true
      }
      if (b.aisBalance !== null && b.aisBalance !== undefined) {
        aisUsd += convertToUsd(b.aisBalance, aCur, rates)
        hasAnyAis = true
      }
      if (b.gcpTrialRemaining !== null && b.gcpTrialRemaining !== undefined && b.gcpTrialRemaining > 0) {
        trialUsd += convertToUsd(b.gcpTrialRemaining, gCur, rates)
        hasAnyTrial = true
      }
    }
    return {
      gcpUsd,
      aisUsd,
      trialUsd,
      netUsd: gcpUsd + aisUsd,
      hasAnyGcp,
      hasAnyAis,
      hasAnyTrial
    }
  }, [filtered, billing, rates])

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const safePage = Math.min(page, totalPages)

  const filterResetKey = `${search}\0${groupFilter}\0${statusFilter}\0${currencyFilter}\0${sortKey}\0${sortDir}\0${pageSize}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterResetKey)
  if (prevFilterKey !== filterResetKey) {
    setPrevFilterKey(filterResetKey)
    setPage(1)
  }

  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, safePage, pageSize])

  const toggleSort = (key: TableSortKey): void => {
    if (sortKey !== key) {
      setSortKey(key)
      setSortDir(key === 'name' ? 'asc' : 'desc')
    } else if (sortDir === 'desc') {
      setSortDir('asc')
    } else {
      setSortKey('default')
      setSortDir('desc')
    }
  }

  const sortArrow = (key: TableSortKey): string => {
    if (sortKey !== key) return '↕'
    return sortDir === 'asc' ? '↑' : '↓'
  }

  const copyText = (text: string, label: string): void => {
    void navigator.clipboard
      .writeText(text)
      .then(() => message.success(`已复制${label}：${text}`))
      .catch(() => message.warning(`复制${label}失败`))
  }

  const startInlineEdit = (sessionId: string, field: 'email' | 'bankCard', initialValue: string): void => {
    setInlineEdit({ sessionId, field, value: initialValue })
  }

  const commitInlineEdit = async (): Promise<void> => {
    if (!inlineEdit || savingInline) return
    const { sessionId, field, value } = inlineEdit
    const trimmed = value.trim()
    const currentMeta = accountMeta[sessionId]
    const prevVal = field === 'email' ? (currentMeta?.email ?? '') : (currentMeta?.bankCard ?? '')
    setInlineEdit(null)
    if (trimmed === prevVal) return

    setSavingInline(true)
    try {
      await updateAccountMeta(
        field === 'email'
          ? { sessionId, email: trimmed }
          : { sessionId, bankCard: trimmed }
      )
      if (field === 'bankCard' && trimmed) {
        const key = normalizeCardKey(trimmed)
        const others = (cardUsageMap.get(key) ?? []).filter((x) => x.id !== sessionId)
        if (others.length > 0) {
          message.warning(
            `已保存银行卡，但检测到同卡冲突：与「${others.map((o) => o.name).join('、')}」卡号重复！`,
            5
          )
          return
        }
      }
      message.success(field === 'email' ? '已原地更新邮箱' : '已原地更新绑定银行卡')
    } finally {
      setSavingInline(false)
    }
  }

  // 智能功能 5：解析批量补录邮箱/银行卡文本（支持 窗口名,邮箱,银行卡）
  const parsedBackfillRows = useMemo<ParsedBatchBackfillRow[]>(() => {
    if (!backfillText.trim()) return []
    const byExactName = new Map<string, StoredSession>()
    const byEmail = new Map<string, StoredSession>()
    for (const s of sessions) {
      byExactName.set(s.name.trim().toLowerCase(), s)
      const em = resolveRowEmail(s.name, accountMeta[s.id]?.email).email.toLowerCase()
      if (em) byEmail.set(em, s)
    }

    const rows: ParsedBatchBackfillRow[] = []
    const lines = backfillText.split(/\r?\n/)
    lines.forEach((raw, idx) => {
      const line = raw.trim()
      if (!line || line.startsWith('#')) return
      const parts = line.split(/[,\t|]/).map((p) => p.trim())
      const key = parts[0] || ''
      const email = parts[1] || ''
      const bankCard = parts[2] || ''
      if (!key) return
      const keyLower = key.toLowerCase()
      let matched: StoredSession | null = byExactName.get(keyLower) ?? null
      let matchReason = matched ? '精确匹配窗口名' : ''
      if (!matched && byEmail.has(keyLower)) {
        matched = byEmail.get(keyLower) ?? null
        matchReason = '匹配邮箱'
      }
      if (!matched && email && byEmail.has(email.toLowerCase())) {
        matched = byEmail.get(email.toLowerCase()) ?? null
        matchReason = '匹配第 2 列邮箱'
      }
      if (!matched) {
        const fuzzy = sessions.filter((s) => s.name.toLowerCase().includes(keyLower))
        if (fuzzy.length === 1) {
          matched = fuzzy[0]
          matchReason = '唯一包含匹配'
        }
      }
      rows.push({
        lineNo: idx + 1,
        key,
        email,
        bankCard,
        matchedSession: matched,
        matchReason: matched ? matchReason : '未找到对应窗口'
      })
    })
    return rows
  }, [backfillText, sessions, accountMeta])

  const handleApplyBatchBackfill = async (): Promise<void> => {
    const valid = parsedBackfillRows.filter(
      (r) => r.matchedSession && (r.email.length > 0 || r.bankCard.length > 0)
    )
    if (valid.length === 0) {
      message.warning('没有可写入的匹配记录（请确认窗口名正确，且至少填了邮箱或银行卡）')
      return
    }
    setBackfillSaving(true)
    try {
      let updated = 0
      for (const row of valid) {
        const patch: { sessionId: string; email?: string; bankCard?: string } = {
          sessionId: row.matchedSession!.id
        }
        if (row.email) patch.email = row.email
        if (row.bankCard) patch.bankCard = row.bankCard
        await updateAccountMeta(patch)
        updated += 1
      }
      const unmatched = parsedBackfillRows.length - valid.length
      message.success(
        `批量补录完成：已更新 ${updated} 个账号${unmatched > 0 ? `，跳过 ${unmatched} 条未匹配/空改动行` : ''}`
      )
      setBackfillOpen(false)
      setBackfillText('')
    } finally {
      setBackfillSaving(false)
    }
  }

  const openEditModal = (s: StoredSession): void => {
    const b = billing[s.id]
    const meta = accountMeta[s.id]
    setEditTarget(s)
    setEmailInput(meta?.email ?? '')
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
      const currentMeta = accountMeta[editTarget.id]
      const nextEmail = emailInput.trim()
      const nextCard = bankCardInput.trim()
      if (nextEmail !== (currentMeta?.email ?? '') || nextCard !== (currentMeta?.bankCard ?? '')) {
        await updateAccountMeta({
          sessionId: editTarget.id,
          email: nextEmail,
          bankCard: nextCard
        })
      }
      message.success(`已更新「${editTarget.name}」邮箱、银行卡与账单余额`)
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
      message.success('自定义汇率已保存，数据表总计与折算余额已实时重算')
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
        message.success(`已导出 ${res.rowCount} 条单行资产对账表（银行卡已做防科学计数法保护）至 ${res.filePath}`)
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
  const matchedBackfillCount = parsedBackfillRows.filter(
    (r) => r.matchedSession && (r.email.length > 0 || r.bankCard.length > 0)
  ).length

  return (
    <div className="cd-page">
      <div className="cd-page-head">
        <h2>
          <span>统一资产与余额数据表</span>
          <span className="cd-badge cd-badge-green">单行明细 · 采集实时刷新 · 24 币种折算 USD</span>
          <PageHeaderInfoButton
            title="统一资产与余额数据表说明"
            description="① 点击单元格里的「邮箱」或「银行卡」可直接原地编辑回车保存；② 点击表头可按余额/净额/更新时间排序；③ 1 卡 1 号防撞自动红标提醒；④ 采集（单采/批量/定时）时自动实时刷新本表余额，鼠标悬停金额可查看原平台原始显示与折算美元。"
          />
        </h2>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 30 }}
            onClick={() => setBackfillOpen(true)}
            title="批量粘贴「窗口名,邮箱,银行卡」一键补齐历史账号的邮箱与对应银行卡"
          >
            📥 批量补录邮箱/卡
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 30 }}
            onClick={openRatesModal}
            title="查看、在线刷新或手动微调各币种兑换美元汇率"
          >
            💱 汇率 ($1≈RM{myrRate.toFixed(2)})
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 30 }}
            disabled={exporting}
            onClick={() => void handleExportCsv()}
          >
            {exporting ? '导出中...' : '导出 CSV'}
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
                  ? '停留在当前数据表直接采集当前筛选命中的账号'
                  : configuredWorkspaceIds.length > 0
                    ? `已按「定时策略」锁定仅采指定分组的 ${defaultCollectTargets.length}/${sessions.length} 个账号`
                    : '停留在当前数据表直接执行批量采集，实时看着每一行余额刷新'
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
          <div className="cd-kpi-sub">跨 {Math.max(1, stats.currencyCount)} 种币种实时折算汇总</div>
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
          <div className="cd-kpi-sub">合并多币种 GCP 欠款 + AI Studio 欠款</div>
        </div>

        <div className="cd-card">
          <div className="cd-kpi-label">
            <span>赠金池折算总剩余 (USD)</span>
            <span className="cd-badge cd-badge-blue">Free Trial</span>
          </div>
          <div className="cd-kpi-val cd-mono" style={{ color: 'var(--cd-brand)' }}>
            {formatCurrencyAmount(stats.totalTrialUsd, 'USD')}
          </div>
          <div className="cd-kpi-sub">跨 {stats.trialAccounts} 个含赠金账号</div>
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

      {/* 本页实时采集进度条 */}
      {showCollectBanner && (
        <div
          className="cd-card"
          style={{
            padding: '8px 14px',
            borderColor: collectorState.running
              ? 'rgba(26, 115, 232, 0.45)'
              : 'rgba(16, 185, 129, 0.35)',
            background: collectorState.running ? 'var(--cd-brand-soft)' : 'var(--cd-green-soft)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6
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
              height: 4,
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
                fontSize: 11,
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

      {/* 严格单行资产与余额数据表 */}
      <div className="cd-table-card">
        <div className="cd-table-toolbar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                className="cd-input"
                style={{ width: 230 }}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目名、邮箱、银行卡、备注或币种..."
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
                style={{ width: 150 }}
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="all">全部状态</option>
                <option value="debt">仅看欠款 ({healthCounts.debt})</option>
                <option value="issue">异常 / 掉登录 ({healthCounts.issue})</option>
                <option value="missing_email">缺邮箱 ({healthCounts.missingEmail})</option>
                <option value="missing_card">缺银行卡 ({healthCounts.missingCard})</option>
                <option value="duplicate_card">⚠ 同卡冲突 ({healthCounts.dupCard})</option>
                <option value="low">折算可用低于 $50</option>
                <option value="uncollected">尚未采集</option>
              </select>
              <select
                className="cd-select"
                style={{ width: 120 }}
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
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
              <span>提示：点击邮箱或银行卡可原地修改，点击表头排序</span>
              <span className="cd-badge cd-badge-blue cd-num">
                命中 {filtered.length} / {sessions.length}
              </span>
            </div>
          </div>

          {/* 智能体检快捷筛选条（1 卡 1 号防撞 + 缺邮箱/缺卡/欠款一键筛） */}
          <div style={{ display: 'flex', gap: 5, alignItems: 'center', flexWrap: 'wrap' }}>
            {(
              [
                ['all', `全部 (${groupScopedSessions.length})`, false],
                ['debt', `有欠款 ${healthCounts.debt}`, healthCounts.debt > 0],
                ['issue', `异常/掉登录 ${healthCounts.issue}`, healthCounts.issue > 0],
                ['missing_email', `缺邮箱 ${healthCounts.missingEmail}`, false],
                ['missing_card', `缺银行卡 ${healthCounts.missingCard}`, false],
                ['duplicate_card', `⚠ 同卡冲突 ${healthCounts.dupCard}`, healthCounts.dupCard > 0]
              ] as const
            ).map(([key, label, isAlert]) => {
              const active = statusFilter === key
              return (
                <button
                  key={key}
                  type="button"
                  className={`cd-btn cd-num ${active ? 'cd-btn-primary' : ''}`}
                  style={{
                    height: 24,
                    fontSize: 11,
                    padding: '0 8px',
                    ...(!active && isAlert
                      ? {
                          background: 'var(--cd-red-soft)',
                          borderColor: 'rgba(239,68,68,0.4)',
                          color: 'var(--cd-red)'
                        }
                      : {})
                  }}
                  onClick={() => setStatusFilter(active && key !== 'all' ? 'all' : key)}
                >
                  {label}
                </button>
              )
            })}
            {sortKey !== 'default' && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 8px', marginLeft: 'auto' }}
                onClick={() => setSortKey('default')}
              >
                重置排序 ×
              </button>
            )}
          </div>
        </div>

        <div className="cd-table-wrap">
          <table className="cd-table cd-table-singleline">
            <thead>
              <tr>
                <th style={{ width: 38 }}>#</th>
                <th
                  className={`sortable ${sortKey === 'name' ? 'sorted' : ''}`}
                  onClick={() => toggleSort('name')}
                  title="点击按项目名称排序"
                >
                  项目名 / 分组 {sortArrow('name')}
                </th>
                <th style={{ minWidth: 185 }}>谷歌邮箱（点击原地改）</th>
                <th style={{ minWidth: 175 }}>绑定银行卡（点击原地改）</th>
                <th
                  className={`sortable ${sortKey === 'gcp' ? 'sorted' : ''}`}
                  onClick={() => toggleSort('gcp')}
                  title="点击按 GCP 折算美元余额排序"
                >
                  GCP 余额 {sortArrow('gcp')}
                </th>
                <th
                  className={`sortable ${sortKey === 'ais' ? 'sorted' : ''}`}
                  onClick={() => toggleSort('ais')}
                  title="点击按 AI Studio 折算美元余额排序"
                >
                  AI Studio 余额 {sortArrow('ais')}
                </th>
                <th
                  className={`sortable ${sortKey === 'trial' ? 'sorted' : ''}`}
                  onClick={() => toggleSort('trial')}
                  title="点击按赠金折算美元排序"
                >
                  赠金剩余 {sortArrow('trial')}
                </th>
                <th
                  className={`sortable ${sortKey === 'net' ? 'sorted' : ''}`}
                  onClick={() => toggleSort('net')}
                  title="点击按双平台综合净额 (USD) 排序"
                >
                  综合净额 (USD) {sortArrow('net')}
                </th>
                <th
                  className={`sortable ${sortKey === 'updated' ? 'sorted' : ''}`}
                  onClick={() => toggleSort('updated')}
                  title="点击按最近采集更新时间排序"
                >
                  状态 / 更新 {sortArrow('updated')}
                </th>
                <th style={{ width: 142 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {pagedRows.length === 0 ? (
                <tr>
                  <td colSpan={10} style={{ textAlign: 'center', height: 80, color: 'var(--cd-text-faint)' }}>
                    当前筛选条件下暂无匹配的账号数据
                  </td>
                </tr>
              ) : (
                pagedRows.map((s, idx) => {
                  const rowNo = (safePage - 1) * pageSize + idx + 1
                  const meta = accountMeta[s.id]
                  const b = billing[s.id]
                  const px = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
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
                  const wsLabel = s.workspaceId ? (wsNameMap.get(s.workspaceId) ?? '') : ''

                  const resolvedEmail = resolveRowEmail(s.name, meta?.email)
                  const cardStr = (meta?.bankCard ?? '').trim()
                  const cardKey = normalizeCardKey(cardStr)
                  const sameCardSessions = cardKey ? (cardUsageMap.get(cardKey) ?? []) : []
                  const dupCardCount = sameCardSessions.length

                  const isEditingEmail =
                    inlineEdit?.sessionId === s.id && inlineEdit.field === 'email'
                  const isEditingCard =
                    inlineEdit?.sessionId === s.id && inlineEdit.field === 'bankCard'

                  const pxOffline = Boolean(px && (!px.enabled || px.status === 'offline'))
                  const statusBadge =
                    meta?.accountStatus === 'need_login'
                      ? { text: '⚠ 掉登录', cls: 'red', tip: b?.lastError || '检测到登录页，请先登录 Google 再采集' }
                      : meta?.accountStatus === 'suspended'
                        ? { text: '⚠ 结算停用', cls: 'red', tip: b?.lastError || '结算账号已停用' }
                        : pxOffline
                          ? { text: '⚠ 代理离线', cls: 'red', tip: `绑定代理 ${px?.host ?? ''} 已离线` }
                          : b?.lastError
                            ? { text: '⚠ 采集异常', cls: 'amber', tip: b.lastError }
                            : flaggedItem && flaggedItem.ts >= latestTs
                              ? { text: '⚠ 需关注', cls: 'amber', tip: flaggedItem.detail }
                              : null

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
                      <td className="cd-num" style={{ color: 'var(--cd-text-faint)', fontSize: 11 }}>
                        {rowNo}
                      </td>

                      <td style={{ maxWidth: 210, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span
                            style={{
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap'
                            }}
                            title={[s.name, s.note ? `备注: ${s.note}` : '', wsLabel ? `分组: ${wsLabel}` : ''].filter(Boolean).join('\n')}
                          >
                            {s.name}
                          </span>
                          {wsLabel && (
                            <span className="cd-mini-tag" style={{ flexShrink: 0, fontSize: 10 }}>
                              {wsLabel}
                            </span>
                          )}
                          {isRowReading && (
                            <span
                              className="cd-badge cd-badge-blue"
                              style={{ fontSize: 10, padding: '0 5px', flexShrink: 0 }}
                            >
                              ● 采集中
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 谷歌邮箱列：原地点击秒改 + 一键复制 */}
                      <td style={{ maxWidth: 235 }} className="cd-mono">
                        {isEditingEmail ? (
                          <input
                            className="cd-input cd-mono"
                            style={{ height: 24, fontSize: 11.5, padding: '0 6px', width: '100%' }}
                            value={inlineEdit.value}
                            placeholder="输入谷歌邮箱，回车保存..."
                            autoFocus
                            onChange={(e) =>
                              setInlineEdit((prev) => (prev ? { ...prev, value: e.target.value } : null))
                            }
                            onBlur={() => void commitInlineEdit()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void commitInlineEdit()
                              if (e.key === 'Escape') setInlineEdit(null)
                            }}
                          />
                        ) : (
                          <div className="cd-inline-cell" style={{ width: '100%' }}>
                            <span
                              className="cd-inline-edit-trigger"
                              style={{
                                flex: 1,
                                fontSize: 11.5,
                                color: !resolvedEmail.email
                                  ? 'var(--cd-text-faint)'
                                  : resolvedEmail.inferred
                                    ? 'var(--cd-text-muted)'
                                    : 'var(--cd-text)'
                              }}
                              title={
                                resolvedEmail.email
                                  ? resolvedEmail.inferred
                                    ? `${resolvedEmail.email}（自动识别自窗口名，点击可独立保存或修改）`
                                    : `${resolvedEmail.email}（点击原地修改）`
                                  : '点击原地填写谷歌邮箱'
                              }
                              onClick={() => startInlineEdit(s.id, 'email', meta?.email || resolvedEmail.email)}
                            >
                              {resolvedEmail.email || '+ 填邮箱'}
                            </span>
                            {resolvedEmail.email && (
                              <button
                                type="button"
                                className="cd-copy-mini"
                                title="一键复制邮箱"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  copyText(resolvedEmail.email, '邮箱')
                                }}
                              >
                                📋
                              </button>
                            )}
                          </div>
                        )}
                      </td>

                      {/* 绑定银行卡列：原地点击秒改 + 一键复制 + 1 卡 1 号撞卡红标 */}
                      <td style={{ maxWidth: 235 }} className="cd-mono">
                        {isEditingCard ? (
                          <input
                            className="cd-input cd-mono"
                            style={{ height: 24, fontSize: 11.5, padding: '0 6px', width: '100%' }}
                            value={inlineEdit.value}
                            placeholder="卡号/尾号，回车保存..."
                            autoFocus
                            onChange={(e) =>
                              setInlineEdit((prev) => (prev ? { ...prev, value: e.target.value } : null))
                            }
                            onBlur={() => void commitInlineEdit()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void commitInlineEdit()
                              if (e.key === 'Escape') setInlineEdit(null)
                            }}
                          />
                        ) : (
                          <div className="cd-inline-cell" style={{ width: '100%' }}>
                            <span
                              className={`cd-inline-edit-trigger ${cardStr ? 'cd-mini-tag card' : ''}`}
                              style={{
                                maxWidth: dupCardCount > 1 ? 145 : 195,
                                fontSize: 11.5,
                                color: cardStr ? undefined : 'var(--cd-text-faint)'
                              }}
                              title={
                                cardStr
                                  ? dupCardCount > 1
                                    ? `绑定银行卡：${cardStr}\n⚠ 同卡冲突！共同绑定于：${sameCardSessions.map((x) => x.name).join('、')}\n点击原地修改`
                                    : `绑定银行卡：${cardStr}（点击原地修改）`
                                  : '点击原地填写绑定银行卡'
                              }
                              onClick={() => startInlineEdit(s.id, 'bankCard', cardStr)}
                            >
                              {cardStr ? `💳 ${cardStr}` : '+ 填银行卡'}
                            </span>
                            {dupCardCount > 1 && (
                              <span
                                className="cd-mini-tag cd-num"
                                style={{
                                  background: 'var(--cd-red-soft)',
                                  color: 'var(--cd-red)',
                                  fontWeight: 600,
                                  flexShrink: 0
                                }}
                                title={`1 卡 1 号防撞预警：以下 ${dupCardCount} 个账号共用同一张卡：\n${sameCardSessions.map((x) => x.name).join('\n')}`}
                              >
                                撞卡×{dupCardCount}
                              </span>
                            )}
                            {cardStr && (
                              <button
                                type="button"
                                className="cd-copy-mini"
                                title="一键复制银行卡"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  copyText(cardStr, '银行卡')
                                }}
                              >
                                📋
                              </button>
                            )}
                          </div>
                        )}
                      </td>

                      {/* GCP 余额（单行胶囊，悬停看原始显示与折算美元） */}
                      <td className="cd-mono">
                        {gBal === null ? (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        ) : (
                          <span
                            className={`cd-badge ${gBal < 0 ? '' : 'cd-badge-green'}`}
                            style={
                              gBal < 0
                                ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                                : undefined
                            }
                            title={[
                              `GCP 原始显示 (${gCur}): ${b?.gcpRawText ?? '—'}`,
                              gCur !== 'USD' && gUsd !== null
                                ? `按当前汇率折算 ≈ ${formatCurrencyAmount(gUsd, 'USD', { signed: true })}`
                                : ''
                            ]
                              .filter(Boolean)
                              .join('\n')}
                          >
                            {gBal < 0
                              ? `欠 ${formatCurrencyAmount(Math.abs(gBal), gCur, { compact: true })}`
                              : `余 ${formatCurrencyAmount(gBal, gCur, { compact: true })}`}
                          </span>
                        )}
                      </td>

                      {/* AI Studio 余额（单行胶囊，悬停看原始显示与折算美元） */}
                      <td className="cd-mono">
                        {aBal === null ? (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        ) : (
                          <span
                            className={`cd-badge ${aBal < 0 ? '' : 'cd-badge-ais'}`}
                            style={
                              aBal < 0
                                ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                                : undefined
                            }
                            title={[
                              `AI Studio 原始显示 (${aCur}): ${b?.aisRawText ?? '—'}`,
                              aCur !== 'USD' && aUsd !== null
                                ? `按当前汇率折算 ≈ ${formatCurrencyAmount(aUsd, 'USD', { signed: true })}`
                                : ''
                            ]
                              .filter(Boolean)
                              .join('\n')}
                          >
                            {aBal < 0
                              ? `欠 ${formatCurrencyAmount(Math.abs(aBal), aCur, { compact: true })}`
                              : `余 ${formatCurrencyAmount(aBal, aCur, { compact: true })}`}
                          </span>
                        )}
                      </td>

                      {/* 赠金剩余（单行胶囊） */}
                      <td className="cd-mono">
                        {b?.gcpTrialRemaining !== null && b?.gcpTrialRemaining !== undefined ? (
                          <span
                            className={`cd-badge ${(trialUsd ?? 0) < 30 ? 'cd-badge-amber' : 'cd-badge-blue'}`}
                            title={
                              gCur !== 'USD' && trialUsd !== null
                                ? `赠金原币 ${formatCurrencyAmount(b.gcpTrialRemaining, gCur)} · 折算 ≈ ${formatCurrencyAmount(trialUsd, 'USD')}`
                                : undefined
                            }
                          >
                            {formatCurrencyAmount(b.gcpTrialRemaining, gCur, { compact: true, decimals: 0 })}
                            {b.gcpTrialDaysLeft !== null ? `·${b.gcpTrialDaysLeft}天` : ''}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--cd-text-faint)' }}>—</span>
                        )}
                      </td>

                      {/* 综合净额 (USD) */}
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

                      {/* 状态 / 最近更新时间（单行） */}
                      <td className="cd-mono" style={{ fontSize: 11 }}>
                        {statusBadge ? (
                          <span
                            className="cd-badge"
                            style={
                              statusBadge.cls === 'red'
                                ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                                : { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)' }
                            }
                            title={`${statusBadge.tip}\n上次更新：${fmtTime(latestTs)}`}
                          >
                            {statusBadge.text}
                          </span>
                        ) : (
                          <span style={{ color: 'var(--cd-text-faint)' }}>{fmtTime(latestTs)}</span>
                        )}
                      </td>

                      {/* 单行操作 */}
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <button
                            type="button"
                            className="cd-btn cd-btn-soft"
                            style={{ height: 23, fontSize: 11, padding: '0 6px' }}
                            disabled={isRowReading}
                            title="后台自动采集该号 GCP 余额、赠金与 AI Studio 余额"
                            onClick={() => void handleReadOneRow(s)}
                          >
                            {isRowReading ? '采集中' : '⚡ 采'}
                          </button>
                          <button
                            type="button"
                            className="cd-btn"
                            style={{ height: 23, fontSize: 11, padding: '0 6px' }}
                            onClick={() => openEditModal(s)}
                          >
                            校准
                          </button>
                          <button
                            type="button"
                            className="cd-btn cd-btn-primary"
                            style={{ height: 23, fontSize: 11, padding: '0 7px' }}
                            onClick={() => {
                              void selectSession(s.id)
                              void launchExternalBrowser({ sessionId: s.id, mode: 'auto' }).then(
                                (res) => {
                                  if (!res.ok) {
                                    message.warning(res.error || '启动浏览器失败')
                                    if (res.error && (res.error.includes('硬熔断') || res.error.includes('代理'))) {
                                      openProxyPicker(s.id)
                                    }
                                  }
                                }
                              )
                            }}
                          >
                            ▶ 打开
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
            {/* 智能功能 4：当前筛选实时汇总底栏 */}
            {filtered.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={4}>
                    当前筛选合计（共 <span className="cd-num">{filtered.length}</span> 个账号，统一按汇率折算 USD）
                  </td>
                  <td
                    className="cd-mono"
                    style={{
                      color: !filteredTotals.hasAnyGcp
                        ? 'var(--cd-text-faint)'
                        : filteredTotals.gcpUsd < 0
                          ? 'var(--cd-red)'
                          : 'var(--cd-green)'
                    }}
                  >
                    {filteredTotals.hasAnyGcp
                      ? formatCurrencyAmount(filteredTotals.gcpUsd, 'USD', { signed: true })
                      : '—'}
                  </td>
                  <td
                    className="cd-mono"
                    style={{
                      color: !filteredTotals.hasAnyAis
                        ? 'var(--cd-text-faint)'
                        : filteredTotals.aisUsd < 0
                          ? 'var(--cd-red)'
                          : 'var(--cd-ais)'
                    }}
                  >
                    {filteredTotals.hasAnyAis
                      ? formatCurrencyAmount(filteredTotals.aisUsd, 'USD', { signed: true })
                      : '—'}
                  </td>
                  <td
                    className="cd-mono"
                    style={{
                      color: filteredTotals.hasAnyTrial ? 'var(--cd-brand)' : 'var(--cd-text-faint)'
                    }}
                  >
                    {filteredTotals.hasAnyTrial
                      ? formatCurrencyAmount(filteredTotals.trialUsd, 'USD')
                      : '—'}
                  </td>
                  <td
                    className="cd-mono"
                    style={{
                      color:
                        !filteredTotals.hasAnyGcp && !filteredTotals.hasAnyAis
                          ? 'var(--cd-text-faint)'
                          : filteredTotals.netUsd < 0
                            ? 'var(--cd-red)'
                            : 'var(--cd-green)'
                    }}
                  >
                    {filteredTotals.hasAnyGcp || filteredTotals.hasAnyAis
                      ? formatCurrencyAmount(filteredTotals.netUsd, 'USD', { signed: true })
                      : '—'}
                  </td>
                  <td colSpan={2} style={{ color: 'var(--cd-text-muted)', fontWeight: 500, fontSize: 11 }}>
                    缺邮箱 {healthCounts.missingEmail} · 缺卡 {healthCounts.missingCard}
                    {healthCounts.dupCard > 0 ? ` · ⚠ 撞卡 ${healthCounts.dupCard}` : ''}
                  </td>
                </tr>
              </tfoot>
            )}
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

      {/* 智能功能 5：批量粘贴补录邮箱 / 银行卡弹窗 */}
      <Modal
        open={backfillOpen}
        title="批量粘贴补录邮箱与对应银行卡"
        confirmLoading={backfillSaving}
        okText={`确认写入 (${matchedBackfillCount} 个命中)`}
        cancelText="取消"
        okButtonProps={{ disabled: matchedBackfillCount === 0 }}
        onOk={() => void handleApplyBatchBackfill()}
        onCancel={() => setBackfillOpen(false)}
        width={620}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-muted)', lineHeight: 1.6 }}>
            每行一条，支持逗号 <code>,</code>、Tab 或 <code>|</code> 分隔，格式：
            <code className="cd-mono">窗口名称,谷歌邮箱,绑定银行卡</code>
            <br />
            只补银行卡时第 2 列留空即可（例如 <code className="cd-mono">购买测试1:,,5449236086697438</code>），不会覆盖原有非空字段。
          </div>
          <Input.TextArea
            rows={7}
            className="cd-mono"
            style={{ fontSize: 12 }}
            value={backfillText}
            onChange={(e) => setBackfillText(e.target.value)}
            placeholder={'mell8080@gmail.com,mell8080@gmail.com,5449236077394334\n购买测试1:,test@gmail.com,4532123456786352'}
          />
          {parsedBackfillRows.length > 0 && (
            <div
              style={{
                maxHeight: 170,
                overflowY: 'auto',
                border: '1px solid var(--cd-border)',
                borderRadius: 8,
                padding: '6px 10px',
                fontSize: 11.5,
                display: 'flex',
                flexDirection: 'column',
                gap: 4
              }}
            >
              <div style={{ fontWeight: 600, color: 'var(--cd-text-sec)' }}>
                实时匹配预览：共 {parsedBackfillRows.length} 行 · 命中 {matchedBackfillCount} 个账号
              </div>
              {parsedBackfillRows.slice(0, 30).map((row) => (
                <div
                  key={`${row.lineNo}-${row.key}`}
                  className="cd-mono"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    color: row.matchedSession ? 'var(--cd-text)' : 'var(--cd-red)'
                  }}
                >
                  <span>#{row.lineNo}</span>
                  <span style={{ fontWeight: 600 }}>
                    {row.matchedSession ? `✓ ${row.matchedSession.name}` : `✗ ${row.key}`}
                  </span>
                  {row.email && <span style={{ color: 'var(--cd-brand)' }}>✉ {row.email}</span>}
                  {row.bankCard && <span>💳 {row.bankCard}</span>}
                  <span style={{ color: 'var(--cd-text-faint)', marginLeft: 'auto' }}>{row.matchReason}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      {/* 手工录入 / 校准双平台多币种账单弹窗 */}
      <Modal
        open={editTarget !== null}
        title={editTarget ? `手工校准账号资产与账单：${editTarget.name}` : '校准账单'}
        confirmLoading={savingEdit}
        onOk={() => void handleSaveEdit()}
        onCancel={() => setEditTarget(null)}
        okText="保存并按汇率折算"
        cancelText="取消"
        width={560}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="cd-card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <div style={{ fontWeight: 700, marginBottom: 4 }}>关联谷歌邮箱</div>
              <Input
                maxLength={120}
                value={emailInput}
                className="cd-mono"
                placeholder="例如：account@gmail.com"
                onChange={(e) => setEmailInput(e.target.value)}
              />
            </div>
            <div>
              <div style={{ fontWeight: 700, marginBottom: 4 }}>
                绑定银行卡（原样显示不脱敏，用于数据表核对与 Telegram 通知）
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
