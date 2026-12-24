// Vertex API Key 自动化：敏感信息脱敏守卫 + Google 官方 HTTPS 域/项目 ID 严格校验
// 红线：绝不允许任何完整 API Key（AIza...）或访问令牌进入状态对象、IPC、日志或本地数据库。

import type {
  VtApiCallTestRecord,
  VtApiCredentialRecord,
  VtApiManualTestRecord
} from '../../../shared/modules'

/** 同时拦截传统 Google API Key（AIza...）与 Vertex Express / 服务账号绑定授权密钥（AQ....） */
const GOOGLE_API_KEY_RE = /\b(?:AIza[0-9A-Za-z_-]{16,}|AQ\.[0-9A-Za-z._-]{20,})\b/g
const GOOGLE_OAUTH_TOKEN_RE = /\bya29\.[0-9A-Za-z._-]{16,}\b/g
const BEARER_TOKEN_RE = /\bBearer\s+[0-9A-Za-z._~+/=-]{12,}/gi
const COOKIE_SECRET_RE = /\b(?:SID|HSID|SSID|APISID|SAPISID|__Secure-1PSID|__Secure-3PSID)=[^;\s]+/g

/** 合法 Google Cloud 项目 ID 格式（小写字母/数字/连字符，6~30 字符，部分旧域项目可能含冒号前缀） */
const GCP_PROJECT_ID_RE = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,30}[a-z0-9]$/

/** 合法 Google Cloud 服务账号邮箱（含项目服务账号 *.iam.gserviceaccount.com 及系统服务代理 *.gserviceaccount.com） */
const GCP_SERVICE_ACCOUNT_EMAIL_RE =
  /^[a-z0-9][a-z0-9._-]{0,62}@[a-z0-9.-]+\.(?:iam\.)?gserviceaccount\.com$/i

/** 合法登录用户邮箱（用于核对右上角 Google 账号邮箱，排除服务账号域名） */
const GOOGLE_USER_EMAIL_RE = /^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9.-]+\.[a-z]{2,24}$/i

/** 允许自动化脚本导航与交互的 Google 官方控制台 HTTPS 域名白名单 */
const ALLOWED_GOOGLE_CONSOLE_HOSTS = new Set(['console.cloud.google.com'])

/** 允许停留在验证/登录等待阶段的 Google 官方身份域（只读识别，不自动点击写入） */
const GOOGLE_AUTH_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com'
])

export function redactSensitiveText(input: string): string {
  if (!input) return ''
  return input
    .replace(GOOGLE_API_KEY_RE, '[REDACTED_API_KEY]')
    .replace(GOOGLE_OAUTH_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]')
    .replace(COOKIE_SECRET_RE, '[REDACTED_COOKIE]')
    .trim()
}

export function isValidProjectId(projectId: string | null | undefined): projectId is string {
  if (typeof projectId !== 'string') return false
  const clean = projectId.trim()
  if (!clean || clean.length > 64) return false
  return GCP_PROJECT_ID_RE.test(clean)
}

export function isValidServiceAccountEmail(email: string | null | undefined): email is string {
  if (typeof email !== 'string') return false
  const clean = email.trim()
  if (!clean || clean.length > 160) return false
  return GCP_SERVICE_ACCOUNT_EMAIL_RE.test(clean)
}

export function isValidUserEmail(email: string | null | undefined): email is string {
  if (typeof email !== 'string') return false
  const clean = email.trim().toLowerCase()
  if (!clean || clean.length > 160) return false
  if (clean.endsWith('.gserviceaccount.com')) return false
  return GOOGLE_USER_EMAIL_RE.test(clean)
}

/** 构造目标项目标准的 vertex-express 服务账号邮箱 */
export function expectedVertexExpressSa(projectId: string): string {
  return `vertex-express@${projectId.trim().toLowerCase()}.iam.gserviceaccount.com`
}

