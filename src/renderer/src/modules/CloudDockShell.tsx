// CloudDock 主窗口模块化壳层（组合 TopHeader + NavRail + 5 大业务模块 + 全局 ProxyPickerModal + 硬熔断拦截页）
import { useCallback, useEffect, useRef, useState } from 'react'
import BrowserFrame from '../components/BrowserFrame'
import { useAppearanceStore } from '../stores/appearance'
import { useBrowserStore } from '../stores/browser'
import { useSessionsStore } from '../stores/sessions'
import TopHeader from './layout/TopHeader'
import NavRail from './layout/NavRail'
import WorkbenchSidebar from './workbench/WorkbenchSidebar'
import GoogleQuickBar from './workbench/GoogleQuickBar'
import VtApiTaskBar from './workbench/VtApiTaskBar'
import VtSaTaskBar from './workbench/VtSaTaskBar'
import KillSwitchOverlay from './workbench/KillSwitchOverlay'
import ProxyPoolView from './proxy-pool/ProxyPoolView'
import ProxyPickerModal from './proxy-pool/ProxyPickerModal'
import BillingDashboardView from './billing/BillingDashboardView'
import SchedulerView from './collector/SchedulerView'
import SettingsView from './settings/SettingsView'
import TwoFaDrawer from './twofa/TwoFaDrawer'
import AddressDrawer from './address/AddressDrawer'
import QuickAccountJumpModal from './workbench/QuickAccountJumpModal'
import { useCloudDockStore } from './store'
import './clouddock.css'

const SIDEBAR_MIN = 250
const SIDEBAR_MAX = 640
const SIDEBAR_DEFAULT = 304

function readInitialSidebarWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem('cd-sidebar-width'))
    if (Number.isFinite(raw) && raw >= SIDEBAR_MIN && raw <= SIDEBAR_MAX) return Math.round(raw)
  } catch {
    // ignore
  }
  return SIDEBAR_DEFAULT
}

