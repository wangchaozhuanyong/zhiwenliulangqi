// 模块 11：Telegram 自动通知与群告警引擎（基于开源 grammY Api 客户端 + @grammyjs/auto-retry）
// 核心能力：
// 1. 零常驻轮询守护进程，仅按需调用 Bot API（getMe / getUpdates 发现群 ID / sendMessage）；
// 2. 支持私聊 + 多群聊 + 超级群 Topic 话题 ID，按目标独立订阅「汇总 / 欠费预警 / 异常提醒」及银行卡显示模式（默认原样不脱敏）；
// 3. 完整支持 4 种连通方式（系统代理/VPN、自定义 HTTP/SOCKS5 代理、软件代理池节点、自定义 Cloudflare Worker 反代）；
// 4. Bot Token 与自定义代理均走 safeStorage 加密落盘，绝不出现在日志或错误堆栈中。

import { BrowserWindow, ipcMain } from 'electron'
import { randomBytes } from 'node:crypto'
import { Api } from 'grammy'
import { autoRetry } from '@grammyjs/auto-retry'
import {
  TELEGRAM_CHANNELS,
  type CollectorFlaggedItem,
  type TelegramChatTarget,
  type TelegramConnectionOverride,
  type TelegramDeliveryLogEntry,
  type TelegramDiscoverChatsResult,
  type TelegramDiscoveredChat,
  type TelegramNotifyConfig,
  type TelegramTestBotResult,
  type TelegramTestSendPayload,
  type TelegramTestSendResult,
  type TelegramUpdateConfigPayload
} from '../../../shared/modules'
import { loadSnapshot } from '../../store'
import { assertMainWindowSender } from '../ipc-guard'
import {
  decryptSecret,
  encryptSecret,
  normalizeStoredTelegramConfig,
  type CloudDockStorage,
  type StoredTelegramConfig
} from '../storage'
import type { UpstreamProxyCredentials } from '../proxy-bridge'
import {
  buildAnomalyAlertChunks,
  buildDebtAlertChunks,
  buildSummaryMessageChunks,
  evaluateDebtAlerts,
  evaluateTrialAlerts,
  type TelegramAccountBillingRow
} from './formatter'
import { resolveTelegramTransport } from './transport'

const MAX_TELEGRAM_LOGS = 50

export interface TelegramCollectionNotifyContext {
  trigger: 'scheduled' | 'manual_batch'
  totalCount: number
  okCount: number
  needLoginCount: number
  skippedProxyCount: number
  failedCount: number
  flaggedAccounts: CollectorFlaggedItem[]
  /** 若本次采集只针对部分账号（例如按分组或筛选子集），传入采集目标 sessionId 集合；不传则汇总全量账号 */
  targetSessionIds?: string[]
}

export interface TelegramNotifyModule {
  getConfig(): Promise<TelegramNotifyConfig>
  getConfigSync(): TelegramNotifyConfig
  updateConfig(payload: TelegramUpdateConfigPayload): Promise<TelegramNotifyConfig>
  listLogs(): Promise<TelegramDeliveryLogEntry[]>
  listLogsSync(): TelegramDeliveryLogEntry[]
  clearLogs(): Promise<TelegramDeliveryLogEntry[]>
  testBot(override?: TelegramConnectionOverride): Promise<TelegramTestBotResult>
  discoverChats(override?: TelegramConnectionOverride): Promise<TelegramDiscoverChatsResult>
  sendTest(payload?: TelegramTestSendPayload): Promise<TelegramTestSendResult>
  notifyCollectionCompleted(ctx: TelegramCollectionNotifyContext): Promise<{
    summarySent: number
    debtAlertSent: number
    anomalySent: number
    errors: string[]
  }>
  notifySingleReadResult(sessionId: string): Promise<{ debtAlertSent: number; errors: string[] }>
  registerIpc(): void
}

function maskBotToken(token: string): string {
  const clean = token.trim()
  if (!clean) return ''
  if (clean.length <= 12) return `${clean.slice(0, 3)}***${clean.slice(-2)}`
  return `${clean.slice(0, 8)}…${clean.slice(-4)}`
}

