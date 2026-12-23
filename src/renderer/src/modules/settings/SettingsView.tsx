// 系统与防关联设置模块：支持自定义软件名称、LRU 保活数、默认代理上限与 Phase 3 占位配置
import { useEffect, useState } from 'react'
import { App as AntdApp, Input, InputNumber, Slider, Switch } from 'antd'
import { useAppearanceStore } from '../../stores/appearance'
import { useCloudDockStore } from '../store'
import PageHeaderInfoButton from '../components/PageHeaderInfoButton'
import TelegramSettingsCard from './TelegramSettingsCard'

export default function SettingsView(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const settings = useCloudDockStore((s) => s.settings)
  const updateSettings = useCloudDockStore((s) => s.updateSettings)
  const inspectExternalKernel = useCloudDockStore((s) => s.inspectExternalKernel)
  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme)
  const setMode = useAppearanceStore((s) => s.setMode)

  const [appNameDraft, setAppNameDraft] = useState(settings.appName)
  const [kernelPathDraft, setKernelPathDraft] = useState(settings.externalKernelPath)
  const [kernelStatusText, setKernelStatusText] = useState<string>('')

  const settingsSyncKey = `${settings.appName}\0${settings.externalKernelPath}`
  const [prevSettingsKey, setPrevSettingsKey] = useState(settingsSyncKey)
  if (prevSettingsKey !== settingsSyncKey) {
    setPrevSettingsKey(settingsSyncKey)
    setAppNameDraft(settings.appName)
    setKernelPathDraft(settings.externalKernelPath)
  }

  useEffect(() => {
    let cancelled = false
    void inspectExternalKernel(settings.externalKernelPath)
      .then((res) => {
        if (!cancelled) setKernelStatusText(res.hint)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [settings.externalKernelPath, inspectExternalKernel])

  const handleSaveAppName = async (): Promise<void> => {
    const clean = appNameDraft.trim()
    if (!clean) {
      message.warning('软件名称不能为空')
      return
    }
    await updateSettings({ appName: clean })
    message.success(`工作台名称已修改为「${clean}」并持久化保存`)
  }

  return (
    <div className="cd-page">
      <div className="cd-page-head">
        <h2>
          <span>系统与防关联设置</span>
          <PageHeaderInfoButton
            title="系统与防关联说明"
            description="支持自定义软件名称、数百账号 LRU 内存回收策略、代理默认限额与外置指纹内核路径"
          />
        </h2>
      </div>

      <div className="cd-grid-2">
        {/* 自定义名称与外观 */}
        <div className="cd-card">
          <div style={{ fontWeight: 700, marginBottom: 12 }}>品牌与自定义名称</div>
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
              自定义软件 / 工作台显示名称
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Input
                value={appNameDraft}
                maxLength={40}
                onChange={(e) => setAppNameDraft(e.target.value)}
                onPressEnter={() => void handleSaveAppName()}
                placeholder="输入你自己的工作台名称..."
              />
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 32, padding: '0 14px' }}
                onClick={() => void handleSaveAppName()}
              >
                保存名称
              </button>
            </div>
            <div style={{ fontSize: 11, color: 'var(--cd-text-muted)', marginTop: 6 }}>
              修改后左上角品牌名与系统窗口标题立即生效；左侧每个谷歌账号与分组名称也支持随时修改。
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>界面外观主题</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                与原生窗口材质及网页底色同步切换
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`cd-btn ${resolvedTheme === 'light' ? 'cd-btn-primary' : ''}`}
                onClick={() => void setMode('light')}
              >
                浅色
              </button>
              <button
                type="button"
                className={`cd-btn ${resolvedTheme === 'dark' ? 'cd-btn-primary' : ''}`}
                onClick={() => void setMode('dark')}
              >
                暗黑
              </button>
            </div>
          </div>
        </div>

        {/* 百号 LRU 内存治理 */}
        <div className="cd-card">
          <div style={{ fontWeight: 700, marginBottom: 12 }}>百号级内存治理（LRU 自动休眠）</div>
          <div style={{ marginBottom: 10 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: 12,
                fontWeight: 600
              }}
            >
              <span>右侧同时保活最大窗口数</span>
              <span className="cd-badge cd-badge-green cd-num">{settings.lruMaxActive} 个窗口</span>
            </div>
            <Slider
              min={2}
              max={12}
              value={settings.lruMaxActive}
              onChange={(val) => void updateSettings({ lruMaxActive: val })}
            />
            <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
              超出数量时自动销毁最久未访问且未 Pin 的窗口释放内存，磁盘 Cookie 100% 保留。
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>导入新账号默认建 GCP + AI Studio 双标签</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                单个谷歌账号窗口内共享登录态同时管理两个后台
              </div>
            </div>
            <Switch
              checked={settings.autoOpenDualTabs}
              onChange={(checked) => void updateSettings({ autoOpenDualTabs: checked })}
            />
          </div>
        </div>

        {/* 代理池配额与硬熔断（Phase 2 接入生效） */}
        <div className="cd-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <span style={{ fontWeight: 700 }}>代理池配额与断连熔断</span>
            <span className="cd-badge cd-badge-green">已启用</span>
          </div>
          <div style={{ marginBottom: 10 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                fontSize: 12,
                fontWeight: 600,
                gap: 8
              }}
            >
              <span>全局默认单 IP 最大绑定窗口数（最高 1000）</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <InputNumber
                  size="small"
                  min={1}
                  max={1000}
                  style={{ width: 82 }}
                  value={settings.defaultMaxBindings}
                  onChange={(val) => {
                    if (typeof val === 'number' && val >= 1) {
                      void updateSettings({ defaultMaxBindings: Math.min(1000, Math.round(val)) })
                    }
                  }}
                />
                <span className="cd-badge cd-badge-blue cd-num">
                  {settings.defaultMaxBindings} 窗口 / IP
                </span>
              </div>
            </div>
            <Slider
              min={1}
              max={100}
              value={Math.min(100, settings.defaultMaxBindings)}
              onChange={(val) => void updateSettings({ defaultMaxBindings: val })}
            />
            <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
              滑块支持 1~100 快捷拖动，右侧输入框可直接填写最高 1000（适合动态轮换住宅网关）
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>代理断连硬熔断（Kill Switch）</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                代理离线时阻断访问，严禁退回本机真实 IP 导致关联
              </div>
            </div>
            <Switch
              checked={settings.killSwitchEnabled}
              onChange={(checked) => void updateSettings({ killSwitchEnabled: checked })}
            />
          </div>
        </div>

        {/* 防关联与外置 C++ 指纹内核（Phase 3 已启用） */}
        <div className="cd-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <span style={{ fontWeight: 700 }}>防关联与外置 C++ 指纹内核</span>
            <span className="cd-badge cd-badge-green">已启用</span>
          </div>
          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>强制禁用 WebRTC 非代理 UDP 泄漏</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                Chromium 原生引擎级策略，防止网页探测到本机内网或真实公网 IP
              </div>
            </div>
            <Switch
              checked={settings.blockWebRtcLeak}
              onChange={(checked) => {
                void updateSettings({ blockWebRtcLeak: checked })
                message.success(checked ? '已开启全局 WebRTC 防泄漏' : '已关闭 WebRTC 防泄漏')
              }}
            />
          </div>
          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>右侧浏览器默认网页语言</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                默认美式英文（en-US，底层内核与请求头统一纯英文），也可切为跟随代理地区或简体中文
              </div>
            </div>
            <div style={{ display: 'flex', gap: 5 }}>
              {(
                [
                  { id: 'en-US', label: 'English' },
                  { id: 'auto_proxy', label: '跟随代理' },
                  { id: 'zh-CN', label: '简体中文' }
                ] as const
              ).map((opt) => {
                const active = (settings.browserLanguage ?? 'en-US') === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`cd-btn ${active ? 'cd-btn-primary' : ''}`}
                    onClick={() => {
                      void updateSettings({ browserLanguage: opt.id })
                      message.success(`浏览器默认网页语言已切换为「${opt.label}」，刷新页面即生效`)
                    }}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
              外置 fingerprint-chromium 可执行路径（高危新号双引擎）
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Input
                value={kernelPathDraft}
                onChange={(e) => setKernelPathDraft(e.target.value)}
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
              />
              <button
                type="button"
                className="cd-btn"
                style={{ height: 32 }}
                onClick={async () => {
                  const res = await inspectExternalKernel(kernelPathDraft)
                  setKernelStatusText(res.hint)
                  if (res.executable) {
                    await updateSettings({ externalKernelPath: res.checkedPath })
                    message.success('内核校验通过并已保存')
                  } else if (res.detectedPath) {
                    setKernelPathDraft(res.detectedPath)
                    await updateSettings({ externalKernelPath: res.detectedPath })
                    message.success(`已自动探测并采用本机可用内核：${res.detectedPath}`)
                  } else {
                    message.warning(res.hint)
                  }
                }}
              >
                检测并保存
              </button>
            </div>
            {kernelStatusText && (
              <div style={{ fontSize: 11, color: 'var(--cd-text-sec)', marginTop: 6 }}>
                {kernelStatusText}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Telegram 自动通知与群告警（采集汇总 + 谷歌云/AI Studio 独立欠费预警） */}
      <TelegramSettingsCard />
    </div>
  )
}
