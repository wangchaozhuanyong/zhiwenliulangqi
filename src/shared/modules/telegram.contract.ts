// 模块 11：Telegram 自动通知与群通知共享契约（基于开源 grammY 客户端，支持代理/反代、双平台独立欠费阈值、银行卡原样通知）

export type TelegramProxyMode = 'system' | 'custom_proxy' | 'pool_proxy' | 'custom_api_root'

/** 通知中银行卡显示方式：raw = 原样不脱敏（默认，填全卡号发全卡号，填尾号发尾号）；last4 = 仅展示后4位 */
export type TelegramCardDisplayMode = 'raw' | 'last4'

export interface TelegramChatTarget {
  id: string
  /** 备注名称，如「财务告警大群」「老板私聊」 */
  name: string
  /** Telegram Chat ID（私聊为正整数如 123456789，普通群为负整数，超级群/频道为 -100xxxxxxxxxx） */
  chatId: string
  /** 超级群 Topic 话题 ID（可选，留空发到主群） */
  threadId?: number | null
  enabled: boolean
  /** 接收采集完成汇总报表 */
  receiveSummary: boolean
  /** 接收 GCP / AI Studio 独立欠费预警 */
  receiveDebtAlert: boolean
  /** 接收掉登录 / 结算停用 / 代理离线 / 赠金提醒 */
  receiveAnomalyAlert: boolean
  /** 该目标的银行卡展示模式（默认 raw 原样不脱敏） */
  cardDisplayMode: TelegramCardDisplayMode
}

export interface TelegramNotifyConfig {
  enabled: boolean
  /** 是否已配置 Bot Token（明文 Token 不经渲染层持久态透出，仅主进程 safeStorage 加密存盘） */
  hasBotToken: boolean
  /** 脱敏预览，如 781234...9aBC */
  botTokenPreview: string
  /** 连通 Telegram 的网络模式 */
  proxyMode: TelegramProxyMode
  /** 自定义代理地址，如 http://127.0.0.1:7890 或 socks5://user:pass@host:port（不带明文密码给前端时保留脱敏或原串由用户编辑） */
  customProxyUrl: string
  /** 使用代理池节点时的代理 ID（'auto' = 自动挑选当前在线节点） */
  poolProxyId: string | null
  /** 自定义反代 API Root，如 https://tg-relay.example.workers.dev（留空走官方 https://api.telegram.org） */
  apiRoot: string
  /** 多目标推送列表（支持私聊 + 多个群聊） */
  targets: TelegramChatTarget[]
  /** 自动定时采集完成后推送汇总与预警 */
  notifyOnScheduledRun: boolean
  /** 手动一键批量采集完成后推送汇总与预警 */
  notifyOnManualBatchRun: boolean
  /** 单账号手动点「读账单」发现超阈值欠费时立即推送欠费预警（不推全量汇总防刷屏） */
  notifyDebtOnSingleRead: boolean
  /** 汇总报表中是否附带免费试用赠金余量 */
  includeTrialCredits: boolean
  /** 开启谷歌云 (GCP/VT) 独立欠费预警 */
  gcpDebtAlertEnabled: boolean
  /** 谷歌云欠费预警阈值（折算 USD；0 表示只要欠费 > $0 就立刻告警） */
  gcpDebtThresholdUsd: number
  /** 开启 AI Studio (AS) 独立欠费预警 */
  aisDebtAlertEnabled: boolean
  /** AI Studio 欠费预警阈值（折算 USD；0 表示只要欠费 > $0 就立刻告警） */
  aisDebtThresholdUsd: number
  /** 开启异常状态预警（掉登录 / 结算停用 / 代理离线） */
  anomalyAlertEnabled: boolean
  /** 开启赠金低余额 / 临近过期预警 */
  trialAlertEnabled: boolean
  /** 赠金低于该美元额度触发预警 */
  trialAlertMinUsd: number
  /** 赠金剩余天数 <= 该天数触发预警 */
  trialAlertMaxDays: number
  /** 同一账号同平台重复欠费预警冷却时间（分钟；0 = 每次采集都告警；欠费继续扩大时立即打破冷却） */
  alertCooldownMinutes: number
}

export const DEFAULT_TELEGRAM_NOTIFY_CONFIG: TelegramNotifyConfig = {
  enabled: false,
  hasBotToken: false,
  botTokenPreview: '',
  proxyMode: 'system',
  customProxyUrl: '',
  poolProxyId: 'auto',
  apiRoot: '',
  targets: [],
  notifyOnScheduledRun: true,
  notifyOnManualBatchRun: true,
  notifyDebtOnSingleRead: true,
  includeTrialCredits: true,
  gcpDebtAlertEnabled: true,
  gcpDebtThresholdUsd: 0,
  aisDebtAlertEnabled: true,
  aisDebtThresholdUsd: 0,
  anomalyAlertEnabled: true,
  trialAlertEnabled: false,
  trialAlertMinUsd: 30,
  trialAlertMaxDays: 7,
  alertCooldownMinutes: 60
}

export interface TelegramUpdateConfigPayload
  extends Partial<Omit<TelegramNotifyConfig, 'hasBotToken' | 'botTokenPreview'>> {
  /** 传入非空字符串即更新并加密保存 Bot Token */
  botToken?: string
  /** 设为 true 时清除已保存的 Bot Token */
  clearBotToken?: boolean
}

export interface TelegramConnectionOverride {
  botToken?: string
  proxyMode?: TelegramProxyMode
  customProxyUrl?: string
  poolProxyId?: string | null
  apiRoot?: string
}

export interface TelegramDeliveryLogEntry {
  id: string
  ts: number
  kind: 'summary' | 'debt_alert' | 'anomaly_alert' | 'test'
  targetName: string
  chatId: string
  ok: boolean
  chunkCount: number
  preview: string
  error?: string
}

export interface TelegramTestBotResult {
  ok: boolean
  botId?: number
  botUsername?: string
  botFirstName?: string
  latencyMs?: number
  error?: string
}

export interface TelegramDiscoveredChat {
  chatId: string
  title: string
  type: string
  username?: string
  threadId?: number | null
  lastMessageText?: string
  date?: number
}

export interface TelegramDiscoverChatsResult {
  ok: boolean
  chats: TelegramDiscoveredChat[]
  error?: string
}

export interface TelegramTestSendPayload {
  /** 指定已有目标 ID（为空则发给所有已启用目标，或使用临时 chatId） */
  targetId?: string
  chatId?: string
  threadId?: number | null
  cardDisplayMode?: TelegramCardDisplayMode
  kind?: 'both' | 'summary' | 'debt_alert'
  override?: TelegramConnectionOverride
}

export interface TelegramTestSendResult {
  ok: boolean
  sentCount: number
  failedCount: number
  errors?: string[]
  previewText?: string
}

export const TELEGRAM_CHANNELS = {
  getConfig: 'clouddock:telegram:get-config',
  updateConfig: 'clouddock:telegram:update-config',
  listLogs: 'clouddock:telegram:list-logs',
  clearLogs: 'clouddock:telegram:clear-logs',
  testBot: 'clouddock:telegram:test-bot',
  discoverChats: 'clouddock:telegram:discover-chats',
  sendTest: 'clouddock:telegram:send-test',
  configChanged: 'clouddock:telegram:config-changed',
  logsChanged: 'clouddock:telegram:logs-changed'
} as const