function toPublicConfig(stored: StoredTelegramConfig): TelegramNotifyConfig {
  const token = stored.botTokenEnc ? decryptSecret(stored.botTokenEnc).trim() : ''
  return {
    enabled: stored.enabled,
    hasBotToken: token.length > 0,
    botTokenPreview: maskBotToken(token),
    proxyMode: stored.proxyMode,
    customProxyUrl: stored.customProxyUrl,
    poolProxyId: stored.poolProxyId,
    apiRoot: stored.apiRoot,
    targets: stored.targets.map((t) => ({ ...t })),
    notifyOnScheduledRun: stored.notifyOnScheduledRun,
    notifyOnManualBatchRun: stored.notifyOnManualBatchRun,
    notifyDebtOnSingleRead: stored.notifyDebtOnSingleRead,
    includeTrialCredits: stored.includeTrialCredits,
    gcpDebtAlertEnabled: stored.gcpDebtAlertEnabled,
    gcpDebtThresholdUsd: stored.gcpDebtThresholdUsd,
    aisDebtAlertEnabled: stored.aisDebtAlertEnabled,
    aisDebtThresholdUsd: stored.aisDebtThresholdUsd,
    anomalyAlertEnabled: stored.anomalyAlertEnabled,
    trialAlertEnabled: stored.trialAlertEnabled,
    trialAlertMinUsd: stored.trialAlertMinUsd,
    trialAlertMaxDays: stored.trialAlertMaxDays,
    alertCooldownMinutes: stored.alertCooldownMinutes
  }
}

function sanitizeTelegramError(error: unknown, botToken?: string): string {
  let msg = error instanceof Error ? error.message : String(error)
  if (botToken && botToken.length > 6) {
    msg = msg.split(botToken).join('[REDACTED_TOKEN]')
  }
  // 同时防御任何 bot<id>:<hash> 意外出现在 URL 错误文本中
  msg = msg.replace(/bot\d{5,}:[A-Za-z0-9_-]{10,}/g, 'bot[REDACTED]')
  if (msg.includes('401') && msg.toLowerCase().includes('unauthorized')) {
    return 'Bot Token 无效或已被 @BotFather 吊销 (401 Unauthorized)'
  }
  if (msg.includes('chat not found')) {
    return '找不到目标 Chat ID：请确认已先给机器人发过 /start，或已将机器人拉入目标群组'
  }
  if (msg.includes('bot was kicked') || msg.includes('bot is not a member')) {
    return '机器人已被移出该群组，请重新将机器人拉入群聊'
  }
  if (msg.includes('have no rights to send a message')) {
    return '机器人在该群组/频道没有发言权限，请调整群权限或设为管理员'
  }
  if (msg.includes('message thread not found')) {
    return '找不到指定的 Topic 话题 ID，请核对超级群话题编号或留空发到主群'
  }
  if (msg.includes('aborted') || msg.includes('Timeout') || msg.includes('超时')) {
    return '连接 Telegram 服务器超时：若当前网络无法直连 api.telegram.org，请在下方选择「自定义代理 / 代理池节点 / 自定义反代」'
  }
  return msg.slice(0, 260)
}

function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

