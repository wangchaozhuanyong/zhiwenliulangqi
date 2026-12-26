// Vertex 服务账号 JSON：敏感脱敏、路径/权限校验、下载 JSON 结构校验、原子非覆盖提交与单次 Vertex 测通
// 红线：private_key 仅在主进程校验与单次签发 JWT 期间短暂读取，绝不返回渲染层、绝不写入 IPC/日志/数据库。

import { createPrivateKey, createSign, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, chmod, constants, link, mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import {
  VT_SA_DEFAULT_CALL_MODEL,
  VT_SA_DEFAULT_CALL_REGION,
  VT_SA_DEFAULT_TEST_MODELS,
  type VtSaCallErrorCategory,
  type VtSaCallTestRecord,
  type VtSaCredentialRecord,
  type VtSaModelTestItem
} from '../../../shared/modules'
import { isOfficialGoogleConsoleUrl, isValidProjectId, redactSensitiveText } from '../vt-api/redaction'

const execFileAsync = promisify(execFile)

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const JSON_PRIVATE_KEY_FIELD_RE = /"private_key"\s*:\s*"(?:\\.|[^"\\])*"/gi
const SA_ACCOUNT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
const SA_EMAIL_LOCAL_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
const VERTEX_REGION_RE = /^(?:global|us|eu|[a-z]{2,12}-[a-z]{2,14}\d{1,2})$/
const VERTEX_MODEL_RE = /^[a-zA-Z0-9._-]{2,80}$/
const MAX_SA_JSON_BYTES = 262_144

/** 对齐开源 New-API relay/channel/vertex/url_builder.go 的 Vertex 主机名拼接规则 */
export function buildVertexAiHost(region: string): string {
  const clean = region.trim().toLowerCase()
  if (clean === 'global') return 'aiplatform.googleapis.com'
  if (clean === 'us' || clean === 'eu') return `aiplatform.${clean}.rep.googleapis.com`
  return `${clean}-aiplatform.googleapis.com`
}

export function redactSaText(input: string): string {
  if (!input) return ''
  return redactSensitiveText(
    input
      .replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
      .replace(JSON_PRIVATE_KEY_FIELD_RE, '"private_key":"[REDACTED]"')
  )
}

export function isValidServiceAccountId(accountId: string | null | undefined): accountId is string {
  if (typeof accountId !== 'string') return false
  return SA_ACCOUNT_ID_RE.test(accountId.trim())
}

export function buildServiceAccountEmail(accountId: string, projectId: string): string {
  return `${accountId.trim().toLowerCase()}@${projectId.trim().toLowerCase()}.iam.gserviceaccount.com`
}

export function isServiceAccountEmailForProject(
  email: string | null | undefined,
  projectId: string | null | undefined
): boolean {
  if (typeof email !== 'string' || !isValidProjectId(projectId)) return false
  const cleanEmail = email.trim().toLowerCase()
  const cleanPid = projectId.trim().toLowerCase()
  const suffix = `@${cleanPid}.iam.gserviceaccount.com`
  if (!cleanEmail.endsWith(suffix)) return false
  const localPart = cleanEmail.slice(0, -suffix.length)
  return SA_EMAIL_LOCAL_RE.test(localPart)
}

export function extractAccountIdFromEmail(email: string): string {
  const idx = email.indexOf('@')
  return idx > 0 ? email.slice(0, idx).trim().toLowerCase() : email.trim().toLowerCase()
}

/** 构造服务账号相关官方 Google Cloud Console HTTPS 地址（统一 &hl=en，避免中英切换触发整页重载且确保双角色 100% 可检索） */
export const VT_SA_OFFICIAL_URLS = {
  resourceManager: (): string => 'https://console.cloud.google.com/cloud-resource-manager?hl=en',
  projectSettings: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/settings?project=${encodeURIComponent(projectId)}&hl=en`,
  agentPlatformApiKeys: (projectId: string): string =>
    `https://console.cloud.google.com/agent-platform/api-keys?hl=en&project=${encodeURIComponent(projectId)}`,
  vertexApiLibrary: (projectId: string): string =>
    `https://console.cloud.google.com/apis/library/aiplatform.googleapis.com?project=${encodeURIComponent(projectId)}&hl=en`,
  billingProjects: (): string => 'https://console.cloud.google.com/billing/projects?hl=en',
  projectCreate: (): string => 'https://console.cloud.google.com/projectcreate?hl=en',
  billingLinkedAccount: (projectId: string): string =>
    `https://console.cloud.google.com/billing/linkedaccount?project=${encodeURIComponent(projectId)}&hl=en`,
  serviceAccountsList: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/serviceaccounts?project=${encodeURIComponent(projectId)}&hl=en`,
  serviceAccountCreate: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/serviceaccounts/create?project=${encodeURIComponent(projectId)}&hl=en`,
  projectIamEn: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/iam?project=${encodeURIComponent(projectId)}&hl=en`,
  serviceAccountKeys: (projectId: string, saEmailOrId: string): string =>
    `https://console.cloud.google.com/iam-admin/serviceaccounts/details/${encodeURIComponent(saEmailOrId)}/keys?project=${encodeURIComponent(projectId)}&hl=en`,
  orgPolicyManagedDisableSaKey: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/orgpolicies/iam-managed-disableServiceAccountKeyCreation?project=${encodeURIComponent(projectId)}&hl=en`,
  orgPolicyLegacyDisableSaKey: (projectId: string): string =>
    `https://console.cloud.google.com/iam-admin/orgpolicies/iam-disableServiceAccountKeyCreation?project=${encodeURIComponent(projectId)}&hl=en`
} as const

