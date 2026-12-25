// 模块 7：内置 2FA（RFC 6238 TOTP）验证器引擎
// 基于 MIT 开源库 otpauth 实现：所有密钥均在主进程使用 safeStorage 加密落盘，
// 渲染层仅拿到脱敏元数据 + 动态验证码 + 翻页周期时间戳，杜绝明文密钥暴露。

import { clipboard, dialog, ipcMain, type BrowserWindow, type WebContents } from 'electron'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import * as OTPAuth from 'otpauth'
import {
  TWO_FA_CHANNELS,
  type BatchImportTwoFaPayload,
  type BatchImportTwoFaResult,
  type CreateTwoFaPayload,
  type ExportTwoFaResult,
  type FillTwoFaResult,
  type PreviewTwoFaPayload,
  type PreviewTwoFaResult,
  type RevealTwoFaSecretResult,
  type RunningBrowserWindowInfo,
  type TwoFaActionResult,
  type TwoFaAlgorithm,
  type TwoFaLiveItem,
  type UpdateTwoFaPayload
} from '../../../shared/modules'
import { fillIntoCdpBrowser, fillIntoWebContents } from '../fill-helper'
import { assertMainWindowSender } from '../ipc-guard'
import {
  decryptSecret,
  encryptSecret,
  type CloudDockStorage,
  type StoredTwoFaRecord
} from '../storage'

const ALLOWED_ALGORITHMS = new Set<TwoFaAlgorithm>(['SHA1', 'SHA256', 'SHA512'])
const BASE32_RE = /^[A-Z2-7]+=*$/

interface ParsedTotpParams {
  issuer: string
  label: string
  secretBase32: string
  digits: 6 | 8
  period: number
  algorithm: TwoFaAlgorithm
}

function normalizeAlgorithm(raw: unknown): TwoFaAlgorithm {
  const upper =
    typeof raw === 'string'
      ? raw
          .trim()
          .toUpperCase()
          .replace(/^HMAC-?/, '')
      : ''
  if (ALLOWED_ALGORITHMS.has(upper as TwoFaAlgorithm)) {
    return upper as TwoFaAlgorithm
  }
  return 'SHA1'
}

function normalizeDigits(raw: unknown): 6 | 8 {
  return Number(raw) === 8 ? 8 : 6
}

function normalizePeriod(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 30
  return Math.max(15, Math.min(120, Math.round(n)))
}

