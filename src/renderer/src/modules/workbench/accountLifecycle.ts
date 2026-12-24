// 账号全生命周期（Account CRM）纯函数分类器：侧栏与全宽展开大表共用同一套判定规则
import type {
  AccountMeta,
  BillingSnapshot,
  ProxyPoolItem,
  VtApiCredentialRecord,
  VtSaCredentialRecord
} from '../../../../shared/modules'
import type { StoredSession } from '../../../../shared/sessions'

export type AccountLifecycleStage = 'attention' | 'setup' | 'need_cred' | 'ready'

export interface AccountLifecycleAssessment {
  stage: AccountLifecycleStage
  /** 表格与弹窗显示的精简阶段徽标 */
  label: string
  /** 悬停说明 */
  detail: string
  reasons: string[]
  badgeClass: string
}

export interface AccountLifecycleCounts {
  attention: number
  setup: number
  need_cred: number
  ready: number
}

export function assessAccountLifecycle(params: {
  session: StoredSession
  meta?: AccountMeta
  billing?: BillingSnapshot
  boundProxy?: ProxyPoolItem
  vtApiRecord?: VtApiCredentialRecord
  vtSaRecords?: VtSaCredentialRecord[]
}): AccountLifecycleAssessment {
  const { session, meta, billing, boundProxy, vtApiRecord, vtSaRecords } = params

  const attentionReasons: string[] = []
  const hasDebt =
    (billing?.gcpBalance !== null && billing?.gcpBalance !== undefined && billing.gcpBalance < 0) ||
    (billing?.aisBalance !== null && billing?.aisBalance !== undefined && billing.aisBalance < 0)
  if (hasDebt) attentionReasons.push('欠款')

  if (meta?.accountStatus === 'need_login') attentionReasons.push('掉登录')
  if (meta?.accountStatus === 'suspended') attentionReasons.push('结算停用')

  const hasBoundProxyId = Boolean(meta?.proxyId)
  const proxyOffline =
    hasBoundProxyId && (!boundProxy || !boundProxy.enabled || boundProxy.status === 'offline')
  if (proxyOffline) attentionReasons.push('代理离线')

  const trialDaysLeft = billing?.gcpTrialDaysLeft
  const trialExpiringSoon =
    billing?.gcpTrialRemaining !== null &&
    billing?.gcpTrialRemaining !== undefined &&
    billing.gcpTrialRemaining > 0 &&
    trialDaysLeft !== null &&
    trialDaysLeft !== undefined &&
    trialDaysLeft <= 7
  if (trialExpiringSoon) {
    attentionReasons.push(trialDaysLeft <= 0 ? '赠金已到期' : `赠金${trialDaysLeft}天到期`)
  }

  if (attentionReasons.length > 0) {
    return {
      stage: 'attention',
      label: `高危·${attentionReasons[0]}`,
      detail: `需优先处理：${attentionReasons.join(' / ')}`,
      reasons: attentionReasons,
      badgeClass: 'cd-badge-red'
    }
  }

  const hasKey = Boolean(vtApiRecord)
  const saCount = vtSaRecords?.length ?? 0
  if (hasKey || saCount > 0) {
    const parts: string[] = []
    if (hasKey) parts.push('API Key')
    if (saCount > 0) parts.push(`JSON×${saCount}`)
    return {
      stage: 'ready',
      label: '已出凭证',
      detail: `已拥有可用凭证：${parts.join(' + ')}`,
      reasons: parts,
      badgeClass: 'cd-badge-green'
    }
  }

  const hasHealthyProxy = Boolean(
    (boundProxy && boundProxy.enabled && boundProxy.status !== 'offline') || session.proxy
  )
  const hasBankCard = Boolean(meta?.bankCard && meta.bankCard.trim().length > 0)

  if (!hasHealthyProxy || !hasBankCard) {
    const setupReasons: string[] = []
    if (!hasHealthyProxy) {
      setupReasons.push(meta?.allowDirectBypass ? '直连待绑代理' : '待绑代理')
    }
    if (!hasBankCard) {
      setupReasons.push('待填银行卡')
    }
    return {
      stage: 'setup',
      label: setupReasons.length === 2 ? '待配代理与卡' : setupReasons[0],
      detail: `环境尚未配齐：${setupReasons.join(' + ')}`,
      reasons: setupReasons,
      badgeClass: 'cd-badge-amber'
    }
  }

  return {
    stage: 'need_cred',
    label: '待出凭证',
    detail: '代理与银行卡已就绪，尚未生成 Vertex API Key 或服务账号 JSON',
    reasons: ['环境就绪待出凭证'],
    badgeClass: 'cd-badge-blue'
  }
}