/** 为自动导出生成按邮箱隔离的桌面输出目录段（安全清洗目录名，保留 @ 与 .，防路径穿越） */
export function sanitizeAccountDirSegment(accountName: string, fallbackId: string): string {
  const noCtrl = Array.from((accountName || '').trim())
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join('')
  const cleaned = noCtrl
    .replace(/[/\\:*?"<>|]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 120)
  return cleaned || fallbackId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'account'
}

const FULL_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i
const EMBEDDED_EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i

/** 优先解析账号真实邮箱作为 Vertex-JSON 子文件夹名（控制台实时邮箱 > 账号库邮箱 > 账号名内邮箱 > 账号名/会话ID） */
export function resolveExportEmailLabel(opts: {
  observedEmail?: string | null
  metaEmail?: string | null
  accountName?: string | null
  sessionId: string
}): string {
  const candidates = [opts.observedEmail, opts.metaEmail, opts.accountName]
  for (const raw of candidates) {
    const clean = (raw || '').trim().toLowerCase()
    if (clean && FULL_EMAIL_RE.test(clean)) return clean
  }
  for (const raw of candidates) {
    const m = (raw || '').match(EMBEDDED_EMAIL_RE)
    if (m) return m[0].toLowerCase()
  }
  return (opts.accountName || '').trim() || opts.sessionId
}

export function getAutoOutputDirPath(
  desktopDir: string,
  folderLabel: string,
  sessionId: string
): string {
  const root = join(desktopDir, 'Vertex-JSON')
  return join(root, sanitizeAccountDirSegment(folderLabel, sessionId))
}

export async function ensureAutoOutputDir(
  desktopDir: string,
  folderLabel: string,
  sessionId: string
): Promise<string> {
  const folder = getAutoOutputDirPath(desktopDir, folderLabel, sessionId)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(folder, 0o700).catch(() => undefined)
  }
  return folder
}

/**
 * 若桌面 Vertex-JSON/<邮箱> 文件夹中已存在历史导出文件，在最新 JSON 核验通过后清理旧内容，
 * 确保重复邮箱文件夹直接覆盖并仅保留本次最新导出（绝不删动本次暂存 tempPath，且严格限定在 Vertex-JSON 直属子目录内）。
 */
export async function clearExistingEmailFolderContents(
  desktopDir: string,
  outputDir: string,
  keepTempPath?: string | null
): Promise<{ removedPaths: string[] }> {
  const expectedRoot = normalize(join(desktopDir, 'Vertex-JSON'))
  const cleanDir = normalize(outputDir)
  if (dirname(cleanDir) !== expectedRoot) {
    return { removedPaths: [] }
  }
  const keepName = keepTempPath ? basename(keepTempPath) : ''
  const removedPaths: string[] = []
  let entries: string[]
  try {
    entries = await readdir(cleanDir)
  } catch {
    return { removedPaths }
  }
  for (const entry of entries) {
    if (!entry || entry === keepName) continue
    const fullPath = join(cleanDir, entry)
    try {
      await rm(fullPath, { recursive: true, force: true })
      removedPaths.push(normalize(fullPath))
    } catch {
      // 单条旧文件清理失败不阻断本次新文件落盘
    }
  }
  return { removedPaths }
}

/** 在指定输出目录中分配自动导出 JSON 目标路径（支持直接覆盖最新文件或分配唯一文件名） */
export async function prepareAutoTargetPath(
  outputDir: string,
  opts: {
    indexOneBased?: number
    projectId: string
    saId: string
    allowOverwrite?: boolean
  }
): Promise<TargetPathPreparation | { ok: false; error: string }> {
  const safePid = opts.projectId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const safeSa = opts.saId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const prefix =
    typeof opts.indexOneBased === 'number' && opts.indexOneBased > 0
      ? `${String(opts.indexOneBased).padStart(2, '0')}-`
      : ''
  const baseName = `${prefix}${safePid}-${safeSa}`

  if (opts.allowOverwrite) {
    return prepareVerifiedTargetPath(join(outputDir, `${baseName}.json`), { allowOverwrite: true })
  }

  for (let suffix = 0; suffix < 30; suffix += 1) {
    const candidateName =
      suffix === 0
        ? `${baseName}.json`
        : suffix < 10
          ? `${baseName}-${suffix + 1}.json`
          : `${baseName}-${Date.now().toString(36)}.json`
    const candidatePath = join(outputDir, candidateName)
    try {
      await access(candidatePath, constants.F_OK)
      continue
    } catch {
      return prepareVerifiedTargetPath(candidatePath)
    }
  }
  return { ok: false, error: '无法在输出目录分配不冲突的 JSON 文件名' }
}

/** 兼容旧调用签名：在指定输出目录中分配唯一、无覆盖冲突的 JSON 目标路径 */
export async function prepareAutoUniqueTargetPath(
  outputDir: string,
  indexOneBased: number,
  projectId: string,
  saId: string
): Promise<TargetPathPreparation | { ok: false; error: string }> {
  return prepareAutoTargetPath(outputDir, {
    indexOneBased,
    projectId,
    saId,
    allowOverwrite: false
  })
}

export function sanitizeVtSaRecord(rec: VtSaCredentialRecord): VtSaCredentialRecord {
  const safeConsoleUrl = isOfficialGoogleConsoleUrl(rec.consoleKeysUrl)
    ? rec.consoleKeysUrl
    : VT_SA_OFFICIAL_URLS.serviceAccountKeys(rec.projectId, rec.serviceAccountEmail)

  let safeCallTest: VtSaCallTestRecord | undefined
  if (rec.callTest) {
    const safeModelResults: VtSaModelTestItem[] | undefined = Array.isArray(rec.callTest.modelResults)
      ? rec.callTest.modelResults.slice(0, 12).map((item) => ({
          model: redactSaText(item.model).slice(0, 80) || VT_SA_DEFAULT_CALL_MODEL,
          httpStatus: Number.isFinite(item.httpStatus) ? item.httpStatus : 0,
          latencyMs: Number.isFinite(item.latencyMs) ? Math.max(0, Math.round(item.latencyMs)) : 0,
          returnedText: Boolean(item.returnedText),
          passed: Boolean(item.passed),
          category: item.category,
          summary: redactSaText(item.summary).slice(0, 220)
        }))
      : undefined
    safeCallTest = {
      model: redactSaText(rec.callTest.model).slice(0, 80) || VT_SA_DEFAULT_CALL_MODEL,
      region: redactSaText(rec.callTest.region).slice(0, 40) || VT_SA_DEFAULT_CALL_REGION,
      httpStatus: Number.isFinite(rec.callTest.httpStatus) ? rec.callTest.httpStatus : 0,
      latencyMs: Number.isFinite(rec.callTest.latencyMs) ? Math.max(0, Math.round(rec.callTest.latencyMs)) : 0,
      returnedText: Boolean(rec.callTest.returnedText),
      passed: Boolean(rec.callTest.passed),
      category: rec.callTest.category,
      summary: redactSaText(rec.callTest.summary).slice(0, 320),
      testedAt: Number.isFinite(rec.callTest.testedAt) ? rec.callTest.testedAt : Date.now(),
      ...(safeModelResults && safeModelResults.length > 0 ? { modelResults: safeModelResults } : {})
    }
  }

  return {
    type: 'service_account',
    sessionId: rec.sessionId,
    projectId: rec.projectId.trim(),
    serviceAccountEmail: rec.serviceAccountEmail.trim().toLowerCase(),
    serviceAccountName: redactSaText(rec.serviceAccountName).slice(0, 120) || rec.serviceAccountEmail,
    keyId: rec.keyId ? redactSaText(rec.keyId).slice(0, 96) : null,
    fileName: basename(rec.filePath || rec.fileName || 'vertex-sa.json').slice(0, 180),
    filePath: normalize(rec.filePath),
    consoleKeysUrl: safeConsoleUrl,
    createdAt: Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
    deliveryStatus: rec.deliveryStatus === 'verified_call' ? 'verified_call' : 'downloaded',
    ...(safeCallTest ? { callTest: safeCallTest } : {})
  }
}

export interface TargetPathPreparation {
  ok: true
  finalPath: string
  fileName: string
  tempPath: string
}

/** 校验目标路径：绝对路径、.json 后缀、目录可写；默认拒绝覆盖，自动导出模式可显式允许覆盖 */
export async function prepareVerifiedTargetPath(
  rawPath: string,
  opts?: { allowOverwrite?: boolean }
): Promise<TargetPathPreparation | { ok: false; error: string }> {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return { ok: false, error: '保存路径非法' }
  }
  const normalized = normalize(rawPath.trim())
  if (!isAbsolute(normalized)) {
    return { ok: false, error: '必须选择本机绝对路径' }
  }
  if (!normalized.toLowerCase().endsWith('.json')) {
    return { ok: false, error: '目标文件必须以 .json 结尾' }
  }

  const parentDir = dirname(normalized)
  try {
    const dirStat = await stat(parentDir)
    if (!dirStat.isDirectory()) {
      return { ok: false, error: '所选保存目录无效' }
    }
    await access(parentDir, constants.W_OK)
  } catch {
    return { ok: false, error: '所选保存目录不存在或当前用户无写入权限' }
  }

  // 非覆盖模式严格拒绝覆盖已有文件
  if (!opts?.allowOverwrite) {
    try {
      await access(normalized, constants.F_OK)
      return { ok: false, error: `目标文件已存在（${basename(normalized)}），为避免覆盖请选择新的文件名` }
    } catch {
      // ENOENT 正常，目标尚不存在
    }
  }

  const token = randomBytes(6).toString('hex')
  const fileName = basename(normalized)
  const tempPath = join(parentDir, `.${fileName}.vtsa-${token}.tmp`)
  return { ok: true, finalPath: normalized, fileName, tempPath }
}

