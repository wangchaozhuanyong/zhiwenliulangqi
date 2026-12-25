// Vertex API Key 自动化：绑定服务账号调用权限判定 + 原 API Key 单次 global / gemini-4-carbon 测通
// 红线：
// 1. 保持现有 API Key 认证方式（x-goog-api-key 请求头），不改用服务账号 JSON / OAuth；
// 2. API Key 仅在主进程单次测试调用栈内短暂持有，绝不写入 URL query、状态、IPC、日志或数据库；
// 3. 只有返回 HTTP 200 且响应包含非空文本时才返回 passed = true。

import {
  VT_API_DEFAULT_TEST_MODEL,
  VT_API_DEFAULT_TEST_REGION,
  type VtApiCallErrorCategory,
  type VtApiCallTestRecord
} from '../../../shared/modules'
import { isValidProjectId, redactSensitiveText } from './redaction'

const VERTEX_REGION_RE = /^(?:global|[a-z]{2,12}-[a-z]{2,14}\d{1,2})$/
const VERTEX_MODEL_RE = /^[a-zA-Z0-9._-]{2,80}$/

/**
 * 核对从 Google Cloud IAM 页面读取到的角色列表是否明确包含 aiplatform.endpoints.predict 权限。
 * 明确包含该权限的标准项目级角色：
 * - roles/aiplatform.user（Vertex AI User / Vertex AI 用户 / Vertex AI 使用者）
 * - roles/aiplatform.admin（Vertex AI Administrator / Vertex AI 管理员 / Vertex AI 管理員）
 * - roles/owner（Owner / 所有者 / 擁有者）
 * - roles/editor（Editor / 编辑者 / 編輯者）
 * 明确排除 Vertex AI Viewer / Service Agent / Express 等不具备常规预测调用权限或易误判的角色名。
 */
export function hasVertexPredictRole(roles: readonly string[]): boolean {
  for (const raw of roles) {
    const clean = (raw || '').replace(/\s+/g, ' ').trim()
    if (!clean) continue

    if (/\broles\/(?:aiplatform\.(?:user|admin)|owner|editor)\b/i.test(clean)) {
      return true
    }

    const excludedVertexVariant =
      /\b(?:viewer|service\s*agent|express|colab|featurestore|model\s*monitoring|workbench|migrator)\b|查看者|檢視者|服务代理|服務代理/i.test(
        clean
      )
    if (
      !excludedVertexVariant &&
      /(?:^|[\s,(（])(?:vertex\s*ai|agent\s*platform|gemini\s*platform)\s*(?:user|用户|使用者|admin(?:istrator)?|管理员|管理員)(?:$|[\s,)）])/i.test(
        clean
      )
    ) {
      return true
    }

    if (/^(?:owner|editor|所有者|擁有者|编辑者|編輯者)(?:\s*\(.*\))?$/i.test(clean)) {
      return true
    }
  }
  return false
}

/**
 * 核对从 Google Cloud IAM 页面读取到的角色列表是否明确包含 serviceusage.services.use 权限
 * （New-API 发送 x-goog-user-project 头及主流中转平台验权必需）：
 * - roles/serviceusage.serviceUsageConsumer（Service Usage Consumer / Service Usage 使用者）
 * - roles/serviceusage.serviceUsageAdmin（Service Usage Admin / 管理员）
 * - roles/owner / roles/editor
 */
export function hasServiceUsageConsumerRole(roles: readonly string[]): boolean {
  for (const raw of roles) {
    const clean = (raw || '').replace(/\s+/g, ' ').trim()
    if (!clean) continue

    if (
      /\broles\/(?:serviceusage\.serviceUsage(?:Consumer|Admin)|owner|editor)\b/i.test(clean)
    ) {
      return true
    }

    const excludedVariant =
      /\b(?:viewer|api\s*keys|quota|service\s*agent)\b|查看者|檢視者|服务代理|服務代理/i.test(clean)
    if (
      !excludedVariant &&
      /(?:^|[\s,(（])(?:service\s*usage|服务使用情况|服務使用狀況)\s*(?:consumer|使用者|用户|用戶|消費者|admin(?:istrator)?|管理员|管理員)(?:$|[\s,)）])/i.test(
        clean
      )
    ) {
      return true
    }

    if (/^(?:owner|editor|所有者|擁有者|编辑者|編輯者)(?:\s*\(.*\))?$/i.test(clean)) {
      return true
    }
  }
  return false
}

