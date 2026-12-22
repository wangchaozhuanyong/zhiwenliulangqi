// 模块 8：内嵌网页原生右键菜单 + 仿 Chrome 整页实时翻译 & 始终翻译此站点规则
// 仅绑定到隔离浏览分区（persist:sess-*）的 WebContents，不影响应用宿主壳层。

import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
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
  openInNewTab: (url: string) => void
  getActiveWebContents: () => WebContents | null
  getHostWindow: () => BrowserWindow | null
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
          { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll }
        )
      } else if (params.selectionText && params.selectionText.trim().length > 0) {
        items.push({ label: '复制', role: 'copy' })
      }
      if (items.length === 0) return
      const win = BrowserWindow.fromWebContents(wc) ?? deps.getHostWindow() ?? undefined
      Menu.buildFromTemplate(items).popup({ window: win })
    })
  }

  const existingHost = deps.getHostWindow()
  if (existingHost && !existingHost.isDestroyed()) {
    attachShellEditMenu(existingHost.webContents)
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

  ipcMain.handle(CLOUDDOCK_CHANNELS.translateActiveToggle, async (event) => {
    assertMainWindowSender(event.sender, deps.getHostWindow)
    const wc = deps.getActiveWebContents()
    if (!wc || wc.isDestroyed()) return { ok: false, mode: 'original' as const }
    const mode = await togglePageTranslation(wc, translateDeps)
    return { ok: true, mode }
  })

  const onWebContentsCreated = (_event: Electron.Event, wc: WebContents): void => {
    const storagePath = wc.session.storagePath || ''
    if (!storagePath.includes('sess-')) {
      // 宿主壳层与独立窗口的地址栏 / 输入框右键菜单（剪切/复制/粘贴/全选）
      attachShellEditMenu(wc)
      return
    }
    if (hooked.has(wc)) return
    hooked.add(wc)

    wc.on('destroyed', () => {
      stopPageTranslateWatch(wc)
    })

    wc.on('did-start-navigation', (_ev, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        stopPageTranslateWatch(wc)
      }
    })

    // 若当前域名在「始终翻译此网站」列表中，页面加载完自动进入实时中文翻译模式（登录域除外）
    wc.on('did-finish-load', () => {
      if (wc.isDestroyed()) return
      const host = safeHostname(wc.getURL())
      if (!host || host === 'accounts.google.com' || host === 'accounts.youtube.com') return
      if (translateDeps.isAutoTranslateHost(host)) {
        setTimeout(() => {
          if (!wc.isDestroyed() && safeHostname(wc.getURL()) === host) {
            void translatePageToChinese(wc, translateDeps, { silentAuto: true })
          }
        }, 700)
      }
    })

    wc.on('context-menu', (_ctxEvent, params) => {
      if (wc.isDestroyed()) return
      const template: MenuItemConstructorOptions[] = []

      // 1. 链接上下文
      if (params.linkURL) {
        template.push(
          {
            label: '在新标签页中打开链接',
            click: () => deps.openInNewTab(params.linkURL)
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
            click: () => deps.openInNewTab(params.srcURL)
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
                `https://www.google.com/search?q=${encodeURIComponent(selected)}`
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

      if (currentHost && currentHost !== 'accounts.google.com') {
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
          click: () => deps.openInNewTab(`view-source:${currentUrl}`)
        },
        {
          label: '检查（开发者工具）',
          click: () => wc.inspectElement(params.x, params.y)
        }
      )

      const menu = Menu.buildFromTemplate(template)
      const hostWin = BrowserWindow.fromWebContents(wc) ?? deps.getHostWindow() ?? undefined
      menu.popup({ window: hostWin })
    })
  }

  app.on('web-contents-created', onWebContentsCreated)
  return () => {
    app.removeListener('web-contents-created', onWebContentsCreated)
    ipcMain.removeHandler(CLOUDDOCK_CHANNELS.translateActiveToggle)
  }
}
