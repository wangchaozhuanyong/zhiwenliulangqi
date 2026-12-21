// Phase 4 双平台账单与多币种财务对账共享契约（纯类型 + 24 币种解析/格式化/USD 汇率折算纯函数，前后端共用）

import type { BillingSnapshot } from './clouddock.contract'

export type BillingPlatform = 'gcp_vt' | 'ai_studio'

export interface CurrencyMeta {
  code: string
  symbol: string
  label: string
  /** 1 USD 可兑换的该币种数量（离线基准参考汇率） */
  defaultPerUsd: number
  zeroDecimal?: boolean
}

export const SUPPORTED_CURRENCIES: CurrencyMeta[] = [
  { code: 'USD', symbol: '$', label: 'USD ($) 美元', defaultPerUsd: 1 },
  { code: 'MYR', symbol: 'RM', label: 'MYR (RM) 马来西亚林吉特/马币', defaultPerUsd: 4.45 },
  { code: 'CNY', symbol: 'CN¥', label: 'CNY (¥) 人民币', defaultPerUsd: 7.25 },
  { code: 'HKD', symbol: 'HK$', label: 'HKD (HK$) 港币', defaultPerUsd: 7.78 },
  { code: 'SGD', symbol: 'S$', label: 'SGD (S$) 新加坡元', defaultPerUsd: 1.34 },
  { code: 'TWD', symbol: 'NT$', label: 'TWD (NT$) 新台币', defaultPerUsd: 32.5 },
  { code: 'JPY', symbol: '¥', label: 'JPY (¥) 日元', defaultPerUsd: 155, zeroDecimal: true },
  { code: 'KRW', symbol: '₩', label: 'KRW (₩) 韩元', defaultPerUsd: 1430, zeroDecimal: true },
  { code: 'THB', symbol: '฿', label: 'THB (฿) 泰铢', defaultPerUsd: 34.5 },
  { code: 'IDR', symbol: 'Rp', label: 'IDR (Rp) 印尼盾', defaultPerUsd: 16200, zeroDecimal: true },
  { code: 'VND', symbol: '₫', label: 'VND (₫) 越南盾', defaultPerUsd: 25400, zeroDecimal: true },
  { code: 'PHP', symbol: '₱', label: 'PHP (₱) 菲律宾比索', defaultPerUsd: 58.5 },
  { code: 'INR', symbol: '₹', label: 'INR (₹) 印度卢比', defaultPerUsd: 85.0 },
  { code: 'EUR', symbol: '€', label: 'EUR (€) 欧元', defaultPerUsd: 0.95 },
  { code: 'GBP', symbol: '£', label: 'GBP (£) 英镑', defaultPerUsd: 0.79 },
  { code: 'AUD', symbol: 'A$', label: 'AUD (A$) 澳元', defaultPerUsd: 1.58 },
  { code: 'CAD', symbol: 'CA$', label: 'CAD (CA$) 加元', defaultPerUsd: 1.43 },
  { code: 'BRL', symbol: 'R$', label: 'BRL (R$) 巴西雷亚尔', defaultPerUsd: 6.05 },
  { code: 'TRY', symbol: '₺', label: 'TRY (₺) 土耳其里拉', defaultPerUsd: 35.0 },
  { code: 'MXN', symbol: 'MX$', label: 'MXN (MX$) 墨西哥比索', defaultPerUsd: 20.3 },
  { code: 'AED', symbol: 'AED ', label: 'AED 阿联酋迪拉姆', defaultPerUsd: 3.67 },
  { code: 'SAR', symbol: 'SAR ', label: 'SAR 沙特里亚尔', defaultPerUsd: 3.75 },
  { code: 'CHF', symbol: 'CHF ', label: 'CHF 瑞士法郎', defaultPerUsd: 0.89 },
  { code: 'NZD', symbol: 'NZ$', label: 'NZD (NZ$) 新西兰元', defaultPerUsd: 1.75 }
]

const CURRENCY_META_MAP: Record<string, CurrencyMeta> = Object.fromEntries(
  SUPPORTED_CURRENCIES.map((c) => [c.code, c])
)

export const DEFAULT_USD_EXCHANGE_RATES: Record<string, number> = Object.fromEntries(
  SUPPORTED_CURRENCIES.map((c) => [c.code, c.defaultPerUsd])
)