export function maskApiKeyValue(rawKey: string): string | null {
  const clean = (rawKey || '').trim()
  if (clean.length < 14) return null
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`
}

export function isOfficialGoogleConsoleUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      ALLOWED_GOOGLE_CONSOLE_HOSTS.has(u.hostname.toLowerCase())
    )
  } catch {
    return false
  }
}

export function isGoogleAuthUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.toLowerCase()
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      (GOOGLE_AUTH_HOSTS.has(host) || host.endsWith('.accounts.google.com'))
    )
  } catch {
    return false
  }
}

export function isValidOrganizationId(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== 'string') return false
  return /^\d{6,16}$/.test(raw.trim())
}

export function extractProjectIdFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl)
    if (!ALLOWED_GOOGLE_CONSOLE_HOSTS.has(u.hostname.toLowerCase())) return null
    const p = u.searchParams.get('project')?.trim()
    if (p && isValidProjectId(p)) return p
    return null
  } catch {
    return null
  }
}

/** 构造固定官方控制台 HTTPS 地址（绝不接收来自渲染层/IPC 的任意 URL） */
export const VT_OFFICIAL_URLS = {
  resourceManager: (): string =>
    'https://console.cloud.google.com/cloud-resource-manager?hl=zh-CN',
  billingLinkedAccount: (projectId: string): string =>
    `https://console.cloud.google.com/billing/linkedaccount?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  vertexApiLibrary: (projectId: string): string =>
    `https://console.cloud.google.com/apis/library/aiplatform.googleapis.com?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  geminiApiKeys: (projectId: string): string =>
    `https://console.cloud.google.com/agent-platform/api-keys?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  orgPolicyDisableSaApiKey: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/orgpolicies/iam-managed-disableServiceAccountApiKeyCreation?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  orgPolicyEditDisableSaApiKey: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/orgpolicies/iam-managed-disableServiceAccountApiKeyCreation/edit?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  credentialsKeyDetail: (projectId: string, keyUid: string): string =>
    `https://console.cloud.google.com/apis/credentials/key/${encodeURIComponent(keyUid)}?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  apisCredentials: (projectId: string): string =>
    `https://console.cloud.google.com/apis/credentials?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  serviceAccounts: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/serviceaccounts?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  serviceAccountCreate: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/serviceaccounts/create?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  projectIam: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/iam?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  projectSettings: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/settings?project=${encodeURIComponent(projectId)}&hl=zh-CN`,
  orgIam: (organizationId: string): string =>
    `https://console.cloud.google.com/iam-admin/iam?organizationId=${encodeURIComponent(organizationId)}&hl=zh-CN`
} as const

/** 强制清洗交付元数据对象：确保脱敏且详情 URL 严格落于 Google 官方 HTTPS 控制台 */
export function sanitizeCredentialRecord(rec: VtApiCredentialRecord): VtApiCredentialRecord {
  const safeUrl = isOfficialGoogleConsoleUrl(rec.detailUrl)
    ? rec.detailUrl
    : VT_OFFICIAL_URLS.apisCredentials(rec.projectId)

  let safeCallTest: VtApiCallTestRecord | undefined
  if (rec.callTest) {
    safeCallTest = {
      model: redactSensitiveText(rec.callTest.model).slice(0, 80) || 'gemini-4-carbon',
      region: redactSensitiveText(rec.callTest.region).slice(0, 40) || 'global',
      httpStatus: Number.isFinite(rec.callTest.httpStatus) ? rec.callTest.httpStatus : 0,
      latencyMs: Number.isFinite(rec.callTest.latencyMs)
        ? Math.max(0, Math.round(rec.callTest.latencyMs))
        : 0,
      returnedText: Boolean(rec.callTest.returnedText),
      passed: Boolean(rec.callTest.passed && rec.callTest.httpStatus === 200 && rec.callTest.returnedText),
      category: rec.callTest.category,
      summary: redactSensitiveText(rec.callTest.summary).slice(0, 260),
      testedAt: Number.isFinite(rec.callTest.testedAt) ? rec.callTest.testedAt : Date.now()
    }
  }

  let safeManual: VtApiManualTestRecord | undefined
  if (rec.manualTest) {
    safeManual = {
      model: redactSensitiveText(rec.manualTest.model).slice(0, 80) || 'gemini-4-carbon',
      region: redactSensitiveText(rec.manualTest.region).slice(0, 120) || '{"default":"global"}',
      passed: Boolean(rec.manualTest.passed),
      ...(rec.manualTest.note
        ? { note: redactSensitiveText(rec.manualTest.note).slice(0, 300) }
        : {}),
      testedAt: Number.isFinite(rec.manualTest.testedAt) ? rec.manualTest.testedAt : Date.now()
    }
  }

  const safeBoundSa = isValidServiceAccountEmail(rec.boundServiceAccount)
    ? rec.boundServiceAccount.trim().toLowerCase()
    : null
  const safeEmail = isValidUserEmail(rec.loggedInEmail)
    ? rec.loggedInEmail.trim().toLowerCase()
    : null

  return {
    sessionId: rec.sessionId,
    projectId: rec.projectId.trim(),
    displayName: redactSensitiveText(rec.displayName).slice(0, 140) || 'Vertex API Key',
    resourceId: rec.resourceId ? redactSensitiveText(rec.resourceId).slice(0, 140) : null,
    maskedId: rec.maskedId ? redactSensitiveText(rec.maskedId).slice(0, 40) : null,
    ...(safeBoundSa ? { boundServiceAccount: safeBoundSa } : {}),
    ...(safeEmail ? { loggedInEmail: safeEmail } : {}),
    ...(typeof rec.verifiedInCredentialsList === 'boolean'
      ? { verifiedInCredentialsList: rec.verifiedInCredentialsList }
      : {}),
    restrictionSummary:
      redactSensitiveText(rec.restrictionSummary).slice(0, 180) || 'Agent Platform API',
    detailUrl: safeUrl,
    createdAt: Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
    verificationStatus: rec.verificationStatus,
    ...(safeCallTest ? { callTest: safeCallTest } : {}),
    ...(safeManual ? { manualTest: safeManual } : {})
  }
}
