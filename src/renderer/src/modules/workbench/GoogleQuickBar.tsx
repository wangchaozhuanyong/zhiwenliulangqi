// 同账号单窗口快捷控制条：自定义可增删改排序的「同号直达」链接 + 超出自动收进原生「更多 ▾」下拉菜单、
// 左右分屏、实时网页翻译、实时代理胶囊、C++ 指纹内核、正版 Chrome 登录、Cookie 导入与一键读账单
import { useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Input, Modal } from 'antd'
import {
  DEFAULT_QUICK_LINKS,
  GOOGLE_QUICK_URLS,
  formatCurrencyAmount,
  type QuickLinkItem,
  type SessionEnvProfile
} from '../../../../shared/modules'
import { useBrowserStore } from '../../stores/browser'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'
import QuickLinksManagerModal from './QuickLinksManagerModal'

/** 估算单个快捷链接胶囊的渲染宽度（含图标、文字、内边距与间距） */
function estimateQuickBtnWidth(item: QuickLinkItem): number {
  let textPx = 0
  for (const ch of item.label) {
    textPx += ch.charCodeAt(0) > 127 ? 12 : 7.2
  }
  return Math.min(168, Math.max(64, Math.ceil(textPx) + 42))
}

/** 构造用于复用已有标签页的匹配前缀（hostname + 去掉 query 的 pathname） */
function buildUrlMatchKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
    return `${u.hostname.toLowerCase()}${path.toLowerCase()}`
  } catch {
    return rawUrl.toLowerCase()
  }
}

