// 统一轻量级 CDP（Chrome DevTools Protocol）浏览器与页面适配器：
// - 零 Playwright/Puppeteer 重依赖，基于 Node 22+ 原生 WebSocket + 本机回环 127.0.0.1 端口直连；
// - 日常手动浏览时不附加任何页面 Target / Runtime（对站点 100% 隐形）；
// - 仅在用户主动触发 2FA/地址一键填入、账单采集、VT API / 3 份 JSON 自动化时按需附着、任务结束即刻断开；
// - 完整支持同进程子帧（Page.getFrameTree + Page.createIsolatedWorld）与跨源进程隔离 iframe（OOPIF，
//   via Target.setAutoAttach flatten:true，如 payments.google.com / 3DS / Google 2FA），以及原生可信输入与下载目录接管。

import type { WebContents } from 'electron'

export interface CdpTargetInfo {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

export interface CdpFrameEvalResult<T = unknown> {
  frameId: string
  url: string
  value: T
}

export interface CdpFrameRunner {
  readonly id: string
  readonly url: string
  readonly isTop: boolean
  isDestroyed: () => boolean
  executeJavaScript: <T = unknown>(expression: string, userGesture?: boolean) => Promise<T>
  insertText?: (text: string) => Promise<void>
}

export interface CdpBrowserClient {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
    sessionId?: string
  ): Promise<T>
  onEvent(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void
  ): () => void
  close(): void
  isClosed(): boolean
}

export interface CdpPageClient {
  readonly port: number
  readonly targetId: string
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
    sessionId?: string
  ): Promise<T>
  onEvent(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void
  ): () => void
  getURL(): Promise<string>
  loadURL(url: string, timeoutMs?: number): Promise<void>
  reload(ignoreCache?: boolean): Promise<void>
  bringToFront(): Promise<void>
  executeJavaScript<T = unknown>(expression: string, userGesture?: boolean): Promise<T>
  executeInAllFrames<T = unknown>(expression: string): Promise<CdpFrameEvalResult<T>[]>
  listFrameRunners(): Promise<CdpFrameRunner[]>
  insertText(text: string): Promise<void>
  pressKey(key: string, code: string, windowsVirtualKeyCode: number, modifiers?: number): Promise<void>
  clickAt(x: number, y: number): Promise<void>
  close(): void
  isClosed(): boolean
}

/** 轮询等待外置 Chromium/Chrome 本地回环 CDP /json/version 就绪 */
export async function waitForCdpBrowserWsUrl(
  port: number,
  maxWaitMs = 6000
): Promise<string | null> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 900)
      try {
        const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
          signal: controller.signal
        })
        if (resp.ok) {
          const info = (await resp.json()) as { webSocketDebuggerUrl?: string }
          if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // 进程尚未完成监听
    }
    await new Promise((r) => setTimeout(r, 90))
  }
  return null
}

/** 列出当前浏览器实例的所有页面 Target（仅读 /json/list，不附加调试器） */
export async function listCdpPageTargets(
  port: number,
  timeoutMs = 2500
): Promise<CdpTargetInfo[]> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: controller.signal
      })
      if (!resp.ok) return []
      const raw = (await resp.json()) as unknown
      if (!Array.isArray(raw)) return []
      return raw
        .filter(
          (item): item is CdpTargetInfo =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as CdpTargetInfo).id === 'string' &&
            ((item as CdpTargetInfo).type === 'page' || (item as CdpTargetInfo).type === 'app')
        )
        .map((item) => ({
          id: item.id,
          type: item.type,
          title: typeof item.title === 'string' ? item.title : '',
          url: typeof item.url === 'string' ? item.url : '',
          webSocketDebuggerUrl:
            typeof item.webSocketDebuggerUrl === 'string' ? item.webSocketDebuggerUrl : undefined
        }))
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return []
  }
}

