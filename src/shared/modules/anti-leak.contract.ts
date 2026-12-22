// Phase 3 防关联防泄漏、正版 Chrome 隔离安全登录同步与外置指纹双引擎共享契约

export interface SessionEnvProfile {
  sessionId: string
  country: string
  locale: string
  acceptLanguage: string
  timezone: string
  webrtcBlocked: boolean
  geoSynced: boolean
  fingerprintSeed: string
  fingerprintSeedInt: number
}

export interface ExternalKernelCheckResult {
  exists: boolean
  executable: boolean
  checkedPath: string
  detectedPath: string | null
  hint: string
}

export interface LaunchExternalBrowserPayload {
  sessionId: string
  urls?: string[]
  /** auto=优先指纹内核兜底正版Chrome；google_login=优先正版签名Chrome过谷歌风控并在关闭时自动同步Cookie */
  mode?: 'auto' | 'google_login' | 'external_kernel'
}

export interface LaunchExternalBrowserResult {
  ok: boolean
  pid?: number
  localProxyPort?: number
  profileDir?: string
  fingerprintSeedInt?: number
  engineName?: string
  autoSyncOnExit?: boolean
  /** 启动或复用外置浏览器时从右侧工作台同步推送过去的 Cookie 数量 */
  pushedCookieCount?: number
  /** 是否直接复用了已打开的同账号外置浏览器窗口 */
  reusedExisting?: boolean
  error?: string
  needKernelSetup?: boolean
}

export interface SyncExternalCookiesResult {
  ok: boolean
  sessionId: string
  importedCount: number
  googleCookieCount: number
  skippedCount: number
  error?: string
  hint?: string
}

export interface ImportRawCookiesPayload {
  sessionId: string
  rawText: string
}

export interface ImportRawCookiesResult {
  ok: boolean
  sessionId: string
  importedCount: number
  failedCount: number
  error?: string
}

export const ANTI_LEAK_CHANNELS = {
  getSessionEnv: 'clouddock:anti-leak:get-session-env',
  inspectKernel: 'clouddock:anti-leak:inspect-kernel',
  launchExternal: 'clouddock:anti-leak:launch-external',
  syncExternalCookies: 'clouddock:anti-leak:sync-external-cookies',
  importRawCookies: 'clouddock:anti-leak:import-raw-cookies',
  cookiesSynced: 'clouddock:anti-leak:cookies-synced'
} as const
