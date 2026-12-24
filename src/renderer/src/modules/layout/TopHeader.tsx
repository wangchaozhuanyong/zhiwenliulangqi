import { useEffect, useMemo, useState } from 'react'
import { App as AntdApp } from 'antd'
import { computeProxyPoolStats } from '../../../../shared/modules'
import brandLogoUrl from '../../../../../resources/logo-transparent-256.png'
import { useAppearanceStore } from '../../stores/appearance'
import { windowTrafficControls } from '../../stores/browser'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'

export default function TopHeader(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const activeId = useSessionsStore((s) => s.activeId)
  const activeView = useCloudDockStore((s) => s.activeView)
  const settings = useCloudDockStore((s) => s.settings)
  const lru = useCloudDockStore((s) => s.lru)
  const proxies = useCloudDockStore((s) => s.proxies)
  const vtApiRecords = useCloudDockStore((s) => s.vtApiRecords)
  const vtSaRecords = useCloudDockStore((s) => s.vtSaRecords)
  const vtApiState = useCloudDockStore((s) => s.vtApiState)
  const vtSaState = useCloudDockStore((s) => s.vtSaState)
  const vtCredBarOpen = useCloudDockStore((s) => s.vtCredBarOpen)
  const toggleVtCredBarOpen = useCloudDockStore((s) => s.toggleVtCredBarOpen)
  const sleepInactive = useCloudDockStore((s) => s.sleepInactive)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const setQuickJumpOpen = useCloudDockStore((s) => s.setQuickJumpOpen)
  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme)
  const setMode = useAppearanceStore((s) => s.setMode)
  const [isOsFullscreen, setIsOsFullscreen] = useState(false)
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

  const handleSleepInactive = async (): Promise<void> => {
    const count = await sleepInactive()
    if (count > 0) {
      message.success(`已休眠 ${count} 个非当前活跃窗口释放内存，Cookie 已完整保留`)
    } else {
      message.info('当前仅保留正在查看及已 Pin 常驻的窗口')
    }
  }

  const handleToggleTheme = (): void => {
    void setMode(resolvedTheme === 'dark' ? 'light' : 'dark')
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
        <span className="cd-brand-pill">v1.0 · 全模块就绪</span>
      </div>

      <div className="cd-header-right">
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
                ? '点击收起顶部已交付凭证栏，释放右侧浏览器空间'
                : '点击展开查看当前账号已交付的 JSON / Vertex API Key（定位文件、单次测通）'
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
          title={`极速搜号直达浏览器（快捷键 ${shortcutLabel}，支持按邮箱、银行卡尾号、备注、分组或代理 IP 秒查）`}
        >
          <span>🔍 速搜</span>
          <kbd className="cd-kbd">{shortcutLabel}</kbd>
        </button>

        <button
          type="button"
          className="cd-pill-btn cd-num"
          onClick={() => void handleSleepInactive()}
          title="点击一键释放所有非当前/非 Pin 窗口内存（磁盘 Cookie 完整保留）"
        >
          <span className="cd-dot cd-dot-green" />
          <span>
            LRU 活跃 {lru.liveSessionIds.length}/{lru.maxActive} · ~{lru.estimatedMemoryMb} MB
          </span>
        </button>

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
          title="自定义软件名称、LRU 上限与防关联设置"
        >
          <span>改名 / 设置</span>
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
    </header>
  )
}
