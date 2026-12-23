// Vertex API Key 自动化：会话隔离切换、专用任务标签创建与四元组硬锁守护
// 严格锁定 { sessionId, windowId, tabId, webContentsId }；任何切号/切标签/关标签/域漂移立即触发安全暂停。

import type { BrowserWindow, WebContents } from 'electron'
import { WINDOW_ID_MAIN } from '../../../shared/browser'
import { SESSIONS_CHANNELS, SESSION_ID_RE } from '../../../shared/sessions'
import type { VtApiPauseReason } from '../../../shared/modules'
import type { SessionBrowserRegistry } from '../../browser/registry'
import { loadSnapshot, mutateSnapshot } from '../../store'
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
  /** 启动前该会话原激活页 URL（只读线索，用于项目 ID 初判；绝不修改用户原有标签） */
  originTabUrl: string
}

export interface SessionGuardDeps {
  registry: SessionBrowserRegistry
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

/** 等待当前会话异步激活落地（switchSession 内部含代理桥异步准备链，必须等 activeSessionId 真正收敛） */
async function switchAndAwaitSession(
  deps: SessionGuardDeps,
  sessionId: string,
  timeoutMs = 15_000
): Promise<{ ok: boolean; accountName: string; error?: string }> {
  if (!SESSION_ID_RE.test(sessionId)) {
    return { ok: false, accountName: sessionId, error: '目标会话 ID 格式非法' }
  }

  const snap = await loadSnapshot()
  const target = snap.sessions.find((s) => s.id === sessionId)
  if (!target) {
    return { ok: false, accountName: sessionId, error: '目标谷歌账号会话不存在或已被删除' }
  }

  // 1. 落盘激活位并广播给渲染层左侧卡片选中态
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

  // 2. 触发并等待主进程浏览器注册表真正切到目标会话（包含休眠恢复与代理挂载）
  if (deps.registry.getActiveSessionId() !== sessionId) {
    let settled = false
    const waitPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        off()
        resolve(deps.registry.getActiveSessionId() === sessionId)
      }, timeoutMs)

      const off = deps.registry.onBrowserLifecycle((kind, sid) => {
        if (settled) return
        if (kind === 'session-switched' && sid === sessionId) {
          settled = true
          clearTimeout(timer)
          off()
          resolve(true)
        }
      })
    })

    const maybePromise = deps.registry.switchSession(sessionId)
    if (maybePromise && typeof maybePromise.then === 'function') {
      await maybePromise.catch(() => undefined)
    }

    if (deps.registry.getActiveSessionId() !== sessionId) {
      await waitPromise
    }
  }

  if (deps.registry.getActiveSessionId() !== sessionId) {
    return {
      ok: false,
      accountName: target.name,
      error: '切换到目标账号会话超时或会话正处于克隆/导入锁定状态，请稍后重试'
    }
  }

  return { ok: true, accountName: target.name }
}

export class VtApiSessionGuard {
  private binding: LockedTaskBinding | null = null
  private suppressDriftUntil = 0
  private unsubLifecycle: (() => void) | null = null
  private detachWcListeners: (() => void) | null = null
  private onDriftCallback: ((reason: VtApiPauseReason, detail?: string) => void) | null = null

  constructor(private readonly deps: SessionGuardDeps) {}

  getBinding(): LockedTaskBinding | null {
    return this.binding ? { ...this.binding } : null
  }

  /** 内部受控导航/建标签窗口期短时抑制误判（仅屏蔽自身发起的合法动作） */
  withControlledAction<T>(fn: () => T): T {
    this.suppressDriftUntil = Date.now() + 900
    return fn()
  }

