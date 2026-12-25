// 谷歌云（GCP / Vertex AI 结算页）与内嵌 Cloud Prepay（AI Studio 预付款）跨帧账单解析插件
// 实测 2026 Google Cloud 结构：
// 1. /billing/<ACCOUNT_ID>/payment 页中内嵌 2 个跨域 payments.google.com/payments/.../embedded_landing_page iframe：
//    - 后付费（Google Cloud 服务）：显示「您的余额 / Your balance」（原值负数=余款，正数=欠款）
//    - 预付款（Cloud Prepay - AI Studio）：显示「赠金余额 / Credit balance」（原值正数=余款，负数=欠款）
// 2. /billing/<ACCOUNT_ID>/credits 页（及概览页横幅）显示免费试用/促销赠金剩余金额与剩余天数。
// 通过 Electron 特权 wc.mainFrame.framesInSubtree 直接读取全部跨域子帧，零遗漏、零误抓。

import type { WebContents } from 'electron'
import type { CdpFrameRunner } from '../../cdp-adapter'
import {
  GOOGLE_QUICK_URLS,
  MULTI_CURRENCY_REGEX_SOURCE,
  MULTI_CURRENCY_SUFFIX_REGEX_SOURCE,
  parseSignedCurrencyText,
  roundCurrency
} from '../../../../shared/modules'
import type { BillingPageProvider, ProviderExtractResult } from './base.provider'

const BILLING_ID_RE = /([A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6})/i

const MONEY_PREFIX_RE = new RegExp(MULTI_CURRENCY_REGEX_SOURCE, 'i')
const MONEY_SUFFIX_RE = new RegExp(MULTI_CURRENCY_SUFFIX_REGEX_SOURCE, 'i')

function matchMoneyToken(text: string): string | null {
  if (!text) return null
  // 统一把不间断空格 \u00A0 / 窄空格等归一为普通空格，防止 MYR\u00A0440.00 匹配异常
  const norm = text.replace(/[\u00A0\u2009\u202F]/g, ' ')
  const m1 = MONEY_PREFIX_RE.exec(norm)
  if (m1) return m1[0].trim()
  const m2 = MONEY_SUFFIX_RE.exec(norm)
  return m2 ? m2[0].trim() : null
}

function splitCleanLines(text: string): string[] {
  return text
    .replace(/[\u00A0\u2009\u202F]/g, ' ')
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
}

function detectPageCurrencyHint(text: string): string | undefined {
  const m =
    /(?:currency|币种|货币)\s*[:：]?\s*(MYR|USD|CNY|RMB|HKD|SGD|TWD|JPY|KRW|THB|IDR|VND|PHP|INR|EUR|GBP|AUD|CAD|BRL|TRY|MXN|AED|SAR|CHF|NZD)/i.exec(
      text
    )
  return m ? m[1].toUpperCase() : undefined
}

function parseFlexibleDateMs(text: string): number | null {
  if (!text) return null
  const clean = text.replace(/[\u00A0\u2009\u202F]/g, ' ').trim()
  // 1. 中文日期：2027年8月17日
  const zh = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(clean)
  if (zh) {
    return new Date(Number(zh[1]), Number(zh[2]) - 1, Number(zh[3])).getTime()
  }
  // 2. ISO 日期：2027-08-17 或 2027/08/17
  const iso = /(20\d{2})[-/](\d{1,2})[-/](\d{1,2})/.exec(clean)
  if (iso) {
    return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])).getTime()
  }
  // 3. 英文日期：Aug 17, 2027 或 17 Aug 2027
  const en = /(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d{2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+20\d{2}/i.exec(
    clean
  )
  if (en) {
    const t = Date.parse(en[0])
    if (Number.isFinite(t)) return t
  }
  return null
}

function extractDaysLeftFromEndDate(endDateText: string): number | null {
  const ts = parseFlexibleDateMs(endDateText)
  if (ts === null) return null
  const diff = Math.ceil((ts - Date.now()) / 86_400_000)
  return diff >= 0 && diff <= 3650 ? diff : null
}

function extractDaysLeft(text: string): number | null {
  const zh = /剩余\s*(\d{1,3})\s*天/.exec(text)
  if (zh) return Number(zh[1])
  const en = /(\d{1,3})\s*days?\s*(?:remaining|left)/i.exec(text)
  if (en) return Number(en[1])
  return null
}

export interface FrameTextSnapshot {
  url: string
  isTop: boolean
  text: string
  links: string[]
}

const FRAME_JS_TIMEOUT_MS = 6_000

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs = FRAME_JS_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('frame executeJavaScript timeout')), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function isPaymentsEmbedUrl(rawUrl: string): boolean {
  if (!rawUrl) return false
  const lower = rawUrl.toLowerCase()
  if (
    lower.includes('auth_warmup') ||
    lower.startsWith('about:') ||
    lower.startsWith('javascript:')
  ) {
    return false
  }
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return host === 'payments.google.com' || host === 'pay.google.com'
  } catch {
    return lower.includes('payments.google.com/') || lower.includes('pay.google.com/')
  }
}