function normalizeBase32Secret(raw: string): string | null {
  const cleaned = raw
    .replace(/[\s\-_\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toUpperCase()
  if (cleaned.length < 8 || cleaned.length > 256) return null
  if (!BASE32_RE.test(cleaned)) return null
  try {
    const secret = OTPAuth.Secret.fromBase32(cleaned)
    if (!secret.bytes || secret.bytes.length < 4) return null
    return secret.base32
  } catch {
    return null
  }
}

function parseSingleInput(input: {
  rawInput?: string
  secret?: string
  issuer?: string
  label?: string
  digits?: 6 | 8
  period?: number
  algorithm?: TwoFaAlgorithm
}): { ok: true; params: ParsedTotpParams } | { ok: false; error: string } {
  const raw = (input.rawInput ?? input.secret ?? '').trim()
  if (!raw) {
    return { ok: false, error: '请输入 2FA 密钥（Base32）或粘贴 otpauth:// 链接' }
  }

  if (/^otpauth:\/\//i.test(raw)) {
    try {
      const parsed = OTPAuth.URI.parse(raw)
      if (!(parsed instanceof OTPAuth.TOTP)) {
        return { ok: false, error: '当前仅支持时间型 TOTP（otpauth://totp/...）链接' }
      }
      const secretBase32 = normalizeBase32Secret(parsed.secret.base32)
      if (!secretBase32) {
        return { ok: false, error: 'otpauth:// 链接中的密钥格式无效' }
      }
      const rawLabel = parsed.label || ''
      let issuer = (input.issuer ?? '').trim() || (parsed.issuer || '').trim()
      let label = (input.label ?? '').trim() || rawLabel.trim()
      if (!issuer && label.includes(':')) {
        const idx = label.indexOf(':')
        issuer = label.slice(0, idx).trim()
        label = label.slice(idx + 1).trim()
      }
      return {
        ok: true,
        params: {
          issuer: (issuer || '未分类').slice(0, 48),
          label: (label || issuer || '未命名账号').slice(0, 80),
          secretBase32,
          digits: input.digits ? normalizeDigits(input.digits) : normalizeDigits(parsed.digits),
          period: input.period ? normalizePeriod(input.period) : normalizePeriod(parsed.period),
          algorithm: input.algorithm
            ? normalizeAlgorithm(input.algorithm)
            : normalizeAlgorithm(parsed.algorithm)
        }
      }
    } catch {
      return { ok: false, error: 'otpauth:// 链接解析失败，请确认格式完整' }
    }
  }

  const secretBase32 = normalizeBase32Secret(raw)
  if (!secretBase32) {
    return {
      ok: false,
      error: '密钥必须是有效的 Base32 字符（A-Z、2-7），或粘贴完整 otpauth:// 链接'
    }
  }

  const issuer = (input.issuer ?? '').trim().slice(0, 48)
  const label = (input.label ?? '').trim().slice(0, 80)
  return {
    ok: true,
    params: {
      issuer: issuer || '未分类',
      label: label || issuer || '未命名账号',
      secretBase32,
      digits: normalizeDigits(input.digits),
      period: normalizePeriod(input.period),
      algorithm: normalizeAlgorithm(input.algorithm)
    }
  }
}

/** 批量导入单行解析：支持 otpauth:// URI、名称|密钥、发行方|账号|密钥、邮箱----密钥、名称 密钥 或纯 Base32 */
function parseBatchLine(rawLine: string): ParsedTotpParams | null {
  const line = rawLine.trim()
  if (!line || line.startsWith('#')) return null

  if (/^otpauth:\/\//i.test(line)) {
    const res = parseSingleInput({ rawInput: line })
    return res.ok ? res.params : null
  }

  // 1. 常见分隔符：|、----、\t、,
  const sepParts = line
    .split(/\s*\|\s*|----+|\t|\s*,\s*/)
    .map((s) => s.trim())
    .filter(Boolean)

  if (sepParts.length >= 2) {
    // 从后往前寻找合法 Base32 密钥（常见「账号|密钥」或「发行方|账号|密钥」或「邮箱|密码|密钥」）
    for (let i = sepParts.length - 1; i >= 0; i -= 1) {
      const candidate = normalizeBase32Secret(sepParts[i])
      if (candidate && candidate.length >= 8) {
        const meta = sepParts.filter((_, idx) => idx !== i)
        const issuer = meta.length >= 2 ? meta[0].slice(0, 48) : '批量导入'
        const label = (meta.length >= 2 ? meta[1] : meta[0] || '未命名账号').slice(0, 80)
        return {
          issuer,
          label,
          secretBase32: candidate,
          digits: 6,
          period: 30,
          algorithm: 'SHA1'
        }
      }
    }
  }

  // 2. 空格分隔：「账号/邮箱 密钥」
  const spaceParts = line.split(/\s+/).filter(Boolean)
  if (spaceParts.length >= 2) {
    const last = normalizeBase32Secret(spaceParts[spaceParts.length - 1])
    if (last && last.length >= 8) {
      const label = spaceParts.slice(0, -1).join(' ').slice(0, 80)
      return {
        issuer: label.includes('@') ? 'Google' : '批量导入',
        label: label || '未命名账号',
        secretBase32: last,
        digits: 6,
        period: 30,
        algorithm: 'SHA1'
      }
    }
  }

  // 3. 整行本身就是纯 Base32 密钥（允许中间含空格或横杠）
  const bare = normalizeBase32Secret(line)
  if (bare && bare.length >= 8) {
    return {
      issuer: '未分类',
      label: `密钥 ${bare.slice(0, 4)}…${bare.slice(-4)}`,
      secretBase32: bare,
      digits: 6,
      period: 30,
      algorithm: 'SHA1'
    }
  }

  return null
}

function generateTotpWindow(params: {
  issuer: string
  label: string
  secretBase32: string
  digits: 6 | 8
  period: number
  algorithm: TwoFaAlgorithm
}): { code: string; nextCode: string; windowEndMs: number } {
  const totp = new OTPAuth.TOTP({
    issuer: params.issuer,
    label: params.label,
    algorithm: params.algorithm,
    digits: params.digits,
    period: params.period,
    secret: OTPAuth.Secret.fromBase32(params.secretBase32)
  })
  const now = Date.now()
  const periodMs = params.period * 1000
  const windowStartMs = Math.floor(now / periodMs) * periodMs
  const windowEndMs = windowStartMs + periodMs
  return {
    code: totp.generate({ timestamp: windowStartMs }),
    nextCode: totp.generate({ timestamp: windowEndMs }),
    windowEndMs
  }
}

function toLiveItem(rec: StoredTwoFaRecord): TwoFaLiveItem {
  const plain = decryptSecret(rec.secretEnc)
  const digits = normalizeDigits(rec.digits)
  const period = normalizePeriod(rec.period)
  const algorithm = normalizeAlgorithm(rec.algorithm)
  let code = '0'.repeat(digits)
  let nextCode = '0'.repeat(digits)
  let windowEndMs = (Math.floor(Date.now() / (period * 1000)) + 1) * period * 1000

  if (plain) {
    try {
      const generated = generateTotpWindow({
        issuer: rec.issuer,
        label: rec.label,
        secretBase32: plain,
        digits,
        period,
        algorithm
      })
      code = generated.code
      nextCode = generated.nextCode
      windowEndMs = generated.windowEndMs
    } catch {
      // keep safe fallback digits
    }
  }

  return {
    id: rec.id,
    issuer: rec.issuer,
    label: rec.label,
    note: rec.note,
    digits,
    period,
    algorithm,
    pinned: Boolean(rec.pinned),
    sessionId: rec.sessionId ?? null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    code,
    nextCode,
    windowEndMs
  }
}

function sortRecords(list: StoredTwoFaRecord[]): StoredTwoFaRecord[] {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return b.createdAt - a.createdAt
  })
}

