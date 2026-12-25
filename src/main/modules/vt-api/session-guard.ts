// Vertex API Key / Service Account JSON 自动化：真内核浏览器会话锁定、专用任务标签与 CDP 硬锁守护
// 严格锁定 { sessionId, cdpPort, tabId }；遇身份重验/域漂移/关标签立即触发安全暂停，任务结束断开 CDP 零残留。

import type { BrowserWindow, WebContents } from 'electron'
import { WINDOW_ID_MAIN } from '../../../shared/browser'
import { SESSIONS_CHANNELS, SESSION_ID_RE } from '../../../shared/sessions'
import type { VtApiPauseReason } from '../../../shared/modules'
import type { SessionBrowserRegistry } from '../../browser/registry'
import { loadSnapshot, mutateSnapshot } from '../../store'
import type { AntiLeakModule } from '../anti-leak'
import {
  activateCdpTab,
  connectCdpPage,
  createCdpTab,
  createCdpWebContentsAdapter,
  listCdpPageTargets,
  waitForCdpBrowserWsUrl,
  type CdpPageClient
} from '../cdp-adapter'
import {
  extractProjectIdFromUrl,
  isGoogleAuthUrl,
  isOfficialGoogleConsoleUrl
} from './redaction'

export interface LockedTaskBinding {
  sessionId: string
  windowId: string
  tabId: string
  webContentsId: number
  cdpPort: number
  /** 启动前该账号真内核浏览器已开标签中的 URL 线索（用于项目 ID 初判；绝不修改用户原有标签） */
  originTabUrl: string
}

export interface SessionGuardDeps {
  registry: SessionBrowserRegistry
  antiLeak: AntiLeakModule
  getMainWindow: () => BrowserWindow | null
}

/** IPC 主窗口来源校验（拒绝独立窗口、弹窗子窗及任何网页内嵌脚本来源） */
export function assertMainWindowSender(
  sender: WebContents,
  getMainWindow: () => BrowserWindow | null
): BrowserWindow {
  const main = getMainWindow()
  if (!main || main.isDestroyed() || sender !== main.webContents) {
    throw new Error('仅允许从工作台主窗口发起 VT API 自动化命令')
  }
  return main
}

/** 校验目标账号存在性、同步高亮管理台选中行，并确保其真内核浏览器已就绪 */
async function ensureRealBrowserForSession(
  deps: SessionGuardDeps,
  sessionId: string
): Promise<
  | { ok: true; accountName: string; cdpPort: number }
  | { ok: false; accountName: string; error: string }
> {
  if (!SESSION_ID_RE.test(sessionId)) {
    return { ok: false, accountName: sessionId, error: '目标会话 ID 格式非法' }
  }

  const snap = await loadSnapshot()
  const target = snap.sessions.find((s) => s.id === sessionId)
  if (!target) {
    return { ok: false, accountName: sessionId, error: '目标谷歌账号环境不存在或已被删除' }
  }

  // 1. 落盘激活位并广播给渲染层管理台高亮选中行
  const updated = await mutateSnapshot((db) => {
    const found = db.sessions.find((s) => s.id === sessionId)
    if (!found) return db
    db.activeId = sessionId
    if (found.workspaceId !== null) {
      const ws = db.workspaces.find((w) => w.id === found.workspaceId)
      if (ws) ws.lastActiveSessionId = sessionId
    }
    return db
  })
  const mainWin = deps.getMainWindow()
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send(SESSIONS_CHANNELS.changed, updated)
  }

  // 2. 启动或复用该账号的真实内核浏览器（自动校验硬熔断 + 本地代理桥 + 独立 Profile）
  const launched = await deps.antiLeak.launchExternal({ sessionId, mode: 'auto' })
  if (!launched.ok || !launched.cdpPort) {
    return {
      ok: false,
      accountName: target.name,
      error: launched.error || '无法启动目标账号的真内核浏览器'
    }
  }

  const wsReady = await waitForCdpBrowserWsUrl(launched.cdpPort, 8000)
  if (!wsReady) {
    return {
      ok: false,
      accountName: target.name,
      error: '真内核浏览器 CDP 控制端口未就绪，请重试'
    }
  }

  return { ok: true, accountName: target.name, cdpPort: launched.cdpPort }
}

