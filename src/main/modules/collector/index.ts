// 模块 7：全自动低并发错峰定时账单采集调度引擎
// 安全与省流特性：
// 1. 复用已登录账号的持久化分区 + 严格走本地代理转发桥与硬熔断（离线/未绑代理 0 字节跳过）；
// 2. 并发控制 (1~5，推荐 2~3) + 随机错峰等待 (15~45s)，采完立刻销毁隐藏采集窗释放内存；
// 3. 后台按 webContentsId 精准拦截图片/字体/媒体/埋点脚本，节省 60%~70% 住宅/移动代理流量且不影响前台显示；
// 4. 遇登录态失效/验证挑战自动停手标黄、绝不死循环重试；本轮结束后汇总推送本地通知与 Webhook 告警。

import { BrowserWindow, Notification, ipcMain, powerMonitor, session } from 'electron'
import { randomBytes } from 'node:crypto'
import {
  COLLECTOR_CHANNELS,
  DEFAULT_COLLECTOR_CONFIG,
  formatCurrencyAmount,
  resolveAisCurrency,
  resolveGcpCurrency,
  type BillingSnapshot,
  type CollectorConfig,
  type CollectorFlaggedItem,
  type CollectorLogEntry,
  type CollectorRunState,
  type CollectorStartPayload,
  type ReadActivePageBillingResult
} from '../../../shared/modules'
import { WINDOW_ID_MAIN } from '../../../shared/browser'
import { WORKSPACE_VIEW_ALL, WORKSPACE_VIEW_UNGROUPED } from '../../../shared/sessions'
import { partitionFor, type SessionBrowserRegistry } from '../../browser/registry'
import { loadSnapshot } from '../../store'
import { assertMainWindowSender } from '../ipc-guard'
import type { CloudDockStorage } from '../storage'
import type { ProxyPoolModule } from '../proxy-pool'
import type { ProxyBridgeService } from '../proxy-bridge'
import type { AntiLeakModule } from '../anti-leak'
import type { BillingLedgerModule } from '../billing'
import type { TelegramNotifyModule } from '../telegram'
import { aiStudioBillingProvider, gcpVtBillingProvider } from './providers'
import {
  extractCreditsFromWebContents,
  inspectBillingPageState
} from './providers/gcp-vt.provider'

const MAX_LOG_ENTRIES = 150
const PAGE_LOAD_TIMEOUT_MS = 30_000
const SPA_SETTLE_MS = 4_000
const HEARTBEAT_INTERVAL_MS = 15_000

const TRACKER_DOMAINS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'googlesyndication.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com'
]

/** 强风控支付/登录域严禁省流拦截，避免在 payments.google.com 触发大量 ERR_BLOCKED_BY_CLIENT 异常客户端特征 */
const BANDWIDTH_EXEMPT_URL_PARTS = [
  'payments.google.com',
  'pay.google.com',
  'accounts.google.com',
  'gstatic.com/payments',
  'gstatic.com/wallet'
]

const DESKTOP_VIEWPORTS: ReadonlyArray<{ width: number; height: number }> = [
  { width: 1440, height: 900 },
  { width: 1536, height: 864 },
  { width: 1366, height: 768 },
  { width: 1600, height: 900 },
  { width: 1920, height: 1080 },
  { width: 1280, height: 800 }
]

const BILLING_ACCOUNT_ID_RE = /^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/i
const BILLING_ACCOUNT_ID_IN_URL_RE = /\/billing\/([A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6})(?:\/|\?|#|$)/i

export function isValidBillingAccountId(id: string | null | undefined): id is string {
  return typeof id === 'string' && BILLING_ACCOUNT_ID_RE.test(id.trim())
}

function extractBillingIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const m = BILLING_ACCOUNT_ID_IN_URL_RE.exec(url)
  return m ? m[1].toUpperCase() : null
}

export function pickDesktopViewportForSeed(seedInt: number): { width: number; height: number } {
  const idx = Math.abs(Math.trunc(seedInt || 0)) % DESKTOP_VIEWPORTS.length
  return DESKTOP_VIEWPORTS[idx]
}

export function shouldBlockBandwidthRequest(url: string, resourceType: string): boolean {
  const lowerUrl = (url || '').toLowerCase()
  if (BANDWIDTH_EXEMPT_URL_PARTS.some((part) => lowerUrl.includes(part))) {
    return false
  }
  if (resourceType === 'image' || resourceType === 'font' || resourceType === 'media') {
    return true
  }
  return TRACKER_DOMAINS.some((d) => lowerUrl.includes(d))
}

export function shuffleCopy<T>(items: readonly T[]): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}

function randomBetween(minMs: number, maxMs: number): number {
  if (maxMs <= minMs) return minMs
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1))
}

export function normalizeCollectorConfig(raw: Partial<CollectorConfig>): CollectorConfig {
  const base = { ...DEFAULT_COLLECTOR_CONFIG, ...raw }
  // 放开定时周期下限至 5 分钟（高频监控由用户自主决定，推荐配合极速 1 页模式）
  base.intervalMinutes = Math.max(5, Math.min(10080, Math.round(base.intervalMinutes || 240)))
  base.concurrency = Math.max(1, Math.min(5, Math.round(base.concurrency || 2)))
  base.jitterMinSec = Math.max(0, Math.min(300, Math.round(base.jitterMinSec ?? 15)))
  base.jitterMaxSec = Math.max(base.jitterMinSec, Math.min(600, Math.round(base.jitterMaxSec ?? 45)))
  base.fastPaymentOnly =
    typeof raw.fastPaymentOnly === 'boolean'
      ? raw.fastPaymentOnly
      : (DEFAULT_COLLECTOR_CONFIG.fastPaymentOnly ?? true)
  base.targetWorkspaceIds = Array.isArray(raw.targetWorkspaceIds)
    ? [
        ...new Set(
          raw.targetWorkspaceIds
            .filter(
              (id): id is string =>
                typeof id === 'string' &&
                id.trim().length > 0 &&
                id.trim() !== WORKSPACE_VIEW_ALL
            )
            .map((id) => id.trim().slice(0, 64))
        )
      ].slice(0, 200)
    : []
  base.lastCompletedRunAt =
    typeof base.lastCompletedRunAt === 'number' && Number.isFinite(base.lastCompletedRunAt)
      ? base.lastCompletedRunAt
      : null
  return base
}

async function applyCdpTimezoneOverride(
  win: BrowserWindow,
  timezoneId: string,
  enabled: boolean
): Promise<() => void> {
  // 仅在启用按代理地区对齐时区时执行；直连或未启用时区同步时不附加 debugger，既更快又零风控痕迹
  if (!enabled || win.isDestroyed() || !timezoneId) return () => undefined
  const dbg = win.webContents.debugger
  let attachedHere = false
  try {
    // Electron 45 中新建的隐藏 BrowserWindow 尚未启动渲染进程，直接 sendCommand('Emulation.setTimezoneOverride')
    // 会永久挂死；必须先加载 about:blank 初始化渲染进程，并对 CDP 指令施加强制 1.5s 超时兜底。
    await Promise.race([
      win.loadURL('about:blank').catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 2000))
    ])
    if (win.isDestroyed()) return () => undefined
    if (!dbg.isAttached()) {
      dbg.attach('1.3')
      attachedHere = true
    }
    const ok = await Promise.race([
      dbg.sendCommand('Emulation.setTimezoneOverride', { timezoneId }).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500))
    ])
    if (!ok && attachedHere && !win.isDestroyed() && dbg.isAttached()) {
      dbg.detach()
      attachedHere = false
    }
  } catch {
    // 忽略不支持或已销毁场景，绝不阻断采集
    if (attachedHere && !win.isDestroyed()) {
      try {
        if (dbg.isAttached()) dbg.detach()
      } catch {
        // ignore
      }
      attachedHere = false
    }
  }
  return () => {
    if (!attachedHere || win.isDestroyed()) return
    try {
      if (dbg.isAttached()) dbg.detach()
    } catch {
      // ignore detach race
    }
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function loadUrlAndWait(
  win: BrowserWindow,
  url: string,
  signal: AbortSignal
): Promise<boolean> {
  if (win.isDestroyed() || signal.aborted) return false
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (!win.isDestroyed()) {
        win.removeListener('closed', onAbort)
        win.webContents.removeListener('did-finish-load', onFinish)
        win.webContents.removeListener('did-fail-load', onFail)
      }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(true), PAGE_LOAD_TIMEOUT_MS)
    const onAbort = (): void => finish(false)
    const onFinish = (): void => finish(true)
    const onFail = (
      _e: Electron.Event,
      errorCode: number,
      _errorDescription: string,
      _validatedURL: string,
      isMainFrame: boolean
    ): void => {
      // 仅关注主帧失败；省流拦截子帧/埋点触发的 -20 (ERR_BLOCKED_BY_CLIENT) 与重定向 -3 (ERR_ABORTED) 均不中断主流程
      if (!isMainFrame || errorCode === -3) return
      finish(false)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    win.once('closed', onAbort)
    win.webContents.on('did-finish-load', onFinish)
    win.webContents.on('did-fail-load', onFail)
    void win.loadURL(url).catch(() => finish(false))
  })
}

