// 模块 8：内嵌网页原生右键菜单 + 仿 Chrome 整页实时翻译 & 始终翻译此站点规则
// 仅绑定到隔离浏览分区（persist:sess-*）的 WebContents，不影响应用宿主壳层。
// 额外包含零侵入的 input-event 兜底：对类似 Azure Portal 等对整页 contextmenu 调用 preventDefault()
// 却未弹出任何自有菜单的页面，在确认站点确实未渲染浮层菜单时自动唤起浏览器原生右键菜单
//（零原型链篡改、零常驻页面脚本注入、登录/支付风控域零 DOM 探针）。

import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  webContents,
  type MenuItemConstructorOptions,
  type View,
  type WebContents
} from 'electron'
import { CLOUDDOCK_CHANNELS } from '../../../shared/modules'
import { assertMainWindowSender } from '../ipc-guard'
import type { CloudDockStorage } from '../storage'
import type { CloudDockSettingsModule } from '../settings'
import {
  isPageCurrentlyTranslated,
  restorePageOriginalText,
  stopPageTranslateWatch,
  togglePageTranslation,
  translatePageToChinese,
  translateSelectionToChinese,
  type PageTranslateHostDeps
} from './translator'

export interface ContextMenuModuleDeps {
  storage: CloudDockStorage
  settings: CloudDockSettingsModule
  openInNewTab: (url: string, sourceWc?: WebContents) => void
  getActiveWebContents: () => WebContents | null
  getHostWindow: () => BrowserWindow | null
}

interface MenuContextParams {
  x: number
  y: number
  linkURL: string
  srcURL: string
  mediaType: string
  isEditable: boolean
  selectionText: string
  editFlags: {
    canUndo: boolean
    canRedo: boolean
    canCut: boolean
    canCopy: boolean
    canPaste: boolean
    canSelectAll: boolean
  }
}

interface FallbackDomProbeResult {
  hasCustomMenu: boolean
  hitIframe: boolean
  linkURL: string
  srcURL: string
  mediaType: string
  isEditable: boolean
  selectionText: string
}

const SENSITIVE_NO_PROBE_HOSTS = [
  'accounts.google.com',
  'accounts.youtube.com',
  'payments.google.com',
  'pay.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'login.windows.net',
  'checkout.stripe.com',
  'challenges.cloudflare.com'
]

function isSensitiveNoProbeHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  if (!h) return true
  return SENSITIVE_NO_PROBE_HOSTS.some((d) => h === d || h.endsWith(`.${d}`))
}