export class VtApiSessionGuard {
  private binding: LockedTaskBinding | null = null
  private activePage: CdpPageClient | null = null
  private activeAdapter: ReturnType<typeof createCdpWebContentsAdapter> | null = null
  private suppressDriftUntil = 0
  private detachWatchers: (() => void) | null = null
  private onDriftCallback: ((reason: VtApiPauseReason, detail?: string) => void) | null = null

  constructor(private readonly deps: SessionGuardDeps) {}

  getBinding(): LockedTaskBinding | null {
    return this.binding ? { ...this.binding } : null
  }

  /** 内部受控导航/建标签窗口期短时抑制误判（仅屏蔽自身发起的合法动作） */
  withControlledAction<T>(fn: () => T): T {
    this.suppressDriftUntil = Date.now() + 1200
    return fn()
  }

  /** 读取当前账号真内核浏览器里已打开的全部标签 URL/标题线索（只读，绝不干扰用户标签） */
  async listOpenTabHints(sessionId: string): Promise<Array<{ url: string; title: string }>> {
    const cdpPort =
      (this.binding?.sessionId === sessionId ? this.binding.cdpPort : null) ??
      this.deps.antiLeak.getRunningInstance(sessionId)?.cdpPort ??
      null
    if (!cdpPort) return []
    const tabs = await listCdpPageTargets(cdpPort, 2200)
    return tabs.map((t) => ({ url: t.url, title: t.title }))
  }

