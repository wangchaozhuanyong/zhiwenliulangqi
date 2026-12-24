// 模块 6：双平台统一财务账本与对账导出服务
// 严格落实用户财务口径：
// - GCP/VT：页面原始负数 = 可用余款(+)，原始正数 = 欠款(-)
// - AI Studio：页面原始正数 = 可用余款(+)，原始负数 = 欠款(-)

import { BrowserWindow, dialog, ipcMain } from 'electron'
import { writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import {
  BILLING_CHANNELS,
  CLOUDDOCK_CHANNELS,
  DEFAULT_USD_EXCHANGE_RATES,
  convertToUsd,
  formatCurrencyAmount,
  normalizeAiStudioAmount,
  normalizeGcpBillingAmount,
  resolveAisCurrency,
  resolveGcpCurrency,
  type BillingHistoryEntry,
  type BillingSnapshot,
  type ExchangeRatesSnapshot,
  type ExportBillingCsvResult,
  type ManualUpsertBillingPayload,
  type ReadActivePageBillingResult,
  type RefreshExchangeRatesResult
} from '../../../shared/modules'
import { WINDOW_ID_MAIN } from '../../../shared/browser'
import type { SessionBrowserRegistry } from '../../browser/registry'
import { loadSnapshot } from '../../store'
import { assertMainWindowSender } from '../ipc-guard'
import type { CloudDockStorage } from '../storage'
import {
  matchBillingProviderByUrl,
  type ProviderExtractResult
} from '../collector/providers'

const MAX_HISTORY_RECORDS = 2000

function createEmptyBillingSnapshot(sessionId: string): BillingSnapshot {
  return {
    sessionId,
    currency: 'USD',
    gcpCurrency: 'USD',
    aisCurrency: 'USD',
    gcpRawText: null,
    gcpRawAmount: null,
    gcpBalance: null,
    gcpDebt: null,
    gcpTrialRemaining: null,
    gcpTrialDaysLeft: null,
    gcpBillingStatus: null,
    gcpBillingAccountId: null,
    gcpCollectedAt: null,
    aisRawText: null,
    aisRawAmount: null,
    aisBalance: null,
    aisDebt: null,
    aisCollectedAt: null,
    lastError: null
  }
}

function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  const str = String(value)
  if (/[",\r\n\t]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

/** 防止 12 位以上纯数字卡号在 Excel 中被自动转成科学计数法（如 5.45E+15），同时避免公式注入 */
function formatCsvTextSafeCard(card: string | undefined): string {
  const trimmed = (card ?? '').trim()
  if (!trimmed) return ''
  if (/\d{12,}/.test(trimmed.replace(/[\s-]/g, ''))) {
    return `\t${trimmed}`
  }
  return trimmed
}

export interface BillingLedgerModule {
  listLatest(): Promise<Record<string, BillingSnapshot>>
  listHistory(sessionId?: string): Promise<BillingHistoryEntry[]>
  getExchangeRates(): Promise<ExchangeRatesSnapshot>
  refreshExchangeRates(): Promise<RefreshExchangeRatesResult>
  updateExchangeRates(patch: Record<string, number>): Promise<ExchangeRatesSnapshot>
  setAutoCollector(fn: (sessionId: string) => Promise<ReadActivePageBillingResult>): void
  recordProviderResult(
    sessionId: string,
    extracted: ProviderExtractResult,
    source: 'manual_read' | 'scheduled',
    options?: { silentError?: boolean }
  ): Promise<BillingSnapshot>
  readActivePage(sessionId: string): Promise<ReadActivePageBillingResult>
  manualUpsert(payload: ManualUpsertBillingPayload): Promise<BillingSnapshot>
  exportCsv(): Promise<ExportBillingCsvResult>
  registerIpc(): void
}

export function createBillingLedgerModule(deps: {
  storage: CloudDockStorage
  registry: SessionBrowserRegistry
  getMainWindow: () => BrowserWindow | null
}): BillingLedgerModule {
  let autoCollectorFn: ((sessionId: string) => Promise<ReadActivePageBillingResult>) | null = null

  function setAutoCollector(
    fn: (sessionId: string) => Promise<ReadActivePageBillingResult>
  ): void {
    autoCollectorFn = fn
  }
  function broadcastBilling(): void {
    const win = deps.getMainWindow()
    if (!win || win.isDestroyed()) return
    const db = deps.storage.getCached()
    win.webContents.send(BILLING_CHANNELS.changed, { ...db.billingLatest })
    win.webContents.send(CLOUDDOCK_CHANNELS.accountsMetaChanged, { ...db.accountMeta })
  }

  function broadcastExchangeRates(): void {
    const win = deps.getMainWindow()
    if (!win || win.isDestroyed()) return
    const db = deps.storage.getCached()
    win.webContents.send(BILLING_CHANNELS.exchangeRatesChanged, {
      ...db.exchangeRates,
      rates: { ...db.exchangeRates.rates }
    })
  }

  async function getExchangeRates(): Promise<ExchangeRatesSnapshot> {
    const db = await deps.storage.load()
    return { ...db.exchangeRates, rates: { ...db.exchangeRates.rates } }
  }

  async function refreshExchangeRates(): Promise<RefreshExchangeRatesResult> {
    const endpoints = [
      'https://open.er-api.com/v6/latest/USD',
      'https://api.exchangerate-api.com/v4/latest/USD'
    ]
    let fetchedRates: Record<string, number> | null = null
    let lastErr = ''

    for (const url of endpoints) {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8000)
        try {
          const resp = await fetch(url, { signal: controller.signal })
          if (!resp.ok) {
            lastErr = `HTTP ${resp.status}`
            continue
          }
          const json = (await resp.json()) as { rates?: Record<string, unknown> }
          if (json?.rates && typeof json.rates === 'object') {
            const parsed: Record<string, number> = { ...DEFAULT_USD_EXCHANGE_RATES }
            for (const [k, v] of Object.entries(json.rates)) {
              const code = k.trim().toUpperCase()
              const num = Number(v)
              if (code && code.length <= 6 && Number.isFinite(num) && num > 0) {
                parsed[code] = Math.round(num * 10000) / 10000
              }
            }
            parsed.USD = 1
            fetchedRates = parsed
            break
          }
        } finally {
          clearTimeout(timer)
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err)
      }
    }

    if (!fetchedRates) {
      const current = await getExchangeRates()
      return {
        ok: false,
        snapshot: current,
        error: `在线汇率拉取失败（${lastErr || '网络不可达'}），已保留当前汇率（也可手动调整）`
      }
    }

    const now = Date.now()
    const saved = await deps.storage.mutate((db) => {
      db.exchangeRates = {
        base: 'USD',
        rates: fetchedRates!,
        updatedAt: now,
        source: 'online'
      }
      return { ...db.exchangeRates, rates: { ...db.exchangeRates.rates } }
    })
    broadcastExchangeRates()
    return { ok: true, snapshot: saved }
  }

  async function updateExchangeRates(patch: Record<string, number>): Promise<ExchangeRatesSnapshot> {
    const now = Date.now()
    const saved = await deps.storage.mutate((db) => {
      const next = { ...db.exchangeRates.rates }
      for (const [k, v] of Object.entries(patch || {})) {
        const code = k.trim().toUpperCase()
        if (!code || code === 'USD') continue
        const num = Number(v)
        if (Number.isFinite(num) && num > 0 && num < 10_000_000) {
          next[code] = Math.round(num * 10000) / 10000
        }
      }
      next.USD = 1
      db.exchangeRates = {
        base: 'USD',
        rates: next,
        updatedAt: now,
        source: 'manual'
      }
      return { ...db.exchangeRates, rates: { ...db.exchangeRates.rates } }
    })
    broadcastExchangeRates()
    return saved
  }

  async function listLatest(): Promise<Record<string, BillingSnapshot>> {
    const db = await deps.storage.load()
    return { ...db.billingLatest }
  }

  async function listHistory(sessionId?: string): Promise<BillingHistoryEntry[]> {
    const db = await deps.storage.load()
    const items = sessionId
      ? db.billingHistory.filter((h) => h.sessionId === sessionId)
      : db.billingHistory
    return [...items].reverse().slice(0, 300)
  }

  async function recordProviderResult(
    sessionId: string,
    extracted: ProviderExtractResult,
    source: 'manual_read' | 'scheduled',
    options?: { silentError?: boolean }
  ): Promise<BillingSnapshot> {
    const now = Date.now()
    const saved = await deps.storage.mutate((db) => {
      const snap = db.billingLatest[sessionId] ?? createEmptyBillingSnapshot(sessionId)
      db.billingLatest[sessionId] = snap

      if (extracted.needLogin) {
        snap.lastError = extracted.error || '登录态过期，需人工确认'
        if (db.accountMeta[sessionId]) {
          db.accountMeta[sessionId].accountStatus = 'need_login'
          db.accountMeta[sessionId].updatedAt = now
        }
        return { ...snap }
      }

      if (!extracted.ok) {
        if (
          extracted.billingAccountId &&
          /^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/i.test(extracted.billingAccountId.trim())
        ) {
          snap.gcpBillingAccountId = extracted.billingAccountId.trim().toUpperCase()
        }
        if (extracted.noBillingAccount) {
          snap.gcpTrialRemaining = null
          snap.gcpTrialDaysLeft = null
        }
        if (!options?.silentError) {
          snap.lastError = extracted.error || '读取账单失败'
        }
        return { ...snap }
      }

      const detectedCur = (extracted.currency || '').trim().toUpperCase()
      snap.lastError = null

      if (
        extracted.billingAccountId &&
        /^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/i.test(extracted.billingAccountId.trim())
      ) {
        snap.gcpBillingAccountId = extracted.billingAccountId.trim().toUpperCase()
      }

      if (extracted.platform === 'gcp_vt') {
        const gcpCur = detectedCur || resolveGcpCurrency(snap)
        snap.gcpCurrency = gcpCur
        snap.currency = gcpCur
        if (extracted.rawAmount !== null && extracted.rawAmount !== undefined) {
          const { normalizedBalance, debtAmount } = normalizeGcpBillingAmount(extracted.rawAmount)
          const gcpRawText = extracted.rawText ?? formatCurrencyAmount(extracted.rawAmount, gcpCur, { signed: true })
          snap.gcpRawText = gcpRawText
          snap.gcpRawAmount = extracted.rawAmount
          snap.gcpBalance = normalizedBalance
          snap.gcpDebt = debtAmount

          db.billingHistory.push({
            id: `bh-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
            sessionId,
            platform: 'gcp_vt',
            currency: gcpCur,
            rawText: gcpRawText,
            rawAmount: extracted.rawAmount,
            normalizedBalance,
            debtAmount,
            trialRemaining: extracted.trialRemaining ?? snap.gcpTrialRemaining,
            trialDaysLeft: extracted.trialDaysLeft ?? snap.gcpTrialDaysLeft,
            billingStatus: extracted.billingStatus ?? snap.gcpBillingStatus,
            source,
            collectedAt: now
          })
        }
        if (extracted.trialRemaining !== undefined && extracted.trialRemaining !== null) {
          snap.gcpTrialRemaining = extracted.trialRemaining
        }
        if (extracted.trialDaysLeft !== undefined && extracted.trialDaysLeft !== null) {
          snap.gcpTrialDaysLeft = extracted.trialDaysLeft
        }
        if (extracted.billingStatus) {
          snap.gcpBillingStatus = extracted.billingStatus
          if (extracted.billingStatus === 'Suspended' && db.accountMeta[sessionId]) {
            db.accountMeta[sessionId].accountStatus = 'suspended'
            db.accountMeta[sessionId].updatedAt = now
          } else if (db.accountMeta[sessionId]?.accountStatus === 'need_login') {
            db.accountMeta[sessionId].accountStatus = 'active'
            db.accountMeta[sessionId].updatedAt = now
          }
        }
        snap.gcpCollectedAt = now
      } else if (extracted.platform === 'ai_studio') {
        const aisCur = detectedCur || resolveAisCurrency(snap)
        snap.aisCurrency = aisCur
        if (!snap.gcpCurrency) snap.currency = aisCur
        if (extracted.rawAmount !== null && extracted.rawAmount !== undefined) {
          const { normalizedBalance, debtAmount } = normalizeAiStudioAmount(extracted.rawAmount)
          const aisRawText = extracted.rawText ?? formatCurrencyAmount(extracted.rawAmount, aisCur, { signed: true })
          snap.aisRawText = aisRawText
          snap.aisRawAmount = extracted.rawAmount
          snap.aisBalance = normalizedBalance
          snap.aisDebt = debtAmount

          db.billingHistory.push({
            id: `bh-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
            sessionId,
            platform: 'ai_studio',
            currency: aisCur,
            rawText: aisRawText,
            rawAmount: extracted.rawAmount,
            normalizedBalance,
            debtAmount,
            trialRemaining: null,
            trialDaysLeft: null,
            billingStatus: null,
            source,
            collectedAt: now
          })
        }
        snap.aisCollectedAt = now
        if (db.accountMeta[sessionId]?.accountStatus === 'need_login') {
          db.accountMeta[sessionId].accountStatus = 'active'
          db.accountMeta[sessionId].updatedAt = now
        }
      }

      if (db.billingHistory.length > MAX_HISTORY_RECORDS) {
        db.billingHistory = db.billingHistory.slice(-MAX_HISTORY_RECORDS)
      }

      return { ...snap }
    })

    broadcastBilling()
    return saved
  }

  async function readActivePage(sessionId: string): Promise<ReadActivePageBillingResult> {
    if (!sessionId) {
      return { ok: false, sessionId: '', error: '请先选中一个谷歌账号窗口' }
    }
    // 优先走全自动后台双平台直读：不管当前停在哪个网页，自动依次读取 GCP 结算 + 赠金 + AI Studio，不打断前台浏览
    if (autoCollectorFn) {
      return autoCollectorFn(sessionId)
    }

    const activeId = deps.registry.getActiveSessionId()
    if (activeId !== sessionId) {
      return { ok: false, sessionId, error: '目标账号不是当前激活窗口，请先切换到该窗口' }
    }
    const wc = deps.registry.getActiveWebContents(WINDOW_ID_MAIN)
    if (!wc || wc.isDestroyed()) {
      return { ok: false, sessionId, error: '当前窗口暂无已加载网页' }
    }

    const url = wc.getURL()
    const provider = matchBillingProviderByUrl(url)
    if (!provider) {
      return {
        ok: false,
        sessionId,
        pageUrl: url,
        error:
          '当前标签页不是谷歌云 (console.cloud.google.com) 或 AI Studio (aistudio.google.com)，请先切换到对应账单页再点读取'
      }
    }

    const extracted = await provider.extractFromWebContents(wc)
    const saved = await recordProviderResult(sessionId, extracted, 'manual_read')
    if (extracted.companionAiStudio?.ok) {
      await recordProviderResult(sessionId, extracted.companionAiStudio, 'manual_read')
    }

    if (!extracted.ok) {
      return {
        ok: false,
        sessionId,
        platform: extracted.platform,
        pageUrl: extracted.pageUrl,
        needLogin: extracted.needLogin,
        error: extracted.error,
        debugHint: extracted.debugHint
      }
    }

    return {
      ok: true,
      sessionId,
      platform: extracted.platform,
      currency:
        extracted.platform === 'gcp_vt' ? resolveGcpCurrency(saved) : resolveAisCurrency(saved),
      pageUrl: extracted.pageUrl,
      rawText: extracted.rawText ?? undefined,
      rawAmount: extracted.rawAmount,
      normalizedBalance:
        extracted.platform === 'gcp_vt' ? saved.gcpBalance : saved.aisBalance,
      debtAmount: extracted.platform === 'gcp_vt' ? saved.gcpDebt : saved.aisDebt,
      trialRemaining: saved.gcpTrialRemaining,
      trialDaysLeft: saved.gcpTrialDaysLeft,
      billingStatus: saved.gcpBillingStatus
    }
  }

  async function manualUpsert(payload: ManualUpsertBillingPayload): Promise<BillingSnapshot> {
    const now = Date.now()
    const saved = await deps.storage.mutate((db) => {
      const snap = db.billingLatest[payload.sessionId] ?? createEmptyBillingSnapshot(payload.sessionId)
      db.billingLatest[payload.sessionId] = snap
      const nextGcpCur = (payload.gcpCurrency || payload.currency || resolveGcpCurrency(snap)).toUpperCase()
      const nextAisCur = (payload.aisCurrency || payload.currency || resolveAisCurrency(snap)).toUpperCase()
      snap.gcpCurrency = nextGcpCur
      snap.aisCurrency = nextAisCur
      snap.currency = nextGcpCur
      snap.lastError = null

      if (payload.gcpRawAmount !== undefined) {
        if (payload.gcpRawAmount === null) {
          snap.gcpRawAmount = null
          snap.gcpRawText = null
          snap.gcpBalance = null
          snap.gcpDebt = null
        } else {
          const { normalizedBalance, debtAmount } = normalizeGcpBillingAmount(payload.gcpRawAmount)
          snap.gcpRawAmount = payload.gcpRawAmount
          snap.gcpRawText =
            payload.gcpRawText ??
            formatCurrencyAmount(payload.gcpRawAmount, nextGcpCur, { signed: true })
          snap.gcpBalance = normalizedBalance
          snap.gcpDebt = debtAmount
          snap.gcpCollectedAt = now

          db.billingHistory.push({
            id: `bh-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
            sessionId: payload.sessionId,
            platform: 'gcp_vt',
            currency: nextGcpCur,
            rawText: snap.gcpRawText,
            rawAmount: payload.gcpRawAmount,
            normalizedBalance,
            debtAmount,
            trialRemaining: payload.gcpTrialRemaining ?? snap.gcpTrialRemaining,
            trialDaysLeft: payload.gcpTrialDaysLeft ?? snap.gcpTrialDaysLeft,
            billingStatus: payload.gcpBillingStatus ?? snap.gcpBillingStatus,
            source: 'manual_edit',
            collectedAt: now
          })
        }
      }

      if (payload.gcpTrialRemaining !== undefined) snap.gcpTrialRemaining = payload.gcpTrialRemaining
      if (payload.gcpTrialDaysLeft !== undefined) snap.gcpTrialDaysLeft = payload.gcpTrialDaysLeft
      if (payload.gcpBillingStatus !== undefined) snap.gcpBillingStatus = payload.gcpBillingStatus

      if (payload.aisRawAmount !== undefined) {
        if (payload.aisRawAmount === null) {
          snap.aisRawAmount = null
          snap.aisRawText = null
          snap.aisBalance = null
          snap.aisDebt = null
        } else {
          const { normalizedBalance, debtAmount } = normalizeAiStudioAmount(payload.aisRawAmount)
          snap.aisRawAmount = payload.aisRawAmount
          snap.aisRawText =
            payload.aisRawText ??
            formatCurrencyAmount(payload.aisRawAmount, nextAisCur, { signed: true })
          snap.aisBalance = normalizedBalance
          snap.aisDebt = debtAmount
          snap.aisCollectedAt = now

          db.billingHistory.push({
            id: `bh-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
            sessionId: payload.sessionId,
            platform: 'ai_studio',
            currency: nextAisCur,
            rawText: snap.aisRawText,
            rawAmount: payload.aisRawAmount,
            normalizedBalance,
            debtAmount,
            trialRemaining: null,
            trialDaysLeft: null,
            billingStatus: null,
            source: 'manual_edit',
            collectedAt: now
          })
        }
      }

      if (db.billingHistory.length > MAX_HISTORY_RECORDS) {
        db.billingHistory = db.billingHistory.slice(-MAX_HISTORY_RECORDS)
      }
      return { ...snap }
    })

    broadcastBilling()
    return saved
  }

  async function exportCsv(): Promise<ExportBillingCsvResult> {
    const win = deps.getMainWindow()
    const dateStamp = new Date().toISOString().slice(0, 10)
    const dialogOpts = {
      title: '导出双平台账单对账单 (CSV)',
      defaultPath: `clouddock-billing-${dateStamp}.csv`,
      filters: [{ name: 'CSV 表格文件', extensions: ['csv'] }]
    }
    const picked = win
      ? await dialog.showSaveDialog(win, dialogOpts)
      : await dialog.showSaveDialog(dialogOpts)

    if (picked.canceled || !picked.filePath) {
      return { ok: false, canceled: true }
    }

    try {
      const [sessionsSnap, db] = await Promise.all([loadSnapshot(), deps.storage.load()])
      const wsMap = new Map(sessionsSnap.workspaces.map((w) => [w.id, w.name]))
      const proxyMap = new Map(db.proxies.map((p) => [p.id, p]))

      const rates = db.exchangeRates.rates
      const header = [
        '窗口名称',
        '谷歌邮箱',
        '备注',
        '绑定银行卡',
        '分组',
        '绑定代理',
        'GCP币种',
        'GCP/VT原始显示(负=余/正=欠)',
        'GCP/VT原币统一余额(正=余/负=欠)',
        'GCP/VT折算美元(USD)',
        '赠金剩余(原币)',
        '赠金折算美元(USD)',
        '赠金剩余天数',
        'GCP结算状态',
        'AI Studio币种',
        'AI Studio原始显示(正=余/负=欠)',
        'AI Studio原币统一余额(正=余/负=欠)',
        'AI Studio折算美元(USD)',
        '账号综合净额(USD)',
        '最近更新时间'
      ]

      const rows = sessionsSnap.sessions.map((s) => {
        const meta = db.accountMeta[s.id]
        const px = meta?.proxyId ? proxyMap.get(meta.proxyId) : undefined
        const b = db.billingLatest[s.id]
        const gCur = resolveGcpCurrency(b)
        const aCur = resolveAisCurrency(b)
        const hasGcp = b?.gcpBalance !== null && b?.gcpBalance !== undefined
        const hasAis = b?.aisBalance !== null && b?.aisBalance !== undefined
        const hasTrial = b?.gcpTrialRemaining !== null && b?.gcpTrialRemaining !== undefined
        const gcpUsd = hasGcp ? convertToUsd(b!.gcpBalance, gCur, rates) : null
        const aisUsd = hasAis ? convertToUsd(b!.aisBalance, aCur, rates) : null
        const trialUsd = hasTrial ? convertToUsd(b!.gcpTrialRemaining, gCur, rates) : null
        const netUsd = hasGcp || hasAis ? ((gcpUsd ?? 0) + (aisUsd ?? 0)).toFixed(2) : ''
        const latestTs = Math.max(b?.gcpCollectedAt ?? 0, b?.aisCollectedAt ?? 0)
        const latestStr = latestTs > 0 ? new Date(latestTs).toLocaleString() : ''

        return [
          s.name,
          meta?.email || '',
          s.note || '',
          formatCsvTextSafeCard(meta?.bankCard),
          s.workspaceId ? (wsMap.get(s.workspaceId) ?? '') : '未分组',
          px ? `${px.country} ${px.host}:${px.port}` : '',
          gCur,
          b?.gcpRawText ?? '',
          hasGcp ? b!.gcpBalance!.toFixed(2) : '',
          gcpUsd !== null ? gcpUsd.toFixed(2) : '',
          hasTrial ? b!.gcpTrialRemaining!.toFixed(2) : '',
          trialUsd !== null ? trialUsd.toFixed(2) : '',
          b?.gcpTrialDaysLeft ?? '',
          b?.gcpBillingStatus ?? '',
          aCur,
          b?.aisRawText ?? '',
          hasAis ? b!.aisBalance!.toFixed(2) : '',
          aisUsd !== null ? aisUsd.toFixed(2) : '',
          netUsd,
          latestStr
        ]
          .map(escapeCsvCell)
          .join(',')
      })

      // 附带 UTF-8 BOM 确保 macOS/Windows Excel 双击打开中文零乱码
      const csvContent = `\uFEFF${header.map(escapeCsvCell).join(',')}\n${rows.join('\n')}\n`
      await writeFile(picked.filePath, csvContent, 'utf8')
      return { ok: true, filePath: picked.filePath, rowCount: rows.length }
    } catch (error) {
      return {
        ok: false,
        error: `导出 CSV 失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  function registerIpc(): void {
    ipcMain.handle(BILLING_CHANNELS.listLatest, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return listLatest()
    })
    ipcMain.handle(BILLING_CHANNELS.listHistory, (e, sessionId?: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return listHistory(sessionId)
    })
    ipcMain.handle(BILLING_CHANNELS.readActivePage, (e, sessionId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return readActivePage(sessionId)
    })
    ipcMain.handle(BILLING_CHANNELS.manualUpsert, (e, payload: ManualUpsertBillingPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return manualUpsert(payload)
    })
    ipcMain.handle(BILLING_CHANNELS.exportCsv, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return exportCsv()
    })
    ipcMain.handle(BILLING_CHANNELS.getExchangeRates, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return getExchangeRates()
    })
    ipcMain.handle(BILLING_CHANNELS.refreshExchangeRates, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return refreshExchangeRates()
    })
    ipcMain.handle(BILLING_CHANNELS.updateExchangeRates, (e, patch: Record<string, number>) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return updateExchangeRates(patch)
    })
  }

  return {
    listLatest,
    listHistory,
    getExchangeRates,
    refreshExchangeRates,
    updateExchangeRates,
    setAutoCollector,
    recordProviderResult,
    readActivePage,
    manualUpsert,
    exportCsv,
    registerIpc
  }
}
