// Vertex 服务账号 JSON 创建与下载：工作台进度条与多项目交付卡片
// 停靠在 GoogleQuickBar / VtApiTaskBar 下方、WebContentsView 上方，绝不遮挡右侧 Google Cloud 操作画面。
// 严守红线：仅展示非敏感元数据（type: service_account、项目 ID、服务账号邮箱、真实文件名与路径、单次调用状态），绝不触碰私钥明文。

import { useEffect, useState } from 'react'
import { App as AntdApp, Input, Modal } from 'antd'
import {
  VT_SA_DEFAULT_CALL_MODEL,
  VT_SA_DEFAULT_CALL_REGION,
  type VtSaCredentialRecord,
  type VtSaStepId
} from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useT } from '../../i18n'
import { useCloudDockStore } from '../store'

const STEP_ORDER: readonly VtSaStepId[] = [
  'lock_target',
  'precheck_sa',
  'check_policy',
  'prepare_and_create',
  'verify_and_deliver',
  'verify_call'
]

function fmtTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function VtSaTaskBar(): React.JSX.Element | null {
  const t = useT()
  const { message } = AntdApp.useApp()
  const activeSession = useSessionsStore((s) => s.sessions.find((x) => x.id === s.activeId) ?? null)

  const vtSaState = useCloudDockStore((s) => s.vtSaState)
  const vtSaRecords = useCloudDockStore((s) => s.vtSaRecords)
  const resumeVtSa = useCloudDockStore((s) => s.resumeVtSa)
  const recheckVtSaReadback = useCloudDockStore((s) => s.recheckVtSaReadback)
  const cancelVtSa = useCloudDockStore((s) => s.cancelVtSa)
  const dismissVtSa = useCloudDockStore((s) => s.dismissVtSa)
  const revealVtSaInFinder = useCloudDockStore((s) => s.revealVtSaInFinder)
  const openVtSaOutputDir = useCloudDockStore((s) => s.openVtSaOutputDir)
  const openVtSaKeysConsole = useCloudDockStore((s) => s.openVtSaKeysConsole)
  const testVtSaCall = useCloudDockStore((s) => s.testVtSaCall)
  const removeVtSaRecord = useCloudDockStore((s) => s.removeVtSaRecord)
  const clearVtSaRecords = useCloudDockStore((s) => s.clearVtSaRecords)
  const pruneMissingVtSa = useCloudDockStore((s) => s.pruneMissingVtSa)
  const setOverlayModalOpen = useCloudDockStore((s) => s.setOverlayModalOpen)
  const vtCredBarOpen = useCloudDockStore((s) => s.vtCredBarOpen)
  const setVtCredBarOpen = useCloudDockStore((s) => s.setVtCredBarOpen)

  const [busyAction, setBusyAction] = useState(false)
  const [testTarget, setTestTarget] = useState<VtSaCredentialRecord | null>(null)
  const [regionInput, setRegionInput] = useState(VT_SA_DEFAULT_CALL_REGION)
  const [modelInput, setModelInput] = useState(VT_SA_DEFAULT_CALL_MODEL)
  const [runningTest, setRunningTest] = useState(false)
  const [pruning, setPruning] = useState(false)
  const [confirmClearSessionId, setConfirmClearSessionId] = useState<string | null>(null)

  // 组件卸载时兜底释放弹窗占用，防止右侧浏览器视图永久停在收起态
  useEffect(() => {
    return () => {
      setOverlayModalOpen(false, 'vt-sa')
    }
  }, [setOverlayModalOpen])

  // 每次展开历史 JSON 栏时，自动检测磁盘上被删掉的本地文件并移除对应僵尸记录
  const activeSessionId = activeSession?.id ?? null
  useEffect(() => {
    if (!vtCredBarOpen || vtSaState || !activeSessionId) return
    const existing = useCloudDockStore.getState().vtSaRecords[activeSessionId]
    if (!existing || existing.length === 0) return
    void pruneMissingVtSa(activeSessionId)
  }, [vtCredBarOpen, vtSaState, activeSessionId, pruneMissingVtSa])

  const openCallTestModal = (rec: VtSaCredentialRecord): void => {
    setTestTarget(rec)
    setRegionInput(rec.callTest?.region || VT_SA_DEFAULT_CALL_REGION)
    setModelInput(rec.callTest?.model || VT_SA_DEFAULT_CALL_MODEL)
    setOverlayModalOpen(true, 'vt-sa')
  }

  const closeCallTestModal = (): void => {
    if (runningTest) return
    setTestTarget(null)
    setOverlayModalOpen(false, 'vt-sa')
  }

  const executeCallTest = async (): Promise<void> => {
    if (!testTarget) return
    setRunningTest(true)
    try {
      const res = await testVtSaCall({
        sessionId: testTarget.sessionId,
        filePath: testTarget.filePath,
        region: regionInput.trim() || VT_SA_DEFAULT_CALL_REGION,
        model: modelInput.trim() || VT_SA_DEFAULT_CALL_MODEL
      })
      if (!res.ok) {
        message.warning(res.error || '发起单次调用验证失败')
      } else if (res.record?.callTest?.passed) {
        message.success(`单次 Vertex 调用已测通（${res.record.callTest.summary}）`)
        setTestTarget(res.record)
      } else if (res.record?.callTest) {
        message.warning(`调用未通过 [${res.record.callTest.category}]：${res.record.callTest.summary}`)
        setTestTarget(res.record)
      }
    } finally {
      setRunningTest(false)
    }
  }

  const handleReveal = async (rec: VtSaCredentialRecord): Promise<void> => {
    const res = await revealVtSaInFinder({ sessionId: rec.sessionId, filePath: rec.filePath })
    if (!res.ok && res.error) {
      message.warning(res.error)
      if (res.error.includes('本地文件不存在')) {
        void pruneMissingVtSa(rec.sessionId)
      }
    }
  }

  const handleOpenDir = async (sessionId: string, dirPath: string): Promise<void> => {
    const res = await openVtSaOutputDir({ sessionId, dirPath })
    if (!res.ok && res.error) message.warning(res.error)
  }

  const handlePruneNow = async (sessionId: string): Promise<void> => {
    setPruning(true)
    try {
      const res = await pruneMissingVtSa(sessionId)
      if (!res.ok) {
        message.warning(res.error || '同步本地 JSON 状态失败')
      } else if (res.removedCount > 0) {
        message.success(`已自动清理 ${res.removedCount} 条本地已删的失效 JSON 记录`)
      } else {
        message.info(`当前 ${res.remainingCount} 份 JSON 文件均在磁盘上正常存在`)
      }
    } finally {
      setPruning(false)
    }
  }

  const handleRemoveOne = async (rec: VtSaCredentialRecord, trashLocalFile: boolean): Promise<void> => {
    const res = await removeVtSaRecord({
      sessionId: rec.sessionId,
      filePath: rec.filePath,
      trashLocalFile
    })
    if (res.ok) {
      message.success(
        trashLocalFile
          ? `已将 ${rec.fileName} 移入废纸篓并移除记录`
          : `已移出记录：${rec.fileName}（本地文件保留）`
      )
    } else if (res.error) {
      message.warning(res.error)
    }
  }

  const handleClearSessionRecords = async (sessionId: string): Promise<void> => {
    if (confirmClearSessionId !== sessionId) {
      setConfirmClearSessionId(sessionId)
      return
    }
    setConfirmClearSessionId(null)
    const res = await clearVtSaRecords({ sessionId })
    if (res.ok) {
      message.success('已清空本号历史 JSON 列表记录（本地文件不受影响）')
    } else if (res.error) {
      message.warning(res.error)
    }
  }

  const savedRecordsForActive =
    !vtSaState && activeSession ? (vtSaRecords[activeSession.id] ?? []) : []

  if (!vtSaState && (savedRecordsForActive.length === 0 || !vtCredBarOpen)) {
    if (!testTarget) return null
    return (
      <CallTestModal
        target={testTarget}
        region={regionInput}
        model={modelInput}
        running={runningTest}
        onRegionChange={setRegionInput}
        onModelChange={setModelInput}
        onRun={() => void executeCallTest()}
        onCancel={closeCallTestModal}
      />
    )
  }

  // 场景 A：当前无在途任务，但该账号已有已校验交付的服务账号 JSON（支持限高滚动、同步已删文件、单条移除与一键收起）
  if (!vtSaState && savedRecordsForActive.length > 0 && activeSession) {
    const verifiedCount = savedRecordsForActive.filter((r) => r.deliveryStatus === 'verified_call').length
    const isConfirmingClear = confirmClearSessionId === activeSession.id
    return (
      <>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: '5px 12px',
            background: 'var(--cd-surface-2)',
            borderBottom: '1px solid var(--cd-border)',
            fontSize: 12,
            flexShrink: 0
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingBottom: 2
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--cd-text-sec)' }}>
              <strong style={{ color: 'var(--cd-text)' }}>
                📦 本号已交付服务账号 JSON（{savedRecordsForActive.length} 份）
              </strong>
              {verifiedCount > 0 && (
                <span
                  className="cd-mini-tag"
                  style={{ background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }}
                >
                  {verifiedCount} 份已测通
                </span>
              )}
              {savedRecordsForActive.length > 4 && (
                <span style={{ fontSize: 10.5, color: 'var(--cd-text-faint)' }}>
                  （列表可滚动查看全部）
                </span>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 21, fontSize: 10.5, padding: '0 7px' }}
                disabled={pruning}
                title="扫描硬盘：自动清除你已在 Finder / 文件夹中删除的 JSON 记录"
                onClick={() => void handlePruneNow(activeSession.id)}
              >
                {pruning ? '同步中…' : '🔄 同步已删文件'}
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{
                  height: 21,
                  fontSize: 10.5,
                  padding: '0 7px',
                  ...(isConfirmingClear
                    ? {
                        background: 'var(--cd-red-soft)',
                        borderColor: 'var(--cd-red)',
                        color: 'var(--cd-red)'
                      }
                    : {})
                }}
                title="清空本号界面上的历史 JSON 记录（不会删除磁盘上的本地文件）"
                onBlur={() => setConfirmClearSessionId(null)}
                onClick={() => void handleClearSessionRecords(activeSession.id)}
              >
                {isConfirmingClear ? '再点确认清空' : '清空记录'}
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 21, fontSize: 11, padding: '0 8px' }}
                title="收起本栏释放右侧浏览器高度（可随时点顶栏「📦 JSON」或左侧 JSON 徽标重新展开）"
                onClick={() => setVtCredBarOpen(false)}
              >
                ▴ 收起
              </button>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              maxHeight: 148,
              overflowY: 'auto',
              paddingRight: savedRecordsForActive.length > 4 ? 4 : 0
            }}
          >
            {savedRecordsForActive.map((rec) => {
              const verified = rec.deliveryStatus === 'verified_call'
              return (
                <div
                  key={rec.filePath}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                    <span
                      className="cd-mini-tag"
                      style={
                        verified
                          ? { background: 'var(--cd-green-soft)', color: 'var(--cd-green)' }
                          : { background: 'var(--cd-brand-soft)', color: 'var(--cd-brand)' }
                      }
                    >
                      {verified ? t('vtSa.status.verified_call') : t('vtSa.status.downloaded')}
                    </span>
                    <span
                      className="cd-mini-tag cd-mono"
                      style={{ background: 'rgba(139,92,246,0.16)', color: 'var(--cd-purple)' }}
                    >
                      service_account
                    </span>
                    <span className="cd-mono" style={{ fontWeight: 600 }}>
                      {rec.projectId}
                    </span>
                    <span
                      className="cd-mono"
                      style={{ fontSize: 11, color: 'var(--cd-text-muted)' }}
                      title={rec.serviceAccountEmail}
                    >
                      {rec.serviceAccountEmail}
                    </span>
                    <span
                      className="cd-mono"
                      style={{ fontSize: 11, color: 'var(--cd-text-sec)' }}
                      title={rec.filePath}
                    >
                      📄 {rec.fileName}
                    </span>
                    <span className="cd-mono" style={{ fontSize: 10.5, color: 'var(--cd-text-faint)' }}>
                      {fmtTime(rec.createdAt)}
                    </span>
                    {rec.callTest && (
                      <span
                        style={{
                          fontSize: 11,
                          color: rec.callTest.passed ? 'var(--cd-green)' : 'var(--cd-amber)'
                        }}
                        title={rec.callTest.summary}
                      >
                        · {rec.callTest.region}/{rec.callTest.model} ({rec.callTest.httpStatus || 'ERR'},{' '}
                        {rec.callTest.latencyMs}ms)
                      </span>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="cd-btn cd-btn-soft"
                      style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                      title={rec.filePath}
                      onClick={() => void handleReveal(rec)}
                    >
                      📂 {t('vtSa.actions.revealInFinder')}
                    </button>
                    <button
                      type="button"
                      className="cd-btn"
                      style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                      onClick={() => openCallTestModal(rec)}
                    >
                      🧪 {t('vtSa.actions.testCall')}
                    </button>
                    <button
                      type="button"
                      className="cd-btn"
                      style={{ height: 22, fontSize: 11, padding: '0 7px' }}
                      title={t('vtSa.actions.openKeysConsole')}
                      onClick={() =>
                        void openVtSaKeysConsole({
                          sessionId: rec.sessionId,
                          projectId: rec.projectId,
                          serviceAccountEmail: rec.serviceAccountEmail
                        })
                      }
                    >
                      🔑
                    </button>
                    <button
                      type="button"
                      className="cd-btn"
                      style={{ height: 22, fontSize: 11, padding: '0 6px', color: 'var(--cd-text-muted)' }}
                      title="移出记录（仅清理界面记录，保留本地文件；按住 Shift 点击可连同本地文件移入废纸篓）"
                      onClick={(e) => void handleRemoveOne(rec, e.shiftKey)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        <CallTestModal
          target={testTarget}
          region={regionInput}
          model={modelInput}
          running={runningTest}
          onRegionChange={setRegionInput}
          onModelChange={setModelInput}
          onRun={() => void executeCallTest()}
          onCancel={closeCallTestModal}
        />
      </>
    )
  }

  // 场景 B：当前存在活动 / 暂停 / 刚交付的服务账号 JSON 任务
  const st = vtSaState!
  const stepIdx = Math.max(0, STEP_ORDER.indexOf(st.currentStep))
  const isRunning =
    st.status === 'locking_session' ||
    st.status === 'selecting_project' ||
    st.status === 'creating_project' ||
    st.status === 'linking_billing' ||
    st.status === 'checking_readiness' ||
    st.status === 'selecting_service_account' ||
    st.status === 'creating_service_account' ||
    st.status === 'checking_policy' ||
    st.status === 'awaiting_save_path' ||
    st.status === 'creating_key' ||
    st.status === 'downloading_key' ||
    st.status === 'verifying_file' ||
    st.status === 'testing_calls'
  const isPaused = st.status === 'paused' || st.status === 'pending_readback'
  const isDelivered = st.status === 'downloaded' || st.status === 'verified_call'
  const isError = st.status === 'failed' || st.status === 'key_created_file_missing'

  const borderTint = isPaused
    ? 'var(--cd-amber)'
    : isError
      ? 'var(--cd-red)'
      : isDelivered
        ? 'var(--cd-green)'
        : 'var(--cd-purple)'

  const bgTint = isPaused
    ? 'var(--cd-amber-soft)'
    : isError
      ? 'var(--cd-red-soft)'
      : isDelivered
        ? 'var(--cd-green-soft)'
        : 'rgba(139, 92, 246, 0.12)'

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
                ? st.mode === 'auto_batch'
                  ? `🚀 全自动 JSON (${st.deliveredCredentials.length}/${st.targetCount})`
                  : '📦 服务账号 JSON 执行中'
                : isPaused
                  ? '⏸ 服务账号 JSON 待处理'
                  : isDelivered
                    ? st.mode === 'auto_batch'
                      ? `✅ 已全自动交付 ${st.deliveredCredentials.length} 份 JSON`
                      : '✅ 服务账号 JSON 已交付'
                    : isError
                      ? '⚠ 服务账号 JSON 需人工核对'
                      : '⏹ 服务账号 JSON'}
            </strong>
            <span className="cd-mono" style={{ fontWeight: 600 }}>
              {st.accountName}
            </span>
            {st.mode === 'auto_batch' && (
              <span
                className="cd-mini-tag cd-mono"
                style={{ background: 'rgba(139,92,246,0.2)', color: 'var(--cd-purple)' }}
              >
                项目 {Math.min(st.currentIndex, st.targetCount)}/{st.targetCount}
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
            {st.serviceAccountEmail && (
              <span
                className="cd-mini-tag cd-mono"
                style={{ background: 'rgba(0,0,0,0.14)', color: 'var(--cd-text-sec)' }}
              >
                SA: {st.serviceAccountEmail}
              </span>
            )}
            <span className="cd-mini-tag" style={{ background: 'rgba(0,0,0,0.14)' }}>
              {t(`vtSa.status.${st.status}`)}
            </span>

            {/* 6 步进度节点 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
              {STEP_ORDER.map((stepId, idx) => {
                const done = isDelivered ? idx <= 4 || st.status === 'verified_call' : idx < stepIdx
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
                          ? 'rgba(139,92,246,0.24)'
                          : 'rgba(128,128,128,0.14)',
                      color: done ? 'var(--cd-green)' : current ? 'var(--cd-text)' : 'var(--cd-text-faint)',
                      fontWeight: current ? 600 : 400
                    }}
                  >
                    {idx + 1}.{t(`vtSa.steps.${stepId}`)}
                  </span>
                )
              })}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {st.status === 'paused' && st.canResume && (
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                disabled={busyAction}
                onClick={() => void runAction(() => resumeVtSa(st.taskId))}
              >
                ▶ {t('vtSa.actions.resume')}
              </button>
            )}
            {st.canRecheckReadback && (
              <button
                type="button"
                className="cd-btn cd-btn-soft"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                disabled={busyAction}
                onClick={() => void runAction(() => recheckVtSaReadback(st.taskId))}
              >
                🔍 {t('vtSa.actions.recheckReadback')}
              </button>
            )}
            {st.outputDir && st.deliveredCredentials.length > 0 && (
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                onClick={() => void handleOpenDir(st.sessionId, st.outputDir!)}
              >
                📂 打开 {st.deliveredCredentials.length} 份 JSON 文件夹
              </button>
            )}
            {st.credential && st.mode !== 'auto_batch' && (
              <>
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                  onClick={() => void handleReveal(st.credential!)}
                >
                  📂 {t('vtSa.actions.revealInFinder')}
                </button>
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                  onClick={() => openCallTestModal(st.credential!)}
                >
                  🧪 {t('vtSa.actions.testCall')}
                </button>
              </>
            )}
            {(st.consoleKeysUrl || st.projectId) && !isRunning && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                onClick={() =>
                  void openVtSaKeysConsole({
                    sessionId: st.sessionId,
                    projectId: st.projectId ?? undefined,
                    serviceAccountEmail: st.serviceAccountEmail ?? undefined
                  })
                }
              >
                🔑 {t('vtSa.actions.openKeysConsole')}
              </button>
            )}
            {(isRunning || st.status === 'paused') && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                disabled={busyAction}
                onClick={() => void runAction(() => cancelVtSa(st.taskId))}
              >
                ⏹ {t('vtSa.actions.stop')}
              </button>
            )}
            {!isRunning && (
              <button
                type="button"
                className="cd-btn"
                style={{ height: 24, fontSize: 11, padding: '0 9px' }}
                onClick={() => {
                  setVtCredBarOpen(false)
                  void dismissVtSa()
                }}
              >
                {t('vtSa.actions.close')}
              </button>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5, color: 'var(--cd-text-sec)' }}>
          <div>{st.statusMessage}</div>
          {st.deliveredCredentials.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2 }}>
              {st.deliveredCredentials.map((rec, i) => (
                <div
                  key={rec.filePath}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '3px 8px',
                    borderRadius: 6,
                    background: 'rgba(0,0,0,0.14)',
                    flexWrap: 'wrap'
                  }}
                >
                  <div
                    className="cd-mono"
                    style={{ fontSize: 11, color: 'var(--cd-text)', wordBreak: 'break-all', minWidth: 0 }}
                  >
                    #{i + 1} · {rec.projectId} · 📄 {rec.filePath}
                    {rec.callTest && (
                      <span
                        style={{
                          marginLeft: 8,
                          color: rec.callTest.passed ? 'var(--cd-green)' : 'var(--cd-amber)'
                        }}
                      >
                        [{rec.callTest.passed ? `✅ ${rec.callTest.httpStatus} ${rec.callTest.latencyMs}ms` : `⚠ ${rec.callTest.category}`}]
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="cd-btn cd-btn-soft"
                      style={{ height: 21, fontSize: 10.5, padding: '0 7px' }}
                      onClick={() => void handleReveal(rec)}
                    >
                      📂 定位
                    </button>
                    <button
                      type="button"
                      className="cd-btn"
                      style={{ height: 21, fontSize: 10.5, padding: '0 7px' }}
                      onClick={() => openCallTestModal(rec)}
                    >
                      🧪 测通
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {st.policyBlock && (
            <div className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-amber)' }}>
              策略阻断 · 项目：{st.policyBlock.projectId} · 策略 ID：{st.policyBlock.constraintId} ·{' '}
              {st.policyBlock.reason}
            </div>
          )}
          {st.unreceivedKeyId && (
            <div className="cd-mono" style={{ fontSize: 11, color: 'var(--cd-red)' }}>
              控制台新密钥 ID：{st.unreceivedKeyId}（Google 无法重下已有私钥，请处置后显式发起新任务）
            </div>
          )}
        </div>
      </div>

      <CallTestModal
        target={testTarget}
        region={regionInput}
        model={modelInput}
        running={runningTest}
        onRegionChange={setRegionInput}
        onModelChange={setModelInput}
        onRun={() => void executeCallTest()}
        onCancel={closeCallTestModal}
      />
    </>
  )
}

function CallTestModal(props: {
  target: VtSaCredentialRecord | null
  region: string
  model: string
  running: boolean
  onRegionChange: (v: string) => void
  onModelChange: (v: string) => void
  onRun: () => void
  onCancel: () => void
}): React.JSX.Element {
  const rec = props.target
  return (
    <Modal
      open={rec !== null}
      title={rec ? `Vertex 单次调用验证 · ${rec.projectId}` : 'Vertex 单次调用验证'}
      okText={props.running ? '正在调用 Vertex…' : '使用此 JSON 发起单次调用'}
      cancelText="关闭"
      confirmLoading={props.running}
      onOk={props.onRun}
      onCancel={props.onCancel}
      width={500}
    >
      {rec && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div style={{ fontSize: 12, color: 'var(--cd-text-sec)', lineHeight: 1.55 }}>
            主进程将短暂读取已验证的本地服务账号 JSON，通过当前账号隔离网络向目标项目发起 1 次最小 Token 的
            <span className="cd-mono"> generateContent </span>
            调用；私钥不会进入页面或日志。
          </div>

          <div
            className="cd-mono"
            style={{
              fontSize: 11.5,
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--cd-bg-subtle)',
              border: '1px solid var(--cd-border)',
              wordBreak: 'break-all',
              display: 'flex',
              flexDirection: 'column',
              gap: 3
            }}
          >
            <div>文件：{rec.filePath}</div>
            <div>服务账号：{rec.serviceAccountEmail}</div>
            <div>类型：type: service_account</div>
          </div>

          <div style={{ display: 'flex', gap: 10 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 12, marginBottom: 4, color: 'var(--cd-text-muted)' }}>
                区域（Region，如 global / us-central1）
              </div>
              <Input
                value={props.region}
                onChange={(e) => props.onRegionChange(e.target.value)}
                placeholder="global"
              />
            </div>
            <div style={{ flex: 1.3 }}>
              <div style={{ fontSize: 12, marginBottom: 4, color: 'var(--cd-text-muted)' }}>
                模型（Model ID）
              </div>
              <Input
                value={props.model}
                onChange={(e) => props.onModelChange(e.target.value)}
                placeholder="gemini-4-carbon"
              />
            </div>
          </div>

          {rec.callTest && (
            <div
              style={{
                padding: '9px 11px',
                borderRadius: 8,
                fontSize: 12,
                border: `1px solid ${rec.callTest.passed ? 'var(--cd-green)' : 'var(--cd-amber)'}`,
                background: rec.callTest.passed ? 'var(--cd-green-soft)' : 'var(--cd-amber-soft)',
                display: 'flex',
                flexDirection: 'column',
                gap: 4
              }}
            >
              <strong style={{ color: rec.callTest.passed ? 'var(--cd-green)' : 'var(--cd-amber)' }}>
                {rec.callTest.passed
                  ? '✅ 调用已测通'
                  : `⚠ 调用未通过（分类：${rec.callTest.category}）`}
              </strong>
              <div className="cd-mono" style={{ fontSize: 11.5 }}>
                HTTP: {rec.callTest.httpStatus || '网络异常'} · 耗时: {rec.callTest.latencyMs}ms ·
                返回文本: {rec.callTest.returnedText ? '是' : '否'}
              </div>
              <div style={{ fontSize: 11.5, wordBreak: 'break-word' }}>{rec.callTest.summary}</div>
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}