/** 底层 WebSocket CDP 连接构造器（浏览器级与页面级共用，支持 flattened sessionId 路由跨源 OOPIF） */
async function openRawCdpSocket(
  wsUrl: string,
  connectTimeoutMs = 5000
): Promise<CdpBrowserClient> {
  return await new Promise<CdpBrowserClient>((resolve, reject) => {
    let closed = false
    let opened = false
    let nextId = 1
    const pending = new Map<
      number,
      {
        resolve: (v: Record<string, unknown>) => void
        reject: (e: Error) => void
        timer: ReturnType<typeof setTimeout>
      }
    >()
    const listeners = new Map<
      string,
      Set<(params: Record<string, unknown>, sessionId?: string) => void>
    >()
    const ws = new WebSocket(wsUrl)

    const cleanup = (reason: string): void => {
      if (closed) return
      closed = true
      clearTimeout(connectTimer)
      for (const slot of pending.values()) {
        clearTimeout(slot.timer)
        slot.reject(new Error(reason))
      }
      pending.clear()
      listeners.clear()
      try {
        ws.close()
      } catch {
        // ignore
      }
    }

    const connectTimer = setTimeout(() => {
      if (!opened) {
        cleanup('CDP WebSocket 连接超时')
        reject(new Error('CDP WebSocket 连接超时'))
      }
    }, connectTimeoutMs)

    const send = <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
      timeoutMs = 15_000,
      sessionId?: string
    ): Promise<T> => {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('CDP 连接已关闭'))
      }
      const id = nextId++
      return new Promise<T>((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rej(new Error(`CDP 命令超时: ${method}`))
        }, timeoutMs)
        pending.set(id, {
          resolve: (val) => res(val as T),
          reject: rej,
          timer
        })
        try {
          const payload: Record<string, unknown> = { id, method, params }
          if (sessionId) payload.sessionId = sessionId
          ws.send(JSON.stringify(payload))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          rej(err instanceof Error ? err : new Error(String(err)))
        }
      })
    }

    const onEvent = (
      method: string,
      listener: (params: Record<string, unknown>, sessionId?: string) => void
    ): (() => void) => {
      let set = listeners.get(method)
      if (!set) {
        set = new Set()
        listeners.set(method, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    }

    ws.addEventListener('open', () => {
      opened = true
      clearTimeout(connectTimer)
      resolve({
        send,
        onEvent,
        close: () => cleanup('CDP 主动关闭'),
        isClosed: () => closed || ws.readyState !== WebSocket.OPEN
      })
    })

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number
          sessionId?: string
          method?: string
          params?: Record<string, unknown>
          result?: Record<string, unknown>
          error?: { message?: string }
        }
        if (typeof msg.id === 'number') {
          const slot = pending.get(msg.id)
          if (!slot) return
          pending.delete(msg.id)
          clearTimeout(slot.timer)
          if (msg.error) {
            slot.reject(new Error(msg.error.message || 'CDP error'))
          } else {
            slot.resolve(msg.result ?? {})
          }
          return
        }
        if (typeof msg.method === 'string') {
          const set = listeners.get(msg.method)
          if (set) {
            for (const fn of set) {
              try {
                fn(msg.params ?? {}, typeof msg.sessionId === 'string' ? msg.sessionId : undefined)
              } catch {
                // ignore listener error
              }
            }
          }
        }
      } catch {
        // ignore malformed message
      }
    })

    ws.addEventListener('error', () => {
      if (!opened) {
        cleanup('CDP WebSocket 连接失败')
        reject(new Error('CDP WebSocket 连接失败'))
      } else {
        cleanup('CDP WebSocket 错误')
      }
    })

    ws.addEventListener('close', () => {
      if (!opened) {
        cleanup('CDP WebSocket 连接已断开')
        reject(new Error('CDP WebSocket 连接已断开'))
      } else {
        cleanup('CDP WebSocket 已断开')
      }
    })
  })
}

/** 连接到浏览器级 CDP（/devtools/browser/<id>），用于管理窗口/标签/下载目录，不碰页面 JS */
export async function connectCdpBrowser(
  port: number,
  timeoutMs = 5000
): Promise<CdpBrowserClient | null> {
  const wsUrl = await waitForCdpBrowserWsUrl(port, timeoutMs)
  if (!wsUrl) return null
  try {
    return await openRawCdpSocket(wsUrl, timeoutMs)
  } catch {
    return null
  }
}

/** 在指定端口的真实浏览器中创建新标签页并返回 targetId */
export async function createCdpTab(
  port: number,
  url: string,
  opts?: { activate?: boolean; background?: boolean }
): Promise<string | null> {
  const browser = await connectCdpBrowser(port, 4000)
  if (!browser) return null
  try {
    const created = await browser.send<{ targetId?: string }>('Target.createTarget', {
      url,
      background: Boolean(opts?.background)
    })
    const targetId = typeof created.targetId === 'string' ? created.targetId : null
    if (targetId && opts?.activate && !opts?.background) {
      await browser.send('Target.activateTarget', { targetId }).catch(() => undefined)
    }
    return targetId
  } catch {
    return null
  } finally {
    browser.close()
  }
}