export interface ValidatedSaJsonSummary {
  ok: true
  keyId: string
  projectId: string
  clientEmail: string
}

/** 在主进程短暂读取下载的临时文件并核验 Google 原始服务账号 JSON 结构；绝不返回私钥正文 */
export async function validateDownloadedSaJson(
  tempPath: string,
  expected: {
    projectId: string
    serviceAccountEmail: string
    consoleKeyId?: string | null
  }
): Promise<ValidatedSaJsonSummary | { ok: false; error: string }> {
  let fileStat
  try {
    fileStat = await stat(tempPath)
  } catch {
    return { ok: false, error: '临时下载文件不存在或无法读取' }
  }
  if (!fileStat.isFile() || fileStat.size < 32 || fileStat.size > MAX_SA_JSON_BYTES) {
    return { ok: false, error: `下载文件大小异常（${fileStat.size} bytes），不像是有效的服务账号 JSON` }
  }

  let rawText = ''
  try {
    rawText = await readFile(tempPath, 'utf8')
  } catch {
    return { ok: false, error: '读取下载文件失败' }
  }

  let parsed: Record<string, unknown>
  try {
    const data = JSON.parse(rawText) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: '下载文件不是合法 JSON 对象' }
    }
    parsed = data as Record<string, unknown>
  } catch {
    return { ok: false, error: '下载文件 JSON 解析失败（可能文件未完整下载或内容损坏）' }
  }

  if (parsed.type !== 'service_account') {
    return {
      ok: false,
      error: `JSON 的 type 字段不匹配（期望 service_account，实际 ${String(parsed.type ?? '空').slice(0, 40)}）`
    }
  }

  const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : ''
  if (!projectId || projectId !== expected.projectId.trim()) {
    return {
      ok: false,
      error: `JSON 的 project_id 不匹配（期望 ${expected.projectId}，实际 ${projectId || '空'}）`
    }
  }

  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim().toLowerCase() : ''
  if (!clientEmail || clientEmail !== expected.serviceAccountEmail.trim().toLowerCase()) {
    return {
      ok: false,
      error: `JSON 的 client_email 不匹配（期望 ${expected.serviceAccountEmail}，实际 ${clientEmail || '空'}）`
    }
  }

  const keyId = typeof parsed.private_key_id === 'string' ? parsed.private_key_id.trim() : ''
  if (keyId.length < 8) {
    return { ok: false, error: 'JSON 缺少有效的 private_key_id 字段' }
  }

  if (expected.consoleKeyId && keyId.toLowerCase() !== expected.consoleKeyId.trim().toLowerCase()) {
    return {
      ok: false,
      error: `下载文件中的密钥 ID（${keyId.slice(0, 12)}…）与控制台新建密钥 ID 不一致，拒绝交付`
    }
  }

  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key : ''
  if (!privateKey.includes('BEGIN PRIVATE KEY') || !privateKey.includes('END PRIVATE KEY')) {
    return { ok: false, error: 'JSON 缺少有效的 private_key 私钥字段' }
  }

  try {
    createPrivateKey(privateKey)
  } catch {
    return { ok: false, error: 'JSON 中的 private_key 无法被标准 PEM 解析器识别，文件可能已损坏' }
  }

  return {
    ok: true,
    keyId,
    projectId,
    clientEmail
  }
}

