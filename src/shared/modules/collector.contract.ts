// Phase 5 全自动定时账单采集调度共享契约

export interface CollectorConfig {
  enabled: boolean
  intervalMinutes: number
  concurrency: number
  jitterMinSec: number
  jitterMaxSec: number
  saveBandwidth: boolean
  /** 极速 1 页仅采余额模式：缓存结算账号 ID，每轮只打开 /payment 1 页同步读取 GCP + 内嵌 AI Studio 余额，跳过 /credits 与 aistudio.google.com/spend */
  fastPaymentOnly?: boolean
  stopOnAuthChallenge: boolean
  collectGcpVt: boolean
  collectAiStudio: boolean
  lowBalanceAlertThreshold: number
  webhookUrl: string
  /** 最近一次定时/完整采集结束的墙钟时间戳（用于重启软件与休眠唤醒后精准续算下次触发时间） */
  lastCompletedRunAt?: number | null
}

export const DEFAULT_COLLECTOR_CONFIG: CollectorConfig = {
  enabled: false,
  intervalMinutes: 240,
  concurrency: 2,
  jitterMinSec: 15,
  jitterMaxSec: 45,
  saveBandwidth: true,
  fastPaymentOnly: true,
  stopOnAuthChallenge: true,
  collectGcpVt: true,
  collectAiStudio: true,
  lowBalanceAlertThreshold: 20,
  webhookUrl: '',
  lastCompletedRunAt: null
}

export interface CollectorLogEntry {
  id: string
  ts: number
  level: 'info' | 'ok' | 'warn' | 'err'
  sessionId?: string
  accountName?: string
  text: string
}

export interface CollectorFlaggedItem {
  sessionId: string
  name: string
  reason: 'need_login' | 'proxy_offline' | 'suspended' | 'error'
  detail: string
  ts: number
}

export interface CollectorRunState {
  running: boolean
  startedAt: number | null
  finishedAt: number | null
  nextScheduledAt: number | null
  totalCount: number
  processedCount: number
  okCount: number
  needLoginCount: number
  skippedProxyCount: number
  failedCount: number
  activeAccountNames: string[]
  activeSessionIds?: string[]
  recentLogs: CollectorLogEntry[]
  flaggedAccounts: CollectorFlaggedItem[]
}

export interface CollectorStartPayload {
  /** 仅采集指定分组（'all' 或不传 = 全量账号，'ungrouped' = 未分组） */
  workspaceId?: string
  sessionIds?: string[]
}

export interface CollectorWebhookTestResult {
  ok: boolean
  statusCode?: number
  error?: string
}

export const COLLECTOR_CHANNELS = {
  getConfig: 'clouddock:collector:get-config',
  updateConfig: 'clouddock:collector:update-config',
  getState: 'clouddock:collector:get-state',
  startNow: 'clouddock:collector:start-now',
  stop: 'clouddock:collector:stop',
  clearLogs: 'clouddock:collector:clear-logs',
  testWebhook: 'clouddock:collector:test-webhook',
  stateChanged: 'clouddock:collector:state-changed',
  configChanged: 'clouddock:collector:config-changed'
} as const