export interface CollectorModule {
  getConfig(): Promise<CollectorConfig>
  updateConfig(patch: Partial<CollectorConfig>): Promise<CollectorConfig>
  getState(): CollectorRunState
  startNow(payload?: CollectorStartPayload): Promise<CollectorRunState>
  collectOneAccountNow(sessionId: string): Promise<ReadActivePageBillingResult>
  stop(): CollectorRunState
  clearLogs(): CollectorRunState
  initScheduler(): Promise<void>
  registerIpc(): void
  dispose(): void
}

export function createCollectorModule(deps: {
  storage: CloudDockStorage
  registry?: SessionBrowserRegistry
  proxyPool: ProxyPoolModule
  proxyBridge: ProxyBridgeService
  antiLeak: AntiLeakModule
  billing: BillingLedgerModule
  telegram?: TelegramNotifyModule
  getMainWindow: () => BrowserWindow | null
  onBandwidthHookReleased?: (targetSession: Electron.Session) => void
}): CollectorModule {
  let state: CollectorRunState = {
    running: false,
    startedAt: null,
    finishedAt: null,
    nextScheduledAt: null,
    totalCount: 0,
    processedCount: 0,
    okCount: 0,
    needLoginCount: 0,
    skippedProxyCount: 0,
    failedCount: 0,
    activeAccountNames: [],
    activeSessionIds: [],
    recentLogs: [
      {
        id: 'boot-1',
        ts: Date.now(),
        level: 'info',
        text: '定时采集调度引擎已就绪 · 支持 GCP/VT（负=余/正=欠）与 AI Studio（正=余/负=欠）双平台自动采集'
      }
    ],
    flaggedAccounts: []
  }

  let abortController: AbortController | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let powerResumeListener: (() => void) | null = null
  const activeHiddenWindows = new Set<BrowserWindow>()
  const inFlightManualReads = new Map<string, Promise<ReadActivePageBillingResult>>()
  // 手动连续点击多行「读账单」时的并发限流队列（同时最多 2 个后台隐藏窗，避免 6~9 个谷歌重页面同时挤爆带宽与 CPU）
  const MANUAL_READ_MAX_CONCURRENCY = 2
  let activeManualReadSlots = 0
  const manualReadWaiters: Array<() => void> = []
  const acquireManualReadSlot = async (): Promise<() => void> => {
    if (activeManualReadSlots >= MANUAL_READ_MAX_CONCURRENCY) {
      await new Promise<void>((resolve) => manualReadWaiters.push(resolve))
    }
    activeManualReadSlots += 1
    let released = false
    return () => {
      if (released) return
      released = true
      activeManualReadSlots = Math.max(0, activeManualReadSlots - 1)
      const next = manualReadWaiters.shift()
      if (next) next()
    }
  }
  // 按分区动态挂载省流量拦截：仅在隐藏采集窗存活期间拦截，采集完即摘除，避免常规浏览承担多余 IPC 往返
  const sessionBandwidthIds = new Map<Electron.Session, Set<number>>()

  function clearAllBandwidthHooks(): void {
    for (const targetSession of [...sessionBandwidthIds.keys()]) {
      try {
        targetSession.webRequest.onBeforeRequest(null)
        deps.onBandwidthHookReleased?.(targetSession)
      } catch {
        // ignore if session already destroyed
      }
    }
    sessionBandwidthIds.clear()
  }

  function attachBandwidthHook(targetSession: Electron.Session, wcId: number): void {
    let ids = sessionBandwidthIds.get(targetSession)
    if (!ids) {
      ids = new Set<number>()
      sessionBandwidthIds.set(targetSession, ids)
    }
    const wasEmpty = ids.size === 0
    ids.add(wcId)
    if (!wasEmpty) return
    targetSession.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*'] },
      (details, callback) => {
        const activeIds = sessionBandwidthIds.get(targetSession)
        if (
          activeIds &&
          details.webContentsId !== undefined &&
          activeIds.has(details.webContentsId) &&
          shouldBlockBandwidthRequest(details.url, details.resourceType)
        ) {
          callback({ cancel: true })
          return
        }
        callback({})
      }
    )
  }

  function detachBandwidthHook(targetSession: Electron.Session, wcId: number): void {
    const ids = sessionBandwidthIds.get(targetSession)
    if (!ids) return
    ids.delete(wcId)
    if (ids.size === 0) {
      sessionBandwidthIds.delete(targetSession)
      try {
        targetSession.webRequest.onBeforeRequest(null)
        deps.onBandwidthHookReleased?.(targetSession)
      } catch {
        // ignore if session already destroyed
      }
    }
  }

  function broadcastState(): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(COLLECTOR_CHANNELS.stateChanged, {
        ...state,
        activeAccountNames: [...state.activeAccountNames],
        activeSessionIds: [...(state.activeSessionIds ?? [])],
        recentLogs: [...state.recentLogs],
        flaggedAccounts: [...state.flaggedAccounts]
      })
    }
  }

  function broadcastConfig(cfg: CollectorConfig): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(COLLECTOR_CHANNELS.configChanged, { ...cfg })
    }
  }

  function appendLog(
    level: CollectorLogEntry['level'],
    text: string,
    extra?: { sessionId?: string; accountName?: string }
  ): void {
    const entry: CollectorLogEntry = {
      id: `log-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`,
      ts: Date.now(),
      level,
      sessionId: extra?.sessionId,
      accountName: extra?.accountName,
      text
    }
    state.recentLogs = [...state.recentLogs.slice(-(MAX_LOG_ENTRIES - 1)), entry]
    broadcastState()
  }

  function pushFlagged(item: CollectorFlaggedItem): void {
    const filtered = state.flaggedAccounts.filter((x) => x.sessionId !== item.sessionId)
    state.flaggedAccounts = [item, ...filtered].slice(0, 200)
  }

  function checkAndTriggerDueSchedule(reason: 'heartbeat' | 'resume'): void {
    const cfg = normalizeCollectorConfig(deps.storage.getCached().collectorConfig)
    if (!cfg.enabled) {
      if (state.nextScheduledAt !== null) {
        state.nextScheduledAt = null
        broadcastState()
      }
      return
    }
    if (state.running || state.nextScheduledAt === null) return
    if (Date.now() >= state.nextScheduledAt) {
      const prefix = reason === 'resume' ? '系统休眠唤醒检测到已过采集点' : '定时周期已到'
      appendLog('info', `${prefix}（每 ${cfg.intervalMinutes} 分钟），自动启动新一轮采集队列`)
      // 先清空下次时间，待本轮结束后按墙钟精准顺延下一个周期
      state.nextScheduledAt = null
      broadcastState()
      void startNow(undefined, 'scheduled')
    }
  }

  function ensureWallClockWatchers(): void {
    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        checkAndTriggerDueSchedule('heartbeat')
      }, HEARTBEAT_INTERVAL_MS)
      heartbeatTimer.unref?.()
    }
    if (!powerResumeListener) {
      powerResumeListener = () => {
        setTimeout(() => checkAndTriggerDueSchedule('resume'), 1500)
      }
      try {
        powerMonitor.on('resume', powerResumeListener)
        powerMonitor.on('unlock-screen', powerResumeListener)
      } catch {
        // ignore if powerMonitor unavailable in headless tests
      }
    }
  }

  /**
   * 基于墙钟精确重算下次触发时间：
   * - fromStartup=true 时参考持久化的 lastCompletedRunAt：若已逾期则在 30 秒后自动补采，否则只等剩余时间；
   * - 普通场景（本轮刚跑完或用户开启/更改周期）：按当前时间 + intervalMinutes 精确顺延。
   */
  function rescheduleTimer(opts?: { fromStartup?: boolean }): void {
    const cfg = normalizeCollectorConfig(deps.storage.getCached().collectorConfig)
    if (!cfg.enabled) {
      state.nextScheduledAt = null
      broadcastState()
      return
    }

    ensureWallClockWatchers()
    const intervalMs = cfg.intervalMinutes * 60_000
    const now = Date.now()
    if (opts?.fromStartup && cfg.lastCompletedRunAt && cfg.lastCompletedRunAt > 0) {
      const dueAt = cfg.lastCompletedRunAt + intervalMs
      state.nextScheduledAt = dueAt <= now ? now + 30_000 : dueAt
    } else {
      state.nextScheduledAt = now + intervalMs
    }
    broadcastState()
  }

  /** 综合数据库缓存 + 实时已开标签页 + 持久化会话标签，尽量提前提取 18 位结算账号 ID，省去慢速代理下 /billing 发现跳 */
  async function resolveKnownBillingAccountId(
    sessionId: string,
    cachedBillingId: string | null
  ): Promise<string | null> {
    if (isValidBillingAccountId(cachedBillingId)) {
      return cachedBillingId.trim().toUpperCase()
    }
    const liveSnap = deps.registry?.getSessionSnapshot(sessionId, WINDOW_ID_MAIN)
    if (liveSnap) {
      for (const tab of liveSnap.tabs) {
        const hit = extractBillingIdFromUrl(tab.url)
        if (hit) return hit
      }
    }
    try {
      const storeSnap = await loadSnapshot()
      const sess = storeSnap.sessions.find((s) => s.id === sessionId)
      if (sess) {
        const fromLast = extractBillingIdFromUrl(sess.lastUrl)
        if (fromLast) return fromLast
        for (const tab of sess.tabs ?? []) {
          const hit = extractBillingIdFromUrl(tab.url)
          if (hit) return hit
        }
      }
    } catch {
      // ignore snapshot read race
    }
    return null
  }

  /** 若右侧工作台当前正停在该账号已加载（或加载中）的 /billing/<ID>/payment 页面，直接复用前台只读提取，不另起隐藏窗 */
  async function tryExtractFromForegroundPaymentTab(sessionId: string): Promise<{
    billingId: string | null
    payRes: Awaited<ReturnType<typeof gcpVtBillingProvider.extractFromWebContents>>
  } | null> {
    if (!deps.registry || deps.registry.getActiveSessionId() !== sessionId) return null
    const activeWc = deps.registry.getActiveWebContents(WINDOW_ID_MAIN)
    if (!activeWc || activeWc.isDestroyed()) return null
    const url = activeWc.getURL().toLowerCase()
    if (
      !(
        (url.includes('console.cloud.google.com/billing/') && url.includes('/payment')) ||
        url.includes('payments.google.com')
      )
    ) {
      return null
    }
    let pageState = await inspectBillingPageState(activeWc)
    // 若前台 /payment 刚唤醒仍在拉取跨域 payments iframe，短暂等待最多 4 秒再判，避免无谓重开隐藏窗
    if (!pageState.needLogin && !pageState.hasPaymentIframeReady) {
      const waitEnd = Date.now() + 4_000
      while (!activeWc.isDestroyed() && Date.now() < waitEnd) {
        await new Promise<void>((r) => setTimeout(r, 650))
        if (activeWc.isDestroyed()) return null
        pageState = await inspectBillingPageState(activeWc)
        if (pageState.needLogin || pageState.hasPaymentIframeReady) break
      }
    }
    if (pageState.needLogin || !pageState.hasPaymentIframeReady) return null
    const payRes = await gcpVtBillingProvider.extractFromWebContents(activeWc)
    if (!payRes.ok && !payRes.companionAiStudio?.ok) return null
    const resolvedId =
      (isValidBillingAccountId(payRes.billingAccountId) ? payRes.billingAccountId.trim().toUpperCase() : null) ||
      (isValidBillingAccountId(pageState.billingAccountId) ? pageState.billingAccountId.trim().toUpperCase() : null) ||
      extractBillingIdFromUrl(activeWc.getURL())
    return { billingId: resolvedId, payRes }
  }

  /**
   * 轻量化加载付款页：
   * 1. 若已缓存或从现有标签中提取到 18 位 billingAccountId，直达 /billing/<ID>/payment（省去 /billing 入口跳转，不硬编码 ?hl=zh-CN）；
   * 2. 若未缓存或缓存失效（如账号换绑/关闭），自动回退一次 /billing 入口发现并刷新缓存 ID；
   * 3. 根据当前会话是否挂载代理自动放宽等待窗口，兼容 1~2 秒 RTT 住宅静态代理。
   */
  async function loadPaymentPageWithCache(
    hiddenWin: BrowserWindow,
    cachedBillingId: string | null,
    signal: AbortSignal,
    opts?: { slowProxy?: boolean }
  ): Promise<
    | {
        kind: 'payment_ready'
        billingId: string
        usedCache: boolean
        payRes: Awaited<ReturnType<typeof gcpVtBillingProvider.extractFromWebContents>>
      }
    | { kind: 'need_login'; href: string }
    | { kind: 'no_billing_id'; loadFailed?: boolean; diagDetail?: string }
  > {
    const slowProxy = Boolean(opts?.slowProxy)
    const discoveryWaitMs = slowProxy ? 26_000 : 14_000
    const paymentIframeWaitMs = slowProxy ? 30_000 : 16_000
    const secondIframeSettleMs = slowProxy ? 4_000 : 1_500

    const tryDirectPayment = async (
      billingId: string
    ): Promise<
      | { ok: true; payRes: Awaited<ReturnType<typeof gcpVtBillingProvider.extractFromWebContents>> }
      | { ok: false; needLogin: boolean; href: string; diagDetail?: string }
    > => {
      // 不再硬编码 ?hl=zh-CN，自然跟随当前会话 Accept-Language / 代理地区语言
      const payUrl = `https://console.cloud.google.com/billing/${billingId}/payment`
      const payLoaded = await loadUrlAndWait(hiddenWin, payUrl, signal)
      if (!payLoaded || signal.aborted || hiddenWin.isDestroyed()) {
        return { ok: false, needLogin: false, href: payUrl, diagDetail: '付款页主帧加载失败或超时' }
      }
      const payWaitStart = Date.now()
      let payState = await inspectBillingPageState(hiddenWin.webContents)
      while (
        !signal.aborted &&
        !hiddenWin.isDestroyed() &&
        !payState.needLogin &&
        !payState.hasPaymentIframeReady &&
        !payState.noBillingAccount &&
        Date.now() - payWaitStart < paymentIframeWaitMs
      ) {
        await abortableSleep(randomBetween(650, 880), signal)
        if (signal.aborted || hiddenWin.isDestroyed()) break
        payState = await inspectBillingPageState(hiddenWin.webContents)
      }
      if (payState.needLogin) {
        return { ok: false, needLogin: true, href: payState.href || payUrl }
      }
      if (!payState.hasPaymentIframeReady || signal.aborted || hiddenWin.isDestroyed()) {
        return {
          ok: false,
          needLogin: false,
          href: payState.href || payUrl,
          diagDetail: `等待 /payment 支付子帧就绪超时（${Math.round(paymentIframeWaitMs / 1000)}s，检测到支付子帧 ${payState.paymentFrameCount} 个）`
        }
      }
      // 等待可能存在的第二个 embedded_landing_page iframe（AI Studio 预付款）渲染稳态；若已满 2 帧则提前结束
      const settleDeadline = Date.now() + secondIframeSettleMs
      while (
        !signal.aborted &&
        !hiddenWin.isDestroyed() &&
        payState.readyPaymentFrameCount < 2 &&
        Date.now() < settleDeadline
      ) {
        await abortableSleep(randomBetween(550, 800), signal)
        if (signal.aborted || hiddenWin.isDestroyed()) break
        payState = await inspectBillingPageState(hiddenWin.webContents)
      }
      if (signal.aborted || hiddenWin.isDestroyed()) {
        return { ok: false, needLogin: false, href: payUrl }
      }
      const payRes = await gcpVtBillingProvider.extractFromWebContents(hiddenWin.webContents)
      return {
        ok: true,
        payRes: {
          ...payRes,
          billingAccountId: payRes.billingAccountId || billingId
        }
      }
    }

    // 路径 A：命中已缓存/已打开标签中的 18 位结算账号 ID → 直达 /payment（仅打开 1 页）
    if (isValidBillingAccountId(cachedBillingId)) {
      const cleanId = cachedBillingId.trim().toUpperCase()
      const direct = await tryDirectPayment(cleanId)
      if (direct.ok) {
        return {
          kind: 'payment_ready',
          billingId: cleanId,
          usedCache: true,
          payRes: direct.payRes
        }
      }
      if (direct.needLogin) {
        return { kind: 'need_login', href: direct.href }
      }
      if (signal.aborted || hiddenWin.isDestroyed()) {
        return { kind: 'no_billing_id', diagDetail: direct.diagDetail }
      }
    }

    // 路径 B：首次采集或缓存未命中 → 访问 /billing 发现 18 位结算账号 ID 后再进 /payment
    const loaded = await loadUrlAndWait(hiddenWin, gcpVtBillingProvider.defaultUrl, signal)
    if (signal.aborted || !loaded || hiddenWin.isDestroyed()) {
      return { kind: 'no_billing_id', loadFailed: !loaded, diagDetail: '结算入口 /billing 加载失败' }
    }
    let discovery = await inspectBillingPageState(hiddenWin.webContents)
    const waitStart = Date.now()
    while (
      !signal.aborted &&
      !hiddenWin.isDestroyed() &&
      !discovery.needLogin &&
      !discovery.billingAccountId &&
      !discovery.noBillingAccount &&
      Date.now() - waitStart < discoveryWaitMs
    ) {
      await abortableSleep(randomBetween(620, 860), signal)
      if (signal.aborted || hiddenWin.isDestroyed()) break
      discovery = await inspectBillingPageState(hiddenWin.webContents)
    }

    if (discovery.needLogin) {
      return { kind: 'need_login', href: discovery.href }
    }
    if (!discovery.billingAccountId || signal.aborted || hiddenWin.isDestroyed()) {
      return {
        kind: 'no_billing_id',
        diagDetail: `在 /billing 等待结算账号 ID 超时（${Math.round(discoveryWaitMs / 1000)}s）`
      }
    }

    const discoveredId = discovery.billingAccountId.trim().toUpperCase()
    const directAfterDiscovery = await tryDirectPayment(discoveredId)
    if (directAfterDiscovery.ok) {
      return {
        kind: 'payment_ready',
        billingId: discoveredId,
        usedCache: false,
        payRes: directAfterDiscovery.payRes
      }
    }
    if (directAfterDiscovery.needLogin) {
      return { kind: 'need_login', href: directAfterDiscovery.href }
    }
    return { kind: 'no_billing_id', diagDetail: directAfterDiscovery.diagDetail }
  }

  async function collectSingleAccount(
    sessionId: string,
    accountName: string,
    cfg: CollectorConfig,
    signal: AbortSignal
  ): Promise<void> {
    if (signal.aborted) return

    // 1. 检查代理与硬熔断（离线/未绑代理直接跳过；若该窗口由用户主动开了直连豁免，尊重用户选择不强制一账号一 IP）
    const { proxy, killSwitchEnabled } = deps.proxyPool.resolveSessionUpstream(sessionId)
    if (killSwitchEnabled && (!proxy || !proxy.enabled || proxy.status === 'offline')) {
      state.skippedProxyCount += 1
      const detail = !proxy ? '未绑定代理 IP' : `代理 ${proxy.host} 已离线或禁用`
      pushFlagged({
        sessionId,
        name: accountName,
        reason: 'proxy_offline',
        detail,
        ts: Date.now()
      })
      appendLog('err', `[跳过·熔断] ${accountName} — ${detail}，已阻断直连`, {
        sessionId,
        accountName
      })
      return
    }

    // 2. 应用代理桥 + WebRTC/语言防泄漏 + 按账号固定桌面分辨率与代理时区
    await deps.proxyBridge.applyForSession(sessionId)
    deps.antiLeak.applyForSession(sessionId)
    const env = deps.antiLeak.getSessionEnv(sessionId)
    const viewport = pickDesktopViewportForSeed(env.fingerprintSeedInt)
    const cachedBillingId = await resolveKnownBillingAccountId(
      sessionId,
      deps.storage.getCached().billingLatest[sessionId]?.gcpBillingAccountId ?? null
    )
    const fastMode = Boolean(cfg.fastPaymentOnly)
    const slowProxy = Boolean(proxy)

    // 极速模式下，若前台工作台正好已打开该账号的 /payment 页，直接只读复用（零代理重复拉取、秒出结果）
    if (fastMode && (cfg.collectGcpVt || cfg.collectAiStudio) && !signal.aborted) {
      const fgHit = await tryExtractFromForegroundPaymentTab(sessionId)
      if (fgHit) {
        let fgOk = false
        if (cfg.collectGcpVt && fgHit.payRes.ok) {
          const savedGcp = await deps.billing.recordProviderResult(
            sessionId,
            { ...fgHit.payRes, billingAccountId: fgHit.billingId || fgHit.payRes.billingAccountId },
            'scheduled'
          )
          fgOk = true
          const gCur = resolveGcpCurrency(savedGcp)
          const balText =
            savedGcp.gcpBalance !== null
              ? savedGcp.gcpBalance < 0
                ? `欠${formatCurrencyAmount(Math.abs(savedGcp.gcpBalance), gCur, { compact: true })}`
                : `余${formatCurrencyAmount(savedGcp.gcpBalance, gCur, { compact: true })}`
              : '无余额字段'
          appendLog(
            'ok',
            `[前台复用·极速] ${accountName} [${gCur}] | 原值 ${fgHit.payRes.rawText ?? '—'} → ${balText}`,
            { sessionId, accountName }
          )
        }
        if (cfg.collectAiStudio && fgHit.payRes.companionAiStudio?.ok) {
          const savedAis = await deps.billing.recordProviderResult(
            sessionId,
            { ...fgHit.payRes.companionAiStudio, billingAccountId: fgHit.billingId },
            'scheduled'
          )
          fgOk = true
          const aCur = resolveAisCurrency(savedAis)
          const balText =
            savedAis.aisBalance !== null
              ? savedAis.aisBalance < 0
                ? `欠${formatCurrencyAmount(Math.abs(savedAis.aisBalance), aCur, { compact: true })}`
                : `余${formatCurrencyAmount(savedAis.aisBalance, aCur, { compact: true })}`
              : '无余额字段'
          appendLog(
            'ok',
            `[AI Studio预付·前台] ${accountName} [${aCur}] | 原值 ${fgHit.payRes.companionAiStudio.rawText ?? '—'} → ${balText}`,
            { sessionId, accountName }
          )
        }
        if (fgOk) {
          state.okCount += 1
          return
        }
      }
    }

    const partition = partitionFor(sessionId)
    const targetSession = session.fromPartition(partition)

    const hiddenWin = new BrowserWindow({
      show: false,
      width: viewport.width,
      height: viewport.height,
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false
      }
    })
    activeHiddenWindows.add(hiddenWin)
    const wcId = hiddenWin.webContents.id
    if (cfg.saveBandwidth) {
      attachBandwidthHook(targetSession, wcId)
    }

    // 单号硬超时（直连 55s / 代理 85s）并与本轮中止信号联动：超时立即销毁隐藏窗，彻底杜绝单号卡死拖垮整批队列
    const accountController = new AbortController()
    const accountSignal = accountController.signal
    const onParentAbort = (): void => {
      accountController.abort()
      if (!hiddenWin.isDestroyed()) hiddenWin.destroy()
    }
    if (signal.aborted) onParentAbort()
    else signal.addEventListener('abort', onParentAbort, { once: true })
    const accountTimeoutMs = slowProxy ? 85_000 : 55_000
    const accountTimeout = setTimeout(() => {
      accountController.abort()
      if (!hiddenWin.isDestroyed()) hiddenWin.destroy()
    }, accountTimeoutMs)

    const detachTimezone = await applyCdpTimezoneOverride(hiddenWin, env.timezone, env.geoSynced)

    let gotSuccess = false
    let gotAiStudioFromPayment = false
    let hitNeedLogin = false

    try {
      // 3A. 采集谷歌云 (GCP / VT 结算 + 内嵌 AI Studio Cloud Prepay 预付费；非极速模式顺带采集赠金)
      if ((cfg.collectGcpVt || cfg.collectAiStudio) && !accountSignal.aborted) {
        const payOutcome = await loadPaymentPageWithCache(hiddenWin, cachedBillingId, accountSignal, {
          slowProxy
        })

        if (payOutcome.kind === 'need_login') {
          hitNeedLogin = true
          state.needLoginCount += 1
          await deps.billing.recordProviderResult(
            sessionId,
            {
              ok: false,
              platform: 'gcp_vt',
              pageUrl: payOutcome.href,
              currency: 'USD',
              rawText: null,
              rawAmount: null,
              needLogin: true,
              error: '检测到 Google 登录页面，请先在此窗口完成登录'
            },
            'scheduled'
          )
          pushFlagged({
            sessionId,
            name: accountName,
            reason: 'need_login',
            detail: 'GCP 登录态过期或未登录，已停手等待人工确认',
            ts: Date.now()
          })
          appendLog('warn', `[停手·待人工] ${accountName} — GCP 未登录或登录态过期`, {
            sessionId,
            accountName
          })
        } else if (payOutcome.kind === 'payment_ready' && !accountSignal.aborted && !hiddenWin.isDestroyed()) {
          const { billingId, payRes, usedCache } = payOutcome

          // 非极速模式：顺手直达 /billing/<ID>/credits 读取免费试用 / 促销赠金剩余金额与天数
          let creditsInfo: Awaited<ReturnType<typeof extractCreditsFromWebContents>> | null = null
          if (!fastMode && cfg.collectGcpVt && !accountSignal.aborted && !hiddenWin.isDestroyed()) {
            const creditsUrl = `https://console.cloud.google.com/billing/${billingId}/credits`
            const credLoaded = await loadUrlAndWait(hiddenWin, creditsUrl, accountSignal)
            if (credLoaded && !accountSignal.aborted && !hiddenWin.isDestroyed()) {
              await abortableSleep(randomBetween(2600, 3600), accountSignal)
              if (!accountSignal.aborted && !hiddenWin.isDestroyed()) {
                creditsInfo = await extractCreditsFromWebContents(hiddenWin.webContents)
              }
            }
          }

          if (cfg.collectGcpVt) {
            const mergedGcpRes = {
              ...payRes,
              billingAccountId: billingId,
              trialRemaining:
                creditsInfo?.found && creditsInfo.trialRemaining !== null
                  ? creditsInfo.trialRemaining
                  : (payRes.trialRemaining ?? null),
              trialDaysLeft: creditsInfo?.trialDaysLeft ?? payRes.trialDaysLeft ?? null
            }
            const savedGcp = await deps.billing.recordProviderResult(
              sessionId,
              mergedGcpRes,
              'scheduled'
            )
            if (mergedGcpRes.ok) {
              gotSuccess = true
              if (mergedGcpRes.billingStatus === 'Suspended') {
                pushFlagged({
                  sessionId,
                  name: accountName,
                  reason: 'suspended',
                  detail: '检测到谷歌云结算账户已被暂停 (Suspended)',
                  ts: Date.now()
                })
              }
              const gCur = resolveGcpCurrency(savedGcp)
              const balText =
                savedGcp.gcpBalance !== null
                  ? savedGcp.gcpBalance < 0
                    ? `欠${formatCurrencyAmount(Math.abs(savedGcp.gcpBalance), gCur, { compact: true })}`
                    : `余${formatCurrencyAmount(savedGcp.gcpBalance, gCur, { compact: true })}`
                  : '无余额字段'
              const trialText =
                savedGcp.gcpTrialRemaining !== null
                  ? ` | 赠金余${formatCurrencyAmount(savedGcp.gcpTrialRemaining, gCur, { compact: true })}${savedGcp.gcpTrialDaysLeft !== null ? `(${savedGcp.gcpTrialDaysLeft}天)` : ''}`
                  : ''
              const modeTag = fastMode ? (usedCache ? '极速1页·命中缓存' : '极速1页') : 'GCP成功'
              appendLog(
                'ok',
                `[${modeTag}] ${accountName} [${gCur}] | 原值 ${mergedGcpRes.rawText ?? '—'} → ${balText}${trialText}`,
                { sessionId, accountName }
              )
            } else {
              appendLog(
                'warn',
                `[GCP未读到] ${accountName} — ${mergedGcpRes.error || '付款页未识别余额'}`,
                { sessionId, accountName }
              )
            }
          }

          // 若在 /payment 页直接抓到了同页嵌套的「预付款 - AI Studio (Cloud Prepay)」，立刻落库！
          if (cfg.collectAiStudio && payRes.companionAiStudio?.ok) {
            const savedAis = await deps.billing.recordProviderResult(
              sessionId,
              { ...payRes.companionAiStudio, billingAccountId: billingId },
              'scheduled'
            )
            gotSuccess = true
            gotAiStudioFromPayment = true
            const aCur = resolveAisCurrency(savedAis)
            const balText =
              savedAis.aisBalance !== null
                ? savedAis.aisBalance < 0
                  ? `欠${formatCurrencyAmount(Math.abs(savedAis.aisBalance), aCur, { compact: true })}`
                  : `余${formatCurrencyAmount(savedAis.aisBalance, aCur, { compact: true })}`
                : '无余额字段'
            appendLog(
              'ok',
              `[AI Studio预付成功] ${accountName} [${aCur}] | 原值 ${payRes.companionAiStudio.rawText ?? '—'} → ${balText}`,
              { sessionId, accountName }
            )
          }
        } else if (cfg.collectGcpVt && !accountSignal.aborted && !hiddenWin.isDestroyed()) {
          // 未找到 18 位结算账号 ID 或支付子帧超时（例如代理延迟过高或尚未开通结算账号）
          const res = await gcpVtBillingProvider.extractFromWebContents(hiddenWin.webContents)
          await deps.billing.recordProviderResult(sessionId, res, 'scheduled')
          const diagNote =
            payOutcome.kind === 'no_billing_id' && payOutcome.diagDetail
              ? `（${payOutcome.diagDetail}）`
              : ''
          appendLog(
            'warn',
            `[GCP跳过] ${accountName} — ${res.error || '未找到已开通的 GCP 结算账号'}${diagNote}`,
            { sessionId, accountName }
          )
        }
      }

      // 若已掉登录且启用了遇验证自动停手，则跳过 AI Studio 避免重复触发风控
      if (hitNeedLogin && cfg.stopOnAuthChallenge) {
        return
      }

      // 3B. 非极速模式下，若 /payment 页未包含 Cloud Prepay 预付费子帧，再尝试访问 AI Studio 消费页兜底
      if (!fastMode && cfg.collectAiStudio && !gotAiStudioFromPayment && !accountSignal.aborted) {
        const loaded = await loadUrlAndWait(hiddenWin, aiStudioBillingProvider.defaultUrl, accountSignal)
        if (!accountSignal.aborted && loaded && !hiddenWin.isDestroyed()) {
          await abortableSleep(randomBetween(3200, SPA_SETTLE_MS + 600), accountSignal)
          if (!accountSignal.aborted && !hiddenWin.isDestroyed()) {
            const res = await aiStudioBillingProvider.extractFromWebContents(hiddenWin.webContents)
            const saved = await deps.billing.recordProviderResult(sessionId, res, 'scheduled', {
              // 若该账号 GCP 已采集成功，纯 GCP 号没有独立 AI Studio 预付余额属于正常，不覆盖成功态为报错
              silentError: gotSuccess && !res.needLogin
            })
            if (res.needLogin) {
              if (!hitNeedLogin) {
                hitNeedLogin = true
                state.needLoginCount += 1
              }
              pushFlagged({
                sessionId,
                name: accountName,
                reason: 'need_login',
                detail: res.error || 'AI Studio 登录态失效，已自动停手',
                ts: Date.now()
              })
              appendLog('warn', `[停手·待人工] ${accountName} — AI Studio 需人工登录`, {
                sessionId,
                accountName
              })
            } else if (res.ok) {
              gotSuccess = true
              const aCur = resolveAisCurrency(saved)
              const balText =
                saved.aisBalance !== null
                  ? saved.aisBalance < 0
                    ? `欠${formatCurrencyAmount(Math.abs(saved.aisBalance), aCur, { compact: true })}`
                    : `余${formatCurrencyAmount(saved.aisBalance, aCur, { compact: true })}`
                  : '无余额字段'
              appendLog(
                'ok',
                `[AI Studio成功] ${accountName} [${aCur}] | 原值 ${res.rawText ?? '—'} → ${balText}`,
                { sessionId, accountName }
              )
            } else if (!gotSuccess) {
              appendLog(
                'warn',
                `[AI Studio未读到] ${accountName} — ${res.error || '未识别余额'}`,
                { sessionId, accountName }
              )
            } else {
              appendLog(
                'info',
                `[AI Studio无独立预付余额] ${accountName} — 该账号当前仅使用 GCP 后付费，未开通 AI Studio 预付钱包`,
                { sessionId, accountName }
              )
            }
          }
        }
      }

      if (gotSuccess) {
        state.okCount += 1
      } else if (!hitNeedLogin && !signal.aborted) {
        state.failedCount += 1
        pushFlagged({
          sessionId,
          name: accountName,
          reason: 'error',
          detail: '未能读取到 GCP 或 AI Studio 有效账单金额，建议人工打开检查页面',
          ts: Date.now()
        })
      }
    } finally {
      clearTimeout(accountTimeout)
      signal.removeEventListener('abort', onParentAbort)
      detachTimezone()
      if (cfg.saveBandwidth) detachBandwidthHook(targetSession, wcId)
      activeHiddenWindows.delete(hiddenWin)
      if (!hiddenWin.isDestroyed()) {
        hiddenWin.destroy()
      }
    }
  }

  async function notifyRoundSummary(
    trigger: 'scheduled' | 'manual_batch',
    targetSessionIds?: string[]
  ): Promise<void> {
    const db = deps.storage.getCached()
    const targetSet =
      Array.isArray(targetSessionIds) && targetSessionIds.length > 0
        ? new Set(targetSessionIds)
        : null
    let debtAccounts = 0
    for (const [sid, snap] of Object.entries(db.billingLatest)) {
      if (targetSet && !targetSet.has(sid)) continue
      const hasDebt =
        (snap.gcpBalance !== null && snap.gcpBalance < 0) ||
        (snap.aisBalance !== null && snap.aisBalance < 0)
      if (hasDebt) debtAccounts += 1
    }

    const summaryText = `${db.settings.appName} 本轮采集完成：共 ${state.totalCount} 账号，成功 ${state.okCount}，待人工 ${state.needLoginCount}，代理离线跳过 ${state.skippedProxyCount}，未读到 ${state.failedCount}。欠费账号：${debtAccounts} 个`

    try {
      if (Notification.isSupported()) {
        new Notification({
          title: `${db.settings.appName} 定时账单采集完成`,
          body: summaryText
        }).show()
      }
    } catch {
      // ignore desktop notification failure
    }

    if (deps.telegram) {
      try {
        const tgRes = await deps.telegram.notifyCollectionCompleted({
          trigger,
          totalCount: state.totalCount,
          okCount: state.okCount,
          needLoginCount: state.needLoginCount,
          skippedProxyCount: state.skippedProxyCount,
          failedCount: state.failedCount,
          flaggedAccounts: [...state.flaggedAccounts],
          targetSessionIds
        })
        const sentParts: string[] = []
        if (tgRes.summarySent > 0) sentParts.push(`汇总×${tgRes.summarySent}`)
        if (tgRes.debtAlertSent > 0) sentParts.push(`欠费预警×${tgRes.debtAlertSent}`)
        if (tgRes.anomalySent > 0) sentParts.push(`异常提醒×${tgRes.anomalySent}`)
        if (sentParts.length > 0) {
          appendLog('ok', `[Telegram] 已推送 ${sentParts.join(' · ')}`)
        }
        if (tgRes.errors.length > 0) {
          appendLog('warn', `[Telegram] 部分推送失败：${tgRes.errors.join('；')}`)
        }
      } catch (error) {
        appendLog(
          'warn',
          `[Telegram] 推送异常：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  async function startNow(
    payload?: CollectorStartPayload,
    trigger: 'scheduled' | 'manual_batch' = 'manual_batch'
  ): Promise<CollectorRunState> {
    if (state.running) return getState()
    const db = await deps.storage.load()
    const cfg = normalizeCollectorConfig(db.collectorConfig)
    if (!cfg.collectGcpVt && !cfg.collectAiStudio) {
      appendLog('warn', '未勾选任何采集平台（GCP/VT 或 AI Studio），已取消启动')
      return getState()
    }

    const sessionsSnap = await loadSnapshot()
    const totalAllSessions = sessionsSnap.sessions.length
    const wsNameMap = new Map(sessionsSnap.workspaces.map((w) => [w.id, w.name]))
    let targets = sessionsSnap.sessions
    let scopeLabel = '全量账号'

    const filterByWorkspaceIds = (wsIds: string[]): void => {
      const cleanIds = [
        ...new Set(wsIds.filter((id) => typeof id === 'string' && id && id !== WORKSPACE_VIEW_ALL))
      ]
      if (cleanIds.length === 0) return
      const idSet = new Set(cleanIds)
      targets = targets.filter((s) =>
        s.workspaceId === null ? idSet.has(WORKSPACE_VIEW_UNGROUPED) : idSet.has(s.workspaceId)
      )
      const names = cleanIds.map((id) =>
        id === WORKSPACE_VIEW_UNGROUPED ? '未分组' : (wsNameMap.get(id) ?? id)
      )
      scopeLabel = `指定分组[${names.join('、')}]`
    }

    if (Array.isArray(payload?.sessionIds) && payload.sessionIds.length > 0) {
      const set = new Set(payload.sessionIds)
      targets = targets.filter((s) => set.has(s.id))
      scopeLabel = `手动筛选(${targets.length}个)`
    } else if (Array.isArray(payload?.workspaceIds)) {
      filterByWorkspaceIds(payload.workspaceIds)
    } else if (payload?.workspaceId) {
      if (payload.workspaceId !== WORKSPACE_VIEW_ALL) {
        filterByWorkspaceIds([payload.workspaceId])
      }
    } else if (Array.isArray(cfg.targetWorkspaceIds) && cfg.targetWorkspaceIds.length > 0) {
      // 定时自动采集与默认一键启动均严格遵守持久化的目标分组范围，自动跳过其余无关账号
      filterByWorkspaceIds(cfg.targetWorkspaceIds)
    }

    if (targets.length === 0) {
      appendLog(
        'warn',
        `当前采集范围（${scopeLabel}）下没有可采集的谷歌账号窗口（总账号 ${totalAllSessions} 个），已跳过本轮采集`
      )
      return getState()
    }

    abortController = new AbortController()
    const signal = abortController.signal

    state = {
      ...state,
      running: true,
      startedAt: Date.now(),
      finishedAt: null,
      totalCount: targets.length,
      processedCount: 0,
      okCount: 0,
      needLoginCount: 0,
      skippedProxyCount: 0,
      failedCount: 0,
      activeAccountNames: [],
      activeSessionIds: [],
      flaggedAccounts: []
    }
    appendLog(
      'info',
      `开始新一轮错峰采集：范围=${scopeLabel}（命中 ${targets.length}/${totalAllSessions} 个账号） | 模式=${cfg.fastPaymentOnly ? '极速1页(仅付款页)' : '完整模式(付款+赠金+AI Studio)'} | 并发=${cfg.concurrency} | 间隔=${cfg.jitterMinSec}~${cfg.jitterMaxSec}s`
    )

    // 每轮随机洗牌采集顺序，避免固定机械顺序触发风控特征
    const queue = shuffleCopy(targets.map((s) => ({ id: s.id, name: s.name })))
    const workerCount = Math.min(cfg.concurrency, queue.length)

    void (async () => {
      try {
        const workers = Array.from({ length: workerCount }, async () => {
          while (queue.length > 0 && !signal.aborted) {
            const job = queue.shift()
            if (!job) break
            state.activeAccountNames = [...state.activeAccountNames, job.name]
            state.activeSessionIds = [...(state.activeSessionIds ?? []), job.id]
            broadcastState()
            try {
              await collectSingleAccount(job.id, job.name, cfg, signal)
            } catch (error) {
              state.failedCount += 1
              appendLog(
                'err',
                `[异常] ${job.name} — ${error instanceof Error ? error.message : String(error)}`,
                { sessionId: job.id, accountName: job.name }
              )
            } finally {
              state.activeAccountNames = state.activeAccountNames.filter((n) => n !== job.name)
              state.activeSessionIds = (state.activeSessionIds ?? []).filter((id) => id !== job.id)
              state.processedCount += 1
              broadcastState()
            }

            // 账号间随机错峰等待
            if (queue.length > 0 && !signal.aborted && cfg.jitterMaxSec > 0) {
              const span = Math.max(0, cfg.jitterMaxSec - cfg.jitterMinSec)
              const waitSec = cfg.jitterMinSec + Math.floor(Math.random() * (span + 1))
              if (waitSec > 0) {
                appendLog('info', `防风控错峰等待 ${waitSec}s 后继续采集下一账号（剩余 ${queue.length} 个）…`)
                await abortableSleep(waitSec * 1000, signal)
              }
            }
          }
        })

        await Promise.all(workers)
      } finally {
        const wasAborted = signal.aborted
        state.running = false
        state.finishedAt = Date.now()
        state.activeAccountNames = []
        state.activeSessionIds = []
        abortController = null
        appendLog(
          'info',
          wasAborted
            ? `采集队列已手动中止（已处理 ${state.processedCount}/${state.totalCount}）`
            : `本轮采集完成：成功 ${state.okCount} · 停手待人工 ${state.needLoginCount} · 代理离线跳过 ${state.skippedProxyCount} · 未读到 ${state.failedCount}`
        )
        if (!wasAborted) {
          const completedAt = Date.now()
          await deps.storage.mutate((db) => {
            db.collectorConfig = normalizeCollectorConfig({
              ...db.collectorConfig,
              lastCompletedRunAt: completedAt
            })
          })
          await notifyRoundSummary(
            trigger,
            targets.map((t) => t.id)
          )
        }
        rescheduleTimer()
      }
    })()

    return getState()
  }

  function stop(): CollectorRunState {
    if (abortController) {
      abortController.abort()
    }
    for (const win of [...activeHiddenWindows]) {
      if (!win.isDestroyed()) win.destroy()
    }
    activeHiddenWindows.clear()
    clearAllBandwidthHooks()
    state.activeAccountNames = []
    state.activeSessionIds = []
    broadcastState()
    return getState()
  }

  function clearLogs(): CollectorRunState {
    state.recentLogs = []
    broadcastState()
    return getState()
  }

  async function getConfig(): Promise<CollectorConfig> {
    const db = await deps.storage.load()
    return normalizeCollectorConfig(db.collectorConfig)
  }

  async function updateConfig(patch: Partial<CollectorConfig>): Promise<CollectorConfig> {
    const prev = normalizeCollectorConfig(deps.storage.getCached().collectorConfig)
    const updated = await deps.storage.mutate((db) => {
      db.collectorConfig = normalizeCollectorConfig({ ...db.collectorConfig, ...patch })
      return { ...db.collectorConfig }
    })
    broadcastConfig(updated)
    // 仅当开关或定时周期真正变化时才重算下次触发时间，改 Webhook/并发/阈值绝不重置倒计时
    if (prev.enabled !== updated.enabled || prev.intervalMinutes !== updated.intervalMinutes) {
      rescheduleTimer()
    }
    return updated
  }

  function getState(): CollectorRunState {
    return {
      ...state,
      activeAccountNames: [...state.activeAccountNames],
      activeSessionIds: [...(state.activeSessionIds ?? [])],
      recentLogs: [...state.recentLogs],
      flaggedAccounts: [...state.flaggedAccounts]
    }
  }

  async function initScheduler(): Promise<void> {
    // 必须先等待持久化库落盘加载完毕，再恢复定时守护（修复重启后读到默认 enabled=false 的 Bug）
    await deps.storage.load()
    rescheduleTimer({ fromStartup: true })
  }

  /** 单号全自动后台直读：无论当前前台停在哪个页面，静默依次访问 GCP 结算/付款/赠金与 AI Studio 读取并入库 */
  function collectOneAccountNow(sessionId: string): Promise<ReadActivePageBillingResult> {
    if (!sessionId) {
      return Promise.resolve({ ok: false, sessionId: '', error: '请先选中一个谷歌账号窗口' })
    }
    const existing = inFlightManualReads.get(sessionId)
    if (existing) return existing

    const run = (async (): Promise<ReadActivePageBillingResult> => {
      const db = await deps.storage.load()
      const cfg = normalizeCollectorConfig(db.collectorConfig)
      const snap = await loadSnapshot()
      const sessionItem = snap.sessions.find((s) => s.id === sessionId)
      const accountName = sessionItem?.name || sessionId

      // 1. 代理与硬熔断检查
      const { proxy, killSwitchEnabled } = deps.proxyPool.resolveSessionUpstream(sessionId)
      if (killSwitchEnabled && (!proxy || !proxy.enabled || proxy.status === 'offline')) {
        const detail = !proxy
          ? '该账号未绑定代理 IP 且已开启断连硬熔断，请先绑定代理或在「设置」中关闭硬熔断'
          : `代理 ${proxy.host} 已离线或禁用且开启硬熔断，请换绑在线代理后再读账单`
        appendLog('warn', `[单号直读·熔断] ${accountName} — ${detail}`, { sessionId, accountName })
        return { ok: false, sessionId, error: detail }
      }

      await deps.proxyBridge.applyForSession(sessionId)
      deps.antiLeak.applyForSession(sessionId)
      const env = deps.antiLeak.getSessionEnv(sessionId)
      const viewport = pickDesktopViewportForSeed(env.fingerprintSeedInt)
      const cachedBillingId = await resolveKnownBillingAccountId(
        sessionId,
        db.billingLatest[sessionId]?.gcpBillingAccountId ?? null
      )
      const slowProxy = Boolean(proxy)

      // 优先检查前台工作台是否正好停在该账号已加载好的 /payment 页：若命中则直接复读前台，避免重复开窗请求 payments.google.com
      const fgHit = await tryExtractFromForegroundPaymentTab(sessionId)
      if (fgHit) {
        let fgSnap: BillingSnapshot | null = null
        let fgGcpOk = false
        let fgAisOk = false
        if (fgHit.payRes.ok) {
          fgSnap = await deps.billing.recordProviderResult(
            sessionId,
            { ...fgHit.payRes, billingAccountId: fgHit.billingId || fgHit.payRes.billingAccountId },
            'manual_read'
          )
          fgGcpOk = true
        }
        if (fgHit.payRes.companionAiStudio?.ok) {
          fgSnap = await deps.billing.recordProviderResult(
            sessionId,
            { ...fgHit.payRes.companionAiStudio, billingAccountId: fgHit.billingId },
            'manual_read'
          )
          fgAisOk = true
        }
        if ((fgGcpOk || fgAisOk) && fgSnap) {
          const gCur = resolveGcpCurrency(fgSnap)
          const aCur = resolveAisCurrency(fgSnap)
          const parts: string[] = []
          if (fgGcpOk && fgSnap.gcpBalance !== null) {
            parts.push(
              fgSnap.gcpBalance < 0
                ? `GCP 欠款 ${formatCurrencyAmount(Math.abs(fgSnap.gcpBalance), gCur)}`
                : `GCP 余 ${formatCurrencyAmount(fgSnap.gcpBalance, gCur)}`
            )
          }
          if (fgAisOk && fgSnap.aisBalance !== null) {
            parts.push(
              fgSnap.aisBalance < 0
                ? `AI Studio 欠款 ${formatCurrencyAmount(Math.abs(fgSnap.aisBalance), aCur)}`
                : `AI Studio 余 ${formatCurrencyAmount(fgSnap.aisBalance, aCur)}`
            )
          }
          const summaryText = `「${accountName}」已直接复用前台账单页读取：${parts.join(' · ') || '已更新账单记录'}`
          appendLog('ok', `[前台复用直读] ${summaryText}`, { sessionId, accountName })
          void deps.telegram?.notifySingleReadResult(sessionId).catch(() => undefined)
          return {
            ok: true,
            sessionId,
            platform: fgGcpOk ? 'gcp_vt' : 'ai_studio',
            currency: fgGcpOk ? gCur : aCur,
            rawText: fgGcpOk ? (fgSnap.gcpRawText ?? undefined) : (fgSnap.aisRawText ?? undefined),
            rawAmount: fgGcpOk ? fgSnap.gcpRawAmount : fgSnap.aisRawAmount,
            normalizedBalance: fgGcpOk ? fgSnap.gcpBalance : fgSnap.aisBalance,
            debtAmount: fgGcpOk ? fgSnap.gcpDebt : fgSnap.aisDebt,
            trialRemaining: fgSnap.gcpTrialRemaining,
            trialDaysLeft: fgSnap.gcpTrialDaysLeft,
            billingStatus: fgSnap.gcpBillingStatus,
            gcpCurrency: gCur,
            gcpBalance: fgSnap.gcpBalance,
            gcpDebt: fgSnap.gcpDebt,
            aisCurrency: aCur,
            aisBalance: fgSnap.aisBalance,
            aisDebt: fgSnap.aisDebt,
            summaryText
          }
        }
      }

      const partition = partitionFor(sessionId)
      const targetSession = session.fromPartition(partition)

      const releaseSlot = await acquireManualReadSlot()
      const controller = new AbortController()
      const signal = controller.signal

      const hiddenWin = new BrowserWindow({
        show: false,
        width: viewport.width,
        height: viewport.height,
        webPreferences: {
          partition,
          sandbox: true,
          contextIsolation: true,
          backgroundThrottling: false
        }
      })
      activeHiddenWindows.add(hiddenWin)
      const wcId = hiddenWin.webContents.id
      if (cfg.saveBandwidth) {
        attachBandwidthHook(targetSession, wcId)
      }
      // 硬超时（直连 45s / 代理 70s）直接销毁隐藏窗，彻底打破任何挂起的 executeJavaScript 或慢 iframe
      const overallTimeout = setTimeout(() => {
        controller.abort()
        if (!hiddenWin.isDestroyed()) hiddenWin.destroy()
      }, slowProxy ? 70_000 : 45_000)

      const existingTrial = db.billingLatest[sessionId]?.gcpTrialRemaining ?? null
      const skipCreditsInFastMode = Boolean(cfg.fastPaymentOnly) && existingTrial !== null
      const detachTimezone = await applyCdpTimezoneOverride(hiddenWin, env.timezone, env.geoSynced)

      appendLog(
        'info',
        `[单号直读] 开始后台读取「${accountName}」${cachedBillingId ? `（命中结算 ID 缓存 ${cachedBillingId}）` : 'GCP 结算、赠金与 AI Studio 账单'}…`,
        { sessionId, accountName }
      )

      let latestSnap: BillingSnapshot | null = null
      let gcpOk = false
      let aisOk = false
      let hitNeedLogin = false
      let noBillingAccount = false
      let lastErr = ''

      try {
        // Step A & B1: 优先利用缓存/已有标签中的结算 ID 直达 /payment（未命中再回退 /billing 发现）
        const payOutcome = await loadPaymentPageWithCache(hiddenWin, cachedBillingId, signal, {
          slowProxy
        })
        if (payOutcome.kind === 'need_login') {
          hitNeedLogin = true
          await deps.billing.recordProviderResult(
            sessionId,
            {
              ok: false,
              platform: 'gcp_vt',
              pageUrl: payOutcome.href,
              currency: 'USD',
              rawText: null,
              rawAmount: null,
              needLogin: true,
              error: '检测到 Google 登录页面，请先在该账号窗口完成登录'
            },
            'manual_read'
          )
          appendLog('warn', `[单号直读·需登录] ${accountName} — 未登录谷歌云或登录态已过期`, {
            sessionId,
            accountName
          })
          return {
            ok: false,
            sessionId,
            platform: 'gcp_vt',
            needLogin: true,
            error: `「${accountName}」未登录谷歌云或登录态已过期，请先在右侧完成登录后再点读账单`
          }
        } else if (payOutcome.kind === 'payment_ready' && !signal.aborted && !hiddenWin.isDestroyed()) {
          const { billingId, payRes } = payOutcome

          // Step B2: 完整模式或尚未采过赠金时顺带刷新 /credits 赠金；极速 1 页模式且已有赠金快照则跳过省时
          let creditsInfo: Awaited<ReturnType<typeof extractCreditsFromWebContents>> | null = null
          if (!skipCreditsInFastMode && !signal.aborted && !hiddenWin.isDestroyed()) {
            const creditsUrl = `https://console.cloud.google.com/billing/${billingId}/credits`
            const credLoaded = await loadUrlAndWait(hiddenWin, creditsUrl, signal)
            if (credLoaded && !signal.aborted && !hiddenWin.isDestroyed()) {
              await abortableSleep(randomBetween(2200, 3000), signal)
              if (!signal.aborted && !hiddenWin.isDestroyed()) {
                creditsInfo = await extractCreditsFromWebContents(hiddenWin.webContents)
              }
            }
          }

          const mergedGcpRes = {
            ...payRes,
            billingAccountId: billingId,
            trialRemaining:
              creditsInfo?.found && creditsInfo.trialRemaining !== null
                ? creditsInfo.trialRemaining
                : (payRes.trialRemaining ?? null),
            trialDaysLeft: creditsInfo?.trialDaysLeft ?? payRes.trialDaysLeft ?? null
          }
          latestSnap = await deps.billing.recordProviderResult(
            sessionId,
            mergedGcpRes,
            'manual_read'
          )
          if (mergedGcpRes.ok) {
            gcpOk = true
          } else if (mergedGcpRes.error) {
            lastErr = mergedGcpRes.error
          }

          if (payRes.companionAiStudio?.ok) {
            latestSnap = await deps.billing.recordProviderResult(
              sessionId,
              { ...payRes.companionAiStudio, billingAccountId: billingId },
              'manual_read'
            )
            aisOk = true
          }
        } else if (payOutcome.kind === 'no_billing_id' && payOutcome.loadFailed) {
          lastErr = '无法打开谷歌云结算页，请检查网络或代理连通性'
        } else if (!signal.aborted && !hiddenWin.isDestroyed()) {
          const res = await gcpVtBillingProvider.extractFromWebContents(hiddenWin.webContents)
          latestSnap = await deps.billing.recordProviderResult(sessionId, res, 'manual_read')
          if (res.noBillingAccount) {
            noBillingAccount = true
          }
          const diagNote =
            payOutcome.kind === 'no_billing_id' && payOutcome.diagDetail
              ? `（${payOutcome.diagDetail}）`
              : ''
          if (res.error) lastErr = `${res.error}${diagNote}`
        }

        // Step C: 若 /payment 未读到内嵌 AI Studio 预付钱包，再兜底访问 AI Studio 页面
        if (!aisOk && !hitNeedLogin && !signal.aborted && !hiddenWin.isDestroyed()) {
          const aisLoaded = await loadUrlAndWait(hiddenWin, aiStudioBillingProvider.defaultUrl, signal)
          if (aisLoaded && !signal.aborted && !hiddenWin.isDestroyed()) {
            await abortableSleep(randomBetween(3200, SPA_SETTLE_MS + 600), signal)
            if (!signal.aborted && !hiddenWin.isDestroyed()) {
              const aisRes = await aiStudioBillingProvider.extractFromWebContents(
                hiddenWin.webContents
              )
              latestSnap = await deps.billing.recordProviderResult(sessionId, aisRes, 'manual_read', {
                silentError: gcpOk && !aisRes.needLogin
              })
              if (aisRes.ok) {
                aisOk = true
              } else if (!gcpOk && aisRes.error && !lastErr) {
                lastErr = aisRes.error
              }
            }
          }
        }

        if ((gcpOk || aisOk) && latestSnap) {
          const gCur = resolveGcpCurrency(latestSnap)
          const aCur = resolveAisCurrency(latestSnap)
          const parts: string[] = []
          if (gcpOk && latestSnap.gcpBalance !== null) {
            const gText =
              latestSnap.gcpBalance < 0
                ? `GCP 欠款 ${formatCurrencyAmount(Math.abs(latestSnap.gcpBalance), gCur)}`
                : `GCP 余 ${formatCurrencyAmount(latestSnap.gcpBalance, gCur)}`
            parts.push(gText)
          }
          if (latestSnap.gcpTrialRemaining !== null && latestSnap.gcpTrialRemaining > 0) {
            const daysPart =
              latestSnap.gcpTrialDaysLeft !== null ? `(${latestSnap.gcpTrialDaysLeft}天)` : ''
            parts.push(`赠金 ${formatCurrencyAmount(latestSnap.gcpTrialRemaining, gCur)}${daysPart}`)
          }
          if (aisOk && latestSnap.aisBalance !== null) {
            const aText =
              latestSnap.aisBalance < 0
                ? `AI Studio 欠款 ${formatCurrencyAmount(Math.abs(latestSnap.aisBalance), aCur)}`
                : `AI Studio 余 ${formatCurrencyAmount(latestSnap.aisBalance, aCur)}`
            parts.push(aText)
          }

          const summaryText = `「${accountName}」读账单完成：${parts.join(' · ') || '已更新账单记录'}`
          appendLog('ok', `[单号直读成功] ${summaryText}`, { sessionId, accountName })
          void deps.telegram?.notifySingleReadResult(sessionId).catch(() => undefined)
          return {
            ok: true,
            sessionId,
            platform: gcpOk ? 'gcp_vt' : 'ai_studio',
            currency: gcpOk ? gCur : aCur,
            rawText: gcpOk ? (latestSnap.gcpRawText ?? undefined) : (latestSnap.aisRawText ?? undefined),
            rawAmount: gcpOk ? latestSnap.gcpRawAmount : latestSnap.aisRawAmount,
            normalizedBalance: gcpOk ? latestSnap.gcpBalance : latestSnap.aisBalance,
            debtAmount: gcpOk ? latestSnap.gcpDebt : latestSnap.aisDebt,
            trialRemaining: latestSnap.gcpTrialRemaining,
            trialDaysLeft: latestSnap.gcpTrialDaysLeft,
            billingStatus: latestSnap.gcpBillingStatus,
            gcpCurrency: gCur,
            gcpBalance: latestSnap.gcpBalance,
            gcpDebt: latestSnap.gcpDebt,
            aisCurrency: aCur,
            aisBalance: latestSnap.aisBalance,
            aisDebt: latestSnap.aisDebt,
            summaryText
          }
        }

        const errMsg = noBillingAccount
          ? `「${accountName}」暂未开通 Google Cloud 结算账号，请先在右侧完成开通/绑卡后再读账单`
          : lastErr || `未能从「${accountName}」读取到有效 GCP 或 AI Studio 账单金额`
        appendLog('warn', `[单号直读未读到] ${accountName} — ${errMsg}`, { sessionId, accountName })
        return { ok: false, sessionId, error: errMsg }
      } finally {
        clearTimeout(overallTimeout)
        detachTimezone()
        if (cfg.saveBandwidth) detachBandwidthHook(targetSession, wcId)
        activeHiddenWindows.delete(hiddenWin)
        if (!hiddenWin.isDestroyed()) {
          hiddenWin.destroy()
        }
        releaseSlot()
      }
    })().finally(() => {
      inFlightManualReads.delete(sessionId)
    })

    inFlightManualReads.set(sessionId, run)
    return run
  }

  function registerIpc(): void {
    ipcMain.handle(COLLECTOR_CHANNELS.getConfig, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return getConfig()
    })
    ipcMain.handle(COLLECTOR_CHANNELS.updateConfig, (e, patch: Partial<CollectorConfig>) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return updateConfig(patch)
    })
    ipcMain.handle(COLLECTOR_CHANNELS.getState, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return getState()
    })
    ipcMain.handle(COLLECTOR_CHANNELS.startNow, (e, payload?: CollectorStartPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return startNow(payload)
    })
    ipcMain.handle(COLLECTOR_CHANNELS.stop, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return stop()
    })
    ipcMain.handle(COLLECTOR_CHANNELS.clearLogs, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return clearLogs()
    })
  }

  function dispose(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    if (powerResumeListener) {
      try {
        powerMonitor.removeListener('resume', powerResumeListener)
        powerMonitor.removeListener('unlock-screen', powerResumeListener)
      } catch {
        // ignore
      }
      powerResumeListener = null
    }
    stop()
  }

  return {
    getConfig,
    updateConfig,
    getState,
    startNow,
    collectOneAccountNow,
    stop,
    clearLogs,
    initScheduler,
    registerIpc,
    dispose
  }
}