/** 遍历 WebContents 主帧及全部跨域 payments.google.com / pay.google.com 子帧，提取纯文本与链接（同时兼容真内核 CDP OOPIF 与 Electron WebContents） */
export async function collectBillingFrames(wc: WebContents): Promise<FrameTextSnapshot[]> {
  if (wc.isDestroyed()) return []
  const cdpFramesFn = (
    wc as unknown as { __listCdpFrames?: () => Promise<CdpFrameRunner[]> }
  ).__listCdpFrames

  const frameEntries: Array<{
    url: string
    isTop: boolean
    isDestroyed: () => boolean
    executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>
  }> = cdpFramesFn
    ? await cdpFramesFn()
    : (wc.mainFrame?.framesInSubtree ?? []).map((frame) => ({
        url: frame.url || '',
        isTop: frame === wc.mainFrame,
        isDestroyed: () => frame.isDestroyed(),
        executeJavaScript: (code: string, userGesture = true) =>
          frame.executeJavaScript(code, userGesture)
      }))

  const results: FrameTextSnapshot[] = []

  for (const frame of frameEntries) {
    if (frame.isDestroyed()) continue
    const url = frame.url || ''
    const isTop = frame.isTop
    const isPaymentsEmbed = !isTop && isPaymentsEmbedUrl(url)

    if (!isTop && !isPaymentsEmbed) continue

    try {
      const payload = (await runWithTimeout(
        frame.executeJavaScript(
          `(() => {
            const text = document.body ? (document.body.innerText || '') : '';
            const links = [];
            if (window === window.top) {
              document.querySelectorAll('a[href]').forEach((a) => {
                const h = a.getAttribute('href') || '';
                if (h.includes('billing')) links.push(h);
              });
            }
            return { text: text.slice(0, 12000), links: links.slice(0, 40) };
          })()`,
          true
        )
      )) as { text: string; links: string[] }
      results.push({
        url,
        isTop,
        text: payload?.text || '',
        links: Array.isArray(payload?.links) ? payload.links : []
      })
    } catch {
      // 忽略尚未加载完毕或已销毁的瞬态子帧
    }
  }

  return results
}

export interface BillingDiscoveryState {
  href: string
  needLogin: boolean
  suspended: boolean
  noBillingAccount: boolean
  billingAccountId: string | null
  hasPaymentIframeReady: boolean
  readyPaymentFrameCount: number
  paymentFrameCount: number
  topTextPreview: string
}