export interface ExchangeRatesSnapshot {
  base: 'USD'
  /** 1 USD 对应的各币种金额（如 MYR: 4.45 表示 $1 = RM 4.45） */
  rates: Record<string, number>
  updatedAt: number | null
  source: 'default' | 'online' | 'manual'
}

export const DEFAULT_EXCHANGE_RATES_SNAPSHOT: ExchangeRatesSnapshot = {
  base: 'USD',
  rates: { ...DEFAULT_USD_EXCHANGE_RATES },
  updatedAt: null,
  source: 'default'
}

export interface RefreshExchangeRatesResult {
  ok: boolean
  snapshot: ExchangeRatesSnapshot
  error?: string
}

export function getCurrencyMeta(code?: string | null): CurrencyMeta {
  const norm = (code || 'USD').trim().toUpperCase()
  return (
    CURRENCY_META_MAP[norm] ?? {
      code: norm || 'USD',
      symbol: `${norm} `,
      label: norm || 'USD',
      defaultPerUsd: 1
    }
  )
}

export function getCurrencySymbol(code?: string | null): string {
  return getCurrencyMeta(code).symbol
}

export function resolveGcpCurrency(snap?: Pick<BillingSnapshot, 'currency' | 'gcpCurrency'> | null): string {
  return (snap?.gcpCurrency || snap?.currency || 'USD').toUpperCase()
}

export function resolveAisCurrency(snap?: Pick<BillingSnapshot, 'currency' | 'aisCurrency'> | null): string {
  return (snap?.aisCurrency || snap?.currency || 'USD').toUpperCase()
}

/** 将任意币种金额按 1 USD = rate 折算为 USD（保留两位小数） */
export function convertToUsd(
  amount: number | null | undefined,
  currency?: string | null,
  rates?: Record<string, number> | null
): number {
  if (amount === null || amount === undefined || !Number.isFinite(amount) || amount === 0) return 0
  const code = (currency || 'USD').trim().toUpperCase()
  if (code === 'USD') return roundCurrency(amount)
  const rate =
    rates && typeof rates[code] === 'number' && Number.isFinite(rates[code]) && rates[code] > 0
      ? rates[code]
      : DEFAULT_USD_EXCHANGE_RATES[code]
  if (!rate || rate <= 0) return roundCurrency(amount)
  return roundCurrency(amount / rate)
}

/** 格式化带真实币种符号的金额（如 RM 1,280.50、$300.00、-¥45,000） */
export function formatCurrencyAmount(
  amount: number | null | undefined,
  currency = 'USD',
  opts?: { signed?: boolean; compact?: boolean; decimals?: number }
): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  const meta = getCurrencyMeta(currency)
  const decimals = opts?.decimals ?? (meta.zeroDecimal && Math.abs(amount) >= 100 ? 0 : 2)
  const absStr = Math.abs(amount).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })
  const needsSpace =
    !opts?.compact && /^[A-Za-z]+$/.test(meta.symbol.trim()) && !meta.symbol.endsWith(' ')
  const prefix = `${meta.symbol}${needsSpace ? ' ' : ''}`
  if (amount < 0) return `-${prefix}${absStr}`
  if (opts?.signed && amount > 0) return `+${prefix}${absStr}`
  return `${prefix}${absStr}`
}

export interface BillingHistoryEntry {
  id: string
  sessionId: string
  platform: BillingPlatform
  currency: string
  rawText: string
  rawAmount: number
  normalizedBalance: number
  debtAmount: number
  trialRemaining: number | null
  trialDaysLeft: number | null
  billingStatus: string | null
  source: 'manual_read' | 'manual_edit' | 'scheduled'
  collectedAt: number
}

export interface ManualUpsertBillingPayload {
  sessionId: string
  /** 兼容老参数；优先使用 gcpCurrency / aisCurrency */
  currency?: string
  gcpCurrency?: string
  aisCurrency?: string
  /** GCP/VT 页面原始值（负数 = 还有余款，正数 = 欠款） */
  gcpRawAmount?: number | null
  gcpRawText?: string | null
  gcpTrialRemaining?: number | null
  gcpTrialDaysLeft?: number | null
  gcpBillingStatus?: string | null
  /** AI Studio 页面原始值（正数 = 还有余款，负数 = 欠款） */
  aisRawAmount?: number | null
  aisRawText?: string | null
}