export default function GoogleQuickBar(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const sessionId = useBrowserStore((s) => s.sessionId)
  const tabs = useBrowserStore((s) => s.tabs)
  const activeTabId = useBrowserStore((s) => s.activeTabId)
  const layoutType = useBrowserStore((s) => s.layout.type)
  const switchTab = useBrowserStore((s) => s.switchTab)
  const newTab = useBrowserStore((s) => s.newTab)
  const navigate = useBrowserStore((s) => s.navigate)
  const reload = useBrowserStore((s) => s.reload)
  const applySplitPreset = useBrowserStore((s) => s.applySplitPreset)
  const activeSession = useSessionsStore((s) => s.sessions.find((x) => x.id === s.activeId) ?? null)

  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const proxies = useCloudDockStore((s) => s.proxies)
  const settings = useCloudDockStore((s) => s.settings)
  const updateSettings = useCloudDockStore((s) => s.updateSettings)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const setOverlayModalOpen = useCloudDockStore((s) => s.setOverlayModalOpen)
  const getSessionEnv = useCloudDockStore((s) => s.getSessionEnv)
  const launchExternalBrowser = useCloudDockStore((s) => s.launchExternalBrowser)
  const syncExternalCookies = useCloudDockStore((s) => s.syncExternalCookies)
  const importRawCookies = useCloudDockStore((s) => s.importRawCookies)
  const readActivePageBilling = useCloudDockStore((s) => s.readActivePageBilling)

  const [envProfileState, setEnvProfileState] = useState<{
    sessionId: string
    profile: SessionEnvProfile
  } | null>(null)
  const envProfile =
    activeSession && envProfileState?.sessionId === activeSession.id
      ? envProfileState.profile
      : null
  const [launchingFp, setLaunchingFp] = useState(false)
  const [launchingLogin, setLaunchingLogin] = useState(false)
  const [syncingCookies, setSyncingCookies] = useState(false)
  const [readingBill, setReadingBill] = useState(false)
  const [launchedLoginSessions, setLaunchedLoginSessions] = useState<Record<string, boolean>>({})

  // 直接粘贴 Cookie 导入弹窗
  const [cookieModalOpen, setCookieModalOpen] = useState(false)
  const [cookieText, setCookieText] = useState('')
  const [importingCookies, setImportingCookies] = useState(false)

  // 自定义直达链接管理弹窗 + 左侧自适应宽度测量
  const [linksModalOpen, setLinksModalOpen] = useState(false)
  const leftBarRef = useRef<HTMLDivElement | null>(null)
  const [leftBarWidth, setLeftBarWidth] = useState(560)

  const quickLinks = useMemo(
    () => (Array.isArray(settings.quickLinks) ? settings.quickLinks : DEFAULT_QUICK_LINKS),
    [settings.quickLinks]
  )

  useEffect(() => {
    const el = leftBarRef.current
    if (!el) return
    const updateWidth = (): void => {
      const w = el.clientWidth
      if (w > 0) setLeftBarWidth(w)
    }
    updateWidth()
    const ro = new ResizeObserver(updateWidth)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 根据左侧可用宽度自动计算直显个数，超出的自动收进原生「更多 ▾」下拉菜单，绝不拥挤折行
  const { visibleLinks, overflowLinks } = useMemo(() => {
    if (quickLinks.length === 0) return { visibleLinks: [], overflowLinks: [] }
    // 预留：标题(58) + 分屏(58) + 翻译(60) + 管理+(30) + 间距余量(24) = 230px
    const fixedControlsPx = 230
    const moreBtnPx = 82
    const allTotalPx = quickLinks.reduce((sum, item) => sum + estimateQuickBtnWidth(item), 0)
    if (allTotalPx <= Math.max(120, leftBarWidth - fixedControlsPx)) {
      return { visibleLinks: quickLinks, overflowLinks: [] }
    }
    const budget = Math.max(90, leftBarWidth - fixedControlsPx - moreBtnPx)
    let used = 0
    let cut = 0
    for (let i = 0; i < quickLinks.length; i += 1) {
      const w = estimateQuickBtnWidth(quickLinks[i])
      if (cut > 0 && used + w > budget) break
      used += w
      cut += 1
    }
    return {
      visibleLinks: quickLinks.slice(0, cut),
      overflowLinks: quickLinks.slice(cut)
    }
  }, [quickLinks, leftBarWidth])

  const activeMeta = activeSession ? accountMeta[activeSession.id] : undefined
  const activeProxyId = activeMeta?.proxyId ?? null
  const activeDirectBypass = Boolean(activeMeta?.allowDirectBypass)
  const activeProxy = activeProxyId ? (proxies.find((p) => p.id === activeProxyId) ?? null) : null
  const isProxyOffline = Boolean(
    activeProxy && (!activeProxy.enabled || activeProxy.status === 'offline')
  )
  const isOverbound = Boolean(activeProxy && activeProxy.boundCount > activeProxy.maxBindings)

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null
  const activeUrlLower = (activeTab?.url || '').toLowerCase()
  const isGoogleSigninRejected = Boolean(
    activeUrlLower &&
      (activeUrlLower.includes('accounts.google.com/v3/signin/rejected') ||
        activeUrlLower.includes('disallowed_useragent'))
  )
  const shouldJumpAfterCookieSync = Boolean(
    !activeUrlLower ||
      activeUrlLower === 'about:blank' ||
      activeUrlLower.includes('accounts.google.com') ||
      activeUrlLower.includes('accounts.cloud.google.com')
  )

  useEffect(() => {
    if (!activeSession) return
    let cancelled = false
    const sid = activeSession.id
    void getSessionEnv(sid)
      .then((res) => {
        if (!cancelled) setEnvProfileState({ sessionId: sid, profile: res })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [
    activeSession,
    activeProxyId,
    settings.blockWebRtcLeak,
    settings.autoGeoSync,
    settings.browserLanguage,
    getSessionEnv
  ])

  // 监听外置 Chrome / C++ 指纹内核关闭后的自动 Cookie 回传事件
  useEffect(() => {
    const unsub = window.api.cloudDock.antiLeak.onCookiesSynced((res) => {
      if (res.ok) {
        message.success(res.hint || `已自动同步 ${res.importedCount} 条登录 Cookie 回工作台`, 5)
        if (activeSession && res.sessionId === activeSession.id && res.importedCount > 0) {
          if (shouldJumpAfterCookieSync) {
            void navigate(GOOGLE_QUICK_URLS.gcpBilling)
          } else {
            void reload()
          }
        }
      } else if (res.error) {
        message.warning(res.error)
      }
    })
    return () => unsub()
  }, [activeSession, shouldJumpAfterCookieSync, message, navigate, reload])

  const openQuickLink = async (link: QuickLinkItem, forceNewTab = false): Promise<void> => {
    if (!sessionId) {
      message.info('请先在左侧选择或创建一个谷歌账号窗口')
      return
    }
    if (!forceNewTab) {
      const needle = buildUrlMatchKey(link.url)
      const existing = tabs.find((tab) => tab.url.toLowerCase().includes(needle))
      if (existing) {
        await switchTab(existing.id)
        return
      }
    }
    await newTab(link.url)
  }

  const handleOpenOverflowMenu = async (e: React.MouseEvent<HTMLButtonElement>): Promise<void> => {
    const rect = e.currentTarget.getBoundingClientRect()
    const picked = await window.api.cloudDock.showQuickLinksMenu({
      items: overflowLinks,
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 2)
    })
    if (!picked) return
    if (picked.action === 'open') {
      await openQuickLink(picked.link)
    } else if (picked.action === 'add' || picked.action === 'manage') {
      openLinksModal()
    }
  }

  const openLinksModal = (): void => {
    setLinksModalOpen(true)
  }

  const closeLinksModal = (): void => {
    setLinksModalOpen(false)
  }

  const openDualSplit = async (): Promise<void> => {
    if (!sessionId) {
      message.info('请先在左侧选择一个谷歌账号窗口')
      return
    }
    const hasGcp = tabs.some((t) => t.url.toLowerCase().includes('console.cloud.google.com'))
    const hasAis = tabs.some((t) => t.url.toLowerCase().includes('aistudio.google.com'))
    if (!hasGcp) await newTab(GOOGLE_QUICK_URLS.gcpBilling)
    if (!hasAis) await newTab(GOOGLE_QUICK_URLS.aiStudio)
    if (layoutType !== 'split') {
      await applySplitPreset('two-columns')
      message.success('已开启左右分屏，可在同一窗口同时查看 GCP 与 AI Studio')
    } else {
      message.info('当前窗口已处于分屏模式，可在标签栏自由拖动分窗格')
    }
  }

  const handleReadCurrentBill = async (): Promise<void> => {
    if (!activeSession) return
    setReadingBill(true)
    const msgKey = `read-bill-${activeSession.id}`
    message.loading({
      key: msgKey,
      content: `正在后台自动进入 GCP 结算、赠金与 AI Studio 读取「${activeSession.name}」账单（无需切页）…`,
      duration: 0
    })
    try {
      const res = await readActivePageBilling(activeSession.id)
      if (!res.ok) {
        message.warning({
          key: msgKey,
          content: res.error || '未识别到账单数字',
          duration: 6
        })
        return
      }
      if (res.summaryText) {
        message.success({ key: msgKey, content: res.summaryText, duration: 6 })
        return
      }
      const platformLabel = res.platform === 'gcp_vt' ? 'GCP/VT' : 'AI Studio'
      const cur = res.currency || 'USD'
      const bal = res.normalizedBalance
      const balText =
        bal === null || bal === undefined
          ? ''
          : bal < 0
            ? `欠款 ${formatCurrencyAmount(Math.abs(bal), cur)}`
            : `可用余额 ${formatCurrencyAmount(bal, cur)}`
      const trialText =
        res.trialRemaining !== null && res.trialRemaining !== undefined
          ? ` · 赠金余 ${formatCurrencyAmount(res.trialRemaining, cur)}`
          : ''
      message.success({
        key: msgKey,
        content: `${platformLabel} [${cur}] 读取成功：原值 ${res.rawText ?? '—'} → ${balText}${trialText}`,
        duration: 6
      })
    } finally {
      setReadingBill(false)
    }
  }

  /** 若右侧当前标签页是真实网页（如 Azure / GCP / AI Studio），打开外置浏览器时直接带过去继续操作；
   * 若当前落在 Google v3/signin/rejected 或 accounts.cloud.google.com 登录拦截页，则自动解包 continue/continueUrl */
  const resolveActiveHttpUrl = (): string[] | undefined => {
    const cur = tabs.find((tab) => tab.id === activeTabId)?.url ?? ''
    if (!/^https?:\/\//i.test(cur)) return undefined
    try {
      const parsed = new URL(cur)
      const host = parsed.hostname.toLowerCase()
      const isRejectedOrCloudSignup =
        (host === 'accounts.google.com' && parsed.pathname.toLowerCase().includes('/signin/rejected')) ||
        host === 'accounts.cloud.google.com' ||
        cur.toLowerCase().includes('disallowed_useragent')
      if (isRejectedOrCloudSignup) {
        const cont = parsed.searchParams.get('continue') || parsed.searchParams.get('continueUrl')
        if (cont && /^https?:\/\//i.test(cont)) return [cont]
        return undefined
      }
      return [cur]
    } catch {
      return [cur]
    }
  }

  const handleLaunchFingerprintKernel = async (): Promise<void> => {
    if (!activeSession) return
    setLaunchingFp(true)
    try {
      const res = await launchExternalBrowser({
        sessionId: activeSession.id,
        mode: 'external_kernel',
        urls: resolveActiveHttpUrl()
      })
      if (res.ok) {
        setLaunchedLoginSessions((prev) => ({ ...prev, [activeSession.id]: true }))
        const proxyHint = res.localProxyPort
          ? `代理桥 127.0.0.1:${res.localProxyPort}`
          : '当前直连（绑代理后自动切换）'
        const pushHint =
          res.pushedCookieCount && res.pushedCookieCount > 0
            ? `已同步 ${res.pushedCookieCount} 条非 Google Cookie（Google 登录态独立防互踢）· `
            : 'Google 登录态与右侧彼此独立防互踢 · '
        const actionWord = res.reusedExisting ? '已切换到已打开的' : '已启动并置顶'
        message.success(
          `${actionWord} ${res.engineName || 'C++ 指纹内核'}（${pushHint}独立指纹种子 #${res.fingerprintSeedInt} · ${proxyHint}）。登录完请关闭外置窗口自动回传！`,
          7
        )
      } else if (res.needKernelSetup) {
        message.warning(res.error || '未检测到 fingerprint-chromium 内核，请先在设置页配置路径')
        setActiveView('settings')
      } else {
        message.error(res.error || '启动外置 C++ 指纹内核失败')
      }
    } finally {
      setLaunchingFp(false)
    }
  }

  const handleGoogleSafeLogin = async (): Promise<void> => {
    if (!activeSession) return
    setLaunchingLogin(true)
    try {
      const curUrls = resolveActiveHttpUrl()
      const res = await launchExternalBrowser({
        sessionId: activeSession.id,
        mode: 'google_login',
        urls: curUrls
      })
      if (res.ok) {
        setLaunchedLoginSessions((prev) => ({ ...prev, [activeSession.id]: true }))
        const proxyHint = res.localProxyPort
          ? `已挂载当前代理桥 127.0.0.1:${res.localProxyPort}`
          : '当前未绑代理'
        const pushHint =
          res.pushedCookieCount && res.pushedCookieCount > 0
            ? `已带入 ${res.pushedCookieCount} 条非 Google Cookie（Google 登录态独立防互踢）· `
            : 'Google 登录态独立隔离，不会导致右侧原号掉线 · '
        const actionWord = res.reusedExisting ? '已切换到已打开的' : '已启动并置顶'
        message.success(
          `${actionWord}「${res.engineName || '正版 Chrome'}」（${pushHint}${proxyHint}）。登录完关闭该 Chrome 窗口会自动安全回传工作台！`,
          7
        )
      } else if (res.needKernelSetup) {
        message.warning(res.error || '未检测到本机 Chrome，请在设置页配置路径')
        setActiveView('settings')
      } else {
        message.error(res.error || '启动正版 Chrome 失败')
      }
    } finally {
      setLaunchingLogin(false)
    }
  }

  const handleSyncCookiesNow = async (): Promise<void> => {
    if (!activeSession) return
    setSyncingCookies(true)
    try {
      const res = await syncExternalCookies(activeSession.id)
      if (res.ok) {
        message.success(res.hint || `已同步 ${res.importedCount} 条 Cookie`, 5)
        if (res.importedCount > 0) {
          if (shouldJumpAfterCookieSync) {
            await navigate(GOOGLE_QUICK_URLS.gcpBilling)
          } else {
            await reload()
          }
        }
      } else {
        message.warning(res.error || '同步失败', 6)
      }
    } finally {
      setSyncingCookies(false)
    }
  }

  const openCookieModal = (): void => {
    setCookieText('')
    setCookieModalOpen(true)
  }

  const closeCookieModal = (): void => {
    setCookieModalOpen(false)
  }

  const quickBarModalOpen = linksModalOpen || cookieModalOpen
  useEffect(() => {
    setOverlayModalOpen(quickBarModalOpen, 'quickbar')
    return () => setOverlayModalOpen(false, 'quickbar')
  }, [quickBarModalOpen, setOverlayModalOpen])

  const handleImportRawCookies = async (): Promise<void> => {
    if (!activeSession) return
    setImportingCookies(true)
    try {
      const res = await importRawCookies({
        sessionId: activeSession.id,
        rawText: cookieText
      })
      if (!res.ok) {
        message.error(res.error || '导入 Cookie 失败')
        return
      }
      closeCookieModal()
      message.success(`成功写入 ${res.importedCount} 条 Cookie，正在刷新页面进入已登录状态`)
      if (isGoogleSigninRejected) {
        await navigate(GOOGLE_QUICK_URLS.gcpBilling)
      } else {
        await reload()
      }
    } finally {
      setImportingCookies(false)
    }
  }

  const handleQuickAssignProxy = async (): Promise<void> => {
    if (!activeSession) return
    const res = await autoMatchProxies({
      sessionIds: [activeSession.id],
      onlyUnboundOrOffline: false
    })
    if (res.assignedCount > 0) {
      message.success(`已自动绑定代理「${res.assignments[0].proxyName}」`)
    } else {
      message.warning('代理池暂无可用在线代理，请先前往代理池测活或导入')
      setActiveView('proxies')
    }
  }

  const hasLaunchedLogin = Boolean(activeSession && launchedLoginSessions[activeSession.id])

  return (
    <>
      <div className="cd-quickbar">
        <div className="cd-quickbar-left" ref={leftBarRef}>
          <span
            style={{
              fontSize: 11,
              color: 'var(--cd-text-faint)',
              fontWeight: 600,
              flexShrink: 0,
              whiteSpace: 'nowrap'
            }}
          >
            同号直达：
          </span>

          {visibleLinks.map((link) => (
            <button
              key={link.id}
              type="button"
              className="cd-quick-btn"
              disabled={!sessionId}
              title={`${link.label}\n${link.url}\n（单击智能复用已有标签，按住 ⌘/Ctrl 点击强制新开标签）`}
              onClick={(e) => void openQuickLink(link, e.metaKey || e.ctrlKey)}
              style={{ maxWidth: 168, overflow: 'hidden', textOverflow: 'ellipsis' }}
            >
              <span>
                {link.icon ? `${link.icon} ` : ''}
                {link.label}
              </span>
            </button>
          ))}

          {overflowLinks.length > 0 && (
            <button
              type="button"
              className="cd-quick-btn"
              style={{
                borderColor: 'var(--cd-border-strong)',
                background: 'var(--cd-surface)',
                color: 'var(--cd-text)',
                flexShrink: 0
              }}
              title={`还有 ${overflowLinks.length} 个快捷直达链接（点击展开下拉菜单）`}
              onClick={(e) => void handleOpenOverflowMenu(e)}
            >
              <span>更多 ({overflowLinks.length}) ▾</span>
            </button>
          )}

          <button
            type="button"
            className="cd-quick-btn"
            style={{
              padding: '0 6px',
              borderColor: 'var(--cd-border)',
              color: 'var(--cd-text-muted)',
              flexShrink: 0
            }}
            title="自定义添加、修改、排序或删除「同号直达」快捷链接"
            onClick={openLinksModal}
          >
            <span>＋</span>
          </button>

          <span
            style={{
              width: 1,
              height: 14,
              background: 'var(--cd-border)',
              margin: '0 2px',
              flexShrink: 0
            }}
          />

          <button
            type="button"
            className="cd-quick-btn highlight"
            style={{ flexShrink: 0 }}
            disabled={!sessionId}
            onClick={() => void openDualSplit()}
            title="在同一个账号窗口中左右分屏打开 GCP Billing 与 AI Studio"
          >
            <span>◫ 分屏</span>
          </button>
          <button
            type="button"
            className="cd-quick-btn"
            style={{ flexShrink: 0 }}
            disabled={!sessionId}
            onClick={() => {
              void window.api.cloudDock.toggleTranslateActive()
            }}
            title="仿 Chrome 实时整页翻译 / 还原原文（穿透 Shadow DOM + 滚动/点击新内容自动翻译，支持设置始终翻译此网站）"
          >
            <span>🌐 翻译</span>
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {envProfile && (
            <span
              className="cd-mini-tag cd-mono"
              style={
                envProfile.webrtcBlocked
                  ? { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                  : undefined
              }
              title={`WebRTC 禁泄: ${envProfile.webrtcBlocked ? '开启' : '关闭'} | 语言: ${envProfile.locale} | 采集/C++内核时区: ${envProfile.timezone} | 固定指纹种子: #${envProfile.fingerprintSeedInt}`}
            >
              {envProfile.webrtcBlocked ? '🛡️ WebRTC禁泄' : 'WebRTC默认'} · {envProfile.locale}
            </span>
          )}

          {activeSession && (
            <button
              type="button"
              className={`cd-proxy-capsule cd-mono ${
                !activeProxy
                  ? activeDirectBypass || !settings.killSwitchEnabled
                    ? 'overbound'
                    : 'offline'
                  : isProxyOffline
                    ? 'offline'
                    : isOverbound
                      ? 'overbound'
                      : ''
              }`}
              title={
                !activeProxy
                  ? activeDirectBypass
                    ? '当前窗口已单独放行本地直连（跟随电脑当前网络 IP，豁免全局硬熔断）；点击可切换代理 IP 或收回直连豁免'
                    : !settings.killSwitchEnabled
                      ? '当前窗口未绑代理（全局硬熔断已关闭，当前走本地网络直连）；点击可绑定代理 IP'
                      : '当前窗口未绑代理且受全局硬熔断保护（已阻断直连）；点击绑定代理 IP'
                  : [
                      `代理：${activeProxy.name} (${activeProxy.protocol.toUpperCase()} ${activeProxy.host}:${activeProxy.port})`,
                      activeProxy.exitIp ? `当前出口 IP：${activeProxy.exitIp}` : '当前出口 IP：待测活',
                      activeMeta?.manualProxyOnly ? '🔒 仅手动指定 IP（不参与自动分配）' : '',
                      '点击切换代理 / 一键换新 IP'
                    ]
                      .filter(Boolean)
                      .join('\n')
              }
              onClick={() => openProxyPicker(activeSession.id)}
            >
              <span
                className={`cd-dot ${
                  !activeProxy
                    ? activeDirectBypass || !settings.killSwitchEnabled
                      ? 'cd-dot-amber'
                      : 'cd-dot-red'
                    : isProxyOffline
                      ? 'cd-dot-red'
                      : isOverbound
                        ? 'cd-dot-amber'
                        : 'cd-dot-green'
                }`}
              />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {activeMeta?.manualProxyOnly ? '🔒 ' : ''}
                {!activeProxy
                  ? activeDirectBypass
                    ? '直连（已免熔断） · 点击选 IP'
                    : !settings.killSwitchEnabled
                      ? '未绑代理（已直连） · 点击选 IP'
                      : '未绑代理 · 点击选 IP'
                  : isProxyOffline
                    ? `⚠ ${activeProxy.country} 离线 · 点击换绑`
                    : `${activeProxy.country} · ${activeProxy.host} · ${activeProxy.boundCount}/${activeProxy.maxBindings}${activeProxy.latencyMs ? ` · ${activeProxy.latencyMs}ms` : ''}`}
              </span>
            </button>
          )}

          {activeSession && (
            <button
              type="button"
              className="cd-btn"
              style={{
                height: 24,
                padding: '0 8px',
                fontSize: 11,
                borderColor: 'var(--cd-purple)',
                color: 'var(--cd-purple)',
                background: 'var(--cd-purple-soft)'
              }}
              disabled={launchingFp}
              title="高危起号 / 首次绑卡专用：用独立隔离的 C++ 指纹内核打开当前页面（独立硬件指纹 + 共享本地代理桥；为防 Google 跨内核互踢掉线，Google 需独立登录，关窗自动回传）"
              onClick={() => void handleLaunchFingerprintKernel()}
            >
              <span>{launchingFp ? '启动中...' : '🧬 C++指纹内核'}</span>
            </button>
          )}

          {activeSession && (
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
              disabled={launchingLogin}
              title="用本机正版 Chrome 独立隔离登录 Google（不会克隆破坏右侧已有 Google 登录态，自动置顶窗口；登录完关闭该 Chrome 即自动回传工作台）"
              onClick={() => void handleGoogleSafeLogin()}
            >
              <span>{launchingLogin ? '启动中...' : '🔑 正版Chrome登录'}</span>
            </button>
          )}

          {activeSession && (
            <button
              type="button"
              className={`cd-btn ${hasLaunchedLogin ? 'cd-btn-soft' : ''}`}
              style={{
                height: 24,
                padding: '0 8px',
                fontSize: 11,
                ...(hasLaunchedLogin
                  ? {
                      borderColor: 'var(--cd-green)',
                      color: 'var(--cd-green)',
                      background: 'var(--cd-green-soft)'
                    }
                  : {})
              }}
              disabled={syncingCookies}
              title="将「C++指纹内核」或「正版Chrome」中的 Google 登录态一键同步回左侧当前工作台（无需关闭外置窗口也可直接点同步）"
              onClick={() => void handleSyncCookiesNow()}
            >
              <span>{syncingCookies ? '同步中...' : '🔄 同步登录态'}</span>
            </button>
          )}

          {activeSession && (
            <button
              type="button"
              className="cd-btn"
              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
              title="直接粘贴 Cookie-Editor JSON / Netscape Cookie 免登注入当前窗口"
              onClick={openCookieModal}
            >
              <span>🍪 导入Cookie</span>
            </button>
          )}

          {activeSession && (
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              style={{ height: 24, padding: '0 8px', fontSize: 11 }}
              disabled={readingBill}
              title="任意页面点击即可自动在后台读取本号 GCP 余额、赠金与 AI Studio 余额（无需手动切页，也不打断当前浏览）"
              onClick={() => void handleReadCurrentBill()}
            >
              <span>{readingBill ? '⏳ 自动读取中...' : '⚡ 读账单'}</span>
            </button>
          )}
        </div>
      </div>

      {/* 自动捕获 Google "此浏览器或应用可能不安全" 拦截页，弹出零风控一键救场条 */}
      {activeSession && isGoogleSigninRejected && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '7px 14px',
            background: 'var(--cd-amber-soft)',
            borderBottom: '1px solid var(--cd-amber)',
            fontSize: 12,
            flexShrink: 0,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong style={{ color: 'var(--cd-amber)' }}>
              ⚠ Google 拦截了内嵌 WebView 登录页（「此浏览器或应用可能不安全」）
            </strong>
            <span style={{ color: 'var(--cd-text-muted)' }}>
              {!activeProxy
                ? '且当前窗口未绑住宅代理：建议先绑定代理，再用本机正版 Chrome 登录并自动同步回本窗口'
                : '登录环节请点右侧按钮用本机正版 Chrome（已自动挂载本窗口代理）安全登录，完成后自动同步免登回工作台'}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {!activeProxy && (
              <button
                type="button"
                className="cd-btn cd-btn-soft"
                style={{ height: 24, fontSize: 11 }}
                onClick={() => void handleQuickAssignProxy()}
              >
                ⚡ 先绑一条住宅代理
              </button>
            )}
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 24, fontSize: 11 }}
              disabled={launchingLogin}
              onClick={() => void handleGoogleSafeLogin()}
            >
              🔑 用正版 Chrome 安全登录（过风控）
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 24, fontSize: 11 }}
              disabled={syncingCookies}
              onClick={() => void handleSyncCookiesNow()}
            >
              🔄 同步登录态回本窗口
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 24, fontSize: 11 }}
              onClick={openCookieModal}
            >
              🍪 粘贴导入 Cookie
            </button>
          </div>
        </div>
      )}

      {/* 自定义「同号直达」快捷链接管理弹窗 */}
      <QuickLinksManagerModal
        open={linksModalOpen}
        links={quickLinks}
        visibleCount={visibleLinks.length}
        currentTabUrl={activeTab?.url || ''}
        currentTabTitle={activeTab?.title || ''}
        onSave={async (nextLinks) => {
          await updateSettings({ quickLinks: nextLinks })
        }}
        onClose={closeLinksModal}
      />

      <Modal
        title={`导入 Cookie 到「${activeSession?.name || '当前窗口'}」`}
        open={cookieModalOpen}
        confirmLoading={importingCookies}
        onOk={() => void handleImportRawCookies()}
        onCancel={closeCookieModal}
        okText="写入并刷新页面"
        cancelText="取消"
        width={580}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-muted)', lineHeight: 1.6 }}>
            支持直接粘贴以下任意格式的 Google 登录态 Cookie（写入后自动跳过{' '}
            <code className="cd-mono">accounts.google.com</code> 登录校验）：
            <br />• <strong>JSON 数组</strong>（Chrome 扩展 Cookie-Editor / EditThisCookie / AdsPower
            导出格式）
            <br />• <strong>Netscape cookies.txt</strong>（Tab 分隔格式）或{' '}
            <code className="cd-mono">SID=...; HSID=...</code> 请求头
          </div>
          <Input.TextArea
            rows={8}
            value={cookieText}
            onChange={(e) => setCookieText(e.target.value)}
            placeholder='[{"name":"SID","value":"...","domain":".google.com","path":"/","secure":true}]'
            style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 12 }}
          />
        </div>
      </Modal>
    </>
  )
}
