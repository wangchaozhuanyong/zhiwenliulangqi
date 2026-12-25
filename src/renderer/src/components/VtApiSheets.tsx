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
  const isVtSa = context.vtProjectPurpose === 'vt-sa'
  const projects = useMemo(() => context.vtProjects ?? [], [context.vtProjects])
  const isProjectUnavailable = (status?: 'active' | 'violated' | 'pending_delete'): boolean =>
    status === 'violated' || status === 'pending_delete'
  const selectableProjects = useMemo(
    () => projects.filter((p) => !isProjectUnavailable(p.healthStatus)),
    [projects]
  )
  const excludedCount = projects.length - selectableProjects.length
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      selectableProjects.find((p) => p.isCurrent)?.projectId ??
      selectableProjects[0]?.projectId ??
      ''
  )
  const [submitting, setSubmitting] = useState(false)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return projects
    return projects.filter(
      (p) =>
        p.projectId.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        (p.projectNumber || '').includes(q) ||
        (p.healthReason || '').toLowerCase().includes(q)
    )
  }, [projects, query])

  const canSubmit =
    Boolean(selectedId) &&
    !submitting &&
    selectableProjects.some((p) => p.projectId === selectedId)

  const submit = (): void => {
    if (!canSubmit) return
    setSubmitting(true)
    void window.api.dialog
      .workspacePickerPick({
        requestId: context.requestId,
        vtProjectId: selectedId
      })
      .catch(() => setSubmitting(false))
  }

  const titleText = isVtSa
    ? t('vtSa.dialogs.projectPickerTitle')
    : t('vtApi.dialogs.projectPickerTitle')
  const descText = isVtSa
    ? t('vtSa.dialogs.projectPickerDesc', { account: context.sessionName ?? '' })
    : t('vtApi.dialogs.projectPickerDesc', { account: context.sessionName ?? '' })

  return (
    <div
      className="picker-body picker-body--form"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: '16px 20px', gap: 10 }}
      role="dialog"
      aria-labelledby="vt-proj-title"
    >
      <header>
        <h1 id="vt-proj-title" className="picker-title" style={{ margin: 0, fontSize: 14 }}>
          {titleText}
        </h1>
        <p style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.78, lineHeight: 1.45 }}>
          {descText}
        </p>
        {context.vtLoggedInEmail && (
          <div
            style={{
              marginTop: 6,
              padding: '4px 8px',
              borderRadius: 6,
              background: 'rgba(59,130,246,0.14)',
              border: '1px solid rgba(59,130,246,0.32)',
              fontSize: 11.5,
              fontFamily: 'SF Mono, Menlo, monospace',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8
            }}
          >
            <span>Google 登录邮箱：{context.vtLoggedInEmail}</span>
          </div>
        )}
        {excludedCount > 0 && (
          <div
            style={{
              marginTop: 6,
              padding: '4px 8px',
              borderRadius: 6,
              background: 'rgba(245,158,11,0.14)',
              border: '1px solid rgba(245,158,11,0.35)',
              color: '#fbbf24',
              fontSize: 11.5
            }}
          >
            {t('vtApi.dialogs.projectPickerFilteredNotice', { count: String(excludedCount) })}
          </div>
        )}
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
        aria-label={titleText}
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
          const disabled = isProjectUnavailable(proj.healthStatus)
          const active = !disabled && selectedId === proj.projectId
          return (
            <button
              key={proj.projectId}
              type="button"
              role="option"
              aria-selected={active}
              aria-disabled={disabled}
              disabled={disabled}
              onClick={() => {
                if (!disabled) setSelectedId(proj.projectId)
              }}
              onDoubleClick={() => {
                if (disabled) return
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
                border: disabled
                  ? '1px dashed rgba(245,158,11,0.34)'
                  : active
                    ? '1px solid #3b82f6'
                    : '1px solid transparent',
                background: disabled
                  ? 'rgba(245,158,11,0.06)'
                  : active
                    ? 'rgba(59,130,246,0.16)'
                    : 'transparent',
                color: 'inherit',
                opacity: disabled ? 0.6 : 1,
                borderRadius: 6,
                padding: '7px 10px',
                cursor: disabled ? 'not-allowed' : 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: 2
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong
                  style={{
                    fontSize: 12.5,
                    fontFamily: 'SF Mono, Menlo, monospace',
                    textDecoration: disabled ? 'line-through' : 'none'
                  }}
                >
                  {proj.projectId}
                </strong>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                  {proj.healthStatus === 'pending_delete' ? (
                    <span
                      style={{
                        fontSize: 10.5,
                        padding: '1px 6px',
                        borderRadius: 999,
                        background: 'rgba(245,158,11,0.22)',
                        color: '#fbbf24'
                      }}
                    >
                      {t('vtApi.dialogs.projectPickerPendingDeleteBadge')}
                    </span>
                  ) : proj.healthStatus === 'violated' ? (
                    <span
                      style={{
                        fontSize: 10.5,
                        padding: '1px 6px',
                        borderRadius: 999,
                        background: 'rgba(239,68,68,0.22)',
                        color: '#f87171'
                      }}
                    >
                      {t('vtApi.dialogs.projectPickerViolatedBadge')}
                    </span>
                  ) : proj.healthStatus === 'active' ? (
                    <span
                      style={{
                        fontSize: 10.5,
                        padding: '1px 6px',
                        borderRadius: 999,
                        background: 'rgba(34,197,94,0.2)',
                        color: '#4ade80'
                      }}
                    >
                      {t('vtApi.dialogs.projectPickerHealthyBadge')}
                    </span>
                  ) : null}
                  {!disabled && proj.isCurrent && (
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
              </div>
              <div style={{ fontSize: 11.5, opacity: 0.72 }}>
                {proj.name}
                {proj.projectNumber ? ` · #${proj.projectNumber}` : ''}
              </div>
              {disabled && proj.healthReason && (
                <div style={{ fontSize: 11, color: '#fbbf24', opacity: 0.92 }}>
                  {proj.healthReason}
                </div>
              )}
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
          disabled={!canSubmit}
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

export function VtSaRoleConfirmSheet({
  context
}: {
  context: WorkspacePickerContext
}): React.JSX.Element {
  const t = useT()
  const summary = context.vtSaRoleGrant
  const [submitting, setSubmitting] = useState(false)

  const submit = (): void => {
    if (!summary || submitting) return
    setSubmitting(true)
    void window.api.dialog
      .workspacePickerPick({
        requestId: context.requestId,
        vtSaRoleConfirmed: true
      })
      .catch(() => setSubmitting(false))
  }

  return (
    <div
      className="picker-body picker-body--form"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: '16px 20px', gap: 10 }}
      role="dialog"
      aria-labelledby="vt-sa-role-title"
    >
      <header>
        <h1 id="vt-sa-role-title" className="picker-title" style={{ margin: 0, fontSize: 14 }}>
          {t('vtApi.dialogs.saRoleSheetTitle')}
        </h1>
        <p style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.82, lineHeight: 1.45 }}>
          {t('vtApi.dialogs.saRoleSheetDesc')}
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
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.saRoleProjectLabel')}</div>
          <div
            style={{
              fontWeight: 600,
              marginTop: 2,
              fontFamily: 'SF Mono, Menlo, monospace',
              userSelect: 'text'
            }}
          >
            {summary?.projectId ?? ''}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.saRoleAccountLabel')}</div>
          <div
            style={{
              marginTop: 3,
              padding: '6px 8px',
              borderRadius: 6,
              background: 'rgba(128,128,128,0.12)',
              fontFamily: 'SF Mono, Menlo, monospace',
              fontSize: 11.5,
              wordBreak: 'break-all',
              userSelect: 'text'
            }}
          >
            {summary?.serviceAccountEmail ?? ''}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.saRoleMissingPermLabel')}</div>
          <div
            style={{
              marginTop: 3,
              padding: '6px 8px',
              borderRadius: 6,
              background: 'rgba(245,158,11,0.12)',
              border: '1px solid rgba(245,158,11,0.35)',
              fontFamily: 'SF Mono, Menlo, monospace',
              fontSize: 11.5,
              lineHeight: 1.45,
              wordBreak: 'break-word'
            }}
          >
            {summary?.requiredPermission ?? 'aiplatform.endpoints.predict'}
            {summary?.probeSummary ? ` · ${summary.probeSummary}` : ''}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 11, opacity: 0.68 }}>{t('vtApi.dialogs.saRoleGrantLabel')}</div>
          <div
            style={{
              marginTop: 3,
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
            + {t('vtApi.dialogs.saRoleGrantValue')}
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
          {t('vtApi.dialogs.saRoleConfirmBtn')}
        </button>
      </footer>
    </div>
  )
}

const SA_ID_VALID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/

export function VtSaPickerSheet({
  context
}: {
  context: WorkspacePickerContext
}): React.JSX.Element {
  const t = useT()
  const picker = context.vtSaPicker
  const usableAccounts = useMemo(() => {
    const list = (picker?.existingAccounts ?? []).filter((a) => !a.disabled)
    // 优先排 vertex-sa*，其次普通自定义服务账号，把 vertex-express（Express 专用号）沉底防误选
    const rank = (accountId: string): number => {
      const id = accountId.toLowerCase()
      if (/^vertex-sa(?:-\d+)?$/.test(id)) return 0
      if (id.includes('express') || id.startsWith('vertex-express')) return 2
      return 1
    }
    return [...list].sort((a, b) => rank(a.accountId) - rank(b.accountId))
  }, [picker])
  const recommendedAccounts = useMemo(
    () =>
      usableAccounts.filter(
        (a) => !a.accountId.toLowerCase().includes('express')
      ),
    [usableAccounts]
  )
  const [mode, setMode] = useState<'existing' | 'create'>(() =>
    recommendedAccounts.length > 0 ? 'existing' : 'create'
  )
  const [selectedEmail, setSelectedEmail] = useState<string>(
    () => recommendedAccounts[0]?.email ?? usableAccounts[0]?.email ?? ''
  )
  const [newAccountId, setNewAccountId] = useState<string>(
    () => picker?.defaultNewAccountId ?? 'vertex-sa'
  )
  const [newDisplayName, setNewDisplayName] = useState<string>(
    () => picker?.defaultNewAccountId ?? 'vertex-sa'
  )
  const [submitting, setSubmitting] = useState(false)

  const cleanNewId = newAccountId.trim().toLowerCase()
  const isNewIdValid = SA_ID_VALID_RE.test(cleanNewId)
  const previewEmail = picker
    ? `${cleanNewId || '<id>'}@${picker.projectId}.iam.gserviceaccount.com`
    : ''

  const canSubmit =
    !submitting &&
    Boolean(picker) &&
    (mode === 'existing' ? Boolean(selectedEmail) : isNewIdValid)

  const submit = (): void => {
    if (!canSubmit || !picker) return
    setSubmitting(true)
    const vtSaChoice =
      mode === 'existing'
        ? { mode: 'existing' as const, email: selectedEmail }
        : {
            mode: 'create' as const,
            accountId: cleanNewId,
            displayName: newDisplayName.trim() || cleanNewId
          }
    void window.api.dialog
      .workspacePickerPick({
        requestId: context.requestId,
        vtSaChoice
      })
      .catch(() => setSubmitting(false))
  }

  return (
    <div
      className="picker-body picker-body--form"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: '16px 20px', gap: 10 }}
      role="dialog"
      aria-labelledby="vt-sa-title"
    >
      <header>
        <h1 id="vt-sa-title" className="picker-title" style={{ margin: 0, fontSize: 14 }}>
          {t('vtSa.dialogs.saSheetTitle')}
        </h1>
        <p style={{ margin: '6px 0 0', fontSize: 12, opacity: 0.8, lineHeight: 1.45 }}>
          {t('vtSa.dialogs.saSheetDesc', {
            projectId: picker?.projectId ?? '',
            account: picker?.accountName ?? ''
          })}
        </p>
      </header>

      <div style={{ display: 'flex', gap: 6 }}>
        <button
          type="button"
          className={`picker-btn ${mode === 'existing' ? 'picker-btn-primary' : ''}`}
          style={{ flex: 1 }}
          onClick={() => setMode('existing')}
        >
          {t('vtSa.dialogs.saModeExisting')} ({usableAccounts.length})
        </button>
        <button
          type="button"
          className={`picker-btn ${mode === 'create' ? 'picker-btn-primary' : ''}`}
          style={{ flex: 1 }}
          onClick={() => setMode('create')}
        >
          {t('vtSa.dialogs.saModeCreate')}
        </button>
      </div>

      {mode === 'existing' ? (
        <div
          role="listbox"
          aria-label={t('vtSa.dialogs.saModeExisting')}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            border: '1px solid rgba(128,128,128,0.28)',
            borderRadius: 8,
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 5
          }}
        >
          {usableAccounts.length === 0 ? (
            <div style={{ padding: '24px 12px', textAlign: 'center', fontSize: 12, opacity: 0.72 }}>
              {t('vtSa.dialogs.saExistingEmpty')}
            </div>
          ) : (
            usableAccounts.map((sa) => {
              const active = selectedEmail === sa.email
              const isExpress = sa.accountId.toLowerCase().includes('express')
              const isRecommended = /^vertex-sa(?:-\d+)?$/i.test(sa.accountId)
              return (
                <button
                  key={sa.email}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => setSelectedEmail(sa.email)}
                  style={{
                    textAlign: 'left',
                    border: active
                      ? isExpress
                        ? '1px solid #f59e0b'
                        : '1px solid #3b82f6'
                      : '1px solid transparent',
                    background: active
                      ? isExpress
                        ? 'rgba(245,158,11,0.16)'
                        : 'rgba(59,130,246,0.16)'
                      : 'transparent',
                    color: 'inherit',
                    borderRadius: 6,
                    padding: '7px 10px',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                    opacity: isExpress && !active ? 0.72 : 1
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 12.5 }}>{sa.displayName}</strong>
                    {isRecommended && (
                      <span
                        style={{
                          fontSize: 10.5,
                          padding: '0 6px',
                          borderRadius: 999,
                          background: 'rgba(34,197,94,0.18)',
                          color: '#4ade80'
                        }}
                      >
                        推荐 · 专用 SA
                      </span>
                    )}
                    {isExpress && (
                      <span
                        style={{
                          fontSize: 10.5,
                          padding: '0 6px',
                          borderRadius: 999,
                          background: 'rgba(245,158,11,0.2)',
                          color: '#fbbf24'
                        }}
                      >
                        Express 专用号 · 不建议用于中转
                      </span>
                    )}
                  </div>
                  <span style={{ fontSize: 11.5, opacity: 0.78, fontFamily: 'SF Mono, Menlo, monospace' }}>
                    {sa.email}
                  </span>
                </button>
              )
            })
          )}
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            border: '1px solid rgba(128,128,128,0.28)',
            borderRadius: 8,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            fontSize: 12
          }}
        >
          <div>
            <div style={{ fontSize: 11, opacity: 0.72, marginBottom: 4 }}>
              {t('vtSa.dialogs.saIdLabel')}
            </div>
            <input
              type="text"
              className="picker-input"
              style={{ width: '100%', height: 28, padding: '0 8px', fontFamily: 'SF Mono, Menlo, monospace' }}
              value={newAccountId}
              onChange={(e) => setNewAccountId(e.target.value.toLowerCase())}
              autoFocus
            />
            {!isNewIdValid && (
              <div style={{ marginTop: 4, fontSize: 11, color: '#f87171' }}>
                必须以小写字母开头、小写字母或数字结尾，长度 6–30 位（仅限 a-z、0-9、-）
              </div>
            )}
          </div>

          <div>
            <div style={{ fontSize: 11, opacity: 0.72, marginBottom: 4 }}>
              {t('vtSa.dialogs.saDisplayNameLabel')}
            </div>
            <input
              type="text"
              className="picker-input"
              style={{ width: '100%', height: 28, padding: '0 8px' }}
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
            />
          </div>

          <div>
            <div style={{ fontSize: 11, opacity: 0.72 }}>{t('vtSa.dialogs.saPreviewEmailLabel')}</div>
            <div
              style={{
                marginTop: 4,
                padding: '6px 8px',
                borderRadius: 6,
                background: 'rgba(128,128,128,0.12)',
                fontFamily: 'SF Mono, Menlo, monospace',
                fontSize: 11.5,
                wordBreak: 'break-all'
              }}
            >
              {previewEmail}
            </div>
          </div>

          <div>
            <div style={{ fontSize: 11, opacity: 0.72 }}>{t('vtSa.dialogs.saRolePreviewLabel')}</div>
            <div
              style={{
                marginTop: 4,
                padding: '6px 8px',
                borderRadius: 6,
                background: 'rgba(34,197,94,0.14)',
                border: '1px solid rgba(34,197,94,0.38)',
                color: '#4ade80',
                fontSize: 11.5,
                fontWeight: 600,
                display: 'flex',
                flexDirection: 'column',
                gap: 3
              }}
            >
              <div>
                + {t('vtSa.dialogs.saRolePreviewValue', {
                  role: picker?.defaultRole ?? 'roles/aiplatform.user',
                  projectId: picker?.projectId ?? ''
                })}
              </div>
              <div>
                + roles/serviceusage.serviceUsageConsumer（Service Usage Consumer · New-API 必备）
              </div>
            </div>
          </div>
        </div>
      )}

      <footer className="picker-foot" style={{ marginTop: 4 }}>
        <button type="button" className="picker-btn" onClick={() => window.close()}>
          {t('vtSa.dialogs.cancel')}
        </button>
        <button
          type="button"
          className="picker-btn picker-btn-primary"
          disabled={!canSubmit}
          onClick={submit}
        >
          {mode === 'existing'
            ? t('vtSa.dialogs.saConfirmExisting')
            : t('vtSa.dialogs.saConfirmCreate')}
        </button>
      </footer>
    </div>
  )
}
