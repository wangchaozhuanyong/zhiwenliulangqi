// 右侧停靠式多国地址生成器与常用地址库抽屉
// - 基于 MIT 开源 @faker-js/faker + 13 国城市/邮编/区号映射
// - 作为 .cd-body 右侧 flex 面板展开（与 2FA 抽屉互斥）：工作台浏览时自动避让原生 WebContentsView
// - 支持随机生成（含美国免税州筛选）、常用地址收藏/新增/编辑/置顶/一键复制与填入当前网页
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Input, Select } from 'antd'
import {
  getCountryInfo,
  type AddressCountryCode,
  type AddressCountryOption,
  type AddressGenerationSource,
  type AddressProfileData,
  type FillAddressFieldHint,
  type IpGeoLocationInfo,
  type SavedAddressRecord
} from '../../../../shared/modules'
import { useSessionsStore } from '../../stores/sessions'
import { useCloudDockStore } from '../store'

type DrawerTab = 'generate' | 'saved'

const QUICK_COUNTRY_CODES: AddressCountryCode[] = ['US', 'GB', 'CA', 'JP', 'SG', 'HK', 'MY']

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

function formatFullAddressText(p: AddressProfileData): string {
  const lines = [
    p.fullName ? `Name: ${p.fullName}` : '',
    p.street ? `Street: ${p.street}` : '',
    [p.city, p.state, p.postalCode].filter(Boolean).length > 0
      ? `City/State/Postal: ${[p.city, p.state, p.postalCode].filter(Boolean).join(', ')}`
      : '',
    p.countryName ? `Country: ${p.countryName}` : '',
    p.phone ? `Phone: ${p.phone}` : '',
    p.email ? `Email: ${p.email}` : ''
  ].filter(Boolean)
  return lines.join('\n')
}

interface FieldRowProps {
  fieldKey: string
  label: string
  value: string
  mono?: boolean
  copiedKey: string | null
  canFill: boolean
  onCopy: (key: string, value: string) => void
  onFill: (key: string, value: string) => void
}

