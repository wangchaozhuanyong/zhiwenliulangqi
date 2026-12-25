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
  | 'checking_sa_permission'
  | 'granting_sa_role'
  | 'testing_call'
  | 'paused'
  | 'created'
  | 'created_syncing'
  | 'verified_call'
  | 'verified_manual'
  | 'cancelled'
  | 'failed'

export type VtApiStepId =
  | 'lock_session'
  | 'select_project'
  | 'check_readiness'
  | 'handle_policy'
  | 'create_key'
  | 'check_sa_permission'
  | 'verify_call'
  | 'deliver'

export type VtApiPauseReason =
  | 'session_switched'
  | 'tab_switched'
  | 'tab_closed'
  | 'unexpected_domain'
  | 'login_required'
  | 'mfa_required'
  | 'tos_acceptance_required'
  | 'project_access_denied'
  | 'billing_restricted'
  | 'policy_admin_required'
  | 'policy_complex'
  | 'key_create_iam_required'
  | 'vertex_express_sa_missing'
  | 'dom_changed'
  | 'ambiguous_control'
  | 'write_unconfirmed_retryable'
  | 'sa_binding_not_found'
  | 'sa_permission_missing'
  | 'sa_iam_admin_required'
  | 'call_test_failed'

export interface VtApiPolicyBlockInfo {
  projectId: string
  constraintName: string
  loggedInEmail: string | null
  existingAllowedServices: string[]
  serviceToAppend: string
  diagnostic: string
  policyUrl: string
  checkedAt: number
}

export interface VtApiKeyCreationIamCheck {
  projectId: string
  loggedInEmail: string | null
  targetServiceAccount: string
  requiredProjectRoles: string[]
  requiredSaRoles: string[]
  diagnostic: string
  checkedAt: number
}

export interface VtApiProjectOption {
  projectId: string
  name: string
  projectNumber?: string
  /** 当前页面 URL 或控制台顶部选择器对应的项目 */
  isCurrent?: boolean
  /** 项目健康状态：active=正常可用；violated=已暂停/停用/违规；pending_delete=待删除 */
  healthStatus?: 'active' | 'violated' | 'pending_delete'
  /** 异常状态原因简述（供选择框警示展示） */
  healthReason?: string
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

/** 绑定服务账号缺少 Vertex 调用权限时的原生授权确认摘要 */
export interface VtApiSaRoleGrantSummary {
  projectId: string
  serviceAccountEmail: string
  requiredPermission: string
  roleToGrant: string
  roleDisplayName: string
  probeHttpStatus?: number | null
  probeSummary?: string
  iamPageUrl: string
}

export interface VtApiSaPermissionCheck {
  projectId: string
  serviceAccountEmail: string
  requiredPermission: string
  recommendedRole: string
  hasPredictPermission: boolean
  canGrantRole: boolean | null
  detectedRoles: string[]
  probeHttpStatus?: number | null
  probeSummary?: string
  checkedAt: number
}

export type VtApiCallErrorCategory =
  | 'ok'
  | 'permission_predict'
  | 'permission'
  | 'billing'
  | 'region_model'
  | 'network'
  | 'other'

/** 使用同一把原 API Key 在 global 单测 gemini-4-carbon 的实测结论（绝不含密钥正文） */
export interface VtApiCallTestRecord {
  model: string
  region: string
  httpStatus: number
  latencyMs: number
  returnedText: boolean
  passed: boolean
  category: VtApiCallErrorCategory
  summary: string
  testedAt: number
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
  /** 从 Key 详情页或凭证列表核对到的实际绑定服务账号邮箱（如 vertex-express@<project>.iam.gserviceaccount.com） */
  boundServiceAccount?: string | null
  /** 执行本次创建的 Google 登录邮箱（右上角账号核对结果） */
  loggedInEmail?: string | null
  /** 是否已在 /apis/credentials 凭证列表核对名称、绑定服务账号与 API 限制均正确 */
  verifiedInCredentialsList?: boolean
  restrictionSummary: string
  detailUrl: string
  createdAt: number
  verificationStatus: 'created' | 'created_syncing' | 'verified_call' | 'verified_manual'
  callTest?: VtApiCallTestRecord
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
  /** 从控制台右上角/账户选择器核对到的当前登录 Google 邮箱 */
  loggedInEmail: string | null
  /** 目标项目对应的企业结算账号 ID（若当前账号有结算查看权） */
  billingAccountId: string | null
  /** 目标项目预期的 vertex-express 服务账号邮箱 */
  expectedServiceAccount: string | null
  /** 从新建 Key 列表/详情核对到的实际绑定服务账号邮箱 */
  boundServiceAccount: string | null
  /** 组织策略拦截详情（与 IAM 缺权严格区分） */
  policyBlockInfo: VtApiPolicyBlockInfo | null
  /** 建 Key 阶段缺少 IAM / 服务账号绑定权限时的明确诊断与角色清单 */
  keyCreationIamCheck: VtApiKeyCreationIamCheck | null
  /** 绑定服务账号的 aiplatform.endpoints.predict 核验状态 */
  saPermissionCheck: VtApiSaPermissionCheck | null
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
  removeRecord: 'clouddock:vt-api:remove-record',
  stateChanged: 'clouddock:vt-api:state-changed',
  recordsChanged: 'clouddock:vt-api:records-changed'
} as const

export const VT_API_CONSTRAINT_NAME = 'iam.managed.disableServiceAccountApiKeyCreation'
export const VT_API_TARGET_SERVICE = 'aiplatform.googleapis.com'
export const VT_API_REQUIRED_PREDICT_PERMISSION = 'aiplatform.endpoints.predict'
export const VT_API_RECOMMENDED_SA_ROLE = 'roles/aiplatform.user'
export const VT_API_KEY_CREATE_PROJECT_ROLES = [
  'API Keys Admin (roles/serviceusage.apiKeysAdmin)',
  'Service Usage Viewer (roles/serviceusage.serviceUsageViewer)',
  'Service Account Viewer (roles/iam.serviceAccountViewer)'
] as const
export const VT_API_KEY_CREATE_SA_ROLES = [
  'Service Account API Key Binding Admin (roles/iam.serviceAccountApiKeyBindingAdmin)'
] as const
export const VT_API_DEFAULT_TEST_MODEL = 'gemini-4-carbon'
export const VT_API_DEFAULT_TEST_REGION = 'global'
export const VT_API_DEFAULT_REGION_MAP = '{"default":"global"}'
