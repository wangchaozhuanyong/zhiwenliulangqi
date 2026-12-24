// 账号全生命周期（Account CRM）纯函数分类器：侧栏与全宽展开大表共用同一套判定规则
import type { AccountMeta, BillingSnapshot, ProxyPoolItem } from '../../../../shared/modules'
import type { StoredSession } from '../../../../shared/sessions'

export type AccountLifecycleStage = 'attention' | 'setup' | 'healthy'

export interface AccountLifecycleAssessment {
  stage: AccountLifecycleStage
  /** 表格与弹窗显示的精简阶段徽标 */
  label: string
  /** 悬停说明（含具体原因、最近报错与操作建议） */
  detail: string
  /** 具体原因列表 */
  reasons: string[]
  /** 非欠款类异常原因（卡片用于显式标红，避免与红底 GCP/AIS 欠款徽标重复） */
  nonDebtAttentionReasons: string[]
  /** 下一步处理建议 */
  actionHint: string
  /** 当前是否有可用 GCP 赠金（> 0） */
  hasTrialCredits: boolean
  badgeClass: string
}

export interface AccountLifecycleCounts {
  attention: number
  setup: number
  healthy: number
  trial: number
}

export function assessAccountLifecycle(params: {
  session: StoredSession
  meta?: AccountMeta
  billing?: BillingSnapshot
  boundProxy?: ProxyPoolItem
}): AccountLifecycleAssessment {
  const { session, meta, billing, boundProxy } = params

  const hasTrialCredits = Boolean(
    billing?.gcpTrialRemaining !== null &&
      billing?.gcpTrialRemaining !== undefined &&
      billing.gcpTrialRemaining > 0
  )

  const attentionReasons: string[] = []
  const hints: string[] = []
  const hasDebt =
    (billing?.gcpBalance !== null && billing?.gcpBalance !== undefined && billing.gcpBalance < 0) ||
    (billing?.aisBalance !== null && billing?.aisBalance !== undefined && billing.aisBalance < 0)
  if (hasDebt) {
    attentionReasons.push('欠款')
    hints.push('核对结算账单并处理欠费')
  }

  if (meta?.accountStatus === 'need_login') {
    attentionReasons.push('掉登录')
    hints.push('打开该窗口重新登录 Google 后，点右上角「⚡ 读账单」即自动恢复')
  }
  if (meta?.accountStatus === 'suspended') {
    attentionReasons.push('结算停用')
    hints.push('进入 Google Cloud 结算中心检查卡状态或申诉')
  }

  const hasBoundProxyId = Boolean(meta?.proxyId)
  const proxyOffline =
    hasBoundProxyId && (!boundProxy || !boundProxy.enabled || boundProxy.status === 'offline')
  if (proxyOffline) {
    attentionReasons.push('代理离线')
    hints.push('点击代理标签更换在线代理，或到代理池重新测活')
  }

  const trialDaysLeft = billing?.gcpTrialDaysLeft
  const trialExpiringSoon =
    hasTrialCredits && trialDaysLeft !== null && trialDaysLeft !== undefined && trialDaysLeft <= 7
  if (trialExpiringSoon) {
    attentionReasons.push(trialDaysLeft <= 0 ? '赠金已到期' : `赠金${trialDaysLeft}天到期`)
    hints.push('赠金即将到期，优先消耗或切换其他账号')
  }

  if (attentionReasons.length > 0) {
    const actionHint = hints[0] ?? '请打开窗口核查账号状态'
    const detailLines = [`需处理：${attentionReasons.join(' / ')}`]
    if (billing?.lastError) {
      detailLines.push(`最近采集提示：${billing.lastError}`)
    }
    detailLines.push(`建议操作：${actionHint}`)
    return {
      stage: 'attention',
      label: `⚠ ${attentionReasons[0]}`,
      detail: detailLines.join('\n'),
      reasons: attentionReasons,
      nonDebtAttentionReasons: attentionReasons.filter((r) => r !== '欠款'),
      actionHint,
      hasTrialCredits,
      badgeClass: 'cd-badge-red'
    }
  }

  const hasHealthyProxy = Boolean(
    (boundProxy && boundProxy.enabled && boundProxy.status !== 'offline') || session.proxy
  )
  const hasBankCard = Boolean(meta?.bankCard && meta.bankCard.trim().length > 0)

  if (!hasHealthyProxy || !hasBankCard) {
    const setupReasons: string[] = []
    if (!hasHealthyProxy) {
      setupReasons.push(
        meta?.manualProxyOnly
          ? '仅手动指定IP'
          : meta?.allowDirectBypass
            ? '直连待绑代理'
            : '待绑代理'
      )
    }
    if (!hasBankCard) {
      setupReasons.push('待填银行卡')
    }
    const actionHint =
      !hasHealthyProxy && !hasBankCard
        ? '点击代理标签手动绑定独立代理，并右键补填银行卡'
        : !hasHealthyProxy
          ? meta?.manualProxyOnly
            ? '已锁定「仅手动指定 IP」，点击代理标签手动挑选一条 IP 绑定'
            : '点击代理标签或「一键自动匹配空位代理」绑定独立 IP'
          : '点击「+ 填卡」或右键编辑补全绑定银行卡'
    return {
      stage: 'setup',
      label: setupReasons.length === 2 ? '待配代理与卡' : setupReasons[0],
      detail: `待补齐：${setupReasons.join(' + ')}\n建议操作：${actionHint}`,
      reasons: setupReasons,
      nonDebtAttentionReasons: [],
      actionHint,
      hasTrialCredits,
      badgeClass: 'cd-badge-amber'
    }
  }

  return {
    stage: 'healthy',
    label: '健康就绪',
    detail: hasTrialCredits
      ? '账号、独立代理与银行卡均已就绪（当前含可用 GCP 赠金）'
      : '账号、独立代理与银行卡均已配齐，无欠款或登录异常',
    reasons: ['配置齐全'],
    nonDebtAttentionReasons: [],
    actionHint: '状态健康，可正常使用',
    hasTrialCredits,
    badgeClass: 'cd-badge-green'
  }
}