function FieldRow({
  fieldKey,
  label,
  value,
  mono,
  copiedKey,
  canFill,
  onCopy,
  onFill
}: FieldRowProps): React.JSX.Element {
  const isCopied = copiedKey === fieldKey
  return (
    <div className="cd-addr-field-row">
      <span className="cd-addr-field-label">{label}</span>
      <button
        type="button"
        className={`cd-addr-field-val ${mono ? 'cd-mono' : ''} ${isCopied ? 'copied' : ''}`}
        title={value ? `点击复制：${value}` : '无内容'}
        disabled={!value}
        onClick={() => value && onCopy(fieldKey, value)}
      >
        {isCopied ? '✓ 已复制' : value || '—'}
      </button>
      {value && (
        <div className="cd-addr-field-acts">
          <button
            type="button"
            className="cd-addr-mini-btn"
            title="复制此项"
            onClick={() => onCopy(fieldKey, value)}
          >
            复制
          </button>
          {canFill && (
            <button
              type="button"
              className="cd-addr-mini-btn primary"
              title="直接填入当前网页焦点输入框并复制"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onFill(fieldKey, value)}
            >
              填入
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export default function AddressDrawer(): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const savedAddresses = useCloudDockStore((s) => s.savedAddresses)
  const runningBrowsers = useCloudDockStore((s) => s.runningBrowsers)
  const setAddressDrawerOpen = useCloudDockStore((s) => s.setAddressDrawerOpen)
  const listAddressCountries = useCloudDockStore((s) => s.listAddressCountries)
  const generateAddress = useCloudDockStore((s) => s.generateAddress)
  const generateAddressByIp = useCloudDockStore((s) => s.generateAddressByIp)
  const refreshSavedAddresses = useCloudDockStore((s) => s.refreshSavedAddresses)
  const createSavedAddress = useCloudDockStore((s) => s.createSavedAddress)
  const updateSavedAddress = useCloudDockStore((s) => s.updateSavedAddress)
  const deleteSavedAddress = useCloudDockStore((s) => s.deleteSavedAddress)
  const fillAddressText = useCloudDockStore((s) => s.fillAddressText)
  const focusExternalBrowser = useCloudDockStore((s) => s.focusExternalBrowser)
  const syncFrontmostBrowsers = useCloudDockStore((s) => s.syncFrontmostBrowsers)
  const accountMeta = useCloudDockStore((s) => s.accountMeta)

  const sessions = useSessionsStore((s) => s.sessions)
  const activeSessionId = useSessionsStore((s) => s.activeId)
  const selectSession = useSessionsStore((s) => s.selectSession)

  const [tab, setTab] = useState<DrawerTab>('generate')
  const [countries, setCountries] = useState<AddressCountryOption[]>([])
  const [selectedCountry, setSelectedCountry] = useState<AddressCountryCode>('US')
  const [selectedCityId, setSelectedCityId] = useState<string>('')
  const [taxFreeOnly, setTaxFreeOnly] = useState<boolean>(false)
  const [profile, setProfile] = useState<AddressProfileData | null>(null)
  const [showExtra, setShowExtra] = useState<boolean>(false)
  const [showTestCard, setShowTestCard] = useState<boolean>(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [savingFav, setSavingFav] = useState<boolean>(false)
  const [ipLoading, setIpLoading] = useState<boolean>(false)
  const [ipGeo, setIpGeo] = useState<IpGeoLocationInfo | null>(null)
  const [addrSourceType, setAddrSourceType] = useState<AddressGenerationSource | null>(null)
  const [addrSourceLabel, setAddrSourceLabel] = useState<string | null>(null)
  const [manualPostalInput, setManualPostalInput] = useState<string>('')

  // 常用地址列表筛选与展开态
  const [search, setSearch] = useState('')
  const [savedCountryFilter, setSavedCountryFilter] = useState<string>('all')
  const [expandedSavedId, setExpandedSavedId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  // 常用地址内联新增 / 编辑表单（无渲染层模态框）
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const tabBeforeEditorRef = useRef<'generate' | 'saved' | null>(null)
  const [draftAlias, setDraftAlias] = useState('')
  const [draftCountry, setDraftCountry] = useState<AddressCountryCode>('US')
  const [draftFullName, setDraftFullName] = useState('')
  const [draftStreet, setDraftStreet] = useState('')
  const [draftCity, setDraftCity] = useState('')
  const [draftState, setDraftState] = useState('')
  const [draftPostal, setDraftPostal] = useState('')
  const [draftPhone, setDraftPhone] = useState('')
  const [draftEmail, setDraftEmail] = useState('')
  const [draftNote, setDraftNote] = useState('')
  const [draftSessionId, setDraftSessionId] = useState<string | null>(null)
  const [savingDraft, setSavingDraft] = useState(false)

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 始终显示「填入」按钮；若当前无运行中浏览器则复制并明确提示
  const canFill = true
  const sessionNameMap = useMemo(() => new Map(sessions.map((s) => [s.id, s.name])), [sessions])
  // runningBrowsers[0] 恒为当前最靠前可见/最近切换的右侧真内核浏览器
  const primaryRunningBrowser = runningBrowsers[0] ?? null
  const primaryRunningName = primaryRunningBrowser
    ? (sessionNameMap.get(primaryRunningBrowser.sessionId) ?? primaryRunningBrowser.sessionId)
    : ''
  const targetGeoSessionId = primaryRunningBrowser?.sessionId ?? activeSessionId ?? null

  const handleSwitchTargetBrowser = useCallback(
    async (sessionId: string): Promise<void> => {
      if (!sessionId) return
      await selectSession(sessionId).catch(() => undefined)
      await focusExternalBrowser(sessionId).catch(() => false)
    },
    [focusExternalBrowser, selectSession]
  )
  const [prevGeoSessionId, setPrevGeoSessionId] = useState<string | null>(targetGeoSessionId)
  if (prevGeoSessionId !== targetGeoSessionId) {
    setPrevGeoSessionId(targetGeoSessionId)
    setIpGeo(null)
    setManualPostalInput('')
    setAddrSourceLabel(null)
    setAddrSourceType(null)
  }

  const runGenerate = useCallback(
    async (opts?: {
      countryCode?: AddressCountryCode
      cityId?: string
      taxFreeOnly?: boolean
    }): Promise<void> => {
      const next = await generateAddress({
        countryCode: opts?.countryCode ?? selectedCountry,
        cityId: opts?.cityId !== undefined ? opts.cityId || undefined : selectedCityId || undefined,
        taxFreeOnly: opts?.taxFreeOnly ?? taxFreeOnly
      })
      setProfile(next)
      setAddrSourceLabel(null)
      setAddrSourceType(null)
    },
    [generateAddress, selectedCountry, selectedCityId, taxFreeOnly]
  )

  const handleGenerateByIp = useCallback(
    async (forceRefreshIp = false): Promise<void> => {
      if (ipLoading) return
      setIpLoading(true)
      try {
        const editedPostal = manualPostalInput.trim()
        const useEditedPostal =
          !forceRefreshIp && Boolean(ipGeo && editedPostal && editedPostal !== (ipGeo.postalCode || '').trim())
        const res = await generateAddressByIp(
          useEditedPostal
            ? {
                preferredSessionId: targetGeoSessionId,
                manualPostalCode: editedPostal,
                countryCode: selectedCountry || ipGeo?.countryCode || 'US',
                cachedGeo: ipGeo
              }
            : {
                preferredSessionId: targetGeoSessionId,
                cachedGeo: forceRefreshIp ? null : ipGeo,
                forceRefreshIp
              }
        )
        if (!res.ok || !res.profile) {
          message.warning(res.error || '按当前 IP 生成地址失败')
          return
        }
        setProfile(res.profile)
        if (res.geo) setIpGeo(res.geo)
        const resolvedPostal = (res.geo?.postalCode || res.profile.postalCode || '').trim()
        if (resolvedPostal) {
          setManualPostalInput(resolvedPostal)
        }
        setAddrSourceType(res.source ?? null)
        setAddrSourceLabel(res.sourceLabel ?? null)
        if (countries.some((c) => c.code === res.profile!.countryCode)) {
          setSelectedCountry(res.profile.countryCode)
          setSelectedCityId('')
          if (res.profile.countryCode !== 'US') setTaxFreeOnly(false)
        }
        const geoPart = res.geo
          ? `${res.geo.countryCode} · 邮编 ${resolvedPostal || '无'}`
          : resolvedPostal
        message.success(
          useEditedPostal
            ? `已按修改后的邮编 ${resolvedPostal} 生成地址（${res.sourceLabel || '已匹配'}）`
            : `已按右侧出口 IP 生成地址（${geoPart} · ${res.sourceLabel || '已匹配'}）`
        )
      } finally {
        setIpLoading(false)
      }
    },
    [
      ipLoading,
      manualPostalInput,
      ipGeo,
      generateAddressByIp,
      targetGeoSessionId,
      selectedCountry,
      countries,
      message
    ]
  )

  const handleGenerateByManualPostal = useCallback(async (): Promise<void> => {
    const postal = manualPostalInput.trim()
    if (!postal) {
      message.warning('请输入要定位的邮编（如 90017、10001、018956、SW1A 1AA）')
      return
    }
    if (ipLoading) return
    setIpLoading(true)
    try {
      const res = await generateAddressByIp({
        preferredSessionId: targetGeoSessionId,
        manualPostalCode: postal,
        countryCode: selectedCountry
      })
      if (!res.ok || !res.profile) {
        message.warning(res.error || '按指定邮编生成地址失败')
        return
      }
      setProfile(res.profile)
      setAddrSourceType(res.source ?? null)
      setAddrSourceLabel(res.sourceLabel ?? null)
      message.success(
        `已按邮编 ${res.profile.postalCode || postal} 生成${res.profile.city ? ` ${res.profile.city} ` : ''}地址（${res.sourceLabel || '已匹配'}）`
      )
    } finally {
      setIpLoading(false)
    }
  }, [manualPostalInput, ipLoading, generateAddressByIp, targetGeoSessionId, selectedCountry, message])

  useEffect(() => {
    let cancelled = false
    void syncFrontmostBrowsers().catch(() => undefined)
    void Promise.all([
      listAddressCountries(),
      generateAddress({ countryCode: 'US', taxFreeOnly: false }),
      refreshSavedAddresses()
    ]).then(([countryList, initialProfile]) => {
      if (cancelled) return
      setCountries(countryList)
      setProfile(initialProfile)
    })
    return () => {
      cancelled = true
    }
  }, [listAddressCountries, generateAddress, refreshSavedAddresses])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [])

  const closeEditor = useCallback((restoreTab = true): void => {
    setEditorOpen(false)
    setEditingId(null)
    if (restoreTab && tabBeforeEditorRef.current) {
      setTab(tabBeforeEditorRef.current)
    }
    tabBeforeEditorRef.current = null
  }, [])

  // Esc 快捷键：先关闭内联编辑表单，再关闭抽屉
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (editorOpen) {
        closeEditor(true)
      } else {
        setAddressDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editorOpen, closeEditor, setAddressDrawerOpen])

  const flashCopied = (key: string): void => {
    setCopiedKey(key)
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 1300)
  }

  const handleCopy = async (key: string, value: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value)
      flashCopied(key)
    } catch {
      message.error('复制失败，请检查剪贴板权限')
    }
  }

  const inferFieldHintFromKey = (key: string): FillAddressFieldHint | undefined => {
    const k = key.toLowerCase()
    if (k.includes('postal') || k.includes('zip')) return 'postal'
    if (k.includes('street')) return 'street'
    if (k.includes('city')) return 'city'
    if (k.includes('state')) return 'state'
    if (k.includes('phone')) return 'phone'
    if (k.includes('email')) return 'email'
    if (k.includes('fullname')) return 'fullName'
    if (k.includes('firstname')) return 'firstName'
    if (k.includes('lastname')) return 'lastName'
    return undefined
  }

  const handleFill = async (key: string, value: string): Promise<void> => {
    const fieldHint = inferFieldHintFromKey(key)
    const synced = await syncFrontmostBrowsers().catch(() => runningBrowsers)
    const targetSid = synced[0]?.sessionId ?? primaryRunningBrowser?.sessionId ?? activeSessionId
    const res = await fillAddressText(value, targetSid, fieldHint)
    if (!res.ok) {
      message.error(res.error || '填入失败')
      return
    }
    flashCopied(key)
    if (res.inserted) {
      const targetLabel = targetSid ? (sessionNameMap.get(targetSid) ?? targetSid) : ''
      message.success(`已填入${targetLabel ? `「${targetLabel}」` : '当前网页'}输入框并复制`)
    } else if (res.reason === 'no-running-browser') {
      message.info('已复制到剪贴板（当前尚未打开真内核浏览器，请先在左侧点击账号打开后再点填入）')
    } else {
      message.info('已复制到剪贴板（请先点中网页输入框即可自动填入）')
    }
  }

  const handleSelectCountry = (code: AddressCountryCode): void => {
    setSelectedCountry(code)
    setSelectedCityId('')
    const nextTaxFree = code === 'US' ? taxFreeOnly : false
    if (code !== 'US') setTaxFreeOnly(false)
    void runGenerate({ countryCode: code, cityId: '', taxFreeOnly: nextTaxFree })
  }

  const handleSelectCity = (cityId: string): void => {
    setSelectedCityId(cityId)
    void runGenerate({ countryCode: selectedCountry, cityId })
  }

  const handleToggleTaxFree = (): void => {
    const next = !taxFreeOnly
    setTaxFreeOnly(next)
    setSelectedCityId('')
    void runGenerate({ countryCode: selectedCountry, cityId: '', taxFreeOnly: next })
  }

  const handleSaveCurrentToFavorites = async (): Promise<void> => {
    if (!profile) return
    setSavingFav(true)
    try {
      const countryObj = countries.find((c) => c.code === profile.countryCode)
      const alias = `${countryObj?.nameZh || getCountryInfo(profile.countryCode)?.zh || profile.countryCode} · ${profile.city} · ${profile.fullName}`
      const res = await createSavedAddress({
        ...profile,
        alias: alias.slice(0, 48),
        sessionId: activeSessionId ?? null
      })
      if (!res.ok) {
        message.error(res.error || '收藏失败')
        return
      }
      message.success('已保存到「常用地址」，方便后续一键选用')
      if (res.item) {
        setExpandedSavedId(res.item.id)
      }
    } finally {
      setSavingFav(false)
    }
  }

  const openNewSavedForm = (): void => {
    tabBeforeEditorRef.current = tab
    setEditingId(null)
    setDraftAlias('')
    setDraftCountry(selectedCountry)
    setDraftFullName('')
    setDraftStreet('')
    setDraftCity('')
    setDraftState('')
    setDraftPostal('')
    setDraftPhone('')
    setDraftEmail('')
    setDraftNote('')
    setDraftSessionId(activeSessionId ?? null)
    setTab('saved')
    setEditorOpen(true)
  }

  const openEditSavedForm = (item: SavedAddressRecord): void => {
    tabBeforeEditorRef.current = null
    setEditingId(item.id)
    setDraftAlias(item.alias)
    setDraftCountry(item.countryCode)
    setDraftFullName(item.fullName)
    setDraftStreet(item.street)
    setDraftCity(item.city)
    setDraftState(item.state)
    setDraftPostal(item.postalCode)
    setDraftPhone(item.phone)
    setDraftEmail(item.email)
    setDraftNote(item.note)
    setDraftSessionId(item.sessionId)
    setEditorOpen(true)
  }

  const handleFillDraftRandom = async (): Promise<void> => {
    const gen = await generateAddress({ countryCode: draftCountry })
    setDraftFullName(gen.fullName)
    setDraftStreet(gen.street)
    setDraftCity(gen.city)
    setDraftState(gen.state)
    setDraftPostal(gen.postalCode)
    setDraftPhone(gen.phone)
    setDraftEmail(gen.email)
    if (!draftAlias.trim()) {
      const c = countries.find((x) => x.code === draftCountry)
      setDraftAlias(`${c?.nameZh || draftCountry} · ${gen.city}`)
    }
  }

  const handleSaveDraft = async (): Promise<void> => {
    setSavingDraft(true)
    try {
      const payload = {
        alias: draftAlias.trim(),
        countryCode: draftCountry,
        fullName: draftFullName.trim(),
        street: draftStreet.trim(),
        city: draftCity.trim(),
        state: draftState.trim(),
        postalCode: draftPostal.trim(),
        phone: draftPhone.trim(),
        email: draftEmail.trim(),
        note: draftNote.trim(),
        sessionId: draftSessionId
      }
      const res = editingId
        ? await updateSavedAddress({ id: editingId, ...payload })
        : await createSavedAddress(payload)
      if (!res.ok) {
        message.error(res.error || '保存失败')
        return
      }
      message.success(editingId ? '常用地址已更新' : '已新增常用地址')
      closeEditor(false)
      if (res.item) setExpandedSavedId(res.item.id)
    } finally {
      setSavingDraft(false)
    }
  }

  const handleTogglePinSaved = async (item: SavedAddressRecord): Promise<void> => {
    await updateSavedAddress({ id: item.id, pinned: !item.pinned })
  }

  const handleConfirmDeleteSaved = async (id: string): Promise<void> => {
    const res = await deleteSavedAddress(id)
    setConfirmDeleteId(null)
    if (res.ok) {
      message.success('已删除该常用地址')
      if (expandedSavedId === id) setExpandedSavedId(null)
      if (editingId === id) setEditingId(null)
    } else {
      message.error(res.error || '删除失败')
    }
  }

  const currentCountry = useMemo(
    () => countries.find((c) => c.code === selectedCountry) ?? null,
    [countries, selectedCountry]
  )

  const cityOptions = useMemo(() => {
    if (!currentCountry) return []
    const list =
      taxFreeOnly && currentCountry.hasTaxFree
        ? currentCountry.cities.filter((c) => c.taxFree)
        : currentCountry.cities
    return [
      { value: '', label: taxFreeOnly ? '随机免税州城市' : `随机${currentCountry.nameZh}城市` },
      ...list.map((c) => ({
        value: c.id,
        label: `${c.cityZh} · ${c.city}, ${c.stateCode}`
      }))
    ]
  }, [currentCountry, taxFreeOnly])

  const countrySelectOptions = useMemo(
    () =>
      countries.map((c) => ({
        value: c.code,
        label: `${c.flag} ${c.nameZh} (${c.code})`
      })),
    [countries]
  )

  const sessionOptions = useMemo(() => {
    const ordered = activeSessionId
      ? [...sessions].sort((a, b) =>
          a.id === activeSessionId ? -1 : b.id === activeSessionId ? 1 : 0
        )
      : sessions
    return ordered.map((s) => {
      const meta = accountMeta[s.id]
      const suffix = s.id === activeSessionId ? '（当前窗口）' : ''
      return {
        value: s.id,
        label: `${s.name}${suffix}`,
        searchText: `${s.name}${suffix} ${meta?.email ?? ''} ${s.note ?? ''} ${meta?.preferredCountry ?? ''}`
      }
    })
  }, [sessions, accountMeta, activeSessionId])

  const filteredSaved = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = savedAddresses.filter((item) => {
      if (savedCountryFilter !== 'all' && item.countryCode !== savedCountryFilter) return false
      if (!q) return true
      const sessName = item.sessionId ? (sessionNameMap.get(item.sessionId) ?? '') : ''
      const hay =
        `${item.alias} ${item.fullName} ${item.street} ${item.city} ${item.state} ${item.postalCode} ${item.phone} ${item.note} ${sessName}`.toLowerCase()
      return hay.includes(q)
    })
    return [...list].sort((a, b) => {
      const aCur = Boolean(activeSessionId && a.sessionId === activeSessionId)
      const bCur = Boolean(activeSessionId && b.sessionId === activeSessionId)
      if (aCur !== bCur) return aCur ? -1 : 1
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
  }, [savedAddresses, savedCountryFilter, search, activeSessionId, sessionNameMap])

  const flagByCode = useMemo(
    () => new Map(countries.map((c) => [c.code, `${c.flag} ${c.nameZh}`])),
    [countries]
  )

  return (
    <aside className="cd-addr-drawer" aria-label="多国地址生成器与常用地址抽屉">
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
              <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
              <circle cx="12" cy="10" r="3" />
            </svg>
          </span>
          <span className="cd-twofa-title-text">多国地址工具</span>
          <span className="cd-badge cd-badge-blue cd-num">{savedAddresses.length} 常用</span>
        </div>

        <div className="cd-twofa-head-actions">
          <button
            type="button"
            className={`cd-btn ${editorOpen ? 'cd-btn-soft' : 'cd-btn-primary'}`}
            style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
            onClick={() => {
              if (editorOpen) {
                closeEditor(true)
              } else {
                openNewSavedForm()
              }
            }}
          >
            {editorOpen ? '← 返回' : '+ 常用地址'}
          </button>
          <button
            type="button"
            className="cd-twofa-close-btn"
            aria-label="关闭地址抽屉"
            title="关闭抽屉 (Esc)"
            onClick={() => setAddressDrawerOpen(false)}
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
            启动任意真内核环境后，点「填入」可直填网页输入框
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
              title={`当前一键填入与 IP 查询目标：${primaryRunningName}（支持支付页跨源 iframe）`}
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
              title="切换要填入与按 IP 定位邮编的目标浏览器（切换后自动把对应窗口贴齐右侧置顶）"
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

      {/* 顶部模式切换：随机生成 | 常用地址 */}
      <div className="cd-addr-tabs-wrap">
        <div className="cd-twofa-mode-tabs" style={{ marginBottom: 0 }}>
          <button
            type="button"
            className={`cd-twofa-mode-tab ${tab === 'generate' ? 'active' : ''}`}
            onClick={() => {
              closeEditor(false)
              setTab('generate')
            }}
          >
            多国随机生成
          </button>
          <button
            type="button"
            className={`cd-twofa-mode-tab ${tab === 'saved' ? 'active' : ''}`}
            onClick={() => setTab('saved')}
          >
            常用地址 ({savedAddresses.length})
          </button>
        </div>
      </div>

      {tab === 'generate' ? (
        <>
          {/* 国家快捷胶囊 + IP 邮编精准定位 + 下拉选择 + 城市/免税州筛选 */}
          <div className="cd-addr-controls">
            <div className="cd-addr-ip-box">
              <div className="cd-addr-ip-head">
                <button
                  type="button"
                  className="cd-btn cd-btn-primary"
                  style={{ height: 28, flex: 1, justifyContent: 'center', fontSize: 12 }}
                  disabled={ipLoading}
                  onClick={() => void handleGenerateByIp(false)}
                  title={
                    ipGeo
                      ? `保持当前 IP 邮编 ${ipGeo.postalCode || ''}，随机换一条该邮编下的真实街道`
                      : '探测右侧当前浏览器的真实出口 IP 与邮编，并生成同邮编真实街道地址'
                  }
                >
                  {ipLoading
                    ? '⏳ 定位 IP 与真实街道中…'
                    : ipGeo
                      ? `🎯 同邮编换条真实街道 (${manualPostalInput.trim() || ipGeo.postalCode || ipGeo.countryCode})`
                      : '🎯 按当前 IP 生成真实地址'}
                </button>
                {ipGeo && (
                  <button
                    type="button"
                    className="cd-btn"
                    style={{ height: 28, padding: '0 8px', fontSize: 11.5, flexShrink: 0 }}
                    disabled={ipLoading}
                    onClick={() => void handleGenerateByIp(true)}
                    title="重新探测右侧浏览器当前真实出口 IP（切换或轮换动态 IP 后点此刷新）"
                  >
                    🔄 重查IP
                  </button>
                )}
              </div>

              {ipGeo && (
                <div className="cd-addr-ip-meta">
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {getCountryInfo(ipGeo.countryCode)?.flag || '🌐'}{' '}
                    <span className="cd-mono">{ipGeo.ip}</span>
                    {ipGeo.postalCode ? ` · 邮编 ${ipGeo.postalCode}` : ''}
                    {ipGeo.city
                      ? ` · ${ipGeo.city}${ipGeo.regionCode ? `, ${ipGeo.regionCode}` : ''}`
                      : ''}
                  </span>
                  <span
                    className={`cd-badge ${
                      ipGeo.routeMode === 'proxy' ? 'cd-badge-blue' : 'cd-badge-amber'
                    }`}
                    style={{ flexShrink: 0, fontSize: 10 }}
                  >
                    {ipGeo.routeMode === 'proxy' ? '代理出口' : '本地直连'}
                  </span>
                </div>
              )}

              <div className="cd-addr-postal-row">
                <Input
                  size="small"
                  value={manualPostalInput}
                  onChange={(e) => setManualPostalInput(e.target.value)}
                  onPressEnter={() => void handleGenerateByManualPostal()}
                  placeholder={`输入 ${selectedCountry} 邮编定位（如 ${selectedCountry === 'SG' ? '018956' : selectedCountry === 'GB' ? 'SW1A 1AA' : selectedCountry === 'JP' ? '100-0001' : '90017'}）`}
                  allowClear
                  style={{ flex: 1, fontSize: 11.5 }}
                />
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 24, padding: '0 8px', fontSize: 11, flexShrink: 0 }}
                  disabled={ipLoading}
                  onClick={() => void handleGenerateByManualPostal()}
                >
                  📮 按邮编
                </button>
              </div>
            </div>

            <div className="cd-addr-country-pills">
              {QUICK_COUNTRY_CODES.map((code) => {
                const c = countries.find((x) => x.code === code)
                if (!c) return null
                return (
                  <button
                    key={code}
                    type="button"
                    className={`cd-twofa-filter-pill ${selectedCountry === code ? 'active' : ''}`}
                    onClick={() => handleSelectCountry(code)}
                  >
                    {c.flag} {c.nameZh}
                  </button>
                )
              })}
            </div>

            <div className="cd-addr-select-row">
              <Select
                size="small"
                style={{ width: 138 }}
                value={selectedCountry}
                onChange={(val) => handleSelectCountry(val as AddressCountryCode)}
                options={countrySelectOptions}
                showSearch
                optionFilterProp="label"
              />
              <Select
                size="small"
                style={{ flex: 1, minWidth: 0 }}
                value={selectedCityId}
                onChange={handleSelectCity}
                options={cityOptions}
              />
              {currentCountry?.hasTaxFree && (
                <button
                  type="button"
                  className={`cd-twofa-filter-pill ${taxFreeOnly ? 'active' : ''}`}
                  style={{ height: 24, flexShrink: 0 }}
                  title="仅随机美国五大免税州（OR / DE / MT / NH / AK）"
                  onClick={handleToggleTaxFree}
                >
                  免税州
                </button>
              )}
            </div>

            <div className="cd-addr-action-bar">
              <button
                type="button"
                className="cd-btn cd-btn-primary"
                style={{ height: 28, flex: 1, justifyContent: 'center' }}
                onClick={() => void runGenerate()}
              >
                ↻ 随机生成
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 28, padding: '0 10px' }}
                disabled={!profile || savingFav}
                onClick={() => void handleSaveCurrentToFavorites()}
              >
                {savingFav ? '保存中...' : '★ 存为常用'}
              </button>
              <button
                type="button"
                className="cd-btn"
                style={{ height: 28, padding: '0 10px' }}
                disabled={!profile}
                onClick={() =>
                  profile && void handleCopy('gen-all', formatFullAddressText(profile))
                }
              >
                {copiedKey === 'gen-all' ? '✓ 已复制' : '复制整套'}
              </button>
            </div>
          </div>

          {/* 生成结果分区卡片 */}
          <div className="cd-addr-scroll">
            {profile && (
              <>
                <div className="cd-addr-section">
                  <div className="cd-addr-section-head">
                    <span>地址与联络</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      {addrSourceLabel && (
                        <span
                          className={`cd-badge ${
                            addrSourceType === 'real_street'
                              ? 'cd-badge-green'
                              : addrSourceType === 'zip_verified'
                                ? 'cd-badge-blue'
                                : 'cd-badge-amber'
                          }`}
                        >
                          {addrSourceLabel}
                        </span>
                      )}
                      <span className="cd-badge cd-badge-blue">{profile.countryCode}</span>
                    </div>
                  </div>
                  <FieldRow
                    fieldKey="gen-street"
                    label="街道"
                    value={profile.street}
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k, v) => void handleCopy(k, v)}
                    onFill={(k, v) => void handleFill(k, v)}
                  />
                  <FieldRow
                    fieldKey="gen-city"
                    label="城市"
                    value={profile.city}
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k, v) => void handleCopy(k, v)}
                    onFill={(k, v) => void handleFill(k, v)}
                  />
                  <FieldRow
                    fieldKey="gen-state"
                    label="州 / 省"
                    value={`${profile.state}${profile.stateCode ? ` (${profile.stateCode})` : ''}`}
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k) => void handleCopy(k, profile.state)}
                    onFill={(k) => void handleFill(k, profile.state)}
                  />
                  <FieldRow
                    fieldKey="gen-postal"
                    label="邮编"
                    value={profile.postalCode}
                    mono
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k, v) => void handleCopy(k, v)}
                    onFill={(k, v) => void handleFill(k, v)}
                  />
                  <FieldRow
                    fieldKey="gen-phone"
                    label="电话"
                    value={profile.phone}
                    mono
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k, v) => void handleCopy(k, v)}
                    onFill={(k, v) => void handleFill(k, v)}
                  />
                  <FieldRow
                    fieldKey="gen-email"
                    label="示例邮箱"
                    value={profile.email}
                    mono
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k, v) => void handleCopy(k, v)}
                    onFill={(k, v) => void handleFill(k, v)}
                  />
                </div>

                <div className="cd-addr-section">
                  <div className="cd-addr-section-head">
                    <span>基本资料</span>
                    <span className="cd-addr-section-meta">
                      {profile.title} · {profile.gender}
                    </span>
                  </div>
                  <FieldRow
                    fieldKey="gen-fullname"
                    label="全名"
                    value={profile.fullName}
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k, v) => void handleCopy(k, v)}
                    onFill={(k, v) => void handleFill(k, v)}
                  />
                  <FieldRow
                    fieldKey="gen-first"
                    label="名 / 姓"
                    value={`${profile.firstName} / ${profile.lastName}`}
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k) => void handleCopy(k, profile.firstName)}
                    onFill={(k) => void handleFill(k, profile.firstName)}
                  />
                  <FieldRow
                    fieldKey="gen-birthday"
                    label="生日"
                    value={profile.birthday}
                    mono
                    copiedKey={copiedKey}
                    canFill={canFill}
                    onCopy={(k, v) => void handleCopy(k, v)}
                    onFill={(k, v) => void handleFill(k, v)}
                  />
                </div>

                <div className="cd-addr-section">
                  <button
                    type="button"
                    className="cd-addr-collapse-head"
                    onClick={() => setShowExtra((v) => !v)}
                  >
                    <span>{showExtra ? '▾ 账号与就业资料' : '▸ 展开账号与就业资料'}</span>
                    <span className="cd-addr-section-meta">用户名 / 密码 / 职业</span>
                  </button>
                  {showExtra && (
                    <>
                      <FieldRow
                        fieldKey="gen-user"
                        label="用户名"
                        value={profile.username}
                        mono
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v)}
                        onFill={(k, v) => void handleFill(k, v)}
                      />
                      <FieldRow
                        fieldKey="gen-pass"
                        label="随机密码"
                        value={profile.password}
                        mono
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v)}
                        onFill={(k, v) => void handleFill(k, v)}
                      />
                      <FieldRow
                        fieldKey="gen-job"
                        label="职业"
                        value={profile.occupation}
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v)}
                        onFill={(k, v) => void handleFill(k, v)}
                      />
                      <FieldRow
                        fieldKey="gen-company"
                        label="公司"
                        value={profile.company}
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v)}
                        onFill={(k, v) => void handleFill(k, v)}
                      />
                    </>
                  )}
                </div>

                <div className="cd-addr-section">
                  <button
                    type="button"
                    className="cd-addr-collapse-head"
                    onClick={() => setShowTestCard((v) => !v)}
                  >
                    <span>{showTestCard ? '▾ 沙盒测试卡号' : '▸ 展开沙盒测试卡号'}</span>
                    <span className="cd-badge cd-badge-amber">仅沙盒/表单测试</span>
                  </button>
                  {showTestCard && (
                    <>
                      <FieldRow
                        fieldKey="gen-card-brand"
                        label="卡类型"
                        value={profile.testCardBrand}
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v)}
                        onFill={(k, v) => void handleFill(k, v)}
                      />
                      <FieldRow
                        fieldKey="gen-card-num"
                        label="测试卡号"
                        value={profile.testCardNumber}
                        mono
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v.replace(/\s+/g, ''))}
                        onFill={(k, v) => void handleFill(k, v.replace(/\s+/g, ''))}
                      />
                      <FieldRow
                        fieldKey="gen-card-exp"
                        label="有效期"
                        value={profile.testCardExpiry.replace(/^(\d{2})\/\d{2}(\d{2})$/, '$1/$2')}
                        mono
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v)}
                        onFill={(k, v) => void handleFill(k, v)}
                      />
                      <FieldRow
                        fieldKey="gen-card-cvv"
                        label="CVV2"
                        value={profile.testCardCvv}
                        mono
                        copiedKey={copiedKey}
                        canFill={canFill}
                        onCopy={(k, v) => void handleCopy(k, v)}
                        onFill={(k, v) => void handleFill(k, v)}
                      />
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </>
      ) : (
        <>
          {/* 常用地址内联新增 / 编辑表单 */}
          {editorOpen && (
            <div className="cd-twofa-form">
              <div className="cd-addr-editor-head">
                <strong>{editingId ? '编辑常用地址' : '新增常用地址'}</strong>
                <div style={{ display: 'flex', gap: 5 }}>
                  <button
                    type="button"
                    className="cd-addr-mini-btn"
                    onClick={() => void handleFillDraftRandom()}
                  >
                    ↻ 随机填入
                  </button>
                  <button
                    type="button"
                    className="cd-addr-mini-btn"
                    onClick={() => closeEditor(true)}
                  >
                    ← 返回
                  </button>
                </div>
              </div>
              <div className="cd-twofa-form-body">
                <div className="cd-twofa-row-2">
                  <div className="cd-twofa-field">
                    <label>常用地址名称</label>
                    <Input
                      size="small"
                      maxLength={48}
                      value={draftAlias}
                      onChange={(e) => setDraftAlias(e.target.value)}
                      placeholder="如 美国免税州常用"
                    />
                  </div>
                  <div className="cd-twofa-field">
                    <label>国家 / 地区</label>
                    <Select
                      size="small"
                      value={draftCountry}
                      onChange={(val) => setDraftCountry(val as AddressCountryCode)}
                      options={countrySelectOptions}
                      showSearch
                      optionFilterProp="label"
                    />
                  </div>
                </div>

                <div className="cd-twofa-row-2">
                  <div className="cd-twofa-field">
                    <label>姓名</label>
                    <Input
                      size="small"
                      value={draftFullName}
                      onChange={(e) => setDraftFullName(e.target.value)}
                      placeholder="Full Name"
                    />
                  </div>
                  <div className="cd-twofa-field">
                    <label>邮编</label>
                    <Input
                      size="small"
                      value={draftPostal}
                      onChange={(e) => setDraftPostal(e.target.value)}
                      placeholder="ZIP / Postcode"
                    />
                  </div>
                </div>

                <div className="cd-twofa-field">
                  <label>街道地址 *</label>
                  <Input
                    size="small"
                    value={draftStreet}
                    onChange={(e) => setDraftStreet(e.target.value)}
                    placeholder="Street Address"
                  />
                </div>

                <div className="cd-twofa-row-2">
                  <div className="cd-twofa-field">
                    <label>城市</label>
                    <Input
                      size="small"
                      value={draftCity}
                      onChange={(e) => setDraftCity(e.target.value)}
                      placeholder="City"
                    />
                  </div>
                  <div className="cd-twofa-field">
                    <label>州 / 省</label>
                    <Input
                      size="small"
                      value={draftState}
                      onChange={(e) => setDraftState(e.target.value)}
                      placeholder="State / County"
                    />
                  </div>
                </div>

                <div className="cd-twofa-row-2">
                  <div className="cd-twofa-field">
                    <label>电话</label>
                    <Input
                      size="small"
                      value={draftPhone}
                      onChange={(e) => setDraftPhone(e.target.value)}
                      placeholder="+1 ..."
                    />
                  </div>
                  <div className="cd-twofa-field">
                    <label>邮箱</label>
                    <Input
                      size="small"
                      value={draftEmail}
                      onChange={(e) => setDraftEmail(e.target.value)}
                      placeholder="name@example.com"
                    />
                  </div>
                </div>

                <div className="cd-twofa-row-2">
                  <div className="cd-twofa-field">
                    <label>绑定工作台（可选 · 模糊搜索）</label>
                    <Select
                      size="small"
                      allowClear
                      showSearch
                      value={draftSessionId ?? undefined}
                      onChange={(val) => setDraftSessionId(val ?? null)}
                      placeholder="模糊搜索窗口名/邮箱..."
                      options={sessionOptions}
                      filterOption={(input, option) =>
                        fuzzyMatchText(String(option?.searchText ?? option?.label ?? ''), input)
                      }
                      getPopupContainer={(trigger) =>
                        (trigger.closest('.cd-root') as HTMLElement | null) ?? document.body
                      }
                    />
                  </div>
                  <div className="cd-twofa-field">
                    <label>备注</label>
                    <Input
                      size="small"
                      maxLength={120}
                      value={draftNote}
                      onChange={(e) => setDraftNote(e.target.value)}
                      placeholder="用途说明..."
                    />
                  </div>
                </div>

                <div className="cd-twofa-form-foot">
                  <button
                    type="button"
                    className="cd-btn"
                    style={{ height: 28 }}
                    onClick={() => closeEditor(true)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="cd-btn cd-btn-primary"
                    style={{ height: 28, padding: '0 14px' }}
                    disabled={savingDraft}
                    onClick={() => void handleSaveDraft()}
                  >
                    {savingDraft ? '保存中...' : editingId ? '保存修改' : '保存常用地址'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 常用地址搜索与国家筛选 */}
          {savedAddresses.length > 0 && (
            <div className="cd-twofa-toolbar">
              <div style={{ display: 'flex', gap: 6 }}>
                <Input
                  size="small"
                  allowClear
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索常用地址、街道、邮编..."
                />
                <Select
                  size="small"
                  style={{ width: 112, flexShrink: 0 }}
                  value={savedCountryFilter}
                  onChange={setSavedCountryFilter}
                  options={[{ value: 'all', label: '全部国家' }, ...countrySelectOptions]}
                />
              </div>
            </div>
          )}

          {/* 常用地址列表 */}
          <div className="cd-addr-scroll">
            {savedAddresses.length === 0 ? (
              <div className="cd-twofa-empty">
                <div className="cd-twofa-empty-icon" aria-hidden="true">
                  <svg
                    width="26"
                    height="26"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
                    <circle cx="12" cy="10" r="3" />
                  </svg>
                </div>
                <div className="cd-twofa-empty-title">暂无常用地址</div>
                <p className="cd-twofa-empty-desc">
                  可直接在「多国随机生成」点 ★
                  存为常用，或手动录入自己的常用账单/收货地址方便一键选用。
                </p>
                <div className="cd-twofa-empty-actions">
                  <button
                    type="button"
                    className="cd-btn cd-btn-primary"
                    style={{ height: 30, padding: '0 14px' }}
                    onClick={openNewSavedForm}
                  >
                    + 新增常用地址
                  </button>
                  <button
                    type="button"
                    className="cd-btn"
                    style={{ height: 30, padding: '0 12px' }}
                    onClick={() => setTab('generate')}
                  >
                    去随机生成
                  </button>
                </div>
              </div>
            ) : filteredSaved.length === 0 ? (
              <div className="cd-twofa-empty compact">
                <div className="cd-twofa-empty-title">未匹配到常用地址</div>
                <button
                  type="button"
                  className="cd-btn"
                  style={{ height: 26, marginTop: 8 }}
                  onClick={() => {
                    setSearch('')
                    setSavedCountryFilter('all')
                  }}
                >
                  重置筛选
                </button>
              </div>
            ) : (
              filteredSaved.map((item, idx) => {
                const isCurrentBound = Boolean(
                  activeSessionId && item.sessionId === activeSessionId
                )
                const boundSessionName = item.sessionId ? sessionNameMap.get(item.sessionId) : null
                const isExpanded =
                  expandedSavedId !== null ? expandedSavedId === item.id : idx === 0
                const isConfirmingDel = confirmDeleteId === item.id
                const countryLabel = flagByCode.get(item.countryCode) ?? item.countryCode

                return (
                  <div
                    key={item.id}
                    className={`cd-addr-saved-card ${isCurrentBound ? 'is-current' : ''} ${isExpanded ? 'expanded' : ''}`}
                  >
                    <div
                      className="cd-addr-saved-top"
                      onClick={() => setExpandedSavedId(isExpanded ? '' : item.id)}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="cd-twofa-issuer-row">
                          <span className="cd-addr-saved-alias" title={item.alias}>
                            {item.alias}
                          </span>
                          {isCurrentBound && (
                            <span className="cd-badge cd-badge-green">当前窗口</span>
                          )}
                          {!isCurrentBound && boundSessionName && (
                            <span className="cd-twofa-bound-tag">{boundSessionName}</span>
                          )}
                        </div>
                        <div className="cd-addr-saved-sub">
                          <span>{countryLabel}</span>
                          {item.street && <span>· {item.street}</span>}
                          {item.postalCode && <span className="cd-mono">· {item.postalCode}</span>}
                        </div>
                      </div>

                      <div className="cd-twofa-card-tools" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`cd-twofa-icon-btn ${item.pinned ? 'active' : ''}`}
                          title={item.pinned ? '取消置顶' : '置顶'}
                          onClick={() => void handleTogglePinSaved(item)}
                        >
                          ★
                        </button>
                        <button
                          type="button"
                          className="cd-twofa-icon-btn"
                          title="编辑常用地址"
                          onClick={() => openEditSavedForm(item)}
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

                    {isConfirmingDel && (
                      <div className="cd-twofa-delete-bar">
                        <span>确认删除该常用地址？</span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            className="cd-btn"
                            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="cd-btn"
                            style={{
                              height: 24,
                              padding: '0 8px',
                              fontSize: 11,
                              background: 'var(--cd-red-soft)',
                              borderColor: 'var(--cd-red)',
                              color: 'var(--cd-red)'
                            }}
                            onClick={() => void handleConfirmDeleteSaved(item.id)}
                          >
                            确认删除
                          </button>
                        </div>
                      </div>
                    )}

                    {isExpanded && !isConfirmingDel && (
                      <div className="cd-addr-saved-body">
                        {item.note && <div className="cd-twofa-note">{item.note}</div>}
                        <FieldRow
                          fieldKey={`${item.id}-name`}
                          label="姓名"
                          value={item.fullName}
                          copiedKey={copiedKey}
                          canFill={canFill}
                          onCopy={(k, v) => void handleCopy(k, v)}
                          onFill={(k, v) => void handleFill(k, v)}
                        />
                        <FieldRow
                          fieldKey={`${item.id}-street`}
                          label="街道"
                          value={item.street}
                          copiedKey={copiedKey}
                          canFill={canFill}
                          onCopy={(k, v) => void handleCopy(k, v)}
                          onFill={(k, v) => void handleFill(k, v)}
                        />
                        <FieldRow
                          fieldKey={`${item.id}-city`}
                          label="城市"
                          value={item.city}
                          copiedKey={copiedKey}
                          canFill={canFill}
                          onCopy={(k, v) => void handleCopy(k, v)}
                          onFill={(k, v) => void handleFill(k, v)}
                        />
                        <FieldRow
                          fieldKey={`${item.id}-state`}
                          label="州 / 省"
                          value={item.state}
                          copiedKey={copiedKey}
                          canFill={canFill}
                          onCopy={(k, v) => void handleCopy(k, v)}
                          onFill={(k, v) => void handleFill(k, v)}
                        />
                        <FieldRow
                          fieldKey={`${item.id}-postal`}
                          label="邮编"
                          value={item.postalCode}
                          mono
                          copiedKey={copiedKey}
                          canFill={canFill}
                          onCopy={(k, v) => void handleCopy(k, v)}
                          onFill={(k, v) => void handleFill(k, v)}
                        />
                        <FieldRow
                          fieldKey={`${item.id}-phone`}
                          label="电话"
                          value={item.phone}
                          mono
                          copiedKey={copiedKey}
                          canFill={canFill}
                          onCopy={(k, v) => void handleCopy(k, v)}
                          onFill={(k, v) => void handleFill(k, v)}
                        />
                        {item.email && (
                          <FieldRow
                            fieldKey={`${item.id}-email`}
                            label="邮箱"
                            value={item.email}
                            mono
                            copiedKey={copiedKey}
                            canFill={canFill}
                            onCopy={(k, v) => void handleCopy(k, v)}
                            onFill={(k, v) => void handleFill(k, v)}
                          />
                        )}
                        <div className="cd-addr-saved-foot">
                          <button
                            type="button"
                            className="cd-addr-mini-btn"
                            onClick={() =>
                              void handleCopy(`${item.id}-all`, formatFullAddressText(item))
                            }
                          >
                            {copiedKey === `${item.id}-all` ? '✓ 已复制整套' : '复制整套地址'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </>
      )}

      {/* 底部栏 */}
      <div className="cd-twofa-foot">
        <span className="cd-twofa-foot-info">
          MIT @faker-js/faker · {countries.length || 13} 国本地离线生成
        </span>
        <span className="cd-twofa-foot-info">点击即复制</span>
      </div>
    </aside>
  )
}