/** 以仅当前用户可读写（POSIX 0600 / Windows 当前用户 ACL）的方式原子提交最终 JSON 文件（可选允许覆盖最新） */
export async function commitSaJsonAtomically(
  tempPath: string,
  finalPath: string,
  opts?: { allowOverwrite?: boolean }
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600).catch(() => undefined)
    }

    if (opts?.allowOverwrite) {
      try {
        await rename(tempPath, finalPath)
      } catch {
        // 跨卷或 Windows 目标已存在占用时回退删除后覆盖写入
        await unlink(finalPath).catch(() => undefined)
        const bytes = await readFile(tempPath)
        const handle = await open(
          finalPath,
          constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY,
          0o600
        )
        try {
          await handle.writeFile(bytes)
          await handle.sync().catch(() => undefined)
        } finally {
          await handle.close()
        }
        await unlink(tempPath).catch(() => undefined)
      }
    } else {
      try {
        // link 为原子操作且目标已存在时会直接以 EEXIST 失败，天然不覆盖已有文件
        await link(tempPath, finalPath)
        await unlink(tempPath).catch(() => undefined)
      } catch (linkErr) {
        const code = (linkErr as { code?: string })?.code
        if (code === 'EEXIST') {
          await unlink(tempPath).catch(() => undefined)
          return { ok: false, error: '目标路径已存在同名文件，已拒绝覆盖并清理临时文件' }
        }
        // 跨卷或文件系统不支持 hardlink 时，使用 O_CREAT | O_EXCL 独占创建写入
        const bytes = await readFile(tempPath)
        const handle = await open(
          finalPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          0o600
        )
        try {
          await handle.writeFile(bytes)
          await handle.sync().catch(() => undefined)
        } finally {
          await handle.close()
        }
        await unlink(tempPath).catch(() => undefined)
      }
    }

    if (process.platform !== 'win32') {
      await chmod(finalPath, 0o600)
    } else {
      // Windows 尽力收窄为当前用户专属 ACL
      const user = process.env.USERNAME
      if (user) {
        await execFileAsync('icacls', [
          finalPath,
          '/inheritance:r',
          '/grant:r',
          `${user}:(R,W)`
        ]).catch(() => undefined)
      }
    }

    const finalStat = await stat(finalPath)
    if (!finalStat.isFile() || finalStat.size < 32) {
      return { ok: false, error: '提交后核验最终文件失败（文件不存在或为空）' }
    }
    return { ok: true }
  } catch (err) {
    await unlink(tempPath).catch(() => undefined)
    const code = (err as { code?: string })?.code
    if (code === 'EEXIST') {
      return { ok: false, error: '目标文件已存在，已拒绝覆盖' }
    }
    return {
      ok: false,
      error: redactSaText(err instanceof Error ? err.message : String(err)) || '提交文件到目标路径失败'
    }
  }
}