  /** 绑定并启动目标会话 + 在该会话右侧新开任务专用标签（保留原有账单/业务标签） */
  async lockSessionAndOpenTaskTab(
    sessionId: string,
    initialUrl: string,
    onDrift: (reason: VtApiPauseReason, detail?: string) => void
  ): Promise<
    | { ok: true; binding: LockedTaskBinding; accountName: string }
    | { ok: false; accountName: string; error: string }
  > {
    this.release()
    const switched = await switchAndAwaitSession(this.deps, sessionId)
    if (!switched.ok) {
      return { ok: false, accountName: switched.accountName, error: switched.error || '切换会话失败' }
    }

    // 采集原激活标签的 URL 作为候选项目 ID 线索，但不改写/不占用原标签
    const existingActiveWc = this.deps.registry.getActiveWebContents(WINDOW_ID_MAIN)
    const originTabUrl =
      existingActiveWc && !existingActiveWc.isDestroyed() ? existingActiveWc.getURL() : ''

    // 在同一目标会话右侧新开专用任务标签，完整保留原有账单页与业务标签
    const snapAfterNew = this.withControlledAction(() =>
      this.deps.registry.newTab(initialUrl, WINDOW_ID_MAIN)
    )
    const newTabId = snapAfterNew.activeTabId
    if (!newTabId || snapAfterNew.sessionId !== sessionId) {
      return {
        ok: false,
        accountName: switched.accountName,
        error: '在目标会话中创建专用任务标签失败'
      }
    }

    const wc = this.deps.registry.getSessionTabWebContents(sessionId, newTabId, WINDOW_ID_MAIN)
    if (!wc || wc.isDestroyed()) {
      return {
        ok: false,
        accountName: switched.accountName,
        error: '无法获取目标会话任务标签的受控 WebContents'
      }
    }

    const binding: LockedTaskBinding = {
      sessionId,
      windowId: WINDOW_ID_MAIN,
      tabId: newTabId,
      webContentsId: wc.id,
      originTabUrl
    }
    this.binding = binding
    this.onDriftCallback = onDrift
    this.attachWatchers(binding, wc)

    return { ok: true, binding, accountName: switched.accountName }
  }

  /** 暂停恢复时重新校验会话与四元组；若标签被关则在原会话按给定安全 URL 重建专用标签 */
  async relockForResume(
    sessionId: string,
    fallbackUrl: string,
    onDrift: (reason: VtApiPauseReason, detail?: string) => void
  ): Promise<{ ok: true; binding: LockedTaskBinding } | { ok: false; error: string }> {
    const prev = this.binding
    this.detachWatchersOnly()

    const switched = await switchAndAwaitSession(this.deps, sessionId)
    if (!switched.ok) {
      return { ok: false, error: switched.error || '切回目标账号会话失败' }
    }

    // 恢复前先读取该会话当前激活标签 URL：若用户按提示在右侧手动打开了目标项目页再点「继续」，吸收其最新项目线索
    const currentActiveBeforeSwitch = this.deps.registry.getActiveWebContents(WINDOW_ID_MAIN)
    const freshActiveUrl =
      currentActiveBeforeSwitch && !currentActiveBeforeSwitch.isDestroyed()
        ? currentActiveBeforeSwitch.getURL()
        : ''
    const resolvedOriginUrl = extractProjectIdFromUrl(freshActiveUrl)
      ? freshActiveUrl
      : prev?.originTabUrl || freshActiveUrl

    let tabId = prev && prev.sessionId === sessionId ? prev.tabId : null
    let wc = tabId
      ? this.deps.registry.getSessionTabWebContents(sessionId, tabId, WINDOW_ID_MAIN)
      : null

    if (tabId && wc && !wc.isDestroyed()) {
      // 聚焦回原锁定标签
      this.withControlledAction(() => {
        this.deps.registry.switchTab(tabId!, WINDOW_ID_MAIN)
      })
    } else {
      // 原任务标签被关闭或已销毁：在原会话右侧重新开受控任务标签
      const snap = this.withControlledAction(() =>
        this.deps.registry.newTab(fallbackUrl, WINDOW_ID_MAIN)
      )
      tabId = snap.activeTabId
      wc = tabId
        ? this.deps.registry.getSessionTabWebContents(sessionId, tabId, WINDOW_ID_MAIN)
        : null
    }

    if (!tabId || !wc || wc.isDestroyed()) {
      return { ok: false, error: '无法恢复目标账号的任务标签页' }
    }

    const nextBinding: LockedTaskBinding = {
      sessionId,
      windowId: WINDOW_ID_MAIN,
      tabId,
      webContentsId: wc.id,
      originTabUrl: resolvedOriginUrl
    }
    this.binding = nextBinding
    this.onDriftCallback = onDrift
    this.attachWatchers(nextBinding, wc)
    return { ok: true, binding: nextBinding }
  }