export interface ReadActivePageBillingResult {
  ok: boolean
  sessionId: string
  platform?: BillingPlatform
  currency?: string
  pageUrl?: string
  rawText?: string
  rawAmount?: number | null
  normalizedBalance?: number | null
  debtAmount?: number | null
  trialRemaining?: number | null
  trialDaysLeft?: number | null
  billingStatus?: string | null
  /** 全自动单号双平台直读汇总字段 */
  gcpCurrency?: string
  gcpBalance?: number | null
  gcpDebt?: number | null
  aisCurrency?: string
  aisBalance?: number | null
  aisDebt?: number | null
  summaryText?: string
  needLogin?: boolean
  error?: string
  debugHint?: string
}

export interface ExportBillingCsvResult {
  ok: boolean
  canceled?: boolean
  filePath?: string
  rowCount?: number
  error?: string
}

export interface ParsedCurrencyValue {
  rawText: string
  amount: number
  currency: string
}

/** 严格按用户定义换算谷歌云（GCP/VT）原始金额：
 * - 页面显示负数（如 -285.40 / -RM 1,280.50）=> 账号里还有多少钱（normalizedBalance = +285.40, debt = 0）
 * - 页面显示正数（如 +42.10 / RM 42.10） => 欠款多少钱（normalizedBalance = -42.10, debt = 42.10）
 */
export function normalizeGcpBillingAmount(rawAmount: number): {
  normalizedBalance: number
  debtAmount: number
} {
  const normalized = roundCurrency(-rawAmount)
  return {
    normalizedBalance: normalized === 0 ? 0 : normalized,
    debtAmount: normalized < 0 ? roundCurrency(Math.abs(normalized)) : 0
  }
}

/** 严格按用户定义换算 Google AI Studio 原始金额：
 * - 页面显示正数（如 +150.00）=> 还有多少钱（normalizedBalance = +150.00, debt = 0）
 * - 页面显示负数（如 -12.30） => 欠款多少钱（normalizedBalance = -12.30, debt = 12.30）
 */
export function normalizeAiStudioAmount(rawAmount: number): {
  normalizedBalance: number
  debtAmount: number
} {
  const normalized = roundCurrency(rawAmount)
  return {
    normalizedBalance: normalized === 0 ? 0 : normalized,
    debtAmount: normalized < 0 ? roundCurrency(Math.abs(normalized)) : 0
  }
}

export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

const CURRENCY_TOKEN_TO_ISO: Record<string, string> = {
  $: 'USD',
  'US$': 'USD',
  USD: 'USD',
  RM: 'MYR',
  MYR: 'MYR',
  'S$': 'SGD',
  SGD: 'SGD',
  'HK$': 'HKD',
  HKD: 'HKD',
  'NT$': 'TWD',
  TWD: 'TWD',
  'CN¥': 'CNY',
  CNY: 'CNY',
  RMB: 'CNY',
  'JP¥': 'JPY',
  '¥': 'JPY',
  JPY: 'JPY',
  '₩': 'KRW',
  KRW: 'KRW',
  '฿': 'THB',
  THB: 'THB',
  RP: 'IDR',
  IDR: 'IDR',
  '₫': 'VND',
  VND: 'VND',
  '₱': 'PHP',
  PHP: 'PHP',
  '₹': 'INR',
  INR: 'INR',
  '€': 'EUR',
  EUR: 'EUR',
  '£': 'GBP',
  GBP: 'GBP',
  'A$': 'AUD',
  'AU$': 'AUD',
  AUD: 'AUD',
  'CA$': 'CAD',
  'C$': 'CAD',
  CAD: 'CAD',
  'R$': 'BRL',
  BRL: 'BRL',
  '₺': 'TRY',
  TL: 'TRY',
  TRY: 'TRY',
  'MX$': 'MXN',
  MXN: 'MXN',
  AED: 'AED',
  SAR: 'SAR',
  CHF: 'CHF',
  'NZ$': 'NZD',
  NZD: 'NZD'
}