export default function CloudDockShell(): React.JSX.Element {
  const [sidebarWidth, setSidebarWidth] = useState(readInitialSidebarWidth)
  const dragging = useRef(false)

  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme)
  const htmlFullscreen = useBrowserStore((s) => s.htmlFullscreen)
  const browserSessionId = useBrowserStore((s) => s.sessionId)
  const activeSession = useSessionsStore((s) => s.sessions.find((x) => x.id === s.activeId) ?? null)

  const activeView = useCloudDockStore((s) => s.activeView)
  const overlayModalOpen = useCloudDockStore((s) => s.overlayModalOpen)
  const proxyPickerSessionId = useCloudDockStore((s) => s.proxyPickerSessionId)
  const twoFaDrawerOpen = useCloudDockStore((s) => s.twoFaDrawerOpen)
  const addressDrawerOpen = useCloudDockStore((s) => s.addressDrawerOpen)
  const sidebarExpanded = useCloudDockStore((s) => s.sidebarExpanded)
  const setSidebarExpanded = useCloudDockStore((s) => s.setSidebarExpanded)
  const quickJumpOpen = useCloudDockStore((s) => s.quickJumpOpen)
  const setQuickJumpOpen = useCloudDockStore((s) => s.setQuickJumpOpen)
  const toggleQuickJump = useCloudDockStore((s) => s.toggleQuickJump)
  const settings = useCloudDockStore((s) => s.settings)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const proxies = useCloudDockStore((s) => s.proxies)

  const onPointerMove = useCallback((e: PointerEvent): void => {
    if (!dragging.current) return
    const width = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, e.clientX - 58))
    setSidebarWidth(width)
  }, [])

  const stopDrag = useCallback((): void => {
    if (dragging.current) {
      dragging.current = false
      document.body.classList.remove('col-resizing')
      try {
        window.localStorage.setItem('cd-sidebar-width', String(sidebarWidth))
      } catch {
        // ignore
      }
    }
  }, [sidebarWidth])

  useEffect(() => {
    document.documentElement.dataset.cdTheme = resolvedTheme
  }, [resolvedTheme])

  useEffect(() => {
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', stopDrag)
    window.addEventListener('pointercancel', stopDrag)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', stopDrag)
      window.removeEventListener('pointercancel', stopDrag)
    }
  }, [onPointerMove, stopDrag])

  const startDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.currentTarget.setPointerCapture(e.pointerId)
    dragging.current = true
    document.body.classList.add('col-resizing')
  }

  const activeMeta = activeSession ? accountMeta[activeSession.id] : undefined
  const activeProxy = activeMeta?.proxyId
    ? (proxies.find((p) => p.id === activeMeta.proxyId) ?? null)
    : null
  const killSwitchTriggered = Boolean(
    activeSession &&
      settings.killSwitchEnabled &&
      !activeMeta?.allowDirectBypass &&
      (!activeProxy || !activeProxy.enabled || activeProxy.status === 'offline')
  )

  const anyModalBlocking = overlayModalOpen || proxyPickerSessionId !== null || quickJumpOpen
  const showNativeBrowser =
    activeView === 'workbench' && !sidebarExpanded && !anyModalBlocking && !killSwitchTriggered

  // 全局快捷键：⌘K / Ctrl+K 极速搜号跳转；Esc 关闭速搜或收回全宽大表
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        toggleQuickJump()
        return
      }
      if (e.key === 'Escape') {
        if (quickJumpOpen) {
          e.preventDefault()
          setQuickJumpOpen(false)
        } else if (
          sidebarExpanded &&
          activeView === 'workbench' &&
          !overlayModalOpen &&
          proxyPickerSessionId === null
        ) {
          e.preventDefault()
          setSidebarExpanded(false)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    toggleQuickJump,
    quickJumpOpen,
    setQuickJumpOpen,
    sidebarExpanded,
    setSidebarExpanded,
    activeView,
    overlayModalOpen,
    proxyPickerSessionId
  ])

  // 兜底同步主进程原生浏览层收起态：当硬熔断页、全局弹窗或非工作台页激活时，即使
  // BrowserFrame 从未挂载或跨会话保持未挂载，也必须显式通知主进程保持收起，防止原生
  // WebContentsView 盖住硬熔断卡片或选择代理 IP 弹窗导致界面卡死。
  useEffect(() => {
    if (htmlFullscreen || showNativeBrowser) return
    window.api.browser
      .setBounds({ container: { x: 0, y: 0, width: 0, height: 0 }, panes: [] })
      .catch(() => {})
  }, [htmlFullscreen, showNativeBrowser, activeSession?.id, browserSessionId])

  if (htmlFullscreen) {
    return (
      <div className="cd-root" data-cd-theme={resolvedTheme}>
        <div className="cd-browser-host">
          <BrowserFrame />
        </div>
      </div>
    )
  }

  return (
    <div className="cd-root" data-cd-theme={resolvedTheme}>
      <TopHeader />
      <div className="cd-body">
        <NavRail />
        <main className="cd-stage">
          {activeView === 'workbench' &&
            (sidebarExpanded ? (
              <div style={{ flex: 1, minWidth: 0, minHeight: 0, height: '100%' }}>
                <WorkbenchSidebar />
              </div>
            ) : (
              <>
                <div style={{ width: sidebarWidth, flexShrink: 0, minHeight: 0, height: '100%' }}>
                  <WorkbenchSidebar sidebarWidth={sidebarWidth} />
                </div>
                <div
                  className="cd-divider"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="调整账号栏宽度"
                  onPointerDown={startDrag}
                />
                <section className="cd-browser-col">
                  <GoogleQuickBar />
                  <VtApiTaskBar />
                  <VtSaTaskBar />
                  <div className="cd-browser-host">
                    {showNativeBrowser ? (
                      <BrowserFrame />
                    ) : killSwitchTriggered && activeSession && !anyModalBlocking ? (
                      <KillSwitchOverlay
                        session={activeSession}
                        proxy={activeProxy}
                        preferredCountry={activeMeta?.preferredCountry || 'US'}
                      />
                    ) : (
                      <div
                        style={{
                          flex: 1,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--cd-text-faint)',
                          fontSize: 12.5
                        }}
                      >
                        弹窗操作中，已临时收起原生浏览层避免遮挡...
                      </div>
                    )}
                  </div>
                </section>
              </>
            ))}

          {activeView === 'proxies' && <ProxyPoolView />}
          {activeView === 'billing' && <BillingDashboardView />}
          {activeView === 'scheduler' && <SchedulerView />}
          {activeView === 'settings' && <SettingsView />}
        </main>
        {twoFaDrawerOpen && <TwoFaDrawer />}
        {addressDrawerOpen && <AddressDrawer />}
      </div>

      {/* 全局复用的智能代理选择器弹窗 */}
      <ProxyPickerModal />
      {/* 全局 ⌘K / Ctrl+K 极速搜号直达弹窗 */}
      <QuickAccountJumpModal />
    </div>
  )
}