export async function safeCleanupTempFile(tempPath: string | null | undefined): Promise<void> {
  if (!tempPath) return
  await unlink(tempPath).catch(() => undefined)
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function classifyVertexError(httpStatus: number, rawMessage: string): VtSaCallErrorCategory {
  const lower = rawMessage.toLowerCase()
  if (
    httpStatus === 429 ||
    /resource_exhausted|resource exhausted|quota exceeded|rate limit|too many requests/.test(lower)
  ) {
    return 'rate_limit'
  }
  if (httpStatus === 402 || /billing|settlement|delinquent|payment|quota.*billing|结算/.test(lower)) {
    return 'billing'
  }
  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    /permission_denied|permission denied|iam|unauthenticated|forbidden|invalid_grant/.test(lower)
  ) {
    return 'permission'
  }
  if (
    httpStatus === 404 ||
    /not_found|not found|publisher model|location|region|unsupported.*region/.test(lower)
  ) {
    return 'region_model'
  }
  if (httpStatus === 0) return 'network'
  return 'other'
}

function shortModelTag(model: string): string {
  return model.replace(/^gemini-4-/i, '').replace(/^gemini-/i, '')
}

/**
 * 步骤 6：使用已交付的同一份服务账号 JSON，按开源 New-API 完全同款协议（OAuth2 JWT + x-goog-user-project 头 + global/us/eu/区域端点）
 * 逐一实测多个 Vertex 模型（默认 4 个 Gemini 4 模型：carbon / argon / neon / hydrogen）；私钥永不离开主进程调用栈。
 */
