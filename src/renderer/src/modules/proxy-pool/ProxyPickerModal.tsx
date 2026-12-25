// 可复用的智能代理选择弹窗：支持一键自动匹配最优空位、手动选择（实时展示每条 IP 已绑数与已绑窗口），
// 以及按单窗口一键切换「仅此窗口直连（免熔断）」与「🛡️ 恢复本窗口硬熔断」。
import { useMemo, useState } from 'react'
import { App as AntdApp, Checkbox, Input, Modal, Select } from 'antd'
import { formatCountryDisplay, type ProxyKind } from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'

const TYPE_META: Record<ProxyKind, { label: string; cls: string }> = {
  static_residential: { label: '静态住宅', cls: 'cd-badge-blue' },
  isp_residential: { label: '机房住宅', cls: 'cd-badge-green' },
  dynamic_residential: { label: '动态住宅', cls: 'cd-badge-ais' },
  mobile: { label: '移动代理', cls: 'cd-badge-purple' }
}

const UNSET_COUNTRY_KEY = '__UNSET__'

function normalizeProxyCountry(raw: string | undefined): string {
  const clean = (raw ?? '').trim().toUpperCase()
  return clean || UNSET_COUNTRY_KEY
}

function formatProxyCountryLabel(code: string): string {
  if (code === UNSET_COUNTRY_KEY) return '未标国家'
  return formatCountryDisplay(code)
}

