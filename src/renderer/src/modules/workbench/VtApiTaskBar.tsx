// Vertex API Key 右键自动化工作台进度与交付条（停靠在 GoogleQuickBar 下方、WebContentsView 上方，绝不遮挡右侧浏览器画面）
// 严守密钥红线：仅展示项目 ID、密钥名称/脱敏标识、创建时间与状态（已创建 / 已创建同步中 / 已测通），绝不展示或存储密钥明文。

import { useEffect, useState } from 'react'
import { App as AntdApp, Input, Modal, Radio } from 'antd'
import {
  VT_API_DEFAULT_REGION_MAP,
  VT_API_DEFAULT_TEST_MODEL,
  type VtApiCredentialRecord,
  type VtApiStepId
} from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useT } from '../../i18n'
import { useCloudDockStore } from '../store'

const STEP_ORDER: readonly VtApiStepId[] = [
  'lock_session',
  'select_project',
  'check_readiness',
  'handle_policy',
  'create_key',
  'deliver'
]

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function VtApiTaskBar(): React.JSX.Element | null {
  const t = useT()
  const { message } = AntdApp.useApp()
  const activeSession = useSessionsStore((s) => s.sessions.find((x) => x.id === s.activeId) ?? null)

  const vtApiState = useCloudDockStore((s) => s.vtApiState)
  const vtApiRecords = useCloudDockStore((s) => s.vtApiRecords)
  const resumeVtApi = useCloudDockStore((s) => s.resumeVtApi)
  const retryVtApiCreate = useCloudDockStore((s) => s.retryVtApiCreate)
  const reverifyVtApi = useCloudDockStore((s) => s.reverifyVtApi)
  const cancelVtApi = useCloudDockStore((s) => s.cancelVtApi)
  const dismissVtApi = useCloudDockStore((s) => s.dismissVtApi)
  const openVtApiKeyDetails = useCloudDockStore((s) => s.openVtApiKeyDetails)
  const recordVtApiManualTest = useCloudDockStore((s) => s.recordVtApiManualTest)
  const removeVtApiRecord = useCloudDockStore((s) => s.removeVtApiRecord)
  const setOverlayModalOpen = useCloudDockStore((s) => s.setOverlayModalOpen)
  const vtCredBarOpen = useCloudDockStore((s) => s.vtCredBarOpen)
  const setVtCredBarOpen = useCloudDockStore((s) => s.setVtCredBarOpen)

  const [busyAction, setBusyAction] = useState(false)
  const [testTarget, setTestTarget] = useState<VtApiCredentialRecord | null>(null)
  const [modelInput, setModelInput] = useState(VT_API_DEFAULT_TEST_MODEL)
  const [regionInput, setRegionInput] = useState(VT_API_DEFAULT_REGION_MAP)
  const [passedInput, setPassedInput] = useState(true)
  const [noteInput, setNoteInput] = useState('')
  const [savingTest, setSavingTest] = useState(false)

  const openManualTestModal = (rec: VtApiCredentialRecord): void => {
    setTestTarget(rec)
    setModelInput(rec.manualTest?.model || VT_API_DEFAULT_TEST_MODEL)
    setRegionInput(rec.manualTest?.region || VT_API_DEFAULT_REGION_MAP)
    setPassedInput(rec.manualTest ? rec.manualTest.passed : true)
    setNoteInput(rec.manualTest?.note || '')
  }

  const closeManualTestModal = (): void => {
    setTestTarget(null)
  }

  const savedRecordForActive =
    !vtApiState && activeSession ? (vtApiRecords[activeSession.id] ?? null) : null
  const manualTestModalOpen = testTarget !== null && Boolean(vtApiState || savedRecordForActive)
  useEffect(() => {
    setOverlayModalOpen(manualTestModalOpen, 'vt-api')
    return () => setOverlayModalOpen(false, 'vt-api')
  }, [manualTestModalOpen, setOverlayModalOpen])

  const saveManualTest = async (): Promise<void> => {
    if (!testTarget) return
    setSavingTest(true)
    try {
      const res = await recordVtApiManualTest({
        sessionId: testTarget.sessionId,
        projectId: testTarget.projectId,
        model: modelInput.trim() || VT_API_DEFAULT_TEST_MODEL,
        region: regionInput.trim() || VT_API_DEFAULT_REGION_MAP,
        passed: passedInput,
        note: noteInput.trim() || undefined
      })
      if (res.ok) {
        message.success(passedInput ? '已记录联通单测结果：已测通' : '已记录联通单测结果：未通过')
        closeManualTestModal()
      } else {
        message.warning(res.error || '保存单测记录失败')
      }
    } finally {
      setSavingTest(false)
    }
  }

  if (!vtApiState && (!savedRecordForActive || !vtCredBarOpen)) {
    if (!testTarget) return null
    return (
      <ManualTestModal
        target={testTarget}
        model={modelInput}
        region={regionInput}
        passed={passedInput}
        note={noteInput}
        saving={savingTest}
        onModelChange={setModelInput}
        onRegionChange={setRegionInput}
        onPassedChange={setPassedInput}
        onNoteChange={setNoteInput}
        onOk={() => void saveManualTest()}
        onCancel={closeManualTestModal}
      />
    )
  }

  // 场景 A：无进行中任务，但当前选中账号有已持久化的历史交付记录 → 展示紧凑 1 行交付快捷条
  if (!vtApiState && savedRecordForActive) {
    const verified =
      savedRecordForActive.verificationStatus === 'verified_call' ||
      savedRecordForActive.verificationStatus === 'verified_manual'
    const syncing = savedRecordForActive.verificationStatus === 'created_syncing'
    return (
      <>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '5px 12px',
            background: 'var(--cd-surface-2)',
            borderBottom: '1px solid var(--cd-border)',
            fontSize: 12,
            flexShrink: 0,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
            <span
              className="cd-mini-tag"
              style={
                verified
                  ? { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                  : syncing
                    ? { background: 'var(--cd-amber-soft)', color: 'var(--cd-amber)' }
                    : { background: 'var(--cd-brand-soft)', color: 'var(--cd-brand)' }
              }
            >
              {verified
                ? t('vtApi.status.verified_call')
                : syncing
                  ? t('vtApi.status.created_syncing')
                  : t('vtApi.status.created')}
            </span>
            <span className="cd-mono" style={{ fontWeight: 600 }}>
              {savedRecordForActive.projectId}
            </span>
            <span style={{ color: 'var(--cd-text-muted)' }}>
              {savedRecordForActive.displayName}
              {savedRecordForActive.maskedId ? ` (${savedRecordForActive.maskedId})` : ''}
            </span>
            {savedRecordForActive.boundServiceAccount && (
              <span
                className="cd-mono"
                style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}
                title="绑定服务账号"
              >
                SA: {savedRecordForActive.boundServiceAccount}
              </span>
            )}
            <span className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-text-faint)' }}>
              {fmtTime(savedRecordForActive.createdAt)}
            </span>
            {savedRecordForActive.callTest ? (
              <span
                className="cd-mono"
                style={{
                  fontSize: 11,
                  color: savedRecordForActive.callTest.passed ? 'var(--cd-green)' : 'var(--cd-amber)'
                }}
              >
                · {savedRecordForActive.callTest.model} ({savedRecordForActive.callTest.region}) ·{' '}
                {savedRecordForActive.callTest.summary}
              </span>
            ) : savedRecordForActive.manualTest ? (
              <span style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}>
                · {savedRecordForActive.manualTest.model} ({savedRecordForActive.manualTest.region})
              </span>
            ) : null}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              style={{ height: 22, fontSize: 11, padding: '0 8px' }}
              onClick={() => void openVtApiKeyDetails(savedRecordForActive.sessionId)}
            >
              🔑 {t('vtApi.actions.openKeyDetails')}
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, fontSize: 11, padding: '0 8px' }}
              onClick={() => openManualTestModal(savedRecordForActive)}
            >
              🧪 {t('vtApi.actions.recordManualTest')}
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, fontSize: 11, padding: '0 8px' }}
              title="收起本栏释放右侧浏览器高度（可随时点顶栏「📦 凭证」或左侧 VT 徽标重新展开）"
              onClick={() => setVtCredBarOpen(false)}
            >
              ▴ 收起
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, fontSize: 11, padding: '0 6px', color: 'var(--cd-text-muted)' }}
              title="清除本条 VT Key 历史显示记录（不会删除 Google 控制台上的实际密钥）"
              onClick={() =>
                void removeVtApiRecord(savedRecordForActive.sessionId).then((res) => {
                  if (res.ok) message.success('已清除本条 VT Key 历史记录')
                  else if (res.error) message.warning(res.error)
                })
              }
            >
              ×
            </button>
          </div>
        </div>

        <ManualTestModal
          target={testTarget}
          model={modelInput}
          region={regionInput}
          passed={passedInput}
          note={noteInput}
          saving={savingTest}
          onModelChange={setModelInput}
          onRegionChange={setRegionInput}
          onPassedChange={setPassedInput}
          onNoteChange={setNoteInput}
          onOk={() => void saveManualTest()}
          onCancel={closeManualTestModal}
        />
      </>
    )
  }

  // 场景 B：当前存在活动/暂停/刚完成的 VT API 任务
  const st = vtApiState!
  const stepIdx = Math.max(0, STEP_ORDER.indexOf(st.currentStep))
  const isRunning =
    st.status === 'locking_session' ||
    st.status === 'selecting_project' ||
    st.status === 'checking_readiness' ||
    st.status === 'handling_policy' ||
    st.status === 'creating_key' ||
    st.status === 'verifying_readback' ||
    st.status === 'checking_sa_permission' ||
    st.status === 'granting_sa_role' ||
    st.status === 'testing_call'
  const isPaused = st.status === 'paused'
  const isVerified = st.status === 'verified_call' || st.status === 'verified_manual'
  const isDelivered =
    st.status === 'created' ||
    st.status === 'created_syncing' ||
    isVerified
  const isError = st.status === 'failed'

  const borderTint = isPaused
    ? 'var(--cd-amber)'
    : isError
      ? 'var(--cd-red)'
      : isVerified
        ? 'var(--cd-green)'
        : 'var(--cd-brand)'

  const bgTint = isPaused
    ? 'var(--cd-amber-soft)'
    : isError
      ? 'var(--cd-red-soft)'
      : isVerified
        ? 'var(--cd-green-soft)'
        : 'var(--cd-brand-soft)'

  const runAction = async (fn: () => Promise<{ ok: boolean; error?: string }>): Promise<void> => {
    setBusyAction(true)
    try {
      const res = await fn()
      if (!res.ok && res.error) message.warning(res.error)
    } finally {
      setBusyAction(false)
    }
  }

  return (
    <>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          padding: '7px 12px',
          background: bgTint,
          borderBottom: `1px solid ${borderTint}`,
          fontSize: 12,
          flexShrink: 0
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
            <strong style={{ color: borderTint }}>
              {isRunning
                ? '⚡ VT API 执行中'
                : isPaused
                  ? '⏸ VT API 已暂停'
                  : isVerified
                    ? '✅ VT API 已测通'
                    : isDelivered
                      ? '🔑 VT API 已创建'
                      : '⏹ VT API'}
            </strong>
            <span className="cd-mono" style={{ fontWeight: 600 }}>
              {st.accountName}
            </span>
            {st.loggedInEmail && (
              <span
                className="cd-mini-tag cd-mono"
                style={{ background: 'rgba(59,130,246,0.18)', color: 'var(--cd-text)' }}
                title="右上角核对到的 Google 登录邮箱"
              >
                邮箱: {st.loggedInEmail}
              </span>
            )}
            {st.projectId && (
              <span
                className="cd-mini-tag cd-mono"
                style={{ background: 'rgba(0,0,0,0.16)', color: 'var(--cd-text)' }}
              >
                项目: {st.projectId}
              </span>
            )}
            {(st.boundServiceAccount || st.credential?.boundServiceAccount || st.expectedServiceAccount) && (
              <span
                className="cd-mini-tag cd-mono"
                style={{ background: 'rgba(0,0,0,0.16)', color: 'var(--cd-text)' }}
                title="Key 绑定的 vertex-express 服务账号邮箱"
              >
                SA: {st.boundServiceAccount || st.credential?.boundServiceAccount || st.expectedServiceAccount}
              </span>
            )}
            <span className="cd-mini-tag" style={{ background: 'rgba(0,0,0,0.14)' }}>
              {t(`vtApi.status.${st.status}`)}
            </span>

            {/* 6 步进度节点 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
              {STEP_ORDER.map((stepId, idx) => {
                const done = isDelivered ? true : idx < stepIdx
                const current = !isDelivered && idx === stepIdx
                return (
                  <span
                    key={stepId}
                    style={{
                      fontSize: 10.5,
                      padding: '1px 6px',
                      borderRadius: 999,
                      border: current ? `1px solid ${borderTint}` : '1px solid transparent',
                      background: done
                        ? 'rgba(34,197,94,0.22)'
                        : current
                          ? 'rgba(59,130,246,0.22)'
                          : 'rgba(128,128,128,0.14)',
                      color: done ? 'var(--cd-green)' : current ? 'var(--cd-text)' : 'var(--cd-text-faint)',
                      fontWeight: current ? 600 : 400
                    }}
                  >
                    {idx + 1}.{t(`vtApi.steps.${stepId}`)}
                  </span>
                )
              })}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {isPaused && st.canResume && (
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                disabled={busyAction}
                onClick={() => void runAction(() => resumeVtApi(st.taskId))}
              >
                ▶ {t('vtApi.actions.resume')}
              </button>
            )}
            {st.canRetryCreate && (
              <button
                type="button"
                className="cd-btn cd-btn-soft"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                disabled={busyAction}
                onClick={() => void runAction(() => retryVtApiCreate(st.taskId))}
              >
                🔁 {t('vtApi.actions.retryCreate')}
              </button>
            )}
            {st.canReverify && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                disabled={busyAction}
                onClick={() => void runAction(() => reverifyVtApi(st.taskId))}
              >
                🔍 {t('vtApi.actions.reverify')}
              </button>
            )}
            {st.credential && (
              <>
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                  onClick={() => void openVtApiKeyDetails(st.sessionId)}
                >
                  🔑 {t('vtApi.actions.openKeyDetails')}
                </button>
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                  onClick={() => openManualTestModal(st.credential!)}
                >
                  🧪 {t('vtApi.actions.recordManualTest')}
                </button>
              </>
            )}
            {(isRunning || isPaused) && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                disabled={busyAction}
                onClick={() => void runAction(() => cancelVtApi(st.taskId))}
              >
                ⏹ {t('vtApi.actions.stop')}
              </button>
            )}
            {!isRunning && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 8px' }}
                onClick={() => {
                  setVtCredBarOpen(false)
                  void dismissVtApi()
                }}
              >
                {t('vtApi.actions.close')}
              </button>
            )}
          </div>
        </div>

        {/* 诊断卡片 1：组织策略拦截（严格区分于建 Key IAM 缺权） */}
        {st.policyBlockInfo && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              padding: '6px 9px',
              borderRadius: 6,
              background: 'rgba(0,0,0,0.18)',
              border: '1px solid rgba(245,158,11,0.42)',
              fontSize: 11.5,
              userSelect: 'text'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ color: 'var(--cd-amber)' }}>组织策略拦截（需授权管理员处理）</strong>
              <span className="cd-mono">项目 ID: {st.policyBlockInfo.projectId}</span>
              <span className="cd-mono">策略: {st.policyBlockInfo.constraintName}</span>
              {st.policyBlockInfo.loggedInEmail && (
                <span className="cd-mono">当前邮箱: {st.policyBlockInfo.loggedInEmail}</span>
              )}
            </div>
            <div style={{ color: 'var(--cd-text-muted)', lineHeight: 1.45 }}>
              处理要求：在目标项目保留强制执行，在 <span className="cd-mono">allowedServices</span> 保留现有项（
              <span className="cd-mono">
                {st.policyBlockInfo.existingAllowedServices.length > 0
                  ? st.policyBlockInfo.existingAllowedServices.join(', ')
                  : '保留原有允许服务'}
              </span>
              ）并追加 <span className="cd-mono">{st.policyBlockInfo.serviceToAppend}</span>；临时授予组织政策管理员改完撤回后，点「继续」。
            </div>
          </div>
        )}

        {/* 诊断卡片 2：建 Key 所需的 IAM 权限不足（企业子邮箱补权清单） */}
        {st.keyCreationIamCheck && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              padding: '6px 9px',
              borderRadius: 6,
              background: 'rgba(0,0,0,0.18)',
              border: '1px solid rgba(239,68,68,0.42)',
              fontSize: 11.5,
              userSelect: 'text'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ color: 'var(--cd-red)' }}>建 Key IAM 权限不足（非组织策略拦截）</strong>
              <span className="cd-mono">项目 ID: {st.keyCreationIamCheck.projectId}</span>
              {st.keyCreationIamCheck.loggedInEmail && (
                <span className="cd-mono">登录邮箱: {st.keyCreationIamCheck.loggedInEmail}</span>
              )}
              <span className="cd-mono">绑定 SA: {st.keyCreationIamCheck.targetServiceAccount}</span>
            </div>
            <div style={{ color: 'var(--cd-text-muted)', lineHeight: 1.45 }}>
              项目级补齐：<span className="cd-mono">{st.keyCreationIamCheck.requiredProjectRoles.join(' · ')}</span>
              ；仅在 <span className="cd-mono">{st.keyCreationIamCheck.targetServiceAccount}</span> 上授予：
              <span className="cd-mono">{st.keyCreationIamCheck.requiredSaRoles.join(' · ')}</span>。补权后点「继续」。
            </div>
          </div>
        )}

        {/* 绑定服务账号缺少调用权限时的显式授权对象摘要（保留向后兼容） */}
        {st.saPermissionCheck && !st.saPermissionCheck.hasPredictPermission && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              padding: '5px 8px',
              borderRadius: 6,
              background: 'rgba(0,0,0,0.16)',
              border: '1px solid rgba(245,158,11,0.35)',
              fontSize: 11.5,
              userSelect: 'text'
            }}
          >
            <strong style={{ color: 'var(--cd-amber)' }}>
              Key 已创建，绑定服务账号缺少 Vertex 调用权限
            </strong>
            <span className="cd-mono">项目 ID: {st.saPermissionCheck.projectId}</span>
            <span className="cd-mono">服务账号: {st.saPermissionCheck.serviceAccountEmail}</span>
            <span className="cd-mono" style={{ color: 'var(--cd-text-muted)' }}>
              需补授: {st.saPermissionCheck.recommendedRole}（{st.saPermissionCheck.requiredPermission}）
            </span>
            {st.saPermissionCheck.probeSummary && (
              <span className="cd-mono" style={{ color: 'var(--cd-amber)' }}>
                · {st.saPermissionCheck.probeSummary}
              </span>
            )}
          </div>
        )}

        {/* 进度提示 / 暂停原因 / 交付元数据（严禁展示密钥正文） */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            fontSize: 11.5,
            color: 'var(--cd-text-muted)',
            flexWrap: 'wrap'
          }}
        >
          <span style={{ userSelect: 'text' }}>{st.statusMessage}</span>
          {st.credential && (
            <span className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-text)' }}>
              密钥名: {st.credential.displayName}
              {st.credential.maskedId ? ` · ${st.credential.maskedId}` : ''} · 限制:{' '}
              {st.credential.restrictionSummary}
              {st.credential.callTest
                ? ` · 单测: ${st.credential.callTest.model}(${st.credential.callTest.region}) ${st.credential.callTest.summary}`
                : ''}{' '}
              · 创建于 {fmtTime(st.credential.createdAt)}
            </span>
          )}
        </div>
      </div>

      <ManualTestModal
        target={testTarget}
        model={modelInput}
        region={regionInput}
        passed={passedInput}
        note={noteInput}
        saving={savingTest}
        onModelChange={setModelInput}
        onRegionChange={setRegionInput}
        onPassedChange={setPassedInput}
        onNoteChange={setNoteInput}
        onOk={() => void saveManualTest()}
        onCancel={closeManualTestModal}
      />
    </>
  )
}