export async function runMultiModelVertexCallTest(opts: {
  filePath: string
  expectedProjectId: string
  expectedEmail: string
  region?: string
  models?: readonly string[]
  fetcher: (input: string, init?: RequestInit) => Promise<Response>
  onProgress?: (index: number, total: number, model: string) => void
  signal?: AbortSignal
  tokenTimeoutMs?: number
  modelTimeoutMs?: number
  jwtRetryDelaysMs?: readonly number[]
}): Promise<VtSaCallTestRecord> {
  const region = (opts.region?.trim() || VT_SA_DEFAULT_CALL_REGION).toLowerCase()
  const rawModels =
    Array.isArray(opts.models) && opts.models.length > 0
      ? opts.models
      : [...VT_SA_DEFAULT_TEST_MODELS]
  const models: string[] = []
  for (const m of rawModels) {
    const clean = (m || '').trim()
    if (clean && !models.includes(clean)) models.push(clean)
  }
  if (models.length === 0) {
    models.push(...VT_SA_DEFAULT_TEST_MODELS)
  }
  const primaryModelLabel =
    models.length === 1 ? models[0] : `${models.length} 模型 (${models.map(shortModelTag).join('/')})`
  const startedAt = Date.now()

  if (!VERTEX_REGION_RE.test(region)) {
    return {
      model: primaryModelLabel,
      region,
      httpStatus: 0,
      latencyMs: 0,
      returnedText: false,
      passed: false,
      category: 'region_model',
      summary: `区域格式非法：${region}（支持 global / us / eu / us-central1 等）`,
      testedAt: Date.now()
    }
  }
  const invalidModel = models.find((m) => !VERTEX_MODEL_RE.test(m))
  if (invalidModel) {
    return {
      model: invalidModel,
      region,
      httpStatus: 0,
      latencyMs: 0,
      returnedText: false,
      passed: false,
      category: 'region_model',
      summary: `模型名称格式非法：${invalidModel}`,
      testedAt: Date.now()
    }
  }

  let rawJson: string
  try {
    rawJson = await readFile(opts.filePath, 'utf8')
  } catch {
    return {
      model: primaryModelLabel,
      region,
      httpStatus: 0,
      latencyMs: Date.now() - startedAt,
      returnedText: false,
      passed: false,
      category: 'file_error',
      summary: '无法读取本地 JSON 文件（可能已被移动或删除）',
      testedAt: Date.now()
    }
  }

  let creds: {
    type?: string
    project_id?: string
    client_email?: string
    private_key_id?: string
    private_key?: string
    token_uri?: string
  }
  try {
    creds = JSON.parse(rawJson) as typeof creds
  } catch {
    return {
      model: primaryModelLabel,
      region,
      httpStatus: 0,
      latencyMs: Date.now() - startedAt,
      returnedText: false,
      passed: false,
      category: 'file_error',
      summary: '本地 JSON 文件解析失败',
      testedAt: Date.now()
    }
  }

  if (
    creds.type !== 'service_account' ||
    !creds.project_id ||
    creds.project_id !== opts.expectedProjectId ||
    !creds.client_email ||
    creds.client_email.toLowerCase() !== opts.expectedEmail.toLowerCase() ||
    !creds.private_key
  ) {
    return {
      model: primaryModelLabel,
      region,
      httpStatus: 0,
      latencyMs: Date.now() - startedAt,
      returnedText: false,
      passed: false,
      category: 'file_error',
      summary: '本地 JSON 文件与当前交付记录的项目/服务账号不匹配',
      testedAt: Date.now()
    }
  }

  // 1. 主进程本地签发 RS256 JWT（私钥仅停留在本地函数栈）
  const tokenUri =
    creds.token_uri && /^https:\/\/oauth2\.googleapis\.com\/token$/i.test(creds.token_uri)
      ? creds.token_uri
      : 'https://oauth2.googleapis.com/token'

  const signFreshAssertion = (): string => {
    const nowSec = Math.floor(Date.now() / 1000)
    const header = base64UrlEncode(
      JSON.stringify({
        alg: 'RS256',
        typ: 'JWT',
        ...(creds.private_key_id ? { kid: creds.private_key_id } : {})
      })
    )
    const claim = base64UrlEncode(
      JSON.stringify({
        iss: creds.client_email,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: tokenUri,
        iat: nowSec,
        exp: nowSec + 300
      })
    )
    const unsigned = `${header}.${claim}`
    const signer = createSign('RSA-SHA256')
    signer.update(unsigned)
    signer.end()
    const signature = base64UrlEncode(signer.sign(creds.private_key!))
    return `${unsigned}.${signature}`
  }

  // 2. 用 JWT 换取短时 OAuth2 Access Token（走当前账号隔离分区代理链路，带硬超时与中止保护，供本次全部模型复用）
  const tokenTimeoutMs = Math.max(3000, opts.tokenTimeoutMs ?? 12_000)
  const modelTimeoutMs = Math.max(4000, opts.modelTimeoutMs ?? 18_000)
  const outerSignal = opts.signal

  const abortableDelay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (outerSignal?.aborted) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        outerSignal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      const onAbort = (): void => {
        clearTimeout(timer)
        resolve()
      }
      outerSignal?.addEventListener('abort', onAbort, { once: true })
    })

  const fetchTextWithTimeout = async (
    url: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<
    | { ok: true; status: number; httpOk: boolean; text: string }
    | { ok: false; abortedByUser: boolean; timedOut: boolean; error: string }
  > => {
    if (outerSignal?.aborted) {
      return { ok: false, abortedByUser: true, timedOut: false, error: '已取消测通' }
    }
    const ctrl = new AbortController()
    let timedOut = false
    const onOuterAbort = (): void => {
      ctrl.abort()
    }
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      ctrl.abort()
    }, timeoutMs)

    try {
      const res = await opts.fetcher(url, { ...init, signal: ctrl.signal })
      const text = await Promise.race([
        res.text(),
        new Promise<string>((_, reject) => {
          if (ctrl.signal.aborted) {
            reject(new Error(timedOut ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED'))
            return
          }
          ctrl.signal.addEventListener(
            'abort',
            () => reject(new Error(timedOut ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED')),
            { once: true }
          )
        })
      ])
      return { ok: true, status: res.status, httpOk: res.ok, text }
    } catch (err) {
      if (outerSignal?.aborted) {
        return { ok: false, abortedByUser: true, timedOut: false, error: '已取消测通' }
      }
      if (timedOut) {
        return {
          ok: false,
          abortedByUser: false,
          timedOut: true,
          error: `请求超时（>${Math.round(timeoutMs / 1000)}s，请检查代理线路或切换区域）`
        }
      }
      return {
        ok: false,
        abortedByUser: false,
        timedOut: false,
        error: redactSaText(err instanceof Error ? err.message : String(err))
      }
    } finally {
      clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onOuterAbort)
    }
  }

  // 刚创建下载的全新 SA 密钥，Google OAuth 公钥缓存可能有 5~20 秒同步延迟（返回 HTTP 400 Invalid JWT Signature）；自动退避重试最多 2 次
  const JWT_RETRY_DELAYS_MS = opts.jwtRetryDelaysMs ?? [5000, 8000]
  let accessToken = ''
  for (let jwtAttempt = 0; jwtAttempt <= JWT_RETRY_DELAYS_MS.length; jwtAttempt += 1) {
    if (outerSignal?.aborted) {
      return {
        model: primaryModelLabel,
        region,
        httpStatus: 0,
        latencyMs: Date.now() - startedAt,
        returnedText: false,
        passed: false,
        category: 'other',
        summary: '已手动中止测通',
        testedAt: Date.now()
      }
    }
    let assertion: string
    try {
      assertion = signFreshAssertion()
    } catch (err) {
      return {
        model: primaryModelLabel,
        region,
        httpStatus: 0,
        latencyMs: Date.now() - startedAt,
        returnedText: false,
        passed: false,
        category: 'file_error',
        summary: `签发 OAuth JWT 失败：${redactSaText(err instanceof Error ? err.message : String(err))}`,
        testedAt: Date.now()
      }
    }

    const tokenRes = await fetchTextWithTimeout(
      tokenUri,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion
        }).toString()
      },
      tokenTimeoutMs
    )
    if (!tokenRes.ok) {
      return {
        model: primaryModelLabel,
        region,
        httpStatus: 0,
        latencyMs: Date.now() - startedAt,
        returnedText: false,
        passed: false,
        category: tokenRes.abortedByUser ? 'other' : 'network',
        summary: tokenRes.abortedByUser ? '已手动中止测通' : `连接 Google OAuth 失败：${tokenRes.error}`,
        testedAt: Date.now()
      }
    }
    const tokenText = tokenRes.text
    if (!tokenRes.httpOk) {
      const isFreshKeyJwtPropagation =
        tokenRes.status === 400 &&
        /invalid_grant|invalid\s+jwt\s+signature|invalid\s+jwt/i.test(tokenText) &&
        jwtAttempt < JWT_RETRY_DELAYS_MS.length
      if (isFreshKeyJwtPropagation) {
        await abortableDelay(JWT_RETRY_DELAYS_MS[jwtAttempt])
        continue
      }
      const cat = classifyVertexError(tokenRes.status, tokenText)
      return {
        model: primaryModelLabel,
        region,
        httpStatus: tokenRes.status,
        latencyMs: Date.now() - startedAt,
        returnedText: false,
        passed: false,
        category: cat,
        summary: `换取 OAuth Token 失败（HTTP ${tokenRes.status}）：${redactSaText(tokenText).slice(0, 180)}`,
        testedAt: Date.now()
      }
    }
    try {
      const tokenJson = JSON.parse(tokenText) as { access_token?: string }
      accessToken = tokenJson.access_token || ''
    } catch {
      accessToken = ''
    }
    if (!accessToken) {
      return {
        model: primaryModelLabel,
        region,
        httpStatus: tokenRes.status,
        latencyMs: Date.now() - startedAt,
        returnedText: false,
        passed: false,
        category: 'permission',
        summary: 'OAuth 响应缺少 access_token',
        testedAt: Date.now()
      }
    }
    break
  }

  // 3. 按开源 New-API 同款端点与请求头（含 x-goog-user-project）并发实测全部所选模型（每模型独立硬超时，杜绝串行卡死）
  const host = buildVertexAiHost(region)
  let completedCount = 0

  const modelResults: VtSaModelTestItem[] = await Promise.all(
    models.map(async (model) => {
      const modelStart = Date.now()
      const endpoint = `https://${host}/v1/projects/${encodeURIComponent(creds.project_id!)}/locations/${encodeURIComponent(region)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`

      const apiRes = await fetchTextWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'x-goog-user-project': creds.project_id!
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Reply with OK only.' }] }],
            generationConfig: { maxOutputTokens: 256, temperature: 0 }
          })
        },
        modelTimeoutMs
      )

      const latencyMs = Date.now() - modelStart
      completedCount += 1
      opts.onProgress?.(Math.min(completedCount - 1, models.length - 1), models.length, model)

      if (!apiRes.ok) {
        return {
          model,
          httpStatus: 0,
          latencyMs,
          returnedText: false,
          passed: false,
          category: apiRes.abortedByUser ? ('other' as const) : ('network' as const),
          summary: apiRes.abortedByUser
            ? '已手动中止测通'
            : `调用 Vertex 失败：${apiRes.error.slice(0, 150)}`
        }
      }

      const bodyText = apiRes.text
      if (!apiRes.httpOk) {
        let errDetail = bodyText
        try {
          const parsedErr = JSON.parse(bodyText) as { error?: { message?: string; status?: string } }
          if (parsedErr.error?.message) {
            errDetail = `${parsedErr.error.status ? `${parsedErr.error.status}: ` : ''}${parsedErr.error.message}`
          }
        } catch {
          // keep raw text
        }
        const cat = classifyVertexError(apiRes.status, errDetail)
        const hint =
          cat === 'rate_limit'
            ? '（429 节点/项目限流，非 JSON 或权限错）'
            : /terms of use and policies|acceptable use|policy/i.test(errDetail)
              ? '（Google 政策/风控拦截）'
              : ''
        return {
          model,
          httpStatus: apiRes.status,
          latencyMs,
          returnedText: false,
          passed: false,
          category: cat,
          summary: `HTTP ${apiRes.status} · ${redactSaText(errDetail).slice(0, 180)}${hint}`
        }
      }

      let returnedText = false
      try {
        const okJson = JSON.parse(bodyText) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
        }
        const parts = okJson.candidates?.[0]?.content?.parts ?? []
        const firstText = parts
          .filter((p) => p?.thought !== true)
          .map((p) => (typeof p.text === 'string' ? p.text : ''))
          .join('')
          .trim()
        returnedText = Boolean(firstText)
      } catch {
        returnedText = false
      }

      const itemPassed = apiRes.status >= 200 && apiRes.status < 300 && returnedText
      return {
        model,
        httpStatus: apiRes.status,
        latencyMs,
        returnedText,
        passed: itemPassed,
        category: itemPassed ? ('ok' as const) : ('other' as const),
        summary: itemPassed
          ? `HTTP ${apiRes.status} · ${latencyMs}ms · 已返回文本`
          : `HTTP ${apiRes.status} · ${latencyMs}ms · 响应成功但未提取到文本片段`
      }
    })
  )

  const totalLatencyMs = Date.now() - startedAt
  const passedItems = modelResults.filter((m) => m.passed)
  const failedItems = modelResults.filter((m) => !m.passed)

  if (models.length === 1 && modelResults.length === 1) {
    const only = modelResults[0]
    return {
      model: only.model,
      region,
      httpStatus: only.httpStatus,
      latencyMs: only.latencyMs,
      returnedText: only.returnedText,
      passed: only.passed,
      category: only.category,
      summary: only.summary,
      testedAt: Date.now(),
      modelResults
    }
  }

  const allPassed = passedItems.length === modelResults.length && modelResults.length > 0
  const briefTokens = modelResults.map(
    (m) => `${shortModelTag(m.model)}:${m.passed ? '200' : m.httpStatus || 'ERR'}`
  )
  let aggCategory: VtSaCallErrorCategory = 'ok'
  if (!allPassed) {
    if (failedItems.some((f) => f.category === 'permission')) aggCategory = 'permission'
    else if (failedItems.some((f) => f.category === 'billing')) aggCategory = 'billing'
    else if (failedItems.some((f) => f.category === 'rate_limit')) aggCategory = 'rate_limit'
    else if (failedItems.some((f) => f.category === 'region_model')) aggCategory = 'region_model'
    else if (failedItems.some((f) => f.category === 'network')) aggCategory = 'network'
    else aggCategory = failedItems[0]?.category ?? 'other'
  }
  const repStatus = allPassed
    ? 200
    : failedItems[0]?.httpStatus ?? passedItems[0]?.httpStatus ?? 0
  const avgMs =
    modelResults.length > 0
      ? Math.round(modelResults.reduce((acc, m) => acc + m.latencyMs, 0) / modelResults.length)
      : totalLatencyMs

  let summary = `${passedItems.length}/${modelResults.length} 通过 [${briefTokens.join(' · ')}] · 均耗时 ${avgMs}ms`
  if (!allPassed && aggCategory === 'rate_limit') {
    summary +=
      region === 'global'
        ? '（429 节点/账号配额限流，非 JSON 或权限错误；可切 eu 节点复测或核查正式付费升级/多项目轮询）'
        : '（429 节点/项目配额限流，非 JSON 或权限错误）'
  } else if (!allPassed && aggCategory === 'region_model' && region !== 'global' && region !== 'eu' && region !== 'us') {
    summary += '（Gemini 4 模型仅在 global / eu / us 多区域节点开放，请切换区域复测）'
  }

  return {
    model: primaryModelLabel,
    region,
    httpStatus: repStatus,
    latencyMs: avgMs,
    returnedText: passedItems.length > 0,
    passed: allPassed,
    category: aggCategory,
    summary,
    testedAt: Date.now(),
    modelResults
  }
}

/** 兼容入口：单模型测通（内部复用 runMultiModelVertexCallTest，严格对齐 New-API 协议） */
export async function runSingleVertexCallTest(opts: {
  filePath: string
  expectedProjectId: string
  expectedEmail: string
  region?: string
  model?: string
  fetcher: (input: string, init?: RequestInit) => Promise<Response>
}): Promise<VtSaCallTestRecord> {
  const model = opts.model?.trim() || VT_SA_DEFAULT_CALL_MODEL
  return runMultiModelVertexCallTest({
    filePath: opts.filePath,
    expectedProjectId: opts.expectedProjectId,
    expectedEmail: opts.expectedEmail,
    region: opts.region,
    models: [model],
    fetcher: opts.fetcher
  })
}