  /** 绑定并启动目标账号真内核浏览器 + 新开任务专用标签（保留用户原有业务标签） */
  async lockSessionAndOpenTaskTab(
    sessionId: string,
    initialUrl: string,
    onDrift: (reason: VtApiPauseReason, detail?: string) => void
  ): Promise<
    | { ok: true; binding: LockedTaskBinding; accountName: string }
    | { ok: false; accountName: string; error: string }
  > {
    this.release()
    const ready = await ensureRealBrowserForSession(this.deps, sessionId)
    if (!ready.ok) {
      return { ok: false, accountName: ready.accountName, error: ready.error }
    }

    const { cdpPort, accountName } = ready
    const existingTabs = await listCdpPageTargets(cdpPort, 2500)
    const originTabUrl =
      existingTabs.find((t) => extractProjectIdFromUrl(t.url))?.url ??
      existingTabs.find((t) => /^https?:\/\//i.test(t.url))?.url ??
      ''

    this.suppressDriftUntil = Date.now() + 2000
    const newTabId = await createCdpTab(cdpPort, initialUrl, { activate: true })
    if (!newTabId) {
      return {
        ok: false,
        accountName,
        error: '在真内核浏览器中创建专用任务标签失败'
      }
    }

    const page = await connectCdpPage(cdpPort, newTabId, 6000)
    if (!page) {
      return {
        ok: false,
        accountName,
        error: '无法连接到真内核浏览器专用任务标签'
      }
    }

    const adapter = createCdpWebContentsAdapter(page)
    await adapter.refreshUrl()

    const binding: LockedTaskBinding = {
      sessionId,
      windowId: WINDOW_ID_MAIN,
      tabId: newTabId,
      webContentsId: 0,
      cdpPort,
      originTabUrl
    }
    this.activePage = page
    this.activeAdapter = adapter
    this.binding = binding
    this.onDriftCallback = onDrift
    this.attachWatchers(binding, page, adapter.wc)
    void this.deps.antiLeak.focusExternal(sessionId).catch(() => undefined)

    return { ok: true, binding, accountName }
  }

  /** 暂停恢复时重新校验真内核浏览器与任务标签；若标签被关则在原真内核实例重建专用标签 */
  async relockForResume(
    sessionId: string,
    fallbackUrl: string,
    onDrift: (reason: VtApiPauseReason, detail?: string) => void
  ): Promise<{ ok: true; binding: LockedTaskBinding } | { ok: false; error: string }> {
    const prev = this.binding
    this.detachWatchersOnly()
    this.disposeAdapterOnly()

    const ready = await ensureRealBrowserForSession(this.deps, sessionId)
    if (!ready.ok) {
      return { ok: false, error: ready.error }
    }

    const { cdpPort } = ready
    const liveTabs = await listCdpPageTargets(cdpPort, 2500)
    const freshProjectUrl = liveTabs.find((t) => extractProjectIdFromUrl(t.url))?.url ?? ''
    const resolvedOriginUrl = freshProjectUrl || prev?.originTabUrl || ''

    let tabId =
      prev && prev.sessionId === sessionId && liveTabs.some((t) => t.id === prev.tabId)
        ? prev.tabId
        : null

    this.suppressDriftUntil = Date.now() + 2000
    if (tabId) {
      await activateCdpTab(cdpPort, tabId)
    } else {
      tabId = await createCdpTab(cdpPort, fallbackUrl, { activate: true })
    }

    if (!tabId) {
      return { ok: false, error: '无法恢复真内核浏览器中的任务标签页' }
    }

    const page = await connectCdpPage(cdpPort, tabId, 6000)
    if (!page) {
      return { ok: false, error: '无法重连真内核浏览器任务标签页' }
    }

    const adapter = createCdpWebContentsAdapter(page)
    await adapter.refreshUrl()

    const nextBinding: LockedTaskBinding = {
      sessionId,
      windowId: WINDOW_ID_MAIN,
      tabId,
      webContentsId: 0,
      cdpPort,
      originTabUrl: resolvedOriginUrl
    }
    this.activePage = page
    this.activeAdapter = adapter
    this.binding = nextBinding
    this.onDriftCallback = onDrift
    this.attachWatchers(nextBinding, page, adapter.wc)
    void this.deps.antiLeak.focusExternal(sessionId).catch(() => undefined)
    return { ok: true, binding: nextBinding }
  }

  /** 每次导航、读取或点击前的强边界断言：校验连接、Google 官方 HTTPS 域与项目 ID */
  assertReadyForAction(opts?: {
    requireOfficialConsole?: boolean
    expectedProjectId?: string | null
  }): { ok: true; wc: WebContents; binding: LockedTaskBinding } | { ok: false; reason: VtApiPauseReason; detail: string } {
    const b = this.binding
    const adapter = this.activeAdapter
    if (!b || !adapter) {
      return { ok: false, reason: 'tab_closed', detail: '未锁定真内核任务标签' }
    }
    if (adapter.wc.isDestroyed()) {
      return { ok: false, reason: 'tab_closed', detail: '真内核任务标签或浏览器窗口已关闭' }
    }

    const currentUrl = adapter.wc.getURL() || ''
    if (opts?.requireOfficialConsole) {
      if (isGoogleAuthUrl(currentUrl)) {
        const lower = currentUrl.toLowerCase()
        const isMfa =
          lower.includes('/challenge/') ||
          lower.includes('confirmidentifier') ||
          lower.includes('reauth') ||
          lower.includes('rapt=') ||
          lower.includes('totp') ||
          lower.includes('mfa')
        return {
          ok: false,
          reason: isMfa ? 'mfa_required' : 'login_required',
          detail: isMfa ? '检测到 Google 身份重新验证页面' : '检测到 Google 登录页面'
        }
      }
      if (!isOfficialGoogleConsoleUrl(currentUrl)) {
        return {
          ok: false,
          reason: 'unexpected_domain',
          detail: '当前页面不是受信任的 Google Cloud 官方控制台 HTTPS 域'
        }
      }
    }

    if (opts?.expectedProjectId && isOfficialGoogleConsoleUrl(currentUrl)) {
      const urlPid = extractProjectIdFromUrl(currentUrl)
      if (urlPid && urlPid !== opts.expectedProjectId) {
        return {
          ok: false,
          reason: 'unexpected_domain',
          detail: `页面项目 ID (${urlPid}) 与锁定项目 (${opts.expectedProjectId}) 不一致`
        }
      }
    }

    return { ok: true, wc: adapter.wc, binding: b }
  }

  /** 安全导航锁定标签页（仅允许官方 console.cloud.google.com HTTPS 域） */
  async navigateLockedTab(
    targetUrl: string,
    signal: AbortSignal,
    timeoutMs = 28_000
  ): Promise<{ ok: true; wc: WebContents } | { ok: false; reason: VtApiPauseReason; detail: string }> {
    if (!isOfficialGoogleConsoleUrl(targetUrl)) {
      return { ok: false, reason: 'unexpected_domain', detail: '目标地址不在 Google 官方控制台白名单内' }
    }
    const check = this.assertReadyForAction()
    if (!check.ok) return check
    const page = this.activePage
    const adapter = this.activeAdapter
    if (!page || !adapter) {
      return { ok: false, reason: 'tab_closed', detail: '真内核任务连接已释放' }
    }

    if (signal.aborted) {
      return { ok: false, reason: 'tab_switched', detail: '导航已中止' }
    }

    this.suppressDriftUntil = Date.now() + 2000
    try {
      await Promise.race([
        page.loadURL(targetUrl, timeoutMs),
        new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      ])
    } catch (err) {
      if (signal.aborted) {
        return { ok: false, reason: 'tab_switched', detail: '导航已中止' }
      }
      return {
        ok: false,
        reason: 'dom_changed',
        detail: `页面加载失败（${err instanceof Error ? err.message : String(err)}）`
      }
    }

    await adapter.refreshUrl()
    const afterCheck = this.assertReadyForAction()
    if (afterCheck.ok) return { ok: true, wc: afterCheck.wc }
    return afterCheck
  }

  /** 仅聚焦回已锁定的真内核浏览器窗口与任务标签（绝不调用 loadURL 打断在途页面导航） */
  async focusLockedTabOnly(sessionId: string): Promise<boolean> {
    const b = this.binding
    if (!b || b.sessionId !== sessionId || !this.activePage || this.activePage.isClosed()) {
      return false
    }
    await activateCdpTab(b.cdpPort, b.tabId).catch(() => false)
    await this.deps.antiLeak.focusExternal(sessionId).catch(() => false)
    return true
  }

  /** 将用户视角切回锁定的真内核标签页，或直接在真内核浏览器打开指定官方控制台 URL */
  async focusLockedOrOpenUrl(sessionId: string, officialUrl: string): Promise<boolean> {
    if (!isOfficialGoogleConsoleUrl(officialUrl)) return false

    const b = this.binding
    if (b && b.sessionId === sessionId && this.activeAdapter && !this.activeAdapter.wc.isDestroyed()) {
      await activateCdpTab(b.cdpPort, b.tabId).catch(() => false)
      const curUrl = this.activeAdapter.wc.getURL()
      if (!curUrl.startsWith(officialUrl.split('?')[0])) {
        this.suppressDriftUntil = Date.now() + 1800
        await this.activeAdapter.wc.loadURL(officialUrl).catch(() => undefined)
      }
      await this.deps.antiLeak.focusExternal(sessionId).catch(() => false)
      return true
    }

    const res = await this.deps.antiLeak.openUrlInExternal({
      sessionId,
      url: officialUrl,
      activate: true
    })
    return res.ok
  }

  private attachWatchers(binding: LockedTaskBinding, page: CdpPageClient, wc: WebContents): void {
    this.detachWatchersOnly()

    const fireDrift = (reason: VtApiPauseReason, detail?: string): void => {
      if (Date.now() < this.suppressDriftUntil) return
      this.onDriftCallback?.(reason, detail)
    }

    const offNav = page.onEvent('Page.frameNavigated', (params, sid) => {
      if (sid || !this.binding) return
      const frame = params.frame as { parentId?: string; url?: string } | undefined
      if (!frame || frame.parentId) return
      const url = typeof frame.url === 'string' ? frame.url : ''
      if (!url || url === 'about:blank' || url.startsWith('chrome://')) return
      if (isOfficialGoogleConsoleUrl(url)) return
      if (isGoogleAuthUrl(url)) {
        const lower = url.toLowerCase()
        const isMfa =
          lower.includes('/challenge/') ||
          lower.includes('confirmidentifier') ||
          lower.includes('reauth') ||
          lower.includes('rapt=') ||
          lower.includes('totp') ||
          lower.includes('mfa')
        fireDrift(isMfa ? 'mfa_required' : 'login_required', '页面跳转至 Google 登录或身份重新验证')
        return
      }
      fireDrift('unexpected_domain', '任务标签页已离开 Google Cloud 官方域')
    })

    const aliveTimer = setInterval(() => {
      if (!this.binding || this.binding.tabId !== binding.tabId) return
      if (wc.isDestroyed() || page.isClosed()) {
        fireDrift('tab_closed', '真内核浏览器任务标签或窗口已关闭')
      }
    }, 1200)
    aliveTimer.unref?.()

    this.detachWatchers = () => {
      offNav()
      clearInterval(aliveTimer)
    }
  }

  private detachWatchersOnly(): void {
    this.detachWatchers?.()
    this.detachWatchers = null
  }

  private disposeAdapterOnly(): void {
    if (this.activeAdapter) {
      this.activeAdapter.dispose()
      this.activeAdapter = null
    }
    this.activePage = null
  }

  release(): void {
    this.detachWatchersOnly()
    this.disposeAdapterOnly()
    this.binding = null
    this.onDriftCallback = null
  }
}
