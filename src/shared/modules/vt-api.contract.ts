// Vertex API Key 右键自动化（开发分级 L）共享契约
// 严格红线：所有跨进程状态、交付记录与日志均禁止包含 API Key 明文正文，仅含项目与凭证非敏感资源元数据。

export type VtApiTaskStatus =
  | 'idle'
  | 'locking_session'
  | 'selecting_project'
  | 'checking_readiness'
  | 'handling_policy'
  | 'creating_key'
  | 'verifying_readback'
  | 'paused'
  | 'created'
  | 'created_syncing'
  | 'verified_manual'
  | 'cancelled'
  | 'failed'

export type VtApiStepId =
  | 'lock_session'
  | 'select_project'
  | 'check_readiness'
  | 'handle_policy'
  | 'create_key'
  | 'deliver'

export type VtApiPauseReason =
  | 'session_switched'
  | 'tab_switched'
  | 'tab_closed'
  | 'unexpected_domain'
  | 'login_required'
  | 'mfa_required'
  | 'project_access_denied'
  | 'billing_restricted'
  | 'policy_admin_required'
  | 'policy_complex'
  | 'dom_changed'
  | 'ambiguous_control'
  | 'write_unconfirmed_retryable'

export interface VtApiProjectOption {
  projectId: string
  name: string
  projectNumber?: string
  /** 当前页面 URL 或控制台顶部选择器对应的项目 */
  isCurrent?: boolean
}

export interface VtApiPolicyChangeSummary {
  projectId: string
  constraintName: string
  enforcement: 'ENFORCED'
  existingAllowedServices: string[]
  serviceToAppend: string
  resultingAllowedServices: string[]
  pageUrl: string
}

export interface VtApiManualTestRecord {
  model: string
  region: string
  passed: boolean
  note?: string
  testedAt: number
}

/** 非敏感凭证交付摘要（严禁包含完整 API Key 正文） */
export interface VtApiCredentialRecord {
  sessionId: string
  projectId: string
  displayName: string
  resourceId: string | null
  maskedId: string | null
  restrictionSummary: string
  detailUrl: string
  createdAt: number
  verificationStatus: 'created' | 'created_syncing' | 'verified_manual'
  manualTest?: VtApiManualTestRecord
}

export interface VtApiTimelineEntry {
  ts: number
  step: VtApiStepId
  level: 'info' | 'warn' | 'ok' | 'err'
  message: string
}

export interface VtApiTaskState {
  taskId: string
  sessionId: string
  accountName: string
  status: VtApiTaskStatus
  currentStep: VtApiStepId
  /** 已锁定的右侧专用任务标签标识（仅用于状态观测与恢复校验，不暴露任意脚本执行） */
  lockedTabId: string | null
  lockedWindowId: string | null
  projectId: string | null
  projectName: string | null
  pauseReason: VtApiPauseReason | null
  /** 经脱敏过滤的人类可读进度或暂停提示 */
  statusMessage: string
  /** 写入类点击是否已提交：一旦为 true，禁止自动重试且取消仅拦截尚未提交动作 */
  writeCommitted: boolean
  /** 仅当回读确认「未建出新 Key」时为 true，允许用户人工点一次重试创建 */
  canRetryCreate: boolean
  /** 是否允许点击「继续」（暂停态恢复） */
  canResume: boolean
  /** 是否允许点击「重新核验」（created_syncing 或超时回读态） */
  canReverify: boolean
  credential: VtApiCredentialRecord | null
  startedAt: number
  updatedAt: number
  finishedAt: number | null
  timeline: VtApiTimelineEntry[]
}

export interface VtApiRecordManualTestPayload {
  sessionId: string
  projectId: string
  model: string
  region: string
  passed: boolean
  note?: string
}

export interface VtApiActionResult {
  ok: boolean
  alreadyRunning?: boolean
  state?: VtApiTaskState | null
  error?: string
}

/** Vertex API Key 自动化受限 IPC 通道（仅主窗口壳层可调用，不接受脚本/选择器/URL） */
export const VT_API_CHANNELS = {
  getState: 'clouddock:vt-api:get-state',
  listRecords: 'clouddock:vt-api:list-records',
  start: 'clouddock:vt-api:start',
  resume: 'clouddock:vt-api:resume',
  retryCreate: 'clouddock:vt-api:retry-create',
  reverify: 'clouddock:vt-api:reverify',
  cancel: 'clouddock:vt-api:cancel',
  dismiss: 'clouddock:vt-api:dismiss',
  openKeyDetails: 'clouddock:vt-api:open-key-details',
  recordManualTest: 'clouddock:vt-api:record-manual-test',
  stateChanged: 'clouddock:vt-api:state-changed',
  recordsChanged: 'clouddock:vt-api:records-changed'
} as const

export const VT_API_CONSTRAINT_NAME = 'iam.managed.disableServiceAccountApiKeyCreation'
export const VT_API_TARGET_SERVICE = 'aiplatform.googleapis.com'
export const VT_API_DEFAULT_TEST_MODEL = 'gemini-4-carbon'
export const VT_API_DEFAULT_REGION_MAP = '{"default":"global"}'
