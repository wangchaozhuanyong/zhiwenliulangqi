// Vertex 服务账号 JSON 创建与下载（开发分级 L）共享契约
// 严格红线：
// 1. 凭证类型使用 type: 'service_account' 显式区分于既有 API Key 流程；
// 2. 私钥正文（private_key）仅存在于 Google 下载的本地 JSON 文件与主进程短暂校验期，
//    严禁经过 renderer、IPC、日志、截图或账单存储；
// 3. 状态与持久化记录只保留脱敏后的项目 ID、服务账号邮箱、Key ID、文件名、绝对路径与单次调用指标。

export type VtSaTaskMode = 'single' | 'auto_batch'

export type VtSaTaskStatus =
  | 'idle'
  | 'locking_session'
  | 'selecting_project'
  | 'creating_project'
  | 'linking_billing'
  | 'checking_readiness'
  | 'selecting_service_account'
  | 'creating_service_account'
  | 'checking_policy'
  | 'awaiting_save_path'
  | 'creating_key'
  | 'downloading_key'
  | 'verifying_file'
  | 'testing_calls'
  | 'paused'
  | 'downloaded'
  | 'key_created_file_missing'
  | 'pending_readback'
  | 'verified_call'
  | 'cancelled'
  | 'failed'

export type VtSaStepId =
  | 'lock_target'
  | 'precheck_sa'
  | 'check_policy'
  | 'prepare_and_create'
  | 'verify_and_deliver'
  | 'verify_call'

export type VtSaPauseReason =
  | 'session_switched'
  | 'tab_switched'
  | 'tab_closed'
  | 'unexpected_domain'
  | 'login_required'
  | 'mfa_required'
  | 'project_access_denied'
  | 'billing_restricted'
  | 'iam_insufficient'
  | 'policy_blocked'
  | 'sa_email_mismatch'
  | 'download_missing_after_create'
  | 'write_unconfirmed_readback'
  | 'file_validation_failed'
  | 'dom_changed'
  | 'ambiguous_control'

export interface VtSaServiceAccountOption {
  email: string
  displayName: string
  accountId: string
  projectId: string
  disabled?: boolean
}

export interface VtSaPickerContextData {
  accountName: string
  projectId: string
  defaultNewAccountId: string
  defaultRole: string
  existingAccounts: VtSaServiceAccountOption[]
}

export type VtSaPickerChoice =
  | { mode: 'existing'; email: string }
  | { mode: 'create'; accountId: string; displayName: string }

export interface VtSaPolicyBlockInfo {
  projectId: string
  constraintId: string
  reason: string
  pageUrl: string
}

export type VtSaCallErrorCategory =
  | 'ok'
  | 'rate_limit'
  | 'permission'
  | 'region_model'
  | 'billing'
  | 'network'
  | 'file_error'
  | 'other'

export interface VtSaModelTestItem {
  model: string
  httpStatus: number
  latencyMs: number
  returnedText: boolean
  passed: boolean
  category: VtSaCallErrorCategory
  summary: string
}

export interface VtSaCallTestRecord {
  model: string
  region: string
  httpStatus: number
  latencyMs: number
  returnedText: boolean
  passed: boolean
  category: VtSaCallErrorCategory
  summary: string
  testedAt: number
  /** 多模型联合测通逐项明细（默认 4 个 Gemini 4 模型：carbon / argon / neon / hydrogen） */
  modelResults?: VtSaModelTestItem[]
}

/** 非敏感服务账号 JSON 交付摘要（绝不含 private_key 明文） */
export interface VtSaCredentialRecord {
  type: 'service_account'
  sessionId: string
  projectId: string
  serviceAccountEmail: string
  serviceAccountName: string
  /** 仅保存非敏感的密钥 ID（private_key_id），严禁存私钥 */
  keyId: string | null
  fileName: string
  /** 用户通过原生文件选择器指定的真实绝对路径 */
  filePath: string
  consoleKeysUrl: string
  createdAt: number
  deliveryStatus: 'downloaded' | 'verified_call'
  callTest?: VtSaCallTestRecord
}

export interface VtSaTimelineEntry {
  ts: number
  step: VtSaStepId
  level: 'info' | 'warn' | 'ok' | 'err'
  message: string
}

export interface VtSaTaskState {
  taskId: string
  sessionId: string
  accountName: string
  /** single = 交互式单项目；auto_batch = 零弹窗全自动多项目（默认 3 份 JSON） */
  mode: VtSaTaskMode
  /** 目标生成的 JSON 份数（single 为 1，auto_batch 默认为 3） */
  targetCount: number
  /** 当前正在处理的项目序号（从 1 开始） */
  currentIndex: number
  /** 本次全自动批处理已选定/新建的项目 ID 列表 */
  plannedProjectIds: string[]
  /** 自动模式统一输出文件夹绝对路径（如 ~/Desktop/Vertex-JSON/<账号>） */
  outputDir: string | null
  /** 本次任务已完成校验落盘的全部 JSON 交付记录 */
  deliveredCredentials: VtSaCredentialRecord[]
  status: VtSaTaskStatus
  currentStep: VtSaStepId
  lockedTabId: string | null
  lockedWindowId: string | null
  projectId: string | null
  projectName: string | null
  serviceAccountEmail: string | null
  serviceAccountName: string | null
  targetFilePath: string | null
  targetFileName: string | null
  policyBlock: VtSaPolicyBlockInfo | null
  /** 若创建已确认但下载中断/丢失，保留控制台回读到的新密钥 ID 供人工处置 */
  unreceivedKeyId: string | null
  consoleKeysUrl: string | null
  pauseReason: VtSaPauseReason | null
  statusMessage: string
  writeCommitted: boolean
  canResume: boolean
  canRecheckReadback: boolean
  credential: VtSaCredentialRecord | null
  startedAt: number
  updatedAt: number
  finishedAt: number | null
  timeline: VtSaTimelineEntry[]
}

