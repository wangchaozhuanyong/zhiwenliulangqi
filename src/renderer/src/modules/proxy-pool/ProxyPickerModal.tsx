// 可复用的智能代理选择弹窗：支持一键自动匹配最优空位 + 手动选择（实时展示每条 IP 已绑 X/上限 与已绑窗口名单）
import { useMemo, useState } from 'react'
import { App as AntdApp, Checkbox, Input, Modal, Select } from 'antd'
import type { ProxyKind } from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'

const TYPE_META: Record<ProxyKind, { label: string; cls: string }> = {
  static_residential: { label: '静态住宅', cls: 'cd-badge-blue' },
  dynamic_residential: { label: '动态住宅', cls: 'cd-badge-ais' },
  mobile: { label: '移动代理', cls: 'cd-badge-purple' }
}

export default function ProxyPickerModal(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const sessionId = useCloudDockStore((s) => s.proxyPickerSessionId)
  const closeProxyPicker = useCloudDockStore((s) => s.closeProxyPicker)
  const proxies = useCloudDockStore((s) => s.proxies)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const bindProxyToSession = useCloudDockStore((s) => s.bindProxyToSession)
  const autoMatchProxies = useCloudDockStore((s) => s.autoMatchProxies)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const sessions = useSessionsStore((s) => s.sessions)

  const [search, setSearch] = useState('')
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
  const pickerOpenKey = `${sessionId ?? ''}\0${targetBoundProxyId ?? ''}`
  const [prevPickerKey, setPrevPickerKey] = useState(pickerOpenKey)
  if (prevPickerKey !== pickerOpenKey) {
    setPrevPickerKey(pickerOpenKey)
    if (sessionId) {
      setSelectedId(targetBoundProxyId)
      setForceOverbind(false)
      setSearch('')
      setTypeFilter('all')
      setVisibleLimit(60)
    }
  }

  const filterKey = `${search}\0${typeFilter}\0${onlyAvail}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey)
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey)
    setVisibleLimit(60)
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return proxies.filter((p) => {
      if (!p.enabled) return false
      if (typeFilter !== 'all' && p.type !== typeFilter) return false
      const isCurrent = targetMeta?.proxyId === p.id
      if (onlyAvail && (p.status === 'offline' || (p.boundCount >= p.maxBindings && !isCurrent))) {
        return false
      }
      if (q) {
        const hay = `${p.name} ${p.host} ${p.port} ${p.country} ${p.region} ${p.exitIp}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [proxies, search, typeFilter, onlyAvail, targetMeta?.proxyId])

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
        message.success(`已自动匹配最优空位代理：${picked.proxyName}`)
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
      if (selectedId === null) {
        message.info('已解除当前窗口的代理绑定')
      } else if (res.overbound) {
        message.warning('已通过管理员强制超绑模式完成绑定')
      } else {
        message.success('代理绑定已热生效（连接池已重置，无需重启窗口）')
      }
      closeProxyPicker()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={sessionId !== null}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>选择窗口代理 IP</span>
          {targetSession && (
            <span className="cd-badge cd-badge-blue">
              {targetSession.name}
              {targetMeta?.preferredCountry ? ` (${targetMeta.preferredCountry})` : ''}
            </span>
          )}
        </div>
      }
      onCancel={closeProxyPicker}
      width={680}
      footer={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <Checkbox checked={forceOverbind} onChange={(e) => setForceOverbind(e.target.checked)}>
            <span style={{ fontSize: 12, color: 'var(--cd-amber)', fontWeight: 500 }}>
              允许管理员强制超绑（突破单 IP 上限）
            </span>
          </Checkbox>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="cd-btn"
              disabled={submitting}
              onClick={() => setSelectedId(null)}
            >
              解除绑定
            </button>
            <button type="button" className="cd-btn" onClick={closeProxyPicker}>
              取消
            </button>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              disabled={submitting}
              onClick={() => void handleConfirm()}
            >
              确认应用代理
            </button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
        <Input
          style={{ flex: 1, minWidth: 180 }}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索代理备注、IP、端口、国家或出口 IP..."
        />
        <Select
          style={{ width: 130 }}
          value={typeFilter}
          onChange={setTypeFilter}
          options={[
            { value: 'all', label: '全部类型' },
            { value: 'static_residential', label: '静态住宅' },
            { value: 'dynamic_residential', label: '动态住宅' },
            { value: 'mobile', label: '移动代理' }
          ]}
        />
        <button
          type="button"
          className="cd-btn cd-btn-soft"
          style={{ height: 32 }}
          disabled={submitting}
          onClick={() => void handleAutoPick()}
        >
          ⚡ 自动匹配最优空位
        </button>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 10,
          fontSize: 11.5,
          color: 'var(--cd-text-muted)'
        }}
      >
        <span>手动选择时实时显示每个 IP 已绑窗口数（如 已绑 2/3）与具体已绑账号</span>
        <Checkbox checked={onlyAvail} onChange={(e) => setOnlyAvail(e.target.checked)}>
          <span style={{ fontSize: 11.5 }}>仅看有空位</span>
        </Checkbox>
      </div>

      <div style={{ maxHeight: 360, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 7 }}>
        {proxies.length === 0 ? (
          <div style={{ padding: '28px 12px', textAlign: 'center', color: 'var(--cd-text-muted)' }}>
            <div style={{ marginBottom: 10 }}>代理池当前为空，请先批量导入带账密 SOCKS5 / HTTP 代理</div>
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              onClick={() => {
                closeProxyPicker()
                setActiveView('proxies')
              }}
            >
              前往代理池批量导入
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: '24px 12px', textAlign: 'center', color: 'var(--cd-text-faint)' }}>
            没有符合条件的代理 IP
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
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`cd-badge ${meta.cls}`}>{meta.label}</span>
                    <strong>{p.name}</strong>
                    <span className="cd-mono" style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
                      {p.protocol.toUpperCase()} · {p.host}:{p.port}
                    </span>
                    {isCurrent && <span className="cd-badge cd-badge-green">当前已绑</span>}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {isOffline ? (
                      <span className="cd-badge" style={{ background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }}>
                        离线
                      </span>
                    ) : p.status === 'online' ? (
                      <span className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-green)' }}>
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
                    marginTop: 6,
                    paddingTop: 6,
                    borderTop: '1px dashed var(--cd-border)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 11,
                    color: 'var(--cd-text-muted)',
                    flexWrap: 'wrap'
                  }}
                >
                  <span>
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
                style={{ justifyContent: 'center', height: 30, marginTop: 4 }}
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