/** 探测当前 GCP 页面状态：是否掉登录、是否无结算账号、结算账号 ID、以及 payments iframe 是否已渲染完毕 */
export async function inspectBillingPageState(wc: WebContents): Promise<BillingDiscoveryState> {
  const href = wc.isDestroyed() ? '' : wc.getURL()
  const lowerHref = href.toLowerCase()
  if (lowerHref.includes('accounts.google.com')) {
    return {
      href,
      needLogin: true,
      suspended: false,
      noBillingAccount: false,
      billingAccountId: null,
      hasPaymentIframeReady: false,
      readyPaymentFrameCount: 0,
      paymentFrameCount: 0,
      topTextPreview: ''
    }
  }

  const frames = await collectBillingFrames(wc)
  const top = frames.find((f) => f.isTop)
  const topText = top?.text || ''
  const topLower = topText.toLowerCase()

  const needLogin =
    topLower.includes('sign in to continue to google cloud') ||
    topLower.includes('登录以继续使用 google cloud')

  const suspended =
    topLower.includes('billing account is closed') ||
    topLower.includes('billing account has been suspended') ||
    topLower.includes('your billing account is suspended') ||
    topText.includes('结算账号已停用') ||
    topText.includes('结算账号已关闭') ||
    topText.includes('账单账号已被暂停')

  // 从当前 URL、顶层链接或页面正文里提取标准 18 位结算账号 ID (XXXXXX-XXXXXX-XXXXXX)
  let billingAccountId: string | null = null
  const urlMatch = BILLING_ID_RE.exec(href)
  if (urlMatch) {
    billingAccountId = urlMatch[1].toUpperCase()
  }
  if (!billingAccountId && top) {
    for (const link of top.links) {
      const m = BILLING_ID_RE.exec(link)
      if (m) {
        billingAccountId = m[1].toUpperCase()
        break
      }
    }
  }
  if (!billingAccountId) {
    const bodyMatch = BILLING_ID_RE.exec(topText)
    if (bodyMatch) billingAccountId = bodyMatch[1].toUpperCase()
  }

  const noBillingAccount =
    !billingAccountId &&
    (topLower.includes('add billing account') ||
      topLower.includes('you have no billing accounts') ||
      topLower.includes('agree and continue') ||
      topText.includes('添加结算账号') ||
      topText.includes('没有结算账号') ||
      topText.includes('同意并继续'))

  const payFrames = frames.filter((f) => !f.isTop && f.text.trim().length > 15)
  const readyPayFrames = payFrames.filter((f) => {
    const fl = f.text.toLowerCase()
    return (
      f.text.includes('您的余额') ||
      f.text.includes('您有一笔余额') ||
      f.text.includes('您的餘額') ||
      f.text.includes('您有一筆餘額') ||
      f.text.includes('没有结欠金额') ||
      f.text.includes('赠金余额') ||
      f.text.includes('贈金餘額') ||
      f.text.includes('后付费') ||
      f.text.includes('後付費') ||
      f.text.includes('预付费') ||
      f.text.includes('預付費') ||
      f.text.includes('随用随付') ||
      fl.includes('your balance') ||
      fl.includes('you have a credit') ||
      fl.includes('you have a balance') ||
      fl.includes('no balance due') ||
      fl.includes('credit balance') ||
      fl.includes('postpaid') ||
      fl.includes('prepaid') ||
      fl.includes('pay as you go') ||
      fl.includes('pospago') ||
      fl.includes('prepago') ||
      fl.includes('saldo')
    )
  })
  const hasPaymentIframeReady = readyPayFrames.length > 0

  return {
    href,
    needLogin,
    suspended,
    noBillingAccount,
    billingAccountId,
    hasPaymentIframeReady,
    readyPaymentFrameCount: readyPayFrames.length,
    paymentFrameCount: payFrames.length,
    topTextPreview: splitCleanLines(topText).slice(0, 10).join(' | ').slice(0, 260)
  }
}

