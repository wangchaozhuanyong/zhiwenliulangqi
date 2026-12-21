// 可插拔平台账单解析器基接口（Phase 4 手动读取校准 + Phase 5 定时采集共用同一套 Provider）
// 以后需要新增微软云 (Azure) / AWS / OpenAI 账单采集，只需在此目录新建 1 个 Provider 文件并注册即可。

import type { WebContents } from 'electron'
import type { BillingPlatform } from '../../../../shared/modules'

export interface ProviderExtractResult {
  ok: boolean
  platform: BillingPlatform
  pageUrl: string
  currency: string
  rawText: string | null
  rawAmount: number | null
  trialRemaining?: number | null
  trialDaysLeft?: number | null
  billingStatus?: string | null
  billingAccountId?: string | null
  noBillingAccount?: boolean
  /** 当在 GCP /billing/<ID>/payment 页同时解析出同页嵌套的「预付款 - AI Studio (Cloud Prepay)」iframe 时一并返回 */
  companionAiStudio?: ProviderExtractResult | null
  needLogin?: boolean
  error?: string
  debugHint?: string
}

export interface BillingPageProvider {
  readonly id: BillingPlatform
  readonly label: string
  readonly defaultUrl: string
  matchesUrl(url: string): boolean
  extractFromWebContents(wc: WebContents): Promise<ProviderExtractResult>
}