export default function ProxyPickerModal(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const sessionId = useCloudDockStore((s) => s.proxyPickerSessionId)
  const closeProxyPicker = useCloudDockStore((s) => s.closeProxyPicker)
  const proxies = useCloudDockStore((s) => s.proxies)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const settings = useCloudDockStore((s) => s.settings)
  const runningBrowsers = useCloudDockStore((s) => s.runningBrowsers)
  const bindProxyToSession = useCloudDockStore((s) => s.bindProxyToSession)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const rotateSessionIp = useCloudDockStore((s) => s.rotateSessionIp)
  const updateAccountMeta = useCloudDockStore((s) => s.updateAccountMeta)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const sessions = useSessionsStore((s) => s.sessions)

  const [search, setSearch] = useState('')
  const [countryFilter, setCountryFilter] = useState<string>('all')
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [onlyAvail, setOnlyAvail] = useState(false)
  const [forceOverbind, setForceOverbind] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [visibleLimit, setVisibleLimit] = useState(60)

  const targetSession = useMemo(
    () => sessions.find((s) => s.id === sessionId) ?? null,
    [sessions, sessionId]
  )
  const targetMeta = sessionId ? accountMeta[sessionId] : undefined
  const sessionNameMap = useMemo(() => new Map(sessions.map((s) => [s.id, s.name])), [sessions])

  const targetBoundProxyId = sessionId ? (accountMeta[sessionId]?.proxyId ?? null) : null
  const targetBoundProxy = targetBoundProxyId
    ? (proxies.find((p) => p.id === targetBoundProxyId) ?? null)
    : null
  const targetDirectBypass = Boolean(sessionId && accountMeta[sessionId]?.allowDirectBypass)
  const targetManualProxyOnly = Boolean(sessionId && accountMeta[sessionId]?.manualProxyOnly)
  const targetRunningDirect = Boolean(
    sessionId &&
      runningBrowsers.some(
        (inst) => inst.sessionId === sessionId && inst.launchedProxyMode === 'direct'
      )
  )

  const pickerOpenKey = `${sessionId ?? ''}\0${targetBoundProxyId ?? ''}\0${targetDirectBypass ? '1' : '0'}`
  const [prevPickerKey, setPrevPickerKey] = useState(pickerOpenKey)
  if (prevPickerKey !== pickerOpenKey) {
    setPrevPickerKey(pickerOpenKey)
    if (sessionId) {
      setSelectedId(targetBoundProxyId)
      setForceOverbind(false)
      setSearch('')
      setCountryFilter('all')
      setTypeFilter('all')
      setVisibleLimit(60)
    }
  }

  const filterKey = `${search}\0${countryFilter}\0${typeFilter}\0${onlyAvail}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey)
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey)
    setVisibleLimit(60)
  }

  const countryOptions = useMemo(() => {
    const map = new Map<string, number>()
    for (const p of proxies) {
      if (!p.enabled) continue
      const code = normalizeProxyCountry(p.country)
      map.set(code, (map.get(code) ?? 0) + 1)
    }
    return [...map.entries()]
      .sort((a, b) => {
        if (a[0] === UNSET_COUNTRY_KEY) return 1
        if (b[0] === UNSET_COUNTRY_KEY) return -1
        return b[1] - a[1] || a[0].localeCompare(b[0])
      })
      .map(([code, count]) => ({
        value: code,
        label: `${formatProxyCountryLabel(code)} (${count})`
      }))
  }, [proxies])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return proxies.filter((p) => {
      if (!p.enabled) return false
      if (countryFilter !== 'all' && normalizeProxyCountry(p.country) !== countryFilter) {
        return false
      }
      if (typeFilter !== 'all' && p.type !== typeFilter) return false
      const isCurrent = targetMeta?.proxyId === p.id
      if (onlyAvail && (p.status === 'offline' || (p.boundCount >= p.maxBindings && !isCurrent))) {
        return false
      }
      if (q) {
        const hay = `${p.name} ${p.host} ${p.port} ${p.country} ${formatProxyCountryLabel(normalizeProxyCountry(p.country))} ${p.region} ${p.exitIp}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [proxies, search, countryFilter, typeFilter, onlyAvail, targetMeta?.proxyId])

  const handleAutoPick = async (): Promise<void> => {
    if (!sessionId) return
    setSubmitting(true)
    try {
      const res = await autoMatchProxies({
        sessionIds: [sessionId],
        onlyUnboundOrOffline: false
      })
      if (res.assignedCount > 0) {
        const picked = res.assignments[0]
        if (targetRunningDirect) {
          message.warning(
            `已匹配代理「${picked.proxyName}」，但该环境当前正以本地直连运行中，请点击工作台「⚠ 重开生效」重启窗口以走新代理`
          )
        } else {
          message.success(`已自动匹配最优空位代理：${picked.proxyName}（已恢复硬熔断保护）`)
        }
        closeProxyPicker()
      } else {
        message.warning('代理池当前没有未满额的在线代理空位，请先导入代理或手动勾选强制超绑')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleConfirm = async (): Promise<void> => {
    if (!sessionId) return
    if (selectedId === null) {
      message.info('请先在列表中点击选择一条代理 IP，或点击上方模式按钮切换直连 / 恢复熔断')
      return
    }
    setSubmitting(true)
    try {
      const res = await bindProxyToSession({
        sessionId,
        proxyId: selectedId,
        forceOverbind
      })
      if (!res.ok) {
        message.error(res.error || '绑定代理失败')
        return
      }
      if (targetRunningDirect) {
        message.warning(
          '代理绑定已保存，但该环境当前正以「本地直连」模式运行中，请点击工作台「⚠ 重开生效」重启窗口以走新代理'
        )
      } else if (res.overbound) {
        message.warning('已通过管理员强制超绑模式完成绑定（已恢复硬熔断保护）')
      } else {
        message.success('代理绑定已热生效（本地代理桥已热切换，无需重启窗口）')
      }
      closeProxyPicker()
    } finally {
      setSubmitting(false)
    }
  }

  const handleUnbindProxy = async (): Promise<void> => {
    if (!sessionId) return
    setSubmitting(true)
    try {
      const res = await bindProxyToSession({ sessionId, proxyId: null })
      if (!res.ok) {
        message.error(res.error || '解除绑定失败')
        return
      }
      if (targetDirectBypass) {
        await updateAccountMeta({ sessionId, allowDirectBypass: false })
      }
      message.info(
        settings.killSwitchEnabled
          ? '已解除代理绑定（当前窗口受硬熔断保护，不会直连漏 IP）'
          : '已解除当前窗口的代理绑定'
      )
      closeProxyPicker()
    } finally {
      setSubmitting(false)
    }
  }

  const handleEnableDirectBypass = async (): Promise<void> => {
    if (!sessionId) return
    setSubmitting(true)
    try {
      // 先开启直连免熔断再解绑代理，避免中间毫秒窗口触发硬熔断 502 闪烁
      await updateAccountMeta({ sessionId, allowDirectBypass: true })
      if (targetBoundProxyId !== null) {
        const res = await bindProxyToSession({ sessionId, proxyId: null })
        if (!res.ok) {
          message.error(res.error || '解除原代理失败')
          return
        }
      }
      message.success('已仅对当前窗口切换为本地直连（跟随电脑当前网络 IP，不影响其他账号硬熔断）')
      closeProxyPicker()
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleManualProxyOnly = async (checked: boolean): Promise<void> => {
    if (!sessionId) return
    setSubmitting(true)
    try {
      await updateAccountMeta({ sessionId, manualProxyOnly: checked })
      message.success(
        checked
          ? '已锁定为「仅手动指定 IP」：该窗口不再参与任何一键自动/随机分配'
          : '已解除「仅手动指定」限制：该窗口恢复参与自动分配'
      )
    } finally {
      setSubmitting(false)
    }
  }

  const handleRotateIpNow = async (): Promise<void> => {
    if (!sessionId) return
    setSubmitting(true)
    const hide = message.loading('正在提取并测活新 IP...', 0)
    try {
      const res = await rotateSessionIp(sessionId)
      if (!res.ok) {
        message.warning(res.error || '换新 IP 失败')
        return
      }
      const ipText =
        res.oldExitIp && res.newExitIp && res.oldExitIp !== res.newExitIp
          ? `${res.oldExitIp} → ${res.newExitIp}`
          : res.newExitIp || res.proxyName || '新出口'
      if (targetRunningDirect) {
        message.warning(
          `已换新 IP：${ipText}${res.country ? ` (${res.country})` : ''}，但该环境当前正以本地直连运行中，请点击工作台「⚠ 重开生效」重启窗口以走新代理`
        )
      } else {
        message.success(
          `已换新 IP：${ipText}${res.country ? ` (${res.country})` : ''}${res.latencyMs ? ` · ${res.latencyMs}ms` : ''}（连接池已热重置）`
        )
      }
      closeProxyPicker()
    } finally {
      hide()
      setSubmitting(false)
    }
  }

  const handleRestoreKillSwitch = async (): Promise<void> => {
    if (!sessionId) return
    setSubmitting(true)
    try {
      await updateAccountMeta({ sessionId, allowDirectBypass: false })
      if (targetRunningDirect && settings.killSwitchEnabled) {
        message.warning(
          '已恢复硬熔断策略，但该环境当前仍以直连模式运行中，请点击工作台「⚠ 重开生效」或先绑定代理后重启'
        )
      } else {
        message.success(
          settings.killSwitchEnabled
            ? '已恢复本窗口断连硬熔断保护（未绑代理将自动拦截直连）'
            : '已收回本窗口直连豁免（在「设置」中开启全局硬熔断后即刻生效）'
        )
      }
      closeProxyPicker()
    } finally {
      setSubmitting(false)
    }
  }

  const isBoundAndHealthy = Boolean(
    targetBoundProxy && targetBoundProxy.enabled && targetBoundProxy.status !== 'offline'
  )

  return (
    <Modal
      open={sessionId !== null}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 700, fontSize: 15 }}>选择窗口代理 IP</span>
          {targetSession && (
            <span className="cd-badge cd-badge-blue">
              {targetSession.name}
              {targetMeta?.preferredCountry ? ` (${targetMeta.preferredCountry})` : ''}
            </span>
          )}
        </div>
      }
      onCancel={closeProxyPicker}
      width={720}
      centered
      style={{ maxWidth: 'calc(100vw - 16px)' }}
      styles={{ body: { paddingTop: 10 } }}
      footer={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            paddingTop: 4
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            <Checkbox checked={forceOverbind} onChange={(e) => setForceOverbind(e.target.checked)}>
              <span style={{ fontSize: 12, color: 'var(--cd-amber)', fontWeight: 500 }}>
                允许强制超绑（突破单 IP 上限）
              </span>
            </Checkbox>
            <Checkbox
              checked={targetManualProxyOnly}
              disabled={submitting}
              onChange={(e) => void handleToggleManualProxyOnly(e.target.checked)}
            >
              <span style={{ fontSize: 12, color: 'var(--cd-purple)', fontWeight: 500 }}>
                🔒 仅手动指定 IP（不参与自动分配）
              </span>
            </Checkbox>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {targetBoundProxyId !== null && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 32, padding: '0 12px' }}
                disabled={submitting}
                onClick={() => void handleUnbindProxy()}
              >
                解除当前代理
              </button>
            )}
            <button
              type="button"
              className="cd-btn"
              style={{ height: 32, padding: '0 14px' }}
              onClick={closeProxyPicker}
            >
              取消
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 32, padding: '0 16px', fontWeight: 600 }}
              disabled={submitting || selectedId === null}
              onClick={() => void handleConfirm()}
            >
              确认应用代理
            </button>
          </div>
        </div>
      }
    >
      {/* 区域 1：当前窗口防护状态条 + 一键切换直连/恢复熔断 */}
      <div
        className={`cd-picker-status-bar ${
          targetDirectBypass && !targetBoundProxy
            ? 'bypass'
            : isBoundAndHealthy
              ? 'protected'
              : ''
        }`}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span
            className={`cd-dot ${
              targetDirectBypass && !targetBoundProxy
                ? 'cd-dot-amber'
                : isBoundAndHealthy
                  ? 'cd-dot-green'
                  : 'cd-dot-red'
            }`}
          />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--cd-text)' }}>
              {targetBoundProxy
                ? isBoundAndHealthy
                  ? `当前代理：${targetBoundProxy.name}（已开启硬熔断保护）`
                  : `当前代理：${targetBoundProxy.name} 已离线/停用`
                : targetDirectBypass
                  ? '当前模式：仅本窗口直连（已免除硬熔断）'
                  : settings.killSwitchEnabled
                    ? '当前模式：未绑代理（硬熔断保护中 · 阻断直连）'
                    : '当前模式：未绑代理（全局硬熔断未开启）'}
            </div>
            <div style={{ fontSize: 11, color: 'var(--cd-text-muted)', marginTop: 1 }}>
              {targetDirectBypass && !targetBoundProxy
                ? '点右侧按钮可一键恢复本窗口硬熔断；或直接从下方选一条代理也会自动恢复保护'
                : '单独放行本窗口直连不会影响其他账号的断连硬熔断保护'}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
          {targetBoundProxy && (
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              style={{ height: 30, padding: '0 10px', fontWeight: 600 }}
              disabled={submitting}
              title="自动刷新动态会话 / 提取接口或切到同国家新空位"
              onClick={() => void handleRotateIpNow()}
            >
              🔄 换新 IP
            </button>
          )}
          {targetDirectBypass ? (
            <button
              type="button"
              className="cd-btn cd-btn-green"
              style={{ height: 30, padding: '0 12px', fontWeight: 600, flexShrink: 0 }}
              disabled={submitting}
              onClick={() => void handleRestoreKillSwitch()}
            >
              🛡️ 恢复本窗口硬熔断
            </button>
          ) : (
            <button
              type="button"
              className="cd-btn cd-btn-amber"
              style={{ height: 30, padding: '0 12px', fontWeight: 600, flexShrink: 0 }}
              disabled={submitting}
              onClick={() => void handleEnableDirectBypass()}
            >
              仅此窗口直连（免熔断）
            </button>
          )}
        </div>
      </div>

      {/* 区域 2：单行筛选 + 自动匹配工具条 */}
      <div
        style={{
          display: 'flex',
          gap: 8,
          alignItems: 'center',
          marginBottom: 10,
          flexWrap: 'wrap'
        }}
      >
        <Input
          style={{ flex: 1, minWidth: 160 }}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索备注、IP、国家或出口 IP..."
          allowClear
        />
        <Select
          style={{ width: 126 }}
          value={countryFilter}
          onChange={setCountryFilter}
          options={[{ value: 'all', label: '全部国家' }, ...countryOptions]}
        />
        <Select
          style={{ width: 108 }}
          value={typeFilter}
          onChange={setTypeFilter}
          options={[
            { value: 'all', label: '全部类型' },
            { value: 'static_residential', label: '静态住宅' },
            { value: 'isp_residential', label: '机房住宅' },
            { value: 'dynamic_residential', label: '动态住宅' },
            { value: 'mobile', label: '移动代理' }
          ]}
        />
        <Checkbox checked={onlyAvail} onChange={(e) => setOnlyAvail(e.target.checked)}>
          <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>仅看有空位</span>
        </Checkbox>
        <button
          type="button"
          className="cd-btn cd-btn-soft"
          style={{ height: 32, padding: '0 12px', fontWeight: 600 }}
          disabled={submitting}
          onClick={() => void handleAutoPick()}
        >
          ⚡ 自动匹配最优空位
        </button>
      </div>

      {/* 区域 3：代理列表卡片 */}
      <div className="cd-picker-list">
        {proxies.length === 0 ? (
          <div
            style={{
              padding: '32px 16px',
              textAlign: 'center',
              color: 'var(--cd-text-muted)',
              border: '1px dashed var(--cd-border)',
              borderRadius: 10
            }}
          >
            <div style={{ marginBottom: 12 }}>代理池当前为空，请先批量导入带账密 SOCKS5 / HTTP 代理</div>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 32, padding: '0 16px' }}
              onClick={() => {
                closeProxyPicker()
                setActiveView('proxies')
              }}
            >
              前往代理池批量导入
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div
            style={{
              padding: '28px 16px',
              textAlign: 'center',
              color: 'var(--cd-text-faint)',
              border: '1px dashed var(--cd-border)',
              borderRadius: 10
            }}
          >
            没有符合当前筛选条件的代理 IP
          </div>
        ) : (
          <>
            {filtered.slice(0, visibleLimit).map((p) => {
              const isCurrent = targetMeta?.proxyId === p.id
              const isFull = p.boundCount >= p.maxBindings && !isCurrent
              const isOffline = p.status === 'offline'
              const isDisabled = isOffline || (isFull && !forceOverbind)
              const isSelected = selectedId === p.id
              const meta = TYPE_META[p.type]
              const boundNames = p.boundSessionIds.map((id) => sessionNameMap.get(id) ?? id)

              let occCls = 'cd-badge-green'
              let occText = `已绑 ${p.boundCount}/${p.maxBindings} · 空闲`
              if (p.boundCount > 0 && p.boundCount < p.maxBindings) {
                occCls = 'cd-badge-blue'
                occText = `已绑 ${p.boundCount}/${p.maxBindings}`
              } else if (p.boundCount === p.maxBindings) {
                occCls = 'cd-badge-amber'
                occText = `已满 ${p.boundCount}/${p.maxBindings}`
              } else if (p.boundCount > p.maxBindings) {
                occCls = 'cd-badge-amber'
                occText = `超额 ${p.boundCount}/${p.maxBindings}`
              }

              return (
                <div
                  key={p.id}
                  className={`cd-picker-item ${isSelected ? 'selected' : ''} ${isDisabled ? 'disabled' : ''}`}
                  onClick={() => {
                    if (isDisabled) {
                      message.warning(
                        isOffline
                          ? '该代理当前处于离线状态，不可绑定'
                          : '该代理已达绑定上限，如需超绑请勾选左下角强制超绑'
                      )
                      return
                    }
                    setSelectedId(p.id)
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap'
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                        minWidth: 0,
                        flexWrap: 'wrap'
                      }}
                    >
                      <span className={`cd-badge ${meta.cls}`}>{meta.label}</span>
                      {p.manualOnly && (
                        <span className="cd-badge cd-badge-purple" title="专用 IP（不参与自动分配）">
                          🔒 专用
                        </span>
                      )}
                      <strong style={{ fontSize: 13, color: 'var(--cd-text)' }}>{p.name}</strong>
                      <span className="cd-mono" style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
                        {p.protocol.toUpperCase()} · {p.host}:{p.port}
                      </span>
                      {isCurrent && <span className="cd-badge cd-badge-green">当前已绑</span>}
                      {isSelected && !isCurrent && (
                        <span className="cd-badge cd-badge-blue">✓ 已选</span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      {isOffline ? (
                        <span
                          className="cd-badge"
                          style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}
                        >
                          离线
                        </span>
                      ) : p.status === 'online' ? (
                        <span className="cd-mono" style={{ fontSize: 11.5, color: 'var(--cd-green)' }}>
                          {p.latencyMs}ms
                        </span>
                      ) : (
                        <span style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>未测活</span>
                      )}
                      <span className={`cd-badge ${occCls} cd-num`}>{occText}</span>
                    </div>
                  </div>
                  <div
                    style={{
                      marginTop: 7,
                      paddingTop: 7,
                      borderTop: '1px dashed var(--cd-border)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 11.5,
                      color: 'var(--cd-text-muted)',
                      flexWrap: 'wrap'
                    }}
                  >
                    <span className="cd-mono">
                      地区：{p.country}
                      {p.region ? ` · ${p.region}` : ''}
                      {p.exitIp ? ` · 出口 ${p.exitIp}` : ''}
                    </span>
                    <span title={boundNames.length > 0 ? `全部已绑窗口：${boundNames.join('、')}` : undefined}>
                      已绑窗口：
                      {boundNames.length === 0
                        ? '暂无'
                        : boundNames.length <= 5
                          ? boundNames.join('、')
                          : `${boundNames.slice(0, 5).join('、')} 等共 ${boundNames.length} 个`}
                    </span>
                  </div>
                </div>
              )
            })}
            {filtered.length > visibleLimit && (
              <button
                type="button"
                className="cd-btn"
                style={{ justifyContent: 'center', height: 32, marginTop: 4 }}
                onClick={() => setVisibleLimit((n) => n + 100)}
              >
                加载更多代理（当前显示 {visibleLimit} / 共 {filtered.length} 条）
              </button>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