/** 关闭真实浏览器中的指定标签页 */
export async function closeCdpTab(port: number, targetId: string): Promise<boolean> {
  const browser = await connectCdpBrowser(port, 3000)
  if (!browser) return false
  try {
    await browser.send('Target.closeTarget', { targetId })
    return true
  } catch {
    return false
  } finally {
    browser.close()
  }
}

/** 激活聚焦真实浏览器中的指定标签页 */
export async function activateCdpTab(port: number, targetId: string): Promise<boolean> {
  const browser = await connectCdpBrowser(port, 3000)
  if (!browser) return false
  try {
    await browser.send('Target.activateTarget', { targetId })
    return true
  } catch {
    return false
  } finally {
    browser.close()
  }
}

/** 设置外置真实浏览器窗口的屏幕坐标与尺寸（带幂等跳过：已对齐且非最小化时不触发无谓重排与 WindowServer 重绘） */
export async function setCdpWindowBounds(
  port: number,
  bounds: { left: number; top: number; width: number; height: number }
): Promise<boolean> {
  const browser = await connectCdpBrowser(port, 3000)
  if (!browser) return false
  try {
    const targetsRes = await browser.send<{
      targetInfos?: Array<{ targetId?: string; type?: string }>
    }>('Target.getTargets', {})
    const pageTarget = (targetsRes.targetInfos ?? []).find(
      (t) => (t.type === 'page' || t.type === 'app') && typeof t.targetId === 'string'
    )
    if (!pageTarget?.targetId) return false
    const winRes = await browser.send<{
      windowId?: number
      bounds?: {
        left?: number
        top?: number
        width?: number
        height?: number
        windowState?: string
      }
    }>('Browser.getWindowForTarget', {
      targetId: pageTarget.targetId
    })
    if (typeof winRes.windowId !== 'number') return false

    const targetLeft = Math.round(bounds.left)
    const targetTop = Math.round(bounds.top)
    const targetWidth = Math.max(480, Math.round(bounds.width))
    const targetHeight = Math.max(360, Math.round(bounds.height))
    const cur = winRes.bounds
    const isNormal = !cur?.windowState || cur.windowState === 'normal'
    const alreadyAligned =
      isNormal &&
      typeof cur?.left === 'number' &&
      typeof cur?.top === 'number' &&
      typeof cur?.width === 'number' &&
      typeof cur?.height === 'number' &&
      Math.abs(cur.left - targetLeft) <= 2 &&
      Math.abs(cur.top - targetTop) <= 2 &&
      Math.abs(cur.width - targetWidth) <= 2 &&
      Math.abs(cur.height - targetHeight) <= 2

    if (alreadyAligned) {
      return true
    }

    if (!isNormal) {
      await browser.send('Browser.setWindowBounds', {
        windowId: winRes.windowId,
        bounds: { windowState: 'normal' }
      })
    }
    await browser.send('Browser.setWindowBounds', {
      windowId: winRes.windowId,
      bounds: {
        left: targetLeft,
        top: targetTop,
        width: targetWidth,
        height: targetHeight,
        windowState: 'normal'
      }
    })
    return true
  } catch {
    return false
  } finally {
    browser.close()
  }
}

/** 跨平台还原（取消最小化）外置真实浏览器窗口（不切换用户当前激活的标签页） */
export async function restoreAndFocusCdpWindow(port: number): Promise<boolean> {
  const browser = await connectCdpBrowser(port, 2500)
  if (!browser) return false
  try {
    const targetsRes = await browser.send<{
      targetInfos?: Array<{ targetId?: string; type?: string }>
    }>('Target.getTargets', {})
    const pageTarget = (targetsRes.targetInfos ?? []).find(
      (t) => (t.type === 'page' || t.type === 'app') && typeof t.targetId === 'string'
    )
    if (!pageTarget?.targetId) return false
    const winRes = await browser
      .send<{ windowId?: number; bounds?: { windowState?: string } }>(
        'Browser.getWindowForTarget',
        { targetId: pageTarget.targetId }
      )
      .catch(() => null)
    if (typeof winRes?.windowId === 'number' && winRes.bounds?.windowState === 'minimized') {
      await browser
        .send('Browser.setWindowBounds', {
          windowId: winRes.windowId,
          bounds: { windowState: 'normal' }
        })
        .catch(() => undefined)
    }
    return true
  } catch {
    return false
  } finally {
    browser.close()
  }
}