export function createTelegramNotifyModule(deps: {
  storage: CloudDockStorage
  getMainWindow: () => BrowserWindow | null
  /** 可选覆盖会话读取，便于自动化测试注入虚拟会话列表 */
  loadSessionsSnapshot?: typeof loadSnapshot
}): TelegramNotifyModule {
  const getSessionsSnapshot = deps.loadSessionsSnapshot ?? loadSnapshot

  function broadcastConfig(cfg: TelegramNotifyConfig): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(TELEGRAM_CHANNELS.configChanged, cfg)
    }
  }

  function broadcastLogs(logs: TelegramDeliveryLogEntry[]): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(TELEGRAM_CHANNELS.logsChanged, logs)
    }
  }

  async function appendLogs(entries: TelegramDeliveryLogEntry[]): Promise<void> {
    if (entries.length === 0) return
    const nextLogs = await deps.storage.mutate((db) => {
      db.telegramLogs = [...entries, ...(db.telegramLogs ?? [])].slice(0, MAX_TELEGRAM_LOGS)
      return [...db.telegramLogs]
    })
    broadcastLogs(nextLogs)
  }

  function resolvePoolProxyCredentials(poolProxyId: string | null): UpstreamProxyCredentials | null {
    const db = deps.storage.getCached()
    const enabledProxies = db.proxies.filter((p) => p.enabled)
    if (enabledProxies.length === 0) return null
    let chosen =
      poolProxyId && poolProxyId !== 'auto'
        ? enabledProxies.find((p) => p.id === poolProxyId)
        : undefined
    if (!chosen) {
      chosen =
        enabledProxies.find((p) => p.status === 'online') ??
        enabledProxies.find((p) => p.status !== 'offline') ??
        enabledProxies[0]
    }
    if (!chosen) return null
    return {
      id: chosen.id,
      protocol: chosen.protocol,
      host: chosen.host,
      port: chosen.port,
      username: chosen.username,
      password: chosen.passwordEnc ? decryptSecret(chosen.passwordEnc) : '',
      enabled: chosen.enabled,
      status: chosen.status
    }
  }

  function buildApiClient(
    stored: StoredTelegramConfig,
    override?: TelegramConnectionOverride
  ): { api: Api; botToken: string; routeLabel: string } {
    const token =
      override?.botToken && override.botToken.trim().length > 0
        ? override.botToken.trim()
        : stored.botTokenEnc
          ? decryptSecret(stored.botTokenEnc).trim()
          : ''
    if (!token) {
      throw new Error('尚未配置 Telegram Bot Token，请先在 @BotFather 创建机器人并填入 Token')
    }
    if (!/^\d{5,}:[A-Za-z0-9_-]{15,}$/.test(token)) {
      throw new Error('Telegram Bot Token 格式不正确（应类似 123456789:AAHxxxxxxx）')
    }

    const proxyMode = override?.proxyMode ?? stored.proxyMode
    const customProxyUrl =
      override?.customProxyUrl !== undefined ? override.customProxyUrl : stored.customProxyUrl
    const poolProxyId =
      override?.poolProxyId !== undefined ? override.poolProxyId : stored.poolProxyId
    const apiRoot = override?.apiRoot !== undefined ? override.apiRoot : stored.apiRoot

    const poolProxy = proxyMode === 'pool_proxy' ? resolvePoolProxyCredentials(poolProxyId) : null
    const transport = resolveTelegramTransport({
      proxyMode,
      customProxyUrl,
      poolProxy,
      apiRoot
    })

    const api = new Api(token, {
      apiRoot: transport.apiRoot,
      sensitiveLogs: false,
      timeoutSeconds: 20,
      fetch: transport.fetchFn as unknown as NonNullable<
        NonNullable<ConstructorParameters<typeof Api>[1]>['fetch']
      >
    })
    api.config.use(
      autoRetry({
        maxRetryAttempts: 2,
        maxDelaySeconds: 15,
        rethrowInternalServerErrors: false,
        rethrowHttpErrors: true
      })
    )

    return { api, botToken: token, routeLabel: transport.routeLabel }
  }

  async function sendHtmlChunksToTarget(
    api: Api,
    botToken: string,
    target: Pick<TelegramChatTarget, 'name' | 'chatId' | 'threadId'>,
    chunks: string[],
    kind: TelegramDeliveryLogEntry['kind']
  ): Promise<{ ok: boolean; error?: string; log: TelegramDeliveryLogEntry }> {
    const now = Date.now()
    const preview = chunks[0] ? stripHtmlTags(chunks[0]) : ''
    try {
      for (const chunk of chunks) {
        const opts: Parameters<Api['sendMessage']>[2] = {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        }
        if (target.threadId && Number.isInteger(target.threadId) && target.threadId > 0) {
          opts.message_thread_id = target.threadId
        }
        await api.sendMessage(target.chatId, chunk, opts)
      }
      return {
        ok: true,
        log: {
          id: `tglog-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
          ts: now,
          kind,
          targetName: target.name || target.chatId,
          chatId: target.chatId,
          ok: true,
          chunkCount: chunks.length,
          preview
        }
      }
    } catch (error) {
      const errMsg = sanitizeTelegramError(error, botToken)
      return {
        ok: false,
        error: errMsg,
        log: {
          id: `tglog-${now.toString(36)}-${randomBytes(2).toString('hex')}`,
          ts: now,
          kind,
          targetName: target.name || target.chatId,
          chatId: target.chatId,
          ok: false,
          chunkCount: chunks.length,
          preview,
          error: errMsg
        }
      }
    }
  }

  async function getConfig(): Promise<TelegramNotifyConfig> {
    const db = await deps.storage.load()
    return toPublicConfig(db.telegramConfig)
  }

  function getConfigSync(): TelegramNotifyConfig {
    return toPublicConfig(deps.storage.getCached().telegramConfig)
  }

  async function updateConfig(payload: TelegramUpdateConfigPayload): Promise<TelegramNotifyConfig> {
    const updated = await deps.storage.mutate((db) => {
      const prev = db.telegramConfig
      let nextTokenEnc = prev.botTokenEnc
      if (payload.clearBotToken) {
        nextTokenEnc = ''
      } else if (typeof payload.botToken === 'string' && payload.botToken.trim().length > 0) {
        nextTokenEnc = encryptSecret(payload.botToken.trim())
      }
      const nextStored = normalizeStoredTelegramConfig({
        ...prev,
        ...payload,
        botTokenEnc: nextTokenEnc,
        // 避免 customProxyUrlEnc 覆盖刚更新的 customProxyUrl
        customProxyUrlEnc: undefined,
        customProxyUrl:
          payload.customProxyUrl !== undefined ? payload.customProxyUrl : prev.customProxyUrl,
        cooldownState: prev.cooldownState
      })
      db.telegramConfig = nextStored
      return toPublicConfig(nextStored)
    })
    broadcastConfig(updated)
    return updated
  }

  async function listLogs(): Promise<TelegramDeliveryLogEntry[]> {
    const db = await deps.storage.load()
    return [...(db.telegramLogs ?? [])]
  }

  function listLogsSync(): TelegramDeliveryLogEntry[] {
    return [...(deps.storage.getCached().telegramLogs ?? [])]
  }

  async function clearLogs(): Promise<TelegramDeliveryLogEntry[]> {
    await deps.storage.mutate((db) => {
      db.telegramLogs = []
    })
    broadcastLogs([])
    return []
  }

  async function testBot(override?: TelegramConnectionOverride): Promise<TelegramTestBotResult> {
    const db = await deps.storage.load()
    const started = Date.now()
    let botToken = ''
    try {
      const built = buildApiClient(db.telegramConfig, override)
      botToken = built.botToken
      const me = await built.api.getMe()
      return {
        ok: true,
        botId: me.id,
        botUsername: me.username,
        botFirstName: me.first_name,
        latencyMs: Math.max(1, Date.now() - started)
      }
    } catch (error) {
      return {
        ok: false,
        error: sanitizeTelegramError(error, botToken)
      }
    }
  }

  async function discoverChats(
    override?: TelegramConnectionOverride
  ): Promise<TelegramDiscoverChatsResult> {
    const db = await deps.storage.load()
    let botToken = ''
    try {
      const built = buildApiClient(db.telegramConfig, override)
      botToken = built.botToken
      const updates = await built.api.getUpdates({
        limit: 50,
        timeout: 0,
        allowed_updates: ['message', 'channel_post', 'my_chat_member', 'edited_message']
      })

      const chatMap = new Map<string, TelegramDiscoveredChat>()
      const upsertChat = (
        chat: {
          id: number
          type: string
          title?: string
          username?: string
          first_name?: string
          last_name?: string
        },
        extra?: { threadId?: number; text?: string; date?: number }
      ): void => {
        const key = `${chat.id}:${extra?.threadId ?? ''}`
        const title =
          chat.title ||
          [chat.first_name, chat.last_name].filter(Boolean).join(' ') ||
          (chat.username ? `@${chat.username}` : String(chat.id))
        const existing = chatMap.get(key)
        if (!existing || (extra?.date ?? 0) >= (existing.date ?? 0)) {
          chatMap.set(key, {
            chatId: String(chat.id),
            title,
            type: chat.type,
            username: chat.username,
            threadId: extra?.threadId ?? null,
            lastMessageText: extra?.text?.slice(0, 60),
            date: extra?.date
          })
        }
      }

      for (const upd of updates) {
        const msg = upd.message ?? upd.edited_message ?? upd.channel_post
        if (msg?.chat) {
          const text = 'text' in msg && typeof msg.text === 'string' ? msg.text : undefined
          const threadId =
            'message_thread_id' in msg && typeof msg.message_thread_id === 'number'
              ? msg.message_thread_id
              : undefined
          upsertChat(msg.chat, { threadId, text, date: msg.date })
        }
        if (upd.my_chat_member?.chat) {
          upsertChat(upd.my_chat_member.chat, {
            text: `机器人群成员状态: ${upd.my_chat_member.new_chat_member.status}`,
            date: upd.my_chat_member.date
          })
        }
      }

      const chats = [...chatMap.values()].sort((a, b) => (b.date ?? 0) - (a.date ?? 0))
      return { ok: true, chats }
    } catch (error) {
      return {
        ok: false,
        chats: [],
        error: sanitizeTelegramError(error, botToken)
      }
    }
  }

  async function sendTest(payload?: TelegramTestSendPayload): Promise<TelegramTestSendResult> {
    const db = await deps.storage.load()
    const cfg = db.telegramConfig
    const rates = db.exchangeRates.rates
    const nowMs = Date.now()

    let targets: TelegramChatTarget[] = []
    if (payload?.chatId?.trim()) {
      targets = [
        {
          id: 'test-adhoc',
          name: payload.chatId.trim(),
          chatId: payload.chatId.trim(),
          threadId: payload.threadId ?? null,
          enabled: true,
          receiveSummary: true,
          receiveDebtAlert: true,
          receiveAnomalyAlert: true,
          cardDisplayMode: payload.cardDisplayMode === 'last4' ? 'last4' : 'raw'
        }
      ]
    } else if (payload?.targetId) {
      const hit = cfg.targets.find((t) => t.id === payload.targetId)
      if (!hit) return { ok: false, sentCount: 0, failedCount: 1, errors: ['未找到指定推送目标'] }
      targets = [hit]
    } else {
      targets = cfg.targets.filter((t) => t.enabled)
    }

    if (targets.length === 0) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: 1,
        errors: ['请先添加并启用至少一个 Telegram 推送目标（私聊或群 Chat ID）']
      }
    }

    let api: Api
    let botToken = ''
    try {
      const built = buildApiClient(cfg, payload?.override)
      api = built.api
      botToken = built.botToken
    } catch (error) {
      return {
        ok: false,
        sentCount: 0,
        failedCount: targets.length,
        errors: [sanitizeTelegramError(error, botToken)]
      }
    }

    // 构造真实感模拟样本（含马币 RM 余额 + 欠费告警，验证不显示原始正负号且银行卡原样不脱敏）
    const sampleAccounts: TelegramAccountBillingRow[] = [
      {
        sessionId: 'sample-1',
        sessionName: '5646465@ssss.com',
        meta: {
          sessionId: 'sample-1',
          email: '5646465@ssss.com',
          bankCard: '******6352',
          preferredCountry: 'MY',
          pinned: false,
          proxyId: null,
          fingerprintSeed: 'sample1',
          accountStatus: 'active',
          createdAt: nowMs,
          updatedAt: nowMs
        },
        billing: {
          sessionId: 'sample-1',
          currency: 'MYR',
          gcpCurrency: 'MYR',
          aisCurrency: 'MYR',
          gcpRawText: '-RM 8.00',
          gcpRawAmount: -8,
          gcpBalance: 8,
          gcpDebt: 0,
          gcpTrialRemaining: 206,
          gcpTrialDaysLeft: 269,
          gcpBillingStatus: 'Open',
          gcpCollectedAt: nowMs,
          aisRawText: 'RM 69.00',
          aisRawAmount: 69,
          aisBalance: 69,
          aisDebt: 0,
          aisCollectedAt: nowMs,
          lastError: null
        }
      },
      {
        sessionId: 'sample-2',
        sessionName: 'demo-debt@gmail.com',
        meta: {
          sessionId: 'sample-2',
          email: 'demo-debt@gmail.com',
          bankCard: '4532 1234 5678 8821',
          preferredCountry: 'US',
          pinned: false,
          proxyId: null,
          fingerprintSeed: 'sample2',
          accountStatus: 'active',
          createdAt: nowMs,
          updatedAt: nowMs
        },
        billing: {
          sessionId: 'sample-2',
          currency: 'MYR',
          gcpCurrency: 'MYR',
          aisCurrency: 'USD',
          gcpRawText: '+RM 19.59',
          gcpRawAmount: 19.59,
          gcpBalance: -19.59,
          gcpDebt: 19.59,
          gcpTrialRemaining: null,
          gcpTrialDaysLeft: null,
          gcpBillingStatus: 'Open',
          gcpCollectedAt: nowMs,
          aisRawText: '-$12.30',
          aisRawAmount: -12.3,
          aisBalance: -12.3,
          aisDebt: 12.3,
          aisCollectedAt: nowMs,
          lastError: null
        }
      }
    ]

    const kind = payload?.kind ?? 'both'
    const newLogs: TelegramDeliveryLogEntry[] = []
    const errors: string[] = []
    let sentCount = 0
    let failedCount = 0
    let previewText = ''

    for (const target of targets) {
      if (kind === 'both' || kind === 'summary') {
        const chunks = buildSummaryMessageChunks(
          {
            appName: db.settings.appName,
            triggerLabel: '模拟测试汇总',
            nowMs,
            totalCount: sampleAccounts.length,
            okCount: sampleAccounts.length,
            needLoginCount: 0,
            skippedProxyCount: 0,
            failedCount: 0,
            accounts: sampleAccounts,
            rates,
            includeTrialCredits: cfg.includeTrialCredits
          },
          target.cardDisplayMode
        )
        if (!previewText) previewText = chunks[0] ?? ''
        const res = await sendHtmlChunksToTarget(api, botToken, target, chunks, 'test')
        newLogs.push(res.log)
        if (res.ok) sentCount += 1
        else {
          failedCount += 1
          if (res.error) errors.push(`${target.name}: ${res.error}`)
        }
      }

      if (kind === 'both' || kind === 'debt_alert') {
        const { hits } = evaluateDebtAlerts({
          accounts: sampleAccounts,
          rates,
          cfg: {
            gcpDebtAlertEnabled: true,
            gcpDebtThresholdUsd: 0,
            aisDebtAlertEnabled: true,
            aisDebtThresholdUsd: 0,
            alertCooldownMinutes: 0
          },
          cooldownState: {},
          nowMs
        })
        const chunks = buildDebtAlertChunks({
          appName: db.settings.appName,
          hits,
          cfg,
          cardMode: target.cardDisplayMode,
          rates,
          nowMs
        })
        if (!previewText) previewText = chunks[0] ?? ''
        const res = await sendHtmlChunksToTarget(api, botToken, target, chunks, 'test')
        newLogs.push(res.log)
        if (res.ok) sentCount += 1
        else {
          failedCount += 1
          if (res.error) errors.push(`${target.name}: ${res.error}`)
        }
      }
    }

    await appendLogs(newLogs)
    return {
      ok: sentCount > 0 && failedCount === 0,
      sentCount,
      failedCount,
      errors: errors.length > 0 ? errors : undefined,
      previewText
    }
  }

  async function buildAccountRows(filterSessionIds?: string[]): Promise<TelegramAccountBillingRow[]> {
    const [snap, db] = await Promise.all([getSessionsSnapshot(), deps.storage.load()])
    const filterSet =
      Array.isArray(filterSessionIds) && filterSessionIds.length > 0
        ? new Set(filterSessionIds)
        : null
    return snap.sessions
      .filter((s) => !filterSet || filterSet.has(s.id))
      .map((s) => ({
        sessionId: s.id,
        sessionName: s.name,
        note: s.note,
        meta: db.accountMeta[s.id],
        billing: db.billingLatest[s.id]
      }))
  }

  async function notifyCollectionCompleted(ctx: TelegramCollectionNotifyContext): Promise<{
    summarySent: number
    debtAlertSent: number
    anomalySent: number
    errors: string[]
  }> {
    const db = await deps.storage.load()
    const cfg = db.telegramConfig
    if (!cfg.enabled) {
      return { summarySent: 0, debtAlertSent: 0, anomalySent: 0, errors: [] }
    }
    if (ctx.trigger === 'scheduled' && !cfg.notifyOnScheduledRun) {
      return { summarySent: 0, debtAlertSent: 0, anomalySent: 0, errors: [] }
    }
    if (ctx.trigger === 'manual_batch' && !cfg.notifyOnManualBatchRun) {
      return { summarySent: 0, debtAlertSent: 0, anomalySent: 0, errors: [] }
    }

    const activeTargets = cfg.targets.filter((t) => t.enabled)
    if (activeTargets.length === 0) {
      return { summarySent: 0, debtAlertSent: 0, anomalySent: 0, errors: [] }
    }

    let api: Api
    let botToken = ''
    try {
      const built = buildApiClient(cfg)
      api = built.api
      botToken = built.botToken
    } catch (error) {
      return {
        summarySent: 0,
        debtAlertSent: 0,
        anomalySent: 0,
        errors: [sanitizeTelegramError(error, botToken)]
      }
    }

    const nowMs = Date.now()
    const rates = db.exchangeRates.rates
    const accounts = await buildAccountRows(ctx.targetSessionIds)
    const newLogs: TelegramDeliveryLogEntry[] = []
    const errors: string[] = []
    let summarySent = 0
    let debtAlertSent = 0
    let anomalySent = 0

    // 1. 推送采集汇总报表
    const summaryTargets = activeTargets.filter((t) => t.receiveSummary)
    for (const target of summaryTargets) {
      const chunks = buildSummaryMessageChunks(
        {
          appName: db.settings.appName,
          triggerLabel: ctx.trigger === 'scheduled' ? '定时采集' : '手动批量采集',
          nowMs,
          totalCount: ctx.totalCount,
          okCount: ctx.okCount,
          needLoginCount: ctx.needLoginCount,
          skippedProxyCount: ctx.skippedProxyCount,
          failedCount: ctx.failedCount,
          accounts,
          rates,
          includeTrialCredits: cfg.includeTrialCredits
        },
        target.cardDisplayMode
      )
      const res = await sendHtmlChunksToTarget(api, botToken, target, chunks, 'summary')
      newLogs.push(res.log)
      if (res.ok) summarySent += 1
      else if (res.error) errors.push(`[汇总→${target.name}] ${res.error}`)
    }

    // 2. 独立评估 GCP 与 AI Studio 欠费预警（独立红色消息）
    const debtEval = evaluateDebtAlerts({
      accounts,
      rates,
      cfg,
      cooldownState: cfg.cooldownState,
      nowMs
    })
    const debtTargets = activeTargets.filter((t) => t.receiveDebtAlert)
    let anyDebtDelivered = false
    if (debtEval.hits.length > 0 && debtTargets.length > 0) {
      for (const target of debtTargets) {
        const chunks = buildDebtAlertChunks({
          appName: db.settings.appName,
          hits: debtEval.hits,
          cfg,
          cardMode: target.cardDisplayMode,
          rates,
          nowMs
        })
        const res = await sendHtmlChunksToTarget(api, botToken, target, chunks, 'debt_alert')
        newLogs.push(res.log)
        if (res.ok) {
          debtAlertSent += 1
          anyDebtDelivered = true
        } else if (res.error) {
          errors.push(`[欠费预警→${target.name}] ${res.error}`)
        }
      }
    }

    // 更新冷却表：欠费清除的键始终清理；新命中的键仅在至少 1 个欠费目标成功送达后记入冷却，避免网络失败吞掉报警
    if (anyDebtDelivered || debtEval.hits.length === 0) {
      await deps.storage.mutate((curDb) => {
        curDb.telegramConfig.cooldownState = debtEval.nextCooldownState
      })
    }

    // 3. 异常状态（掉登录 / 停用 / 代理离线）+ 赠金提醒
    const anomalyTargets = activeTargets.filter((t) => t.receiveAnomalyAlert)
    const relevantFlagged = cfg.anomalyAlertEnabled ? ctx.flaggedAccounts : []
    const trialHits = evaluateTrialAlerts({ accounts, rates, cfg })
    if ((relevantFlagged.length > 0 || trialHits.length > 0) && anomalyTargets.length > 0) {
      for (const target of anomalyTargets) {
        const chunks = buildAnomalyAlertChunks({
          appName: db.settings.appName,
          flagged: relevantFlagged,
          trialHits,
          accountMeta: db.accountMeta,
          rates,
          cardMode: target.cardDisplayMode,
          nowMs
        })
        if (chunks.length === 0) continue
        const res = await sendHtmlChunksToTarget(api, botToken, target, chunks, 'anomaly_alert')
        newLogs.push(res.log)
        if (res.ok) anomalySent += 1
        else if (res.error) errors.push(`[异常提醒→${target.name}] ${res.error}`)
      }
    }

    await appendLogs(newLogs)
    return { summarySent, debtAlertSent, anomalySent, errors }
  }

  async function notifySingleReadResult(
    sessionId: string
  ): Promise<{ debtAlertSent: number; errors: string[] }> {
    const db = await deps.storage.load()
    const cfg = db.telegramConfig
    if (!cfg.enabled || !cfg.notifyDebtOnSingleRead) {
      return { debtAlertSent: 0, errors: [] }
    }
    const debtTargets = cfg.targets.filter((t) => t.enabled && t.receiveDebtAlert)
    if (debtTargets.length === 0) {
      return { debtAlertSent: 0, errors: [] }
    }

    const accounts = await buildAccountRows([sessionId])
    if (accounts.length === 0) return { debtAlertSent: 0, errors: [] }

    const nowMs = Date.now()
    const rates = db.exchangeRates.rates
    const debtEval = evaluateDebtAlerts({
      accounts,
      rates,
      cfg,
      cooldownState: cfg.cooldownState,
      nowMs,
      scopedOnly: true
    })

    if (debtEval.hits.length === 0) {
      // 如果欠费已结清，仍清理该账号对应的旧冷却记录
      await deps.storage.mutate((curDb) => {
        curDb.telegramConfig.cooldownState = debtEval.nextCooldownState
      })
      return { debtAlertSent: 0, errors: [] }
    }

    let api: Api
    let botToken = ''
    try {
      const built = buildApiClient(cfg)
      api = built.api
      botToken = built.botToken
    } catch (error) {
      return { debtAlertSent: 0, errors: [sanitizeTelegramError(error, botToken)] }
    }

    const newLogs: TelegramDeliveryLogEntry[] = []
    const errors: string[] = []
    let debtAlertSent = 0

    for (const target of debtTargets) {
      const chunks = buildDebtAlertChunks({
        appName: db.settings.appName,
        hits: debtEval.hits,
        cfg,
        cardMode: target.cardDisplayMode,
        rates,
        nowMs
      })
      const res = await sendHtmlChunksToTarget(api, botToken, target, chunks, 'debt_alert')
      newLogs.push(res.log)
      if (res.ok) debtAlertSent += 1
      else if (res.error) errors.push(`[单号欠费预警→${target.name}] ${res.error}`)
    }

    if (debtAlertSent > 0) {
      await deps.storage.mutate((curDb) => {
        curDb.telegramConfig.cooldownState = debtEval.nextCooldownState
      })
    }
    await appendLogs(newLogs)
    return { debtAlertSent, errors }
  }

  function registerIpc(): void {
    ipcMain.handle(TELEGRAM_CHANNELS.getConfig, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return getConfig()
    })
    ipcMain.handle(
      TELEGRAM_CHANNELS.updateConfig,
      (e, payload: TelegramUpdateConfigPayload) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return updateConfig(payload)
      }
    )
    ipcMain.handle(TELEGRAM_CHANNELS.listLogs, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return listLogs()
    })
    ipcMain.handle(TELEGRAM_CHANNELS.clearLogs, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return clearLogs()
    })
    ipcMain.handle(
      TELEGRAM_CHANNELS.testBot,
      (e, override?: TelegramConnectionOverride) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return testBot(override)
      }
    )
    ipcMain.handle(
      TELEGRAM_CHANNELS.discoverChats,
      (e, override?: TelegramConnectionOverride) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return discoverChats(override)
      }
    )
    ipcMain.handle(TELEGRAM_CHANNELS.sendTest, (e, payload?: TelegramTestSendPayload) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return sendTest(payload)
    })
  }

  return {
    getConfig,
    getConfigSync,
    updateConfig,
    listLogs,
    listLogsSync,
    clearLogs,
    testBot,
    discoverChats,
    sendTest,
    notifyCollectionCompleted,
    notifySingleReadResult,
    registerIpc
  }
}
