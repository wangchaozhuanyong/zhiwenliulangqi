// CloudDock 主窗口模块化壳层（专业指纹浏览器管理台架构：全宽环境管理台 + 5 大业务模块 + 右侧 2FA/地址抽屉，彻底下线内嵌 Electron WebContentsView）
import { useEffect } from 'react'
import { useAppearanceStore } from '../stores/appearance'
import TopHeader from './layout/TopHeader'
import NavRail from './layout/NavRail'
import WorkbenchSidebar from './workbench/WorkbenchSidebar'
import VtApiTaskBar from './workbench/VtApiTaskBar'
import VtSaTaskBar from './workbench/VtSaTaskBar'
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

export default function CloudDockShell(): React.JSX.Element {
  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme)
  const activeView = useCloudDockStore((s) => s.activeView)
  const splitDockActive = useCloudDockStore((s) => s.splitDockActive)
  const twoFaDrawerOpen = useCloudDockStore((s) => s.twoFaDrawerOpen)
  const addressDrawerOpen = useCloudDockStore((s) => s.addressDrawerOpen)
  const quickJumpOpen = useCloudDockStore((s) => s.quickJumpOpen)
  const setQuickJumpOpen = useCloudDockStore((s) => s.setQuickJumpOpen)
  const toggleQuickJump = useCloudDockStore((s) => s.toggleQuickJump)

  useEffect(() => {
    document.documentElement.dataset.cdTheme = resolvedTheme
  }, [resolvedTheme])

  // 全局快捷键：⌘K / Ctrl+K 极速搜号直达；Esc 关闭速搜弹窗
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        toggleQuickJump()
        return
      }
      if (e.key === 'Escape' && quickJumpOpen) {
        e.preventDefault()
        setQuickJumpOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [toggleQuickJump, quickJumpOpen, setQuickJumpOpen])

  // 兜底确保遗留 Electron WebContentsView 永不挂载或遮挡主管理台
  useEffect(() => {
    window.api.browser
      .setBounds({ container: { x: 0, y: 0, width: 0, height: 0 }, panes: [] })
      .catch(() => {})
  }, [])

  const isSplitWorkbench = splitDockActive && activeView === 'workbench'
  const splitDrawerOverlay = isSplitWorkbench && (twoFaDrawerOpen || addressDrawerOpen)

  return (
    <div
      className="cd-root"
      data-cd-theme={resolvedTheme}
      data-split-dock={isSplitWorkbench ? '1' : '0'}
    >
      <TopHeader />
      <div className="cd-body">
        {!isSplitWorkbench && <NavRail />}
        <main
          className="cd-stage"
          style={splitDrawerOverlay ? { display: 'none' } : undefined}
        >
          {activeView === 'workbench' && (
            <div
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                height: '100%',
                display: 'flex',
                flexDirection: 'column'
              }}
            >
              <VtApiTaskBar />
              <VtSaTaskBar />
              <div style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
                <WorkbenchSidebar />
              </div>
            </div>
          )}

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
