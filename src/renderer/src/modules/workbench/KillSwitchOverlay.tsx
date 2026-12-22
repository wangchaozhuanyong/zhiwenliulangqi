// 断连硬熔断拦截页（Kill-Switch）：代理未绑定或已离线时阻断原生浏览器直连，保护本机真实 IP 0 泄漏
import { App as AntdApp } from 'antd'
import type { ProxyPoolItem } from '../../../../shared/modules'
import type { StoredSession } from '../../../../shared/sessions'
import { useCloudDockStore } from '../store'

export default function KillSwitchOverlay({
  session,
  proxy,
  preferredCountry
}: {
  session: StoredSession
  proxy: ProxyPoolItem | null
  preferredCountry: string
}): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const updateSettings = useCloudDockStore((s) => s.updateSettings)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)

  const reason = !proxy
    ? '当前窗口尚未绑定代理池 IP'
    : !proxy.enabled
      ? `所绑代理「${proxy.name}」已被禁用`
      : `所绑代理「${proxy.name}」当前处于离线状态`

  const handleAutoRecover = async (): Promise<void> => {
    const res = await autoMatchProxies({
      sessionIds: [session.id],
      onlyUnboundOrOffline: false
    })
    if (res.assignedCount > 0) {
      message.success(`已自动匹配同地区新代理「${res.assignments[0].proxyName}」并恢复浏览`)
    } else {
      message.warning('代理池暂无可用空位，请先前往代理池导入代理或手动选择')
    }
  }

  return (
    <div className="cd-killswitch">
      <div className="cd-ks-card">
        <div className="cd-ks-icon">
          <svg
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
            <line x1="12" x2="12" y1="8" y2="12" />
            <line x1="12" x2="12.01" y1="16" y2="16" />
          </svg>
        </div>

        <h3 className="cd-ks-title">硬熔断已触发 · 已阻断本机直连保护</h3>
        <p className="cd-ks-desc">
          检测到 <strong>{reason}</strong>。为防止数百个谷歌云账号暴露您的本机真实 IP 引发关联风控，
          本地代理转发桥已强制拦截网络访问。
        </p>

        <div className="cd-ks-meta cd-mono">
          <span>目标窗口：</span>
          <span>{session.name}</span>
          <span>原绑代理：</span>
          <span>{proxy ? `${proxy.protocol.toUpperCase()} · ${proxy.host}:${proxy.port}` : '未绑定'}</span>
          <span>泄漏保护：</span>
          <span style={{ color: 'var(--cd-green)' }}>0 字节直连本机宽带</span>
        </div>

        <div style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="cd-btn cd-btn-primary"
            style={{ height: 32, padding: '0 14px' }}
            onClick={() => void handleAutoRecover()}
          >
            ⚡ 自动匹配 ({preferredCountry || 'US'}) 可用代理并恢复
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 32, padding: '0 12px' }}
            onClick={() => openProxyPicker(session.id)}
          >
            手动选择代理 IP
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{
              height: 32,
              padding: '0 12px',
              borderColor: 'var(--cd-amber)',
              color: 'var(--cd-amber)'
            }}
            onClick={() => {
              void updateAccountMeta({ sessionId: session.id, allowDirectBypass: true }).then(() =>
                message.warning(
                  `已仅对「${session.name}」放行本机直连（其他账号的断连硬熔断保护依然保持开启）`
                )
              )
            }}
          >
            仅此窗口直连（免熔断）
          </button>
          <button
            type="button"
            className="cd-btn"
            style={{ height: 32, padding: '0 12px' }}
            onClick={() => setActiveView('proxies')}
          >
            管理代理池
          </button>
        </div>

        <div style={{ marginTop: 14, fontSize: 11, color: 'var(--cd-text-faint)' }}>
          推荐点上方「仅此窗口直连」单独豁免；如需放开全部窗口，也可{' '}
          <a
            href="#disable-ks"
            onClick={(e) => {
              e.preventDefault()
              void updateSettings({ killSwitchEnabled: false }).then(() =>
                message.warning('已关闭全局断连硬熔断（可在设置页重新开启）')
              )
            }}
          >
            关闭全局硬熔断
          </a>
        </div>
      </div>
    </div>
  )
}
