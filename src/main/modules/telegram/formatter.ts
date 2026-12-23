// Telegram 通知消息格式化与双平台独立欠费阈值判定（纯函数层，零 Electron 运行时依赖，易于单元测试）
// 严格规则：
// 1. 绝不在 Telegram 通知中输出 GCP 原始显示（负=余/正=欠）或 AI Studio 原始显示（正=余/负=欠）；
//    一律换算为直观的「余 / 🔴欠费」+ 原币绝对值 + 美元折算值！
// 2. 银行卡默认原样输出（cardDisplayMode === 'raw'，不强制脱敏）；仅当该推送目标显式切为 'last4' 时展示后 4 位。
// 3. 长消息自动按账号条目边界拆分为 <= 3850 字符的分片，永不触发 Telegram 4096 字符截断错误。

import {
  convertToUsd,
  formatCurrencyAmount,
  resolveAisCurrency,
  resolveGcpCurrency,
  roundCurrency,
  type AccountMeta,
  type BillingSnapshot,
  type CollectorFlaggedItem,
  type TelegramCardDisplayMode,
  type TelegramNotifyConfig
} from '../../../shared/modules'
import type { TelegramAlertCooldownEntry } from '../storage'

const TELEGRAM_SAFE_CHUNK_LIMIT = 3850

export interface TelegramAccountBillingRow {
  sessionId: string
  sessionName: string
  note?: string
  meta?: AccountMeta
  billing?: BillingSnapshot
}

export interface TelegramSummaryBuildInput {
  appName: string
  triggerLabel: string
  nowMs: number
  totalCount: number
  okCount: number
  needLoginCount: number
  skippedProxyCount: number
  failedCount: number
  accounts: TelegramAccountBillingRow[]
  rates: Record<string, number>
  includeTrialCredits: boolean
}

export interface TelegramDebtAlertHit {
  sessionId: string
  accountLabel: string
  bankCard: string
  platform: 'gcp' | 'ais'
  platformLabel: string
  currency: string
  debtOriginal: number
  debtUsd: number
  thresholdUsd: number
  isEscalated: boolean
  deltaUsd: number
  gcpLine: string
  aisLine: string
}

export interface TelegramTrialAlertHit {
  sessionId: string
  accountLabel: string
  bankCard: string
  currency: string
  trialRemaining: number
  trialUsd: number
  trialDaysLeft: number | null
  reasons: string[]
}