/** 解析单个 payments.google.com 嵌入式子帧（精准区分「后付费 Google Cloud」与「预付费 Cloud Prepay / AI Studio」） */
export function parsePaymentsEmbeddedIframe(
  frame: FrameTextSnapshot
): { kind: 'gcp_postpaid' | 'ai_studio_prepay'; rawText: string; amount: number; currency: string; billingAccountId: string | null } | null {
  const text = frame.text
  if (!text || text.trim().length < 8) return null
  const lower = text.toLowerCase()
  const lines = splitCleanLines(text)
  const hintCur = detectPageCurrencyHint(text)
  const idMatch = BILLING_ID_RE.exec(text)
  const billingAccountId = idMatch ? idMatch[1].toUpperCase() : null

  const isExplicitPostpaid =
    lower.includes('postpaid') ||
    lower.includes('pay as you go') ||
    lower.includes('pospago') ||
    text.includes('后付费') ||
    text.includes('後付費') ||
    text.includes('随用随付') ||
    text.includes('隨用隨付')

  const isPrepayAiStudio =
    !isExplicitPostpaid &&
    (lower.includes('cloud prepay') ||
      lower.includes('gemini api') ||
      lower.includes('ai studio') ||
      lower.includes('buy credits') ||
      lower.includes('prepaid') ||
      lower.includes('prepago') ||
      lower.includes('recarga automática') ||
      text.includes('预付费') ||
      text.includes('預付費') ||
      text.includes('购买点数') ||
      text.includes('赠金余额') ||
      text.includes('贈金餘額') ||
      text.includes('自动充值') ||
      text.includes('自動儲值') ||
      text.includes('预扣服务费'))

  const isPostpaidGcp =
    !isPrepayAiStudio &&
    (isExplicitPostpaid ||
      lower.includes('your balance') ||
      lower.includes('you have a credit') ||
      lower.includes('you have a balance') ||
      lower.includes('no balance due') ||
      lower.includes('balance due') ||
      lower.includes('su saldo') ||
      lower.includes('tiene un saldo') ||
      text.includes('您的余额') ||
      text.includes('您有一笔余额') ||
      text.includes('您的餘額') ||
      text.includes('您有一筆餘額') ||
      text.includes('没有结欠金额') ||
      text.includes('沒有結欠金額'))

  if (!isPrepayAiStudio && !isPostpaidGcp) return null

  // 严格只抓顶部余额区标签对应的金额，严禁误抓「起付金额 threshold」「充入了 recharged」「最近一次付款」或下方「交易历史」行
  const targetLabels = isPrepayAiStudio
    ? [
        '赠金余额',
        '贈金餘額',
        '预付余额',
        '預付餘額',
        '可用余额',
        '可用餘額',
        '当前余额',
        '您的余额',
        'credit balance',
        'prepaid balance',
        'available balance',
        'your balance',
        'current balance',
        'saldo de crédito',
        'saldo disponible'
      ]
    : [
        '您有一笔余额',
        '您有一筆餘額',
        '您的余额',
        '您的餘額',
        '当前余额',
        '目前餘額',
        '当前结余',
        '结欠金额',
        '結欠金額',
        '应付金额',
        '應付金額',
        '账单余额',
        'you have a credit',
        'you have a balance',
        'your credit',
        'your balance',
        'current balance',
        'balance due',
        'amount due',
        'tiene un saldo',
        'su saldo',
        'saldo actual'
      ]

  const ignorePatterns = [
    '起付金额',
    '起付金額',
    'threshold',
    '充入了',
    'recharged',
    'added ',
    '自动充值',
    '自動儲值',
    'auto-recharge',
    '最近一次付款',
    '付款金额',
    '付款金額',
    '手动支付',
    '手動支付',
    'last payment',
    'manual payment',
    'último pago',
    '交易',
    'transactions',
    '验证您的支付方式',
    '驗證您的付款方式',
    'verify your payment'
  ]

  const zeroDuePhrases = [
    '没有结欠金额',
    '沒有結欠金額',
    'no balance due',
    'sin saldo pendiente'
  ]

  let candidate: string | null = null
  for (let i = 0; i < Math.min(lines.length, 16); i += 1) {
    const l = lines[i]
    const ll = l.toLowerCase()
    if (ignorePatterns.some((ig) => ll.includes(ig))) continue
    // 跳过「没有结欠金额 / No balance due」副标题，防止误命中「结欠金额 / balance due」
    if (zeroDuePhrases.some((zp) => ll.includes(zp))) continue
    if (targetLabels.some((lbl) => ll.includes(lbl))) {
      // 优先检查本行与紧随其后的下一行（Google Payments 常见两行结构：Line0="您有一笔余额", Line1="-US$29.97"）
      candidate = matchMoneyToken(l) || matchMoneyToken(lines[i + 1] || '')
      if (candidate) break
    }
  }

  // 兜底：若标题变体未命中，在前 8 行里跳过告警条/起付/充值/历史付款找首个合法金额（适配冻卡红框把余额往下顶 2~3 行的场景）
  if (!candidate) {
    for (let i = 0; i < Math.min(lines.length, 8); i += 1) {
      const ll = lines[i].toLowerCase()
      if (ignorePatterns.some((ig) => ll.includes(ig))) continue
      if (zeroDuePhrases.some((zp) => ll.includes(zp))) continue
      const m = matchMoneyToken(lines[i])
      if (m) {
        candidate = m
        break
      }
    }
  }

  if (!candidate) return null
  const parsed = parseSignedCurrencyText(candidate, hintCur)
  if (!parsed) return null

  return {
    kind: isPrepayAiStudio ? 'ai_studio_prepay' : 'gcp_postpaid',
    rawText: parsed.rawText,
    amount: parsed.amount,
    currency: parsed.currency,
    billingAccountId
  }
}

