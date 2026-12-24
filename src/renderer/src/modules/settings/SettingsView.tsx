// 系统与防关联设置模块：支持自定义软件名称、LRU 保活数、默认代理上限与 Phase 3 占位配置
import { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Input, InputNumber, Popconfirm, Slider, Switch } from 'antd'
import type { StorageDiagnosticsSnapshot } from '../../../../shared/modules'
import { useAppearanceStore } from '../../stores/appearance'
import { useCloudDockStore } from '../store'
import PageHeaderInfoButton from '../components/PageHeaderInfoButton'
import TelegramSettingsCard from './TelegramSettingsCard'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`
}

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
  const [storageDiag, setStorageDiag] = useState<StorageDiagnosticsSnapshot | null>(null)
  const [storageScanning, setStorageScanning] = useState(false)
  const [storageCleaning, setStorageCleaning] = useState(false)

  const refreshStorageDiag = useCallback(async (silent = true): Promise<void> => {
    setStorageScanning(true)
    try {
      const snap = await window.api.cloudDock.settings.inspectPartitions()
      setStorageDiag(snap)
      if (!silent) {
        message.success(
          snap.orphanPartitions.length > 0
            ? `扫描完成：发现 ${snap.orphanPartitions.length} 个历史残留分区（共 ${formatBytes(snap.orphanTotalBytes)}）`
            : '扫描完成：当前无历史残留分区'
        )
      }
    } catch (err) {
      if (!silent) {
        message.error(`扫描分区失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      setStorageScanning(false)
    }
  }, [message])

  const handleCleanupOrphans = async (): Promise<void> => {
    setStorageCleaning(true)
    try {
      const res = await window.api.cloudDock.settings.cleanupOrphanPartitions()
      setStorageDiag(res.snapshot)
      if (res.removedCount > 0) {
        message.success(
          `已清理 ${res.removedCount} 个历史残留分区，释放空间 ${formatBytes(res.freedBytes)}${
            res.failedDirNames.length > 0 ? `（${res.failedDirNames.length} 个清理失败，可稍后重试）` : ''
          }`
        )
      } else if (res.failedDirNames.length > 0) {
        message.warning(`部分残留分区正被占用无法删除：${res.failedDirNames.join(', ')}`)
      } else {
        message.info('当前没有需要清理的历史残留分区')
      }
    } catch (err) {
      message.error(`清理残留分区失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setStorageCleaning(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    void window.api.cloudDock.settings
      .inspectPartitions()
      .then((snap) => {
        if (!cancelled) setStorageDiag(snap)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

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

      {/* 磁盘空间与历史残留分区清理 */}
      <div className="cd-card" style={{ marginBottom: 14 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            marginBottom: 10
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontWeight: 700 }}>磁盘空间与历史残留分区清理</span>
            {storageDiag ? (
              storageDiag.orphanPartitions.length > 0 ? (
                <span className="cd-badge cd-badge-amber cd-num">
                  发现 {storageDiag.orphanPartitions.length} 个残留 · 可释放{' '}
                  {formatBytes(storageDiag.orphanTotalBytes)}
                </span>
              ) : (
                <span className="cd-badge cd-badge-green">磁盘整洁 · 0 残留</span>
              )
            ) : (
              <span className="cd-badge">扫描中…</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="cd-btn"
              disabled={storageScanning || storageCleaning}
              onClick={() => void refreshStorageDiag(false)}
            >
              {storageScanning ? '扫描中…' : '重新扫描'}
            </button>
            <Popconfirm
              title="确认清理历史残留分区？"
              description={
                storageDiag
                  ? `将仅删除 ${storageDiag.orphanPartitions.length} 个不属于任何现存窗口的历史分区目录（约释放 ${formatBytes(storageDiag.orphanTotalBytes)}），不会触碰任何正在使用的账号登录态与数据。`
                  : '仅删除不属于任何现存窗口的历史分区目录。'
              }
              okText="立即清理"
              cancelText="取消"
              disabled={
                storageCleaning ||
                storageScanning ||
                !storageDiag ||
                storageDiag.orphanPartitions.length === 0
              }
              onConfirm={() => void handleCleanupOrphans()}
            >
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                disabled={
                  storageCleaning ||
                  storageScanning ||
                  !storageDiag ||
                  storageDiag.orphanPartitions.length === 0
                }
              >
                {storageCleaning
                  ? '清理中…'
                  : storageDiag && storageDiag.orphanPartitions.length > 0
                    ? `一键清理残留（${storageDiag.orphanPartitions.length}）`
                    : '一键清理残留分区'}
              </button>
            </Popconfirm>
          </div>
        </div>

        <div style={{ fontSize: 12, color: 'var(--cd-text-sec)', lineHeight: 1.6 }}>
          {storageDiag ? (
            <>
              现存账号窗口 <b className="cd-num">{storageDiag.activeSessionCount}</b> 个（已落盘活跃分区{' '}
              <b className="cd-num">{storageDiag.activePartitionCount}</b> 个，占用{' '}
              <b className="cd-num">{formatBytes(storageDiag.activePartitionBytes)}</b>）；历史删除或异常退出残留的孤儿分区{' '}
              <b className="cd-num">{storageDiag.orphanPartitions.length}</b> 个（占用{' '}
              <b className="cd-num">{formatBytes(storageDiag.orphanTotalBytes)}</b>）。
            </>
          ) : (
            '正在统计本机 Partitions 目录磁盘占用与孤儿残留情况…'
          )}
        </div>

        {storageDiag && storageDiag.orphanPartitions.length > 0 && (
          <div
            style={{
              marginTop: 10,
              padding: '8px 10px',
              borderRadius: 8,
              border: '1px solid var(--cd-border)',
              background: 'var(--cd-bg-subtle)',
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6
            }}
          >
            {storageDiag.orphanPartitions.map((item) => (
              <span
                key={item.dirName}
                className="cd-badge cd-num"
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11 }}
              >
                {item.dirName} · {formatBytes(item.sizeBytes)}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Telegram 自动通知与群告警（采集汇总 + 谷歌云/AI Studio 独立欠费预警） */}
      <TelegramSettingsCard />
    </div>
  )
}
