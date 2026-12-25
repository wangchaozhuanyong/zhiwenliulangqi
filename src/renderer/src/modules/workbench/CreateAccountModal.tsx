// 新建谷歌账号窗口配置弹窗：一次性预设窗口名称、关联邮箱、所属分组（支持当场新建分组）、备注、偏好国家与代理 IP/直连免熔断策略
import { useMemo, useState } from 'react'
import { App as AntdApp, Checkbox, Input, Modal, Select } from 'antd'
import {
  WORKSPACE_NAME_MAX,
  WORKSPACE_VIEW_ALL,
  WORKSPACE_VIEW_UNGROUPED,
  type StoredWorkspace
} from '../../../../shared/sessions'
import {
  DEFAULT_QUICK_LINKS,
  MAJOR_COUNTRIES,
  normalizeStartupUrls,
  type BrowserKernelMode,
  type ProxyPoolItem
} from '../../../../shared/modules'
import { useCloudDockStore } from '../store'
import { useSessionsStore } from '../../stores/sessions'
import QuickLinksManageModal from './QuickLinksManageModal'

type ProxySetupMode = 'auto' | 'manual' | 'direct_bypass' | 'unbound'

const CREATE_NEW_GROUP_SENTINEL = '__create_new_group__'

const COUNTRY_OPTIONS = MAJOR_COUNTRIES.map((c) => ({
  value: c.code,
  label: `${c.flag} ${c.zh} (${c.code})`,
  searchText: `${c.code} ${c.zh} ${c.en} ${c.pinyin}`.toLowerCase()
}))

const KIND_LABELS: Record<ProxyPoolItem['type'], string> = {
  static_residential: '静态住宅',
  isp_residential: '机房住宅',
  dynamic_residential: '动态住宅',
  mobile: '移动代理'
}

export interface CreateAccountModalProps {
  open: boolean
  activeWorkspaceId: string
  workspaces: StoredWorkspace[]
  sessionCount: number
  onClose: () => void
}

