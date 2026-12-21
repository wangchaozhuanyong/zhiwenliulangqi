// Vertex API Key 右键自动化：原生模态 Sheet 视图（多项目选择 + 组织策略变更摘要确认）
// 运行在独立的 workspace-picker 原生 Sheet 窗口中，浮于主窗之上且绝不隐藏右侧浏览器视图。

import { useMemo, useState } from 'react'
import type { WorkspacePickerContext } from '../../../shared/dialog'
import { useT } from '../i18n'

export function VtProjectPickerSheet({
  context
}: {
  context: WorkspacePickerContext
}): React.JSX.Element {
  const t = useT()
  const projects = useMemo(() => context.vtProjects ?? [], [context.vtProjects])
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string>(
    () => projects.find((p) => p.isCurrent)?.projectId ?? projects[0]?.projectId ?? ''
  )
  const [submitting, setSubmitting] = useState(false)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return projects
    return projects.filter(
      (p) =>
        p.projectId.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        (p.projectNumber || '').includes(q)
    )
  }, [projects, query])

  const submit = (): void => {
    if (!selectedId || submitting) return
    setSubmitting(true)
    void window.api.dialog
      .workspacePickerPick({
        requestId: context.requestId,
        vtProjectId: selectedId
      })
      .catch(() => setSubmitting(false))
  }

  return (
    <div
      className="picker-body picker-body--form"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: '16px 20px', gap: 10 }}
      role="dialog"
      aria-labelledby="vt-proj-title"
    >
      <header>
        <h1 id="vt-proj-title" className="picker-title" style={{ margin: 0, fontSize: 14 }}>
          {t('vtApi.dialogs.projectPickerTitle')}
        </h1>
        <p style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.78, lineHeight: 1.45 }}>
          {t('vtApi.dialogs.projectPickerDesc', { account: context.sessionName ?? '' })}
        </p>
      </header>

      <input
        type="text"
        className="picker-input"
        style={{ width: '100%', height: 28, padding: '0 8px' }}
        placeholder={t('vtApi.dialogs.projectPickerSearchPlaceholder')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoFocus
      />

      <div
        role="listbox"
        aria-label={t('vtApi.dialogs.projectPickerTitle')}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          border: '1px solid rgba(128,128,128,0.28)',
          borderRadius: 8,
          padding: 6,
          display: 'flex',
          flexDirection: 'column',
          gap: 4
        }}
      >
        {filtered.map((proj) => {
          const active = selectedId === proj.projectId
          return (
            <button
              key={proj.projectId}
              type="button"
              role="option"
              aria-selected={active}
              onClick={() => setSelectedId(proj.projectId)}
              onDoubleClick={() => {
                setSelectedId(proj.projectId)
                if (!submitting) {
                  setSubmitting(true)
                  void window.api.dialog
                    .workspacePickerPick({
                      requestId: context.requestId,
                      vtProjectId: proj.projectId
                    })
                    .catch(() => setSubmitting(false))
                }
              }}
              style={{
                textAlign: 'left',
                border: active ? '1px solid #3b82f6' : '1px solid transparent',
                background: active ? 'rgba(59,130,246,0.16)' : 'transparent',
                color: 'inherit',
                borderRadius: 6,
                padding: '7px 10px',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: 2
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ fontSize: 12.5 }}>{proj.name}</strong>
                {proj.isCurrent && (
                  <span
                    style={{
                      fontSize: 10.5,
                      padding: '1px 6px',
                      borderRadius: 999,
                      background: 'rgba(59,130,246,0.22)',
                      color: '#60a5fa'
                    }}
                  >
                    {t('vtApi.dialogs.projectPickerCurrentBadge')}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11.5, opacity: 0.72, fontFamily: 'SF Mono, Menlo, monospace' }}>
                {proj.projectId}
                {proj.projectNumber ? ` · #${proj.projectNumber}` : ''}
              </div>
            </button>
          )
        })}
      </div>

      <footer className="picker-foot" style={{ marginTop: 4 }}>
        <button type="button" className="picker-btn" onClick={() => window.close()}>
          {t('vtApi.dialogs.cancel')}
        </button>
        <button
          type="button"
          className="picker-btn picker-btn-primary"
          disabled={!selectedId || submitting}
          onClick={submit}
        >
          {t('vtApi.dialogs.projectPickerConfirm')}
        </button>
      </footer>
    </div>
  )
}

export function VtPolicyConfirmSheet({
  context
}: {
  context: WorkspacePickerContext
}): React.JSX.Element {
  const t = useT()
  const summary = context.vtPolicySummary
  const [submitting, setSubmitting] = useState(false)

  const submit = (): void => {
    if (!summary || submitting) return
    setSubmitting(true)
    void window.api.dialog
      .workspacePickerPick({
        requestId: context.requestId,
        vtPolicyConfirmed: true
      })
      .catch(() => setSubmitting(false))
  }

  return (
    <div
      className="picker-body picker-body--form"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: '16px 20px', gap: 10 }}
      role="dialog"
      aria-labelledby="vt-policy-title"
    >
      <header>
        <h1 id="vt-policy-title" className="picker-title" style={{ margin: 0, fontSize: 14 }}>
          {t('vtApi.dialogs.policySheetTitle')}
        </h1>
        <p style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.8, lineHeight: 1.45 }}>
          {t('vtApi.dialogs.policySheetDesc', { projectId: summary?.projectId ?? '' })}
        </p>
      </header>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          border: '1px solid rgba(128,128,128,0.28)',
          borderRadius: 8,
          padding: 12,
          fontSize: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 9
        }}
      >
        <div>
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.policyScopeLabel')}</div>
          <div style={{ fontWeight: 600, marginTop: 2 }}>
            {t('vtApi.dialogs.policyScopeValue', { projectId: summary?.projectId ?? '' })}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.policyEnforcementLabel')}</div>
          <div style={{ fontWeight: 600, marginTop: 2 }}>{t('vtApi.dialogs.policyEnforcementValue')}</div>
        </div>
        <div>
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.policyExistingLabel')}</div>
          <div
            style={{
              marginTop: 4,
              padding: '6px 8px',
              borderRadius: 6,
              background: 'rgba(128,128,128,0.1)',
              fontFamily: 'SF Mono, Menlo, monospace',
              fontSize: 11.5,
              lineHeight: 1.5
            }}
          >
            {summary && summary.existingAllowedServices.length > 0
              ? summary.existingAllowedServices.join(', ')
              : t('vtApi.dialogs.policyExistingEmpty')}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.policyAppendLabel')}</div>
          <div
            style={{
              marginTop: 4,
              padding: '6px 8px',
              borderRadius: 6,
              background: 'rgba(34,197,94,0.14)',
              border: '1px solid rgba(34,197,94,0.4)',
              color: '#4ade80',
              fontFamily: 'SF Mono, Menlo, monospace',
              fontSize: 12,
              fontWeight: 600
            }}
          >
            + {summary?.serviceToAppend ?? 'aiplatform.googleapis.com'}
          </div>
        </div>
      </div>

      <footer className="picker-foot" style={{ marginTop: 4 }}>
        <button type="button" className="picker-btn" autoFocus onClick={() => window.close()}>
          {t('vtApi.dialogs.cancel')}
        </button>
        <button
          type="button"
          className="picker-btn picker-btn-primary"
          disabled={!summary || submitting}
          onClick={submit}
        >
          {t('vtApi.dialogs.policyConfirmBtn')}
        </button>
      </footer>
    </div>
  )
}
