import type { CloudDockViewId } from '../../../../shared/modules'
import { useCloudDockStore } from '../store'

interface NavItem {
  id: CloudDockViewId
  label: string
  tag?: string
  title: string
  icon: React.ReactNode
}

const TOP_NAV_ITEMS: NavItem[] = [
  {
    id: 'workbench',
    label: '工作台',
    title: '浏览器工作台（左侧百号切换 + 右侧真浏览器 GCP & AI Studio）',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect width="20" height="16" x="2" y="4" rx="2" />
        <path d="M10 4v4" />
        <path d="M2 8h20" />
        <path d="M6 4v4" />
      </svg>
    )
  },
  {
    id: 'proxies',
    label: '代理池',
    title: '智能代理池中心（SOCKS5/HTTP 本地认证桥 + 限绑 3 + 自动/手动匹配 + 硬熔断）',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
        <path d="m9 12 2 2 4-4" />
      </svg>
    )
  },
  {
    id: 'billing',
    label: '对账',
    title: '双平台财务对账大盘（GCP 负=余/正=欠 vs AI Studio 正=余/负=欠，统一换算与 CSV 导出）',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <line x1="12" x2="12" y1="2" y2="22" />
        <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
      </svg>
    )
  },
  {
    id: 'scheduler',
    label: '定时采',
    title: '自动定时账单采集调度中心（低并发错峰队列 + 省流量拦截 + Webhook 告警）',
    icon: (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="12" cy="12" r="10" />
        <polyline points="12 6 12 12 16 14" />
      </svg>
    )
  }
]

export default function NavRail(): React.JSX.Element {
  const activeView = useCloudDockStore((s) => s.activeView)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const twoFaDrawerOpen = useCloudDockStore((s) => s.twoFaDrawerOpen)
  const toggleTwoFaDrawer = useCloudDockStore((s) => s.toggleTwoFaDrawer)
  const addressDrawerOpen = useCloudDockStore((s) => s.addressDrawerOpen)
  const toggleAddressDrawer = useCloudDockStore((s) => s.toggleAddressDrawer)

  return (
    <nav className="cd-rail" aria-label="主导航">
      <div className="cd-rail-group">
        {TOP_NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`cd-rail-btn ${activeView === item.id ? 'active' : ''}`}
            title={item.title}
            onClick={() => setActiveView(item.id)}
          >
            {item.tag && <span className="cd-rail-tag">{item.tag}</span>}
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      <div className="cd-rail-group">
        <button
          type="button"
          className={`cd-rail-btn ${addressDrawerOpen ? 'active' : ''}`}
          title="多国地址生成器与常用地址库（美国免税州 / 英国 / 加拿大 / 日本 / 马来西亚等 13 国 · 一键复制填入）"
          aria-pressed={addressDrawerOpen}
          onClick={toggleAddressDrawer}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
            <circle cx="12" cy="10" r="3" />
          </svg>
          <span>地址</span>
        </button>
        <button
          type="button"
          className={`cd-rail-btn ${twoFaDrawerOpen ? 'active' : ''}`}
          title="2FA 动态验证码抽屉（离线钥匙串加密 · 一键复制与填入当前网页）"
          aria-pressed={twoFaDrawerOpen}
          onClick={toggleTwoFaDrawer}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect width="14" height="10" x="5" y="11" rx="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            <circle cx="12" cy="16" r="1.2" fill="currentColor" stroke="none" />
          </svg>
          <span>2FA</span>
        </button>
        <button
          type="button"
          className={`cd-rail-btn ${activeView === 'settings' ? 'active' : ''}`}
          title="系统设置（自定义软件名称 / LRU 上限 / 代理默认上限 / 防泄漏）"
          onClick={() => setActiveView('settings')}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          <span>设置</span>
        </button>
      </div>
    </nav>
  )
}