export default function CreateAccountModal(props: CreateAccountModalProps): React.JSX.Element {
  const { open, activeWorkspaceId, workspaces, sessionCount, onClose } = props
  const { message } = AntdApp.useApp()

  const selectSession = useSessionsStore((s) => s.selectSession)
  const settings = useCloudDockStore((s) => s.settings)
  const updateSettings = useCloudDockStore((s) => s.updateSettings)
  const proxies = useCloudDockStore((s) => s.proxies)
  const batchImportAccounts = useCloudDockStore((s) => s.batchImportAccounts)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const bindProxyToSession = useCloudDockStore((s) => s.bindProxyToSession)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const launchExternalBrowser = useCloudDockStore((s) => s.launchExternalBrowser)

  const availableProxySlots = useMemo(
    () =>
      proxies.reduce((acc, p) => {
        if (!p.enabled || p.status === 'offline') return acc
        return acc + Math.max(0, p.maxBindings - p.boundCount)
      }, 0),
    [proxies]
  )

  const defaultWs =
    activeWorkspaceId !== WORKSPACE_VIEW_ALL && activeWorkspaceId !== WORKSPACE_VIEW_UNGROUPED
      ? activeWorkspaceId
      : ''

  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [groupValue, setGroupValue] = useState<string>(defaultWs)
  const [newGroupName, setNewGroupName] = useState('')
  const [preferredCountry, setPreferredCountry] = useState('US')
  const [note, setNote] = useState('')
  const [bankCard, setBankCard] = useState('')
  const [proxyMode, setProxyMode] = useState<ProxySetupMode>(() => {
    const def = settings.defaultNewWindowProxyMode ?? 'direct_bypass'
    if (def === 'auto') return availableProxySlots > 0 ? 'auto' : 'direct_bypass'
    return def
  })
  const [proxyQuery, setProxyQuery] = useState('')
  const [selectedProxyId, setSelectedProxyId] = useState<string | null>(null)
  const [forceOverride, setForceOverride] = useState(false)
  const [onlyAvailableProxy, setOnlyAvailableProxy] = useState(false)
  const [startupUrlsText, setStartupUrlsText] = useState(() =>
    (settings.defaultStartupUrls ?? []).join('\n')
  )
  const [saveAsDefault, setSaveAsDefault] = useState(false)
  const [manualProxyOnly, setManualProxyOnly] = useState(() =>
    Boolean(settings.defaultNewWindowManualProxyOnly)
  )
  const [kernelMode, setKernelMode] = useState<BrowserKernelMode>(
    () => settings.defaultBrowserKernel ?? 'fingerprint'
  )
  const [launchAfterCreate, setLaunchAfterCreate] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [quickLinksModalOpen, setQuickLinksModalOpen] = useState(false)
  const quickLinks = settings.quickLinks ?? DEFAULT_QUICK_LINKS

  const togglePresetStartupUrl = (url: string): void => {
    const current = normalizeStartupUrls(startupUrlsText)
    const exists = current.some((u) => u.toLowerCase() === url.toLowerCase())
    const next = exists
      ? current.filter((u) => u.toLowerCase() !== url.toLowerCase())
      : [...current, url]
    setStartupUrlsText(next.join('\n'))
  }

  const filteredProxies = useMemo(() => {
    const q = proxyQuery.trim().toLowerCase()
    return proxies
      .filter((p) => {
        if (onlyAvailableProxy && (!p.enabled || p.status === 'offline' || p.boundCount >= p.maxBindings)) {
          return false
        }
        if (!q) return true
        const hay = `${p.name} ${p.host} ${p.port} ${p.country} ${p.region} ${p.exitIp}`.toLowerCase()
        return hay.includes(q)
      })
      .sort((a, b) => {
        const aAvail = a.enabled && a.status !== 'offline' && a.boundCount < a.maxBindings ? 1 : 0
        const bAvail = b.enabled && b.status !== 'offline' && b.boundCount < b.maxBindings ? 1 : 0
        if (aAvail !== bAvail) return bAvail - aAvail
        const aCountry = a.country.toUpperCase() === preferredCountry.toUpperCase() ? 1 : 0
        const bCountry = b.country.toUpperCase() === preferredCountry.toUpperCase() ? 1 : 0
        if (aCountry !== bCountry) return bCountry - aCountry
        return a.boundCount - b.boundCount
      })
  }, [proxies, proxyQuery, onlyAvailableProxy, preferredCountry])

  const handleSubmit = async (): Promise<void> => {
    const rawName = name.trim()
    const rawEmail = email.trim()
    const inferredEmail = rawEmail || (rawName.includes('@') ? rawName : '')
    const finalName = rawName || inferredEmail || `谷歌账号-${sessionCount + 1}`

    if (groupValue === CREATE_NEW_GROUP_SENTINEL && !newGroupName.trim()) {
      message.warning('请输入新分组名称，或切换为已有分组 / 未分组')
      return
    }
    if (proxyMode === 'manual' && !selectedProxyId) {
      message.warning('请先从下方代理列表选择一条代理 IP，或切换其他代理方式')
      return
    }

    setSubmitting(true)
    try {
      const isCreateNewGroup = groupValue === CREATE_NEW_GROUP_SENTINEL
      const resolvedStartupUrls = normalizeStartupUrls(startupUrlsText)
      const created = await batchImportAccounts({
        rows: [
          {
            name: finalName,
            email: inferredEmail,
            groupName: isCreateNewGroup ? newGroupName.trim().slice(0, WORKSPACE_NAME_MAX) : undefined,
            preferredCountry,
            note: note.trim(),
            bankCard: bankCard.trim()
          }
        ],
        defaultWorkspaceId: !isCreateNewGroup && groupValue ? groupValue : null,
        startupUrls: resolvedStartupUrls
      })

      const newSessionId = created.createdSessionIds[0]
      if (!newSessionId) {
        message.error('创建窗口失败，请重试')
        return
      }

      let proxySummary = ''
      if (proxyMode === 'auto') {
        const matchRes = await autoMatchProxies({
          sessionIds: [newSessionId],
          onlyUnboundOrOffline: true
        })
        if (matchRes.assignedCount > 0) {
          proxySummary = '，已自动匹配在线空位代理'
        } else {
          proxySummary = '（代理池暂无可用空位，可稍后点顶部代理按钮绑定）'
        }
      } else if (proxyMode === 'manual' && selectedProxyId) {
        const bindRes = await bindProxyToSession({
          sessionId: newSessionId,
          proxyId: selectedProxyId,
          forceOverbind: forceOverride
        })
        if (!bindRes.ok) {
          message.warning(`窗口已创建，但绑定代理失败：${bindRes.error || '请检查空位上限'}`)
        } else {
          proxySummary = '，已绑定指定代理 IP'
        }
      } else if (proxyMode === 'direct_bypass') {
        await updateAccountMeta({
          sessionId: newSessionId,
          allowDirectBypass: true,
          manualProxyOnly,
          kernelMode,
          startupUrls: resolvedStartupUrls,
          ...(pinned ? { pinned: true } : {})
        })
        proxySummary = '，已设为本窗口直连（免熔断）'
      }

      if (proxyMode !== 'direct_bypass') {
        await updateAccountMeta({
          sessionId: newSessionId,
          ...(pinned ? { pinned: true } : {}),
          manualProxyOnly,
          kernelMode,
          startupUrls: resolvedStartupUrls
        })
      }

      if (saveAsDefault) {
        await updateSettings({
          defaultStartupUrls: resolvedStartupUrls,
          ...(proxyMode !== 'manual' ? { defaultNewWindowProxyMode: proxyMode } : {}),
          defaultNewWindowManualProxyOnly: manualProxyOnly,
          defaultBrowserKernel: kernelMode
        })
      }

      onClose()
      await selectSession(newSessionId)
      if (launchAfterCreate) {
        const launchRes = await launchExternalBrowser({ sessionId: newSessionId, mode: 'auto' })
        if (!launchRes.ok) {
          message.warning(`已创建环境「${finalName}」，但启动失败：${launchRes.error || '请检查代理或内核'}`)
          return
        }
      }
      message.success(`已创建环境「${finalName}」${proxySummary}`)
    } catch (error) {
      console.error('[CreateAccountModal] 创建失败:', error)
      message.error('创建窗口失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  const modeOptions: Array<{
    key: ProxySetupMode
    title: string
    sub: string
  }> = [
    {
      key: 'auto',
      title: '⚡ 自动匹配空位',
      sub: availableProxySlots > 0 ? `当前剩余 ${availableProxySlots} 空位` : '当前暂无空位'
    },
    {
      key: 'manual',
      title: '🎯 手动选择代理',
      sub: `共 ${proxies.length} 条代理`
    },
    {
      key: 'direct_bypass',
      title: '🔓 直连·免熔断',
      sub: '仅本窗口放行本机网络'
    },
    {
      key: 'unbound',
      title: '⏸ 暂不配置',
      sub: '受全局断连硬熔断保护'
    }
  ]

  return (
    <Modal
      open={open}
      title="新建指纹浏览器环境"
      width={580}
      style={{ maxWidth: 'calc(100vw - 16px)' }}
      centered
      confirmLoading={submitting}
      okText={launchAfterCreate ? '创建并启动浏览器' : '创建环境'}
      cancelText="取消"
      onOk={() => void handleSubmit()}
      onCancel={() => {
        if (!submitting) onClose()
      }}
      destroyOnHidden
    >
      <div className="cd-create-modal">
        {/* 第一区块：基础资料（窗口名 / 邮箱 / 分组 / 国家 / 备注） */}
        <div className="cd-create-grid">
          <label className="cd-create-field">
            <span className="cd-create-label">窗口名称</span>
            <Input
              autoFocus
              maxLength={50}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onPressEnter={() => void handleSubmit()}
              placeholder="填名称或邮箱（留空自动命名）"
            />
          </label>

          <label className="cd-create-field">
            <span className="cd-create-label">关联谷歌邮箱（可选）</span>
            <Input
              maxLength={120}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onPressEnter={() => void handleSubmit()}
              placeholder="若窗口名已是邮箱可留空"
            />
          </label>

          <label className="cd-create-field">
            <span className="cd-create-label">所属分组</span>
            <select
              className="cd-select"
              style={{ height: 32, width: '100%' }}
              value={groupValue}
              onChange={(e) => setGroupValue(e.target.value)}
            >
              <option value="">未分组</option>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
              <option value={CREATE_NEW_GROUP_SENTINEL}>+ 直接新建分组…</option>
            </select>
          </label>

          <label className="cd-create-field">
            <span className="cd-create-label">偏好国家 / 地区</span>
            <Select
              showSearch
              style={{ width: '100%' }}
              value={preferredCountry}
              onChange={setPreferredCountry}
              placeholder="搜中文 / 拼音 / 代码"
              options={COUNTRY_OPTIONS}
              filterOption={(input, opt) =>
                (opt?.searchText ?? '').includes(input.trim().toLowerCase())
              }
            />
          </label>
        </div>

        {groupValue === CREATE_NEW_GROUP_SENTINEL && (
          <label className="cd-create-field">
            <span className="cd-create-label">新分组名称（最多 {WORKSPACE_NAME_MAX} 字）</span>
            <Input
              maxLength={WORKSPACE_NAME_MAX}
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              placeholder="例如：Vertex 主力组 / 美区 $300 赠金组"
            />
          </label>
        )}

        <div className="cd-create-grid">
          <label className="cd-create-field">
            <span className="cd-create-label">绑定银行卡（可选 · 不脱敏）</span>
            <Input
              maxLength={64}
              value={bankCard}
              onChange={(e) => setBankCard(e.target.value)}
              onPressEnter={() => void handleSubmit()}
              placeholder="全卡号 / ******6352 / 尾号 6352"
            />
          </label>

          <label className="cd-create-field">
            <span className="cd-create-label">账号备注（可选）</span>
            <Input
              maxLength={180}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onPressEnter={() => void handleSubmit()}
              placeholder="例如：美区卡 / 300 赠金 / 已开 Vertex"
            />
          </label>
        </div>

        {/* 浏览器内核选择 */}
        <div className="cd-create-section">
          <div className="cd-create-section-head">
            <span className="cd-create-label" style={{ fontWeight: 600, color: 'var(--cd-text)' }}>
              浏览器内核引擎
            </span>
            <span style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>
              两种内核均独立 Profile、完全隔离 Cookie，Google 官方 100% 信任
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <button
              type="button"
              className={`cd-create-mode-card ${kernelMode === 'fingerprint' ? 'active' : ''}`}
              onClick={() => setKernelMode('fingerprint')}
            >
              <span className="cd-create-mode-title">🧬 C++ 指纹内核（推荐）</span>
              <span className="cd-create-mode-sub">底层 Canvas/WebGL/Audio/时区独立防关联</span>
            </button>
            <button
              type="button"
              className={`cd-create-mode-card ${kernelMode === 'genuine_chrome' ? 'active' : ''}`}
              onClick={() => setKernelMode('genuine_chrome')}
            >
              <span className="cd-create-mode-title">🌐 本机正版 Google Chrome</span>
              <span className="cd-create-mode-sub">Google 官方二进制签名，超高信任度</span>
            </button>
          </div>
        </div>

        {/* 第二区块：代理 IP 预设 */}
        <div className="cd-create-section">
          <div className="cd-create-section-head">
            <span className="cd-create-label" style={{ fontWeight: 600, color: 'var(--cd-text)' }}>
              网络出口 / 代理 IP 预设
            </span>
            <span style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>
              代理在窗口启动前即生效，避免首跳漏本机 IP
            </span>
          </div>

          <div className="cd-create-proxy-modes">
            {modeOptions.map((opt) => {
              const active = proxyMode === opt.key
              return (
                <button
                  key={opt.key}
                  type="button"
                  className={`cd-create-mode-card ${active ? 'active' : ''}`}
                  onClick={() => setProxyMode(opt.key)}
                >
                  <span className="cd-create-mode-title">{opt.title}</span>
                  <span className="cd-create-mode-sub">{opt.sub}</span>
                </button>
              )
            })}
          </div>

          {proxyMode === 'manual' && (
            <div className="cd-create-manual-box">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Input
                  size="small"
                  value={proxyQuery}
                  onChange={(e) => setProxyQuery(e.target.value)}
                  placeholder="搜索代理备注、IP、端口、国家或出口 IP..."
                  allowClear
                />
                <Checkbox
                  checked={onlyAvailableProxy}
                  onChange={(e) => setOnlyAvailableProxy(e.target.checked)}
                  style={{ whiteSpace: 'nowrap', fontSize: 11.5 }}
                >
                  仅看空位
                </Checkbox>
              </div>

              <div className="cd-create-proxy-list">
                {filteredProxies.length === 0 ? (
                  <div style={{ padding: '18px 10px', textAlign: 'center', fontSize: 12, color: 'var(--cd-text-faint)' }}>
                    {proxies.length === 0
                      ? '代理池尚无代理，可先选择「直连·免熔断」或去左侧「代理池」批量导入'
                      : '没有匹配的代理记录'}
                  </div>
                ) : (
                  filteredProxies.map((p) => {
                    const isOffline = !p.enabled || p.status === 'offline'
                    const isFull = p.boundCount >= p.maxBindings
                    const disabled = isOffline || (isFull && !forceOverride)
                    const selected = selectedProxyId === p.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        disabled={disabled}
                        className={`cd-create-proxy-row ${selected ? 'selected' : ''} ${disabled ? 'disabled' : ''}`}
                        onClick={() => {
                          if (!disabled) setSelectedProxyId(p.id)
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span className="cd-mini-tag">{KIND_LABELS[p.type]}</span>
                          <strong style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {p.name}
                          </strong>
                          <span className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                            {p.country} · {p.host}:{p.port}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          {p.latencyMs > 0 && (
                            <span className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>
                              {p.latencyMs}ms
                            </span>
                          )}
                          <span
                            className="cd-mini-tag cd-num"
                            style={
                              isOffline
                                ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                                : isFull
                                  ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)' }
                                  : { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                            }
                          >
                            已绑 {p.boundCount}/{p.maxBindings}
                          </span>
                        </div>
                      </button>
                    )
                  })
                )}
              </div>

              <Checkbox
                checked={forceOverride}
                onChange={(e) => setForceOverride(e.target.checked)}
                style={{ fontSize: 11.5 }}
              >
                允许超额强绑（突破单 IP 默认绑定上限）
              </Checkbox>
            </div>
          )}
        </div>

        {/* 第三区块：默认打开网站与启动偏好 */}
        <div className="cd-create-section">
          <div className="cd-create-section-head">
            <span className="cd-create-label" style={{ fontWeight: 600, color: 'var(--cd-text)' }}>
              启动默认打开网站（留空 = 不打开网站，支持多行）
            </span>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`cd-btn ${!startupUrlsText.trim() ? 'cd-btn-primary' : ''}`}
                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                onClick={() => setStartupUrlsText('')}
              >
                空白页
              </button>
              {quickLinks.map((ql) => {
                const selected = normalizeStartupUrls(startupUrlsText).some(
                  (u) => u.toLowerCase() === ql.url.toLowerCase()
                )
                return (
                  <button
                    key={ql.id}
                    type="button"
                    className={`cd-btn ${selected ? 'cd-btn-primary' : ''}`}
                    style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                    title={`点击${selected ? '移除' : '加入'}：${ql.url}`}
                    onClick={() => togglePresetStartupUrl(ql.url)}
                  >
                    {ql.icon ? `${ql.icon} ` : ''}
                    {ql.label}
                  </button>
                )
              })}
              <button
                type="button"
                className="cd-btn"
                style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                title="自定义增删改快捷操作网页"
                onClick={() => setQuickLinksModalOpen(true)}
              >
                ⚙ 管理快捷网页
              </button>
            </div>
          </div>
          <Input.TextArea
            autoSize={{ minRows: 1, maxRows: 3 }}
            value={startupUrlsText}
            onChange={(e) => setStartupUrlsText(e.target.value)}
            placeholder="留空 = 不自动打开网站（仅空白页）；如需默认打开，每行输入一个网址（如 https://ip.me）"
            style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
          />
        </div>
        <QuickLinksManageModal
          open={quickLinksModalOpen}
          onClose={() => setQuickLinksModalOpen(false)}
        />

        <div className="cd-create-opts" style={{ flexWrap: 'wrap', gap: 10 }}>
          <Checkbox
            checked={manualProxyOnly}
            onChange={(e) => setManualProxyOnly(e.target.checked)}
            style={{ fontSize: 12 }}
          >
            🔒 仅手动指定 IP（不参与一键自动/随机分配）
          </Checkbox>
          <Checkbox
            checked={saveAsDefault}
            onChange={(e) => setSaveAsDefault(e.target.checked)}
            style={{ fontSize: 12 }}
          >
            将本次「内核 / 启动网站 / 代理方式」保存为全局默认
          </Checkbox>
          <Checkbox
            checked={launchAfterCreate}
            onChange={(e) => setLaunchAfterCreate(e.target.checked)}
            style={{ fontSize: 12 }}
          >
            创建后立即启动真内核浏览器
          </Checkbox>
          <Checkbox
            checked={pinned}
            onChange={(e) => setPinned(e.target.checked)}
            style={{ fontSize: 12 }}
          >
            置顶显示
          </Checkbox>
        </div>
      </div>
    </Modal>
  )
}
