// Google AI Studio 账单解析插件
// 财务口径：页面原始正数（如 +$150.00）= 还有多少钱；页面原始负数（如 -$12.30）= 当前欠款多少钱。

import type { WebContents } from 'electron'
import {
  MULTI_CURRENCY_REGEX_SOURCE,
  MULTI_CURRENCY_SUFFIX_REGEX_SOURCE,
  parseSignedCurrencyText
} from '../../../../shared/modules'
import type { BillingPageProvider, ProviderExtractResult } from './base.provider'

interface DomAisExtract {
  href: string
  needLogin: boolean
  balanceCandidate: string | null
  pageCurrencyHint: string | null
  sampleLines: string[]
}

const AIS_DOM_SCRIPT = `(() => {
  const href = location.href || '';
  const text = (document.body && document.body.innerText) ? document.body.innerText : '';
  const lower = text.toLowerCase();
  const needLogin = href.includes('accounts.google.com') || lower.includes('sign in to google ai studio');
  const lines = text.split(/\\n+/).map(l => l.trim()).filter(Boolean);
  const moneyPrefixRe = new RegExp(${JSON.stringify(MULTI_CURRENCY_REGEX_SOURCE)}, 'i');
  const moneySuffixRe = new RegExp(${JSON.stringify(MULTI_CURRENCY_SUFFIX_REGEX_SOURCE)}, 'i');
  const matchMoney = (s) => {
    const m1 = moneyPrefixRe.exec(s);
    if (m1) return m1[0];
    const m2 = moneySuffixRe.exec(s);
    return m2 ? m2[0] : null;
  };

  let pageCurrencyHint = null;
  const curHintMatch = /(?:currency|币种|货币)\\s*[:：]?\\s*(MYR|USD|CNY|RMB|HKD|SGD|TWD|JPY|KRW|THB|IDR|VND|PHP|INR|EUR|GBP|AUD|CAD|BRL|TRY|MXN|AED|SAR|CHF|NZD)/i.exec(text);
  if (curHintMatch) pageCurrencyHint = curHintMatch[1].toUpperCase();

  const labels = [
    'available balance', 'remaining balance', 'credit balance', 'current balance',
    'balance', 'credits', 'remaining', 'total spend', 'usage',
    '可用余额', '剩余余额', '账户余额', '余额', '剩余额度', '当前消费'
  ];

  let balanceCandidate = null;
  for (let i = 0; i < lines.length; i++) {
    const ll = lines[i].toLowerCase();
    if (labels.some(k => ll.includes(k))) {
      const windowText = [lines[i], lines[i + 1] || '', lines[i + 2] || ''].join(' ');
      const m = matchMoney(windowText);
      if (m) {
        balanceCandidate = m;
        break;
      }
    }
  }

  if (!balanceCandidate) {
    for (const l of lines) {
      const m = matchMoney(l);
      if (m) {
        balanceCandidate = m;
        break;
      }
    }
  }

  return {
    href,
    needLogin,
    balanceCandidate,
    pageCurrencyHint,
    sampleLines: lines.slice(0, 12)
  };
})()`

export const aiStudioBillingProvider: BillingPageProvider = {
  id: 'ai_studio',
  label: 'Google AI Studio',
  defaultUrl: 'https://aistudio.google.com/spend',

  matchesUrl(url: string): boolean {
    const lower = url.toLowerCase()
    return lower.includes('aistudio.google.com') || lower.includes('makersuite.google.com')
  },

  async extractFromWebContents(wc: WebContents): Promise<ProviderExtractResult> {
    const pageUrl = wc.getURL()
    if (pageUrl.toLowerCase().includes('accounts.google.com')) {
      return {
        ok: false,
        platform: 'ai_studio',
        pageUrl,
        currency: 'USD',
        rawText: null,
        rawAmount: null,
        needLogin: true,
        error: '检测到 Google 登录页面，请先在此窗口完成登录'
      }
    }

    try {
      let timer: ReturnType<typeof setTimeout> | null = null
      const data = (await Promise.race([
        wc.executeJavaScript(AIS_DOM_SCRIPT, true),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('AI Studio 页面脚本读取超时')), 8_000)
        })
      ]).finally(() => {
        if (timer) clearTimeout(timer)
      })) as DomAisExtract
      if (data.needLogin) {
        return {
          ok: false,
          platform: 'ai_studio',
          pageUrl: data.href || pageUrl,
          currency: 'USD',
          rawText: null,
          rawAmount: null,
          needLogin: true,
          error: 'AI Studio 登录态已过期，请先完成登录'
        }
      }

      const parsed = data.balanceCandidate
        ? parseSignedCurrencyText(data.balanceCandidate, data.pageCurrencyHint ?? undefined)
        : null
      if (!parsed) {
        return {
          ok: false,
          platform: 'ai_studio',
          pageUrl: data.href || pageUrl,
          currency: 'USD',
          rawText: null,
          rawAmount: null,
          error: '未在当前 AI Studio 页面识别到余额数字（请切到 AI Studio 计费/用量页面后再试）',
          debugHint: data.sampleLines.join(' | ').slice(0, 260)
        }
      }

      return {
        ok: true,
        platform: 'ai_studio',
        pageUrl: data.href || pageUrl,
        currency: parsed.currency,
        rawText: parsed.rawText,
        rawAmount: parsed.amount
      }
    } catch (error) {
      return {
        ok: false,
        platform: 'ai_studio',
        pageUrl,
        currency: 'USD',
        rawText: null,
        rawAmount: null,
        error: `AI Studio 页面解析异常：${error instanceof Error ? error.message : String(error)}`
      }
    }
  }
}
