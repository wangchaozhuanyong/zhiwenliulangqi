// 2FA（RFC 6238 TOTP）验证器共享契约（基于 MIT 开源 otpauth；密钥仅在主进程 safeStorage 加密存盘，绝不以明文下发常规列表）

export type TwoFaAlgorithm = 'SHA1' | 'SHA256' | 'SHA512'

export interface TwoFaRecord {
  id: string
  /** 服务/发行方（如 Google / GitHub / Cloudflare） */
  issuer: string
  /** 账号/标签（如邮箱或备注名） */
  label: string
  /** 补充备注 */
  note: string
  /** 验证码位数（6 或 8） */
  digits: 6 | 8
  /** 刷新周期（秒，默认 30） */
  period: number
  /** HMAC 摘要算法 */
  algorithm: TwoFaAlgorithm
  /** 是否置顶 */
  pinned: boolean
  /** 可选绑定的工作台会话 id（切换到该账号窗口时自动置顶高亮） */
  sessionId: string | null
  createdAt: number
  updatedAt: number
}

export interface TwoFaLiveItem extends TwoFaRecord {
  /** 当前周期动态验证码 */
  code: string
  /** 下一周期动态验证码（周期切换时零闪烁无缝衔接） */
  nextCode: string
  /** 当前周期截止时间（Epoch 毫秒） */
  windowEndMs: number
}

export interface PreviewTwoFaPayload {
  rawInput?: string
  secret?: string
  issuer?: string
  label?: string
  digits?: 6 | 8
  period?: number
  algorithm?: TwoFaAlgorithm
}

export interface PreviewTwoFaResult {
  ok: boolean
  error?: string
  issuer: string
  label: string
  secretNormalized: string
  digits: 6 | 8
  period: number
  algorithm: TwoFaAlgorithm
  code: string
  nextCode: string
  windowEndMs: number
}

export interface CreateTwoFaPayload {
  rawInput?: string
  secret?: string
  issuer?: string
  label?: string
  note?: string
  digits?: 6 | 8
  period?: number
  algorithm?: TwoFaAlgorithm
  sessionId?: string | null
  pinned?: boolean
}

export interface UpdateTwoFaPayload {
  id: string
  issuer?: string
  label?: string
  note?: string
  digits?: 6 | 8
  period?: number
  algorithm?: TwoFaAlgorithm
  sessionId?: string | null
  pinned?: boolean
  /** 仅修改密钥时传新密钥或 otpauth:// 链接；留空则保持原加密密钥不变 */
  secret?: string
}

export interface TwoFaActionResult {
  ok: boolean
  item?: TwoFaLiveItem
  items?: TwoFaLiveItem[]
  error?: string
}

export interface BatchImportTwoFaPayload {
  rawText: string
  defaultSessionId?: string | null
}

export interface BatchImportTwoFaResult {
  ok: boolean
  importedCount: number
  duplicateCount: number
  failedLines: string[]
  items: TwoFaLiveItem[]
  error?: string
}

export interface ExportTwoFaResult {
  ok: boolean
  canceled?: boolean
  filePath?: string
  count: number
  error?: string
}

export interface FillTwoFaResult {
  ok: boolean
  code?: string
  inserted?: boolean
  reason?: string
  error?: string
}

export interface RevealTwoFaSecretResult {
  ok: boolean
  secret?: string
  otpauthUri?: string
  error?: string
}

export const TWO_FA_CHANNELS = {
  list: 'clouddock:twofa:list',
  preview: 'clouddock:twofa:preview',
  create: 'clouddock:twofa:create',
  update: 'clouddock:twofa:update',
  delete: 'clouddock:twofa:delete',
  revealSecret: 'clouddock:twofa:reveal-secret',
  batchImport: 'clouddock:twofa:batch-import',
  exportUris: 'clouddock:twofa:export-uris',
  fillActive: 'clouddock:twofa:fill-active',
  fillCode: 'clouddock:twofa:fill-code',
  changed: 'clouddock:twofa:changed'
} as const