/** 跨平台静默最小化外置真实浏览器窗口（用于分屏单显联动时在 Windows/Linux 上收起后台窗口，保持进程和登录态在线） */
export async function minimizeCdpWindow(port: number): Promise<boolean> {
  const browser = await connectCdpBrowser(port, 2500)
  if (!browser) return false
  try {
    const targetsRes = await browser.send<{
      targetInfos?: Array<{ targetId?: string; type?: string }>
    }>('Target.getTargets', {})
    const pageTarget = (targetsRes.targetInfos ?? []).find(
      (t) => (t.type === 'page' || t.type === 'app') && typeof t.targetId === 'string'
    )
    if (!pageTarget?.targetId) return false
    const winRes = await browser
      .send<{ windowId?: number; bounds?: { windowState?: string } }>(
        'Browser.getWindowForTarget',
        { targetId: pageTarget.targetId }
      )
      .catch(() => null)
    if (typeof winRes?.windowId === 'number' && winRes.bounds?.windowState !== 'minimized') {
      await browser
        .send('Browser.setWindowBounds', {
          windowId: winRes.windowId,
          bounds: { windowState: 'minimized' }
        })
        .catch(() => undefined)
    }
    return true
  } catch {
    return false
  } finally {
    browser.close()
  }
}

/** 为整个外置浏览器配置静默下载落盘目录（供 VT SA 3 份 JSON 自动下载拦截使用） */
export async function setCdpDownloadBehavior(
  port: number,
  downloadPath: string
): Promise<boolean> {
  const browser = await connectCdpBrowser(port, 4000)
  if (!browser) return false
  try {
    await browser.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath,
      eventsEnabled: true
    })
    return true
  } catch {
    return false
  } finally {
    browser.close()
  }
}

/** 递归收集 CDP Page.getFrameTree 返回的全部 frame（主框架 + 全部嵌套子帧） */
function flattenFrameTree(
  node: { frame?: { id?: string; url?: string }; childFrames?: unknown[] } | undefined,
  out: Array<{ frameId: string; url: string }>
): void {
  if (!node || typeof node !== 'object') return
  if (node.frame && typeof node.frame.id === 'string') {
    out.push({
      frameId: node.frame.id,
      url: typeof node.frame.url === 'string' ? node.frame.url : ''
    })
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      flattenFrameTree(
        child as { frame?: { id?: string; url?: string }; childFrames?: unknown[] },
        out
      )
    }
  }
}