/** 从 /billing/<ID>/credits 真实 HTML 表格（或概览页横幅）精准提取有效赠金剩余金额与结束日期剩余天数 */
export async function extractCreditsFromWebContents(wc: WebContents): Promise<{
  found: boolean
  currency: string | null
  trialRemaining: number | null
  trialDaysLeft: number | null
  debugPreview: string
}> {
  const hrefLower = (wc.isDestroyed() ? '' : wc.getURL()).toLowerCase()

  // 1. 优先对 /credits 页直接读取 DOM <table> 表头列索引（状态 / 剩余金额 / 结束日期），100% 精准排除「已过期」行与「开始日期」
  if (!wc.isDestroyed() && hrefLower.includes('/credits')) {
    try {
      const tableRows = (await runWithTimeout(
        wc.executeJavaScript(
          `Array.from(document.querySelectorAll('tr')).map(tr => Array.from(tr.querySelectorAll('th,td')).map(td => (td.innerText || '').replace(/[\\u00A0\\u2009\\u202F\\s]+/g, ' ').trim()))`,
          true
        )
      )) as string[][]

      if (Array.isArray(tableRows) && tableRows.length >= 2) {
        let headerRowIdx = -1
        let statusIdx = -1
        let remIdx = -1
        let endDateIdx = -1

        for (let r = 0; r < Math.min(tableRows.length, 5); r += 1) {
          const cols = tableRows[r]
          const sIdx = cols.findIndex((c) => {
            const cl = c.toLowerCase()
            return cl === '状态' || cl === 'status'
          })
          const rmIdx = cols.findIndex((c) => {
            const cl = c.toLowerCase()
            return (
              cl.includes('剩余金额') ||
              cl.includes('剩余价值') ||
              cl.includes('remaining value') ||
              cl.includes('remaining')
            )
          })
          if (sIdx >= 0 && rmIdx >= 0) {
            headerRowIdx = r
            statusIdx = sIdx
            remIdx = rmIdx
            endDateIdx = cols.findIndex((c) => {
              const cl = c.toLowerCase()
              return cl.includes('结束日期') || cl.includes('end date') || cl.includes('expir')
            })
            break
          }
        }

        if (headerRowIdx >= 0) {
          let activeSum = 0
          let activeCount = 0
          let detectedCur: string | null = null
          let nearestDays: number | null = null

          for (let r = headerRowIdx + 1; r < tableRows.length; r += 1) {
            const cols = tableRows[r]
            if (cols.length <= Math.max(statusIdx, remIdx)) continue
            const statusText = (cols[statusIdx] || '').trim()
            const statusLower = statusText.toLowerCase()
            const isExpiredOrInactive =
              statusText.includes('过期') ||
              statusText.includes('用完') ||
              statusText.includes('失效') ||
              statusText.includes('取消') ||
              statusLower.includes('expired') ||
              statusLower.includes('exhausted') ||
              statusLower.includes('inactive')
            const isActive =
              !isExpiredOrInactive &&
              (statusText.includes('可用') ||
                statusText.includes('有效') ||
                statusLower === 'available' ||
                statusLower === 'active')
            if (!isActive) continue

            const remToken = matchMoneyToken(cols[remIdx] || '')
            if (!remToken) continue
            const parsed = parseSignedCurrencyText(remToken)
            if (!parsed) continue

            activeSum += Math.abs(parsed.amount)
            activeCount += 1
            if (!detectedCur) detectedCur = parsed.currency

            if (endDateIdx >= 0 && cols[endDateIdx]) {
              const d = extractDaysLeftFromEndDate(cols[endDateIdx])
              if (d !== null && (nearestDays === null || d < nearestDays)) {
                nearestDays = d
              }
            }
          }

          if (activeCount > 0) {
            return {
              found: true,
              currency: detectedCur,
              trialRemaining: roundCurrency(activeSum),
              trialDaysLeft: nearestDays,
              debugPreview: `table-active-rows=${activeCount}`
            }
          }
          // 明确解析到了赠金表，但所有行均为已过期/无可用赠金 -> 精准记为 0，不再误扫正文
          return {
            found: true,
            currency: detectedCur,
            trialRemaining: 0,
            trialDaysLeft: null,
            debugPreview: 'table-no-active-credits'
          }
        }
      }
    } catch {
      // fall through to text scan
    }
  }

  const frames = await collectBillingFrames(wc)
  const top = frames.find((f) => f.isTop)
  const text = top?.text || ''
  const lines = splitCleanLines(text)
  const lower = text.toLowerCase()
  const hintCur = detectPageCurrencyHint(text)

  const noCredits =
    lower.includes('no credits') ||
    lower.includes('no promotional credits') ||
    lower.includes('you currently have no credits') ||
    text.includes('没有赠金') ||
    text.includes('暂无赠金') ||
    text.includes('无可用赠金') ||
    text.includes('没有可用的抵用金')

  if (noCredits) {
    return {
      found: false,
      currency: null,
      trialRemaining: null,
      trialDaysLeft: null,
      debugPreview: 'no-credits'
    }
  }

  const creditLabels = [
    'remaining value',
    'remaining credit',
    'credits remaining',
    'free trial credit',
    'promotional credit',
    'available credits',
    '剩余价值',
    '剩余金额',
    '剩余额度',
    '剩余赠金',
    '免费试用',
    '赠送金额',
    '抵用金余额',
    '可用赠金'
  ]

  let bestAmount: number | null = null
  let bestCur: string | null = null
  let bestDays: number | null = extractDaysLeft(text)

  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]
    const ll = l.toLowerCase()
    if (
      ll.includes('start your free trial') ||
      ll.includes('try google cloud free') ||
      l.includes('免费开始使用') ||
      l.includes('免费试用谷歌云')
    ) {
      continue
    }
    if (creditLabels.some((k) => ll.includes(k))) {
      const windowText = [lines[i], lines[i + 1] || '', lines[i + 2] || ''].join(' ')
      if (windowText.toLowerCase().includes('start your free trial')) continue
      const tok = matchMoneyToken(windowText)
      if (tok) {
        const parsed = parseSignedCurrencyText(tok, hintCur)
        if (parsed && parsed.amount >= 0) {
          bestAmount = roundCurrency(Math.abs(parsed.amount))
          bestCur = parsed.currency
          const localDays = extractDaysLeft(windowText)
          if (localDays !== null) bestDays = localDays
          break
        }
      }
    }
  }

  return {
    found: bestAmount !== null,
    currency: bestCur,
    trialRemaining: bestAmount,
    trialDaysLeft: bestDays,
    debugPreview: lines.slice(0, 12).join(' | ').slice(0, 260)
  }
}