/** 供页面 DOM 采集脚本与共享解析器共用的多币种金额正则源（覆盖全球 24 种谷歌云主流结算币种） */
export const MULTI_CURRENCY_REGEX_SOURCE =
  '(?:\\(\\s*)?[+\\-−–]?\\s*(?:US\\$|HK\\$|NT\\$|CA\\$|AU\\$|NZ\\$|MX\\$|CN¥|JP¥|S\\$|A\\$|C\\$|R\\$|RM|Rp|MYR|USD|EUR|GBP|JPY|HKD|SGD|TWD|CNY|RMB|KRW|THB|IDR|VND|PHP|INR|AUD|CAD|BRL|TRY|MXN|AED|SAR|CHF|NZD|\\$|€|£|¥|₩|฿|₫|₱|₹|₺)\\s*[+\\-−–]?\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,4})?(?:\\s*\\))?'

export const MULTI_CURRENCY_SUFFIX_REGEX_SOURCE =
  '(?:\\(\\s*)?[+\\-−–]?\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,4})?\\s*(?:MYR|RM|USD|EUR|GBP|JPY|HKD|SGD|TWD|CNY|RMB|KRW|THB|IDR|VND|PHP|INR|AUD|CAD|BRL|TRY|MXN|AED|SAR|CHF|NZD)(?:\\s*\\))?'

/** 解析页面中带币种与正负号的金额字符串（支持 -$285.40、-RM 1,280.50、MYR 1,300.00、1,300.00 RM、(RM 85.00)、-Rp 4,500,000、−¥45,000 等） */
export function parseSignedCurrencyText(input: string, hintCurrency?: string): ParsedCurrencyValue | null {
  if (!input) return null
  const text = input.trim()
  // 匹配会计括号或前后正负号 + 币种符号/ISO代码（前缀或后缀） + 数字
  const regex =
    /(?<paren>\()?\s*(?<signPre>[+\-−–])?\s*(?<curPre>US\$|HK\$|NT\$|CA\$|AU\$|NZ\$|MX\$|CN¥|JP¥|S\$|A\$|C\$|R\$|RM|Rp|MYR|USD|EUR|GBP|JPY|HKD|SGD|TWD|CNY|RMB|KRW|THB|IDR|VND|PHP|INR|AUD|CAD|BRL|TRY|MXN|AED|SAR|CHF|NZD|\$|€|£|¥|₩|฿|₫|₱|₹|₺)?\s*(?<signMid>[+\-−–])?\s*(?<num>\d{1,3}(?:,\d{3})*(?:\.\d{1,4})?|\d+(?:\.\d{1,4})?)\s*(?<curPost>MYR|RM|USD|EUR|GBP|JPY|HKD|SGD|TWD|CNY|RMB|KRW|THB|IDR|VND|PHP|INR|AUD|CAD|BRL|TRY|MXN|AED|SAR|CHF|NZD)?\s*(?<parenClose>\))?/i
  const m = regex.exec(text)
  if (!m?.groups?.num) return null

  const rawNum = Number(m.groups.num.replace(/,/g, ''))
  if (!Number.isFinite(rawNum)) return null

  const signToken = m.groups.signPre || m.groups.signMid || ''
  const isParenNeg = Boolean(m.groups.paren && m.groups.parenClose)
  const isNeg = isParenNeg || signToken === '-' || signToken === '−' || signToken === '–'

  const rawToken = (m.groups.curPre || m.groups.curPost || '').trim().toUpperCase()
  let currency = CURRENCY_TOKEN_TO_ISO[rawToken] || (hintCurrency ? hintCurrency.toUpperCase() : 'USD')
  // ¥ 在中文环境下若页面上下文指明 CNY/RMB 则按 CNY
  if (rawToken === '¥' && hintCurrency && hintCurrency.toUpperCase() === 'CNY') {
    currency = 'CNY'
  }

  const signed = isNeg && rawNum !== 0 ? -Math.abs(rawNum) : Math.abs(rawNum)

  return {
    rawText: m[0].trim(),
    amount: roundCurrency(signed),
    currency
  }
}

export const BILLING_CHANNELS = {
  listLatest: 'clouddock:billing:list-latest',
  listHistory: 'clouddock:billing:list-history',
  readActivePage: 'clouddock:billing:read-active-page',
  manualUpsert: 'clouddock:billing:manual-upsert',
  exportCsv: 'clouddock:billing:export-csv',
  getExchangeRates: 'clouddock:billing:get-exchange-rates',
  refreshExchangeRates: 'clouddock:billing:refresh-exchange-rates',
  updateExchangeRates: 'clouddock:billing:update-exchange-rates',
  exchangeRatesChanged: 'clouddock:billing:exchange-rates-changed',
  changed: 'clouddock:billing:changed'
} as const