/** 连接到具体某个页面 Target（按需连接、任务结束立刻 close() 零残留，内置 OOPIF 跨源 iframe 追踪） */
export async function connectCdpPage(
  port: number,
  targetId?: string,
  timeoutMs = 5000
): Promise<CdpPageClient | null> {
  const targets = await listCdpPageTargets(port, Math.min(timeoutMs, 3000))
  if (targets.length === 0) return null
  const chosen =
    (targetId ? targets.find((t) => t.id === targetId) : undefined) ??
    targets.find(
      (t) => t.url && !t.url.startsWith('devtools://') && !t.url.startsWith('chrome-extension://')
    ) ??
    targets[0]
  if (!chosen?.webSocketDebuggerUrl) return null

  let client: CdpBrowserClient
  try {
    client = await openRawCdpSocket(chosen.webSocketDebuggerUrl, timeoutMs)
  } catch {
    return null
  }

  let pageDomainEnabled = false
  const ensurePageEnabled = async (): Promise<void> => {
    if (pageDomainEnabled || client.isClosed()) return
    pageDomainEnabled = true
    await client.send('Page.enable', {}, 5000).catch(() => undefined)
  }

  // 跨源进程隔离 iframe（OOPIF）动态附着表：支持嵌套 payments.google.com / 3DS / 2FA 等全部跨域子帧
  const attachedIframes = new Map<
    string,
    { sessionId: string; targetId: string; url: string; closed: boolean }
  >()
  const pendingAutoAttachPromises = new Set<Promise<unknown>>()
  let autoAttachInitialized = false

  const handleAttachedToTarget = (params: Record<string, unknown>): void => {
    const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
    const info = params.targetInfo as
      | { targetId?: string; type?: string; url?: string }
      | undefined
    if (!childSessionId || !info?.targetId) return
    if (info.type === 'iframe') {
      attachedIframes.set(childSessionId, {
        sessionId: childSessionId,
        targetId: info.targetId,
        url: typeof info.url === 'string' ? info.url : '',
        closed: false
      })
      // 递归监控嵌套的下一级跨源 iframe（如 console.cloud.google.com → pangolin → payments.google.com → 3DS）
      const p = client
        .send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          3000,
          childSessionId
        )
        .catch(() => undefined)
        .finally(() => {
          pendingAutoAttachPromises.delete(p)
        })
      pendingAutoAttachPromises.add(p)
    }
  }

  client.onEvent('Target.attachedToTarget', handleAttachedToTarget)
  client.onEvent('Target.targetInfoChanged', (params) => {
    const info = params.targetInfo as { targetId?: string; url?: string } | undefined
    if (!info?.targetId) return
    for (const entry of attachedIframes.values()) {
      if (entry.targetId === info.targetId && typeof info.url === 'string') {
        entry.url = info.url
      }
    }
  })
  client.onEvent('Target.detachedFromTarget', (params) => {
    const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
    if (sid) {
      const entry = attachedIframes.get(sid)
      if (entry) entry.closed = true
      attachedIframes.delete(sid)
    }
  })

  const ensureOopifAutoAttach = async (): Promise<void> => {
    if (autoAttachInitialized || client.isClosed()) return
    autoAttachInitialized = true
    await client
      .send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        4000
      )
      .catch(() => undefined)
    // 等待多层嵌套 OOPIF（如 GCP 结算 → pangolin → payments.google.com）全部附着完成
    for (let round = 0; round < 3; round += 1) {
      await new Promise((r) => setTimeout(r, 80))
      if (pendingAutoAttachPromises.size === 0) break
      await Promise.all([...pendingAutoAttachPromises])
    }
  }

  const getURL = async (): Promise<string> => {
    try {
      const res = await client.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        { expression: 'window.location.href', returnByValue: true },
        5000
      )
      return typeof res.result?.value === 'string' ? res.result.value : chosen.url
    } catch {
      return chosen.url
    }
  }

  const evalInTargetSession = async <T = unknown>(
    expression: string,
    userGesture = true,
    sessionId?: string,
    timeout = 20_000
  ): Promise<T> => {
    const res = await client.send<{
      result?: { value?: T; type?: string; subtype?: string; description?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture
      },
      timeout,
      sessionId
    )
    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        '页面脚本执行异常'
      throw new Error(msg)
    }
    return res.result?.value as T
  }

  const executeJavaScript = async <T = unknown>(
    expression: string,
    userGesture = true
  ): Promise<T> => {
    return evalInTargetSession<T>(expression, userGesture, undefined, 25_000)
  }

  const loadURL = async (url: string, navTimeoutMs = 20_000): Promise<void> => {
    await ensurePageEnabled()
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let domSettleTimer: ReturnType<typeof setTimeout> | null = null
      const cleanup = (): void => {
        clearTimeout(timer)
        if (domSettleTimer) {
          clearTimeout(domSettleTimer)
          domSettleTimer = null
        }
        offLoad()
        offDom()
      }
      const finish = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const offLoad = client.onEvent('Page.loadEventFired', (_params, sid) => {
        if (!sid) finish()
      })
      const offDom = client.onEvent('Page.domContentEventFired', (_params, sid) => {
        if (!sid && !domSettleTimer) {
          domSettleTimer = setTimeout(finish, 450)
        }
      })
      const timer = setTimeout(finish, navTimeoutMs)
      void client
        .send<{ frameId?: string; errorText?: string }>(
          'Page.navigate',
          { url },
          Math.min(navTimeoutMs, 15_000)
        )
        .then((res) => {
          if (res?.errorText && res.errorText !== 'net::ERR_ABORTED') {
            fail(new Error(`页面导航失败 (${res.errorText})`))
          }
        })
        .catch((err: unknown) => {
          fail(err instanceof Error ? err : new Error(String(err)))
        })
    })
  }

  const reload = async (ignoreCache = false): Promise<void> => {
    await ensurePageEnabled()
    await client.send('Page.reload', { ignoreCache }, 8000)
  }

  const bringToFront = async (): Promise<void> => {
    await client.send('Page.bringToFront', {}, 3000).catch(() => undefined)
  }

  const listFrameRunners = async (): Promise<CdpFrameRunner[]> => {
    if (client.isClosed()) return []
    await ensurePageEnabled()
    await ensureOopifAutoAttach()

    const runners: CdpFrameRunner[] = []
    const oopifTargetIds = new Set<string>()
    for (const entry of attachedIframes.values()) {
      if (!entry.closed) oopifTargetIds.add(entry.targetId)
    }

    let topFrameId = 'main'
    let topFrameUrl = chosen.url
    const sameProcessChildren: Array<{ frameId: string; url: string }> = []

    try {
      const treeRes = await client.send<{
        frameTree?: { frame?: { id?: string; url?: string }; childFrames?: unknown[] }
      }>('Page.getFrameTree', {}, 5000)
      const flat: Array<{ frameId: string; url: string }> = []
      flattenFrameTree(treeRes.frameTree, flat)
      if (flat.length > 0) {
        topFrameId = flat[0].frameId
        topFrameUrl = flat[0].url || topFrameUrl
        for (let i = 1; i < flat.length; i += 1) {
          const f = flat[i]
          if (!oopifTargetIds.has(f.frameId)) {
            sameProcessChildren.push(f)
          }
        }
      }
    } catch {
      // 兜底保留主帧
    }

    // 1. 主帧（直接走主世界 Runtime.evaluate）
    runners.push({
      id: topFrameId,
      url: topFrameUrl,
      isTop: true,
      isDestroyed: () => client.isClosed(),
      executeJavaScript: <T = unknown>(expression: string, userGesture = true) =>
        evalInTargetSession<T>(expression, userGesture, undefined, 8000)
    })

    // 2. 同进程子 iframe（经 Page.createIsolatedWorld 执行）
    for (const child of sameProcessChildren) {
      runners.push({
        id: child.frameId,
        url: child.url,
        isTop: false,
        isDestroyed: () => client.isClosed(),
        executeJavaScript: async <T = unknown>(expression: string, userGesture = true) => {
          const world = await client.send<{ executionContextId?: number }>(
            'Page.createIsolatedWorld',
            {
              frameId: child.frameId,
              worldName: 'clouddock_frame_eval',
              grantUniveralAccess: false
            },
            4000
          )
          const ctxId = world.executionContextId
          if (typeof ctxId !== 'number') {
            throw new Error('无法创建子帧执行上下文')
          }
          const evalRes = await client.send<{
            result?: { value?: T }
            exceptionDetails?: { text?: string; exception?: { description?: string } }
          }>(
            'Runtime.evaluate',
            {
              expression,
              contextId: ctxId,
              awaitPromise: true,
              returnByValue: true,
              userGesture
            },
            7000
          )
          if (evalRes.exceptionDetails) {
            throw new Error(
              evalRes.exceptionDetails.exception?.description ||
                evalRes.exceptionDetails.text ||
                '子帧脚本执行异常'
            )
          }
          return evalRes.result?.value as T
        }
      })
    }

    // 3. 跨源进程隔离 iframe（OOPIF，如 payments.google.com / 3DS / 2FA：直接走 flattened sessionId 主世界！）
    for (const entry of attachedIframes.values()) {
      if (entry.closed) continue
      const captured = entry
      let liveUrl = captured.url
      if (!liveUrl || liveUrl === 'about:blank') {
        try {
          const href = await evalInTargetSession<string>(
            'window.location.href',
            false,
            captured.sessionId,
            2500
          )
          if (typeof href === 'string' && href) {
            liveUrl = href
            captured.url = href
          }
        } catch {
          // ignore
        }
      }
      runners.push({
        id: captured.targetId,
        url: liveUrl,
        isTop: false,
        isDestroyed: () => client.isClosed() || captured.closed,
        executeJavaScript: <T = unknown>(expression: string, userGesture = true) =>
          evalInTargetSession<T>(expression, userGesture, captured.sessionId, 8000),
        insertText: async (text: string) => {
          await client.send('Input.insertText', { text }, 5000, captured.sessionId)
        }
      })
    }

    return runners
  }

  const executeInAllFrames = async <T = unknown>(
    expression: string
  ): Promise<CdpFrameEvalResult<T>[]> => {
    const runners = await listFrameRunners()
    const results: CdpFrameEvalResult<T>[] = []
    for (const r of runners) {
      if (r.isDestroyed()) continue
      try {
        const value = await r.executeJavaScript<T>(expression, true)
        results.push({ frameId: r.id, url: r.url, value })
      } catch {
        // 单个受限或已卸载子帧跳过
      }
    }
    return results
  }

  const insertText = async (text: string): Promise<void> => {
    await client.send('Input.insertText', { text }, 5000)
  }

  const pressKey = async (
    key: string,
    code: string,
    windowsVirtualKeyCode: number,
    modifiers = 0
  ): Promise<void> => {
    await client.send(
      'Input.dispatchKeyEvent',
      {
        type: 'rawKeyDown',
        key,
        code,
        windowsVirtualKeyCode,
        nativeVirtualKeyCode: windowsVirtualKeyCode,
        modifiers
      },
      3000
    )
    await client.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode,
        nativeVirtualKeyCode: windowsVirtualKeyCode,
        modifiers
      },
      3000
    )
  }

  const clickAt = async (x: number, y: number): Promise<void> => {
    const px = Math.round(x)
    const py = Math.round(y)
    await client.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x: px, y: py, button: 'none' },
      3000
    )
    await client.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 },
      3000
    )
    await client.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 },
      3000
    )
  }

  return {
    port,
    targetId: chosen.id,
    send: client.send,
    onEvent: client.onEvent,
    getURL,
    loadURL,
    reload,
    bringToFront,
    executeJavaScript,
    executeInAllFrames,
    listFrameRunners,
    insertText,
    pressKey,
    clickAt,
    close: client.close,
    isClosed: client.isClosed
  }
}

