// Phase 5 全自动定时账单采集调度中心：调度周期、并发与随机错峰间隔、省流量拦截、遇验证自动停手、实时队列进度、异常跳转与 Webhook 测试
import { useEffect, useMemo, useState } from 'react'
import { App as AntdApp, Input, InputNumber, Select, Slider, Switch } from 'antd'
import { WORKSPACE_VIEW_UNGROUPED } from '../../../../shared/sessions'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'
import PaginationBar from '../components/PaginationBar'
import PageHeaderInfoButton from '../components/PageHeaderInfoButton'

function fmtLogTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtCountdown(targetTs: number | null, nowMs: number): string {
  if (!targetTs) return ''
  const diffSec = Math.max(0, Math.round((targetTs - nowMs) / 1000))
  if (diffSec < 60) return `不足 1 分钟（${diffSec} 秒后）`
  const h = Math.floor(diffSec / 3600)
  const m = Math.floor((diffSec % 3600) / 60)
  return h > 0 ? `${h} 小时 ${m} 分钟后` : `${m} 分钟后`
}

export default function SchedulerView(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const workspaces = useSessionsStore((s) => s.workspaces)
  const sessions = useSessionsStore((s) => s.sessions)
  const selectSession = useSessionsStore((s) => s.selectSession)

  const config = useCloudDockStore((s) => s.collectorConfig)
  const runState = useCloudDockStore((s) => s.collectorState)
  const telegramConfig = useCloudDockStore((s) => s.telegramConfig)
  const updateCollectorConfig = useCloudDockStore((s) => s.updateCollectorConfig)
  const startCollectorNow = useCloudDockStore((s) => s.startCollectorNow)
  const stopCollector = useCloudDockStore((s) => s.stopCollector)
  const clearCollectorLogs = useCloudDockStore((s) => s.clearCollectorLogs)
  const testCollectorWebhook = useCloudDockStore((s) => s.testCollectorWebhook)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)

  const [webhookDraft, setWebhookDraft] = useState(config.webhookUrl)
  const [testingHook, setTestingHook] = useState(false)
  const [flaggedFilter, setFlaggedFilter] = useState<string>('all')
  const [flaggedPage, setFlaggedPage] = useState(1)
  const [flaggedPageSize, setFlaggedPageSize] = useState(20)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const validWorkspaceIdSet = useMemo(
    () => new Set([WORKSPACE_VIEW_UNGROUPED, ...workspaces.map((w) => w.id)]),
    [workspaces]
  )
  const selectedWorkspaceIds = useMemo(
    () => (config.targetWorkspaceIds ?? []).filter((id) => validWorkspaceIdSet.has(id)),
    [config.targetWorkspaceIds, validWorkspaceIdSet]
  )
  const staleWorkspaceCount =
    (config.targetWorkspaceIds ?? []).length - selectedWorkspaceIds.length

  const workspaceOptions = useMemo(() => {
    const countMap = new Map<string, number>()
    let ungroupedCount = 0
    for (const s of sessions) {
      if (s.workspaceId === null) ungroupedCount += 1
      else countMap.set(s.workspaceId, (countMap.get(s.workspaceId) ?? 0) + 1)
    }
    return [
      ...workspaces.map((w) => ({
        value: w.id,
        label: `分组：${w.name} (${countMap.get(w.id) ?? 0})`
      })),
      { value: WORKSPACE_VIEW_UNGROUPED, label: `未分组账号 (${ungroupedCount})` }
    ]
  }, [workspaces, sessions])

  const matchedSessionCount = useMemo(() => {
    const rawTargets = config.targetWorkspaceIds ?? []
    if (rawTargets.length === 0) return sessions.length
    const set = new Set(rawTargets)
    return sessions.filter((s) =>
      s.workspaceId === null ? set.has(WORKSPACE_VIEW_UNGROUPED) : set.has(s.workspaceId)
    ).length
  }, [sessions, config.targetWorkspaceIds])

  const skippedSessionCount = Math.max(0, sessions.length - matchedSessionCount)
  const hasScopedGroups = (config.targetWorkspaceIds ?? []).length > 0

  useEffect(() => {
    if (!config.enabled || !runState.nextScheduledAt) return
    const initTimer = setTimeout(() => setNowTick(Date.now()), 0)
    const timer = setInterval(() => setNowTick(Date.now()), 10_000)
    return () => {
      clearTimeout(initTimer)
      clearInterval(timer)
    }
  }, [config.enabled, runState.nextScheduledAt])

  const filteredFlagged = useMemo(() => {
    if (flaggedFilter === 'all') return runState.flaggedAccounts
    return runState.flaggedAccounts.filter((item) => item.reason === flaggedFilter)
  }, [runState.flaggedAccounts, flaggedFilter])

  const flaggedTotalPages = Math.max(1, Math.ceil(filteredFlagged.length / flaggedPageSize))
  const safeFlaggedPage = Math.min(flaggedPage, flaggedTotalPages)

  const flaggedResetKey = `${flaggedFilter}\0${flaggedPageSize}`
  const [prevFlaggedKey, setPrevFlaggedKey] = useState(flaggedResetKey)
  if (prevFlaggedKey !== flaggedResetKey) {
    setPrevFlaggedKey(flaggedResetKey)
    setFlaggedPage(1)
  }

  const pagedFlagged = useMemo(() => {
    const start = (safeFlaggedPage - 1) * flaggedPageSize
    return filteredFlagged.slice(start, start + flaggedPageSize)
  }, [filteredFlagged, safeFlaggedPage, flaggedPageSize])

  const [prevWebhookUrl, setPrevWebhookUrl] = useState(config.webhookUrl)
  if (prevWebhookUrl !== config.webhookUrl) {
    setPrevWebhookUrl(config.webhookUrl)
    setWebhookDraft(config.webhookUrl)
  }

  const pct =
    runState.totalCount > 0
      ? Math.min(100, Math.round((runState.processedCount / runState.totalCount) * 100))
      : 0

  const handleWorkspaceScopeChange = async (vals: string[]): Promise<void> => {
    const clean = [...new Set(vals.filter((id) => validWorkspaceIdSet.has(id)))]
    await updateCollectorConfig({ targetWorkspaceIds: clean })
    if (clean.length === 0) {
      message.info(`采集范围已切回「全量账号（${sessions.length} 个）」`)
    } else {
      const idSet = new Set(clean)
      const hit = sessions.filter((s) =>
        s.workspaceId === null ? idSet.has(WORKSPACE_VIEW_UNGROUPED) : idSet.has(s.workspaceId)
      ).length
      message.success(
        `已锁定仅采集所选 ${clean.length} 个分组（共 ${hit}/${sessions.length} 个账号，定时与手动均生效）`
      )
    }
  }

  const handleStart = async (): Promise<void> => {
    if (sessions.length === 0) {
      message.warning('当前还没有谷歌账号窗口，请先在工作台导入或创建账号')
      return
    }
    if (matchedSessionCount === 0) {
      message.warning('当前选定的分组下没有账号窗口，请调整采集目标分组后再试')
      return
    }
    await startCollectorNow()
  }

  const handleTestWebhook = async (): Promise<void> => {
    const url = webhookDraft.trim()
    if (!url) {
      message.warning('请先填写 Webhook 地址（飞书 / 钉钉 / Telegram 机器人地址）')
      return
    }
    setTestingHook(true)
    try {
      await updateCollectorConfig({ webhookUrl: url })
      const res = await testCollectorWebhook(url)
      if (res.ok) {
        message.success(`Webhook 测试推送成功（HTTP ${res.statusCode}）`)
      } else {
        message.error(`Webhook 测试失败：${res.error || '请检查地址或网络'}`)
      }
    } finally {
      setTestingHook(false)
    }
  }

  return (
    <div className="cd-page">
      <div className="cd-page-head">
        <h2>
          <span>自动定时账单采集调度中心</span>
          <span className={`cd-badge ${runState.running ? 'cd-badge-green' : 'cd-badge-blue'}`}>
            {runState.running ? '● 队列运行中' : config.enabled ? '● 定时守护开启' : '待机就绪'}
          </span>
          <PageHeaderInfoButton
            title="定时采集调度说明"
            description="复用已登录谷歌账号 Cookie 与绑定代理桥，后台低并发错峰轮询采集谷歌云（GCP/VT）与 AI Studio 双平台账单"
          />
        </h2>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Select
            mode="multiple"
            allowClear
            maxTagCount={1}
            style={{ minWidth: 210, maxWidth: 320 }}
            value={selectedWorkspaceIds}
            disabled={runState.running}
            placeholder={`全量账号 (${sessions.length}) · 点此筛选分组`}
            onChange={(vals) => void handleWorkspaceScopeChange(vals)}
            options={workspaceOptions}
          />
          {runState.running ? (
            <button
              type="button"
              className="cd-btn"
              style={{
                height: 32,
                padding: '0 14px',
                background: 'var(--cd-red-soft)',
                borderColor: 'var(--cd-red)',
                color: 'var(--cd-red)'
              }}
              onClick={() => void stopCollector()}
            >
              ⏹ 立即中止队列
            </button>
          ) : (
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 32, padding: '0 14px' }}
              disabled={matchedSessionCount === 0}
              onClick={() => void handleStart()}
            >
              ▶ 立即采集（{matchedSessionCount} 个）
            </button>
          )}
        </div>
      </div>

      <div className="cd-scheduler-grid">
        {/* 左侧策略配置 */}
        <div className="cd-card">
          <div style={{ fontWeight: 700, marginBottom: 10 }}>调度周期与风控保护参数</div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>开启后台自动定时轮询</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                {config.enabled && runState.nextScheduledAt
                  ? `下次自动执行：${new Date(runState.nextScheduledAt).toLocaleString()}（还剩 ${fmtCountdown(runState.nextScheduledAt, nowTick)} · 支持重启与休眠唤醒精准续跑）`
                  : '关闭时仅支持点击右上角手动触发'}
              </div>
            </div>
            <Switch
              checked={config.enabled}
              onChange={(checked) => void updateCollectorConfig({ enabled: checked })}
            />
          </div>

          <div style={{ marginTop: 12, marginBottom: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>自动定时采集周期</div>
            <Select
              style={{ width: '100%' }}
              value={config.intervalMinutes}
              onChange={(val) => void updateCollectorConfig({ intervalMinutes: val })}
              options={[
                { value: 5, label: '每 5 分钟轮询一次（高频监控 · 建议开极速 1 页模式）' },
                { value: 10, label: '每 10 分钟轮询一次（高频监控）' },
                { value: 15, label: '每 15 分钟轮询一次' },
                { value: 30, label: '每 30 分钟轮询一次' },
                { value: 60, label: '每 1 小时轮询一次' },
                { value: 120, label: '每 2 小时轮询一次' },
                { value: 240, label: '每 4 小时轮询一次（稳健推荐）' },
                { value: 360, label: '每 6 小时轮询一次' },
                { value: 720, label: '每 12 小时轮询一次' },
                { value: 1440, label: '每 24 小时轮询一次' }
              ]}
            />
            {config.intervalMinutes < 15 && (
              <div style={{ fontSize: 11, color: 'var(--cd-amber)', marginTop: 4 }}>
                ⚠ 高频采集提示：建议保持下方「极速 1 页仅采余额模式」开启，减少对支付页的重复跳转。
              </div>
            )}
          </div>

          <div style={{ marginTop: 12, marginBottom: 12 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                marginBottom: 6
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 600 }}>
                采集目标分组（支持多选 · 定时与手动共用）
              </span>
              <span
                className={`cd-badge ${hasScopedGroups ? 'cd-badge-green' : 'cd-badge-blue'} cd-num`}
              >
                {hasScopedGroups
                  ? `仅采 ${matchedSessionCount}/${sessions.length} 号`
                  : `全量 ${sessions.length} 号`}
              </span>
            </div>
            <Select
              mode="multiple"
              allowClear
              maxTagCount="responsive"
              style={{ width: '100%' }}
              value={selectedWorkspaceIds}
              disabled={runState.running}
              placeholder={`留空 = 全量采集 (${sessions.length} 个)；选中分组后仅采集所选分组`}
              onChange={(vals) => void handleWorkspaceScopeChange(vals)}
              options={workspaceOptions}
            />
            <div
              style={{
                fontSize: 11,
                color: hasScopedGroups ? 'var(--cd-green)' : 'var(--cd-text-muted)',
                marginTop: 5
              }}
            >
              {hasScopedGroups
                ? `已锁定仅采集所选分组的 ${matchedSessionCount} 个账号，自动跳过其余 ${skippedSessionCount} 个账号（定时轮询与 Telegram 汇总均只针对这 ${matchedSessionCount} 个账号）。`
                : '当前未限制分组，定时与手动将采集全部账号；若只想采部分号（如 100 号里只采 10 号），把它们放进一个分组并在上方选中即可。'}
            </div>
            {staleWorkspaceCount > 0 && (
              <div style={{ fontSize: 11, color: 'var(--cd-amber)', marginTop: 4 }}>
                ⚠ 检测到 {staleWorkspaceCount} 个已删除的旧分组配置，请点上方下拉框重新确认或清空。
              </div>
            )}
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>极速 1 页仅采余额模式（推荐高频使用）</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                自动缓存 18 位结算账号 ID，每轮仅打开 /payment 1 页同步读取 GCP + 内嵌 AI Studio 余额，跳过赠金与 AI Studio 消费页（减少约 70% 页面跳转；需刷新赠金可点大盘单行「读账单」）
              </div>
            </div>
            <Switch
              checked={Boolean(config.fastPaymentOnly)}
              onChange={(checked) => void updateCollectorConfig({ fastPaymentOnly: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>采集谷歌云 (GCP / VT 多币种账单 + 赠金)</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                自动识别马币 RM / 美元等 24 币种；原值负数转余额、正数转欠款
              </div>
            </div>
            <Switch
              checked={config.collectGcpVt}
              onChange={(checked) => void updateCollectorConfig({ collectGcpVt: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>采集 Google AI Studio 消费余额</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                原始正数自动转为余额，原始负数转为欠款
              </div>
            </div>
            <Switch
              checked={config.collectAiStudio}
              onChange={(checked) => void updateCollectorConfig({ collectAiStudio: checked })}
            />
          </div>

          <div style={{ marginTop: 12 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: 12,
                fontWeight: 600
              }}
            >
              <span>后台最大并发采集窗口数</span>
              <span className="cd-badge cd-badge-blue cd-num">{config.concurrency} 并发</span>
            </div>
            <Slider
              min={1}
              max={5}
              value={config.concurrency}
              onChange={(val) => void updateCollectorConfig({ concurrency: val })}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 }}>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>最小错峰间隔 (秒)</div>
              <InputNumber
                min={0}
                max={300}
                style={{ width: '100%' }}
                value={config.jitterMinSec}
                onChange={(v) => void updateCollectorConfig({ jitterMinSec: v ?? 15 })}
              />
            </div>
            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>最大错峰间隔 (秒)</div>
              <InputNumber
                min={config.jitterMinSec}
                max={600}
                style={{ width: '100%' }}
                value={config.jitterMaxSec}
                onChange={(v) => void updateCollectorConfig({ jitterMaxSec: v ?? 45 })}
              />
            </div>
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>后台省流量拦截（自动豁免 payments.google.com）</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                仅屏蔽非支付页的静态图片/字体/埋点，支付 iframe 完整加载避免触发风控异常特征
              </div>
            </div>
            <Switch
              checked={config.saveBandwidth}
              onChange={(checked) => void updateCollectorConfig({ saveBandwidth: checked })}
            />
          </div>

          <div className="cd-setting-row">
            <div>
              <div style={{ fontWeight: 600 }}>遇掉登录 / 安全验证自动停手</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                立即标黄并跳过剩余平台，绝不反复重试触碰风控
              </div>
            </div>
            <Switch
              checked={config.stopOnAuthChallenge}
              onChange={(checked) => void updateCollectorConfig({ stopOnAuthChallenge: checked })}
            />
          </div>

          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              低余额预警阈值（按汇率折算美元 USD，0 = 关闭）
            </div>
            <InputNumber
              min={0}
              max={10000}
              style={{ width: 160 }}
              value={config.lowBalanceAlertThreshold}
              onChange={(v) => void updateCollectorConfig({ lowBalanceAlertThreshold: v ?? 20 })}
            />
          </div>

          <div className="cd-setting-row" style={{ marginTop: 10 }}>
            <div>
              <div style={{ fontWeight: 600 }}>✈️ Telegram 自动汇总与独立欠费预警</div>
              <div style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                {telegramConfig.enabled
                  ? `已启用 · ${telegramConfig.targets.filter((t) => t.enabled).length} 个目标 · GCP 欠费 ≥ $${telegramConfig.gcpDebtThresholdUsd} / AS 欠费 ≥ $${telegramConfig.aisDebtThresholdUsd}`
                  : '支持私聊/群推送采集汇总（含银行卡原样通知）与 GCP/AI Studio 独立欠费预警'}
              </div>
            </div>
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              onClick={() => setActiveView('settings')}
            >
              前往设置配置
            </button>
          </div>

          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
              其他 Webhook 告警（飞书 / 钉钉 / 自定义）
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <Input
                value={webhookDraft}
                onChange={(e) => setWebhookDraft(e.target.value)}
                onBlur={() => {
                  if (webhookDraft.trim() !== config.webhookUrl) {
                    void updateCollectorConfig({ webhookUrl: webhookDraft.trim() })
                  }
                }}
                placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
              />
              <button
                type="button"
                className="cd-btn"
                style={{ height: 32 }}
                disabled={testingHook}
                onClick={() => void handleTestWebhook()}
              >
                {testingHook ? '发送中...' : '测试推送'}
              </button>
            </div>
          </div>
        </div>

        {/* 右侧实时进度、异常停手列表与终端日志 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
          <div className="cd-card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 8
              }}
            >
              <strong>本轮采集队列进度</strong>
              <span className="cd-mono" style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
                {runState.running && runState.activeAccountNames.length > 0
                  ? `正在采集：${runState.activeAccountNames.join('、')}`
                  : runState.finishedAt
                    ? `上次结束：${new Date(runState.finishedAt).toLocaleTimeString()}`
                    : '尚未启动本轮采集'}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
              <div className="cd-kpi-val cd-num">
                {runState.processedCount} / {runState.totalCount}
              </div>
              <span className="cd-mono" style={{ fontSize: 13, fontWeight: 700, color: 'var(--cd-brand)' }}>
                {pct}%
              </span>
            </div>

            <div
              style={{
                height: 8,
                borderRadius: 999,
                background: 'var(--cd-bg-hover)',
                overflow: 'hidden',
                marginTop: 10
              }}
            >
              <div
                style={{
                  width: `${pct}%`,
                  height: '100%',
                  background: 'linear-gradient(90deg, #1a73e8, #6366f1)',
                  transition: 'width 0.25s ease'
                }}
              />
            </div>

            <div
              style={{
                display: 'flex',
                gap: 16,
                marginTop: 12,
                fontSize: 12,
                color: 'var(--cd-text-sec)',
                flexWrap: 'wrap'
              }}
            >
              <span>
                ✅ 成功：<strong className="cd-num">{runState.okCount}</strong>
              </span>
              <span>
                🟡 停手待人工：<strong className="cd-num">{runState.needLoginCount}</strong>
              </span>
              <span>
                🔴 代理离线跳过：<strong className="cd-num">{runState.skippedProxyCount}</strong>
              </span>
              <span>
                ⚠ 未读到/异常：<strong className="cd-num">{runState.failedCount}</strong>
              </span>
            </div>
          </div>

          {runState.flaggedAccounts.length > 0 && (
            <div className="cd-table-card">
              <div className="cd-table-toolbar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 12.5 }}>
                    异常 / 自动停手账号（{filteredFlagged.length}
                    {flaggedFilter !== 'all' ? ` / ${runState.flaggedAccounts.length}` : ''}）
                  </strong>
                  <select
                    className="cd-select"
                    style={{ width: 130, height: 24, fontSize: 11 }}
                    value={flaggedFilter}
                    onChange={(e) => setFlaggedFilter(e.target.value)}
                  >
                    <option value="all">全部异常类型</option>
                    <option value="need_login">掉登录停手</option>
                    <option value="proxy_offline">代理离线熔断</option>
                    <option value="suspended">结算账户停用</option>
                    <option value="error">未识别金额</option>
                  </select>
                </div>
                <span style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                  点击右侧按钮直接打开该账号窗口人工处理
                </span>
              </div>
              <div className="cd-table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
                <table className="cd-table">
                  <thead>
                    <tr>
                      <th>窗口名称</th>
                      <th>异常类型</th>
                      <th>详情</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedFlagged.length === 0 ? (
                      <tr>
                        <td colSpan={4} style={{ textAlign: 'center', padding: 18, color: 'var(--cd-text-faint)' }}>
                          该分类下暂无异常账号
                        </td>
                      </tr>
                    ) : (
                      pagedFlagged.map((item) => (
                        <tr key={item.sessionId}>
                          <td style={{ fontWeight: 600 }}>{item.name}</td>
                          <td>
                            <span
                              className={`cd-badge ${item.reason === 'need_login' ? 'cd-badge-amber' : ''}`}
                              style={
                                item.reason !== 'need_login'
                                  ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                                  : undefined
                              }
                            >
                              {item.reason === 'need_login'
                                ? '掉登录停手'
                                : item.reason === 'proxy_offline'
                                  ? '代理离线熔断'
                                  : item.reason === 'suspended'
                                    ? '结算账户停用'
                                    : '未识别金额'}
                            </span>
                          </td>
                          <td style={{ fontSize: 11.5, color: 'var(--cd-text-sec)' }}>{item.detail}</td>
                          <td>
                            <button
                              type="button"
                              className="cd-btn cd-btn-soft"
                              onClick={() => {
                                void selectSession(item.sessionId)
                                setActiveView('workbench')
                              }}
                            >
                              去窗口处理
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                total={filteredFlagged.length}
                page={safeFlaggedPage}
                pageSize={flaggedPageSize}
                pageSizeOptions={[10, 20, 50]}
                unitLabel="条"
                onPageChange={setFlaggedPage}
                onPageSizeChange={(sz) => {
                  setFlaggedPageSize(sz)
                  setFlaggedPage(1)
                }}
              />
            </div>
          )}

          <div className="cd-card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 8
              }}
            >
              <strong>采集引擎实时日志</strong>
              <button type="button" className="cd-btn" onClick={() => void clearCollectorLogs()}>
                清空日志
              </button>
            </div>
            <div className="cd-log-terminal">
              {runState.recentLogs.length === 0 ? (
                <div style={{ color: '#64748b' }}>暂无日志</div>
              ) : (
                runState.recentLogs.map((entry) => (
                  <div key={entry.id} className={`cd-log-${entry.level}`}>
                    [{fmtLogTime(entry.ts)}] {entry.text}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