export interface TwoFaModule {
  listLive(): TwoFaLiveItem[]
  onSessionsDeleted(ids: string[]): Promise<void>
  registerIpc(): void
}

export function createTwoFaModule(deps: {
  storage: CloudDockStorage
  getMainWindow: () => BrowserWindow | null
  getActiveWebContents: () => WebContents | null
  getTargetRunningBrowser?: (preferredSessionId?: string) => RunningBrowserWindowInfo | null
  listRunningBrowsers?: () => RunningBrowserWindowInfo[]
  syncFrontmostBrowsers?: () => Promise<RunningBrowserWindowInfo[]>
  focusRunningBrowser?: (sessionId: string) => Promise<boolean>
}): TwoFaModule {
  function listLive(): TwoFaLiveItem[] {
    const entries = deps.storage.getCached().twoFaEntries ?? []
    return sortRecords(entries).map(toLiveItem)
  }

  function broadcast(items: TwoFaLiveItem[]): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(TWO_FA_CHANNELS.changed, items)
    }
  }

  function preview(payload: PreviewTwoFaPayload): PreviewTwoFaResult {
    const parsed = parseSingleInput(payload ?? {})
    if (!parsed.ok) {
      return {
        ok: false,
        error: parsed.error,
        issuer: '',
        label: '',
        secretNormalized: '',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
        code: '',
        nextCode: '',
        windowEndMs: Date.now() + 30_000
      }
    }
    const { params } = parsed
    const generated = generateTotpWindow(params)
    return {
      ok: true,
      issuer: params.issuer,
      label: params.label,
      secretNormalized: params.secretBase32,
      digits: params.digits,
      period: params.period,
      algorithm: params.algorithm,
      ...generated
    }
  }

  async function create(payload: CreateTwoFaPayload): Promise<TwoFaActionResult> {
    const parsed = parseSingleInput(payload ?? {})
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }
    const { params } = parsed
    const now = Date.now()
    const record: StoredTwoFaRecord = {
      id: `2fa-${now.toString(36)}-${randomBytes(3).toString('hex')}`,
      issuer: params.issuer,
      label: params.label,
      note: (payload.note ?? '').trim().slice(0, 120),
      digits: params.digits,
      period: params.period,
      algorithm: params.algorithm,
      pinned: Boolean(payload.pinned),
      sessionId:
        typeof payload.sessionId === 'string' && payload.sessionId.trim()
          ? payload.sessionId.trim()
          : null,
      secretEnc: encryptSecret(params.secretBase32),
      createdAt: now,
      updatedAt: now
    }

    const items = await deps.storage.mutate((db) => {
      db.twoFaEntries = Array.isArray(db.twoFaEntries) ? db.twoFaEntries : []
      db.twoFaEntries.unshift(record)
      return sortRecords(db.twoFaEntries).map(toLiveItem)
    })

    broadcast(items)
    const createdItem = items.find((x) => x.id === record.id)
    return { ok: true, item: createdItem, items }
  }

  async function update(payload: UpdateTwoFaPayload): Promise<TwoFaActionResult> {
    if (!payload?.id) {
      return { ok: false, error: '缺少 2FA 条目 ID' }
    }

    let nextSecretBase32: string | null = null
    if (typeof payload.secret === 'string' && payload.secret.trim()) {
      const parsed = parseSingleInput({ rawInput: payload.secret })
      if (!parsed.ok) {
        return { ok: false, error: parsed.error }
      }
      nextSecretBase32 = parsed.params.secretBase32
    }

    let found = false
    const items = await deps.storage.mutate((db) => {
      db.twoFaEntries = Array.isArray(db.twoFaEntries) ? db.twoFaEntries : []
      const target = db.twoFaEntries.find((x) => x.id === payload.id)
      if (!target) return sortRecords(db.twoFaEntries).map(toLiveItem)
      found = true
      if (typeof payload.issuer === 'string' && payload.issuer.trim()) {
        target.issuer = payload.issuer.trim().slice(0, 48)
      }
      if (typeof payload.label === 'string' && payload.label.trim()) {
        target.label = payload.label.trim().slice(0, 80)
      }
      if (typeof payload.note === 'string') {
        target.note = payload.note.trim().slice(0, 120)
      }
      if (payload.digits !== undefined) {
        target.digits = normalizeDigits(payload.digits)
      }
      if (payload.period !== undefined) {
        target.period = normalizePeriod(payload.period)
      }
      if (payload.algorithm !== undefined) {
        target.algorithm = normalizeAlgorithm(payload.algorithm)
      }
      if (typeof payload.pinned === 'boolean') {
        target.pinned = payload.pinned
      }
      if (payload.sessionId !== undefined) {
        target.sessionId =
          typeof payload.sessionId === 'string' && payload.sessionId.trim()
            ? payload.sessionId.trim()
            : null
      }
      if (nextSecretBase32) {
        target.secretEnc = encryptSecret(nextSecretBase32)
      }
      target.updatedAt = Date.now()
      return sortRecords(db.twoFaEntries).map(toLiveItem)
    })

    if (!found) {
      return { ok: false, error: '未找到对应的 2FA 条目' }
    }

    broadcast(items)
    return { ok: true, item: items.find((x) => x.id === payload.id), items }
  }

  async function remove(id: string): Promise<TwoFaActionResult> {
    if (!id) return { ok: false, error: '缺少 2FA 条目 ID' }
    const items = await deps.storage.mutate((db) => {
      db.twoFaEntries = (db.twoFaEntries ?? []).filter((x) => x.id !== id)
      return sortRecords(db.twoFaEntries).map(toLiveItem)
    })
    broadcast(items)
    return { ok: true, items }
  }

  async function revealSecret(id: string): Promise<RevealTwoFaSecretResult> {
    if (!id) return { ok: false, error: '缺少 2FA 条目 ID' }
    const db = await deps.storage.load()
    const rec = (db.twoFaEntries ?? []).find((x) => x.id === id)
    if (!rec) return { ok: false, error: '未找到对应的 2FA 条目' }
    const plain = decryptSecret(rec.secretEnc)
    if (!plain) {
      return { ok: false, error: '原密钥解密失败（可能来自其他电脑的钥匙串加密），请重新粘贴覆盖' }
    }
    let otpauthUri: string | undefined
    try {
      const totp = new OTPAuth.TOTP({
        issuer: rec.issuer,
        label: rec.label,
        algorithm: normalizeAlgorithm(rec.algorithm),
        digits: normalizeDigits(rec.digits),
        period: normalizePeriod(rec.period),
        secret: OTPAuth.Secret.fromBase32(plain)
      })
      otpauthUri = totp.toString()
    } catch {
      otpauthUri = undefined
    }
    return { ok: true, secret: plain, otpauthUri }
  }

  async function batchImport(payload: BatchImportTwoFaPayload): Promise<BatchImportTwoFaResult> {
    const rawText = (payload?.rawText ?? '').trim()
    if (!rawText) {
      return {
        ok: false,
        importedCount: 0,
        duplicateCount: 0,
        failedLines: [],
        items: listLive(),
        error: '粘贴内容为空'
      }
    }

    const lines = rawText.split(/\r?\n/)
    const parsedBatch: ParsedTotpParams[] = []
    const failedLines: string[] = []

    for (const rawLine of lines) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const parsed = parseBatchLine(trimmed)
      if (parsed) parsedBatch.push(parsed)
      else failedLines.push(trimmed.slice(0, 60))
    }

    if (parsedBatch.length === 0) {
      return {
        ok: false,
        importedCount: 0,
        duplicateCount: 0,
        failedLines,
        items: listLive(),
        error: '未识别到有效的 Base32 密钥或 otpauth:// 链接'
      }
    }

    let importedCount = 0
    let duplicateCount = 0
    const defaultSessionId =
      typeof payload.defaultSessionId === 'string' && payload.defaultSessionId.trim()
        ? payload.defaultSessionId.trim()
        : null

    const items = await deps.storage.mutate((db) => {
      db.twoFaEntries = Array.isArray(db.twoFaEntries) ? db.twoFaEntries : []
      const existingSecrets = new Set<string>()
      for (const item of db.twoFaEntries) {
        const plain = decryptSecret(item.secretEnc)
        if (plain) existingSecrets.add(plain)
      }

      const baseTs = Date.now()
      for (let i = 0; i < parsedBatch.length; i += 1) {
        const p = parsedBatch[i]
        if (existingSecrets.has(p.secretBase32)) {
          duplicateCount += 1
          continue
        }
        existingSecrets.add(p.secretBase32)
        const ts = baseTs + i
        db.twoFaEntries.unshift({
          id: `2fa-${ts.toString(36)}-${randomBytes(3).toString('hex')}`,
          issuer: p.issuer,
          label: p.label,
          note: '',
          digits: p.digits,
          period: p.period,
          algorithm: p.algorithm,
          pinned: false,
          sessionId: defaultSessionId,
          secretEnc: encryptSecret(p.secretBase32),
          createdAt: ts,
          updatedAt: ts
        })
        importedCount += 1
      }
      return sortRecords(db.twoFaEntries).map(toLiveItem)
    })

    if (importedCount > 0) {
      broadcast(items)
    }

    return {
      ok: importedCount > 0 || duplicateCount > 0,
      importedCount,
      duplicateCount,
      failedLines,
      items
    }
  }

  async function exportUris(): Promise<ExportTwoFaResult> {
    const db = await deps.storage.load()
    const entries = sortRecords(db.twoFaEntries ?? [])
    if (entries.length === 0) {
      return { ok: false, count: 0, error: '当前没有可导出的 2FA 条目' }
    }

    const today = new Date().toISOString().slice(0, 10)
    const win = deps.getMainWindow()
    const saveOpts = {
      title: '导出 2FA 备份（标准 otpauth:// 格式）',
      defaultPath: `2fa-backup-${today}.txt`,
      filters: [{ name: 'Text Files', extensions: ['txt'] }]
    }
    const picked =
      win && !win.isDestroyed()
        ? await dialog.showSaveDialog(win, saveOpts)
        : await dialog.showSaveDialog(saveOpts)

    if (picked.canceled || !picked.filePath) {
      return { ok: false, canceled: true, count: 0 }
    }

    const lines: string[] = []
    for (const rec of entries) {
      const plain = decryptSecret(rec.secretEnc)
      if (!plain) continue
      const totp = new OTPAuth.TOTP({
        issuer: rec.issuer,
        label: rec.label,
        algorithm: normalizeAlgorithm(rec.algorithm),
        digits: normalizeDigits(rec.digits),
        period: normalizePeriod(rec.period),
        secret: OTPAuth.Secret.fromBase32(plain)
      })
      lines.push(totp.toString())
    }

    await writeFile(picked.filePath, `${lines.join('\n')}\n`, 'utf8')
    return { ok: true, filePath: picked.filePath, count: lines.length }
  }

  function buildCandidateRunningBrowsers(
    primaryIds: Array<string | null | undefined>,
    runningList?: RunningBrowserWindowInfo[],
    strictPreferred = false
  ): RunningBrowserWindowInfo[] {
    const all = runningList ?? deps.listRunningBrowsers?.() ?? []
    const byId = new Map(all.map((inst) => [inst.sessionId, inst]))
    const ordered: RunningBrowserWindowInfo[] = []
    const seen = new Set<string>()
    for (const sid of primaryIds) {
      if (!sid || seen.has(sid)) continue
      const hit = byId.get(sid) ?? deps.getTargetRunningBrowser?.(sid) ?? null
      if (hit && !seen.has(hit.sessionId)) {
        seen.add(hit.sessionId)
        ordered.push(hit)
      }
    }
    if (strictPreferred && ordered.length > 0) {
      return ordered
    }
    for (const inst of all) {
      if (!seen.has(inst.sessionId)) {
        seen.add(inst.sessionId)
        ordered.push(inst)
      }
    }
    if (ordered.length === 0) {
      const fallback = deps.getTargetRunningBrowser?.()
      if (fallback) ordered.push(fallback)
    }
    return ordered
  }

  async function fillActive(
    id: string,
    preferredSessionId?: string | null
  ): Promise<FillTwoFaResult> {
    const db = await deps.storage.load()
    const rec = (db.twoFaEntries ?? []).find((x) => x.id === id)
    if (!rec) {
      return { ok: false, error: '未找到对应的 2FA 条目' }
    }
    const live = toLiveItem(rec)
    clipboard.writeText(live.code)

    const runningList =
      (await deps.syncFrontmostBrowsers?.().catch(() => null)) ?? deps.listRunningBrowsers?.() ?? []
    const explicitSid = preferredSessionId?.trim() || null
    // 若前端明确传入目标运行窗口（含防误填确认后选择的窗口），严格只填该窗口，绝不跨窗误填到其他账号
    const candidates = explicitSid
      ? buildCandidateRunningBrowsers([explicitSid], runningList, true)
      : buildCandidateRunningBrowsers([rec.sessionId], runningList, false)
    if (candidates.length > 0) {
      let lastReason: string | undefined
      for (const running of candidates) {
        const res = await fillIntoCdpBrowser(running.cdpPort, live.code, 'otp', async () => {
          await deps.focusRunningBrowser?.(running.sessionId)
        })
        if (res.inserted) {
          return { ok: true, code: live.code, inserted: true }
        }
        lastReason = res.reason
      }
      return { ok: true, code: live.code, inserted: false, reason: lastReason || 'no-target' }
    }

    const wc = deps.getActiveWebContents()
    if (!wc || wc.isDestroyed()) {
      return { ok: true, code: live.code, inserted: false, reason: 'no-running-browser' }
    }
    const res = await fillIntoWebContents(wc, deps.getMainWindow(), live.code, 'otp')
    return { ok: true, code: live.code, inserted: res.inserted, reason: res.reason }
  }

  async function fillCode(
    rawCode: string,
    preferredSessionId?: string | null
  ): Promise<FillTwoFaResult> {
    const clean = typeof rawCode === 'string' ? rawCode.replace(/\s+/g, '').trim() : ''
    if (!clean || clean.length > 32) {
      return { ok: false, error: '验证码为空或格式无效' }
    }
    clipboard.writeText(clean)

    const runningList =
      (await deps.syncFrontmostBrowsers?.().catch(() => null)) ?? deps.listRunningBrowsers?.() ?? []
    const explicitSid = preferredSessionId?.trim() || null
    const candidates = buildCandidateRunningBrowsers([explicitSid], runningList, Boolean(explicitSid))
    if (candidates.length > 0) {
      let lastReason: string | undefined
      for (const running of candidates) {
        const res = await fillIntoCdpBrowser(running.cdpPort, clean, 'otp', async () => {
          await deps.focusRunningBrowser?.(running.sessionId)
        })
        if (res.inserted) {
          return { ok: true, code: clean, inserted: true }
        }
        lastReason = res.reason
      }
      return { ok: true, code: clean, inserted: false, reason: lastReason || 'no-target' }
    }

    const wc = deps.getActiveWebContents()
    if (!wc || wc.isDestroyed()) {
      return { ok: true, code: clean, inserted: false, reason: 'no-running-browser' }
    }
    const res = await fillIntoWebContents(wc, deps.getMainWindow(), clean, 'otp')
    return { ok: true, code: clean, inserted: res.inserted, reason: res.reason }
  }

  async function onSessionsDeleted(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    const removedSet = new Set(ids)
    let touched = false
    const items = await deps.storage.mutate((db) => {
      db.twoFaEntries = Array.isArray(db.twoFaEntries) ? db.twoFaEntries : []
      for (const item of db.twoFaEntries) {
        if (item.sessionId && removedSet.has(item.sessionId)) {
          item.sessionId = null
          item.updatedAt = Date.now()
          touched = true
        }
      }
      return sortRecords(db.twoFaEntries).map(toLiveItem)
    })
    if (touched) {
      broadcast(items)
    }
  }

  function registerIpc(): void {
    ipcMain.handle(TWO_FA_CHANNELS.list, async (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      await deps.storage.load()
      return listLive()
    })
    ipcMain.handle(TWO_FA_CHANNELS.preview, (e, payload: PreviewTwoFaPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return preview(payload)
    })
    ipcMain.handle(TWO_FA_CHANNELS.create, (e, payload: CreateTwoFaPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return create(payload)
    })
    ipcMain.handle(TWO_FA_CHANNELS.update, (e, payload: UpdateTwoFaPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return update(payload)
    })
    ipcMain.handle(TWO_FA_CHANNELS.delete, (e, id: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return remove(id)
    })
    ipcMain.handle(TWO_FA_CHANNELS.revealSecret, (e, id: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return revealSecret(id)
    })
    ipcMain.handle(TWO_FA_CHANNELS.batchImport, (e, payload: BatchImportTwoFaPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return batchImport(payload)
    })
    ipcMain.handle(TWO_FA_CHANNELS.exportUris, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return exportUris()
    })
    ipcMain.handle(
      TWO_FA_CHANNELS.fillActive,
      (e, id: string, preferredSessionId?: string | null) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return fillActive(id, preferredSessionId)
      }
    )
    ipcMain.handle(
      TWO_FA_CHANNELS.fillCode,
      (e, code: string, preferredSessionId?: string | null) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return fillCode(code, preferredSessionId)
      }
    )
  }

  return {
    listLive,
    onSessionsDeleted,
    registerIpc
  }
}