/**
 * 列出外置浏览器中所有当前可见的活动页面（覆盖主窗口活动标签 + 同 Profile 弹出的 Google 登录/2FA 弹窗），
 * 按优先级排序：已获焦点 > 登录/验证/支付域 > 其余可见标签。调用方必须在 finally 中逐个 close()。
 */
export async function connectVisibleCdpPages(
  port: number,
  timeoutMs = 4000
): Promise<CdpPageClient[]> {
  const targets = (await listCdpPageTargets(port, Math.min(timeoutMs, 2500))).filter(
    (t) =>
      Boolean(t.webSocketDebuggerUrl) &&
      !t.url.startsWith('devtools://') &&
      !t.url.startsWith('chrome-extension://')
  )
  if (targets.length === 0) return []
  if (targets.length === 1) {
    const single = await connectCdpPage(port, targets[0].id, timeoutMs)
    return single ? [single] : []
  }

  const scored: Array<{ page: CdpPageClient; priority: number }> = []
  let fallbackPage: CdpPageClient | null = null

  for (const target of targets.slice(0, 12)) {
    const page = await connectCdpPage(port, target.id, Math.min(timeoutMs, 2500))
    if (!page) continue
    try {
      const state = await page.executeJavaScript<{
        visible?: boolean
        focused?: boolean
        href?: string
      }>(
        '({ visible: document.visibilityState === "visible", focused: Boolean(document.hasFocus && document.hasFocus()), href: location.href })',
        false
      )
      if (state?.visible) {
        const href = String(state.href || target.url || '').toLowerCase()
        const isAuthOrPay =
          href.includes('accounts.google.com') ||
          href.includes('payments.google.com') ||
          href.includes('signin') ||
          href.includes('login') ||
          href.includes('challenge') ||
          href.includes('verify')
        const priority = (state.focused ? 100 : 0) + (isAuthOrPay ? 40 : 0)
        scored.push({ page, priority })
        continue
      }
    } catch {
      // ignore probe failure
    }
    if (!fallbackPage) {
      fallbackPage = page
    } else {
      page.close()
    }
  }

  if (scored.length > 0) {
    fallbackPage?.close()
    scored.sort((a, b) => b.priority - a.priority)
    return scored.map((x) => x.page)
  }
  return fallbackPage ? [fallbackPage] : []
}

