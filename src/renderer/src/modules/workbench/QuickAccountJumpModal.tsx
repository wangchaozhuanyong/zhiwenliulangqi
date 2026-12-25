// 全局 ⌘K / Ctrl+K 极速搜号跳转弹窗：全量检索邮箱、窗口名、银行卡、备注、分组与代理 IP，回车直达对应浏览器窗口
import { useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Input, Modal } from 'antd'
import type { InputRef } from 'antd'
import {
  formatCurrencyAmount,
  resolveAisCurrency,
  resolveGcpCurrency
} from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'

export default function QuickAccountJumpModal(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const open = useCloudDockStore((s) => s.quickJumpOpen)
  const setQuickJumpOpen = useCloudDockStore((s) => s.setQuickJumpOpen)
  const setActiveView = useCloudDockStore((s) => s.setActiveView)
  const openProxyPicker = useCloudDockStore((s) => s.openProxyPicker)
  const launchExternalBrowser = useCloudDockStore((s) => s.launchExternalBrowser)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)
  const billing = useCloudDockStore((s) => s.billing)
  const proxies = useCloudDockStore((s) => s.proxies)
  const runningBrowsers = useCloudDockStore((s) => s.runningBrowsers)

  const sessions = useSessionsStore((s) => s.sessions)
  const workspaces = useSessionsStore((s) => s.workspaces)
  const activeId = useSessionsStore((s) => s.activeId)
  const selectSession = useSessionsStore((s) => s.selectSession)

  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const inputRef = useRef<InputRef>(null)

  const wsNameMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces])
  const proxyById = useMemo(() => new Map(proxies.map((p) => [p.id, p])), [proxies])
  const liveSet = useMemo(
    () => new Set(runningBrowsers.map((inst) => inst.sessionId)),
    [runningBrowsers]
  )

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = sessions.filter((s) => {
      if (!q) return true
      const meta = accountMeta[s.id]
      const px = meta?.proxyId ? proxyById.get(meta.proxyId) : undefined
      const ws = s.workspaceId ? (wsNameMap.get(s.workspaceId) ?? '') : '未分组'
      const hay =
        `${s.name} ${s.note} ${meta?.email ?? ''} ${meta?.bankCard ?? ''} ${ws} ${px?.host ?? ''} ${px?.name ?? ''} ${px?.country ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
    return list
      .sort((a, b) => {
        const aLive = liveSet.has(a.id) ? 1 : 0
        const bLive = liveSet.has(b.id) ? 1 : 0
        if (aLive !== bLive) return bLive - aLive
        const aPin = accountMeta[a.id]?.pinned ? 1 : 0
        const bPin = accountMeta[b.id]?.pinned ? 1 : 0
        return bPin - aPin
      })
      .slice(0, 50)
  }, [sessions, query, accountMeta, proxyById, wsNameMap, liveSet])

  const safeCursor = matches.length === 0 ? 0 : Math.min(cursor, matches.length - 1)

  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      inputRef.current?.focus()
    }, 30)
    return () => clearTimeout(timer)
  }, [open])

  const handleJumpTo = async (sessionId: string): Promise<void> => {
    setQuickJumpOpen(false)
    setQuery('')
    setCursor(0)
    setActiveView('workbench')
    await selectSession(sessionId)
    const res = await launchExternalBrowser({ sessionId, mode: 'auto' })
    if (!res.ok) {
      message.warning(res.error || '打开真内核浏览器失败')
      if (res.error && (res.error.includes('硬熔断') || res.error.includes('代理'))) {
        openProxyPicker(sessionId)
      }
    }
  }

  return (
    <Modal
      open={open}
      onCancel={() => {
        setQuickJumpOpen(false)
        setQuery('')
        setCursor(0)
      }}
      footer={null}
      width={600}
      closable={false}
      style={{ top: 56, maxWidth: 'calc(100vw - 16px)' }}
      styles={{ body: { padding: '14px 16px' } }}
      destroyOnHidden
    >
      <div>
        <Input
          ref={inputRef}
          size="large"
          allowClear
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setCursor(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              if (matches.length > 0) setCursor((prev) => (prev + 1) % matches.length)
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              if (matches.length > 0) {
                setCursor((prev) => (prev - 1 + matches.length) % matches.length)
              }
            } else if (e.key === 'Enter') {
              e.preventDefault()
              const hit = matches[safeCursor]
              if (hit) void handleJumpTo(hit.id)
            }
          }}
          placeholder="🔍 输入邮箱、窗口名、银行卡尾号、备注、分组或代理 IP，按回车直达..."
        />

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 11,
            color: 'var(--cd-text-faint)',
            marginTop: 7
          }}
        >
          <span>
            全库共 {sessions.length} 个账号 · 当前命中 {matches.length}
            {matches.length === 50 ? '+' : ''} 个
          </span>
          <span>↑↓ 选择 · ↵ 直达浏览器 · Esc 关闭</span>
        </div>

        <div className="cd-qj-list">
          {matches.length === 0 ? (
            <div style={{ padding: '26px 10px', textAlign: 'center', color: 'var(--cd-text-faint)' }}>
              未找到匹配的谷歌账号窗口
            </div>
          ) : (
            matches.map((s, idx) => {
              const meta = accountMeta[s.id]
              const b = billing[s.id]
              const gCur = resolveGcpCurrency(b)
              const aCur = resolveAisCurrency(b)
              const isLive = liveSet.has(s.id)
              const wsLabel = s.workspaceId ? (wsNameMap.get(s.workspaceId) ?? '未分组') : '未分组'
              const isHighlighted = idx === safeCursor
              const isCurrent = s.id === activeId
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`cd-qj-item ${isHighlighted ? 'active' : ''}`}
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => void handleJumpTo(s.id)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                    <span className={`cd-dot ${isLive ? 'cd-dot-green' : 'cd-dot-gray'}`} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <strong
                          style={{
                            fontSize: 12.5,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {s.name}
                        </strong>
                        {isCurrent && (
                          <span className="cd-mini-tag proxy">当前</span>
                        )}
                        <span className="cd-mini-tag">{wsLabel}</span>
                        {meta?.bankCard && (
                          <span className="cd-mini-tag card cd-mono">💳 {meta.bankCard}</span>
                        )}
                      </div>
                      {(s.note || meta?.email) && (
                        <div
                          className="cd-mono"
                          style={{
                            fontSize: 11,
                            color: 'var(--cd-text-muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {[s.note, meta?.email].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    {b?.gcpBalance !== null && b?.gcpBalance !== undefined && (
                      <span
                        className="cd-mini-tag cd-num"
                        style={
                          b.gcpBalance < 0
                            ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                            : { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                        }
                      >
                        GCP {b.gcpBalance < 0 ? `欠${formatCurrencyAmount(Math.abs(b.gcpBalance), gCur, { compact: true })}` : `余${formatCurrencyAmount(b.gcpBalance, gCur, { compact: true })}`}
                      </span>
                    )}
                    {b?.aisBalance !== null && b?.aisBalance !== undefined && (
                      <span
                        className="cd-mini-tag cd-num"
                        style={
                          b.aisBalance < 0
                            ? { background: 'var(--cd-red-soft)', color: 'var(--cd-red)' }
                            : { background: 'var(--cd-ais-soft)', color: 'var(--cd-ais)' }
                        }
                      >
                        AIS {b.aisBalance < 0 ? `欠${formatCurrencyAmount(Math.abs(b.aisBalance), aCur, { compact: true })}` : `余${formatCurrencyAmount(b.aisBalance, aCur, { compact: true })}`}
                      </span>
                    )}
                    {isHighlighted && <span className="cd-kbd">↵ 打开</span>}
                  </div>
                </button>
              )
            })
          )}
        </div>
      </div>
    </Modal>
  )
}