function truncateLabel(text: string, maxLen = 28): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen)}…`
}

function safeHostname(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.hostname.toLowerCase()
  } catch {
    return ''
  }
}

function viewContainsWebContents(root: View, target: WebContents): boolean {
  for (const child of root.children) {
    const maybeWc = (child as { webContents?: WebContents }).webContents
    if (maybeWc === target) return true
    if (child.children.length > 0 && viewContainsWebContents(child, target)) return true
  }
  return false
}

/** 精确反查任意 WebContents（含嵌套在 BottomRoundedContainer 内的 WebContentsView 与独立窗）的真实宿主 BrowserWindow */
function resolveOwnerWindow(
  wc: WebContents,
  fallbackHost: () => BrowserWindow | null
): BrowserWindow | undefined {
  const direct = BrowserWindow.fromWebContents(wc)
  if (direct && !direct.isDestroyed()) return direct
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      if (win.contentView && viewContainsWebContents(win.contentView, wc)) {
        return win
      }
    } catch {
      // ignore transient view tree state
    }
  }
  const host = fallbackHost()
  return host && !host.isDestroyed() ? host : undefined
}

/**
 * 仅在用户真实右键且页面调用 preventDefault() 吞掉原生 context-menu 时按需执行的单次只读 DOM 探针：
 * 1. 检测点击点附近是否实际弹出了站点自有浮动右键菜单（如 Azure .fxs-contextMenu / [role="menu"]），避免遮挡；
 * 2. 读取命中点下方的链接、图片、选中文字与输入框状态，用于渲染完整的仿 Chrome 右键菜单。
 */
function buildRightClickFallbackProbeScript(x: number, y: number): string {
  return `(() => {
    const px = ${Math.round(x)};
    const py = ${Math.round(y)};
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;

    // 1. 检查鼠标点附近是否刚出现了可见的浮动上下文菜单（排除整页导航栏/侧边栏）
    const menuSelectors = [
      '.fxs-contextMenu',
      '.fxs-contextmenu',
      '.ms-ContextualMenu',
      '.ms-Callout-main [role="menu"]',
      '.cdk-overlay-pane [role="menu"]',
      '[role="menu"]',
      '[class*="contextmenu" i]',
      '[class*="context-menu" i]'
    ].join(',');
    let hasCustomMenu = false;
    try {
      const candidates = document.querySelectorAll(menuSelectors);
      for (const el of candidates) {
        if (!(el instanceof HTMLElement)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 20) continue;
        if (r.width > vw * 0.65 || r.height > vh * 0.85) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) continue;
        // 必须是浮动定位或位于 overlay 容器内，且靠近点击坐标（排除固定侧栏/顶栏菜单）
        let isFloating = cs.position === 'fixed' || cs.position === 'absolute';
        if (!isFloating) {
          let p = el.parentElement;
          for (let d = 0; d < 5 && p; d += 1, p = p.parentElement) {
            const pcs = getComputedStyle(p);
            if (pcs.position === 'fixed' || pcs.position === 'absolute') {
              isFloating = true;
              break;
            }
          }
        }
        if (!isFloating) continue;
        const dx = px < r.left ? r.left - px : px > r.right ? px - r.right : 0;
        const dy = py < r.top ? r.top - py : py > r.bottom ? py - r.bottom : 0;
        if (dx <= 140 && dy <= 140) {
          hasCustomMenu = true;
          break;
        }
      }
    } catch {}

    // 2. 穿透 Shadow DOM 采集点击点下方的链接/图片/输入框与选中文本
    let hit = null;
    try {
      let root = document;
      let cur = root.elementFromPoint(px, py);
      for (let depth = 0; depth < 8 && cur && cur.shadowRoot; depth += 1) {
        const inner = cur.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === cur) break;
        cur = inner;
      }
      hit = cur;
    } catch {}

    const hitIframe = Boolean(hit && hit.tagName === 'IFRAME');
    let linkURL = '';
    let srcURL = '';
    let mediaType = 'none';
    let isEditable = false;

    if (hit instanceof HTMLElement) {
      if (hit.tagName === 'IMG') {
        const imgSrc = hit.getAttribute('src') || hit.currentSrc || '';
        if (imgSrc && /^https?:\\/\\//i.test(imgSrc)) {
          srcURL = imgSrc;
          mediaType = 'image';
        }
      }
      const anchor = hit.closest ? hit.closest('a[href]') : null;
      if (anchor && anchor.href && /^https?:\\/\\//i.test(anchor.href)) {
        linkURL = anchor.href;
      }
      const tag = hit.tagName;
      if (
        (tag === 'INPUT' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file'].includes(String(hit.type || '').toLowerCase()) && !hit.readOnly && !hit.disabled) ||
        (tag === 'TEXTAREA' && !hit.readOnly && !hit.disabled) ||
        hit.isContentEditable
      ) {
        isEditable = true;
      }
    }

    let selectionText = '';
    try {
      selectionText = String(window.getSelection ? window.getSelection() : '').trim();
    } catch {}

    return { hasCustomMenu, hitIframe, linkURL, srcURL, mediaType, isEditable, selectionText };
  })()`
}

export function attachBrowserContextMenuHook(deps: ContextMenuModuleDeps): () => void {
  const hooked = new WeakSet<WebContents>()
  const shellHooked = new WeakSet<WebContents>()

  const attachShellEditMenu = (wc: WebContents): void => {
    if (wc.isDestroyed() || shellHooked.has(wc)) return
    shellHooked.add(wc)
    wc.on('context-menu', (_ev, params) => {
      if (wc.isDestroyed()) return
      const items: MenuItemConstructorOptions[] = []
      if (params.isEditable) {
        items.push(
          {
            label: '撤销',
            enabled: params.editFlags.canUndo,
            click: () => {
              if (!wc.isDestroyed()) wc.undo()
            }
          },
          {
            label: '重做',
            enabled: params.editFlags.canRedo,
            click: () => {
              if (!wc.isDestroyed()) wc.redo()
            }
          },
          { type: 'separator' },
          {
            label: '剪切',
            enabled: params.editFlags.canCut,
            click: () => {
              if (!wc.isDestroyed()) wc.cut()
            }
          },
          {
            label: '复制',
            enabled: params.editFlags.canCopy,
            click: () => {
              if (!wc.isDestroyed()) wc.copy()
            }
          },
          {
            label: '粘贴',
            enabled: true,
            click: () => {
              if (!wc.isDestroyed()) wc.paste()
            }
          },
          {
            label: '粘贴为纯文本',
            enabled: true,
            click: () => {
              if (!wc.isDestroyed()) wc.pasteAndMatchStyle()
            }
          },
          {
            label: '全选',
            enabled: params.editFlags.canSelectAll,
            click: () => {
              if (!wc.isDestroyed()) wc.selectAll()
            }
          }
        )
      } else if (params.selectionText && params.selectionText.trim().length > 0) {
        items.push({
          label: '复制',
          click: () => {
            if (!wc.isDestroyed()) wc.copy()
          }
        })
      }
      if (items.length === 0) return
      const win = resolveOwnerWindow(wc, deps.getHostWindow)
      Menu.buildFromTemplate(items).popup({ window: win })
    })
  }

  const translateDeps: PageTranslateHostDeps = {
    isAutoTranslateHost: (hostname: string) => {
      const list = deps.storage.getCached().settings.autoTranslateHosts ?? []
      return list.includes(hostname.toLowerCase())
    },
    setAutoTranslateHost: async (hostname: string, enabled: boolean) => {
      const clean = hostname.trim().toLowerCase()
      if (!clean) return
      const cur = deps.storage.getCached().settings.autoTranslateHosts ?? []
      const next = enabled ? [...new Set([...cur, clean])] : cur.filter((h) => h !== clean)
      await deps.settings.update({ autoTranslateHosts: next })
    }
  }

  const showSessionPageContextMenu = (
    wc: WebContents,
    params: MenuContextParams,
    onMenuClosed?: () => void
  ): void => {
    if (wc.isDestroyed()) return
    const template: MenuItemConstructorOptions[] = []

    // 1. 链接上下文
    if (params.linkURL) {
      template.push(
        {
          label: '在新标签页中打开链接',
          click: () => deps.openInNewTab(params.linkURL, wc)
        },
        {
          label: '复制链接地址',
          click: () => clipboard.writeText(params.linkURL)
        },
        { type: 'separator' }
      )
    }

    // 2. 图片上下文
    if (params.mediaType === 'image' && params.srcURL) {
      template.push(
        {
          label: '在新标签页中打开图片',
          click: () => deps.openInNewTab(params.srcURL, wc)
        },
        {
          label: '复制图片',
          click: () => wc.copyImageAt(params.x, params.y)
        },
        {
          label: '复制图片地址',
          click: () => clipboard.writeText(params.srcURL)
        },
        {
          label: '图片另存为…',
          click: () => wc.downloadURL(params.srcURL)
        },
        { type: 'separator' }
      )
    }

    // 3. 输入框编辑上下文
    if (params.isEditable) {
      template.push(
        { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
        { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        {
          label: '粘贴为纯文本',
          enabled: params.editFlags.canPaste,
          click: () => wc.pasteAndMatchStyle()
        },
        { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
        { type: 'separator' }
      )
    } else if (params.selectionText && params.selectionText.trim().length > 0) {
      // 4. 选中文本上下文
      const selected = params.selectionText.trim()
      template.push(
        { label: '复制', role: 'copy' },
        {
          label: `翻译「${truncateLabel(selected, 18)}」为中文`,
          click: () => void translateSelectionToChinese(wc, selected)
        },
        {
          label: `使用 Google 搜索「${truncateLabel(selected)}」`,
          click: () =>
            deps.openInNewTab(
              `https://www.google.com/search?q=${encodeURIComponent(selected)}`,
              wc
            )
        },
        { type: 'separator' }
      )
    }

    // 5. 常规页面导航与仿 Chrome 实时翻译控制
    const currentUrl = wc.getURL()
    const currentHost = safeHostname(currentUrl)
    const translatedNow = isPageCurrentlyTranslated(wc)
    const isAlwaysHost = Boolean(currentHost && translateDeps.isAutoTranslateHost(currentHost))

    template.push(
      {
        label: '返回',
        enabled: wc.navigationHistory.canGoBack(),
        click: () => wc.navigationHistory.goBack()
      },
      {
        label: '前进',
        enabled: wc.navigationHistory.canGoForward(),
        click: () => wc.navigationHistory.goForward()
      },
      {
        label: '重新加载',
        click: () => wc.reload()
      },
      {
        label: '强制刷新（忽略缓存）',
        click: () => wc.reloadIgnoringCache()
      },
      { type: 'separator' },
      {
        label: translatedNow ? '还原网页原文' : '翻译成中文（简体）',
        click: () => {
          if (translatedNow) void restorePageOriginalText(wc)
          else void translatePageToChinese(wc, translateDeps)
        }
      }
    )

    if (currentHost && !isSensitiveNoProbeHost(currentHost)) {
      template.push({
        label: `始终翻译 ${currentHost}`,
        type: 'checkbox',
        checked: isAlwaysHost,
        click: () => {
          const nextEnabled = !isAlwaysHost
          void translateDeps.setAutoTranslateHost(currentHost, nextEnabled).then(() => {
            if (!wc.isDestroyed()) {
              void wc
                .executeJavaScript(
                  `window.__cdTr && window.__cdTr.setAlways(${JSON.stringify(currentHost)}, ${nextEnabled})`
                )
                .catch(() => undefined)
              if (nextEnabled && !isPageCurrentlyTranslated(wc)) {
                void translatePageToChinese(wc, translateDeps)
              }
            }
          })
        }
      })
    }

    template.push(
      { type: 'separator' },
      {
        label: '复制当前网址',
        enabled: Boolean(currentUrl),
        click: () => clipboard.writeText(currentUrl)
      },
      {
        label: '打印…',
        click: () => wc.print()
      },
      { type: 'separator' },
      {
        label: '查看网页源代码',
        enabled: Boolean(currentUrl && !currentUrl.startsWith('view-source:')),
        click: () => deps.openInNewTab(`view-source:${currentUrl}`, wc)
      },
      {
        label: '检查（开发者工具）',
        click: () => wc.inspectElement(Math.round(params.x), Math.round(params.y))
      }
    )

    const menu = Menu.buildFromTemplate(template)
    const hostWin = resolveOwnerWindow(wc, deps.getHostWindow)
    menu.popup({
      window: hostWin,
      callback: () => {
        onMenuClosed?.()
      }
    })
  }

  const attachSessionWebContents = (wc: WebContents): void => {
    if (wc.isDestroyed()) return
    // 跳过 DevTools 自身视图，保留其原生检查菜单
    if ((wc.getType() as string) === 'devtools') return

    const storagePath = wc.session.storagePath || ''
    if (!storagePath.includes('sess-')) {
      // 宿主壳层与独立窗口的地址栏 / 输入框右键菜单（剪切/复制/粘贴/全选）
      attachShellEditMenu(wc)
      return
    }
    if (hooked.has(wc)) return
    hooked.add(wc)

    let pendingFallbackTimer: ReturnType<typeof setTimeout> | null = null
    let lastNativeContextMenuAt = 0
    let rightDownOrigin: { x: number; y: number; at: number; shiftKey: boolean } | null = null

    const clearPendingFallback = (): void => {
      if (pendingFallbackTimer !== null) {
        clearTimeout(pendingFallbackTimer)
        pendingFallbackTimer = null
      }
    }

    wc.on('destroyed', () => {
      clearPendingFallback()
      stopPageTranslateWatch(wc)
    })

    wc.on('did-start-navigation', (_ev, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        clearPendingFallback()
        stopPageTranslateWatch(wc)
      }
    })

    // 若当前域名在「始终翻译此网站」列表中，页面加载完自动进入实时中文翻译模式（登录/支付域除外）
    wc.on('did-finish-load', () => {
      if (wc.isDestroyed()) return
      const host = safeHostname(wc.getURL())
      if (!host || isSensitiveNoProbeHost(host)) return
      if (translateDeps.isAutoTranslateHost(host)) {
        setTimeout(() => {
          if (!wc.isDestroyed() && safeHostname(wc.getURL()) === host) {
            void translatePageToChinese(wc, translateDeps, { silentAuto: true })
          }
        }, 700)
      }
    })

    // 正常右键通道（99% 网站直接走这里，获得 Chromium 完整原生 params）
    wc.on('context-menu', (_ctxEvent, params) => {
      lastNativeContextMenuAt = Date.now()
      clearPendingFallback()
      showSessionPageContextMenu(
        wc,
        {
          x: params.x,
          y: params.y,
          linkURL: params.linkURL,
          srcURL: params.srcURL,
          mediaType: params.mediaType,
          isEditable: params.isEditable,
          selectionText: params.selectionText,
          editFlags: params.editFlags
        },
        () => {
          lastNativeContextMenuAt = Date.now()
        }
      )
    })

    // 零侵入兜底通道：监听主进程原生鼠标输入事件（不注入任何常驻脚本，不改 Event.prototype）。
    // 当网页对 contextmenu 调用 preventDefault() 却未渲染任何自定义右键菜单时（典型代表：Microsoft Azure Portal），
    // 在确认未出现站点浮动菜单后自动弹出完整浏览器右键菜单；按住 Shift+右键可始终强制唤起浏览器菜单。
    wc.on('input-event', (_ev, rawInput) => {
      const ie = rawInput as {
        type?: string
        button?: string
        x?: number
        y?: number
        modifiers?: string[]
      }
      const mods = Array.isArray(ie.modifiers) ? ie.modifiers : []
      const isCtrlClickMac =
        process.platform === 'darwin' && ie.button === 'left' && mods.includes('control')
      const isRightButton = ie.button === 'right' || isCtrlClickMac

      if (ie.type === 'mouseDown' && isRightButton) {
        rightDownOrigin = {
          x: typeof ie.x === 'number' ? ie.x : 0,
          y: typeof ie.y === 'number' ? ie.y : 0,
          at: Date.now(),
          shiftKey: mods.includes('shift')
        }
        return
      }

      if (ie.type === 'mouseUp' && isRightButton) {
        const x = typeof ie.x === 'number' ? ie.x : (rightDownOrigin?.x ?? 0)
        const y = typeof ie.y === 'number' ? ie.y : (rightDownOrigin?.y ?? 0)
        const shiftKey = mods.includes('shift') || Boolean(rightDownOrigin?.shiftKey)
        const origin = rightDownOrigin
        rightDownOrigin = null

        // 过滤右键长按拖拽手势（移动超过 18px 视为拖拽而非点击右键）
        if (origin && Math.hypot(x - origin.x, y - origin.y) > 18) return
        // 如果原生 context-menu 刚刚在 mouseDown 阶段已经触发（macOS 常见），直接跳过兜底
        if (Date.now() - lastNativeContextMenuAt < 800) return

        clearPendingFallback()
        const triggeredAt = Date.now()
        pendingFallbackTimer = setTimeout(() => {
          pendingFallbackTimer = null
          if (wc.isDestroyed()) return
          if (lastNativeContextMenuAt >= triggeredAt - 50) return

          const currentUrl = wc.getURL()
          const host = safeHostname(currentUrl)
          if (!host) return

          // 登录 / 支付 / 风控页不做任何 DOM 探针：仅当用户按住 Shift+右键 才强制弹出基础菜单
          if (isSensitiveNoProbeHost(host)) {
            if (!shiftKey) return
            showSessionPageContextMenu(wc, {
              x,
              y,
              linkURL: '',
              srcURL: '',
              mediaType: 'none',
              isEditable: false,
              selectionText: '',
              editFlags: {
                canUndo: false,
                canRedo: false,
                canCut: false,
                canCopy: false,
                canPaste: false,
                canSelectAll: true
              }
            })
            return
          }

          void (async () => {
            let probe: FallbackDomProbeResult | null = null
            try {
              probe = (await Promise.race([
                wc.executeJavaScript(buildRightClickFallbackProbeScript(x, y)),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 260))
              ])) as FallbackDomProbeResult | null
            } catch {
              probe = null
            }
            if (wc.isDestroyed() || lastNativeContextMenuAt >= triggeredAt - 50) return
            if (probe?.hasCustomMenu && !shiftKey) return

            // 若点击命中跨源子 iframe（如 Azure ReactBlade），检查子帧内是否弹出了自有右键菜单
            if (probe?.hitIframe && !shiftKey) {
              try {
                const subFrames = wc.mainFrame.framesInSubtree.filter((f) => f !== wc.mainFrame)
                for (const frame of subFrames) {
                  if (frame.isDestroyed()) continue
                  const hasSubMenu = (await Promise.race([
                    frame.executeJavaScript(`(() => {
                      const sels = '.fxs-contextMenu,.ms-ContextualMenu,[role="menu"],[class*="contextmenu" i],[class*="context-menu" i]';
                      for (const el of document.querySelectorAll(sels)) {
                        if (!(el instanceof HTMLElement)) continue;
                        const r = el.getBoundingClientRect();
                        if (r.width < 40 || r.height < 20 || r.width > innerWidth * 0.65) continue;
                        const cs = getComputedStyle(el);
                        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) continue;
                        if (cs.position === 'fixed' || cs.position === 'absolute') return true;
                      }
                      return false;
                    })()`),
                    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 160))
                  ])) as boolean
                  if (hasSubMenu) return
                }
              } catch {
                // ignore cross-frame probe failure
              }
            }

            if (wc.isDestroyed() || lastNativeContextMenuAt >= triggeredAt - 50) return
            showSessionPageContextMenu(wc, {
              x,
              y,
              linkURL: probe?.linkURL || '',
              srcURL: probe?.srcURL || '',
              mediaType: probe?.mediaType || 'none',
              isEditable: Boolean(probe?.isEditable),
              selectionText: probe?.selectionText || '',
              editFlags: {
                canUndo: true,
                canRedo: true,
                canCut: Boolean(probe?.isEditable),
                canCopy: Boolean(probe?.selectionText || probe?.isEditable),
                canPaste: Boolean(probe?.isEditable),
                canSelectAll: true
              }
            })
          })()
        }, 140)
      }
    })
  }

  ipcMain.handle(CLOUDDOCK_CHANNELS.translateActiveToggle, async (event) => {
    assertMainWindowSender(event.sender, deps.getHostWindow)
    const wc = deps.getActiveWebContents()
    if (!wc || wc.isDestroyed()) return { ok: false, mode: 'original' as const }
    const mode = await togglePageTranslation(wc, translateDeps)
    return { ok: true, mode }
  })

  // 启动时主动扫描已存在的全部 WebContents（含主窗与先于模块注册创建的标签视图），避免首开页面漏挂
  for (const existingWc of webContents.getAllWebContents()) {
    attachSessionWebContents(existingWc)
  }

  const onWebContentsCreated = (_event: Electron.Event, wc: WebContents): void => {
    attachSessionWebContents(wc)
  }

  app.on('web-contents-created', onWebContentsCreated)
  return () => {
    app.removeListener('web-contents-created', onWebContentsCreated)
    ipcMain.removeHandler(CLOUDDOCK_CHANNELS.translateActiveToggle)
  }
}
