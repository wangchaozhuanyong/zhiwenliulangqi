// 系统与防关联设置模块：支持自定义软件名称、LRU 保活数、默认代理上限与 Phase 3 占位配置
import { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Input, InputNumber, Modal, Popconfirm, Radio, Slider, Switch } from 'antd'
import {
  DEFAULT_QUICK_LINKS,
  normalizeStartupUrls,
  parseStartupUrlsInput,
  type NewWindowProxyMode,
  type QuickLinkItem,
  type StorageDiagnosticsSnapshot,
  type VaultImportMode
} from '../../../../shared/modules'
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
  const refreshBootstrap = useCloudDockStore((s) => s.refreshBootstrap)
  const sidebarDensity = useCloudDockStore((s) => s.sidebarDensity)
  const setSidebarDensity = useCloudDockStore((s) => s.setSidebarDensity)
  const vtCredBarOpen = useCloudDockStore((s) => s.vtCredBarOpen)
  const setVtCredBarOpen = useCloudDockStore((s) => s.setVtCredBarOpen)
  const vtSaRecords = useCloudDockStore((s) => s.vtSaRecords)
  const pruneMissingVtSa = useCloudDockStore((s) => s.pruneMissingVtSa)
  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme)
  const setMode = useAppearanceStore((s) => s.setMode)

  const [appNameDraft, setAppNameDraft] = useState(settings.appName)
  const [kernelPathDraft, setKernelPathDraft] = useState(settings.externalKernelPath)
  const [startupUrlsDraft, setStartupUrlsDraft] = useState(() =>
    (settings.defaultStartupUrls ?? []).join('\n')
  )
  const [kernelStatusText, setKernelStatusText] = useState<string>('')
  const [storageDiag, setStorageDiag] = useState<StorageDiagnosticsSnapshot | null>(null)
  const [storageScanning, setStorageScanning] = useState(false)
  const [storageCleaning, setStorageCleaning] = useState(false)
  const [pruningAllSa, setPruningAllSa] = useState(false)
  const [newQlIcon, setNewQlIcon] = useState('🌐')
  const [newQlLabel, setNewQlLabel] = useState('')
  const [newQlUrl, setNewQlUrl] = useState('')
  const savedQuickLinks: QuickLinkItem[] = settings.quickLinks ?? DEFAULT_QUICK_LINKS

  const handleAddQuickLink = async (): Promise<void> => {
    const trimmed = newQlUrl.trim()
    if (!trimmed) {
      message.warning('请输入要添加的快捷网址')
      return
    }
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    let validUrl: string
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad')
      validUrl = parsed.toString()
    } catch {
      message.warning('请输入有效的 http / https 网址（如 https://ip.me）')
      return
    }
    const label = newQlLabel.trim() || new URL(validUrl).hostname.replace(/^www\./i, '')
    const nextItem: QuickLinkItem = {
      id: `ql-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      icon: newQlIcon.trim().slice(0, 4) || '🌐',
      label: label.slice(0, 24),
      url: validUrl
    }
    await updateSettings({ quickLinks: [...savedQuickLinks, nextItem] })
    setNewQlIcon('🌐')
    setNewQlLabel('')
    setNewQlUrl('')
    message.success(`已添加快捷网页「${nextItem.label}」，工作台与新建预设已同步`)
  }

  const handleDeleteQuickLink = async (item: QuickLinkItem): Promise<void> => {
    const next = savedQuickLinks.filter((x) => x.id !== item.id)
    await updateSettings({ quickLinks: next })
    message.success(`已删除快捷网页「${item.label}」`)
  }

  const handleMoveQuickLink = async (idx: number, delta: -1 | 1): Promise<void> => {
    const target = idx + delta
    if (target < 0 || target >= savedQuickLinks.length) return
    const next = [...savedQuickLinks]
    const [moved] = next.splice(idx, 1)
    next.splice(target, 0, moved)
    await updateSettings({ quickLinks: next })
  }

  // 跨机加密备份包（.cdvault）导出/导入弹窗状态
  const [vaultExportOpen, setVaultExportOpen] = useState(false)
  const [vaultExportPass, setVaultExportPass] = useState('')
  const [vaultExportPass2, setVaultExportPass2] = useState('')
  const [vaultExporting, setVaultExporting] = useState(false)

  const [vaultImportOpen, setVaultImportOpen] = useState(false)
  const [vaultImportPass, setVaultImportPass] = useState('')
  const [vaultImportMode, setVaultImportMode] = useState<VaultImportMode>('merge')
  const [vaultImporting, setVaultImporting] = useState(false)
  const [lastVaultNotice, setLastVaultNotice] = useState<string>('')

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

  const savedStartupUrls = settings.defaultStartupUrls ?? []
  const savedStartupUrlsKey = savedStartupUrls.join('\n')
  const savedProxyMode: NewWindowProxyMode = settings.defaultNewWindowProxyMode ?? 'direct_bypass'
  const [prevAppName, setPrevAppName] = useState(settings.appName)
  if (prevAppName !== settings.appName) {
    setPrevAppName(settings.appName)
    setAppNameDraft(settings.appName)
  }
  const [prevKernelPath, setPrevKernelPath] = useState(settings.externalKernelPath)
  if (prevKernelPath !== settings.externalKernelPath) {
    setPrevKernelPath(settings.externalKernelPath)
    setKernelPathDraft(settings.externalKernelPath)
  }
  const [prevStartupUrlsKey, setPrevStartupUrlsKey] = useState(savedStartupUrlsKey)
  if (prevStartupUrlsKey !== savedStartupUrlsKey) {
    setPrevStartupUrlsKey(savedStartupUrlsKey)
    setStartupUrlsDraft(savedStartupUrlsKey)
  }

  const draftStartupUrls = normalizeStartupUrls(startupUrlsDraft)
  const hasUnsavedStartupDraft = draftStartupUrls.join('\n') !== savedStartupUrlsKey

  const handleSaveStartupUrls = async (rawText: string): Promise<void> => {
    const { urls, rejectedLines } = parseStartupUrlsInput(rawText)
    if (rejectedLines.length > 0 && urls.length === 0) {
      message.warning(
        `未能识别有效网址，未清空输入框（请确认格式如 https://pay.google.com/）：${rejectedLines[0].slice(0, 48)}`
      )
      return
    }
    await updateSettings({ defaultStartupUrls: urls })
    setStartupUrlsDraft(urls.join('\n'))
    if (rejectedLines.length > 0) {
      message.warning(
        `已保存 ${urls.length} 个有效默认网址（已忽略 ${rejectedLines.length} 行无效文本：${rejectedLines[0].slice(0, 32)}）`
      )
    } else if (urls.length === 0) {
      message.success('已保存：新建窗口默认不打开任何网站（空白新标签页）')
    } else {
      message.success(`已保存新建窗口默认打开网站（共 ${urls.length} 个标签）`)
    }
  }

  const handlePasteStartupUrls = async (): Promise<void> => {
    try {
      const clipText = (await navigator.clipboard.readText()).trim()
      if (!clipText) {
        message.info('剪贴板当前为空，请先复制一个网址再点粘贴')
        return
      }
      const combined = startupUrlsDraft.trim() ? `${startupUrlsDraft.trim()}\n${clipText}` : clipText
      const { urls, rejectedLines } = parseStartupUrlsInput(combined)
      if (urls.length > 0) {
        setStartupUrlsDraft(urls.join('\n'))
        if (rejectedLines.length > 0) {
          message.warning(`已粘贴并提取 ${urls.length} 个网址（记得点击「保存默认网站」生效）`)
        } else {
          message.success(`已粘贴到输入框（共 ${urls.length} 个网址），点击「保存默认网站」即可保存`)
        }
      } else {
        setStartupUrlsDraft(combined)
        message.warning('已粘贴剪贴板内容，但未识别到有效网址（如 https://pay.google.com/）')
      }
    } catch {
      message.warning('读取剪贴板失败，请直接在输入框内按 ⌘V / 右键粘贴')
    }
  }

  const handleSetDefaultProxyMode = async (mode: NewWindowProxyMode): Promise<void> => {
    await updateSettings({ defaultNewWindowProxyMode: mode })
    const labelMap: Record<NewWindowProxyMode, string> = {
      direct_bypass: '不默认绑定代理（本地直连 · 免熔断）',
      unbound: '不默认绑定代理（暂不配置 · 受全局熔断保护）',
      auto: '自动匹配代理池空位'
    }
    message.success(`新建窗口默认代理策略已设为：${labelMap[mode]}`)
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

  const handleVaultExport = async (): Promise<void> => {
    if (vaultExportPass.length < 6) {
      message.warning('传输主密码长度至少需要 6 位')
      return
    }
    if (vaultExportPass !== vaultExportPass2) {
      message.warning('两次输入的主密码不一致')
      return
    }
    setVaultExporting(true)
    try {
      const res = await window.api.cloudDock.settings.exportVault({ passphrase: vaultExportPass })
      if (res.cancelled) return
      if (!res.ok || !res.summary) {
        message.error(res.error || '导出加密备份失败')
        return
      }
      const s = res.summary
      const summaryText = `已导出 ${res.fileName}：窗口 ${s.sessionsCount} · 分组 ${s.workspacesCount} · 代理 ${s.proxiesCount} · 2FA ${s.twoFaCount} · 银行卡 ${s.bankCardsCount} · 地址 ${s.addressesCount}${s.hasTelegramBot ? ' · 含 Telegram 机器人' : ''}`
      setLastVaultNotice(summaryText)
      setVaultExportOpen(false)
      setVaultExportPass('')
      setVaultExportPass2('')
      message.success(summaryText)
    } finally {
      setVaultExporting(false)
    }
  }

  const handleVaultImport = async (): Promise<void> => {
    if (vaultImportPass.length < 6) {
      message.warning('请输入导出时设置的主密码（至少 6 位）')
      return
    }
    setVaultImporting(true)
    try {
      const res = await window.api.cloudDock.settings.importVault({
        passphrase: vaultImportPass,
        mode: vaultImportMode
      })
      if (res.cancelled) return
      if (!res.ok || !res.summary) {
        message.error(res.error || '导入加密备份失败')
        return
      }
      await refreshBootstrap()
      void refreshStorageDiag(true)
      const s = res.summary
      const modeLabel = res.mode === 'replace' ? '全量覆盖恢复' : '增量合并'
      const summaryText = `已通过「${modeLabel}」导入 ${res.fileName}：新增/恢复窗口 ${s.sessionsCount} · 分组 ${s.workspacesCount} · 代理 ${s.proxiesCount} · 2FA ${s.twoFaCount} · 银行卡 ${s.bankCardsCount} · 地址 ${s.addressesCount}${s.hasTelegramBot ? ' · 含 Telegram 机器人' : ''}（均已由本机系统钥匙串重新加密落盘）`
      setLastVaultNotice(summaryText)
      setVaultImportOpen(false)
      setVaultImportPass('')
      message.success('加密备份包导入成功，所有模块已即时同步刷新')
    } finally {
      setVaultImporting(false)
    }
  }

  const handlePruneAllMissingSa = async (): Promise<void> => {
    setPruningAllSa(true)
    try {
      const res = await pruneMissingVtSa()
      if (!res.ok) {
        message.warning(res.error || '扫描失效 JSON 记录失败')
      } else if (res.removedCount > 0) {
        message.success(`全库清理完成：已自动移除 ${res.removedCount} 条本地已删的失效 JSON 记录，剩余有效 ${res.remainingCount} 份`)
      } else {
        message.info(`全库共 ${res.remainingCount} 份已登记 JSON 均在磁盘上正常存在，无失效记录`)
      }
    } finally {
      setPruningAllSa(false)
    }
  }

  const totalSaRecordCount = Object.values(vtSaRecords).reduce((sum, list) => sum + list.length, 0)
  const saAccountCount = Object.values(vtSaRecords).filter((list) => list.length > 0).length

  return (
    <div className="cd-page">
      <div className="cd-page-head">
        <h2>
          <span>系统与防关联设置</span>
          <PageHeaderInfoButton
            title="系统与防关联说明"
            description="支持自定义软件名称、新建环境默认策略、代理限额与熔断、真内核指纹引擎路径及跨机加密备份"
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

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>工作台默认布局模式</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                推荐开启「左右分屏联动」：主程序自动靠左停靠，单击左侧账号右侧即刻贴齐切出或启动真内核浏览器
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`cd-btn ${settings.defaultSplitDock !== false ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  void updateSettings({ defaultSplitDock: true })
                  message.success('已设为默认「📐 左右分屏联动」，切回工作台或重启软件自动生效')
                }}
              >
                📐 左右分屏联动
              </button>
              <button
                type="button"
                className={`cd-btn ${settings.defaultSplitDock === false ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  void updateSettings({ defaultSplitDock: false })
                  message.success('已设为默认「宽屏总览」，切回工作台或重启软件自动生效')
                }}
              >
                宽屏总览
              </button>
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>分屏多开窗口联动策略</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                「单显联动」会在左侧切换账号时自动把其余已开浏览器静默收起保活，屏幕上永远只留「左控制栏 + 右当前 1 个浏览器」，多开不叠窗、不杂乱
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`cd-btn ${settings.splitDockSingleFocus !== false ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  void updateSettings({ splitDockSingleFocus: true })
                  message.success('已开启「🎯 单显联动」：切换账号时自动隐藏其余后台浏览器保活')
                }}
              >
                🎯 单显联动
              </button>
              <button
                type="button"
                className={`cd-btn ${settings.splitDockSingleFocus === false ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  void updateSettings({ splitDockSingleFocus: false })
                  message.success('已切换为「🪟 多窗叠放」：切换账号仅置顶目标窗口，不隐藏其余窗口')
                }}
              >
                🪟 多窗叠放
              </button>
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>工作台环境表格展示密度</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                收起模式会折叠顶部待办看板与次要列，一屏直看更多项目名称与备注，与工作台顶部按钮双向同步
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`cd-btn ${sidebarDensity === 'card' ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  setSidebarDensity('card')
                  message.success('工作台已切为完整视图')
                }}
              >
                完整视图
              </button>
              <button
                type="button"
                className={`cd-btn ${sidebarDensity === 'compact' ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  setSidebarDensity('compact')
                  message.success('工作台已切为收起模式')
                }}
              >
                收起模式
              </button>
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>顶部历史 JSON / VT Key 凭证栏</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                推荐默认收起保持工作台清爽，随时可从顶栏「📦 JSON」胶囊一键展开
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`cd-btn ${!vtCredBarOpen ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  setVtCredBarOpen(false)
                  message.success('顶部历史凭证栏已设为默认收起')
                }}
              >
                默认收起
              </button>
              <button
                type="button"
                className={`cd-btn ${vtCredBarOpen ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  setVtCredBarOpen(true)
                  message.success('顶部历史凭证栏已设为默认展开')
                }}
              >
                默认展开
              </button>
            </div>
          </div>
        </div>

        {/* 新建环境默认启动与代理策略 */}
        <div className="cd-card">
          <div style={{ fontWeight: 700, marginBottom: 12 }}>新建环境默认启动与代理策略</div>
          <div style={{ marginTop: 2 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
                marginBottom: 6
              }}
            >
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>新建窗口默认打开网站</div>
                <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                  留空则新建窗口不自动打开任何网站（仅空白新标签页）；可填自定义网址（每行 1 个）
                </div>
              </div>
              <span className={`cd-badge ${savedStartupUrls.length === 0 ? 'cd-badge-green' : 'cd-badge-blue'}`}>
                {savedStartupUrls.length === 0 ? '默认不打开网站' : `默认打开 ${savedStartupUrls.length} 个标签`}
              </span>
            </div>

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
              <button
                type="button"
                className={`cd-btn ${draftStartupUrls.length === 0 ? 'cd-btn-primary' : ''}`}
                style={{ height: 24, padding: '0 9px', fontSize: 11 }}
                onClick={() => void handleSaveStartupUrls('')}
              >
                不打开网站（空白页）
              </button>
              {savedQuickLinks.map((ql) => {
                const isSelected = draftStartupUrls.some(
                  (u) => u.toLowerCase() === ql.url.toLowerCase()
                )
                return (
                  <button
                    key={ql.id}
                    type="button"
                    className={`cd-btn ${isSelected ? 'cd-btn-primary' : ''}`}
                    style={{ height: 24, padding: '0 9px', fontSize: 11 }}
                    title={`点击${isSelected ? '从默认启动网址移除' : '加入默认启动网址'}：${ql.url}`}
                    onClick={() => {
                      const next = isSelected
                        ? draftStartupUrls.filter((u) => u.toLowerCase() !== ql.url.toLowerCase())
                        : [...draftStartupUrls, ql.url]
                      void handleSaveStartupUrls(next.join('\n'))
                    }}
                  >
                    {ql.icon ? `${ql.icon} ` : ''}
                    {ql.label}
                  </button>
                )
              })}
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <Input.TextArea
                autoSize={{ minRows: 2, maxRows: 4 }}
                value={startupUrlsDraft}
                onChange={(e) => setStartupUrlsDraft(e.target.value)}
                placeholder="留空 = 新建窗口不自动打开网站（空白页）&#10;如需自动打开，每行填一个网址，例如：https://ip.me"
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 32, padding: '0 12px' }}
                  onClick={() => void handleSaveStartupUrls(startupUrlsDraft)}
                >
                  {hasUnsavedStartupDraft ? '保存默认网站 *' : '保存默认网站'}
                </button>
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 26, padding: '0 10px', fontSize: 11 }}
                  title="从系统剪贴板一键粘贴网址到输入框"
                  onClick={() => void handlePasteStartupUrls()}
                >
                  📋 粘贴网址
                </button>
              </div>
            </div>
            {hasUnsavedStartupDraft && (
              <div style={{ fontSize: 11, color: 'var(--cd-amber)', marginTop: 4 }}>
                输入框有未保存修改，请点击右侧「保存默认网站」使其生效（当前已保存 {savedStartupUrls.length} 个标签）
              </div>
            )}
          </div>

          <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--cd-border)' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
                marginBottom: 8
              }}
            >
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                  🌐 快捷操作网页管理（共 {savedQuickLinks.length} 个）
                </div>
                <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                  同步显示在左侧分屏栏、宽屏顶栏与新建环境预设，点击一键在右侧真内核打开，支持随时添加与删除
                </div>
              </div>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                onClick={() => {
                  void updateSettings({ quickLinks: [...DEFAULT_QUICK_LINKS] })
                  message.success('已恢复默认快捷操作网页')
                }}
              >
                恢复默认
              </button>
            </div>

            <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
              <Input
                value={newQlIcon}
                maxLength={4}
                onChange={(e) => setNewQlIcon(e.target.value)}
                style={{ width: 44, textAlign: 'center' }}
                placeholder="🌐"
              />
              <Input
                value={newQlLabel}
                maxLength={24}
                onChange={(e) => setNewQlLabel(e.target.value)}
                style={{ width: 110 }}
                placeholder="名称（如 ip.me）"
              />
              <Input
                value={newQlUrl}
                onChange={(e) => setNewQlUrl(e.target.value)}
                onPressEnter={() => void handleAddQuickLink()}
                style={{ flex: 1, minWidth: 150, fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
                placeholder="输入网址，如 https://ip.me"
              />
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 32, padding: '0 12px', flexShrink: 0 }}
                disabled={!newQlUrl.trim()}
                onClick={() => void handleAddQuickLink()}
              >
                + 添加
              </button>
            </div>

            {savedQuickLinks.length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--cd-text-faint)', padding: '6px 0' }}>
                暂无快捷操作网页，可在上方添加常用网址或点右上角恢复默认。
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 190, overflowY: 'auto' }}>
                {savedQuickLinks.map((ql, idx) => (
                  <div
                    key={ql.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '5px 8px',
                      borderRadius: 7,
                      border: '1px solid var(--cd-border)',
                      background: 'var(--cd-bg-subtle)'
                    }}
                  >
                    <span style={{ fontSize: 13 }}>{ql.icon || '🌐'}</span>
                    <span style={{ fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap' }}>{ql.label}</span>
                    <span
                      className="cd-mono"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 11,
                        color: 'var(--cd-text-muted)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                      title={ql.url}
                    >
                      {ql.url}
                    </span>
                    <button
                      type="button"
                      className="cd-btn-icon"
                      style={{ width: 20, height: 20, fontSize: 11 }}
                      disabled={idx === 0}
                      title="上移"
                      onClick={() => void handleMoveQuickLink(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="cd-btn-icon"
                      style={{ width: 20, height: 20, fontSize: 11 }}
                      disabled={idx === savedQuickLinks.length - 1}
                      title="下移"
                      onClick={() => void handleMoveQuickLink(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="cd-btn"
                      style={{
                        height: 22,
                        padding: '0 7px',
                        fontSize: 11,
                        color: 'var(--cd-red)',
                        borderColor: 'rgba(239,68,68,0.3)'
                      }}
                      onClick={() => void handleDeleteQuickLink(ql)}
                    >
                      删除
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="cd-setting-row" style={{ marginTop: 10 }}>
            <div>
              <div style={{ fontWeight: 600 }}>新建窗口默认代理绑定策略</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                新建单个窗口与批量导入均遵循此默认设置，可设为不默认绑定代理（本地直连或留空）
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className={`cd-btn ${savedProxyMode === 'direct_bypass' ? 'cd-btn-primary' : ''}`}
                style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                onClick={() => void handleSetDefaultProxyMode('direct_bypass')}
              >
                不默认绑定（本地直连）
              </button>
              <button
                type="button"
                className={`cd-btn ${savedProxyMode === 'unbound' ? 'cd-btn-primary' : ''}`}
                style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                onClick={() => void handleSetDefaultProxyMode('unbound')}
              >
                不默认绑定（留空受熔断）
              </button>
              <button
                type="button"
                className={`cd-btn ${savedProxyMode === 'auto' ? 'cd-btn-primary' : ''}`}
                style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                onClick={() => void handleSetDefaultProxyMode('auto')}
              >
                自动匹配代理空位
              </button>
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>新建账号默认锁定「🔒 仅手动指定 IP」</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                开启后，新建/导入的账号默认不参与任何「一键自动匹配/随机分配」，仅在手动指定时才绑定代理
              </div>
            </div>
            <Switch
              checked={Boolean(settings.defaultNewWindowManualProxyOnly)}
              onChange={(checked) => {
                void updateSettings({ defaultNewWindowManualProxyOnly: checked })
                message.success(
                  checked
                    ? '已开启：新建账号默认仅手动指定 IP（不参与自动分配）'
                    : '已关闭：新建账号默认允许参与自动分配'
                )
              }}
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

        {/* 真内核指纹引擎与防关联设置 */}
        <div className="cd-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <span style={{ fontWeight: 700 }}>真内核指纹引擎与防关联</span>
            <span className="cd-badge cd-badge-green">v2.0 真内核驱动</span>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>全局默认浏览器内核</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                所有未单独指定内核的环境将使用此引擎；也可在每个环境的「资料」中单独切换（C++ 指纹内核首次启动会自动把默认搜索引擎设为 Google 搜索；右侧网页支持顶栏「🌐 译」零扩展按需翻译/还原原文，保持内核 100% 纯净无插件）
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className={`cd-btn ${(settings.defaultBrowserKernel ?? 'fingerprint') === 'fingerprint' ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  void updateSettings({ defaultBrowserKernel: 'fingerprint' })
                  message.success('全局默认浏览器内核已切换为：🧬 C++ 指纹内核')
                }}
              >
                🧬 C++ 指纹内核
              </button>
              <button
                type="button"
                className={`cd-btn ${settings.defaultBrowserKernel === 'genuine_chrome' ? 'cd-btn-primary' : ''}`}
                onClick={() => {
                  void updateSettings({ defaultBrowserKernel: 'genuine_chrome' })
                  message.success('全局默认浏览器内核已切换为：🌐 本机正版 Chrome')
                }}
              >
                🌐 本机正版 Chrome
              </button>
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>启用严格命令行 DNS 拦截（--host-resolver-rules）</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                默认关闭：彻底消除 C++ 指纹内核与正版 Chrome 顶栏的「unsupported command-line flag」灰条提示（本地代理桥已走远端 DNS 解析 + 禁 DNS 预取 + 禁 QUIC + 禁 WebRTC UDP；修改后重开对应浏览器窗口生效）
              </div>
            </div>
            <Switch
              checked={Boolean(settings.strictDnsOnGenuineChrome)}
              onChange={(checked) => {
                void updateSettings({ strictDnsOnGenuineChrome: checked })
                message.success(
                  checked
                    ? '已开启：下次启动浏览器时附加 --host-resolver-rules（将出现顶部提醒条）'
                    : '已关闭：下次启动浏览器时顶栏保持纯净无灰条提示'
                )
              }}
            />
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
              <div style={{ fontWeight: 600 }}>浏览器默认网页语言</div>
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
              C++ 指纹内核可执行路径（FingerprintChromium / Chrome）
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

      {/* 跨机加密备份与恢复（.cdvault） */}
      <div className="cd-card" style={{ marginBottom: 14 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            marginBottom: 8
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 700 }}>跨机加密备份与恢复（.cdvault）</span>
            <span className="cd-badge cd-badge-blue">AES-256-GCM · 支持 Mac ↔ Windows 互导</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              onClick={() => {
                setVaultExportPass('')
                setVaultExportPass2('')
                setVaultExportOpen(true)
              }}
            >
              导出加密备份 (.cdvault)
            </button>
            <button
              type="button"
              className="cd-btn"
              onClick={() => {
                setVaultImportPass('')
                setVaultImportMode('merge')
                setVaultImportOpen(true)
              }}
            >
              导入恢复备份
            </button>
          </div>
        </div>
        <div style={{ fontSize: 12, color: 'var(--cd-text-sec)', lineHeight: 1.65 }}>
          由于本机代理密码、2FA 密钥、银行卡与 Telegram Bot Token 均由当前电脑的系统钥匙串（Mac Keychain / Windows DPAPI）加密，直接复制数据库文件换机无法解密。使用 <b>.cdvault</b> 加密备份包可无损迁移：
          <b>全部代理池（含账密）、2FA 密钥、账号分组/名称/备注/邮箱/银行卡/内核与代理绑定、Telegram 配置、常用地址、新建环境默认网站与代理策略及工作台展示设置</b>；导入新机时自动用新系统钥匙串重新加密落盘（不含大体积浏览器缓存与任何 API Key / JSON 私钥）。
        </div>
        {lastVaultNotice && (
          <div
            style={{
              marginTop: 8,
              padding: '7px 10px',
              borderRadius: 8,
              border: '1px solid var(--cd-border)',
              background: 'var(--cd-bg-subtle)',
              fontSize: 11.5,
              color: 'var(--cd-text)'
            }}
          >
            ✅ {lastVaultNotice}
          </div>
        )}
      </div>

      {/* 导出 .cdvault 弹窗 */}
      <Modal
        title="导出跨机加密备份包（.cdvault）"
        open={vaultExportOpen}
        onCancel={() => !vaultExporting && setVaultExportOpen(false)}
        onOk={() => void handleVaultExport()}
        okText={vaultExporting ? '加密导出中…' : '选择保存位置并导出'}
        cancelText="取消"
        confirmLoading={vaultExporting}
        width={460}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-sec)', lineHeight: 1.6 }}>
            请设置一个传输主密码（至少 6 位）。文件将使用 <b>scrypt + AES-256-GCM</b> 离线加密，请妥善记住密码，在新电脑导入时需要原密码解密。
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>设置主密码（≥ 6 位）</div>
            <Input.Password
              value={vaultExportPass}
              onChange={(e) => setVaultExportPass(e.target.value)}
              placeholder="输入加密主密码..."
              autoComplete="new-password"
            />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>再次确认主密码</div>
            <Input.Password
              value={vaultExportPass2}
              onChange={(e) => setVaultExportPass2(e.target.value)}
              onPressEnter={() => void handleVaultExport()}
              placeholder="再次输入同一主密码..."
              autoComplete="new-password"
            />
          </div>
        </div>
      </Modal>

      {/* 导入 .cdvault 弹窗 */}
      <Modal
        title="导入跨机加密备份包（.cdvault）"
        open={vaultImportOpen}
        onCancel={() => !vaultImporting && setVaultImportOpen(false)}
        onOk={() => void handleVaultImport()}
        okText={vaultImporting ? '解密恢复中…' : '选择 .cdvault 文件并恢复'}
        cancelText="取消"
        confirmLoading={vaultImporting}
        width={480}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-sec)', lineHeight: 1.6 }}>
            导入前主进程会自动为本机现有数据生成时间戳备份（<code>.pre-vault-*.bak</code>），解密后的所有密钥将自动改由本机系统钥匙串加密存盘。
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>备份包主密码</div>
            <Input.Password
              value={vaultImportPass}
              onChange={(e) => setVaultImportPass(e.target.value)}
              onPressEnter={() => void handleVaultImport()}
              placeholder="输入导出该备份包时设置的主密码..."
              autoComplete="current-password"
            />
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>恢复模式</div>
            <Radio.Group
              value={vaultImportMode}
              onChange={(e) => setVaultImportMode(e.target.value as VaultImportMode)}
              style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
            >
              <Radio value="merge">
                <b>增量合并（推荐）</b> — 保留本机已有窗口、代理、2FA 与银行卡，按 ID/密钥去重补充缺失项
              </Radio>
              <Radio value="replace">
                <b>全量覆盖恢复</b> — 适合全新电脑或重置后整机还原，以备份包完全替换配置列表（跨系统自动保留本机内核路径）
              </Radio>
            </Radio.Group>
          </div>
        </div>
      </Modal>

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
            <span style={{ fontWeight: 700 }}>磁盘空间与历史数据清理</span>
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
              现存账号环境 <b className="cd-num">{storageDiag.activeSessionCount}</b> 个（活跃数据目录{' '}
              <b className="cd-num">{storageDiag.activePartitionCount}</b> 个，含真内核 ExternalProfiles 与历史 Partitions，共占用{' '}
              <b className="cd-num">{formatBytes(storageDiag.activePartitionBytes)}</b>）；历史删除或异常退出残留的孤儿目录{' '}
              <b className="cd-num">{storageDiag.orphanPartitions.length}</b> 个（可释放{' '}
              <b className="cd-num">{formatBytes(storageDiag.orphanTotalBytes)}</b>）。
            </>
          ) : (
            '正在统计本机 ExternalProfiles 与历史 Partitions 目录磁盘占用与孤儿残留情况…'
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

        <div
          style={{
            marginTop: 12,
            paddingTop: 10,
            borderTop: '1px solid var(--cd-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--cd-text-sec)' }}>
            全库已登记服务账号 JSON 记录：共 <b className="cd-num">{totalSaRecordCount}</b> 份（分布于{' '}
            <b className="cd-num">{saAccountCount}</b> 个账号）—— 如果你在 Finder 删过旧 JSON，可在此一键全库同步清理僵尸记录。
          </div>
          <button
            type="button"
            className="cd-btn"
            disabled={pruningAllSa}
            onClick={() => void handlePruneAllMissingSa()}
          >
            {pruningAllSa ? '扫描清理中…' : '🔄 全库扫描清理已删 JSON 记录'}
          </button>
        </div>
      </div>

      {/* Telegram 自动通知与群告警（采集汇总 + 谷歌云/AI Studio 独立欠费预警） */}
      <TelegramSettingsCard />
    </div>
  )
}