export const gcpVtBillingProvider: BillingPageProvider = {
  id: 'gcp_vt',
  label: '谷歌云 (GCP / VT)',
  defaultUrl: GOOGLE_QUICK_URLS.gcpBilling,

  matchesUrl(url: string): boolean {
    const lower = url.toLowerCase()
    return lower.includes('console.cloud.google.com') || lower.includes('payments.google.com')
  },

  async extractFromWebContents(wc: WebContents): Promise<ProviderExtractResult> {
    const pageUrl = wc.getURL()
    if (pageUrl.toLowerCase().includes('accounts.google.com')) {
      return {
        ok: false,
        platform: 'gcp_vt',
        pageUrl,
        currency: 'USD',
        rawText: null,
        rawAmount: null,
        needLogin: true,
        error: '检测到 Google 登录页面，请先在此窗口完成登录'
      }
    }

    try {
      const discovery = await inspectBillingPageState(wc)
      if (discovery.needLogin) {
        return {
          ok: false,
          platform: 'gcp_vt',
          pageUrl: discovery.href || pageUrl,
          currency: 'USD',
          rawText: null,
          rawAmount: null,
          needLogin: true,
          error: '账号登录态已过期，请人工登录后再读取'
        }
      }

      const billingStatus = discovery.suspended ? 'Suspended' : 'Active'
      const frames = await collectBillingFrames(wc)
      const payFrames = frames.filter((f) => !f.isTop && f.text.trim().length > 0)

      let gcpPostpaid: ReturnType<typeof parsePaymentsEmbeddedIframe> = null
      let aisPrepay: ReturnType<typeof parsePaymentsEmbeddedIframe> = null

      for (const pf of payFrames) {
        const parsed = parsePaymentsEmbeddedIframe(pf)
        if (!parsed) continue
        if (parsed.kind === 'gcp_postpaid' && !gcpPostpaid) {
          gcpPostpaid = parsed
        } else if (parsed.kind === 'ai_studio_prepay' && !aisPrepay) {
          aisPrepay = parsed
        }
      }

      // 如果当前页是 payments.google.com 顶层页（非 iframe），也直接按同一逻辑解析
      const topFrame = frames.find((f) => f.isTop)
      if (!gcpPostpaid && !aisPrepay && topFrame && pageUrl.toLowerCase().includes('payments.google.com')) {
        const direct = parsePaymentsEmbeddedIframe(topFrame)
        if (direct?.kind === 'gcp_postpaid') gcpPostpaid = direct
        else if (direct?.kind === 'ai_studio_prepay') aisPrepay = direct
      }

      const companionAiStudio: ProviderExtractResult | null = aisPrepay
        ? {
            ok: true,
            platform: 'ai_studio',
            pageUrl: discovery.href || pageUrl,
            currency: aisPrepay.currency,
            rawText: aisPrepay.rawText,
            rawAmount: aisPrepay.amount,
            billingAccountId: aisPrepay.billingAccountId || discovery.billingAccountId
          }
        : null

      // 如果拿到了真实 payments.google.com 后付费余额（或仅存在预付费 AI Studio 余额），直接返回精准结果
      if (gcpPostpaid) {
        return {
          ok: true,
          platform: 'gcp_vt',
          pageUrl: discovery.href || pageUrl,
          currency: gcpPostpaid.currency,
          rawText: gcpPostpaid.rawText,
          rawAmount: gcpPostpaid.amount,
          billingStatus,
          billingAccountId: gcpPostpaid.billingAccountId || discovery.billingAccountId,
          companionAiStudio
        }
      }

      // 若当前处于 /credits 页面，直接提取赠金
      if (pageUrl.toLowerCase().includes('/credits')) {
        const credits = await extractCreditsFromWebContents(wc)
        if (credits.found) {
          return {
            ok: true,
            platform: 'gcp_vt',
            pageUrl: discovery.href || pageUrl,
            currency: credits.currency || 'USD',
            rawText: null,
            rawAmount: null,
            trialRemaining: credits.trialRemaining,
            trialDaysLeft: credits.trialDaysLeft,
            billingStatus,
            billingAccountId: discovery.billingAccountId
          }
        }
      }

      // 尚未开通 GCP 结算账号时立刻返回，严禁去扫注册引导页里的 "$300 free trial" 广告文案
      if (discovery.noBillingAccount && !discovery.billingAccountId && !gcpPostpaid && !aisPrepay) {
        return {
          ok: false,
          platform: 'gcp_vt',
          pageUrl: discovery.href || pageUrl,
          currency: 'USD',
          rawText: null,
          rawAmount: null,
          billingStatus,
          noBillingAccount: true,
          error: '该账号尚未开通 GCP 结算账号（或需先在网页同意服务条款）',
          debugHint: discovery.topTextPreview
        }
      }

      // 兜底：若用户在 /overview 页手动点「⚡ 读账单」，提取顶层余额与赠金，但跳过营销横幅
      const topText = topFrame?.text || ''
      const topLines = splitCleanLines(topText)
      const hintCur = detectPageCurrencyHint(topText)
      const balanceLabels = [
        'current balance',
        'balance due',
        'amount due',
        'total balance',
        'account balance',
        'ending balance',
        '当前余额',
        '结余',
        '应付金额',
        '待付金额',
        '账单余额',
        '账户余额',
        '未结余额',
        '您的余额'
      ]
      let fallbackBal: string | null = null
      for (let i = 0; i < topLines.length; i += 1) {
        const ll = topLines[i].toLowerCase()
        if (balanceLabels.some((k) => ll.includes(k))) {
          const w = [topLines[i], topLines[i + 1] || '', topLines[i + 2] || ''].join(' ')
          const tok = matchMoneyToken(w)
          if (tok) {
            fallbackBal = tok
            break
          }
        }
      }
      const parsedFallback = fallbackBal ? parseSignedCurrencyText(fallbackBal, hintCur) : null
      const creditsInfo = await extractCreditsFromWebContents(wc)

      if (parsedFallback || creditsInfo.found || companionAiStudio) {
        return {
          ok: true,
          platform: 'gcp_vt',
          pageUrl: discovery.href || pageUrl,
          currency: parsedFallback?.currency || creditsInfo.currency || companionAiStudio?.currency || 'USD',
          rawText: parsedFallback?.rawText ?? null,
          rawAmount: parsedFallback ? parsedFallback.amount : null,
          trialRemaining: creditsInfo.found ? creditsInfo.trialRemaining : null,
          trialDaysLeft: creditsInfo.trialDaysLeft,
          billingStatus,
          billingAccountId: discovery.billingAccountId,
          companionAiStudio
        }
      }

      if (discovery.noBillingAccount) {
        return {
          ok: false,
          platform: 'gcp_vt',
          pageUrl: discovery.href || pageUrl,
          currency: 'USD',
          rawText: null,
          rawAmount: null,
          billingStatus,
          noBillingAccount: true,
          error: '该账号尚未开通 GCP 结算账号（或需先在网页同意服务条款）',
          debugHint: discovery.topTextPreview
        }
      }

      return {
        ok: false,
        platform: 'gcp_vt',
        pageUrl: discovery.href || pageUrl,
        currency: 'USD',
        rawText: null,
        rawAmount: null,
        billingStatus,
        billingAccountId: discovery.billingAccountId,
        error: '未在当前页识别到账单金额（建议进入「结算 → 支付方式 /payment」页面后再点读取）',
        debugHint: discovery.topTextPreview
      }
    } catch (error) {
      return {
        ok: false,
        platform: 'gcp_vt',
        pageUrl,
        currency: 'USD',
        rawText: null,
        rawAmount: null,
        error: `页面解析异常：${error instanceof Error ? error.message : String(error)}`
      }
    }
  }
}