  /** 每次导航、读取或点击前的强边界断言：校验会话、四元组、Google 官方 HTTPS 域与项目 ID */
  assertReadyForAction(opts?: {
    requireOfficialConsole?: boolean
    expectedProjectId?: string | null
  }): { ok: true; wc: WebContents; binding: LockedTaskBinding } | { ok: false; reason: VtApiPauseReason; detail: string } {
    const b = this.binding
    if (!b) {
      return { ok: false, reason: 'tab_closed', detail: '未锁定任务标签' }
    }
    if (this.deps.registry.getActiveSessionId() !== b.sessionId) {
      return { ok: false, reason: 'session_switched', detail: '当前激活账号已切换' }
    }
    const snap = this.deps.registry.getSessionSnapshot(b.sessionId, b.windowId)
    if (!snap || snap.activeTabId !== b.tabId) {
      return { ok: false, reason: 'tab_switched', detail: '当前标签已切离锁定任务标签' }
    }
    const wc = this.deps.registry.getSessionTabWebContents(b.sessionId, b.tabId, b.windowId)
    if (!wc || wc.isDestroyed() || wc.id !== b.webContentsId) {
      return { ok: false, reason: 'tab_closed', detail: '锁定任务标签已关闭或句柄变更' }
    }

    const currentUrl = wc.getURL() || ''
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

    return { ok: true, wc, binding: b }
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
    const { wc } = check

    return new Promise((resolve) => {
      let settled = false
      const finish = (
        res: { ok: true; wc: WebContents } | { ok: false; reason: VtApiPauseReason; detail: string }
      ): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (!wc.isDestroyed()) {
          wc.removeListener('did-finish-load', onFinish)
          wc.removeListener('did-fail-load', onFail)
        }
        resolve(res)
      }

      const timer = setTimeout(() => {
        const afterCheck = this.assertReadyForAction()
        if (afterCheck.ok) finish({ ok: true, wc: afterCheck.wc })
        else finish(afterCheck)
      }, timeoutMs)

      const onAbort = (): void => {
        finish({ ok: false, reason: 'tab_switched', detail: '导航已中止' })
      }
      const onFinish = (): void => {
        const afterCheck = this.assertReadyForAction()
        if (afterCheck.ok) finish({ ok: true, wc: afterCheck.wc })
        else finish(afterCheck)
      }
      const onFail = (_e: Electron.Event, errorCode: number): void => {
        if (errorCode === -3) return // ERR_ABORTED on SPA redirect
        finish({ ok: false, reason: 'dom_changed', detail: `页面加载失败 (code ${errorCode})` })
      }

      signal.addEventListener('abort', onAbort, { once: true })
      wc.on('did-finish-load', onFinish)
      wc.on('did-fail-load', onFail)

      this.suppressDriftUntil = Date.now() + 1200
      void wc.loadURL(targetUrl).catch(() => {
        // ERR_ABORTED 等重定向错误由 did-finish-load 兜底收敛
      })
    })
  }

  /** 仅聚焦回已锁定的会话与任务标签（绝不调用 loadURL 打断在途页面导航） */
  async focusLockedTabOnly(sessionId: string): Promise<boolean> {
    const b = this.binding
    if (!b || b.sessionId !== sessionId) return false
    if (this.deps.registry.getActiveSessionId() !== sessionId) {
      const switched = await switchAndAwaitSession(this.deps, sessionId)
      if (!switched.ok) return false
    }
    const wc = this.deps.registry.getSessionTabWebContents(sessionId, b.tabId, WINDOW_ID_MAIN)
    if (!wc || wc.isDestroyed()) return false
    const snap = this.deps.registry.getSessionSnapshot(sessionId, WINDOW_ID_MAIN)
    if (snap?.activeTabId !== b.tabId) {
      this.withControlledAction(() => {
        this.deps.registry.switchTab(b.tabId, WINDOW_ID_MAIN)
      })
    }
    return true
  }

  /** 将用户视角切回锁定的会话与标签页（用于「打开 Google 密钥详情」交付） */
  async focusLockedOrOpenUrl(sessionId: string, officialUrl: string): Promise<boolean> {
    if (!isOfficialGoogleConsoleUrl(officialUrl)) return false
    const switched = await switchAndAwaitSession(this.deps, sessionId)
    if (!switched.ok) return false

    const b = this.binding
    if (b && b.sessionId === sessionId) {
      const wc = this.deps.registry.getSessionTabWebContents(sessionId, b.tabId, WINDOW_ID_MAIN)
      if (wc && !wc.isDestroyed()) {
        this.withControlledAction(() => {
          this.deps.registry.switchTab(b.tabId, WINDOW_ID_MAIN)
        })
        if (!wc.getURL().startsWith(officialUrl.split('?')[0])) {
          this.suppressDriftUntil = Date.now() + 1000
          void wc.loadURL(officialUrl).catch(() => undefined)
        }
        return true
      }
    }

    this.deps.registry.newTab(officialUrl, WINDOW_ID_MAIN)
    return true
  }

  private attachWatchers(binding: LockedTaskBinding, wc: WebContents): void {
    this.detachWatchersOnly()

    const fireDrift = (reason: VtApiPauseReason, detail?: string): void => {
      if (Date.now() < this.suppressDriftUntil) return
      this.onDriftCallback?.(reason, detail)
    }

    this.unsubLifecycle = this.deps.registry.onBrowserLifecycle(
      (kind, sid, tabId, windowId) => {
        if (!this.binding) return
        if (kind === 'session-switched' && sid !== binding.sessionId) {
          fireDrift('session_switched', '用户切换到其他账号窗口')
        } else if (kind === 'session-gone' && sid === binding.sessionId) {
          fireDrift('tab_closed', '目标账号会话已关闭或休眠')
        } else if (
          kind === 'tab-closed' &&
          sid === binding.sessionId &&
          tabId === binding.tabId
        ) {
          fireDrift('tab_closed', '锁定任务标签已被关闭')
        } else if (
          kind === 'tab-moved' &&
          sid === binding.sessionId &&
          tabId === binding.tabId
        ) {
          fireDrift('tab_switched', '锁定任务标签被迁出主工作台')
        } else if (
          kind === 'tab-switched' &&
          sid === binding.sessionId &&
          windowId === binding.windowId &&
          tabId !== binding.tabId
        ) {
          fireDrift('tab_switched', '用户切换到同一账号的其他标签页')
        }
      }
    )

    const onDestroyed = (): void => {
      fireDrift('tab_closed', '锁定任务网页实例已销毁')
    }
    const onNavigate = (_ev: Electron.Event, url: string): void => {
      if (!url || url === 'about:blank') return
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
    }

    wc.on('destroyed', onDestroyed)
    wc.on('did-navigate', onNavigate)
    this.detachWcListeners = () => {
      if (!wc.isDestroyed()) {
        wc.removeListener('destroyed', onDestroyed)
        wc.removeListener('did-navigate', onNavigate)
      }
    }
  }

  private detachWatchersOnly(): void {
    this.unsubLifecycle?.()
    this.unsubLifecycle = null
    this.detachWcListeners?.()
    this.detachWcListeners = null
  }

  release(): void {
    this.detachWatchersOnly()
    this.binding = null
    this.onDriftCallback = null
  }
}
