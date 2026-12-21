import type { BillingPlatform } from '../../../../shared/modules'
import type { BillingPageProvider, ProviderExtractResult } from './base.provider'
import { gcpVtBillingProvider } from './gcp-vt.provider'
import { aiStudioBillingProvider } from './ai-studio.provider'

export type { BillingPageProvider, ProviderExtractResult }
export { gcpVtBillingProvider, aiStudioBillingProvider }

/** 全局可插拔账单解析器注册表（后续新增微软云 Azure / AWS 只需在此追加 1 项） */
export const BILLING_PROVIDERS: readonly BillingPageProvider[] = [
  gcpVtBillingProvider,
  aiStudioBillingProvider
]

export function getBillingProviderById(id: BillingPlatform): BillingPageProvider | undefined {
  return BILLING_PROVIDERS.find((p) => p.id === id)
}

export function matchBillingProviderByUrl(url: string): BillingPageProvider | undefined {
  return BILLING_PROVIDERS.find((p) => p.matchesUrl(url))
}