/** 连接到外置浏览器中当前「用户正在查看的可见活动标签页」（多标签下自动识别 visibilityState === 'visible'） */
export async function connectActiveCdpPage(
  port: number,
  timeoutMs = 4000
): Promise<CdpPageClient | null> {
  const pages = await connectVisibleCdpPages(port, timeoutMs)
  if (pages.length === 0) return null
  for (let i = 1; i < pages.length; i += 1) {
    pages[i].close()
  }
  return pages[0]
}

/**
 * 将 CdpPageClient 包装成与 Electron WebContents 核心页面操作兼容的轻量适配器，
 * 使既有的账单解析器（含跨源 payments iframe）、vt-api/page-ops.ts（4900 行）与 vt-sa/page-ops.ts（1100 行）
 * 无需重写即可直接驱动真内核浏览器！
 */
export function createCdpWebContentsAdapter(page: CdpPageClient): {
  wc: WebContents
  refreshUrl: () => Promise<string>
  dispose: () => void
} {
  let cachedUrl = ''
  let disposed = false
  let urlSyncTimer: ReturnType<typeof setInterval> | null = null

  const refreshUrl = async (): Promise<string> => {
    if (disposed || page.isClosed()) return cachedUrl
    try {
      const next = await page.getURL()
      if (next) cachedUrl = next
    } catch {
      // ignore transient eval error during navigation
    }
    return cachedUrl
  }

  // 监听主框架导航事件实时刷新 cachedUrl，保证同步的 wc.getURL() 始终返回最新地址
  const offNav = page.onEvent('Page.frameNavigated', (params, sid) => {
    if (sid) return
    const frame = params.frame as { parentId?: string; url?: string } | undefined
    if (frame && !frame.parentId && typeof frame.url === 'string') {
      cachedUrl = frame.url
    }
  })
  const offInPage = page.onEvent('Page.navigatedWithinDocument', (params, sid) => {
    if (sid) return
    if (typeof params.url === 'string') {
      cachedUrl = params.url
    }
  })
  void page.send('Page.enable', {}, 4000).catch(() => undefined)
  void refreshUrl()
  urlSyncTimer = setInterval(() => {
    void refreshUrl()
  }, 1200)
  urlSyncTimer.unref?.()

  const shim = {
    isDestroyed: (): boolean => disposed || page.isClosed(),
    getURL: (): string => cachedUrl,
    loadURL: async (url: string): Promise<void> => {
      cachedUrl = url
      await page.loadURL(url, 22_000)
      await refreshUrl()
    },
    reload: (): void => {
      void page.reload(false).catch(() => undefined)
    },
    focus: (): void => {
      void page.bringToFront().catch(() => undefined)
    },
    executeJavaScript: async (code: string, userGesture = true): Promise<unknown> => {
      return await page.executeJavaScript(code, userGesture)
    },
    insertText: async (text: string): Promise<void> => {
      await page.insertText(text)
    },
    __listCdpFrames: async (): Promise<CdpFrameRunner[]> => {
      return await page.listFrameRunners()
    },
    sendInputEvent: (ev: {
      type?: string
      x?: number
      y?: number
      keyCode?: string
      modifiers?: string[]
    }): void => {
      if (
        (ev.type === 'mouseDown' || ev.type === 'mouseUp') &&
        typeof ev.x === 'number' &&
        typeof ev.y === 'number'
      ) {
        if (ev.type === 'mouseDown') {
          void page.clickAt(ev.x, ev.y).catch(() => undefined)
        }
        return
      }
      if (ev.type === 'keyDown' && ev.keyCode) {
        const keyMap: Record<string, { key: string; code: string; vk: number }> = {
          Enter: { key: 'Enter', code: 'Enter', vk: 13 },
          Return: { key: 'Enter', code: 'Enter', vk: 13 },
          Escape: { key: 'Escape', code: 'Escape', vk: 27 },
          Tab: { key: 'Tab', code: 'Tab', vk: 9 },
          Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
          Down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
          Up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }
        }
        const mapped = keyMap[ev.keyCode]
        if (mapped) {
          void page.pressKey(mapped.key, mapped.code, mapped.vk).catch(() => undefined)
        }
      }
    }
  }

  return {
    wc: shim as unknown as WebContents,
    refreshUrl,
    dispose: () => {
      disposed = true
      if (urlSyncTimer) {
        clearInterval(urlSyncTimer)
        urlSyncTimer = null
      }
      offNav()
      offInPage()
      page.close()
    }
  }
}
