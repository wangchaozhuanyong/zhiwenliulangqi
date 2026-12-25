// Phase 3 防关联防泄漏、专业独立真内核浏览器管理（C++ 指纹内核 / 正版 Chrome）与 CDP 自动化共享契约
import type { BrowserKernelMode } from './clouddock.contract'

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

export interface RunningBrowserWindowInfo {
  sessionId: string
  pid: number
  cdpPort: number
  engineName: string
  kernelMode: BrowserKernelMode
  launchedProxyMode: 'bridged' | 'direct'
  localProxyPort?: number
  launchedAt: number
  lastFocusedAt: number
}

export type ArrangeExternalWindowsMode = 'tile' | 'cascade'

export interface SplitDockState {
  active: boolean
  dockWidth: number
  rightBounds: { left: number; top: number; width: number; height: number } | null
}

export interface LaunchExternalBrowserPayload {
  sessionId: string
  urls?: string[]
  /** auto=遵循该账号 kernelMode（默认 C++ 指纹内核）；google_login=强制用正版签名 Chrome；external_kernel=强制用 C++ 指纹内核 */
  mode?: 'auto' | 'google_login' | 'external_kernel'
}

export interface LaunchExternalBrowserResult {
  ok: boolean
  pid?: number
  cdpPort?: number
  localProxyPort?: number
  profileDir?: string
  fingerprintSeedInt?: number
  engineName?: string
  kernelMode?: BrowserKernelMode
  autoSyncOnExit?: boolean
  /** 首次从旧 Electron 分区一次性迁入到真内核的 Cookie 数量（仅首次空库迁移） */
  pushedCookieCount?: number
  /** 是否直接复用了已打开的同账号真内核浏览器窗口 */
  reusedExisting?: boolean
  error?: string
  needKernelSetup?: boolean
}

export interface CloseExternalBrowserResult {
  ok: boolean
  closedCount: number
  error?: string
}

export interface OpenUrlInExternalPayload {
  sessionId: string
  url: string
  activate?: boolean
}

export interface OpenUrlInExternalResult {
  ok: boolean
  launched?: boolean
  error?: string
}

export interface ArrangeExternalWindowsResult {
  ok: boolean
  arrangedCount: number
  error?: string
}

export interface MigrateLegacyCookiesResult {
  ok: boolean
  sessionId: string
  migratedCount: number
  googleAuthCount: number
  error?: string
  hint?: string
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

export interface ToggleTranslateExternalPageResult {
  ok: boolean
  mode?: 'translated' | 'original'
  translatedCount?: number
  restoredCount?: number
  pageTitle?: string
  hostname?: string
  sessionId?: string
  error?: string
}

export const ANTI_LEAK_CHANNELS = {
  getSessionEnv: 'clouddock:anti-leak:get-session-env',
  inspectKernel: 'clouddock:anti-leak:inspect-kernel',
  launchExternal: 'clouddock:anti-leak:launch-external',
  listRunning: 'clouddock:anti-leak:list-running',
  syncFrontmost: 'clouddock:anti-leak:sync-frontmost',
  closeExternal: 'clouddock:anti-leak:close-external',
  closeAllExternal: 'clouddock:anti-leak:close-all-external',
  focusExternal: 'clouddock:anti-leak:focus-external',
  openUrlInExternal: 'clouddock:anti-leak:open-url-in-external',
  arrangeWindows: 'clouddock:anti-leak:arrange-windows',
  setSplitDock: 'clouddock:anti-leak:set-split-dock',
  getSplitDock: 'clouddock:anti-leak:get-split-dock',
  snapRightBrowser: 'clouddock:anti-leak:snap-right-browser',
  splitDockChanged: 'clouddock:anti-leak:split-dock-changed',
  migrateLegacyCookies: 'clouddock:anti-leak:migrate-legacy-cookies',
  syncExternalCookies: 'clouddock:anti-leak:sync-external-cookies',
  importRawCookies: 'clouddock:anti-leak:import-raw-cookies',
  toggleTranslatePage: 'clouddock:anti-leak:toggle-translate-page',
  cookiesSynced: 'clouddock:anti-leak:cookies-synced',
  runningChanged: 'clouddock:anti-leak:running-changed'
} as const