/** 将 Vertex API Key 单测错误细分为明确类别，优先识别 403 aiplatform.endpoints.predict */
export function classifyVertexApiKeyError(
  httpStatus: number,
  rawMessage: string
): VtApiCallErrorCategory {
  const lower = (rawMessage || '').toLowerCase()

  if (
    httpStatus === 402 ||
    /billing|settlement|delinquent|payment|billing\s*account|未启用结算|结算/.test(lower)
  ) {
    return 'billing'
  }

  if (httpStatus === 403) {
    if (
      /aiplatform\.endpoints\.predict/i.test(rawMessage) ||
      (/permission_denied|permission\s*denied|does\s+not\s+have.*permission|forbidden/.test(
        lower
      ) &&
        !/service.*disabled|has not been used|api.*not enabled/.test(lower))
    ) {
      return 'permission_predict'
    }
    return 'permission'
  }

  if (
    httpStatus === 401 ||
    /unauthenticated|api\s*key.*invalid|api_key_invalid|forbidden/.test(lower)
  ) {
    return 'permission'
  }

  if (
    httpStatus === 404 ||
    /not_found|not\s*found|publisher\s*model|location|region|unsupported.*region/.test(lower)
  ) {
    return 'region_model'
  }

  if (httpStatus === 0) return 'network'
  return 'other'
}

/** 严格解析 Vertex generateContent 响应中的非思考正文文本 */
export function extractGeneratedTextFromVertexResponse(bodyText: string): {
  returnedText: boolean
  previewLength: number
} {
  try {
    const parsed = JSON.parse(bodyText) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: unknown; thought?: unknown }>
        }
      }>
    }
    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : []
    const chunks: string[] = []
    for (const cand of candidates) {
      const parts = Array.isArray(cand?.content?.parts) ? cand.content!.parts! : []
      for (const part of parts) {
        if (part?.thought === true) continue
        if (typeof part?.text === 'string' && part.text.trim().length > 0) {
          chunks.push(part.text.trim())
        }
      }
    }
    const combined = chunks.join(' ').trim()
    return { returnedText: combined.length > 0, previewLength: combined.length }
  } catch {
    return { returnedText: false, previewLength: 0 }
  }
}

function parseGoogleErrorDetail(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string; status?: string; code?: number }
    }
    if (parsed.error?.message) {
      return `${parsed.error.status ? `${parsed.error.status}: ` : ''}${parsed.error.message}`
    }
  } catch {
    // fallback to raw text
  }
  return bodyText
}

/**
 * 使用原 Vertex API Key（x-goog-api-key 认证）在 global 单测 gemini-4-carbon。
 * - 首选 Vertex AI Express / API Key 全局端点：https://aiplatform.googleapis.com/v1/publishers/google/models/{model}:generateContent
 * - 若首选端点返回 400 / 401 / 404（非 200 且非 403 权限拒绝），再尝试项目级 global 端点：
 *   https://aiplatform.googleapis.com/v1/projects/{projectId}/locations/global/publishers/google/models/{model}:generateContent
 * - 只有返回 HTTP 200 且解析到非空文本时，passed 才为 true。
 */