export interface VtSaActionResult {
  ok: boolean
  alreadyRunning?: boolean
  state?: VtSaTaskState | null
  record?: VtSaCredentialRecord | null
  error?: string
}

export interface VtSaRevealFilePayload {
  sessionId: string
  filePath: string
}

export interface VtSaOpenConsolePayload {
  sessionId: string
  projectId?: string
  serviceAccountEmail?: string
}

export interface VtSaTestCallPayload {
  sessionId: string
  filePath: string
  region?: string
  model?: string
  /** 指定多模型批量测通列表；未传且未传单 model 时默认全测 VT_SA_DEFAULT_TEST_MODELS（4 个 Gemini 4 模型） */
  models?: string[]
}

export interface VtSaCopyNewApiPayload {
  sessionId: string
  /** single_compact = 复制指定单个 JSON 为单行压缩文本；batch_array = 复制本号全部有效 JSON 为 New-API 数组 [{...},{...}] */
  mode: 'single_compact' | 'batch_array'
  filePath?: string
}

export interface VtSaCopyNewApiResult {
  ok: boolean
  count?: number
  error?: string
}

export interface VtSaStartAutoBatchPayload {
  sessionId: string
  /** 默认 3（允许范围 1~5） */
  count?: number
  /** 下载完成后自动执行一次 Vertex generateContent 测通，默认 true */
  autoTestCall?: boolean
}

export interface VtSaOpenOutputDirPayload {
  sessionId: string
  dirPath: string
}

export interface VtSaRemoveRecordPayload {
  sessionId: string
  filePath: string
  /** 是否同时将该本地 JSON 文件移入系统废纸篓（默认 false 仅清记录） */
  trashLocalFile?: boolean
}

export interface VtSaClearRecordsPayload {
  sessionId: string
}

export interface VtSaPruneMissingResult {
  ok: boolean
  removedCount: number
  remainingCount: number
  error?: string
}

/** Vertex 服务账号 JSON 自动化受限 IPC 通道（仅主窗口壳层可调用，不接受任意脚本/选择器/URL） */
export const VT_SA_CHANNELS = {
  getState: 'clouddock:vt-sa:get-state',
  listRecords: 'clouddock:vt-sa:list-records',
  start: 'clouddock:vt-sa:start',
  startAutoBatch: 'clouddock:vt-sa:start-auto-batch',
  resume: 'clouddock:vt-sa:resume',
  recheckReadback: 'clouddock:vt-sa:recheck-readback',
  cancel: 'clouddock:vt-sa:cancel',
  dismiss: 'clouddock:vt-sa:dismiss',
  revealInFinder: 'clouddock:vt-sa:reveal-in-finder',
  openOutputDir: 'clouddock:vt-sa:open-output-dir',
  openKeysConsole: 'clouddock:vt-sa:open-keys-console',
  testCall: 'clouddock:vt-sa:test-call',
  cancelTestCall: 'clouddock:vt-sa:cancel-test-call',
  copyForNewApi: 'clouddock:vt-sa:copy-for-new-api',
  removeRecord: 'clouddock:vt-sa:remove-record',
  clearRecords: 'clouddock:vt-sa:clear-records',
  pruneMissing: 'clouddock:vt-sa:prune-missing',
  stateChanged: 'clouddock:vt-sa:state-changed',
  recordsChanged: 'clouddock:vt-sa:records-changed'
} as const

export const VT_SA_CONSTRAINT_MANAGED = 'iam.managed.disableServiceAccountKeyCreation'
export const VT_SA_CONSTRAINT_LEGACY = 'iam.disableServiceAccountKeyCreation'
export const VT_SA_DEFAULT_ACCOUNT_ID = 'vertex-sa'
export const VT_SA_DEFAULT_ROLE = 'roles/aiplatform.user'
export const VT_SA_CONSUMER_ROLE = 'roles/serviceusage.serviceUsageConsumer'
export const VT_SA_REQUIRED_ROLES = [VT_SA_DEFAULT_ROLE, VT_SA_CONSUMER_ROLE] as const
export const VT_SA_DEFAULT_CALL_REGION = 'eu'
export const VT_SA_DEFAULT_CALL_MODEL = 'gemini-4-carbon'
export const VT_SA_DEFAULT_TEST_MODELS = [
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash'
] as const
