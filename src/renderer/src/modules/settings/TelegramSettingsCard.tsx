// 设置页：Telegram 自动通知与群告警配置面板（基于开源 grammY 客户端）
import { useState } from 'react'
import { App as AntdApp, Checkbox, Input, InputNumber, Modal, Select, Switch } from 'antd'
import type {
  TelegramCardDisplayMode,
  TelegramChatTarget,
  TelegramConnectionOverride,
  TelegramDiscoveredChat,
  TelegramProxyMode
} from '../../../../shared/modules'
import { useCloudDockStore } from '../store'

function makeTargetId(): string {
  return `tg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function fmtLogTs(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const KIND_LABELS: Record<string, { text: string; badgeClass: string; style?: React.CSSProperties }> = {
  summary: { text: '汇总', badgeClass: 'cd-badge cd-badge-blue' },
  debt_alert: {
    text: '欠费预警',
    badgeClass: 'cd-badge',
    style: { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
  },
  anomaly_alert: { text: '异常/赠金', badgeClass: 'cd-badge cd-badge-amber' },
  test: { text: '模拟测试', badgeClass: 'cd-badge cd-badge-green' }
}

const CHAT_TYPE_LABELS: Record<string, string> = {
  private: '私聊',
  group: '普通群',
  supergroup: '超级群',
  channel: '频道'
}

export default function TelegramSettingsCard(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const cfg = useCloudDockStore((s) => s.telegramConfig)
  const logs = useCloudDockStore((s) => s.telegramLogs)
  const proxies = useCloudDockStore((s) => s.proxies)
  const updateTelegramConfig = useCloudDockStore((s) => s.updateTelegramConfig)
  const clearTelegramLogs = useCloudDockStore((s) => s.clearTelegramLogs)
  const testTelegramBot = useCloudDockStore((s) => s.testTelegramBot)
  const discoverTelegramChats = useCloudDockStore((s) => s.discoverTelegramChats)
  const sendTelegramTest = useCloudDockStore((s) => s.sendTelegramTest)

  const [tokenDraft, setTokenDraft] = useState('')
  const [proxyUrlDraft, setProxyUrlDraft] = useState(cfg.customProxyUrl)
  const [apiRootDraft, setApiRootDraft] = useState(cfg.apiRoot)

  const syncKey = `${cfg.customProxyUrl}\0${cfg.apiRoot}`
  const [prevSyncKey, setPrevSyncKey] = useState(syncKey)
  if (prevSyncKey !== syncKey) {
    setPrevSyncKey(syncKey)
    setProxyUrlDraft(cfg.customProxyUrl)
    setApiRootDraft(cfg.apiRoot)
  }

  const [savingToken, setSavingToken] = useState(false)
  const [testingBot, setTestingBot] = useState(false)
  const [botStatus, setBotStatus] = useState<{ ok: boolean; text: string } | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [discoverOpen, setDiscoverOpen] = useState(false)
  const [discoveredChats, setDiscoveredChats] = useState<TelegramDiscoveredChat[]>([])
  const [sendingTestId, setSendingTestId] = useState<string | null>(null)

  // 新增 / 编辑推送目标弹窗状态
  const [targetModalOpen, setTargetModalOpen] = useState(false)
  const [editingTargetId, setEditingTargetId] = useState<string | null>(null)
  const [targetName, setTargetName] = useState('')
  const [targetChatId, setTargetChatId] = useState('')
  const [targetThreadId, setTargetThreadId] = useState<number | null>(null)
  const [targetSummary, setTargetSummary] = useState(true)
  const [targetDebt, setTargetDebt] = useState(true)
  const [targetAnomaly, setTargetAnomaly] = useState(true)
  const [targetCardMode, setTargetCardMode] = useState<TelegramCardDisplayMode>('raw')

  const buildDraftOverride = (): TelegramConnectionOverride => ({
    ...(tokenDraft.trim() ? { botToken: tokenDraft.trim() } : {}),
    proxyMode: cfg.proxyMode,
    customProxyUrl: proxyUrlDraft.trim(),
    poolProxyId: cfg.poolProxyId,
    apiRoot: apiRootDraft.trim()
  })

  const handleSaveToken = async (): Promise<void> => {
    const clean = tokenDraft.trim()
    if (!clean) {
      message.warning('请先粘贴从 @BotFather 获取的 Bot Token')
      return
    }
    setSavingToken(true)
    try {
      await updateTelegramConfig({ botToken: clean })
      setTokenDraft('')
      message.success('Telegram Bot Token 已加密保存')
    } finally {
      setSavingToken(false)
    }
  }

  const handleTestBot = async (): Promise<void> => {
    setTestingBot(true)
    setBotStatus(null)
    try {
      const res = await testTelegramBot(buildDraftOverride())
      if (res.ok) {
        const text = `连接成功：@${res.botUsername || res.botFirstName || res.botId}（延迟 ${res.latencyMs ?? 0}ms）`
        setBotStatus({ ok: true, text })
        message.success(text)
        // 若用户刚在输入框填了新 Token 且检测通过，顺便帮其保存
        if (tokenDraft.trim()) {
          await updateTelegramConfig({ botToken: tokenDraft.trim() })
          setTokenDraft('')
        }
      } else {
        const err = res.error || '连接失败'
        setBotStatus({ ok: false, text: err })
        message.error(err)
      }
    } finally {
      setTestingBot(false)
    }
  }

  const handleDiscoverChats = async (): Promise<void> => {
    setDiscovering(true)
    try {
      const res = await discoverTelegramChats(buildDraftOverride())
      if (!res.ok) {
        message.error(res.error || '拉取最近聊天列表失败')
        return
      }
      setDiscoveredChats(res.chats)
      setDiscoverOpen(true)
      if (res.chats.length === 0) {
        message.info('暂未拉取到最近消息：请先在 Telegram 给机器人发 /start 或在群里 @机器人 发一句话再重试')
      }
    } finally {
      setDiscovering(false)
    }
  }

  const handleAddDiscoveredChat = async (chat: TelegramDiscoveredChat): Promise<void> => {
    const exists = cfg.targets.some(
      (t) => t.chatId === chat.chatId && (t.threadId ?? null) === (chat.threadId ?? null)
    )
    if (exists) {
      message.info(`「${chat.title}」已在推送列表中`)
      return
    }
    const nextItem: TelegramChatTarget = {
      id: makeTargetId(),
      name: chat.title.slice(0, 40),
      chatId: chat.chatId,
      threadId: chat.threadId ?? null,
      enabled: true,
      receiveSummary: true,
      receiveDebtAlert: true,
      receiveAnomalyAlert: true,
      cardDisplayMode: 'raw'
    }
    await updateTelegramConfig({ targets: [...cfg.targets, nextItem] })
    message.success(`已添加推送目标「${nextItem.name}」`)
  }

  const openAddTargetModal = (): void => {
    setEditingTargetId(null)
    setTargetName('')
    setTargetChatId('')
    setTargetThreadId(null)
    setTargetSummary(true)
    setTargetDebt(true)
    setTargetAnomaly(true)
    setTargetCardMode('raw')
    setTargetModalOpen(true)
  }

  const openEditTargetModal = (t: TelegramChatTarget): void => {
    setEditingTargetId(t.id)
    setTargetName(t.name)
    setTargetChatId(t.chatId)
    setTargetThreadId(t.threadId ?? null)
    setTargetSummary(t.receiveSummary)
    setTargetDebt(t.receiveDebtAlert)
    setTargetAnomaly(t.receiveAnomalyAlert)
    setTargetCardMode(t.cardDisplayMode)
    setTargetModalOpen(true)
  }

  const handleSaveTargetModal = async (): Promise<void> => {
    const cleanChatId = targetChatId.trim()
    if (!cleanChatId) {
      message.warning('请填写 Telegram Chat ID（如私聊数字 ID 或群组 -100xxxxxxxxxx）')
      return
    }
    const cleanName = targetName.trim() || cleanChatId
    const nextEntry: TelegramChatTarget = {
      id: editingTargetId || makeTargetId(),
      name: cleanName.slice(0, 40),
      chatId: cleanChatId.slice(0, 64),
      threadId: targetThreadId && targetThreadId > 0 ? Math.round(targetThreadId) : null,
      enabled: editingTargetId
        ? (cfg.targets.find((x) => x.id === editingTargetId)?.enabled ?? true)
        : true,
      receiveSummary: targetSummary,
      receiveDebtAlert: targetDebt,
      receiveAnomalyAlert: targetAnomaly,
      cardDisplayMode: targetCardMode
    }
    const nextTargets = editingTargetId
      ? cfg.targets.map((x) => (x.id === editingTargetId ? nextEntry : x))
      : [...cfg.targets, nextEntry]
    await updateTelegramConfig({ targets: nextTargets })
    setTargetModalOpen(false)
    message.success(editingTargetId ? `已更新目标「${nextEntry.name}」` : `已添加目标「${nextEntry.name}」`)
  }

  const handlePatchTarget = async (
    targetId: string,
    patch: Partial<TelegramChatTarget>
  ): Promise<void> => {
    const nextTargets = cfg.targets.map((t) => (t.id === targetId ? { ...t, ...patch } : t))
    await updateTelegramConfig({ targets: nextTargets })
  }

  const handleDeleteTarget = async (targetId: string): Promise<void> => {
    const nextTargets = cfg.targets.filter((t) => t.id !== targetId)
    await updateTelegramConfig({ targets: nextTargets })
    message.success('已移除该 Telegram 推送目标')
  }

  const handleSendTest = async (targetId?: string): Promise<void> => {
    const key = targetId ?? '__all__'
    setSendingTestId(key)
    try {
      const res = await sendTelegramTest({
        targetId,
        kind: 'both',
        override: buildDraftOverride()
      })
      if (res.ok) {
        message.success(`模拟测试消息（汇总 + 欠费预警）已推送成功，共发送 ${res.sentCount} 条`)
      } else {
        message.error(`推送失败：${res.errors?.join('；') || '请检查 Bot Token、网络代理与群权限'}`)
      }
    } finally {
      setSendingTestId(null)
    }
  }

  const enabledProxyOptions = proxies.filter((p) => p.enabled)

  return (
    <div className="cd-card" style={{ marginTop: 16 }}>
      {/* 头部总开关 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexWrap: 'wrap',
          paddingBottom: 12,
          borderBottom: '1px solid var(--cd-border-subtle)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 700, fontSize: 14 }}>✈️ Telegram 自动通知与群告警</span>
          <span className={`cd-badge ${cfg.enabled ? 'cd-badge-green' : ''}`}>
            {cfg.enabled ? '已开启' : '未开启'}
          </span>
          <span className="cd-badge cd-badge-blue">开源 grammY 引擎 · 原样银行卡 · 独立欠费预警</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 12, color: 'var(--cd-text-muted)' }}>
            {cfg.enabled ? '采集完成与欠费时自动推送' : '打开开关即可自动推送'}
          </span>
          <Switch
            checked={cfg.enabled}
            onChange={(checked) => {
              void updateTelegramConfig({ enabled: checked })
              message.success(checked ? '已开启 Telegram 自动通知' : '已暂停 Telegram 自动通知')
            }}
          />
        </div>
      </div>

      {/* 区块 A：机器人凭证与网络代理 */}
      <div className="cd-grid-2" style={{ marginTop: 14 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>
            1. Bot Token（从 @BotFather 获取，本地 safeStorage 加密存盘）
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <Input.Password
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
              onPressEnter={() => void handleSaveToken()}
              placeholder={
                cfg.hasBotToken
                  ? `已保存 (${cfg.botTokenPreview})，留空保持不变或输入新 Token 替换`
                  : '粘贴 Bot Token，例如 7812345678:AAHxxxxxxxxx'
              }
              style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
            />
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 32, padding: '0 12px' }}
              disabled={savingToken || !tokenDraft.trim()}
              onClick={() => void handleSaveToken()}
            >
              保存
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 32 }}
              disabled={testingBot}
              onClick={() => void handleTestBot()}
            >
              {testingBot ? '检测中…' : '检测 Bot'}
            </button>
            {cfg.hasBotToken && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 32, color: 'var(--cd-red)' }}
                onClick={() => {
                  void updateTelegramConfig({ clearBotToken: true })
                  setBotStatus(null)
                  message.info('已清除已保存的 Bot Token')
                }}
              >
                清除
              </button>
            )}
          </div>
          {botStatus && (
            <div
              style={{
                fontSize: 11.5,
                color: botStatus.ok ? 'var(--cd-green)' : 'var(--cd-red)'
              }}
            >
              {botStatus.ok ? '✅ ' : '❌ '}
              {botStatus.text}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>
            2. Telegram 网络连通方式（国内环境可选代理或自建反代）
          </div>
          <Select
            style={{ width: '100%' }}
            value={cfg.proxyMode}
            onChange={(val: TelegramProxyMode) => void updateTelegramConfig({ proxyMode: val })}
            options={[
              { value: 'system', label: '系统直连 / 系统代理（已开 VPN / Clash 推荐）' },
              { value: 'custom_proxy', label: '自定义代理（HTTP / SOCKS5，如 127.0.0.1:7890）' },
              { value: 'pool_proxy', label: '复用软件代理池节点（免额外部署）' },
              { value: 'custom_api_root', label: '自定义反代 API Root（如 Cloudflare Worker）' }
            ]}
          />

          {cfg.proxyMode === 'custom_proxy' && (
            <div style={{ display: 'flex', gap: 6 }}>
              <Input
                value={proxyUrlDraft}
                onChange={(e) => setProxyUrlDraft(e.target.value)}
                onBlur={() => {
                  if (proxyUrlDraft.trim() !== cfg.customProxyUrl) {
                    void updateTelegramConfig({ customProxyUrl: proxyUrlDraft.trim() })
                  }
                }}
                placeholder="http://127.0.0.1:7890 或 socks5://user:pass@host:port"
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
              />
              <button
                type="button"
                className="cd-btn"
                style={{ height: 32 }}
                onClick={() => {
                  void updateTelegramConfig({ customProxyUrl: proxyUrlDraft.trim() })
                  message.success('自定义代理地址已保存')
                }}
              >
                保存
              </button>
            </div>
          )}

          {cfg.proxyMode === 'pool_proxy' && (
            <Select
              style={{ width: '100%' }}
              value={cfg.poolProxyId || 'auto'}
              onChange={(val) => void updateTelegramConfig({ poolProxyId: val })}
              options={[
                { value: 'auto', label: '⚡ 自动挑选当前在线的代理池节点' },
                ...enabledProxyOptions.map((p) => ({
                  value: p.id,
                  label: `${p.status === 'online' ? '🟢' : '🟡'} ${p.name} (${p.country} · ${p.protocol}://${p.host}:${p.port})`
                }))
              ]}
            />
          )}

          {cfg.proxyMode === 'custom_api_root' && (
            <div style={{ display: 'flex', gap: 6 }}>
              <Input
                value={apiRootDraft}
                onChange={(e) => setApiRootDraft(e.target.value)}
                onBlur={() => {
                  if (apiRootDraft.trim() !== cfg.apiRoot) {
                    void updateTelegramConfig({ apiRoot: apiRootDraft.trim() })
                  }
                }}
                placeholder="https://tg-relay.your-domain.workers.dev"
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
              />
              <button
                type="button"
                className="cd-btn"
                style={{ height: 32 }}
                onClick={() => {
                  void updateTelegramConfig({ apiRoot: apiRootDraft.trim() })
                  message.success('自定义 API Root 已保存')
                }}
              >
                保存
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 区块 B：推送目标列表（支持私聊 + 多群聊 + Topic 话题 ID） */}
      <div
        style={{
          marginTop: 16,
          paddingTop: 14,
          borderTop: '1px solid var(--cd-border-subtle)'
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            marginBottom: 10
          }}
        >
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700 }}>
              3. 推送目标（支持私聊 + 多个 Telegram 群聊，共 {cfg.targets.length} 个）
            </div>
            <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
              先把机器人拉入群并在群里发一句话，再点右侧「一键获取最近群 / 私聊 ID」，免手动查负数 Chat ID。
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              style={{ height: 28 }}
              disabled={discovering}
              onClick={() => void handleDiscoverChats()}
            >
              {discovering ? '拉取中…' : '🔍 一键获取最近群 / 私聊 ID'}
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 28 }}
              onClick={openAddTargetModal}
            >
              + 手动添加目标
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 28 }}
              disabled={sendingTestId !== null || cfg.targets.filter((t) => t.enabled).length === 0}
              onClick={() => void handleSendTest()}
            >
              {sendingTestId === '__all__' ? '发送中…' : '📨 发模拟测试（汇总+欠费）'}
            </button>
          </div>
        </div>

        {cfg.targets.length === 0 ? (
          <div
            style={{
              padding: '16px 12px',
              borderRadius: 8,
              border: '1px dashed var(--cd-border)',
              textAlign: 'center',
              fontSize: 12,
              color: 'var(--cd-text-faint)'
            }}
          >
            尚未添加任何推送目标。点击上方「🔍 一键获取最近群 / 私聊 ID」或「+ 手动添加目标」即可配置私聊或群通知。
          </div>
        ) : (
          <div className="cd-table-wrap" style={{ border: '1px solid var(--cd-border)', borderRadius: 8 }}>
            <table className="cd-table">
              <thead>
                <tr>
                  <th style={{ width: 52 }}>启用</th>
                  <th>备注名称 / Chat ID</th>
                  <th>订阅消息类型</th>
                  <th>银行卡展示</th>
                  <th style={{ width: 155 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {cfg.targets.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <Switch
                        size="small"
                        checked={t.enabled}
                        onChange={(checked) => void handlePatchTarget(t.id, { enabled: checked })}
                      />
                    </td>
                    <td>
                      <div style={{ fontWeight: 600, fontSize: 12 }}>{t.name}</div>
                      <div className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                        ID: {t.chatId}
                        {t.threadId ? ` · Topic #${t.threadId}` : ''}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                        <Checkbox
                          checked={t.receiveSummary}
                          onChange={(e) =>
                            void handlePatchTarget(t.id, { receiveSummary: e.target.checked })
                          }
                        >
                          <span style={{ fontSize: 11.5 }}>采集汇总</span>
                        </Checkbox>
                        <Checkbox
                          checked={t.receiveDebtAlert}
                          onChange={(e) =>
                            void handlePatchTarget(t.id, { receiveDebtAlert: e.target.checked })
                          }
                        >
                          <span style={{ fontSize: 11.5 }}>欠费预警</span>
                        </Checkbox>
                        <Checkbox
                          checked={t.receiveAnomalyAlert}
                          onChange={(e) =>
                            void handlePatchTarget(t.id, { receiveAnomalyAlert: e.target.checked })
                          }
                        >
                          <span style={{ fontSize: 11.5 }}>异常/赠金</span>
                        </Checkbox>
                      </div>
                    </td>
                    <td>
                      <Select
                        size="small"
                        style={{ width: 140 }}
                        value={t.cardDisplayMode}
                        onChange={(val: TelegramCardDisplayMode) =>
                          void handlePatchTarget(t.id, { cardDisplayMode: val })
                        }
                        options={[
                          { value: 'raw', label: '原样显示(不脱敏)' },
                          { value: 'last4', label: '仅显示后 4 位' }
                        ]}
                      />
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <button
                          type="button"
                          className="cd-btn cd-btn-soft"
                          style={{ height: 24, fontSize: 11, padding: '0 7px' }}
                          disabled={sendingTestId !== null}
                          onClick={() => void handleSendTest(t.id)}
                        >
                          {sendingTestId === t.id ? '发送中' : '测试'}
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, fontSize: 11, padding: '0 7px' }}
                          onClick={() => openEditTargetModal(t)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 24, fontSize: 11, padding: '0 7px', color: 'var(--cd-red)' }}
                          onClick={() => void handleDeleteTarget(t.id)}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 区块 C：双平台独立欠费阈值 + 触发时机 */}
      <div
        className="cd-grid-2"
        style={{
          marginTop: 16,
          paddingTop: 14,
          borderTop: '1px solid var(--cd-border-subtle)'
        }}
      >
        {/* 左列：双平台独立欠费阈值与防刷屏 */}
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
            4. 双平台独立欠费特别预警（按折算 USD 判定）
          </div>
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 7,
              background: 'var(--cd-brand-soft)',
              fontSize: 11.5,
              color: 'var(--cd-text-sec)',
              marginBottom: 10
            }}
          >
            自动消除 GCP（负=余/正=欠）与 AI Studio（正=余/负=欠）的正负号歧义：通知里<strong>只发直观的「余 / 🔴欠费」原币与美元折算</strong>，绝不发原始页面显示；同步写明账号邮箱与银行卡（原样不脱敏）。
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>谷歌云 (GCP/VT) 欠费特别预警</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                阈值设为 0 表示只要出现任意欠费 (&gt; $0) 立刻单发红色预警
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <InputNumber
                size="small"
                min={0}
                max={100000}
                step={1}
                prefix="$"
                style={{ width: 96 }}
                disabled={!cfg.gcpDebtAlertEnabled}
                value={cfg.gcpDebtThresholdUsd}
                onChange={(v) =>
                  void updateTelegramConfig({ gcpDebtThresholdUsd: typeof v === 'number' ? v : 0 })
                }
              />
              <Switch
                checked={cfg.gcpDebtAlertEnabled}
                onChange={(checked) => void updateTelegramConfig({ gcpDebtAlertEnabled: checked })}
              />
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>AI Studio (AS) 欠费特别预警</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                与 GCP 独立计数，阈值设为 0 表示只要欠费 (&gt; $0) 立刻告警
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <InputNumber
                size="small"
                min={0}
                max={100000}
                step={1}
                prefix="$"
                style={{ width: 96 }}
                disabled={!cfg.aisDebtAlertEnabled}
                value={cfg.aisDebtThresholdUsd}
                onChange={(v) =>
                  void updateTelegramConfig({ aisDebtThresholdUsd: typeof v === 'number' ? v : 0 })
                }
              />
              <Switch
                checked={cfg.aisDebtAlertEnabled}
                onChange={(checked) => void updateTelegramConfig({ aisDebtAlertEnabled: checked })}
              />
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>同账号欠费防刷屏冷却</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                冷却期内不重复发同一欠费；但欠费金额扩大时会立刻打破冷却报警
              </div>
            </div>
            <Select
              size="small"
              style={{ width: 150 }}
              value={cfg.alertCooldownMinutes}
              onChange={(val) => void updateTelegramConfig({ alertCooldownMinutes: val })}
              options={[
                { value: 0, label: '0 分钟（每次都报）' },
                { value: 30, label: '30 分钟' },
                { value: 60, label: '1 小时（推荐）' },
                { value: 180, label: '3 小时' },
                { value: 360, label: '6 小时' },
                { value: 1440, label: '24 小时' }
              ]}
            />
          </div>
        </div>

        {/* 右列：推送触发时机与附加提醒 */}
        <div>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
            5. 推送触发时机与异常 / 赠金提醒
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>定时采集完成后自动推送</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                后台定时巡检跑完自动推送汇总 + 命中欠费预警
              </div>
            </div>
            <Switch
              checked={cfg.notifyOnScheduledRun}
              onChange={(checked) => void updateTelegramConfig({ notifyOnScheduledRun: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>手动「一键采集全部」完成后推送</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                在财务大盘或定时采手动跑完批量采集后推送汇总与预警
              </div>
            </div>
            <Switch
              checked={cfg.notifyOnManualBatchRun}
              onChange={(checked) => void updateTelegramConfig({ notifyOnManualBatchRun: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>单号「读账单」触发欠费预警</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                单号手动读账单仅在超阈值欠费时发预警，不推全量汇总防刷屏
              </div>
            </div>
            <Switch
              checked={cfg.notifyDebtOnSingleRead}
              onChange={(checked) => void updateTelegramConfig({ notifyDebtOnSingleRead: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>汇总报表附带免费赠金余量</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                有赠金的账号同时展示如「赠 RM206(269天)」
              </div>
            </div>
            <Switch
              checked={cfg.includeTrialCredits}
              onChange={(checked) => void updateTelegramConfig({ includeTrialCredits: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>异常状态提醒（掉登录 / 停用 / 代理离线）</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                本轮采集出现需人工干预的异常账号时单发提醒
              </div>
            </div>
            <Switch
              checked={cfg.anomalyAlertEnabled}
              onChange={(checked) => void updateTelegramConfig({ anomalyAlertEnabled: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>赠金低额 / 临期提醒</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                低于指定美元或剩余天数不足时附带提醒
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <InputNumber
                size="small"
                min={0}
                max={10000}
                prefix="$"
                style={{ width: 72 }}
                disabled={!cfg.trialAlertEnabled}
                value={cfg.trialAlertMinUsd}
                onChange={(v) =>
                  void updateTelegramConfig({ trialAlertMinUsd: typeof v === 'number' ? v : 30 })
                }
              />
              <InputNumber
                size="small"
                min={0}
                max={365}
                suffix="天"
                style={{ width: 72 }}
                disabled={!cfg.trialAlertEnabled}
                value={cfg.trialAlertMaxDays}
                onChange={(v) =>
                  void updateTelegramConfig({ trialAlertMaxDays: typeof v === 'number' ? v : 7 })
                }
              />
              <Switch
                checked={cfg.trialAlertEnabled}
                onChange={(checked) => void updateTelegramConfig({ trialAlertEnabled: checked })}
              />
            </div>
          </div>
        </div>
      </div>

      {/* 区块 D：最近推送日志 */}
      <div
        style={{
          marginTop: 16,
          paddingTop: 12,
          borderTop: '1px solid var(--cd-border-subtle)'
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 8
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 700 }}>
            最近推送记录（共 {logs.length} 条）
          </span>
          {logs.length > 0 && (
            <button
              type="button"
              className="cd-btn"
              style={{ height: 24, fontSize: 11 }}
              onClick={() => {
                void clearTelegramLogs()
                message.success('已清空 Telegram 推送记录')
              }}
            >
              清空记录
            </button>
          )}
        </div>
        {logs.length === 0 ? (
          <div style={{ fontSize: 11.5, color: 'var(--cd-text-faint)' }}>
            暂无推送记录；配置好 Bot 与目标后可点击上方「发模拟测试」验证送达效果。
          </div>
        ) : (
          <div
            style={{
              maxHeight: 190,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 5
            }}
          >
            {logs.slice(0, 20).map((entry) => {
              const kindMeta = KIND_LABELS[entry.kind] ?? { text: entry.kind, badgeClass: 'cd-badge' }
              return (
                <div
                  key={entry.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 9px',
                    borderRadius: 6,
                    background: 'var(--cd-bg-subtle)',
                    fontSize: 11.5
                  }}
                >
                  <span className="cd-mono" style={{ color: 'var(--cd-text-faint)', flexShrink: 0 }}>
                    {fmtLogTs(entry.ts)}
                  </span>
                  <span className={kindMeta.badgeClass} style={{ ...kindMeta.style, flexShrink: 0 }}>
                    {kindMeta.text}
                  </span>
                  <span
                    className={`cd-badge ${entry.ok ? 'cd-badge-green' : ''}`}
                    style={
                      entry.ok
                        ? { flexShrink: 0 }
                        : { background: 'var(--cd-red-soft)', color: 'var(--cd-red)', flexShrink: 0 }
                    }
                  >
                    {entry.ok ? `成功(${entry.chunkCount}段)` : '失败'}
                  </span>
                  <span style={{ fontWeight: 600, flexShrink: 0 }}>{entry.targetName}</span>
                  <span
                    style={{
                      color: entry.ok ? 'var(--cd-text-muted)' : 'var(--cd-red)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      flex: 1
                    }}
                    title={entry.error || entry.preview}
                  >
                    {entry.error || entry.preview}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 手动添加 / 编辑推送目标弹窗 */}
      <Modal
        open={targetModalOpen}
        title={editingTargetId ? '编辑 Telegram 推送目标' : '添加 Telegram 推送目标'}
        onOk={() => void handleSaveTargetModal()}
        onCancel={() => setTargetModalOpen(false)}
        okText="保存目标"
        cancelText="取消"
        width={480}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>目标备注名称</div>
            <Input
              maxLength={40}
              value={targetName}
              onChange={(e) => setTargetName(e.target.value)}
              placeholder="例如：财务告警群 / 老板私聊 / 值班小群"
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                Telegram Chat ID（必填）
              </div>
              <Input
                maxLength={64}
                className="cd-mono"
                value={targetChatId}
                onChange={(e) => setTargetChatId(e.target.value)}
                placeholder="私聊正数 / 超级群 -100xxxxxxxxxx"
              />
            </div>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                话题 Topic ID（可选）
              </div>
              <InputNumber
                min={1}
                style={{ width: '100%' }}
                value={targetThreadId}
                onChange={(v) => setTargetThreadId(typeof v === 'number' ? v : null)}
                placeholder="留空发主群"
              />
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>接收消息类型</div>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              <Checkbox checked={targetSummary} onChange={(e) => setTargetSummary(e.target.checked)}>
                采集完成汇总
              </Checkbox>
              <Checkbox checked={targetDebt} onChange={(e) => setTargetDebt(e.target.checked)}>
                欠费特别预警
              </Checkbox>
              <Checkbox checked={targetAnomaly} onChange={(e) => setTargetAnomaly(e.target.checked)}>
                异常 / 赠金提醒
              </Checkbox>
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              银行卡显示模式（默认原样不脱敏）
            </div>
            <Select
              style={{ width: '100%' }}
              value={targetCardMode}
              onChange={setTargetCardMode}
              options={[
                { value: 'raw', label: '原样发送不脱敏（推荐 · 填全卡号发全卡号，填尾号发尾号）' },
                { value: 'last4', label: '仅展示后 4 位（适合外发多人大群）' }
              ]}
            />
          </div>
        </div>
      </Modal>

      {/* 一键发现最近群 / 私聊 ID 弹窗 */}
      <Modal
        open={discoverOpen}
        title="最近与机器人互动过的私聊 / 群聊"
        onCancel={() => setDiscoverOpen(false)}
        footer={null}
        width={560}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-muted)' }}>
            如果目标群不在下方列表：请先把机器人拉进群，在群里发一条消息（例如 <code>/start</code> 或任意文字），再点一次「刷新列表」。
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              disabled={discovering}
              onClick={() => void handleDiscoverChats()}
            >
              {discovering ? '刷新中…' : '🔄 刷新列表'}
            </button>
          </div>
          {discoveredChats.length === 0 ? (
            <div style={{ padding: '20px 10px', textAlign: 'center', color: 'var(--cd-text-faint)' }}>
              暂未收到任何聊天记录，请先在 Telegram 中给机器人或目标群发一条消息。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
              {discoveredChats.map((c) => {
                const alreadyAdded = cfg.targets.some(
                  (t) => t.chatId === c.chatId && (t.threadId ?? null) === (c.threadId ?? null)
                )
                return (
                  <div
                    key={`${c.chatId}:${c.threadId ?? ''}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      padding: '8px 10px',
                      borderRadius: 8,
                      border: '1px solid var(--cd-border)'
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="cd-badge cd-badge-blue">
                          {CHAT_TYPE_LABELS[c.type] || c.type}
                        </span>
                        <strong style={{ fontSize: 12.5 }}>{c.title}</strong>
                      </div>
                      <div className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-text-muted)', marginTop: 2 }}>
                        Chat ID: {c.chatId}
                        {c.threadId ? ` · Topic #${c.threadId}` : ''}
                        {c.lastMessageText ? ` · 「${c.lastMessageText}」` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`cd-btn ${alreadyAdded ? '' : 'cd-btn-primary'}`}
                      disabled={alreadyAdded}
                      onClick={() => void handleAddDiscoveredChat(c)}
                    >
                      {alreadyAdded ? '已添加' : '+ 添加目标'}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
