// 右侧停靠式 2FA（RFC 6238 TOTP）验证器抽屉（极简高效版）
// - 顶部支持直接粘贴密钥即时查码；添加/编辑仅需「2FA 密钥 + 备注」两项
// - 每条卡片紧凑 2 行展示完整信息，单屏高密度展示；超过每页上限自动分页避免海量条目卡顿
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Input, Modal, Select } from 'antd'
import type { TwoFaAlgorithm, TwoFaLiveItem } from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'

type FormMode = 'closed' | 'single' | 'batch'

function fuzzyMatchText(haystack: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const h = haystack.toLowerCase()
  const tokens = q.split(/\s+/).filter(Boolean)
  for (const tok of tokens) {
    if (h.includes(tok)) continue
    let ti = 0
    for (let hi = 0; hi < h.length && ti < tok.length; hi += 1) {
      if (h[hi] === tok[ti]) ti += 1
    }
    if (ti < tok.length) return false
  }
  return true
}

function formatOtpCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`
  return code
}

/** 将历史/新条目统一归并成单行可读备注名（兼容已有 issuer / label / note 数据不丢字） */
function getCardDisplayTitle(item: TwoFaLiveItem): string {
  const parts: string[] = []
  const pushUnique = (val: string): void => {
    const clean = val.trim()
    if (!clean || clean === '未分类' || clean === '批量导入' || clean === '未命名账号') return
    if (!parts.includes(clean)) parts.push(clean)
  }
  pushUnique(item.note)
  pushUnique(item.issuer)
  pushUnique(item.label)
  return parts.length > 0 ? parts.join(' · ') : '未命名 2FA'
}

const CountdownRing = memo(function CountdownRing({
  sec,
  periodSec
}: {
  sec: number
  periodSec: number
}): React.JSX.Element {
  const safePeriodSec = Math.max(1, periodSec)
  const clampedSec = Math.max(1, Math.min(safePeriodSec, sec))
  const ratio = clampedSec / safePeriodSec
  const radius = 9.5
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - ratio)
  const toneClass = clampedSec <= 4 ? 'urgent' : clampedSec <= 7 ? 'warn' : 'normal'

  return (
    <div className={`cd-twofa-ring compact ${toneClass}`} title={`距离下次刷新剩余 ${clampedSec} 秒`}>
      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
        <circle className="cd-twofa-ring-bg" cx="12" cy="12" r={radius} />
        <circle
          className="cd-twofa-ring-fg"
          cx="12"
          cy="12"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 12 12)"
        />
      </svg>
      <span className="cd-twofa-ring-num cd-num">{clampedSec}</span>
    </div>
  )
})

export default function TwoFaDrawer(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const items = useCloudDockStore((s) => s.twoFaItems)
  const runningBrowsers = useCloudDockStore((s) => s.runningBrowsers)
  const setTwoFaDrawerOpen = useCloudDockStore((s) => s.setTwoFaDrawerOpen)
  const refreshTwoFa = useCloudDockStore((s) => s.refreshTwoFa)
  const previewTwoFa = useCloudDockStore((s) => s.previewTwoFa)
  const createTwoFa = useCloudDockStore((s) => s.createTwoFa)
  const updateTwoFa = useCloudDockStore((s) => s.updateTwoFa)
  const deleteTwoFa = useCloudDockStore((s) => s.deleteTwoFa)
  const revealTwoFaSecret = useCloudDockStore((s) => s.revealTwoFaSecret)
  const batchImportTwoFa = useCloudDockStore((s) => s.batchImportTwoFa)
  const exportTwoFaUris = useCloudDockStore((s) => s.exportTwoFaUris)
  const fillActiveTwoFa = useCloudDockStore((s) => s.fillActiveTwoFa)
  const fillTwoFaCode = useCloudDockStore((s) => s.fillTwoFaCode)
  const focusExternalBrowser = useCloudDockStore((s) => s.focusExternalBrowser)
  const syncFrontmostBrowsers = useCloudDockStore((s) => s.syncFrontmostBrowsers)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)

  const sessions = useSessionsStore((s) => s.sessions)
  const activeSessionId = useSessionsStore((s) => s.activeId)
  const selectSession = useSessionsStore((s) => s.selectSession)

  const [nowMs, setNowMs] = useState(() => Date.now())
  const [search, setSearch] = useState('')
  const [filterMode, setFilterMode] = useState<'all' | 'current' | 'pinned'>('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<20 | 50>(20)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [mismatchFillPending, setMismatchFillPending] = useState<{
    item: TwoFaLiveItem
    boundSessionId: string
    boundName: string
    boundRunning: boolean
    targetSessionId: string
    targetName: string
  } | null>(null)

  // 顶部即时查码区：打开抽屉直接粘贴 2FA 密钥立刻出码，默认自动绑定当前工作台窗口（切换窗口时自动跟随，手动改选/清除则尊重当前选择）
  const [instantInput, setInstantInput] = useState('')
  const [instantNote, setInstantNote] = useState('')
  const [instantSessionOverride, setInstantSessionOverride] = useState<{
    forActiveId: string | null
    value: string | null
  } | null>(null)
  const [instantResult, setInstantResult] = useState<{
    sourceInput: string
    ok: boolean
    issuer: string
    label: string
    secretNormalized: string
    digits: 6 | 8
    period: number
    algorithm: TwoFaAlgorithm
    code: string
    nextCode: string
    windowEndMs: number
    error?: string
  } | null>(null)
  const [savingInstant, setSavingInstant] = useState(false)
  const refreshingInstantRef = useRef(false)

  // 极简内联添加 / 编辑 / 批量导入表单（2FA 密钥 + 备注 + 可选模糊搜索绑定工作台）
  const [formMode, setFormMode] = useState<FormMode>('closed')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [rawInput, setRawInput] = useState('')
  const [loadedSecret, setLoadedSecret] = useState('')
  const [loadedOtpauthUri, setLoadedOtpauthUri] = useState('')
  const [loadingSecret, setLoadingSecret] = useState(false)
  const [secretLoadError, setSecretLoadError] = useState<string | null>(null)
  const [remarkInput, setRemarkInput] = useState('')
  const [bindSessionId, setBindSessionId] = useState<string | null>(null)
  const [previewState, setPreviewState] = useState<{
    sourceInput: string
    ok: boolean
    code: string
    error?: string
  } | null>(null)
  const [saving, setSaving] = useState(false)
  const revealSeqRef = useRef(0)

  const [batchText, setBatchText] = useState('')
  const [importingBatch, setImportingBatch] = useState(false)

  const refreshingRolloverRef = useRef(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 始终显示「填入」按钮；若当前尚无运行中的真内核浏览器，点击时自动复制并明确引导打开账号
  const canFill = true
  const sessionNameMap = useMemo(() => new Map(sessions.map((s) => [s.id, s.name])), [sessions])
  // runningBrowsers[0] 恒为当前最靠前可见/最近切换的右侧真内核浏览器（左切、下拉切换、手动点击右侧窗均实时同步）
  const primaryRunningBrowser = runningBrowsers[0] ?? null
  const primaryRunningName = primaryRunningBrowser
    ? (sessionNameMap.get(primaryRunningBrowser.sessionId) ?? primaryRunningBrowser.sessionId)
    : ''
  const effectiveSessionId = primaryRunningBrowser?.sessionId ?? activeSessionId

  const handleSwitchTargetBrowser = useCallback(
    async (sessionId: string): Promise<void> => {
      if (!sessionId) return
      await selectSession(sessionId).catch(() => undefined)
      await focusExternalBrowser(sessionId).catch(() => false)
    },
    [focusExternalBrowser, selectSession]
  )

  const sessionOptions = useMemo(() => {
    const ordered = activeSessionId
      ? [...sessions].sort((a, b) =>
          a.id === activeSessionId ? -1 : b.id === activeSessionId ? 1 : 0
        )
      : sessions
    return ordered.map((s) => {
      const meta = accountMeta[s.id]
      const email = meta?.email?.trim() || ''
      const suffix = s.id === activeSessionId ? '（当前窗口）' : ''
      return {
        value: s.id,
        label: `${s.name}${suffix}`,
        searchText: `${s.name}${suffix} ${email} ${s.note ?? ''} ${meta?.preferredCountry ?? ''}`
      }
    })
  }, [sessions, accountMeta, activeSessionId])

  useEffect(() => {
    void refreshTwoFa()
    void syncFrontmostBrowsers().catch(() => undefined)
  }, [refreshTwoFa, syncFrontmostBrowsers])

  // 按整秒边界对齐刷新（每秒仅 1 次，避免 250ms 高频重渲染与 60fps 持续 GPU 合成争抢右侧浏览视图）
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const scheduleNext = (): void => {
      const now = Date.now()
      const delayMs = Math.max(50, 1000 - (now % 1000) + 20)
      timer = setTimeout(() => {
        setNowMs(Date.now())
        scheduleNext()
      }, delayMs)
    }
    scheduleNext()
    return () => {
      if (timer) clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (items.length === 0) return
    const expired = items.some((item) => nowMs >= item.windowEndMs)
    if (expired && !refreshingRolloverRef.current) {
      refreshingRolloverRef.current = true
      void refreshTwoFa().finally(() => {
        refreshingRolloverRef.current = false
      })
    }
  }, [items, nowMs, refreshTwoFa])

  // 顶部即时查码解析与自动跨周期续期
  useEffect(() => {
    const trimmed = instantInput.trim()
    if (!trimmed) return
    let cancelled = false
    const timer = setTimeout(() => {
      void previewTwoFa({ rawInput: trimmed }).then((res) => {
        if (cancelled) return
        setInstantResult({ sourceInput: trimmed, ...res })
      })
    }, 80)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [instantInput, previewTwoFa])

  const activeInstant =
    instantInput.trim() && instantResult?.sourceInput === instantInput.trim() ? instantResult : null

  useEffect(() => {
    if (!activeInstant?.ok) return
    if (nowMs >= activeInstant.windowEndMs && !refreshingInstantRef.current) {
      refreshingInstantRef.current = true
      const trimmed = activeInstant.sourceInput
      void previewTwoFa({ rawInput: trimmed })
        .then((res) => {
          setInstantResult((prev) =>
            prev?.sourceInput === trimmed ? { sourceInput: trimmed, ...res } : prev
          )
        })
        .finally(() => {
          refreshingInstantRef.current = false
        })
    }
  }, [activeInstant, nowMs, previewTwoFa])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [])

  const resetSingleForm = useCallback((): void => {
    revealSeqRef.current += 1
    setEditingId(null)
    setRawInput('')
    setLoadedSecret('')
    setLoadedOtpauthUri('')
    setLoadingSecret(false)
    setSecretLoadError(null)
    setRemarkInput('')
    setBindSessionId(null)
    setPreviewState(null)
  }, [])

  const closeForm = useCallback((): void => {
    resetSingleForm()
    setFormMode('closed')
  }, [resetSingleForm])

  // Esc：先关闭表单，再关闭抽屉
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (formMode !== 'closed') {
        closeForm()
      } else {
        setTwoFaDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [formMode, closeForm, setTwoFaDrawerOpen])

  // 添加表单实时校验码预览
  useEffect(() => {
    if (formMode !== 'single') return
    const trimmed = rawInput.trim()
    if (!trimmed) return
    let cancelled = false
    const timer = setTimeout(() => {
      void previewTwoFa({ rawInput: trimmed }).then((res) => {
        if (cancelled) return
        if (res.ok) {
          setPreviewState({ sourceInput: trimmed, ok: true, code: res.code })
          if (/^otpauth:\/\//i.test(trimmed) && !remarkInput.trim()) {
            const autoName = [
              res.issuer && res.issuer !== '未分类' ? res.issuer : '',
              res.label && res.label !== res.issuer ? res.label : ''
            ]
              .filter(Boolean)
              .join(' · ')
            if (autoName) setRemarkInput(autoName)
          }
        } else {
          setPreviewState({ sourceInput: trimmed, ok: false, code: '', error: res.error })
        }
      })
    }, 120)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [formMode, rawInput, remarkInput, previewTwoFa])

  const activePreview =
    rawInput.trim() && previewState?.sourceInput === rawInput.trim() ? previewState : null

  const openAddSingle = (): void => {
    resetSingleForm()
    setBindSessionId(
      effectiveSessionId && sessions.some((s) => s.id === effectiveSessionId)
        ? effectiveSessionId
        : null
    )
    setFormMode('single')
  }

  const openAddBatch = (): void => {
    resetSingleForm()
    setBatchText('')
    setFormMode('batch')
  }

  const openEditItem = (item: TwoFaLiveItem): void => {
    const seq = ++revealSeqRef.current
    setEditingId(item.id)
    setRawInput('')
    setLoadedSecret('')
    setLoadedOtpauthUri('')
    setSecretLoadError(null)
    setLoadingSecret(true)
    setRemarkInput(getCardDisplayTitle(item))
    setBindSessionId(item.sessionId)
    setPreviewState(null)
    setFormMode('single')
    void revealTwoFaSecret(item.id)
      .then((res) => {
        if (revealSeqRef.current !== seq) return
        setLoadingSecret(false)
        if (res.ok && res.secret) {
          setLoadedSecret(res.secret)
          setLoadedOtpauthUri(res.otpauthUri ?? '')
          setRawInput(res.secret)
        } else {
          setSecretLoadError(res.error || '无法读取原密钥')
        }
      })
      .catch(() => {
        if (revealSeqRef.current !== seq) return
        setLoadingSecret(false)
        setSecretLoadError('读取原密钥失败，请重试')
      })
  }

  const handlePasteInstant = async (): Promise<void> => {
    try {
      const text = (await navigator.clipboard.readText()).trim()
      if (!text) {
        message.info('剪贴板为空，请先复制 2FA 密钥或 otpauth:// 链接')
        return
      }
      setInstantInput(text)
    } catch {
      message.warning('无法自动读取剪贴板，请直接按 ⌘V / Ctrl+V 粘贴到输入框')
    }
  }

  const getInstantDisplayOtp = (): { code: string; remainingMs: number } | null => {
    if (!activeInstant?.ok) return null
    const periodMs = activeInstant.period * 1000
    if (nowMs >= activeInstant.windowEndMs) {
      return {
        code: activeInstant.nextCode,
        remainingMs: Math.max(0, activeInstant.windowEndMs + periodMs - nowMs)
      }
    }
    return {
      code: activeInstant.code,
      remainingMs: Math.max(0, activeInstant.windowEndMs - nowMs)
    }
  }

  const flashCopied = (id: string): void => {
    setCopiedId(id)
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = setTimeout(() => setCopiedId(null), 1400)
  }

  const handleCopyInstantCode = async (): Promise<void> => {
    const otp = getInstantDisplayOtp()
    if (!otp) return
    try {
      await navigator.clipboard.writeText(otp.code)
      flashCopied('__instant__')
    } catch {
      message.error('复制失败，请检查剪贴板权限')
    }
  }

  const handleFillInstantCode = async (): Promise<void> => {
    const otp = getInstantDisplayOtp()
    if (!otp) return
    const synced = await syncFrontmostBrowsers().catch(() => runningBrowsers)
    const targetSid = synced[0]?.sessionId ?? primaryRunningBrowser?.sessionId ?? activeSessionId
    const res = await fillTwoFaCode(otp.code, targetSid)
    if (!res.ok) {
      message.error(res.error || '填入失败')
      return
    }
    flashCopied('__instant__')
    if (res.inserted) {
      const targetLabel = targetSid ? (sessionNameMap.get(targetSid) ?? targetSid) : ''
      message.success(
        `已填入${targetLabel ? `「${targetLabel}」` : ''}并复制验证码 ${formatOtpCode(otp.code)}`
      )
    } else if (res.reason === 'no-running-browser') {
      message.info(
        `已复制验证码 ${formatOtpCode(otp.code)}（当前尚未打开真内核浏览器，请先在左侧点击账号打开后再点填入）`
      )
    } else {
      message.info(`已复制验证码 ${formatOtpCode(otp.code)}（当前浏览器页面未找到验证码框，请先点中输入框再点填入）`)
    }
  }

  const resolvedInstantSessionId = useMemo(() => {
    const candidate =
      instantSessionOverride && instantSessionOverride.forActiveId === effectiveSessionId
        ? instantSessionOverride.value
        : effectiveSessionId
    return candidate && sessions.some((s) => s.id === candidate) ? candidate : null
  }, [instantSessionOverride, effectiveSessionId, sessions])

  const handleQuickBindItemToCurrent = async (itemId: string): Promise<void> => {
    if (!itemId || !effectiveSessionId) return
    const targetItem = items.find((x) => x.id === itemId)
    if (!targetItem) return
    const res = await updateTwoFa({ id: itemId, sessionId: effectiveSessionId })
    if (!res.ok) {
      message.error(res.error || '绑定失败')
      return
    }
    const winName = sessionNameMap.get(effectiveSessionId) ?? effectiveSessionId
    message.success(`已将「${getCardDisplayTitle(targetItem)}」绑定到当前窗口「${winName}」并置顶`)
  }

  const handleSaveInstantToVault = async (): Promise<void> => {
    if (!activeInstant?.ok) return
    setSavingInstant(true)
    try {
      const customRemark = instantNote.trim()
      const fallbackLabel =
        customRemark ||
        (activeInstant.label && activeInstant.label !== '未命名账号'
          ? activeInstant.label
          : `密钥 ${activeInstant.secretNormalized.slice(0, 4)}…${activeInstant.secretNormalized.slice(-4)}`)
      const res = await createTwoFa({
        rawInput: activeInstant.sourceInput,
        issuer: customRemark ? '未分类' : activeInstant.issuer || '未分类',
        label: fallbackLabel,
        note: '',
        digits: activeInstant.digits,
        period: activeInstant.period,
        algorithm: activeInstant.algorithm,
        sessionId: resolvedInstantSessionId
      })
      if (!res.ok) {
        message.error(res.error || '保存失败')
        return
      }
      message.success('已加密保存到下方 2FA 列表')
      setInstantInput('')
      setInstantNote('')
      setInstantSessionOverride(null)
      setPage(1)
    } finally {
      setSavingInstant(false)
    }
  }

  const getDisplayOtp = (item: TwoFaLiveItem): { code: string; remainingMs: number } => {
    const periodMs = item.period * 1000
    if (nowMs >= item.windowEndMs) {
      return {
        code: item.nextCode,
        remainingMs: Math.max(0, item.windowEndMs + periodMs - nowMs)
      }
    }
    return {
      code: item.code,
      remainingMs: Math.max(0, item.windowEndMs - nowMs)
    }
  }

  const handleCopyCode = async (item: TwoFaLiveItem): Promise<void> => {
    const { code } = getDisplayOtp(item)
    try {
      await navigator.clipboard.writeText(code)
      flashCopied(item.id)
    } catch {
      message.error('复制失败，请检查剪贴板权限')
    }
  }

  const executeFillActive = async (
    item: TwoFaLiveItem,
    targetSessionId: string | null
  ): Promise<void> => {
    const res = await fillActiveTwoFa(item.id, targetSessionId)
    if (!res.ok) {
      message.error(res.error || '填入失败')
      return
    }
    flashCopied(item.id)
    if (res.inserted) {
      const targetLabel = targetSessionId ? (sessionNameMap.get(targetSessionId) ?? targetSessionId) : ''
      message.success(
        `已填入${targetLabel ? `「${targetLabel}」` : ''}并复制验证码 ${formatOtpCode(res.code || '')}`
      )
    } else if (res.reason === 'no-running-browser') {
      message.info(
        `已复制验证码 ${formatOtpCode(res.code || '')}（当前尚未打开真内核浏览器，请先在左侧点击账号打开后再点填入）`
      )
    } else {
      message.info(
        `已复制验证码 ${formatOtpCode(res.code || '')}（当前浏览器页面未找到验证码框，请先点中输入框即可自动填入）`
      )
    }
  }

  const handleFillActive = async (item: TwoFaLiveItem): Promise<void> => {
    const synced = await syncFrontmostBrowsers().catch(() => runningBrowsers)
    const frontTarget = synced[0] ?? primaryRunningBrowser
    // 绑定防误填校验：该 2FA 明确绑定了 A 账号，但当前右侧显示的是 B 账号时，弹出二次确认防止把 A 的码误填进 B
    if (item.sessionId && frontTarget && item.sessionId !== frontTarget.sessionId) {
      const boundName = sessionNameMap.get(item.sessionId) ?? item.sessionId
      const targetName = sessionNameMap.get(frontTarget.sessionId) ?? frontTarget.sessionId
      const boundRunning = synced.some((x) => x.sessionId === item.sessionId)
      setMismatchFillPending({
        item,
        boundSessionId: item.sessionId,
        boundName,
        boundRunning,
        targetSessionId: frontTarget.sessionId,
        targetName
      })
      return
    }
    await executeFillActive(item, frontTarget?.sessionId ?? activeSessionId)
  }

  const handleCopyFormSecret = async (text: string, copyTag: string, label: string): Promise<void> => {
    const val = text.trim()
    if (!val) return
    try {
      await navigator.clipboard.writeText(val)
      flashCopied(copyTag)
      message.success(`已复制 ${label}`)
    } catch {
      message.error('复制失败，请检查剪贴板权限')
    }
  }

  const handleSubmitSingle = async (): Promise<void> => {
    const cleanRemark = remarkInput.trim()
    const trimmedSecret = rawInput.trim()
    setSaving(true)
    try {
      const canUpdateExisting = Boolean(editingId && items.some((x) => x.id === editingId))
      if (editingId && canUpdateExisting) {
        const secretToSave =
          trimmedSecret && trimmedSecret !== loadedSecret ? trimmedSecret : undefined
        const res = await updateTwoFa({
          id: editingId,
          issuer: '未分类',
          label: cleanRemark || '未命名 2FA',
          note: '',
          sessionId: bindSessionId,
          secret: secretToSave
        })
        if (res.ok) {
          message.success('2FA 条目已更新')
          closeForm()
          return
        }
        // 极端竞态下原条目已被删时，若表单里有有效密钥则平滑兜底为新建保存，不让用户白填
        if (!trimmedSecret) {
          message.error(res.error || '保存修改失败')
          return
        }
      }

      if (!trimmedSecret) {
        message.warning('请输入 2FA 密钥或 otpauth:// 链接')
        return
      }

      const res = await createTwoFa({
        rawInput: trimmedSecret,
        issuer: cleanRemark ? '未分类' : undefined,
        label: cleanRemark || undefined,
        note: '',
        sessionId: bindSessionId
      })
      if (!res.ok) {
        message.error(res.error || '添加失败')
        return
      }
      message.success(editingId ? '原条目已删除，已将当前密钥另存为新 2FA' : '已加密保存 2FA')
      closeForm()
      setPage(1)
    } finally {
      setSaving(false)
    }
  }

  const handleSubmitBatch = async (): Promise<void> => {
    if (!batchText.trim()) {
      message.warning('请先粘贴密钥或 otpauth:// 链接')
      return
    }
    setImportingBatch(true)
    try {
      const res = await batchImportTwoFa({ rawText: batchText })
      if (!res.ok) {
        message.error(res.error || '批量导入失败')
        return
      }
      const parts = [`成功导入 ${res.importedCount} 条`]
      if (res.duplicateCount > 0) parts.push(`跳过重复 ${res.duplicateCount} 条`)
      if (res.failedLines.length > 0) parts.push(`无法识别 ${res.failedLines.length} 行`)
      message.success(parts.join(' · '))
      setFormMode('closed')
      setBatchText('')
      setPage(1)
    } finally {
      setImportingBatch(false)
    }
  }

  const handleTogglePin = async (item: TwoFaLiveItem): Promise<void> => {
    await updateTwoFa({ id: item.id, pinned: !item.pinned })
  }

  const handleConfirmDelete = async (id: string): Promise<void> => {
    const res = await deleteTwoFa(id)
    setConfirmDeleteId(null)
    if (res.ok) {
      if (editingId === id) {
        setEditingId(null)
      }
      message.success('已删除该 2FA 条目')
    } else {
      message.error(res.error || '删除失败')
    }
  }

  const handleExportBackup = async (): Promise<void> => {
    setExporting(true)
    try {
      const res = await exportTwoFaUris()
      if (res.canceled) return
      if (res.ok) {
        message.success(`已导出 ${res.count} 条标准 otpauth:// 备份`)
      } else {
        message.warning(res.error || '导出失败')
      }
    } finally {
      setExporting(false)
    }
  }

  const effectiveSessionName = effectiveSessionId
    ? (sessionNameMap.get(effectiveSessionId) ?? effectiveSessionId)
    : ''
  const currentBoundItems = useMemo(
    () => (effectiveSessionId ? items.filter((x) => x.sessionId === effectiveSessionId) : []),
    [items, effectiveSessionId]
  )
  const bindableCandidateItems = useMemo(() => {
    if (!effectiveSessionId) return []
    const others = items.filter((x) => x.sessionId !== effectiveSessionId)
    // 未绑定条目优先排在最前，方便用户一眼选中绑定到当前窗口
    return [...others].sort((a, b) => {
      const aUnbound = !a.sessionId ? 0 : 1
      const bUnbound = !b.sessionId ? 0 : 1
      if (aUnbound !== bUnbound) return aUnbound - bUnbound
      return b.createdAt - a.createdAt
    })
  }, [items, effectiveSessionId])

  const currentWindowCount = currentBoundItems.length
  const pinnedCount = useMemo(() => items.filter((x) => x.pinned).length, [items])

  const filteredItems = useMemo(() => {
    const q = search.trim()
    const list = items.filter((item) => {
      if (filterMode === 'current' && (!effectiveSessionId || item.sessionId !== effectiveSessionId)) {
        return false
      }
      if (filterMode === 'pinned' && !item.pinned) return false
      if (!q) return true
      const sessName = item.sessionId ? (sessionNameMap.get(item.sessionId) ?? '') : ''
      const hay = `${getCardDisplayTitle(item)} ${item.issuer} ${item.label} ${item.note} ${sessName}`
      return fuzzyMatchText(hay, q)
    })
    return [...list].sort((a, b) => {
      const aCur = Boolean(effectiveSessionId && a.sessionId === effectiveSessionId)
      const bCur = Boolean(effectiveSessionId && b.sessionId === effectiveSessionId)
      if (aCur !== bCur) return aCur ? -1 : 1
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.createdAt - a.createdAt
    })
  }, [items, search, filterMode, effectiveSessionId, sessionNameMap])

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / pageSize))
  const safePage = Math.min(page, totalPages)

  const filterKey = `${search}\0${filterMode}\0${pageSize}`
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey)
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey)
    setPage(1)
  }

  const pagedItems = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filteredItems.slice(start, start + pageSize)
  }, [filteredItems, safePage, pageSize])

  return (
    <aside className="cd-twofa-drawer" aria-label="2FA 动态验证码抽屉">
      {/* 顶部栏 */}
      <div className="cd-twofa-head">
        <div className="cd-twofa-head-title">
          <span className="cd-twofa-head-icon" aria-hidden="true">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect width="14" height="10" x="5" y="11" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
              <circle cx="12" cy="16" r="1.2" fill="currentColor" stroke="none" />
            </svg>
          </span>
          <span className="cd-twofa-title-text">2FA 验证器</span>
          <span className="cd-badge cd-badge-blue cd-num">{items.length}</span>
        </div>

        <div className="cd-twofa-head-actions">
          <button
            type="button"
            className={`cd-btn ${formMode !== 'closed' ? 'cd-btn-soft' : 'cd-btn-primary'}`}
            style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
            onClick={() => {
              if (formMode !== 'closed') {
                closeForm()
              } else {
                openAddSingle()
              }
            }}
          >
            {formMode !== 'closed' ? '← 返回' : '+ 添加'}
          </button>
          <button
            type="button"
            className="cd-twofa-close-btn"
            aria-label="关闭 2FA 抽屉"
            title="关闭抽屉 (Esc)"
            onClick={() => setTwoFaDrawerOpen(false)}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      </div>

      {/* 真内核跨 iframe 一键填入目标状态条（多开时支持实时切换并自动置顶目标浏览器） */}
      <div
        style={{
          padding: '5px 10px',
          fontSize: 11,
          borderBottom: '1px solid var(--cd-border-subtle)',
          background: primaryRunningBrowser ? 'var(--cd-green-soft)' : 'var(--cd-bg-subtle)',
          color: primaryRunningBrowser ? 'var(--cd-green)' : 'var(--cd-text-muted)',
          display: 'flex',
          alignItems: 'center',
          gap: 6
        }}
      >
        <span className={`cd-dot ${primaryRunningBrowser ? 'cd-dot-green' : 'cd-dot-gray'}`} />
        {!primaryRunningBrowser ? (
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            启动任意真内核环境后，点「填入」可直填网页（未启动时自动复制）
          </span>
        ) : runningBrowsers.length === 1 ? (
          <>
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
              title={`当前一键填入目标：${primaryRunningName}（支持跨源 iframe）`}
            >
              填入目标：{primaryRunningName}
            </span>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 20, padding: '0 6px', fontSize: 10.5, flexShrink: 0 }}
              title="将该浏览器窗口置顶贴齐右侧"
              onClick={() => void handleSwitchTargetBrowser(primaryRunningBrowser.sessionId)}
            >
              置顶
            </button>
          </>
        ) : (
          <>
            <span style={{ flexShrink: 0, fontWeight: 600 }}>填入目标</span>
            <select
              value={primaryRunningBrowser.sessionId}
              onChange={(e) => void handleSwitchTargetBrowser(e.target.value)}
              style={{
                flex: 1,
                minWidth: 0,
                height: 22,
                padding: '0 6px',
                borderRadius: 5,
                border: '1px solid rgba(16, 185, 129, 0.35)',
                background: 'var(--cd-bg-surface)',
                color: 'var(--cd-text)',
                fontSize: 11,
                fontWeight: 600,
                outline: 'none',
                cursor: 'pointer'
              }}
              title="切换要填入的目标浏览器窗口（切换后自动把对应窗口贴齐右侧置顶）"
            >
              {runningBrowsers.map((rb) => (
                <option key={rb.sessionId} value={rb.sessionId}>
                  {sessionNameMap.get(rb.sessionId) ?? rb.sessionId}
                </option>
              ))}
            </select>
            <span
              className="cd-num"
              style={{
                flexShrink: 0,
                fontSize: 10,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(16, 185, 129, 0.16)',
                color: 'var(--cd-green)',
                fontWeight: 700
              }}
            >
              {runningBrowsers.length}窗
            </span>
          </>
        )}
      </div>

      {/* 📌 当前右侧窗口专属 2FA 置顶区（有绑定时永远排在最顶部一键填入；未绑定时明确提示并支持 1 秒绑定） */}
      {formMode === 'closed' && effectiveSessionId && (
        <div
          style={{
            margin: '8px 10px 2px',
            padding: '8px 10px',
            borderRadius: 8,
            border:
              currentBoundItems.length > 0
                ? '1px solid rgba(16, 185, 129, 0.45)'
                : '1px solid rgba(245, 158, 11, 0.4)',
            background:
              currentBoundItems.length > 0 ? 'var(--cd-green-soft)' : 'var(--cd-amber-soft)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6
          }}
        >
          {currentBoundItems.length > 0 ? (
            <>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  fontSize: 11,
                  fontWeight: 700,
                  color: 'var(--cd-green)'
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  📌 本窗口专属 2FA · {effectiveSessionName}
                </span>
                {currentBoundItems.length > 1 && (
                  <span className="cd-num" style={{ flexShrink: 0 }}>
                    {currentBoundItems.length}条
                  </span>
                )}
              </div>
              {currentBoundItems.map((item) => {
                const { code, remainingMs } = getDisplayOtp(item)
                const isCopied = copiedId === item.id
                return (
                  <div
                    key={item.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      padding: '4px 6px',
                      borderRadius: 6,
                      background: 'var(--cd-bg-surface)',
                      border: '1px solid rgba(16, 185, 129, 0.22)'
                    }}
                  >
                    <button
                      type="button"
                      className={`cd-twofa-code-btn compact cd-mono ${isCopied ? 'copied' : ''}`}
                      style={{ fontSize: 18, padding: '0 2px' }}
                      title={`${getCardDisplayTitle(item)} · 点击复制`}
                      onClick={() => void handleCopyCode(item)}
                    >
                      {formatOtpCode(code)}
                    </button>
                    <div className="cd-twofa-code-right">
                      <CountdownRing
                        sec={Math.max(1, Math.ceil(remainingMs / 1000))}
                        periodSec={Math.max(1, item.period)}
                      />
                      <button
                        type="button"
                        className={`cd-twofa-act-btn compact ${isCopied ? 'copied' : ''}`}
                        onClick={() => void handleCopyCode(item)}
                      >
                        {isCopied ? '✓' : '复制'}
                      </button>
                      <button
                        type="button"
                        className="cd-twofa-act-btn compact primary"
                        style={{ padding: '0 9px', fontWeight: 700 }}
                        title={`一键填入「${effectiveSessionName}」的验证码输入框`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void executeFillActive(item, effectiveSessionId)}
                      >
                        ⚡ 填入
                      </button>
                    </div>
                  </div>
                )
              })}
            </>
          ) : (
            <>
              <div
                style={{
                  fontSize: 11.5,
                  fontWeight: 700,
                  color: 'var(--cd-amber)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap'
                }}
                title={`当前窗口 ${effectiveSessionName} 尚未绑定 2FA`}
              >
                ⚠️ 本窗口（{effectiveSessionName}）尚未绑定 2FA
              </div>
              <div style={{ fontSize: 10.5, color: 'var(--cd-text-sec)', lineHeight: 1.45 }}>
                下方列表显示的是其他账号或未绑定的密钥；可直接新建，或一键把下方已有 2FA 绑到本窗口：
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 24, padding: '0 8px', fontSize: 11, flexShrink: 0 }}
                  onClick={openAddSingle}
                >
                  + 绑定新密钥
                </button>
                {bindableCandidateItems.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      if (e.target.value) void handleQuickBindItemToCurrent(e.target.value)
                    }}
                    style={{
                      flex: 1,
                      minWidth: 120,
                      height: 24,
                      padding: '0 6px',
                      borderRadius: 5,
                      border: '1px solid var(--cd-border-strong)',
                      background: 'var(--cd-bg-surface)',
                      color: 'var(--cd-text)',
                      fontSize: 11,
                      cursor: 'pointer'
                    }}
                    title="从下方已有 2FA 中选一条直接绑定到当前窗口"
                  >
                    <option value="">🔗 选已有 2FA 绑到本窗…</option>
                    {bindableCandidateItems.map((cand) => {
                      const prevName = cand.sessionId ? sessionNameMap.get(cand.sessionId) : null
                      return (
                        <option key={cand.id} value={cand.id}>
                          {getCardDisplayTitle(cand)}
                          {prevName ? `（现绑 ${prevName}）` : '（未绑定）'}
                        </option>
                      )
                    })}
                  </select>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* 顶部即时查码区：全宽 2 行舒展粘贴框 + 单行不折行出码与保存卡片 */}
      {formMode === 'closed' && (
        <div className="cd-twofa-instant">
          <div className="cd-twofa-instant-head">
            <span className="cd-twofa-instant-label">
              <span>即时查码</span>
              <span className="cd-twofa-instant-sub">粘贴密钥或 otpauth://</span>
            </span>
            <div className="cd-twofa-instant-head-actions">
              {instantInput.trim() && (
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                  onClick={() => {
                    setInstantInput('')
                    setInstantNote('')
                    setInstantSessionOverride(null)
                  }}
                >
                  清空
                </button>
              )}
              <button
                type="button"
                className="cd-btn cd-btn-soft"
                style={{ height: 24, padding: '0 9px', fontSize: 11, fontWeight: 600 }}
                title="从剪贴板一键粘贴密钥并查询验证码"
                onClick={() => void handlePasteInstant()}
              >
                粘贴
              </button>
            </div>
          </div>

          <Input.TextArea
            className="cd-twofa-instant-textarea"
            autoSize={{ minRows: 2, maxRows: 3 }}
            value={instantInput}
            onChange={(e) => setInstantInput(e.target.value)}
            placeholder="直接粘贴 2FA 密钥或 otpauth:// 链接，即时生成 6 位动态验证码..."
          />

          {activeInstant &&
            activeInstant.ok &&
            (() => {
              const otp = getInstantDisplayOtp()
              if (!otp) return null
              const isInstantCopied = copiedId === '__instant__'
              const periodSec = Math.max(1, activeInstant.period)
              const sec = Math.max(1, Math.min(periodSec, Math.ceil(otp.remainingMs / 1000)))
              const ratio = sec / periodSec
              const isUrgent = sec <= 5
              return (
                <div className="cd-twofa-instant-result">
                  <div className="cd-twofa-instant-code-row">
                    <button
                      type="button"
                      className={`cd-twofa-instant-code-btn cd-mono ${isInstantCopied ? 'copied' : ''}`}
                      title="点击复制验证码"
                      onClick={() => void handleCopyInstantCode()}
                    >
                      {formatOtpCode(otp.code)}
                    </button>
                    <div className="cd-twofa-instant-code-actions">
                      <CountdownRing sec={sec} periodSec={periodSec} />
                      <button
                        type="button"
                        className={`cd-twofa-act-btn ${isInstantCopied ? 'copied' : ''}`}
                        style={{ height: 28, padding: '0 10px', whiteSpace: 'nowrap' }}
                        onClick={() => void handleCopyInstantCode()}
                      >
                        {isInstantCopied ? '✓ 已复制' : '复制'}
                      </button>
                      {canFill && (
                        <button
                          type="button"
                          className="cd-twofa-act-btn primary"
                          style={{ height: 28, padding: '0 10px', whiteSpace: 'nowrap' }}
                          title="智能识别并填入当前网页验证码框（同时复制）"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void handleFillInstantCode()}
                        >
                          填入
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="cd-twofa-instant-progress" aria-hidden="true">
                    <div
                      className={`cd-twofa-instant-progress-bar ${isUrgent ? 'urgent' : ''}`}
                      style={{ transform: `scaleX(${ratio.toFixed(4)})` }}
                    />
                  </div>

                  <div className="cd-twofa-instant-bind-row">
                    <span className="cd-twofa-instant-bind-label">绑定工作台</span>
                    <Select
                      allowClear
                      showSearch
                      value={resolvedInstantSessionId ?? undefined}
                      onChange={(val) =>
                        setInstantSessionOverride({
                          forActiveId: effectiveSessionId,
                          value: val ?? null
                        })
                      }
                      placeholder="可选 · 搜索工作台/邮箱..."
                      options={sessionOptions}
                      filterOption={(input, option) =>
                        fuzzyMatchText(String(option?.searchText ?? option?.label ?? ''), input)
                      }
                      getPopupContainer={(trigger) =>
                        (trigger.closest('.cd-root') as HTMLElement | null) ?? document.body
                      }
                    />
                  </div>

                  <div className="cd-twofa-instant-save-row">
                    <Input
                      maxLength={80}
                      value={instantNote}
                      onChange={(e) => setInstantNote(e.target.value)}
                      onPressEnter={() => void handleSaveInstantToVault()}
                      placeholder="写备注（可选，回车保存）..."
                    />
                    <button
                      type="button"
                      className="cd-twofa-instant-save"
                      disabled={savingInstant}
                      onClick={() => void handleSaveInstantToVault()}
                    >
                      {savingInstant ? '保存中...' : '★ 存到列表'}
                    </button>
                  </div>
                </div>
              )
            })()}

          {activeInstant && !activeInstant.ok && (
            <div className="cd-twofa-preview err" style={{ marginTop: 8 }}>
              <span>{activeInstant.error}</span>
            </div>
          )}
        </div>
      )}

      {/* 极简内联添加 / 编辑 / 批量导入面板（2FA 密钥 + 备注 + 可选模糊搜索绑定工作台） */}
      {formMode !== 'closed' && (
        <div className="cd-twofa-form">
          {editingId ? (
            <div className="cd-addr-editor-head">
              <strong>编辑 2FA</strong>
              <button type="button" className="cd-addr-mini-btn" onClick={closeForm}>
                ← 返回列表
              </button>
            </div>
          ) : (
            <div className="cd-twofa-mode-tabs">
              <button
                type="button"
                className={`cd-twofa-mode-tab ${formMode === 'single' ? 'active' : ''}`}
                onClick={() => setFormMode('single')}
              >
                单个添加
              </button>
              <button
                type="button"
                className={`cd-twofa-mode-tab ${formMode === 'batch' ? 'active' : ''}`}
                onClick={() => setFormMode('batch')}
              >
                批量导入
              </button>
            </div>
          )}

          {formMode === 'single' ? (
            <div className="cd-twofa-form-body">
              <div className="cd-twofa-field">
                <div className="cd-twofa-field-head">
                  <label>{editingId ? '2FA 密钥（可直接查看、复制或修改）' : '2FA 密钥 *'}</label>
                  {editingId && loadedOtpauthUri && (
                    <button
                      type="button"
                      className={`cd-twofa-copy-link-btn ${copiedId === '__edit_uri__' ? 'copied' : ''}`}
                      title="复制标准 otpauth:// 链接，可直接导入任意验证器"
                      onClick={() =>
                        void handleCopyFormSecret(loadedOtpauthUri, '__edit_uri__', 'otpauth:// 链接')
                      }
                    >
                      {copiedId === '__edit_uri__' ? '✓ 已复制链接' : '复制 otpauth://'}
                    </button>
                  )}
                </div>
                <div className="cd-twofa-secret-row">
                  <Input
                    size="small"
                    value={rawInput}
                    disabled={loadingSecret}
                    onChange={(e) => {
                      setSecretLoadError(null)
                      setRawInput(e.target.value)
                    }}
                    placeholder={
                      editingId
                        ? loadingSecret
                          ? '读取密钥中...'
                          : '可直接修改或粘贴新 Base32 / otpauth://...'
                        : '粘贴 Base32 密钥或 otpauth:// 链接'
                    }
                    style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
                  />
                  {rawInput.trim() && (
                    <button
                      type="button"
                      className={`cd-twofa-act-btn compact ${copiedId === '__edit_secret__' ? 'copied' : ''}`}
                      style={{ height: 24, padding: '0 9px', flexShrink: 0, whiteSpace: 'nowrap' }}
                      title="复制完整 2FA 密钥"
                      onClick={() =>
                        void handleCopyFormSecret(rawInput, '__edit_secret__', '2FA 密钥')
                      }
                    >
                      {copiedId === '__edit_secret__' ? '✓ 已复制' : '复制密钥'}
                    </button>
                  )}
                </div>
                {secretLoadError && (
                  <div className="cd-twofa-preview err">
                    <span>{secretLoadError}</span>
                  </div>
                )}
                {activePreview && (
                  <div className={`cd-twofa-preview ${activePreview.ok ? 'ok' : 'err'}`}>
                    {activePreview.ok ? (
                      <>
                        <span>实时验证码</span>
                        <strong className="cd-mono">{formatOtpCode(activePreview.code)}</strong>
                      </>
                    ) : (
                      <span>{activePreview.error}</span>
                    )}
                  </div>
                )}
              </div>

              <div className="cd-twofa-field">
                <label>备注</label>
                <Input
                  size="small"
                  maxLength={80}
                  value={remarkInput}
                  onChange={(e) => setRemarkInput(e.target.value)}
                  onPressEnter={() => {
                    if (!saving && (editingId || rawInput.trim())) {
                      void handleSubmitSingle()
                    }
                  }}
                  placeholder="如：谷歌主号 / 英国 GCP / 邮箱名..."
                />
              </div>

              <div className="cd-twofa-field">
                <label>绑定工作台（可选 · 支持模糊搜索）</label>
                <Select
                  size="small"
                  allowClear
                  showSearch
                  style={{ width: '100%' }}
                  value={bindSessionId ?? undefined}
                  onChange={(val) => setBindSessionId(val ?? null)}
                  placeholder="输入关键词模糊搜索窗口名、邮箱或备注..."
                  options={sessionOptions}
                  filterOption={(input, option) =>
                    fuzzyMatchText(String(option?.searchText ?? option?.label ?? ''), input)
                  }
                  getPopupContainer={(trigger) =>
                    (trigger.closest('.cd-root') as HTMLElement | null) ?? document.body
                  }
                />
              </div>

              <div className="cd-twofa-form-foot">
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 26 }}
                  onClick={closeForm}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 26, padding: '0 14px' }}
                  disabled={saving || (!editingId && !rawInput.trim())}
                  onClick={() => void handleSubmitSingle()}
                >
                  {saving ? '保存中...' : editingId ? '保存修改' : '保存'}
                </button>
              </div>
            </div>
          ) : (
            <div className="cd-twofa-form-body">
              <div className="cd-twofa-field">
                <label>每行一条（备注|密钥、备注 密钥、纯密钥或 otpauth://）</label>
                <Input.TextArea
                  rows={5}
                  value={batchText}
                  onChange={(e) => setBatchText(e.target.value)}
                  placeholder={
                    '谷歌主号|JBSWY3DPEHPK3PXP\n英国GCP NB2W45DFOIZA====\notpauth://totp/GitHub:bob?secret=JBSWY3DPEHPK3PXP'
                  }
                  style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
                />
              </div>

              <div className="cd-twofa-form-foot">
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 26 }}
                  onClick={() => setFormMode('closed')}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 26, padding: '0 14px' }}
                  disabled={importingBatch || !batchText.trim()}
                  onClick={() => void handleSubmitBatch()}
                >
                  {importingBatch ? '导入中...' : '批量导入'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 搜索条（仅在已有条目时显示，紧凑单行） */}
      {items.length > 0 && (
        <div className="cd-twofa-toolbar compact">
          <div className="cd-twofa-search-row">
            <Input
              size="small"
              allowClear
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="模糊搜索 2FA 备注或绑定窗口..."
            />
            {currentWindowCount > 0 && (
              <button
                type="button"
                className={`cd-twofa-filter-pill ${filterMode === 'current' ? 'active' : ''}`}
                style={{ height: 24, flexShrink: 0 }}
                title="仅查看绑定到当前工作台窗口的 2FA"
                onClick={() => setFilterMode((m) => (m === 'current' ? 'all' : 'current'))}
              >
                当前 ({currentWindowCount})
              </button>
            )}
            {pinnedCount > 0 && (
              <button
                type="button"
                className={`cd-twofa-filter-pill ${filterMode === 'pinned' ? 'active' : ''}`}
                style={{ height: 24, flexShrink: 0 }}
                title="仅查看置顶"
                onClick={() => setFilterMode((m) => (m === 'pinned' ? 'all' : 'pinned'))}
              >
                ★ {pinnedCount}
              </button>
            )}
          </div>
        </div>
      )}

      {/* 紧凑两行卡片列表 */}
      <div className="cd-twofa-list compact">
        {items.length === 0 ? (
          <div className="cd-twofa-empty compact">
            <div className="cd-twofa-empty-title">暂无已保存的 2FA</div>
            <p className="cd-twofa-empty-desc">
              可在上方直接粘贴密钥即时查码，或点击添加保存常用密钥。
            </p>
            <div className="cd-twofa-empty-actions">
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 28, padding: '0 12px' }}
                onClick={openAddSingle}
              >
                + 添加密钥
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 28, padding: '0 10px' }}
                onClick={openAddBatch}
              >
                批量导入
              </button>
            </div>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="cd-twofa-empty compact">
            <div className="cd-twofa-empty-title">未匹配到对应 2FA</div>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 24, marginTop: 8 }}
              onClick={() => {
                setSearch('')
                setFilterMode('all')
              }}
            >
              重置搜索
            </button>
          </div>
        ) : (
          pagedItems.map((item) => {
            const { code, remainingMs } = getDisplayOtp(item)
            const displayTitle = getCardDisplayTitle(item)
            const isCurrentBound = Boolean(effectiveSessionId && item.sessionId === effectiveSessionId)
            const boundSessionName = item.sessionId ? sessionNameMap.get(item.sessionId) : null
            const isCopied = copiedId === item.id
            const isConfirmingDel = confirmDeleteId === item.id

            return (
              <div
                key={item.id}
                className={`cd-twofa-card compact ${isCurrentBound ? 'is-current' : ''} ${item.pinned ? 'is-pinned' : ''}`}
              >
                {/* 第一行：完整备注 + 可选绑定标签 + 操作按钮 */}
                <div className="cd-twofa-row-top">
                  <div className="cd-twofa-title-wrap">
                    <span className="cd-twofa-remark" title={displayTitle}>
                      {displayTitle}
                    </span>
                    {isCurrentBound && <span className="cd-badge cd-badge-green">本窗口</span>}
                    {!isCurrentBound && boundSessionName && (
                      <span
                        className="cd-twofa-bound-tag"
                        title={`绑定工作台：${boundSessionName}`}
                      >
                        {boundSessionName}
                      </span>
                    )}
                    {!isCurrentBound && !boundSessionName && effectiveSessionId && (
                      <button
                        type="button"
                        className="cd-btn"
                        style={{ height: 18, padding: '0 5px', fontSize: 10, flexShrink: 0 }}
                        title={`将此 2FA 绑定到当前窗口「${effectiveSessionName}」`}
                        onClick={() => void handleQuickBindItemToCurrent(item.id)}
                      >
                        绑本窗
                      </button>
                    )}
                  </div>
                  <div className="cd-twofa-card-tools">
                    <button
                      type="button"
                      className={`cd-twofa-icon-btn ${item.pinned ? 'active' : ''}`}
                      title={item.pinned ? '取消置顶' : '置顶'}
                      onClick={() => void handleTogglePin(item)}
                    >
                      ★
                    </button>
                    <button
                      type="button"
                      className="cd-twofa-icon-btn"
                      title="查看 / 复制密钥或编辑备注"
                      onClick={() => openEditItem(item)}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="cd-twofa-icon-btn danger"
                      title="删除"
                      onClick={() =>
                        setConfirmDeleteId((cur) => (cur === item.id ? null : item.id))
                      }
                    >
                      ×
                    </button>
                  </div>
                </div>

                {/* 第二行：验证码 + 倒计时 + 复制/填入（或删除确认） */}
                {isConfirmingDel ? (
                  <div className="cd-twofa-delete-bar">
                    <span>确认删除？不可恢复</span>
                    <div style={{ display: 'flex', gap: 5 }}>
                      <button
                        type="button"
                        className="cd-btn"
                        style={{ height: 22, padding: '0 7px', fontSize: 10.5 }}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="cd-btn"
                        style={{
                          height: 22,
                          padding: '0 7px',
                          fontSize: 10.5,
                          background: 'var(--cd-red-soft)',
                          borderColor: 'var(--cd-red)',
                          color: 'var(--cd-red)'
                        }}
                        onClick={() => void handleConfirmDelete(item.id)}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="cd-twofa-code-row">
                    <button
                      type="button"
                      className={`cd-twofa-code-btn compact cd-mono ${isCopied ? 'copied' : ''}`}
                      title="点击复制验证码"
                      onClick={() => void handleCopyCode(item)}
                    >
                      {formatOtpCode(code)}
                    </button>

                    <div className="cd-twofa-code-right">
                      <CountdownRing
                        sec={Math.max(1, Math.ceil(remainingMs / 1000))}
                        periodSec={Math.max(1, item.period)}
                      />
                      <button
                        type="button"
                        className={`cd-twofa-act-btn compact ${isCopied ? 'copied' : ''}`}
                        onClick={() => void handleCopyCode(item)}
                      >
                        {isCopied ? '✓ 已复制' : '复制'}
                      </button>
                      {canFill && (
                        <button
                          type="button"
                          className="cd-twofa-act-btn compact primary"
                          title="智能识别并填入当前网页验证码框（同时复制）"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void handleFillActive(item)}
                        >
                          填入
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* 紧凑自动分页条：仅当条目超过单页上限时出现，防止百千条卡顿 */}
      {filteredItems.length > 20 && (
        <div className="cd-twofa-pager">
          <span className="cd-twofa-pager-info cd-num">
            共 {filteredItems.length} 条 · {safePage}/{totalPages} 页
          </span>
          <div className="cd-twofa-pager-acts">
            <button
              type="button"
              className="cd-twofa-pager-btn"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              ‹ 上页
            </button>
            <button
              type="button"
              className="cd-twofa-pager-btn"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              下页 ›
            </button>
            <button
              type="button"
              className="cd-twofa-pager-btn"
              title="切换每页显示条数（20 / 50）"
              onClick={() => setPageSize((s) => (s === 20 ? 50 : 20))}
            >
              {pageSize}/页
            </button>
          </div>
        </div>
      )}

      {/* 底部栏 */}
      <div className="cd-twofa-foot">
        <span className="cd-twofa-foot-info">MIT otpauth · 钥匙串加密</span>
        <button
          type="button"
          className="cd-twofa-foot-btn"
          disabled={exporting || items.length === 0}
          onClick={() => void handleExportBackup()}
          title="导出标准 otpauth:// 文本备份"
        >
          {exporting ? '导出中...' : '导出备份'}
        </button>
      </div>

      {/* 2FA 绑定账号与当前右侧窗口不一致时的防误填确认弹窗 */}
      <Modal
        open={Boolean(mismatchFillPending)}
        title="⚠️ 防误填提醒：目标账号不一致"
        onCancel={() => setMismatchFillPending(null)}
        footer={null}
        width={340}
        centered
        destroyOnHidden
      >
        {mismatchFillPending && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 4 }}>
            <div style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--cd-text-sec)' }}>
              <div>
                该 2FA 绑定账号：
                <strong style={{ color: 'var(--cd-brand)' }}>{mismatchFillPending.boundName}</strong>
                {mismatchFillPending.boundRunning ? '（后台运行中）' : '（当前未打开）'}
              </div>
              <div>
                当前右侧浏览器：
                <strong style={{ color: 'var(--cd-green)' }}>{mismatchFillPending.targetName}</strong>
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
              {mismatchFillPending.boundRunning && (
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 32, justifyContent: 'center' }}
                  onClick={() => {
                    const pending = mismatchFillPending
                    setMismatchFillPending(null)
                    void (async () => {
                      await handleSwitchTargetBrowser(pending.boundSessionId)
                      await executeFillActive(pending.item, pending.boundSessionId)
                    })()
                  }}
                >
                  切到「{mismatchFillPending.boundName}」并填入
                </button>
              )}
              <button
                type="button"
                className={`cd-btn ${mismatchFillPending.boundRunning ? '' : 'cd-btn-primary'}`}
                style={{ height: 30, justifyContent: 'center' }}
                onClick={() => {
                  const pending = mismatchFillPending
                  setMismatchFillPending(null)
                  void executeFillActive(pending.item, pending.targetSessionId)
                }}
              >
                仍填入当前窗口（{mismatchFillPending.targetName}）
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 28, justifyContent: 'center' }}
                onClick={() => setMismatchFillPending(null)}
              >
                取消
              </button>
            </div>
          </div>
        )}
      </Modal>
    </aside>
  )
}