export function escapeTelegramHtml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** 格式化通知时间（YYYY-MM-DD HH:mm） */
export function formatNotifyTimestamp(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 提取用于通知的谷歌账号标识（优先邮箱，其次窗口名） */
export function resolveAccountLabel(row: {
  sessionName: string
  note?: string
  meta?: Pick<AccountMeta, 'email'>
}): string {
  const email = row.meta?.email?.trim()
  if (email && email.includes('@')) return email
  const name = row.sessionName?.trim() || ''
  if (name.includes('@')) return name
  if (email) return email
  const note = row.note?.trim()
  if (note && note.includes('@')) return note
  return name || '未命名账号'
}

/**
 * 格式化银行卡字段：
 * - mode === 'raw'（默认）：完全原样返回用户输入（全卡号发全卡号，******6352 发 ******6352，6352 发 6352），绝不强制脱敏！
 * - mode === 'last4'：仅当用户在某个大群单独开启精简模式时显示 **** + 后 4 位。
 */
export function formatBankCardForTarget(
  bankCard: string | undefined,
  mode: TelegramCardDisplayMode
): string {
  const clean = (bankCard ?? '').trim()
  if (!clean) return '未填写'
  if (mode === 'raw') return clean
  const compact = clean.replace(/[\s-]+/g, '')
  if (compact.length <= 4) return clean
  return `****${compact.slice(-4)}`
}

/** 格式化金额（原币 + 非美元附带美元折算，如 RM8.00(=$1.80) 或 $12.50） */
export function formatOriginalAndUsd(
  absAmount: number,
  currency: string,
  rates: Record<string, number>
): string {
  const cur = (currency || 'USD').trim().toUpperCase()
  const orig = formatCurrencyAmount(Math.abs(absAmount), cur, { compact: true })
  if (cur === 'USD') return orig
  const usd = convertToUsd(Math.abs(absAmount), cur, rates)
  const usdStr = formatCurrencyAmount(usd, 'USD', { compact: true })
  return `${orig}(=${usdStr})`
}

/**
 * 将单平台已归一化的余额（正=余，负=欠）格式化为不含原始正负混淆的直观文本：
 * - GCP 余额 8 MYR -> `余 RM8.00 (=$1.80)`
 * - GCP 欠费 19.59 MYR -> `🔴 <b>欠费 RM19.59</b> (=$4.40)`
 * - AS 欠费 12.30 USD -> `🔴 <b>欠费 $12.30</b>`
 */
export function formatNormalizedPlatformLine(
  platform: 'gcp' | 'ais',
  balance: number | null | undefined,
  debt: number | null | undefined,
  currency: string,
  rates: Record<string, number>
): string {
  const label = platform === 'gcp' ? 'GCP' : 'AS'
  if (balance === null || balance === undefined || !Number.isFinite(balance)) {
    return `• ${label}：未采集`
  }
  const cur = (currency || 'USD').trim().toUpperCase()
  const actualDebt =
    typeof debt === 'number' && Number.isFinite(debt) && debt > 0
      ? debt
      : balance < 0
        ? roundCurrency(Math.abs(balance))
        : 0
  if (actualDebt > 0) {
    const orig = formatCurrencyAmount(actualDebt, cur, { compact: true })
    const usdSuffix =
      cur === 'USD'
        ? ''
        : ` (=${formatCurrencyAmount(convertToUsd(actualDebt, cur, rates), 'USD', { compact: true })})`
    return `• ${label}：🔴 <b>欠费 ${orig}</b>${usdSuffix}`
  }
  const orig = formatCurrencyAmount(balance, cur, { compact: true })
  const usdSuffix =
    cur === 'USD'
      ? ''
      : ` (=${formatCurrencyAmount(convertToUsd(balance, cur, rates), 'USD', { compact: true })})`
  return `• ${label}：余 ${orig}${usdSuffix}`
}

/** 兼容旧单行格式导出（保留单测与日志可读性） */
export function formatNormalizedPlatformStatus(
  platform: 'gcp' | 'ais',
  balance: number | null | undefined,
  debt: number | null | undefined,
  currency: string,
  rates: Record<string, number>
): string {
  const tag = platform === 'gcp' ? 'GCP' : 'AS'
  if (balance === null || balance === undefined || !Number.isFinite(balance)) {
    return `${tag}未采集`
  }
  const actualDebt =
    typeof debt === 'number' && Number.isFinite(debt) && debt > 0
      ? debt
      : balance < 0
        ? roundCurrency(Math.abs(balance))
        : 0
  if (actualDebt > 0) {
    return `🔴${tag}欠费 ${formatOriginalAndUsd(actualDebt, currency, rates)}`
  }
  return `${tag}余 ${formatOriginalAndUsd(balance, currency, rates)}`
}

/** 获取单平台精确欠费额（原币与 USD，无欠费返回 0） */
export function resolvePlatformDebt(
  balance: number | null | undefined,
  debt: number | null | undefined,
  currency: string,
  rates: Record<string, number>
): { debtOriginal: number; debtUsd: number } {
  let debtOriginal = 0
  if (typeof debt === 'number' && Number.isFinite(debt) && debt > 0) {
    debtOriginal = roundCurrency(debt)
  } else if (typeof balance === 'number' && Number.isFinite(balance) && balance < 0) {
    debtOriginal = roundCurrency(Math.abs(balance))
  }
  if (debtOriginal <= 0) return { debtOriginal: 0, debtUsd: 0 }
  return {
    debtOriginal,
    debtUsd: convertToUsd(debtOriginal, currency, rates)
  }
}

/** 将多条 HTML 段落按条目边界打包成 <= maxLen 字符的消息分片（条目之间以空行分隔，阅读清爽不拥挤） */
export function packTelegramChunks(
  buildHeader: (page: number, totalPages: number) => string,
  blocks: string[],
  maxLen = TELEGRAM_SAFE_CHUNK_LIMIT
): string[] {
  if (blocks.length === 0) {
    return [buildHeader(1, 1)]
  }
  const separator = '\n\n'
  // 预留分页标题行长度
  const sampleHeader = buildHeader(99, 99)
  const headerBudget = sampleHeader.length + separator.length
  const bodyLimit = Math.max(400, maxLen - headerBudget)

  const groups: string[][] = []
  let current: string[] = []
  let currentLen = 0

  for (const rawBlock of blocks) {
    const block = rawBlock.length > bodyLimit ? `${rawBlock.slice(0, bodyLimit - 1)}…` : rawBlock
    const addLen = current.length === 0 ? block.length : block.length + separator.length
    if (current.length > 0 && currentLen + addLen > bodyLimit) {
      groups.push(current)
      current = [block]
      currentLen = block.length
    } else {
      current.push(block)
      currentLen += addLen
    }
  }
  if (current.length > 0) groups.push(current)

  const totalPages = groups.length
  return groups.map(
    (group, idx) => `${buildHeader(idx + 1, totalPages)}${separator}${group.join(separator)}`
  )
}

/** 构建「采集完成汇总报表」消息分片（HTML 格式，零 GCP/AS 原始正负显示） */
export function buildSummaryMessageChunks(
  input: TelegramSummaryBuildInput,
  cardMode: TelegramCardDisplayMode,
  maxLen = TELEGRAM_SAFE_CHUNK_LIMIT
): string[] {
  let totalCreditUsd = 0
  let totalDebtUsd = 0
  let totalTrialUsd = 0
  let debtAccountCount = 0

  const enriched = input.accounts.map((row) => {
    const b = row.billing
    const gCur = resolveGcpCurrency(b)
    const aCur = resolveAisCurrency(b)
    const gBal = b?.gcpBalance ?? null
    const aBal = b?.aisBalance ?? null
    const gDebt = resolvePlatformDebt(gBal, b?.gcpDebt, gCur, input.rates)
    const aDebt = resolvePlatformDebt(aBal, b?.aisDebt, aCur, input.rates)

    if (gBal !== null) {
      const gUsd = convertToUsd(gBal, gCur, input.rates)
      if (gUsd > 0) totalCreditUsd += gUsd
      else if (gUsd < 0) totalDebtUsd += Math.abs(gUsd)
    }
    if (aBal !== null) {
      const aUsd = convertToUsd(aBal, aCur, input.rates)
      if (aUsd > 0) totalCreditUsd += aUsd
      else if (aUsd < 0) totalDebtUsd += Math.abs(aUsd)
    }
    if (b?.gcpTrialRemaining && b.gcpTrialRemaining > 0) {
      totalTrialUsd += convertToUsd(b.gcpTrialRemaining, gCur, input.rates)
    }

    const totalRowDebtUsd = roundCurrency(gDebt.debtUsd + aDebt.debtUsd)
    if (totalRowDebtUsd > 0) debtAccountCount += 1

    return {
      row,
      gCur,
      aCur,
      totalRowDebtUsd,
      hasData: gBal !== null || aBal !== null
    }
  })

  // 欠费账号永远排在最前面，方便一眼看到重点
  enriched.sort((a, b) => {
    if (a.totalRowDebtUsd !== b.totalRowDebtUsd) return b.totalRowDebtUsd - a.totalRowDebtUsd
    if (a.hasData !== b.hasData) return a.hasData ? -1 : 1
    return 0
  })

  const statusParts = [`成功 ${input.okCount}/${input.totalCount}`]
  if (debtAccountCount > 0) statusParts.push(`欠费 ${debtAccountCount}`)
  if (input.needLoginCount > 0) statusParts.push(`待登录 ${input.needLoginCount}`)
  if (input.skippedProxyCount > 0) statusParts.push(`代理熔断 ${input.skippedProxyCount}`)
  if (input.failedCount > 0) statusParts.push(`未读到 ${input.failedCount}`)

  const creditStr = formatCurrencyAmount(roundCurrency(totalCreditUsd), 'USD', { compact: true })
  const debtStr = formatCurrencyAmount(roundCurrency(totalDebtUsd), 'USD', { compact: true })
  const trialStr = formatCurrencyAmount(roundCurrency(totalTrialUsd), 'USD', { compact: true })

  const blocks = enriched.map((item, idx) => {
    const label = escapeTelegramHtml(resolveAccountLabel(item.row))
    const card = escapeTelegramHtml(formatBankCardForTarget(item.row.meta?.bankCard, cardMode))
    const b = item.row.billing
    const lines: string[] = [
      `<b>${idx + 1}.</b> <code>${label}</code>`,
      `卡号：<code>${card}</code>`,
      formatNormalizedPlatformLine('gcp', b?.gcpBalance, b?.gcpDebt, item.gCur, input.rates),
      formatNormalizedPlatformLine('ais', b?.aisBalance, b?.aisDebt, item.aCur, input.rates)
    ]
    if (input.includeTrialCredits && b?.gcpTrialRemaining && b.gcpTrialRemaining > 0) {
      const origTrial = formatCurrencyAmount(b.gcpTrialRemaining, item.gCur, { compact: true })
      const usdTrial =
        item.gCur === 'USD'
          ? ''
          : `=${formatCurrencyAmount(convertToUsd(b.gcpTrialRemaining, item.gCur, input.rates), 'USD', { compact: true })}`
      const daysText = b.gcpTrialDaysLeft !== null ? `${b.gcpTrialDaysLeft}天` : ''
      const metaParen = [usdTrial, daysText].filter(Boolean).join(' · ')
      lines.push(`• 赠金：${origTrial}${metaParen ? ` (${metaParen})` : ''}`)
    }
    return lines.join('\n')
  })

  return packTelegramChunks(
    (page, totalPages) => {
      const pageTag = totalPages > 1 ? `（第 ${page}/${totalPages} 页）` : ''
      const summaryLine = input.includeTrialCredits
        ? `可用 <b>${creditStr}</b> ｜ 欠费 <b>${debtStr}</b> ｜ 赠金 ${trialStr}`
        : `可用 <b>${creditStr}</b> ｜ 欠费 <b>${debtStr}</b>`
      return [
        `📊 <b>${escapeTelegramHtml(input.appName)} · 账单汇总${pageTag}</b>`,
        `${formatNotifyTimestamp(input.nowMs)} · ${escapeTelegramHtml(input.triggerLabel)}`,
        `<blockquote>${statusParts.join(' · ')}\n${summaryLine}</blockquote>`
      ].join('\n')
    },
    blocks,
    maxLen
  )
}

/**
 * 评估双平台独立欠费预警（GCP 与 AI Studio 分别按各自的 USD 阈值独立判定）：
 * - 阈值 = 0 表示只要欠费 > $0 即告警；阈值 > 0 表示欠费 >= 阈值触发告警。
 * - 防刷屏冷却：同账号同平台在冷却时间内不重复报；但若欠费继续扩大（+$0.01 以上）立刻打破冷却！
 * - 欠费结清后自动清除冷却记录，下次再欠立刻告警。
 */
export function evaluateDebtAlerts(params: {
  accounts: TelegramAccountBillingRow[]
  rates: Record<string, number>
  cfg: Pick<
    TelegramNotifyConfig,
    | 'gcpDebtAlertEnabled'
    | 'gcpDebtThresholdUsd'
    | 'aisDebtAlertEnabled'
    | 'aisDebtThresholdUsd'
    | 'alertCooldownMinutes'
  >
  cooldownState: Record<string, TelegramAlertCooldownEntry>
  nowMs: number
  /** 仅单账号读账单时避免误清其他账号的冷却键 */
  scopedOnly?: boolean
}): {
  hits: TelegramDebtAlertHit[]
  nextCooldownState: Record<string, TelegramAlertCooldownEntry>
} {
  const { accounts, rates, cfg, nowMs } = params
  const nextCooldown: Record<string, TelegramAlertCooldownEntry> = { ...params.cooldownState }
  const cooldownMs = Math.max(0, cfg.alertCooldownMinutes) * 60_000
  const hits: TelegramDebtAlertHit[] = []

  const checkPlatform = (
    row: TelegramAccountBillingRow,
    platform: 'gcp' | 'ais',
    enabled: boolean,
    thresholdUsd: number
  ): void => {
    const b = row.billing
    const key = `${row.sessionId}:${platform}`
    const gCur = resolveGcpCurrency(b)
    const aCur = resolveAisCurrency(b)
    const cur = platform === 'gcp' ? gCur : aCur
    const { debtOriginal, debtUsd } = resolvePlatformDebt(
      platform === 'gcp' ? b?.gcpBalance : b?.aisBalance,
      platform === 'gcp' ? b?.gcpDebt : b?.aisDebt,
      cur,
      rates
    )

    const meetsThreshold =
      enabled && debtUsd > 0 && (thresholdUsd <= 0 ? debtUsd > 0 : debtUsd >= thresholdUsd)

    if (!meetsThreshold) {
      // 欠费已还清或低于阈值 → 重置冷却，下次再触发立刻通知
      if (debtUsd <= 0) {
        delete nextCooldown[key]
      }
      return
    }

    const prev = nextCooldown[key]
    let shouldAlert = true
    let isEscalated = false
    let deltaUsd = 0

    if (prev && cooldownMs > 0) {
      const elapsed = nowMs - prev.lastAlertAt
      const increased = debtUsd > prev.lastDebtUsd + 0.01
      if (increased) {
        shouldAlert = true
        isEscalated = true
        deltaUsd = roundCurrency(debtUsd - prev.lastDebtUsd)
      } else if (elapsed < cooldownMs) {
        shouldAlert = false
      }
    }

    if (!shouldAlert) return

    nextCooldown[key] = {
      lastAlertAt: nowMs,
      lastDebtUsd: debtUsd
    }

    hits.push({
      sessionId: row.sessionId,
      accountLabel: resolveAccountLabel(row),
      bankCard: (row.meta?.bankCard ?? '').trim(),
      platform,
      platformLabel: platform === 'gcp' ? '谷歌云 (GCP/VT)' : 'AI Studio (AS)',
      currency: cur,
      debtOriginal,
      debtUsd,
      thresholdUsd,
      isEscalated,
      deltaUsd,
      gcpLine: formatNormalizedPlatformLine('gcp', b?.gcpBalance, b?.gcpDebt, gCur, rates),
      aisLine: formatNormalizedPlatformLine('ais', b?.aisBalance, b?.aisDebt, aCur, rates)
    })
  }

  for (const row of accounts) {
    checkPlatform(row, 'gcp', cfg.gcpDebtAlertEnabled, cfg.gcpDebtThresholdUsd)
    checkPlatform(row, 'ais', cfg.aisDebtAlertEnabled, cfg.aisDebtThresholdUsd)
  }

  return { hits, nextCooldownState: nextCooldown }
}

/** 构建「独立欠费特别预警」消息分片（按账号归并，同一账号双平台欠费合并为 1 块，绝不重复刷屏） */
export function buildDebtAlertChunks(params: {
  appName: string
  hits: TelegramDebtAlertHit[]
  cfg: Pick<TelegramNotifyConfig, 'gcpDebtThresholdUsd' | 'aisDebtThresholdUsd'>
  cardMode: TelegramCardDisplayMode
  rates: Record<string, number>
  nowMs: number
  maxLen?: number
}): string[] {
  const { appName, hits, cfg, cardMode, rates, nowMs, maxLen = TELEGRAM_SAFE_CHUNK_LIMIT } = params
  if (hits.length === 0) return []

  const gcpRule = cfg.gcpDebtThresholdUsd <= 0 ? '任意欠费(>$0)' : `≥$${cfg.gcpDebtThresholdUsd}`
  const aisRule = cfg.aisDebtThresholdUsd <= 0 ? '任意欠费(>$0)' : `≥$${cfg.aisDebtThresholdUsd}`

  // 按账号合并：同一账号同时欠 GCP 和 AS 时只显示 1 个卡片块，简洁清晰不重复
  const grouped = new Map<
    string,
    {
      accountLabel: string
      bankCard: string
      gcpHit?: TelegramDebtAlertHit
      aisHit?: TelegramDebtAlertHit
      gcpLine: string
      aisLine: string
    }
  >()
  for (const hit of hits) {
    const existing = grouped.get(hit.sessionId) ?? {
      accountLabel: hit.accountLabel,
      bankCard: hit.bankCard,
      gcpLine: hit.gcpLine,
      aisLine: hit.aisLine
    }
    if (hit.platform === 'gcp') existing.gcpHit = hit
    else existing.aisHit = hit
    grouped.set(hit.sessionId, existing)
  }

  const formatHitLine = (label: string, hit: TelegramDebtAlertHit): string => {
    const cur = (hit.currency || 'USD').trim().toUpperCase()
    const orig = formatCurrencyAmount(hit.debtOriginal, cur, { compact: true })
    const usdSuffix =
      cur === 'USD'
        ? ''
        : ` (=${formatCurrencyAmount(convertToUsd(hit.debtOriginal, cur, rates), 'USD', { compact: true })})`
    const escalated = hit.isEscalated ? ` ⬆️+$${hit.deltaUsd.toFixed(2)}` : ''
    return `• ${label}：🔴 <b>欠费 ${orig}</b>${usdSuffix}${escalated}`
  }

  const accountGroups = [...grouped.values()]
  const blocks = accountGroups.map((g, idx) => {
    const label = escapeTelegramHtml(g.accountLabel)
    const card = escapeTelegramHtml(formatBankCardForTarget(g.bankCard, cardMode))
    const lines: string[] = [
      `<b>${idx + 1}.</b> <code>${label}</code>`,
      `卡号：<code>${card}</code>`,
      g.gcpHit ? formatHitLine('GCP', g.gcpHit) : g.gcpLine,
      g.aisHit ? formatHitLine('AS', g.aisHit) : g.aisLine
    ]
    return lines.join('\n')
  })

  return packTelegramChunks(
    (page, totalPages) => {
      const pageTag = totalPages > 1 ? `（第 ${page}/${totalPages} 页）` : ''
      return [
        `🚨 <b>${escapeTelegramHtml(appName)} · 欠费预警${pageTag}</b>`,
        `${formatNotifyTimestamp(nowMs)} · 共 <b>${accountGroups.length}</b> 个账号命中（${hits.length} 项）`,
        `<blockquote>阈值：GCP ${gcpRule} ｜ AS ${aisRule}</blockquote>`
      ].join('\n')
    },
    blocks,
    maxLen
  )
}

/** 评估赠金低余额或临近过期预警 */
export function evaluateTrialAlerts(params: {
  accounts: TelegramAccountBillingRow[]
  rates: Record<string, number>
  cfg: Pick<TelegramNotifyConfig, 'trialAlertEnabled' | 'trialAlertMinUsd' | 'trialAlertMaxDays'>
}): TelegramTrialAlertHit[] {
  if (!params.cfg.trialAlertEnabled) return []
  const hits: TelegramTrialAlertHit[] = []
  for (const row of params.accounts) {
    const b = row.billing
    if (!b || b.gcpTrialRemaining === null || b.gcpTrialRemaining === undefined || b.gcpTrialRemaining <= 0) {
      continue
    }
    const gCur = resolveGcpCurrency(b)
    const trialUsd = convertToUsd(b.gcpTrialRemaining, gCur, params.rates)
    const reasons: string[] = []
    if (params.cfg.trialAlertMinUsd > 0 && trialUsd < params.cfg.trialAlertMinUsd) {
      reasons.push(`赠金不足 $${params.cfg.trialAlertMinUsd}`)
    }
    if (
      params.cfg.trialAlertMaxDays > 0 &&
      b.gcpTrialDaysLeft !== null &&
      b.gcpTrialDaysLeft !== undefined &&
      b.gcpTrialDaysLeft <= params.cfg.trialAlertMaxDays
    ) {
      reasons.push(`剩余仅 ${b.gcpTrialDaysLeft} 天`)
    }
    if (reasons.length > 0) {
      hits.push({
        sessionId: row.sessionId,
        accountLabel: resolveAccountLabel(row),
        bankCard: (row.meta?.bankCard ?? '').trim(),
        currency: gCur,
        trialRemaining: b.gcpTrialRemaining,
        trialUsd,
        trialDaysLeft: b.gcpTrialDaysLeft ?? null,
        reasons
      })
    }
  }
  return hits
}

/** 构建「异常状态 + 赠金提醒」消息分片 */
export function buildAnomalyAlertChunks(params: {
  appName: string
  flagged: CollectorFlaggedItem[]
  trialHits: TelegramTrialAlertHit[]
  accountMeta: Record<string, AccountMeta>
  rates: Record<string, number>
  cardMode: TelegramCardDisplayMode
  nowMs: number
  maxLen?: number
}): string[] {
  const {
    appName,
    flagged,
    trialHits,
    accountMeta,
    rates,
    cardMode,
    nowMs,
    maxLen = TELEGRAM_SAFE_CHUNK_LIMIT
  } = params
  const blocks: string[] = []

  const reasonLabel: Record<CollectorFlaggedItem['reason'], string> = {
    need_login: '🟡 掉登录停手',
    proxy_offline: '🔴 代理离线熔断',
    suspended: '⛔ 结算账户停用',
    error: '⚠️ 未识别金额'
  }

  let itemIdx = 0
  for (const item of flagged) {
    itemIdx += 1
    const meta = accountMeta[item.sessionId]
    const label = escapeTelegramHtml(resolveAccountLabel({ sessionName: item.name, meta }))
    const card = escapeTelegramHtml(formatBankCardForTarget(meta?.bankCard, cardMode))
    blocks.push(
      [
        `<b>${itemIdx}.</b> <code>${label}</code>`,
        `卡号：<code>${card}</code>`,
        `• ${reasonLabel[item.reason]}：${escapeTelegramHtml(item.detail)}`
      ].join('\n')
    )
  }

  for (const t of trialHits) {
    itemIdx += 1
    const label = escapeTelegramHtml(t.accountLabel)
    const card = escapeTelegramHtml(formatBankCardForTarget(t.bankCard, cardMode))
    const orig = formatCurrencyAmount(t.trialRemaining, t.currency, { compact: true })
    const usd =
      t.currency === 'USD'
        ? ''
        : `=${formatCurrencyAmount(convertToUsd(t.trialRemaining, t.currency, rates), 'USD', { compact: true })}`
    const days = t.trialDaysLeft !== null ? `剩${t.trialDaysLeft}天` : ''
    const paren = [usd, days].filter(Boolean).join(' · ')
    blocks.push(
      [
        `<b>${itemIdx}.</b> <code>${label}</code>`,
        `卡号：<code>${card}</code>`,
        `• 🎁 赠金提醒：${orig}${paren ? ` (${paren})` : ''} · ${escapeTelegramHtml(t.reasons.join(' / '))}`
      ].join('\n')
    )
  }

  if (blocks.length === 0) return []

  return packTelegramChunks(
    (page, totalPages) => {
      const pageTag = totalPages > 1 ? `（第 ${page}/${totalPages} 页）` : ''
      return [
        `⚠️ <b>${escapeTelegramHtml(appName)} · 异常与赠金提醒${pageTag}</b>`,
        `${formatNotifyTimestamp(nowMs)} · 共 <b>${blocks.length}</b> 项需关注`
      ].join('\n')
    },
    blocks,
    maxLen
  )
}