function ManualTestModal(props: {
  target: VtApiCredentialRecord | null
  model: string
  region: string
  passed: boolean
  note: string
  saving: boolean
  onModelChange: (v: string) => void
  onRegionChange: (v: string) => void
  onPassedChange: (v: boolean) => void
  onNoteChange: (v: string) => void
  onOk: () => void
  onCancel: () => void
}): React.JSX.Element {
  return (
    <Modal
      open={props.target !== null}
      title={props.target ? `记录联通单测：${props.target.projectId}` : '记录联通单测'}
      confirmLoading={props.saving}
      onOk={props.onOk}
      onCancel={props.onCancel}
      okText="保存单测记录"
      cancelText="取消"
      width={460}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ fontSize: 12, color: 'var(--cd-text-muted)' }}>
          首版严格区分「已创建」与「已测通」。请在外部中转或终端使用 Google 原生复制的 API Key 单测一次后在此登记结论（切勿粘贴 API Key 明文）：
        </div>
        <div>
          <div style={{ fontSize: 12, marginBottom: 4 }}>测试模型</div>
          <Input value={props.model} onChange={(e) => props.onModelChange(e.target.value)} />
        </div>
        <div>
          <div style={{ fontSize: 12, marginBottom: 4 }}>区域映射字段</div>
          <Input value={props.region} onChange={(e) => props.onRegionChange(e.target.value)} />
        </div>
        <div>
          <div style={{ fontSize: 12, marginBottom: 4 }}>单测结论</div>
          <Radio.Group value={props.passed} onChange={(e) => props.onPassedChange(Boolean(e.target.value))}>
            <Radio value={true}>✅ 已测通</Radio>
            <Radio value={false}>❌ 未通过</Radio>
          </Radio.Group>
        </div>
        <div>
          <div style={{ fontSize: 12, marginBottom: 4 }}>备注（可选，请勿填密钥）</div>
          <Input
            value={props.note}
            onChange={(e) => props.onNoteChange(e.target.value)}
            placeholder="例如：首响正常 / 配额受限…"
          />
        </div>
      </div>
    </Modal>
  )
}
