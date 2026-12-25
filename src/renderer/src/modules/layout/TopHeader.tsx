import { useEffect, useMemo, useState } from 'react'
import { App as AntdApp } from 'antd'
import { computeProxyPoolStats, DEFAULT_QUICK_LINKS } from '../../../../shared/modules'
import brandLogoUrl from '../../../../../resources/logo-transparent-256.png'
import { useAppearanceStore } from '../../stores/appearance'
import { windowTrafficControls } from '../../stores/browser'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'
import QuickLinksManageModal from '../workbench/QuickLinksManageModal'

export default function TopHeader(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const activeId = useSessionsStore((s) => s.activeId)
  const sessions = useSessionsStore((s) => s.sessions)
  const activeView = useCloudDockStore((s) => s.activeView)
  const settings = useCloudDockStore((s) => s.settings)
  const runningBrowsers = useCloudDockStore((s) => s.runningBrowsers)
  const proxies = useCloudDockStore((s) => s.proxies)
  const vtApiRecords = useCloudDockStore((s) => s.vtApiRecords)
  const vtSaRecords = useCloudDockStore((s) => s.vtSaRecords)
  const vtApiState = useCloudDockStore((s) => s.vtApiState)
  const vtSaState = useCloudDockStore((s) => s.vtSaState)
  const vtCredBarOpen = useCloudDockStore((s) => s.vtCredBarOpen)
  const toggleVtCredBarOpen = useCloudDockStore((s) => s.toggleVtCredBarOpen)
  const splitDockActive = useCloudDockStore((s) => s.splitDockActive)
  const setSplitDock = useCloudDockStore((s) => s.setSplitDock)
  const snapRightBrowser = useCloudDockStore((s) => s.snapRightBrowser)
  const twoFaDrawerOpen = useCloudDockStore((s) => s.twoFaDrawerOpen)
  const toggleTwoFaDrawer = useCloudDockStore((s) => s.toggleTwoFaDrawer)
  const addressDrawerOpen = useCloudDockStore((s) => s.addressDrawerOpen)
  const toggleAddressDrawer = useCloudDockStore((s) => s.toggleAddressDrawer)
  const arrangeExternalWindows = useCloudDockStore((s) => s.arrangeExternalWindows)
  const closeAllExternalBrowsers = useCloudDockStore((s) => s.closeAllExternalBrowsers)
  const openUrlInExternalBrowser = useCloudDockStore((s) => s.openUrlInExternalBrowser)
  const toggleTranslateExternalPage = useCloudDockStore((s) => s.toggleTranslateExternalPage)
  const syncFrontmostBrowsers = useCloudDockStore((s) => s.syncFrontmostBrowsers)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const setQuickJumpOpen = useCloudDockStore((s) => s.setQuickJumpOpen)
  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme)
  const setMode = useAppearanceStore((s) => s.setMode)
  const [isOsFullscreen, setIsOsFullscreen] = useState(false)
  const [busyWindowOp, setBusyWindowOp] = useState(false)
  const [translatingPage, setTranslatingPage] = useState(false)
  const [quickLinksModalOpen, setQuickLinksModalOpen] = useState(false)
  const shortcutLabel = windowTrafficControls ? '⌘K' : 'Ctrl+K'

  useEffect(() => {
    let active = true
    void window.api.cloudDock
      .getWindowFullscreen()
      .then((full) => {
        if (active) setIsOsFullscreen(full)
      })
      .catch(() => undefined)
    const unsub = window.api.cloudDock.onWindowFullscreenChanged((full) => {
      setIsOsFullscreen(full)
    })
    return () => {
      active = false
      unsub()
    }
  }, [])

  const sessionNameMap = useMemo(
    () => new Map(sessions.map((s) => [s.id, s.name])),
    [sessions]
  )

  const runningTooltip = useMemo(() => {
    if (runningBrowsers.length === 0) {
      return '当前无运行中的真内核浏览器窗口；在工作台点任意账号的「▶ 打开」即可启动'
    }
    const lines = runningBrowsers.map((inst) => {
      const name = sessionNameMap.get(inst.sessionId) ?? inst.sessionId
      const kernel = inst.kernelMode === 'genuine_chrome' ? '正版Chrome' : 'C++指纹内核'
      return `• ${name}（${kernel} · PID ${inst.pid}）`
    })
    return `当前运行中的独立真内核环境（${runningBrowsers.length} 个）：\n${lines.join('\n')}`
  }, [runningBrowsers, sessionNameMap])

  // 与代理池页严格同源的口径 A：仅统计「实测在线」代理的剩余空位，分母固定为全池总容量
  const proxyStats = useMemo(() => computeProxyPoolStats(proxies), [proxies])
  const slotDotClass =
    proxyStats.onlineFreeSlots > 0
      ? 'cd-dot-green'
      : proxyStats.uncheckedFreeSlots > 0
        ? 'cd-dot-amber'
        : proxyStats.allTotalSlots > 0
          ? 'cd-dot-red'
          : 'cd-dot-gray'
  const slotTooltip = `代理池共 ${proxyStats.totalProxies} 条（实测在线 ${proxyStats.onlineCount} / 待测活 ${proxyStats.uncheckedCount} / 离线 ${proxyStats.offlineCount}${proxyStats.disabledCount > 0 ? ` / 禁用 ${proxyStats.disabledCount}` : ''}）\n实测在线空位：${proxyStats.onlineFreeSlots} 位 | 待测活潜力空位：${proxyStats.uncheckedFreeSlots} 位 | 已绑窗口：${proxyStats.usedSlots} / 全池总容量 ${proxyStats.allTotalSlots} 位`

  const handleArrange = async (mode: 'tile' | 'cascade'): Promise<void> => {
    if (busyWindowOp) return
    setBusyWindowOp(true)
    try {
      const res = await arrangeExternalWindows(mode)
      if (!res.ok) {
        message.warning(res.error || '排列窗口失败')
      } else {
        message.success(
          `已将 ${res.arrangedCount} 个运行中的真内核窗口${mode === 'tile' ? '智能平铺' : '层叠排列'}`
        )
      }
    } finally {
      setBusyWindowOp(false)
    }
  }

  const handleCloseAll = async (): Promise<void> => {
    if (busyWindowOp) return
    setBusyWindowOp(true)
    try {
      const res = await closeAllExternalBrowsers()
      if (!res.ok) {
        message.warning(res.error || '关闭浏览器窗口失败')
      } else if (res.closedCount > 0) {
        message.success(`已安全关闭全部 ${res.closedCount} 个运行中的真内核浏览器（登录态已落盘保留）`)
      } else {
        message.info('当前没有运行中的浏览器窗口')
      }
    } finally {
      setBusyWindowOp(false)
    }
  }

  const handleToggleTheme = (): void => {
    void setMode(resolvedTheme === 'dark' ? 'light' : 'dark')
  }

  const handleOpenQuickLinksMenu = async (e: React.MouseEvent<HTMLButtonElement>): Promise<void> => {
    const rect = e.currentTarget.getBoundingClientRect()
    const items = settings.quickLinks ?? DEFAULT_QUICK_LINKS
    const picked = await window.api.cloudDock.showQuickLinksMenu({
      items,
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 2)
    })
    if (!picked) return
    if (picked.action === 'add' || picked.action === 'manage') {
      setQuickLinksModalOpen(true)
      return
    }
    const targetSessionId = activeId ?? runningBrowsers[0]?.sessionId ?? sessions[0]?.id ?? null
    if (!targetSessionId) {
      message.warning('请先创建一个账号环境')
      return
    }
    const res = await openUrlInExternalBrowser({
      sessionId: targetSessionId,
      url: picked.link.url,
      activate: true
    })
    if (!res.ok) {
      message.warning(res.error || '打开快捷网页失败')
    }
  }

  const handleToggleSplitDock = async (): Promise<void> => {
    if (busyWindowOp) return
    setBusyWindowOp(true)
    try {
      const next = !splitDockActive
      await setSplitDock(next, activeId ?? undefined)
      if (next) {
        message.success('已开启左右分屏联动：单击左侧账号即可在右侧秒切或自动打开真内核浏览器')
      }
    } finally {
      setBusyWindowOp(false)
    }
  }

  const handleSnapRight = async (): Promise<void> => {
    const synced = await syncFrontmostBrowsers().catch(() => runningBrowsers)
    const ok = await snapRightBrowser(synced[0]?.sessionId ?? activeId ?? undefined)
    if (ok) {
      message.success('已将右侧真内核浏览器精准贴齐屏幕右半区')
    } else {
      message.info('当前暂无运行中的浏览器窗口，单击左侧任意账号即可直接启动')
    }
  }

  const handleToggleTranslateExternalPage = async (): Promise<void> => {
    if (translatingPage) return
    setTranslatingPage(true)
    try {
      const synced = await syncFrontmostBrowsers().catch(() => runningBrowsers)
      const targetSessionId = synced[0]?.sessionId ?? activeId ?? null
      const res = await toggleTranslateExternalPage(targetSessionId)
      if (!res.ok) {
        message.warning(res.error || '翻译右侧网页失败')
        return
      }
      if (res.mode === 'translated') {
        message.success(
          `已将右侧网页翻译为中文（共 ${res.translatedCount ?? 0} 处，再点一次恢复原文）`
        )
      } else if ((res.restoredCount ?? 0) > 0) {
        message.success(`已无损还原右侧网页原文（共 ${res.restoredCount} 处）`)
      } else {
        message.info('当前右侧网页已是中文或暂无可翻译的外文文本')
      }
    } finally {
      setTranslatingPage(false)
    }
  }

  const activeVtApiRec = activeId && !vtApiState ? (vtApiRecords[activeId] ?? null) : null
  const activeVtSaList = activeId && !vtSaState ? (vtSaRecords[activeId] ?? []) : []
  const hasSavedCredsForActive =
    activeView === 'workbench' && (Boolean(activeVtApiRec) || activeVtSaList.length > 0)
  const credPillLabel =
    activeVtApiRec && activeVtSaList.length > 0
      ? `凭证 Key+JSON×${activeVtSaList.length}`
      : activeVtSaList.length > 0
        ? `JSON×${activeVtSaList.length}`
        : 'VT Key'

  if (splitDockActive && activeView === 'workbench') {
    return (
      <>
        <header className="cd-header cd-header-split">
          <div className="cd-header-left" style={{ gap: 6 }}>
            {windowTrafficControls && !isOsFullscreen && (
              <span className="cd-traffic-pad" aria-hidden="true" />
            )}
            <span className="cd-brand-logo" style={{ width: 20, height: 20 }} aria-hidden="true">
              <img src={brandLogoUrl} alt="" draggable={false} />
            </span>
            <span className="cd-brand-name cd-split-brand-label" style={{ fontSize: 12, maxWidth: 64 }}>
              分屏
            </span>
          </div>

          <div className="cd-header-right" style={{ gap: 3 }}>
            {hasSavedCredsForActive && (
              <button
                type="button"
                className="cd-pill-btn"
                style={{
                  height: 24,
                  padding: '0 5px',
                  fontSize: 11,
                  ...(vtCredBarOpen
                    ? {
                        borderColor: 'var(--cd-purple)',
                        color: 'var(--cd-purple)',
                        background: 'var(--cd-purple-soft)'
                      }
                    : {})
                }}
                onClick={toggleVtCredBarOpen}
                title={`展开/收起当前账号已交付的 ${credPillLabel}`}
              >
                📦
              </button>
            )}
            {runningBrowsers.length > 0 && (
              <>
                <button
                  type="button"
                  className="cd-pill-btn"
                  style={{ height: 24, padding: '0 5px', fontSize: 11 }}
                  onClick={() => void handleSnapRight()}
                  title="将当前右侧真内核浏览器重新贴齐右侧区域"
                >
                  📐
                </button>
                <button
                  type="button"
                  className="cd-pill-btn"
                  disabled={translatingPage}
                  style={{ height: 24, padding: '0 6px', fontSize: 11 }}
                  onClick={() => void handleToggleTranslateExternalPage()}
                  title="方案 A1 零扩展纯净翻译：点击将右侧当前网页整页翻成中文，再点一次恢复原文（零插件、零常驻注入）"
                >
                  {translatingPage ? '译…' : '🌐译'}
                </button>
              </>
            )}
            <button
              type="button"
              className="cd-pill-btn"
              style={{
                height: 24,
                padding: '0 6px',
                fontSize: 11,
                ...(twoFaDrawerOpen
                  ? {
                      borderColor: 'var(--cd-brand)',
                      color: 'var(--cd-brand)',
                      background: 'var(--cd-brand-soft)'
                    }
                  : {})
              }}
              onClick={toggleTwoFaDrawer}
              title="展开/收起 2FA 验证码工具（可一键填入右侧正在操作的真内核浏览器）"
            >
              2FA
            </button>
            <button
              type="button"
              className="cd-pill-btn"
              style={{
                height: 24,
                padding: '0 6px',
                fontSize: 11,
                ...(addressDrawerOpen
                  ? {
                      borderColor: 'var(--cd-brand)',
                      color: 'var(--cd-brand)',
                      background: 'var(--cd-brand-soft)'
                    }
                  : {})
              }}
              onClick={toggleAddressDrawer}
              title="展开/收起多国地址生成器（支持按右侧 IP 邮编生成真实地址并一键填入）"
            >
              地址
            </button>
            <button
              type="button"
              className="cd-pill-btn"
              disabled={busyWindowOp}
              style={{
                height: 24,
                padding: '0 6px',
                fontSize: 11,
                borderColor: 'var(--cd-brand)',
                color: 'var(--cd-brand)',
                background: 'var(--cd-brand-soft)',
                fontWeight: 600
              }}
              onClick={() => void handleToggleSplitDock()}
              title="退出分屏联动并恢复宽屏总览工作台（已打开的真内核浏览器不会关闭）"
            >
              ⤢宽屏
            </button>
          </div>
        </header>
        <QuickLinksManageModal
          open={quickLinksModalOpen}
          onClose={() => setQuickLinksModalOpen(false)}
        />
      </>
    )
  }

  return (
    <header className="cd-header">
      <div className="cd-header-left">
        {windowTrafficControls && !isOsFullscreen && (
          <span className="cd-traffic-pad" aria-hidden="true" />
        )}
        <span className="cd-brand-logo" aria-hidden="true">
          <img src={brandLogoUrl} alt="" draggable={false} />
        </span>
        <span className="cd-brand-name" title="可在设置页自由修改软件名称">
          {settings.appName}
        </span>
        <span className="cd-brand-pill">v2.0 · 真内核指纹引擎</span>
      </div>

      <div className="cd-header-right">
        <button
          type="button"
          className="cd-pill-btn"
          disabled={busyWindowOp}
          style={{
            borderColor: 'var(--cd-brand)',
            color: 'var(--cd-brand)',
            background: 'var(--cd-brand-soft)',
            fontWeight: 600
          }}
          onClick={() => void handleToggleSplitDock()}
          title="开启左右分屏联动模式：主程序靠左停靠，点击左侧账号右侧秒切/自动打开真内核浏览器（体验等同左切右显且 100% 过 Google 风控）"
        >
          <span>📐 分屏联动</span>
        </button>

        <button
          type="button"
          className="cd-pill-btn"
          onClick={(e) => void handleOpenQuickLinksMenu(e)}
          title="在当前选中账号的真内核浏览器中一键打开常用快捷网页，并支持自定义增删改"
        >
          <span>🌐 快捷网页 ▾</span>
        </button>

        {hasSavedCredsForActive && (
          <button
            type="button"
            className="cd-pill-btn cd-num"
            style={
              vtCredBarOpen
                ? {
                    borderColor: 'var(--cd-purple)',
                    color: 'var(--cd-purple)',
                    background: 'var(--cd-purple-soft)'
                  }
                : undefined
            }
            onClick={toggleVtCredBarOpen}
            title={
              vtCredBarOpen
                ? '点击收起顶部已交付凭证栏'
                : '点击展开查看当前选中账号已交付的 JSON / Vertex API Key（定位文件、单次测通）'
            }
          >
            <span>📦 {credPillLabel}</span>
            <span>{vtCredBarOpen ? '▴' : '▾'}</span>
          </button>
        )}

        <button
          type="button"
          className="cd-pill-btn"
          onClick={() => setQuickJumpOpen(true)}
          title={`极速搜号直达并打开真内核浏览器（快捷键 ${shortcutLabel}，支持按邮箱、银行卡尾号、备注、分组或代理 IP 秒查）`}
        >
          <span>🔍 速搜</span>
          <kbd className="cd-kbd">{shortcutLabel}</kbd>
        </button>

        <button
          type="button"
          className="cd-pill-btn cd-num"
          onClick={() => setActiveView('workbench')}
          title={runningTooltip}
        >
          <span
            className={`cd-dot ${runningBrowsers.length > 0 ? 'cd-dot-green' : 'cd-dot-gray'}`}
          />
          <span>运行中 {runningBrowsers.length} 个环境</span>
        </button>

        {runningBrowsers.length > 0 && (
          <>
            <button
              type="button"
              className="cd-pill-btn"
              disabled={translatingPage}
              onClick={() => void handleToggleTranslateExternalPage()}
              title="方案 A1 零扩展纯净翻译：点击将右侧真内核当前网页整页翻成中文，再点一次恢复原文（零插件、零常驻注入）"
            >
              <span>{translatingPage ? '🌐 翻译中…' : '🌐 翻译网页'}</span>
            </button>
            <button
              type="button"
              className="cd-pill-btn"
              disabled={busyWindowOp}
              onClick={() => void handleArrange('tile')}
              title="将所有运行中的真内核浏览器智能网格平铺在屏幕上"
            >
              <span>⊞ 平铺</span>
            </button>
            <button
              type="button"
              className="cd-pill-btn"
              disabled={busyWindowOp}
              onClick={() => void handleArrange('cascade')}
              title="将所有运行中的真内核浏览器层叠排列"
            >
              <span>❐ 层叠</span>
            </button>
            <button
              type="button"
              className="cd-pill-btn"
              disabled={busyWindowOp}
              style={{ color: 'var(--cd-red)', borderColor: 'rgba(239, 68, 68, 0.35)' }}
              onClick={() => void handleCloseAll()}
              title="一键安全关闭所有运行中的真内核浏览器（所有登录态均已持久保存在独立配置目录中）"
            >
              <span>⏹ 全关</span>
            </button>
          </>
        )}

        <button
          type="button"
          className="cd-pill-btn cd-num"
          onClick={() => setActiveView('proxies')}
          title={slotTooltip}
        >
          <span className={`cd-dot ${slotDotClass}`} />
          <span>
            在线空位 {proxyStats.onlineFreeSlots} / 总 {proxyStats.allTotalSlots}
          </span>
        </button>

        <button
          type="button"
          className="cd-pill-btn"
          onClick={() => setActiveView('settings')}
          title="默认浏览器内核、正版 Chrome DNS 策略、加密备份与系统设置"
        >
          <span>设置</span>
        </button>

        <button
          type="button"
          className="cd-pill-btn"
          onClick={handleToggleTheme}
          title="切换浅色 / 暗黑主题"
        >
          <span>{resolvedTheme === 'dark' ? '☀️ 浅色' : '🌙 暗黑'}</span>
        </button>
      </div>
      <QuickLinksManageModal
        open={quickLinksModalOpen}
        onClose={() => setQuickLinksModalOpen(false)}
      />
    </header>
  )
}