export async function runVertexApiKeyCarbonTest(opts: {
  apiKey: string
  projectId: string
  region?: string
  model?: string
  fetcher: (input: string, init?: RequestInit) => Promise<Response>
}): Promise<VtApiCallTestRecord> {
  const apiKey = (opts.apiKey || '').trim()
  const projectId = (opts.projectId || '').trim()
  const region = (opts.region?.trim() || VT_API_DEFAULT_TEST_REGION).toLowerCase()
  const model = opts.model?.trim() || VT_API_DEFAULT_TEST_MODEL
  const startedAt = Date.now()

  if (!apiKey || apiKey.length < 16) {
    return {
      model,
      region,
      httpStatus: 0,
      latencyMs: 0,
      returnedText: false,
      passed: false,
      category: 'permission',
      summary: '未能读取到原 API Key，无法发起单测',
      testedAt: Date.now()
    }
  }

  if (!isValidProjectId(projectId)) {
    return {
      model,
      region,
      httpStatus: 0,
      latencyMs: 0,
      returnedText: false,
      passed: false,
      category: 'other',
      summary: `目标项目 ID 非法：${redactSensitiveText(projectId)}`,
      testedAt: Date.now()
    }
  }

  if (!VERTEX_REGION_RE.test(region) || !VERTEX_MODEL_RE.test(model)) {
    return {
      model,
      region,
      httpStatus: 0,
      latencyMs: 0,
      returnedText: false,
      passed: false,
      category: 'region_model',
      summary: `区域或模型参数非法：${region}/${model}`,
      testedAt: Date.now()
    }
  }

  const host =
    region === 'global' ? 'aiplatform.googleapis.com' : `${region}-aiplatform.googleapis.com`
  const expressEndpoint = `https://${host}/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent`
  const projectEndpoint = `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`

  const endpoints = region === 'global' ? [expressEndpoint, projectEndpoint] : [projectEndpoint]
  const requestBody = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: 'Reply with OK only.' }] }],
    generationConfig: { maxOutputTokens: 256, temperature: 0 }
  })

  let lastResult: VtApiCallTestRecord | null = null

  for (let i = 0; i < endpoints.length; i += 1) {
    const endpoint = endpoints[i]
    const attemptStart = Date.now()
    try {
      const res = await opts.fetcher(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: requestBody
      })
      const latencyMs = Date.now() - attemptStart
      const bodyText = await res.text()

      if (res.status === 200) {
        const extracted = extractGeneratedTextFromVertexResponse(bodyText)
        const passed = extracted.returnedText
        return {
          model,
          region,
          httpStatus: 200,
          latencyMs,
          returnedText: extracted.returnedText,
          passed,
          category: passed ? 'ok' : 'other',
          summary: passed
            ? `HTTP 200 · ${latencyMs}ms · 已返回文本`
            : `HTTP 200 · ${latencyMs}ms · 响应成功但未返回文本内容`,
          testedAt: Date.now()
        }
      }

      const rawDetail = parseGoogleErrorDetail(bodyText)
      const safeDetail = redactSensitiveText(rawDetail).slice(0, 220)
      const category = classifyVertexApiKeyError(res.status, rawDetail)

      lastResult = {
        model,
        region,
        httpStatus: res.status,
        latencyMs,
        returnedText: false,
        passed: false,
        category,
        summary: `HTTP ${res.status} · ${safeDetail || res.statusText || '请求失败'}`,
        testedAt: Date.now()
      }

      // 403（如 aiplatform.endpoints.predict 权限拒绝）或 429/5xx 直接返回，不切换备用端点
      const shouldTryFallback =
        i + 1 < endpoints.length && (res.status === 400 || res.status === 401 || res.status === 404)
      if (!shouldTryFallback) {
        return lastResult
      }
    } catch (err) {
      const safeErr = redactSensitiveText(err instanceof Error ? err.message : String(err))
      lastResult = {
        model,
        region,
        httpStatus: 0,
        latencyMs: Date.now() - startedAt,
        returnedText: false,
        passed: false,
        category: 'network',
        summary: `调用 Vertex 失败：${safeErr.slice(0, 200)}`,
        testedAt: Date.now()
      }
      return lastResult
    }
  }

  return (
    lastResult ?? {
      model,
      region,
      httpStatus: 0,
      latencyMs: Date.now() - startedAt,
      returnedText: false,
      passed: false,
      category: 'other',
      summary: '未获取到有效的单测响应',
      testedAt: Date.now()
    }
  )
}
