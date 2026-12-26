// 模块 5：防关联防泄漏加固 + Electron Google 登录头修复 + 正版 Chrome 隔离安全登录 & Cookie 同步引擎
// 设计原则：
// 1. 内嵌浏览器通过 Chromium 原生网络 API（setWebRTCIPHandlingPolicy + setUserAgent/Accept-Language +
//    Sec-CH-UA Google Chrome 品牌头补齐），不注入破坏原型链的劣质 JS Hook；
// 2. 针对 Google accounts.google.com 严格拦截内嵌 WebView（"此浏览器或应用可能不安全"），
//    提供「正版签名 Chrome 隔离安全登录 + 自动解密同步 Cookie 回工作台」以及「JSON/Netscape Cookie 直接导入」，
//    登录环节走 100% 正版 Chrome + 该账号专属住宅代理桥，登录态回写至左侧对应隔离分区后免登直达 GCP / AI Studio。

import {
  app,
  BrowserWindow,
  ipcMain,
  net,
  screen,
  session,
  webContents,
  type CookiesSetDetails,
  type WebContents
} from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { copyFile, cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SESSION_ID_RE } from '../../../shared/sessions'
import {
  ANTI_LEAK_CHANNELS,
  getCountryInfo,
  type ArrangeExternalWindowsMode,
  type ArrangeExternalWindowsResult,
  type BrowserKernelMode,
  type CloseExternalBrowserResult,
  type ExternalKernelCheckResult,
  type ImportRawCookiesPayload,
  type ImportRawCookiesResult,
  type LaunchExternalBrowserPayload,
  type LaunchExternalBrowserResult,
  type MigrateLegacyCookiesResult,
  type OpenUrlInExternalPayload,
  type OpenUrlInExternalResult,
  type RunningBrowserWindowInfo,
  type SessionEnvProfile,
  type SplitDockState,
  type SyncExternalCookiesResult,
  type ToggleTranslateExternalPageResult
} from '../../../shared/modules'
import { partitionFor } from '../../browser/registry'
import {
  closeCdpTab,
  connectCdpPage,
  createCdpTab,
  listCdpPageTargets,
  minimizeCdpWindow,
  restoreAndFocusCdpWindow,
  setCdpWindowBounds,
  waitForCdpBrowserWsUrl,
  type CdpTargetInfo
} from '../cdp-adapter'
import { assertMainWindowSender } from '../ipc-guard'
import { toggleTranslateCdpBrowser } from '../context-menu/cdp-translator'
import type { TranslateHttpFetcher } from '../context-menu/translate-api'
import type { CloudDockStorage } from '../storage'
import type { ProxyBridgeService } from '../proxy-bridge'
import type { ProxyPoolModule } from '../proxy-pool'

const CHROME_VERSION = process.versions.chrome || '134.0.0.0'
const CHROME_MAJOR = Number(CHROME_VERSION.split('.')[0]) || 134
const CHROME_PLATFORM_HINT =
  process.platform === 'darwin'
    ? '"macOS"'
    : process.platform === 'win32'
      ? '"Windows"'
      : '"Linux"'

const PBKDF2_SALT = 'saltysalt'
const PBKDF2_ITERATIONS = 1003
const AES_KEY_LEN = 16
const V10_IV = Buffer.alloc(16, 0x20)
const WEBKIT_EPOCH_OFFSET_SEC = 11_644_473_600

const DEFAULT_GOOGLE_SEARCH_MARKER = '.clouddock-default-search-google-v1'
const LAST_TABS_FILE = '.clouddock-last-tabs.json'
const MAX_RESTORED_TABS = 20
const defaultSearchSetupInFlight = new Set<string>()

function sanitizeRestorableTabUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim()
  if (!/^https?:\/\//i.test(clean)) return null
  try {
    const parsed = new URL(clean)
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.toLowerCase()
    const isRejectedOrCloudSignup =
      (host === 'accounts.google.com' && path.includes('/signin/rejected')) ||
      host === 'accounts.cloud.google.com' ||
      clean.toLowerCase().includes('disallowed_useragent')
    if (isRejectedOrCloudSignup) {
      const cont = parsed.searchParams.get('continue') || parsed.searchParams.get('continueUrl')
      if (cont && /^https?:\/\//i.test(cont)) return cont.trim()
      return null
    }
    return clean
  } catch {
    return null
  }
}

function dedupeRestorableUrls(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of rawList) {
    const clean = sanitizeRestorableTabUrl(item)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= MAX_RESTORED_TABS) break
  }
  return out
}

function extractRestorableUrlsFromTargets(pages: CdpTargetInfo[]): string[] {
  // Chromium /json/list 默认按最近创建倒序返回，反转后即可保持浏览器标签栏从左到右的自然顺序
  const ordered = [...pages].reverse().map((p) => p.url)
  return dedupeRestorableUrls(ordered)
}

function readSavedProfileTabs(profileDir: string): { exists: boolean; urls: string[] } {
  const filePath = join(profileDir, LAST_TABS_FILE)
  if (!existsSync(filePath)) return { exists: false, urls: [] }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { urls?: unknown }
    if (!parsed || !Array.isArray(parsed.urls)) return { exists: false, urls: [] }
    return { exists: true, urls: dedupeRestorableUrls(parsed.urls) }
  } catch {
    return { exists: false, urls: [] }
  }
}

function writeSavedProfileTabs(profileDir: string, urls: string[]): void {
  try {
    mkdirSync(profileDir, { recursive: true })
    const filePath = join(profileDir, LAST_TABS_FILE)
    const tmpPath = `${filePath}.tmp.${process.pid}`
    writeFileSync(
      tmpPath,
      JSON.stringify({ version: 1, urls: dedupeRestorableUrls(urls), updatedAt: Date.now() }, null, 2),
      'utf8'
    )
    renameSync(tmpPath, filePath)
  } catch {
    // ignore disk write errors
  }
}

/**
 * 启动真内核前将 Default/Preferences 标记为正常退出且 restore_on_startup=5（新标签页），
 * 防止 Chromium 自身脏崩溃缓存把已手动删除的旧标签页反复复活；关闭前留着的真实标签页完全由 .clouddock-last-tabs.json 精确接管恢复。
 */
function ensureCleanChromiumStartupPrefs(profileDir: string): void {
  const prefsPath = join(profileDir, 'Default', 'Preferences')
  if (!existsSync(prefsPath)) return
  try {
    const parsed = JSON.parse(readFileSync(prefsPath, 'utf8')) as Record<string, unknown>
    let changed = false
    const prof =
      parsed.profile && typeof parsed.profile === 'object'
        ? (parsed.profile as Record<string, unknown>)
        : {}
    if (prof.exit_type !== 'Normal') {
      prof.exit_type = 'Normal'
      changed = true
    }
    if (prof.exited_cleanly !== true) {
      prof.exited_cleanly = true
      changed = true
    }
    parsed.profile = prof

    const sess =
      parsed.session && typeof parsed.session === 'object'
        ? (parsed.session as Record<string, unknown>)
        : {}
    if (sess.restore_on_startup !== 5) {
      sess.restore_on_startup = 5
      changed = true
    }
    parsed.session = sess

    if (changed) {
      const tmpPath = `${prefsPath}.cdtmp.${process.pid}`
      writeFileSync(tmpPath, JSON.stringify(parsed), 'utf8')
      renameSync(tmpPath, prefsPath)
    }
  } catch {
    // ignore invalid or locked Preferences
  }
}

/**
 * C++ 指纹内核（基于 ungoogled-chromium）出厂默认把搜索引擎设成 "No Search"（http://{searchTerms}）且不含 Google。
 * 首次启动某 Profile 时，通过一个静默后台 chrome://settings/searchEngines 标签调用 Chromium 原生
 * SearchEnginesBrowserProxyImpl 添加 Google 并设为默认（生成官方 HMAC 与 url_hash，重启永久生效）；
 * 若用户已手动改成其他引擎（非 No Search）则直接跳过不覆盖，完成后写入标记文件，后续启动 0ms 零开销。
 */
async function ensureDefaultGoogleSearchForFpProfile(
  cdpPort: number,
  profileDir: string
): Promise<boolean> {
  const markerPath = join(profileDir, DEFAULT_GOOGLE_SEARCH_MARKER)
  if (existsSync(markerPath) || defaultSearchSetupInFlight.has(profileDir)) {
    return false
  }
  defaultSearchSetupInFlight.add(profileDir)
  let tempTabId: string | null = null
  try {
    const wsUrl = await waitForCdpBrowserWsUrl(cdpPort, 8000)
    if (!wsUrl) return false

    // 确保主窗口至少已有 1 个普通标签页就绪后再开临时后台设置页，绝不成为唯一标签
    let readyPages = 0
    for (let i = 0; i < 20; i += 1) {
      const pages = await listCdpPageTargets(cdpPort, 1500)
      if (pages.length > 0) {
        readyPages = pages.length
        break
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    if (readyPages === 0) return false

    tempTabId = await createCdpTab(cdpPort, 'chrome://settings/searchEngines', {
      background: true
    })
    if (!tempTabId) return false

    const page = await connectCdpPage(cdpPort, tempTabId, 5000)
    if (!page) return false

    try {
      // 等待 chrome://settings/settings.js 模块可导入（最长 4.5s）
      let outcome: { ok?: boolean; skipped?: boolean; alreadyGoogle?: boolean } | null = null
      const deadline = Date.now() + 4500
      while (Date.now() < deadline) {
        const res = await page
          .executeJavaScript<{
            ready?: boolean
            ok?: boolean
            skipped?: boolean
            alreadyGoogle?: boolean
          }>(
            `(async () => {
              let mod;
              try {
                mod = await import('chrome://settings/settings.js');
              } catch {
                return { ready: false };
              }
              const ProxyImpl = mod && mod.SearchEnginesBrowserProxyImpl;
              if (!ProxyImpl || typeof ProxyImpl.getInstance !== 'function') {
                return { ready: false };
              }
              const proxy = ProxyImpl.getInstance();
              const before = await proxy.getSearchEnginesList();
              if (!before || !Array.isArray(before.defaults)) {
                return { ready: false };
              }
              const curDefault = before.defaults.find((d) => d && d.default);
              const isNoSearch =
                !curDefault ||
                curDefault.keyword === 'nosearch' ||
                curDefault.name === 'No Search' ||
                curDefault.url === 'http://%s';
              if (!isNoSearch) {
                return {
                  ready: true,
                  ok: true,
                  skipped: true,
                  alreadyGoogle: String(curDefault.url || '').includes('google.com/search')
                };
              }

              const collectAll = (list) => [
                ...(list.defaults || []),
                ...(list.actives || []),
                ...(list.others || [])
              ];
              let google = collectAll(before).find((d) =>
                String(d?.url || '').includes('google.com/search')
              );

              if (!google) {
                // Chromium 148 使用 0 作为新建搜索引擎占位 ID，旧版兼容 -1
                proxy.searchEngineEditStarted(0);
                const valid0 = await proxy
                  .validateSearchEngineInput('searchEngine', 'Google')
                  .catch(() => false);
                if (!valid0) {
                  proxy.searchEngineEditCancelled();
                  proxy.searchEngineEditStarted(-1);
                }
                const sugUrl = 'https://www.google.com/complete/search?client=chrome&q=%s';
                const sugOk = await proxy
                  .validateSearchEngineInput('suggestionsUrl', sugUrl)
                  .catch(() => false);
                proxy.searchEngineEditCompleted(
                  'Google',
                  'google.com',
                  'https://www.google.com/search?q=%s',
                  sugOk ? sugUrl : ''
                );
                await new Promise((r) => setTimeout(r, 220));
                const afterAdd = await proxy.getSearchEnginesList();
                google = collectAll(afterAdd).find((d) =>
                  String(d?.url || '').includes('google.com/search')
                );
              }

              if (!google) {
                return { ready: true, ok: false };
              }
              const targetId = typeof google.id === 'number' ? google.id : google.modelIndex;
              proxy.setDefaultSearchEngine(targetId, 0, null);
              await new Promise((r) => setTimeout(r, 220));
              const afterSet = await proxy.getSearchEnginesList();
              const confirmed = (afterSet.defaults || []).some(
                (d) => d && d.default && String(d.url || '').includes('google.com/search')
              );
              return { ready: true, ok: confirmed };
            })()`
          )
          .catch(() => null)

        if (res?.ready) {
          outcome = res
          break
        }
        await new Promise((r) => setTimeout(r, 200))
      }

      if (outcome?.ok) {
        try {
          writeFileSync(markerPath, String(Date.now()), 'utf8')
        } catch {
          // ignore marker write failure
        }
        return true
      }
      return false
    } finally {
      page.close()
    }
  } catch {
    return false
  } finally {
    if (tempTabId) {
      const remaining = await listCdpPageTargets(cdpPort, 1200).catch(() => [])
      if (remaining.length > 1) {
        await closeCdpTab(cdpPort, tempTabId).catch(() => false)
      }
    }
    defaultSearchSetupInFlight.delete(profileDir)
  }
}

/** 将十六进制 fingerprintSeed 稳定映射为 32 位无符号正整数（供 fingerprint-chromium --fingerprint= 使用） */
export function seedToUint32(seed: string): number {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) || 100001
}

function isExecutableFile(filePath: string): boolean {
  if (!filePath || !existsSync(filePath)) return false
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function detectGenuineChromePaths(): string[] {
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      join(app.getPath('home'), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ]
  }
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      join(app.getPath('home'), 'AppData\\Local\\Google\\Chrome\\Application\\chrome.exe')
    ]
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']
}

function detectCandidateKernelPaths(): string[] {
  if (process.platform === 'darwin') {
    return [
      '/Applications/FingerprintChromium.app/Contents/MacOS/Chromium',
      '/Applications/Ungoogled Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      join(app.getPath('home'), 'Applications/FingerprintChromium.app/Contents/MacOS/Chromium'),
      join(app.getPath('home'), 'Applications/Chromium.app/Contents/MacOS/Chromium'),
      ...detectGenuineChromePaths()
    ]
  }
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\FingerprintChromium\\chrome.exe',
      'C:\\Program Files\\Chromium\\Application\\chrome.exe',
      join(app.getPath('home'), 'AppData\\Local\\Chromium\\Application\\chrome.exe'),
      ...detectGenuineChromePaths()
    ]
  }
  return [
    '/usr/local/bin/fingerprint-chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    ...detectGenuineChromePaths()
  ]
}

function isFingerprintChromiumBinary(binaryPath: string): boolean {
  const lower = binaryPath.toLowerCase()
  return lower.includes('fingerprint') || lower.includes('ungoogled')
}

function queryMacKeychainPassword(account: string, service: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    execFile(
      'security',
      ['find-generic-password', '-w', '-a', account, '-s', service],
      { timeout: 25_000, encoding: 'buffer' },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null)
          return
        }
        let buf = Buffer.from(stdout)
        while (buf.length > 0 && (buf[buf.length - 1] === 0x0a || buf[buf.length - 1] === 0x0d)) {
          buf = buf.subarray(0, -1)
        }
        resolve(buf.length > 0 ? buf : null)
      }
    )
  })
}

function decryptMacCookieBytes(encrypted: Buffer, hostKey: string, keys: Buffer[]): string | null {
  if (encrypted.length < 19) return null
  const prefix = encrypted.subarray(0, 3).toString('ascii')
  if (prefix !== 'v10' && prefix !== 'v11') return null
  const cipherBody = encrypted.subarray(3)
  const expectedHash = createHash('sha256').update(hostKey, 'utf8').digest()

  for (const key of keys) {
    try {
      const decipher = createDecipheriv('aes-128-cbc', key, V10_IV)
      const plain = Buffer.concat([decipher.update(cipherBody), decipher.final()])
      // Chrome 130+ (meta.version=24) 明文前缀为 32 字节 SHA-256(host_key)
      if (plain.length >= 32 && plain.subarray(0, 32).equals(expectedHash)) {
        return plain.subarray(32).toString('utf8')
      }
      // 兼容旧版无 32B 哈希头的纯 UTF-8 密文
      const text = plain.toString('utf8')
      let hasCtrl = false
      for (let i = 0; i < text.length; i += 1) {
        const c = text.charCodeAt(i)
        if (c <= 0x08 || (c >= 0x0e && c <= 0x1f)) {
          hasCtrl = true
          break
        }
      }
      if (!hasCtrl) {
        return text
      }
    } catch {
      // try next key
    }
  }
  return null
}

const GOOGLE_AUTH_COOKIE_NAMES = new Set([
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  'OSID',
  '__Secure-OSID',
  'LSID',
  '__Host-1PLSID',
  '__Host-3PLSID'
])

interface NormalizedTransferCookie {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  sameSite: CookiesSetDetails['sameSite']
  expirationDate?: number
}

interface CdpRawCookie {
  name?: string
  value?: string
  domain?: string
  path?: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  session?: boolean
  sameSite?: string
  partitionKey?: unknown
}

interface ActiveExternalInstance {
  sessionId: string
  mode: 'google_login' | 'external_kernel'
  kernelMode: BrowserKernelMode
  engineName: string
  binaryPath: string
  profileDir: string
  cdpPort: number
  launchedProxyMode: 'bridged' | 'direct'
  launchedProxyPort?: number
  launchedAt: number
  lastFocusedAt: number
  child: ChildProcess
  pollTimer: ReturnType<typeof setInterval> | null
  lastSnapshot: NormalizedTransferCookie[]
  lastSnapshotAt: number
  hasSeenPageTarget: boolean
  emptyPagePolls: number
  closingAfterWindowClose: boolean
  syncDispatched: boolean
  initialExpectedUrls: string[]
  lastSavedTabsKey: string | null
}

let pendingMacActivationTimer: ReturnType<typeof setTimeout> | null = null
let macActivationGen = 0

function cancelPendingMacActivation(): void {
  macActivationGen += 1
  if (pendingMacActivationTimer) {
    clearTimeout(pendingMacActivationTimer)
    pendingMacActivationTimer = null
  }
}

/**
 * macOS 合并单次窗口显隐与置顶（替代原先连发多次 osascript 的延迟抢焦）：
 * 1. 单次 JXA 调用同时完成「取消隐藏并置顶目标 PID + 隐藏其余后台窗口 PID」，减少 WindowServer 抖动；
 * 2. 新操作或用户点回主窗口时会立刻取消未执行的延迟激活，避免延迟抢焦吞掉鼠标点击。
 */
function activateAndHideProcessWindowsOnMac(
  targetPid: number | undefined,
  hidePids: number[] = [],
  opts?: { delayMs?: number }
): Promise<void> {
  if (process.platform !== 'darwin') return Promise.resolve()
  const safeTarget =
    typeof targetPid === 'number' && Number.isInteger(targetPid) && targetPid > 0 ? targetPid : 0
  const safeHide = [
    ...new Set(
      hidePids.filter((p) => Number.isInteger(p) && p > 0 && p !== safeTarget)
    )
  ]
  if (safeTarget === 0 && safeHide.length === 0) return Promise.resolve()

  cancelPendingMacActivation()

  const parts: string[] = ['ObjC.import("AppKit");']
  if (safeTarget > 0) {
    parts.push(
      `const t = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${safeTarget}); if (t) { if (t.isHidden) t.unhide(); if (!t.isActive) t.activateWithOptions(3); }`
    )
  }
  if (safeHide.length > 0) {
    parts.push(
      `for (const pid of [${safeHide.join(',')}]) { const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid); if (a && !a.isHidden) a.hide(); }`
    )
  }
  const script = parts.join(' ')

  const runOnce = (): Promise<void> =>
    new Promise((resolve) => {
      try {
        execFile('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2500 }, () => resolve())
      } catch {
        resolve()
      }
    })

  const delayMs = opts?.delayMs ?? 0
  if (delayMs > 0) {
    return new Promise((resolve) => {
      pendingMacActivationTimer = setTimeout(() => {
        pendingMacActivationTimer = null
        void runOnce().finally(resolve)
      }, delayMs)
    })
  }
  return runOnce()
}

/** macOS 单次按 PID 置顶窗口（单次执行、可被后续点击取消，绝不延迟连发抢焦） */
function activateProcessWindowOnMac(pid: number | undefined, immediate = false): void {
  void activateAndHideProcessWindowsOnMac(pid, [], { delayMs: immediate ? 0 : 420 })
}

/** macOS 单次批量置顶多个平铺/层叠窗口（避免为每个窗口单独派生 osascript） */
function activateMultipleProcessWindowsOnMac(pids: number[]): Promise<void> {
  if (process.platform !== 'darwin') return Promise.resolve()
  const safePids = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))]
  if (safePids.length === 0) return Promise.resolve()
  cancelPendingMacActivation()
  const script = `ObjC.import("AppKit"); for (const pid of [${safePids.join(',')}]) { const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid); if (a) { if (a.isHidden) a.unhide(); a.activateWithOptions(3); } }`
  return new Promise((resolve) => {
    try {
      execFile('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2500 }, () => resolve())
    } catch {
      resolve()
    }
  })
}

/** macOS 批量恢复全部隐藏的托管浏览器进程（用于退出分屏或一键宫格平铺/层叠） */
function unhideProcessWindowsOnMac(pids: number[]): Promise<void> {
  if (process.platform !== 'darwin') return Promise.resolve()
  const safePids = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))]
  if (safePids.length === 0) return Promise.resolve()
  const script = `ObjC.import("AppKit"); for (const pid of [${safePids.join(',')}]) { const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid); if (a && a.isHidden) a.unhide(); }`
  return new Promise((resolve) => {
    try {
      execFile('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2500 }, () => resolve())
    } catch {
      resolve()
    }
  })
}

/**
 * macOS 零权限读取屏幕 Z-order 窗口列表，找出当前最靠前可见的托管浏览器 PID。
 * 当用户同时打开多个浏览器并直接用鼠标点击右侧某窗口后，再回到左侧主程序点 2FA/地址/翻译时，
 * 立即识别出用户刚才实际操作的那个浏览器，杜绝填错窗口。
 */
function detectFrontmostManagedPidOnMac(managedPids: Set<number>): Promise<number | null> {
  if (process.platform !== 'darwin' || managedPids.size === 0) return Promise.resolve(null)
  const script = `
    ObjC.import("CoreGraphics");
    ObjC.import("Foundation");
    const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID);
    const arr = ObjC.deepUnwrap(ObjC.castRefToObject(ref));
    const pids = [];
    if (Array.isArray(arr)) {
      for (const w of arr) {
        if (w && w.kCGWindowLayer === 0 && w.kCGWindowBounds && w.kCGWindowBounds.Width >= 200 && w.kCGWindowBounds.Height >= 150) {
          const p = Number(w.kCGWindowOwnerPID);
          if (Number.isInteger(p) && p > 0) pids.push(p);
        }
      }
    }
    JSON.stringify(pids);
  `
  return new Promise((resolve) => {
    try {
      execFile('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 1800 }, (err, stdout) => {
        if (err || !stdout) {
          resolve(null)
          return
        }
        try {
          const orderedPids = JSON.parse(stdout.trim()) as unknown
          if (!Array.isArray(orderedPids)) {
            resolve(null)
            return
          }
          for (const rawPid of orderedPids) {
            const pid = Number(rawPid)
            if (managedPids.has(pid)) {
              resolve(pid)
              return
            }
          }
          resolve(null)
        } catch {
          resolve(null)
        }
      })
    } catch {
      resolve(null)
    }
  })
}

function isGoogleDomain(host: string): boolean {
  const h = host.toLowerCase()
  return (
    h.includes('google.com') ||
    h.includes('googleapis.com') ||
    h.includes('googleusercontent.com')
  )
}

function countGoogleAuthCookies(list: NormalizedTransferCookie[]): number {
  let count = 0
  for (const c of list) {
    if (isGoogleDomain(c.domain) && GOOGLE_AUTH_COOKIE_NAMES.has(c.name) && c.value.length > 0) {
      count += 1
    }
  }
  return count
}

function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('无法分配本地空闲端口'))
      })
    })
  })
}

function normalizeCdpCookies(rawList: CdpRawCookie[]): NormalizedTransferCookie[] {
  const nowSec = Math.floor(Date.now() / 1000)
  const out: NormalizedTransferCookie[] = []
  for (const c of rawList) {
    if (!c || !c.name || !c.domain) continue
    // 跳过 CHIPS 第三方分区 Cookie（partitionKey 非空），防止同名第三方分区记录覆盖顶层 Google 登录凭证
    if (c.partitionKey) continue
    const isSession = Boolean(c.session) || typeof c.expires !== 'number' || c.expires <= 0
    let expirationDate: number | undefined
    if (!isSession && typeof c.expires === 'number' && Number.isFinite(c.expires)) {
      if (c.expires <= nowSec) continue
      expirationDate = Math.floor(c.expires)
    }
    const sameSite = mapChromeSameSite(c.sameSite)
    const isHostPrefix = c.name.startsWith('__Host-')
    const isSecurePrefix = c.name.startsWith('__Secure-')
    const secure =
      isHostPrefix || isSecurePrefix || sameSite === 'no_restriction' ? true : Boolean(c.secure)
    out.push({
      name: c.name,
      value: typeof c.value === 'string' ? c.value : String(c.value ?? ''),
      domain: c.domain,
      path: isHostPrefix ? '/' : c.path || '/',
      secure,
      httpOnly: Boolean(c.httpOnly),
      sameSite,
      expirationDate
    })
  }
  return out
}

interface CdpCookieParam {
  name: string
  value: string
  url?: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
  expires?: number
}

function mapElectronSameSiteToCdp(
  sameSite: Electron.Cookie['sameSite']
): 'Strict' | 'Lax' | 'None' | undefined {
  if (sameSite === 'no_restriction') return 'None'
  if (sameSite === 'lax') return 'Lax'
  if (sameSite === 'strict') return 'Strict'
  return undefined
}

function convertElectronCookiesToCdp(
  rawList: Electron.Cookie[],
  opts?: { skipGoogleDomains?: boolean }
): CdpCookieParam[] {
  const nowSec = Math.floor(Date.now() / 1000)
  const out: CdpCookieParam[] = []
  for (const c of rawList) {
    if (!c || !c.name || !c.domain) continue
    if (opts?.skipGoogleDomains && isGoogleDomain(c.domain)) continue
    const isSession = Boolean(c.session) || typeof c.expirationDate !== 'number'
    let expires: number | undefined
    if (!isSession && typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate)) {
      if (c.expirationDate <= nowSec) continue
      expires = c.expirationDate
    }
    const cleanHost = c.domain.replace(/^\.+/, '')
    if (!cleanHost) continue
    const isHostPrefix = c.name.startsWith('__Host-')
    const isSecurePrefix = c.name.startsWith('__Secure-')
    const sameSite = mapElectronSameSiteToCdp(c.sameSite)
    const secure =
      isHostPrefix || isSecurePrefix || sameSite === 'None' ? true : Boolean(c.secure)
    const cookiePath = isHostPrefix ? '/' : c.path || '/'
    const isHostOnly = Boolean(c.hostOnly) || isHostPrefix || !c.domain.startsWith('.')
    const scheme = secure ? 'https' : 'http'
    const param: CdpCookieParam = {
      name: c.name,
      value: typeof c.value === 'string' ? c.value : String(c.value ?? ''),
      url: `${scheme}://${cleanHost}${cookiePath.startsWith('/') ? cookiePath : `/${cookiePath}`}`,
      path: cookiePath,
      secure,
      httpOnly: Boolean(c.httpOnly)
    }
    // hostOnly 或 __Host- Cookie 严禁带 domain 字段，否则 Chromium 会转为子域 Cookie 或直接拒绝
    if (!isHostOnly) {
      param.domain = c.domain
    }
    if (sameSite) param.sameSite = sameSite
    if (expires !== undefined) param.expires = expires
    out.push(param)
  }
  return out
}

async function waitForBrowserCdpWsUrl(port: number, maxWaitMs = 5000): Promise<string | null> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 800)
      try {
        const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
          signal: controller.signal
        })
        if (resp.ok) {
          const info = (await resp.json()) as { webSocketDebuggerUrl?: string }
          if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // 浏览器进程尚未就绪，短暂轮询
    }
    await new Promise((r) => setTimeout(r, 90))
  }
  return null
}

/**
 * 浏览器级 CDP 会话（仅连 /devtools/browser/<id>，绝不附加页面 Target / V8 Runtime，
 * 对 Google / Azure / 风控系统 100% 隐形）：支持 Storage.getCookies / Storage.setCookies /
 * Target.getTargets / Target.createTarget / Target.activateTarget / Target.closeTarget。
 */
async function withBrowserCdp<T>(
  port: number,
  fn: (send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>,
  timeoutMs = 8000
): Promise<T | null> {
  const wsUrl = await waitForBrowserCdpWsUrl(port, Math.min(timeoutMs, 5000))
  if (!wsUrl) return null
  return await new Promise<T | null>((resolve) => {
    let settled = false
    let nextId = 1
    const pending = new Map<
      number,
      { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
    >()
    const ws = new WebSocket(wsUrl)
    const done = (val: T | null): void => {
      if (settled) return
      settled = true
      clearTimeout(overallTimer)
      for (const p of pending.values()) {
        p.reject(new Error('CDP socket closed'))
      }
      pending.clear()
      try {
        ws.close()
      } catch {
        // ignore
      }
      resolve(val)
    }
    const overallTimer = setTimeout(() => done(null), timeoutMs)
    const send = (
      method: string,
      params: Record<string, unknown> = {}
    ): Promise<Record<string, unknown>> =>
      new Promise((res, rej) => {
        if (settled || ws.readyState !== WebSocket.OPEN) {
          rej(new Error('CDP socket not open'))
          return
        }
        const id = nextId++
        pending.set(id, { resolve: res, reject: rej })
        try {
          ws.send(JSON.stringify({ id, method, params }))
        } catch (err) {
          pending.delete(id)
          rej(err instanceof Error ? err : new Error(String(err)))
        }
      })

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number
          result?: Record<string, unknown>
          error?: { message?: string }
        }
        if (typeof msg.id === 'number') {
          const slot = pending.get(msg.id)
          if (slot) {
            pending.delete(msg.id)
            if (msg.error) slot.reject(new Error(msg.error.message || 'CDP error'))
            else slot.resolve(msg.result ?? {})
          }
        }
      } catch {
        // ignore malformed frames
      }
    })
    ws.addEventListener('open', () => {
      void fn(send)
        .then((res) => done(res))
        .catch(() => done(null))
    })
    ws.addEventListener('error', () => done(null))
    ws.addEventListener('close', () => done(null))
  })
}

/**
 * 将右侧工作台分区内的登录 Cookie 经浏览器级 CDP Storage.setCookies 静默写入外置浏览器，
 * 并按需打开目标网址、关闭占位空白页。若外置浏览器已有 Google 登录态而右侧尚未登录 Google，
 * 自动跳过 Google 域覆盖，避免反向冲掉外置已有登录态。
 */
/**
 * 通过浏览器级 CDP 将右侧工作台的非 Google Cookie 同步推送到外置浏览器，并在写入后打开目标 URL。
 * 安全红线：严禁将右侧 Electron 活跃的 Google 登录 Cookie（SID / 1PSIDTS / SIDCC / OSID）克隆进
 * 不同大版本的正版 Chrome / C++ 指纹内核——Google 2025+ DBSC 与 SIDTS/SIDCC 防重放风控一旦检测到
 * 两个不同版本内核并发重放同一份 SID，会立刻在服务端吊销该 Session，导致右侧原已登录账号一起掉线！
 * 因此此处强制 `skipGoogleDomains: true`，仅同步微软云 Azure 等非 Google 站点登录态。
 */
async function pushCookiesAndOpenUrlsViaBrowserCdp(opts: {
  port: number
  workbenchCookies: Electron.Cookie[]
  urlsToOpen: string[]
  closeInitialBlank: boolean
  includeGoogleDomains?: boolean
}): Promise<{ pushedCount: number; openedUrls: number } | null> {
  const { port, workbenchCookies, urlsToOpen, closeInitialBlank, includeGoogleDomains } = opts
  return await withBrowserCdp(
    port,
    async (send) => {
      // 仅在「首次从已退役的旧 Electron 分区一次性迁入全新空真内核目录」时允许迁入 Google 域 Cookie
      const params = convertElectronCookiesToCdp(workbenchCookies, {
        skipGoogleDomains: !includeGoogleDomains
      })
      let pushedCount = 0
      const CHUNK_SIZE = 50
      for (let i = 0; i < params.length; i += CHUNK_SIZE) {
        const chunk = params.slice(i, i + CHUNK_SIZE)
        try {
          await send('Storage.setCookies', { cookies: chunk })
          pushedCount += chunk.length
        } catch {
          for (const one of chunk) {
            try {
              await send('Storage.setCookies', { cookies: [one] })
              pushedCount += 1
            } catch {
              // 跳过单条无法写入的特殊 Cookie
            }
          }
        }
      }

      // 3. 记录打开前的空白占位标签，写入完 Cookie 后再打开目标页面并清理占位页
      let blankTargetIds: string[] = []
      if (closeInitialBlank && urlsToOpen.length > 0) {
        try {
          const tRes = await send('Target.getTargets', {})
          const infos = Array.isArray(tRes.targetInfos)
            ? (tRes.targetInfos as Array<{ targetId?: string; type?: string; url?: string }>)
            : []
          blankTargetIds = infos
            .filter(
              (t) =>
                t.type === 'page' &&
                typeof t.targetId === 'string' &&
                (!t.url || t.url === 'about:blank' || t.url.startsWith('chrome://newtab'))
            )
            .map((t) => t.targetId!)
        } catch {
          blankTargetIds = []
        }
      }

      let openedUrls = 0
      let firstCreatedTargetId: string | null = null
      for (const u of urlsToOpen) {
        try {
          const created = await send('Target.createTarget', { url: u })
          if (typeof created.targetId === 'string' && !firstCreatedTargetId) {
            firstCreatedTargetId = created.targetId
          }
          openedUrls += 1
        } catch {
          // 忽略单个打开失败
        }
      }

      if (firstCreatedTargetId) {
        await send('Target.activateTarget', { targetId: firstCreatedTargetId }).catch(() => undefined)
      }
      if (closeInitialBlank && openedUrls > 0) {
        for (const bid of blankTargetIds) {
          await send('Target.closeTarget', { targetId: bid }).catch(() => undefined)
        }
      }

      return { pushedCount, openedUrls }
    },
    10_000
  )
}

/**
 * 仅连接浏览器级 CDP 端口（ver.webSocketDebuggerUrl）调用 Storage.getCookies：
 * - 绝不附加任何页面 Target 或 V8 Runtime 域（对 Google 网页 100% 隐形）；
 * - 直接从 Chromium CookieMonster 拿到完整明文 Cookie（含 HttpOnly / __Secure / __Host），
 *   彻底绕过 macOS 钥匙串弹窗与 Windows Chrome v20 App-Bound 加密难题。
 */
async function fetchCookiesViaBrowserCdp(
  port: number,
  timeoutMs = 3500
): Promise<NormalizedTransferCookie[] | null> {
  try {
    const controller = new AbortController()
    const fetchTimer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 2000))
    let wsUrl = ''
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: controller.signal
      })
      if (!resp.ok) return null
      const info = (await resp.json()) as { webSocketDebuggerUrl?: string }
      wsUrl = info.webSocketDebuggerUrl || ''
    } finally {
      clearTimeout(fetchTimer)
    }
    if (!wsUrl) return null

    return await new Promise<NormalizedTransferCookie[] | null>((resolve) => {
      let settled = false
      const ws = new WebSocket(wsUrl)
      const done = (result: NormalizedTransferCookie[] | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          ws.close()
        } catch {
          // ignore
        }
        resolve(result)
      }
      const timer = setTimeout(() => done(null), timeoutMs)

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Storage.getCookies', params: {} }))
        } catch {
          done(null)
        }
      })
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number
            result?: { cookies?: CdpRawCookie[] }
          }
          if (msg.id === 1) {
            const raw = Array.isArray(msg.result?.cookies) ? msg.result.cookies : []
            done(normalizeCdpCookies(raw))
          }
        } catch {
          done(null)
        }
      })
      ws.addEventListener('error', () => done(null))
      ws.addEventListener('close', () => done(null))
    })
  } catch {
    return null
  }
}

/** 通过浏览器级 CDP 发送 Browser.close 优雅退出无窗口空壳进程（等同 ⌘Q，完整落盘不损坏 Profile） */
async function closeExternalBrowserViaCdp(port: number, timeoutMs = 2500): Promise<boolean> {
  const res = await withBrowserCdp(
    port,
    async (send) => {
      await send('Browser.close', {})
      return true
    },
    timeoutMs
  )
  return Boolean(res)
}

async function copyLightweightProfileForDecrypt(
  srcProfileDir: string,
  dstProfileDir: string
): Promise<void> {
  mkdirSync(join(dstProfileDir, 'Default', 'Network'), { recursive: true })
  const rootFiles = ['Local State', 'First Run']
  for (const name of rootFiles) {
    const src = join(srcProfileDir, name)
    if (existsSync(src)) {
      await copyFile(src, join(dstProfileDir, name)).catch(() => undefined)
    }
  }
  const defaultRelFiles = [
    'Cookies',
    'Cookies-wal',
    'Cookies-shm',
    'Cookies-journal',
    'Preferences',
    'Secure Preferences',
    join('Network', 'Cookies'),
    join('Network', 'Cookies-wal'),
    join('Network', 'Cookies-shm'),
    join('Network', 'Cookies-journal')
  ]
  for (const rel of defaultRelFiles) {
    const src = join(srcProfileDir, 'Default', rel)
    if (existsSync(src)) {
      await copyFile(src, join(dstProfileDir, 'Default', rel)).catch(() => undefined)
    }
  }
}

function readProfileEngineMeta(profileDir: string): { binaryPath?: string; engineName?: string } | null {
  const metaPath = join(profileDir, '.clouddock-engine.json')
  if (!existsSync(metaPath)) return null
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8')) as {
      binaryPath?: string
      engineName?: string
    }
  } catch {
    return null
  }
}

function writeProfileEngineMeta(
  profileDir: string,
  meta: { binaryPath: string; engineName: string; mode: string }
): void {
  try {
    writeFileSync(
      join(profileDir, '.clouddock-engine.json'),
      JSON.stringify({ ...meta, updatedAt: Date.now() }, null, 2),
      'utf8'
    )
  } catch {
    // ignore non-critical metadata write failure
  }
}

function buildCookieUrl(hostKey: string, path: string): string {
  const cleanHost = hostKey.replace(/^\.+/, '')
  const cleanPath = path.startsWith('/') ? path : `/${path || ''}`
  return `https://${cleanHost}${cleanPath}`
}

function mapChromeSameSite(val: unknown): CookiesSetDetails['sameSite'] {
  if (typeof val === 'bigint') {
    val = Number(val)
  }
  if (typeof val === 'number') {
    if (val === 0) return 'no_restriction'
    if (val === 1) return 'lax'
    if (val === 2) return 'strict'
    return 'unspecified'
  }
  const s = String(val || '').toLowerCase()
  if (s === 'no_restriction' || s === 'none') return 'no_restriction'
  if (s === 'lax') return 'lax'
  if (s === 'strict') return 'strict'
  return 'unspecified'
}

export interface HeadlessKernelLaunchPlan {
  ok: true
  binaryPath: string
  args: string[]
  cdpPort: number
  profileDir: string
  kernelMode: BrowserKernelMode
  engineName: string
}

export interface AntiLeakModule {
  attachGlobalWebContentsHook(): () => void
  getSessionEnv(sessionId: string): SessionEnvProfile
  applyForSession(sessionId: string): void
  applyAllLiveSessions(sessionIds: string[]): void
  inspectKernel(customPath?: string): ExternalKernelCheckResult
  launchExternal(payload: LaunchExternalBrowserPayload): Promise<LaunchExternalBrowserResult>
  listRunning(): RunningBrowserWindowInfo[]
  syncFrontmostExternal(): Promise<RunningBrowserWindowInfo[]>
  getRunningInstance(sessionId?: string): RunningBrowserWindowInfo | null
  closeExternal(sessionId: string): Promise<CloseExternalBrowserResult>
  closeAllExternal(): Promise<CloseExternalBrowserResult>
  focusExternal(sessionId: string): Promise<boolean>
  openUrlInExternal(payload: OpenUrlInExternalPayload): Promise<OpenUrlInExternalResult>
  arrangeWindows(mode: ArrangeExternalWindowsMode): Promise<ArrangeExternalWindowsResult>
  setSplitDock(enabled: boolean, preferredSessionId?: string, persist?: boolean): Promise<SplitDockState>
  getSplitDock(): SplitDockState
  shouldStartInSplitDock(): boolean
  syncInitialSplitDockWindow(win: BrowserWindow): void
  snapRightBrowser(sessionId?: string): Promise<boolean>
  migrateLegacyCookies(sessionId: string): Promise<MigrateLegacyCookiesResult>
  resolveHeadlessLaunchPlan(sessionId: string): Promise<HeadlessKernelLaunchPlan | { ok: false; error: string }>
  waitForSessionProfileIdle(sessionId: string): Promise<void>
  registerHeadlessProfileHolder(sessionId: string, release: () => Promise<void>): () => void
  cloneProfiles(srcId: string, dstId: string): Promise<void>
  onSessionsDeleted(ids: string[]): Promise<void>
  syncExternalCookies(sessionId: string): Promise<SyncExternalCookiesResult>
  importRawCookies(payload: ImportRawCookiesPayload): Promise<ImportRawCookiesResult>
  toggleTranslatePage(preferredSessionId?: string | null): Promise<ToggleTranslateExternalPageResult>
  registerIpc(): void
}

export function createAntiLeakModule(deps: {
  storage: CloudDockStorage
  proxyPool: ProxyPoolModule
  proxyBridge: ProxyBridgeService
  getMainWindow?: () => BrowserWindow | null
}): AntiLeakModule {
  const baseUserAgent = app.userAgentFallback || ''
  const sessionIdByElectronSession = new WeakMap<Electron.Session, string>()
  let acceptLangBySession = new WeakMap<Electron.Session, string>()
  const headerHookedSessions = new WeakSet<Electron.Session>()
  const activeExternalInstances = new Map<string, ActiveExternalInstance[]>()
  const sessionProfileLocks = new Map<string, Promise<void>>()
  const activeHeadlessHolders = new Map<string, Set<() => Promise<void>>>()

  async function withSessionProfileLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const prev = sessionProfileLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.catch(() => undefined).then(() => gate)
    sessionProfileLocks.set(sessionId, tail)
    await prev.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
      if (sessionProfileLocks.get(sessionId) === tail) {
        sessionProfileLocks.delete(sessionId)
      }
    }
  }

  async function waitForSessionProfileIdle(sessionId: string): Promise<void> {
    const pending = sessionProfileLocks.get(sessionId)
    if (pending) {
      await pending.catch(() => undefined)
    }
  }

  function registerHeadlessProfileHolder(
    sessionId: string,
    release: () => Promise<void>
  ): () => void {
    let set = activeHeadlessHolders.get(sessionId)
    if (!set) {
      set = new Set()
      activeHeadlessHolders.set(sessionId, set)
    }
    set.add(release)
    return () => {
      const cur = activeHeadlessHolders.get(sessionId)
      if (!cur) return
      cur.delete(release)
      if (cur.size === 0) activeHeadlessHolders.delete(sessionId)
    }
  }

  async function preemptHeadlessHolders(sessionId: string): Promise<void> {
    const holders = activeHeadlessHolders.get(sessionId)
    if (!holders || holders.size === 0) return
    const fns = [...holders]
    activeHeadlessHolders.delete(sessionId)
    await Promise.allSettled(fns.map((fn) => fn()))
  }
  const lastExternalCookieCache = new Map<
    string,
    { cookies: NormalizedTransferCookie[]; capturedAt: number; engineName: string }
  >()
  let cachedMacAesKeys: Buffer[] | null = null
  let splitDockActive = false
  let savedNormalWindowBounds: Electron.Rectangle | null = null
  let savedNormalWasMaximized = false
  let splitSnapDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let splitBoundWindow: BrowserWindow | null = null
  let focusSyncBoundWindow: BrowserWindow | null = null
  let frontmostSyncInFlight: Promise<RunningBrowserWindowInfo[]> | null = null
  let lastFrontmostSyncAt = 0
  let lastExplicitFocusAt = 0
  let closingAllInProgress = false

  function isSingleFocusSplitEnabled(): boolean {
    return deps.storage.getCached().settings.splitDockSingleFocus !== false
  }

  function collectOtherSplitDockInstances(activeSessionId: string): ActiveExternalInstance[] {
    if (!splitDockActive || !isSingleFocusSplitEnabled()) return []
    const others: ActiveExternalInstance[] = []
    for (const list of activeExternalInstances.values()) {
      for (const inst of list) {
        if (
          inst.sessionId !== activeSessionId &&
          inst.child.exitCode === null &&
          !inst.child.killed &&
          !inst.closingAfterWindowClose
        ) {
          others.push(inst)
        }
      }
    }
    return others
  }

  /** 分屏「单显联动」：激活某账号后，把其余运行中的真内核窗口静默收到后台保活（macOS 合并为单次 osascript，避免连发抖动） */
  async function activateAndSyncSplitDockWindow(
    activeSessionId: string,
    targetPid: number | undefined,
    opts?: { delayMs?: number }
  ): Promise<void> {
    const others = collectOtherSplitDockInstances(activeSessionId)
    if (process.platform === 'darwin') {
      const hidePids = others
        .map((x) => x.child.pid)
        .filter((p): p is number => typeof p === 'number' && p > 0)
      await activateAndHideProcessWindowsOnMac(targetPid, hidePids, opts)
      return
    }
    if (others.length > 0) {
      await Promise.allSettled(others.map((inst) => minimizeCdpWindow(inst.cdpPort)))
    }
  }

  /** 退出分屏或平铺排列时，恢复全部被单显联动隐藏的真内核窗口 */
  async function unhideAllRunningBrowsers(): Promise<void> {
    const live: ActiveExternalInstance[] = []
    for (const list of activeExternalInstances.values()) {
      for (const inst of list) {
        if (inst.child.exitCode === null && !inst.child.killed && !inst.closingAfterWindowClose) {
          live.push(inst)
        }
      }
    }
    if (live.length === 0) return
    if (process.platform === 'darwin') {
      const pids = live
        .map((x) => x.child.pid)
        .filter((p): p is number => typeof p === 'number' && p > 0)
      await unhideProcessWindowsOnMac(pids)
    } else {
      await Promise.allSettled(live.map((inst) => restoreAndFocusCdpWindow(inst.cdpPort)))
    }
  }

  /** 反向检测当前屏幕上最靠前可见的托管浏览器，并同步更新运行顺序（内置冷却防频繁派生 osascript 冲击 WindowServer） */
  async function syncFrontmostExternal(opts?: { passive?: boolean }): Promise<RunningBrowserWindowInfo[]> {
    const current = listRunning()
    if (current.length <= 1 || process.platform !== 'darwin') {
      return current
    }
    const now = Date.now()
    const cooldownMs = opts?.passive ? 1800 : 500
    if (now - lastFrontmostSyncAt < cooldownMs) {
      return current
    }
    if (opts?.passive && now - lastExplicitFocusAt < 1500) {
      return current
    }
    if (frontmostSyncInFlight) {
      return frontmostSyncInFlight
    }
    frontmostSyncInFlight = (async () => {
      try {
        const pidToInst = new Map<number, ActiveExternalInstance>()
        for (const list of activeExternalInstances.values()) {
          for (const inst of list) {
            if (
              inst.child.exitCode === null &&
              !inst.child.killed &&
              !inst.closingAfterWindowClose &&
              typeof inst.child.pid === 'number' &&
              inst.child.pid > 0
            ) {
              pidToInst.set(inst.child.pid, inst)
            }
          }
        }
        if (pidToInst.size <= 1) return listRunning()
        const frontPid = await detectFrontmostManagedPidOnMac(new Set(pidToInst.keys()))
        lastFrontmostSyncAt = Date.now()
        if (!frontPid) return listRunning()
        const hit = pidToInst.get(frontPid)
        const latest = listRunning()
        if (hit && latest[0]?.sessionId !== hit.sessionId) {
          hit.lastFocusedAt = Date.now()
          broadcastRunningChanged()
          return listRunning()
        }
        return latest
      } finally {
        frontmostSyncInFlight = null
      }
    })()
    return frontmostSyncInFlight
  }

  function attachMainWindowFocusSync(win: BrowserWindow | null | undefined): void {
    if (!win || win.isDestroyed() || focusSyncBoundWindow === win) return
    focusSyncBoundWindow = win
    win.on('focus', () => {
      // 用户主动点回左侧主窗口时，立即取消尚未触发的延迟置顶，防止吞掉当前鼠标点击
      cancelPendingMacActivation()
      if (listRunning().length >= 2) {
        void syncFrontmostExternal({ passive: true })
      }
    })
    win.once('closed', () => {
      if (focusSyncBoundWindow === win) {
        focusSyncBoundWindow = null
      }
    })
  }

  function computeSplitRightBounds(): { left: number; top: number; width: number; height: number } | null {
    const win = deps.getMainWindow?.()
    if (!win || win.isDestroyed()) return null
    const wb = win.getBounds()
    const wa = screen.getDisplayMatching(wb).workArea
    const gap = 2
    const rightLeft = wb.x + wb.width + gap
    const rightWidth = wa.x + wa.width - rightLeft
    if (rightWidth >= 500) {
      return {
        left: rightLeft,
        top: wa.y,
        width: rightWidth,
        height: wa.height
      }
    }
    const fallbackLeft = wa.x + Math.min(390, Math.round(wa.width * 0.28))
    return {
      left: fallbackLeft,
      top: wa.y,
      width: Math.max(540, wa.x + wa.width - fallbackLeft),
      height: wa.height
    }
  }

  function getSplitDock(): SplitDockState {
    const win = deps.getMainWindow?.()
    const dockWidth = win && !win.isDestroyed() ? win.getBounds().width : 380
    return {
      active: splitDockActive,
      dockWidth,
      rightBounds: splitDockActive ? computeSplitRightBounds() : null
    }
  }

  function broadcastSplitDockChanged(): void {
    const win = deps.getMainWindow?.()
    if (win && !win.isDestroyed()) {
      win.webContents.send(ANTI_LEAK_CHANNELS.splitDockChanged, getSplitDock())
    }
  }

  async function applySplitBoundsWithRetry(
    cdpPort: number,
    bounds: { left: number; top: number; width: number; height: number }
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const ok = await setCdpWindowBounds(cdpPort, bounds).catch(() => false)
      if (ok) return true
      await new Promise((r) => setTimeout(r, 250))
    }
    return false
  }

  function attachSplitDockWindowListeners(win: BrowserWindow): void {
    attachMainWindowFocusSync(win)
    if (splitBoundWindow === win) return
    splitBoundWindow = win
    const scheduleResnap = (): void => {
      if (!splitDockActive) return
      if (splitSnapDebounceTimer) clearTimeout(splitSnapDebounceTimer)
      splitSnapDebounceTimer = setTimeout(() => {
        splitSnapDebounceTimer = null
        if (!splitDockActive) return
        broadcastSplitDockChanged()
        const topRunning = getRunningInstance()
        if (topRunning) {
          const nextBounds = computeSplitRightBounds()
          if (nextBounds) {
            void setCdpWindowBounds(topRunning.cdpPort, nextBounds).catch(() => false)
          }
        }
      }, 240)
    }
    win.on('resize', scheduleResnap)
    win.on('move', scheduleResnap)
    win.once('closed', () => {
      if (splitBoundWindow === win) {
        splitBoundWindow = null
        splitDockActive = false
      }
    })
  }

  function shouldStartInSplitDock(): boolean {
    return deps.storage.getCached().settings.defaultSplitDock !== false
  }

  function syncInitialSplitDockWindow(win: BrowserWindow): void {
    splitDockActive = true
    attachSplitDockWindowListeners(win)
  }

  async function snapRightBrowser(sessionId?: string): Promise<boolean> {
    const rightBounds = computeSplitRightBounds()
    if (!rightBounds) return false
    const target = getRunningInstance(sessionId)
    if (!target) return false
    const ok = await setCdpWindowBounds(target.cdpPort, rightBounds).catch(() => false)
    activateProcessWindowOnMac(target.pid, true)
    return ok
  }

  async function setSplitDock(
    enabled: boolean,
    preferredSessionId?: string,
    persist = true
  ): Promise<SplitDockState> {
    const win = deps.getMainWindow?.()
    if (!win || win.isDestroyed()) {
      splitDockActive = false
      return getSplitDock()
    }

    if (persist) {
      await deps.storage
        .mutate((db) => {
          db.settings.defaultSplitDock = enabled
        })
        .catch(() => undefined)
    }

    if (enabled) {
      if (!splitDockActive) {
        savedNormalWasMaximized = win.isMaximized()
        if (win.isFullScreen()) {
          win.setFullScreen(false)
        }
        if (win.isMaximized()) {
          win.unmaximize()
        }
        savedNormalWindowBounds = { ...win.getBounds() }
      }
      const wa = screen.getDisplayMatching(win.getBounds()).workArea
      const dockWidth = Math.max(368, Math.min(410, Math.round(wa.width * 0.25)))
      win.setMinimumSize(320, 560)
      win.setBounds({ x: wa.x, y: wa.y, width: dockWidth, height: wa.height }, true)
      splitDockActive = true
      attachSplitDockWindowListeners(win)

      broadcastSplitDockChanged()
      const initialTarget =
        (preferredSessionId ? getRunningInstance(preferredSessionId) : null) ?? getRunningInstance()
      if (initialTarget) {
        lastExplicitFocusAt = Date.now()
        const rightBounds = computeSplitRightBounds()
        if (rightBounds) {
          void setCdpWindowBounds(initialTarget.cdpPort, rightBounds)
            .catch(() => false)
            .finally(() => {
              void activateAndSyncSplitDockWindow(initialTarget.sessionId, initialTarget.pid)
            })
        } else {
          void activateAndSyncSplitDockWindow(initialTarget.sessionId, initialTarget.pid)
        }
      }
      return getSplitDock()
    }

    // 退出分屏联动 → 恢复宽屏总览主窗口尺寸与位置，并恢复此前被单显收起的真内核窗口
    splitDockActive = false
    void unhideAllRunningBrowsers()
    if (splitSnapDebounceTimer) {
      clearTimeout(splitSnapDebounceTimer)
      splitSnapDebounceTimer = null
    }
    win.setMinimumSize(1080, 680)
    const wa = screen.getDisplayMatching(win.getBounds()).workArea
    if (savedNormalWindowBounds && savedNormalWindowBounds.width >= 960) {
      const targetW = Math.max(1080, Math.min(wa.width, savedNormalWindowBounds.width))
      const targetH = Math.max(680, Math.min(wa.height, savedNormalWindowBounds.height))
      const targetX = Math.max(wa.x, Math.min(wa.x + wa.width - targetW, savedNormalWindowBounds.x))
      const targetY = Math.max(wa.y, Math.min(wa.y + wa.height - targetH, savedNormalWindowBounds.y))
      win.setBounds({ x: targetX, y: targetY, width: targetW, height: targetH }, true)
      if (savedNormalWasMaximized) {
        win.maximize()
      }
    } else {
      const targetW = Math.min(wa.width, 1340)
      const targetH = Math.min(wa.height, 840)
      win.setBounds(
        {
          x: wa.x + Math.round((wa.width - targetW) / 2),
          y: wa.y + Math.round((wa.height - targetH) / 2),
          width: targetW,
          height: targetH
        },
        true
      )
    }
    broadcastSplitDockChanged()
    return getSplitDock()
  }

  function toRunningInfo(inst: ActiveExternalInstance): RunningBrowserWindowInfo {
    return {
      sessionId: inst.sessionId,
      pid: inst.child.pid ?? 0,
      cdpPort: inst.cdpPort,
      engineName: inst.engineName,
      kernelMode: inst.kernelMode,
      launchedProxyMode: inst.launchedProxyMode,
      localProxyPort: inst.launchedProxyPort,
      launchedAt: inst.launchedAt,
      lastFocusedAt: inst.lastFocusedAt
    }
  }

  function listRunning(): RunningBrowserWindowInfo[] {
    const out: RunningBrowserWindowInfo[] = []
    for (const list of activeExternalInstances.values()) {
      for (const inst of list) {
        if (inst.child.exitCode === null && !inst.child.killed && !inst.closingAfterWindowClose) {
          out.push(toRunningInfo(inst))
        }
      }
    }
    return out.sort((a, b) => b.lastFocusedAt - a.lastFocusedAt)
  }

  function broadcastRunningChanged(): void {
    const win = deps.getMainWindow?.()
    if (win && !win.isDestroyed()) {
      win.webContents.send(ANTI_LEAK_CHANNELS.runningChanged, listRunning())
    }
  }

  function getRunningInstance(sessionId?: string): RunningBrowserWindowInfo | null {
    const all = listRunning()
    if (all.length === 0) return null
    if (sessionId) {
      return all.find((x) => x.sessionId === sessionId) ?? null
    }
    return all[0] ?? null
  }

  function resolveKernelBinaryForSession(
    sessionId: string,
    overrideMode: 'auto' | 'google_login' | 'external_kernel' = 'auto'
  ): {
    binaryPath: string | null
    kernelMode: BrowserKernelMode
    engineName: string
    profileDir: string
    isFpKernel: boolean
    needKernelSetup?: boolean
    error?: string
  } {
    const db = deps.storage.getCached()
    const desiredMode: BrowserKernelMode =
      overrideMode === 'google_login'
        ? 'genuine_chrome'
        : overrideMode === 'external_kernel'
          ? 'fingerprint'
          : (db.accountMeta[sessionId]?.kernelMode ?? db.settings.defaultBrowserKernel ?? 'fingerprint')

    let binaryPath: string | null = null
    if (desiredMode === 'genuine_chrome') {
      binaryPath = detectGenuineChromePaths().find((p) => isExecutableFile(p)) ?? null
      if (!binaryPath) {
        const check = inspectKernel()
        binaryPath = check.executable ? check.checkedPath : check.detectedPath
      }
    } else {
      const check = inspectKernel()
      binaryPath = check.executable ? check.checkedPath : check.detectedPath
      if (!binaryPath) {
        binaryPath = detectGenuineChromePaths().find((p) => isExecutableFile(p)) ?? null
      }
    }

    if (!binaryPath) {
      const check = inspectKernel()
      return {
        binaryPath: null,
        kernelMode: desiredMode,
        engineName: '',
        profileDir: '',
        isFpKernel: false,
        needKernelSetup: true,
        error: check.hint
      }
    }

    const isFpKernel = isFingerprintChromiumBinary(binaryPath)
    const kernelMode: BrowserKernelMode = isFpKernel ? 'fingerprint' : 'genuine_chrome'
    const engineName = isFpKernel
      ? 'FingerprintChromium'
      : binaryPath.toLowerCase().includes('google chrome')
        ? '正版 Google Chrome'
        : '外置 Chromium'
    const profileDir = getExternalProfileDir(sessionId, isFpKernel ? 'fp' : 'chrome')
    return { binaryPath, kernelMode, engineName, profileDir, isFpKernel }
  }

  function recordLiveTabsForInstance(
    inst: ActiveExternalInstance,
    pages: CdpTargetInfo[]
  ): void {
    // pages.length === 0 代表窗口已被整体关闭（例如 macOS 点红叉），严禁覆盖为空列表，保留关闭前最后一刻的页面快照
    if (pages.length === 0) return
    const urls = extractRestorableUrlsFromTargets(pages)
    // 刚启动前 4.5 秒内若初始网址还在导航/空白加载中，不误写空快照覆盖用户上次页面
    if (
      urls.length === 0 &&
      inst.initialExpectedUrls.length > 0 &&
      Date.now() - inst.launchedAt < 4500
    ) {
      return
    }
    const key = urls.join('\n')
    if (key === inst.lastSavedTabsKey) return
    writeSavedProfileTabs(inst.profileDir, urls)
    inst.lastSavedTabsKey = key
  }

  async function terminateExternalInstance(inst: ActiveExternalInstance): Promise<void> {
    inst.syncDispatched = true
    inst.closingAfterWindowClose = true
    if (inst.pollTimer) {
      clearInterval(inst.pollTimer)
      inst.pollTimer = null
    }
    if (inst.child.exitCode !== null || inst.child.killed) return
    // 关闭浏览器前先实时抓一次当前留着的真实标签页（确保点关闭/全关/退出软件前刚关掉的标签绝不再复活）
    const livePagesBeforeClose = await listCdpPageTargets(inst.cdpPort, 900).catch(() => [])
    if (livePagesBeforeClose.length > 0) {
      recordLiveTabsForInstance(inst, livePagesBeforeClose)
    }
    await closeExternalBrowserViaCdp(inst.cdpPort, 2000).catch(() => false)
    await new Promise<void>((resolve) => {
      if (inst.child.exitCode !== null || inst.child.killed) {
        resolve()
        return
      }
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(termTimer)
        clearTimeout(killTimer)
        clearTimeout(giveUpTimer)
        resolve()
      }
      inst.child.once('exit', finish)
      const termTimer = setTimeout(() => {
        try {
          if (inst.child.exitCode === null && !inst.child.killed) inst.child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }, 1800)
      const killTimer = setTimeout(() => {
        try {
          if (inst.child.exitCode === null && !inst.child.killed) inst.child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 2900)
      const giveUpTimer = setTimeout(finish, 3400)
    })
  }

  async function closeExternalUnlocked(sessionId: string): Promise<CloseExternalBrowserResult> {
    await preemptHeadlessHolders(sessionId)
    const list = [...(activeExternalInstances.get(sessionId) ?? [])]
    if (list.length === 0) {
      return { ok: true, closedCount: 0 }
    }
    await Promise.all(list.map((inst) => terminateExternalInstance(inst)))
    broadcastRunningChanged()
    return { ok: true, closedCount: list.length }
  }

  async function closeExternal(sessionId: string): Promise<CloseExternalBrowserResult> {
    return withSessionProfileLock(sessionId, () => closeExternalUnlocked(sessionId))
  }

  async function closeAllExternal(): Promise<CloseExternalBrowserResult> {
    closingAllInProgress = true
    try {
      for (const sid of [...activeHeadlessHolders.keys()]) {
        await preemptHeadlessHolders(sid)
      }
      const allInsts: ActiveExternalInstance[] = []
      for (const list of activeExternalInstances.values()) {
        allInsts.push(...list)
      }
      if (allInsts.length === 0) {
        return { ok: true, closedCount: 0 }
      }
      await Promise.all(allInsts.map((inst) => terminateExternalInstance(inst)))
      broadcastRunningChanged()
      return { ok: true, closedCount: allInsts.length }
    } finally {
      closingAllInProgress = false
    }
  }

  /** 优雅退出短时无头 Chromium 子进程，等待其自然冲刷 SQLite WAL 落盘后再兜底 SIGTERM/SIGKILL */
  async function waitAndTerminateHeadlessChild(cdpPort: number, child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return
    await closeExternalBrowserViaCdp(cdpPort, 2000).catch(() => false)
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve()
        return
      }
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(termTimer)
        clearTimeout(killTimer)
        clearTimeout(giveUpTimer)
        resolve()
      }
      child.once('exit', finish)
      const termTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && !child.killed) child.kill('SIGTERM')
        } catch {
          // ignore
        }
      }, 1500)
      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 2600)
      const giveUpTimer = setTimeout(finish, 3000)
    })
  }

  async function focusExternal(sessionId: string): Promise<boolean> {
    const list = (activeExternalInstances.get(sessionId) ?? []).filter(
      (x) => x.child.exitCode === null && !x.child.killed && !x.closingAfterWindowClose
    )
    const target = list[list.length - 1]
    if (!target) return false
    target.lastFocusedAt = Date.now()
    lastExplicitFocusAt = target.lastFocusedAt
    broadcastRunningChanged()
    if (splitDockActive) {
      const rightBounds = computeSplitRightBounds()
      if (rightBounds) {
        await setCdpWindowBounds(target.cdpPort, rightBounds).catch(() => false)
      } else {
        await restoreAndFocusCdpWindow(target.cdpPort).catch(() => false)
      }
    } else {
      await restoreAndFocusCdpWindow(target.cdpPort).catch(() => false)
    }
    // 单次合并「置顶当前窗口 + 静默收起其余后台窗」，绝不延迟重复抢焦，也不切用户当前标签页
    await activateAndSyncSplitDockWindow(sessionId, target.child.pid)
    return true
  }

  async function openUrlInExternal(
    payload: OpenUrlInExternalPayload
  ): Promise<OpenUrlInExternalResult> {
    const sessionId = payload?.sessionId
    const rawUrl = (payload?.url ?? '').trim()
    if (!sessionId || !/^https?:\/\//i.test(rawUrl)) {
      return { ok: false, error: '无效的窗口或网址' }
    }
    const running = getRunningInstance(sessionId)
    if (running) {
      const targetId = await createCdpTab(running.cdpPort, rawUrl, {
        activate: payload.activate !== false
      })
      if (targetId) {
        if (payload.activate !== false) {
          await focusExternal(sessionId)
        }
        return { ok: true, launched: false }
      }
    }
    const launched = await launchExternal({ sessionId, mode: 'auto', urls: [rawUrl] })
    if (!launched.ok) {
      return { ok: false, error: launched.error || '打开真内核浏览器失败' }
    }
    return { ok: true, launched: true }
  }

  async function arrangeWindows(
    mode: ArrangeExternalWindowsMode
  ): Promise<ArrangeExternalWindowsResult> {
    await unhideAllRunningBrowsers()
    const running = listRunning()
    if (running.length === 0) {
      return { ok: false, arrangedCount: 0, error: '当前没有正在运行的浏览器窗口' }
    }
    const splitRight = splitDockActive ? computeSplitRightBounds() : null
    const primaryWa = screen.getPrimaryDisplay().workArea
    const workArea = splitRight
      ? { x: splitRight.left, y: splitRight.top, width: splitRight.width, height: splitRight.height }
      : primaryWa
    const count = running.length
    let arrangedCount = 0

    if (mode === 'cascade') {
      const stepX = 36
      const stepY = 30
      const winW = Math.max(960, Math.min(1380, Math.round(workArea.width * 0.72)))
      const winH = Math.max(640, Math.min(920, Math.round(workArea.height * 0.8)))
      for (let i = 0; i < count; i += 1) {
        const left = workArea.x + ((i * stepX) % Math.max(120, workArea.width - winW + 40))
        const top = workArea.y + ((i * stepY) % Math.max(90, workArea.height - winH + 40))
        const ok = await setCdpWindowBounds(running[i].cdpPort, {
          left,
          top,
          width: winW,
          height: winH
        })
        if (ok) arrangedCount += 1
      }
    } else {
      const cols = Math.ceil(Math.sqrt(count))
      const rows = Math.ceil(count / cols)
      const cellW = Math.floor(workArea.width / cols)
      const cellH = Math.floor(workArea.height / rows)
      for (let i = 0; i < count; i += 1) {
        const col = i % cols
        const row = Math.floor(i / cols)
        const ok = await setCdpWindowBounds(running[i].cdpPort, {
          left: workArea.x + col * cellW,
          top: workArea.y + row * cellH,
          width: cellW,
          height: cellH
        })
        if (ok) arrangedCount += 1
      }
    }

    void activateMultipleProcessWindowsOnMac([...running].reverse().map((item) => item.pid))
    return { ok: arrangedCount > 0, arrangedCount }
  }

  async function migrateLegacyCookies(sessionId: string): Promise<MigrateLegacyCookiesResult> {
    return withSessionProfileLock(sessionId, async () => {
      try {
        await preemptHeadlessHolders(sessionId)
        const targetSes = session.fromPartition(partitionFor(sessionId))
      const allLegacy = await targetSes.cookies.get({})
      if (allLegacy.length === 0) {
        return {
          ok: false,
          sessionId,
          migratedCount: 0,
          googleAuthCount: 0,
          error: '旧版内置浏览器分区里没有可迁移的 Cookie 记录'
        }
      }
      const googleAuthCount = allLegacy.filter(
        (c) =>
          Boolean(c.domain) &&
          isGoogleDomain(c.domain!) &&
          GOOGLE_AUTH_COOKIE_NAMES.has(c.name) &&
          c.value.length > 0
      ).length

      const running = getRunningInstance(sessionId)
      if (running) {
        const pushed = await pushCookiesAndOpenUrlsViaBrowserCdp({
          port: running.cdpPort,
          workbenchCookies: allLegacy,
          urlsToOpen: [],
          closeInitialBlank: false,
          includeGoogleDomains: true
        })
        if (pushed && pushed.pushedCount > 0) {
          return {
            ok: true,
            sessionId,
            migratedCount: pushed.pushedCount,
            googleAuthCount,
            hint: `已将旧版分区的 ${pushed.pushedCount} 条 Cookie 迁入当前运行的真内核窗口（刷新网页即生效）`
          }
        }
      }

      // 若目标真内核未启动，用同内核短时无头模式直接写入目标 Profile 目录后退出
      const resolved = resolveKernelBinaryForSession(sessionId, 'auto')
      if (!resolved.binaryPath) {
        return {
          ok: false,
          sessionId,
          migratedCount: 0,
          googleAuthCount: 0,
          error: resolved.error || '未检测到可用真内核浏览器'
        }
      }
      mkdirSync(resolved.profileDir, { recursive: true })
      const cdpPort = await findFreeLocalPort()
      const child = spawn(
        resolved.binaryPath,
        [
          `--user-data-dir=${resolved.profileDir}`,
          `--remote-debugging-port=${cdpPort}`,
          '--headless=new',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-gpu',
          'about:blank'
        ],
        { detached: false, stdio: 'ignore' }
      )
      try {
        const pushed = await pushCookiesAndOpenUrlsViaBrowserCdp({
          port: cdpPort,
          workbenchCookies: allLegacy,
          urlsToOpen: [],
          closeInitialBlank: false,
          includeGoogleDomains: true
        })
        await waitAndTerminateHeadlessChild(cdpPort, child)
        const count = pushed?.pushedCount ?? 0
        if (count > 0) {
          try {
            writeFileSync(
              join(resolved.profileDir, '.clouddock-migrated-legacy-v1'),
              String(Date.now()),
              'utf8'
            )
          } catch {
            // ignore
          }
          return {
            ok: true,
            sessionId,
            migratedCount: count,
            googleAuthCount,
            hint: `已一次性将旧版分区的 ${count} 条 Cookie 迁入「${resolved.engineName}」独立目录，现在点「打开」即可直接使用`
          }
        }
        return {
          ok: false,
          sessionId,
          migratedCount: 0,
          googleAuthCount: 0,
          error: '写入真内核目录失败，请先点击「打开」后再试一次迁移'
        }
      } finally {
        await waitAndTerminateHeadlessChild(cdpPort, child)
      }
      } catch (error) {
        return {
          ok: false,
          sessionId,
          migratedCount: 0,
          googleAuthCount: 0,
          error: `迁移旧 Cookie 异常：${error instanceof Error ? error.message : String(error)}`
        }
      }
    })
  }

  async function resolveHeadlessLaunchPlan(
    sessionId: string
  ): Promise<HeadlessKernelLaunchPlan | { ok: false; error: string }> {
    const { proxy, killSwitchEnabled } = deps.proxyPool.resolveSessionUpstream(sessionId)
    if (killSwitchEnabled && (!proxy || !proxy.enabled || proxy.status === 'offline')) {
      return { ok: false, error: '硬熔断保护：代理未绑定或已离线，禁止无头直连采集' }
    }
    const resolved = resolveKernelBinaryForSession(sessionId, 'auto')
    if (!resolved.binaryPath) {
      return { ok: false, error: resolved.error || '未检测到可用真内核浏览器' }
    }
    mkdirSync(resolved.profileDir, { recursive: true })
    // 若该账号首次升级真内核且尚未迁移旧版内置 Electron 分区里的历史登录态，先一次性自动迁入，确保无头静默采集开箱即用
    const legacyMigrationMarker = join(resolved.profileDir, '.clouddock-migrated-legacy-v1')
    if (!existsSync(legacyMigrationMarker) && !findCookieDbInProfile(resolved.profileDir)) {
      await migrateLegacyCookies(sessionId).catch(() => undefined)
    }
    const env = getSessionEnv(sessionId)
    const cdpPort = await findFreeLocalPort()
    const db = deps.storage.getCached()
    const args: string[] = [
      `--user-data-dir=${resolved.profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      '--headless=new',
      `--lang=${env.locale}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials,DeviceBoundSessionsFederatedRegistration,PersistDeviceBoundSessions'
    ]
    if (resolved.isFpKernel) {
      args.push(
        `--fingerprint=${env.fingerprintSeedInt}`,
        `--fingerprint-platform=${process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'}`,
        '--fingerprint-brand=Chrome',
        `--accept-lang=${env.acceptLanguage.split(',')[0] || env.locale}`,
        `--timezone=${env.timezone}`
      )
    }
    if (env.webrtcBlocked) {
      if (resolved.isFpKernel) args.push('--disable-non-proxied-udp')
      args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
    }
    if (proxy || killSwitchEnabled) {
      const localProxyPort = await deps.proxyBridge.ensureLocalPort(sessionId)
      args.push(
        `--proxy-server=http://127.0.0.1:${localProxyPort}`,
        '--proxy-bypass-list=<-loopback>',
        '--disable-quic'
      )
      if (resolved.isFpKernel || db.settings.strictDnsOnGenuineChrome) {
        args.push('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1')
      } else {
        args.push('--dns-prefetch-disable')
      }
    }
    args.push('about:blank')
    return {
      ok: true,
      binaryPath: resolved.binaryPath,
      args,
      cdpPort,
      profileDir: resolved.profileDir,
      kernelMode: resolved.kernelMode,
      engineName: resolved.engineName
    }
  }

  const CLONE_EXCLUDED_BASENAMES = new Set([
    'Cache',
    'Code Cache',
    'GPUCache',
    'DawnGraphiteCache',
    'DawnWebGPUCache',
    'GrShaderCache',
    'GraphiteDawnCache',
    'ShaderCache',
    'SingletonLock',
    'SingletonSocket',
    'SingletonCookie',
    'RunningChromeVersion',
    'Crashpad',
    'BrowserMetrics'
  ])

  async function onSessionsDeleted(ids: string[]): Promise<void> {
    const externalRoot = resolve(join(app.getPath('userData'), 'ExternalProfiles'))
    for (const id of ids) {
      await withSessionProfileLock(id, async () => {
        await closeExternalUnlocked(id).catch(() => undefined)
        if (!SESSION_ID_RE.test(id)) return
        const candidates = [
          getExternalProfileDir(id, 'fp'),
          getExternalProfileDir(id, 'chrome'),
          getExternalProfileDir(id, 'legacy')
        ]
        for (const dir of candidates) {
          const resolved = resolve(dir)
          if (!resolved.startsWith(`${externalRoot}${sep}`)) continue
          if (!existsSync(resolved)) continue
          await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
            (err) => {
              console.warn(`[clouddock:anti-leak] 清理已删账号真内核目录失败 (${id}):`, err)
            }
          )
        }
      })
    }
  }

  async function cloneProfiles(srcId: string, dstId: string): Promise<void> {
    if (!SESSION_ID_RE.test(srcId) || !SESSION_ID_RE.test(dstId) || srcId === dstId) return
    await withSessionProfileLock(srcId, async () => {
      // 先安全关闭源环境真内核浏览器，确保 Cookies / LocalStorage WAL 已完全落盘
      await closeExternalUnlocked(srcId).catch(() => undefined)
      const externalRoot = resolve(join(app.getPath('userData'), 'ExternalProfiles'))
      const kinds: Array<'fp' | 'chrome' | 'legacy'> = ['fp', 'chrome', 'legacy']
      const createdTargets: string[] = []
      try {
        for (const kind of kinds) {
          const srcDir = resolve(getExternalProfileDir(srcId, kind))
          const dstDir = resolve(getExternalProfileDir(dstId, kind))
          if (!srcDir.startsWith(`${externalRoot}${sep}`) || !dstDir.startsWith(`${externalRoot}${sep}`)) {
            continue
          }
          if (!existsSync(srcDir)) continue
          if (existsSync(dstDir)) {
            await rm(dstDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 })
          }
          createdTargets.push(dstDir)
          await cp(srcDir, dstDir, {
            recursive: true,
            force: true,
            filter: (sourcePath) => !CLONE_EXCLUDED_BASENAMES.has(basename(sourcePath))
          })
        }
      } catch (error) {
        for (const dir of createdTargets) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        }
        throw error
      }
    })
  }

  function getExternalProfileDir(sessionId: string, kind: 'legacy' | 'chrome' | 'fp' = 'legacy'): string {
    const base = join(app.getPath('userData'), 'ExternalProfiles')
    if (kind === 'fp') return join(base, `${sessionId}-fp`)
    if (kind === 'chrome') return join(base, `${sessionId}-chrome`)
    return join(base, sessionId)
  }

  function findCookieDbInProfile(profileDir: string): string | null {
    const candidates = [
      join(profileDir, 'Default', 'Network', 'Cookies'),
      join(profileDir, 'Default', 'Cookies')
    ]
    let best: { path: string; mtime: number } | null = null
    for (const p of candidates) {
      if (!existsSync(p)) continue
      try {
        const st = statSync(p)
        if (!best || st.mtimeMs > best.mtime) {
          best = { path: p, mtime: st.mtimeMs }
        }
      } catch {
        // ignore
      }
    }
    return best?.path ?? null
  }

  function listProfileCandidatesForSession(sessionId: string): Array<{
    profileDir: string
    cookieDbPath: string
    mtimeMs: number
  }> {
    const dirs = [
      getExternalProfileDir(sessionId, 'fp'),
      getExternalProfileDir(sessionId, 'chrome'),
      getExternalProfileDir(sessionId, 'legacy')
    ]
    const found: Array<{ profileDir: string; cookieDbPath: string; mtimeMs: number }> = []
    for (const dir of dirs) {
      const dbPath = findCookieDbInProfile(dir)
      if (!dbPath) continue
      try {
        const st = statSync(dbPath)
        found.push({ profileDir: dir, cookieDbPath: dbPath, mtimeMs: st.mtimeMs })
      } catch {
        // ignore
      }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return found
  }

  /**
   * 为隔离分区应用双模式请求头加固：
   * 1. 对 accounts.google.com / accounts.youtube.com 登录域使用与 Biscuit/Ferdium 同款的
   *    精简 Chrome UA + 剥离 Sec-CH-UA 策略，实测在 Electron 45 内嵌窗口直达密码页，
   *    彻底消除「此浏览器或应用可能不安全」(v3/signin/rejected)；
   * 2. 对 GCP / Vertex AI / AI Studio / Gmail 等所有业务域保留完整现代 Chrome UA 并补齐
   *    "Google Chrome" Client Hints 品牌头，确保控制台 UI 与安全策略全功能正常。
   */
  /** 将 HTTP Accept-Language 头转为 Electron session.setUserAgent 所需的纯语言列表（去除 ;q= 权重，避免双权重畸形头） */
  function toSessionAcceptLanguages(acceptLanguageHeader: string): string {
    return acceptLanguageHeader
      .split(',')
      .map((part) => part.split(';')[0].trim())
      .filter(Boolean)
      .join(',')
  }

  function applySpellCheckerLocale(targetSession: Electron.Session, locale: string): void {
    try {
      targetSession.setSpellCheckerLanguages([locale])
    } catch {
      try {
        targetSession.setSpellCheckerLanguages(['en-US'])
      } catch {
        // ignore unsupported locale
      }
    }
  }

  function extractSessionIdFromStoragePath(storagePath: string): string | null {
    const clean = storagePath.replace(/[\\/]+$/, '')
    const match = /(?:^|[\\/])sess-([^\\/]+)$/.exec(clean)
    return match ? match[1] : null
  }

  function isGoogleAuthRequestUrl(url: string): boolean {
    if (!url.startsWith('https://')) return false
    const rest = url.slice(8)
    const slashIdx = rest.indexOf('/')
    const hostPort = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).toLowerCase()
    const colonIdx = hostPort.indexOf(':')
    const host = colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx)
    return (
      host === 'accounts.google.com' ||
      host === 'accounts.youtube.com' ||
      host.endsWith('.accounts.google.com')
    )
  }

  function ensureChromeHeaderHook(targetSession: Electron.Session): void {
    if (headerHookedSessions.has(targetSession)) return
    headerHookedSessions.add(targetSession)

    const chromeBrandHeader = `"Google Chrome";v="${CHROME_MAJOR}", "Chromium";v="${CHROME_MAJOR}", "Not_A Brand";v="24"`
    const chromeFullListHeader = `"Google Chrome";v="${CHROME_VERSION}", "Chromium";v="${CHROME_VERSION}", "Not_A Brand";v="24.0.0.0"`

    // 仅拦截 HTTP/HTTPS 请求，跳过 data:/blob:/chrome-extension:/file: 避免多余主进程 IPC 往返
    targetSession.webRequest.onBeforeSendHeaders(
      { urls: ['http://*/*', 'https://*/*'] },
      (details, callback) => {
        const headers = details.requestHeaders
        const method = details.method
        const isPreflight =
          method === 'OPTIONS' ||
          method === 'options' ||
          (details.resourceType as string) === 'preflight'

        // CORS 预检（OPTIONS）严禁注入 Accept-Language 或 Sec-CH-UA 头，仅清除 Electron UA 字样后原样放行
        if (isPreflight) {
          for (const k in headers) {
            if (k.toLowerCase() === 'user-agent' && typeof headers[k] === 'string' && headers[k].includes('Electron/')) {
              headers[k] = headers[k].replace(/\s*Electron\/[^\s]+/gi, '')
            }
          }
          callback({ requestHeaders: headers })
          return
        }

        const cachedLang = acceptLangBySession.get(targetSession)
        const acceptLang =
          cachedLang ??
          (deps.storage.getCached().settings.browserLanguage === 'zh-CN'
            ? 'zh-CN,zh;q=0.9,en;q=0.8'
            : 'en-US,en;q=0.9')

        const url = details.url
        if (isGoogleAuthRequestUrl(url)) {
          // 仅对未登录的交互式密码登录页使用精简 UA 'Chrome' 绕过 Electron 拦截；
          // 已携带 SID/__Secure-1PSID 登录态或访问 RotateCookies/ListAccounts/CheckCookie 等会话维持接口时，
          // 必须保留完整标准 Chrome UA 与 Sec-CH-UA，防止 accounts.google.com 检测到 UA 突变触发服务端吊销掉线！
          const cookieHeader = Object.entries(headers).find(
            ([k]) => k.toLowerCase() === 'cookie'
          )?.[1]
          const hasLoggedInGoogleCookie =
            typeof cookieHeader === 'string' &&
            /(?:^|;\s*)(?:SID|__Secure-1PSID|SAPISID)=[^;\s]+/.test(cookieHeader)
          const isSessionMaintenanceEndpoint =
            /\/(?:RotateCookies|ListAccounts|CheckCookie|SetOSIDAuthUrl|MergeSession|PassiveLoginProber|AccountChooser|SignOutOptions|o\/oauth2)\b/i.test(
              url
            )
          if (!hasLoggedInGoogleCookie && !isSessionMaintenanceEndpoint) {
            let hadUaKey = false
            let hadAcceptLang = false
            for (const k in headers) {
              const lower = k.toLowerCase()
              if (lower.startsWith('sec-ch-ua')) {
                delete headers[k]
              } else if (lower === 'user-agent') {
                headers[k] = 'Chrome'
                hadUaKey = true
              } else if (lower === 'accept-language') {
                headers[k] = acceptLang
                hadAcceptLang = true
              }
            }
            if (!hadUaKey) headers['User-Agent'] = 'Chrome'
            if (!hadAcceptLang) headers['Accept-Language'] = acceptLang
            callback({ requestHeaders: headers })
            return
          }
        }

        let hadAcceptLang = false
        let hasSecChUa = false
        let hasSecChUaMobile = false
        let hasSecChUaPlatform = false
        for (const k in headers) {
          const lower = k.toLowerCase()
          if (lower === 'accept-language') {
            headers[k] = acceptLang
            hadAcceptLang = true
          } else if (lower === 'sec-ch-ua') {
            headers[k] = chromeBrandHeader
            hasSecChUa = true
          } else if (lower === 'sec-ch-ua-full-version-list') {
            headers[k] = chromeFullListHeader
          } else if (lower === 'sec-ch-ua-platform') {
            headers[k] = CHROME_PLATFORM_HINT
            hasSecChUaPlatform = true
          } else if (lower === 'sec-ch-ua-mobile') {
            headers[k] = '?0'
            hasSecChUaMobile = true
          } else if (lower === 'user-agent' && typeof headers[k] === 'string' && headers[k].includes('Electron/')) {
            headers[k] = headers[k].replace(/\s*Electron\/[^\s]+/gi, '')
          }
        }
        if (!hadAcceptLang) headers['Accept-Language'] = acceptLang

        // Electron 调用 session.setUserAgent 后默认省略低熵 Client Hints 头；
        // 按标准 Chrome 规范对所有非预检 HTTPS 请求主动补齐 3 个低熵头，避免 Cloudflare/风控站误判为残缺客户端
        if (url.startsWith('https://')) {
          if (!hasSecChUa) headers['Sec-CH-UA'] = chromeBrandHeader
          if (!hasSecChUaMobile) headers['Sec-CH-UA-Mobile'] = '?0'
          if (!hasSecChUaPlatform) headers['Sec-CH-UA-Platform'] = CHROME_PLATFORM_HINT
        }
        callback({ requestHeaders: headers })
      }
    )
  }

  function getSessionEnv(sessionId: string): SessionEnvProfile {
    const db = deps.storage.getCached()
    const meta = db.accountMeta[sessionId]
    const proxy = meta?.proxyId ? db.proxies.find((p) => p.id === meta.proxyId) : undefined
    const country = (proxy?.country || meta?.preferredCountry || 'US').toUpperCase()
    const geo = getCountryInfo(country) ?? getCountryInfo('US')!
    const timezone = proxy?.timezone || geo.timezone
    const seed = meta?.fingerprintSeed || sessionId
    const langMode = db.settings.browserLanguage ?? 'en-US'

    let locale = 'en-US'
    let acceptLanguage = 'en-US,en;q=0.9'
    if (langMode === 'auto_proxy') {
      locale = geo.locale
      acceptLanguage = geo.acceptLanguage
    } else if (langMode === 'zh-CN') {
      locale = 'zh-CN'
      acceptLanguage = 'zh-CN,zh;q=0.9,en;q=0.8'
    }

    return {
      sessionId,
      country,
      locale,
      acceptLanguage,
      timezone,
      webrtcBlocked: db.settings.blockWebRtcLeak,
      geoSynced: langMode === 'auto_proxy',
      fingerprintSeed: seed,
      fingerprintSeedInt: seedToUint32(seed)
    }
  }

  function applyWebRtcToWebContents(wc: WebContents): void {
    if (wc.isDestroyed()) return
    const db = deps.storage.getCached()
    try {
      wc.setWebRTCIPHandlingPolicy(
        db.settings.blockWebRtcLeak ? 'disable_non_proxied_udp' : 'default'
      )
    } catch (error) {
      console.warn('[clouddock:anti-leak] 设置 WebRTC 策略失败:', error)
    }
  }

  function applyForSession(sessionId: string): void {
    try {
      const targetSession = session.fromPartition(partitionFor(sessionId))
      sessionIdByElectronSession.set(targetSession, sessionId)
      const env = getSessionEnv(sessionId)

      // 1. 原生 HTTP Accept-Language、User-Agent 与拼写检查语言对齐（默认纯英文 en-US，可选跟随代理国家或简体中文）
      acceptLangBySession.set(targetSession, env.acceptLanguage)
      targetSession.setUserAgent(baseUserAgent, toSessionAcceptLanguages(env.acceptLanguage))
      applySpellCheckerLocale(targetSession, env.locale)
      ensureChromeHeaderHook(targetSession)

      // 2. 对该分区当前已存活的所有 WebContents 应用 WebRTC 禁泄策略
      for (const wc of webContents.getAllWebContents()) {
        if (!wc.isDestroyed() && wc.session === targetSession) {
          applyWebRtcToWebContents(wc)
        }
      }
    } catch (error) {
      console.warn(`[clouddock:anti-leak] 会话 ${sessionId} 防泄漏应用失败:`, error)
    }
  }

  function applyAllLiveSessions(sessionIds: string[]): void {
    // 切换全局语言或防泄漏策略时先清空缓存，确保已休眠会话后续唤醒时不会命中旧语言头
    acceptLangBySession = new WeakMap<Electron.Session, string>()
    for (const id of sessionIds) {
      applyForSession(id)
    }
  }

  function attachGlobalWebContentsHook(): () => void {
    const applyToWc = (wc: WebContents): void => {
      if (wc.isDestroyed()) return
      const storagePath = wc.session.storagePath || ''
      if (sessionIdByElectronSession.has(wc.session) || storagePath.includes('sess-')) {
        if (!sessionIdByElectronSession.has(wc.session)) {
          const sid = extractSessionIdFromStoragePath(storagePath)
          if (sid) {
            applyForSession(sid)
          } else {
            const langMode = deps.storage.getCached().settings.browserLanguage ?? 'en-US'
            const defaultAccept =
              langMode === 'zh-CN' ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'en-US,en;q=0.9'
            acceptLangBySession.set(wc.session, defaultAccept)
            wc.session.setUserAgent(baseUserAgent, toSessionAcceptLanguages(defaultAccept))
            applySpellCheckerLocale(wc.session, langMode === 'zh-CN' ? 'zh-CN' : 'en-US')
          }
        }
        applyWebRtcToWebContents(wc)
        ensureChromeHeaderHook(wc.session)
      }
    }
    for (const existingWc of webContents.getAllWebContents()) {
      applyToWc(existingWc)
    }
    const listener = (_event: Electron.Event, wc: WebContents): void => {
      applyToWc(wc)
    }
    app.on('web-contents-created', listener)
    return () => {
      app.removeListener('web-contents-created', listener)
    }
  }

  function inspectKernel(customPath?: string): ExternalKernelCheckResult {
    const configured = (customPath ?? deps.storage.getCached().settings.externalKernelPath ?? '').trim()
    if (configured && isExecutableFile(configured)) {
      return {
        exists: true,
        executable: true,
        checkedPath: configured,
        detectedPath: configured,
        hint: '已就绪：可一键通过外置浏览器内核启动高危账号'
      }
    }

    const candidates = detectCandidateKernelPaths()
    const autoFound = candidates.find((p) => isExecutableFile(p)) ?? null
    if (autoFound) {
      const isChrome = autoFound.toLowerCase().includes('google chrome')
      return {
        exists: existsSync(configured),
        executable: false,
        checkedPath: configured,
        detectedPath: autoFound,
        hint: isChrome
          ? `已自动探测到本机正版 Google Chrome：${autoFound}（可直接用于防风控登录与隔离浏览）`
          : `已在本机自动探测到可用内核：${autoFound}`
      }
    }

    return {
      exists: configured ? existsSync(configured) : false,
      executable: false,
      checkedPath: configured,
      detectedPath: null,
      hint: '未检测到本地 Google Chrome 或 fingerprint-chromium 内核，请安装 Google Chrome 或在设置页指定路径'
    }
  }

  async function resolveMacAesKeys(): Promise<Buffer[]> {
    if (cachedMacAesKeys && cachedMacAesKeys.length > 0) {
      return cachedMacAesKeys
    }
    const keys: Buffer[] = []
    if (process.platform === 'darwin') {
      const chromePw = await queryMacKeychainPassword('Chrome', 'Chrome Safe Storage')
      if (chromePw) {
        keys.push(pbkdf2Sync(chromePw, PBKDF2_SALT, PBKDF2_ITERATIONS, AES_KEY_LEN, 'sha1'))
      }
      const chromiumPw = await queryMacKeychainPassword('Chromium', 'Chromium Safe Storage')
      if (chromiumPw) {
        keys.push(pbkdf2Sync(chromiumPw, PBKDF2_SALT, PBKDF2_ITERATIONS, AES_KEY_LEN, 'sha1'))
      }
    }
    keys.push(pbkdf2Sync('peanuts', PBKDF2_SALT, PBKDF2_ITERATIONS, AES_KEY_LEN, 'sha1'))
    if (keys.length > 1) {
      cachedMacAesKeys = keys
    }
    return keys
  }

  /**
   * 离线自解密兜底：将目标 Profile 的轻量 Cookie 文件复制到临时目录，
   * 用对应浏览器内核以 --headless=new about:blank 短启动 1 秒，通过浏览器级 CDP 拿到 100% 明文 Cookie 后立刻退出。
   * 优势：零 macOS 钥匙串密码弹窗、原生支持 Chrome 148/159 v10/v11 与 Windows v20 App-Bound 加密、不发送任何外部网络请求。
   */
  async function extractCookiesViaHeadlessBrowser(
    profileDir: string,
    candidateBinaries: string[]
  ): Promise<NormalizedTransferCookie[] | null> {
    const uniqueBins = Array.from(new Set(candidateBinaries.filter((b) => isExecutableFile(b))))
    if (uniqueBins.length === 0) return null

    let bestCookies: NormalizedTransferCookie[] | null = null
    let bestAuthCount = -1

    for (const bin of uniqueBins) {
      const tempProfile = await mkdtemp(join(tmpdir(), 'clouddock-cdp-sync-'))
      let child: ChildProcess | null = null
      try {
        await copyLightweightProfileForDecrypt(profileDir, tempProfile)
        const port = await findFreeLocalPort()
        child = spawn(
          bin,
          [
            `--user-data-dir=${tempProfile}`,
            `--remote-debugging-port=${port}`,
            '--headless=new',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
            '--disable-extensions',
            'about:blank'
          ],
          { stdio: 'ignore' }
        )

        let ready = false
        for (let i = 0; i < 24; i += 1) {
          if (child.exitCode !== null) break
          await new Promise((r) => setTimeout(r, 180))
          try {
            const resp = await fetch(`http://127.0.0.1:${port}/json/version`)
            if (resp.ok) {
              ready = true
              break
            }
          } catch {
            // retry until CDP binds
          }
        }

        if (ready) {
          // 给 Chromium NetworkService 留出 450ms 加载 SQLite CookieMonster
          await new Promise((r) => setTimeout(r, 450))
          const cookies = await fetchCookiesViaBrowserCdp(port, 3500)
          if (cookies && cookies.length > 0) {
            const authCnt = countGoogleAuthCookies(cookies)
            if (authCnt > bestAuthCount || (authCnt === bestAuthCount && cookies.length > (bestCookies?.length ?? 0))) {
              bestCookies = cookies
              bestAuthCount = authCnt
            }
            // 一旦已解出 Google 核心登录态 Cookie，立即命中返回，无需试下一个内核
            if (authCnt > 0) {
              return cookies
            }
          }
        }
      } catch {
        // try next binary
      } finally {
        if (child && child.exitCode === null) {
          try {
            child.kill('SIGTERM')
          } catch {
            // ignore
          }
          await new Promise((r) => setTimeout(r, 250))
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
        }
        await rm(tempProfile, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    return bestCookies
  }

  /** 修复版离线 SQLite 解密兜底（启用 readBigInts: true 彻底杜绝 expires_utc 64位时间戳 ERR_OUT_OF_RANGE 崩溃） */
  async function extractCookiesViaSqliteFallback(
    sourceDbPath: string
  ): Promise<NormalizedTransferCookie[]> {
    const tempDir = await mkdtemp(join(tmpdir(), 'clouddock-sync-ck-'))
    const tempDbPath = join(tempDir, 'Cookies')
    try {
      await copyFile(sourceDbPath, tempDbPath)
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const srcSide = `${sourceDbPath}${suffix}`
        if (existsSync(srcSide)) {
          await copyFile(srcSide, `${tempDbPath}${suffix}`).catch(() => undefined)
        }
      }

      const db = new DatabaseSync(tempDbPath, { readOnly: true, readBigInts: true })
      const rows = db
        .prepare(
          `SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, has_expires, samesite
           FROM cookies`
        )
        .all() as Array<{
        host_key: string
        name: string
        value: string
        encrypted_value: Uint8Array | null
        path: string
        expires_utc: bigint | number
        is_secure: bigint | number
        is_httponly: bigint | number
        has_expires: bigint | number
        samesite: bigint | number
      }>
      db.close()

      if (rows.length === 0) return []

      const aesKeys = await resolveMacAesKeys()
      const nowSec = Math.floor(Date.now() / 1000)
      const out: NormalizedTransferCookie[] = []

      for (const row of rows) {
        if (!row.host_key || !row.name) continue
        let val = row.value || ''
        if (!val && row.encrypted_value && row.encrypted_value.length > 0) {
          const decrypted = decryptMacCookieBytes(
            Buffer.from(row.encrypted_value),
            row.host_key,
            aesKeys
          )
          if (decrypted === null) continue
          val = decrypted
        }

        const hasExpires = Boolean(Number(row.has_expires))
        let expirationDate: number | undefined
        if (hasExpires && row.expires_utc) {
          const unixSec = Number(BigInt(row.expires_utc) / 1_000_000n) - WEBKIT_EPOCH_OFFSET_SEC
          if (unixSec <= nowSec) continue
          expirationDate = unixSec
        }

        const sameSite = mapChromeSameSite(Number(row.samesite))
        const isHostPrefix = row.name.startsWith('__Host-')
        const isSecurePrefix = row.name.startsWith('__Secure-')
        const secure =
          isHostPrefix || isSecurePrefix || sameSite === 'no_restriction'
            ? true
            : Boolean(Number(row.is_secure))

        out.push({
          name: row.name,
          value: val,
          domain: row.host_key,
          path: isHostPrefix ? '/' : row.path || '/',
          secure,
          httpOnly: Boolean(Number(row.is_httponly)),
          sameSite,
          expirationDate
        })
      }

      return out
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** 将标准化后的明文 Cookie 写入目标账号的 Electron 隔离分区并立即落盘 */
  async function writeCookiesToSessionPartition(
    sessionId: string,
    cookies: NormalizedTransferCookie[],
    opts?: { skipGoogleDomains?: boolean; replaceGoogleDomains?: boolean }
  ): Promise<{ importedCount: number; googleCookieCount: number; googleAuthCount: number; skippedCount: number }> {
    const targetSession = session.fromPartition(partitionFor(sessionId))
    let importedCount = 0
    let googleCookieCount = 0
    let googleAuthCount = 0
    let skippedCount = 0

    // 写入全新 Google 登录态前，先精准清空右侧分区内旧残留的 Google 域 Cookie（如过期的 OSID / SIDCC / LSID），
    // 防止新旧 Cookie 混杂导致 Google 服务端校验不一致而当场踢下线（微软云等非 Google 站点 Cookie 完整保留）
    if (opts?.replaceGoogleDomains && !opts?.skipGoogleDomains) {
      try {
        const existingCookies = await targetSession.cookies.get({})
        for (const old of existingCookies) {
          if (!old.domain || !old.name || !isGoogleDomain(old.domain)) continue
          const scheme = old.secure ? 'https' : 'http'
          const cleanHost = old.domain.replace(/^\.+/, '')
          if (!cleanHost) continue
          const cleanPath = (old.path || '/').startsWith('/') ? old.path || '/' : `/${old.path}`
          await targetSession.cookies
            .remove(`${scheme}://${cleanHost}${cleanPath}`, old.name)
            .catch(() => undefined)
        }
      } catch {
        // 清理旧 Google Cookie 失败不阻断写入
      }
    }

    for (const c of cookies) {
      if (!c.name || !c.domain) {
        skippedCount += 1
        continue
      }
      if (opts?.skipGoogleDomains && isGoogleDomain(c.domain)) {
        skippedCount += 1
        continue
      }
      const isHostPrefix = c.name.startsWith('__Host-')
      const isSecurePrefix = c.name.startsWith('__Secure-')
      const secure =
        isHostPrefix || isSecurePrefix || c.sameSite === 'no_restriction' ? true : c.secure
      const path = isHostPrefix ? '/' : c.path || '/'
      const details: CookiesSetDetails = {
        url: buildCookieUrl(c.domain, path),
        name: c.name,
        value: c.value,
        path,
        secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite
      }
      // 仅对以 '.' 开头的域名 Cookie 传 domain；Host-only 与 __Host-* 必须省略 domain
      if (c.domain.startsWith('.') && !isHostPrefix) {
        details.domain = c.domain
      }
      if (c.expirationDate !== undefined) {
        details.expirationDate = c.expirationDate
      }

      try {
        await targetSession.cookies.set(details)
        importedCount += 1
        if (isGoogleDomain(c.domain)) {
          googleCookieCount += 1
          if (GOOGLE_AUTH_COOKIE_NAMES.has(c.name) && c.value.length > 0) {
            googleAuthCount += 1
          }
        }
      } catch {
        skippedCount += 1
      }
    }

    await targetSession.cookies.flushStore()
    return { importedCount, googleCookieCount, googleAuthCount, skippedCount }
  }

  /**
   * 将外置「C++ 指纹内核」或「正版 Chrome」中的 Google 登录态同步回左侧对应隔离分区：
   * 1. 优先通过正在运行的外部浏览器 CDP 实时无弹窗拉取（不用关闭外置窗口也能秒同步）；
   * 2. 其次读取刚关闭窗口前的最新内存明文快照；
   * 3. 离线兜底：扫描该账号全部外置目录（-fp / -chrome / 老目录），先用对应内核无头自解密（0 弹窗，通杀 v10/v11/v20），
   *    再兜底使用已修好 readBigInts 的 SQLite 解密。
   */
  async function syncExternalCookies(sessionId: string): Promise<SyncExternalCookiesResult> {
    try {
      let extracted: NormalizedTransferCookie[] | null = null
      let sourceLabel = ''
      let sourceKind: 'live_cdp' | 'recent_snapshot' | 'disk_offline' | null = null

      // 先检测右侧工作台当前是否已经存在活跃的 Google 登录态（用于防历史旧缓存误覆盖）
      let existingWbGoogleAuthCount = 0
      try {
        const wbExisting = await session.fromPartition(partitionFor(sessionId)).cookies.get({})
        existingWbGoogleAuthCount = wbExisting.filter(
          (c) =>
            Boolean(c.domain) &&
            isGoogleDomain(c.domain!) &&
            GOOGLE_AUTH_COOKIE_NAMES.has(c.name) &&
            c.value.length > 0
        ).length
      } catch {
        existingWbGoogleAuthCount = 0
      }

      // 策略 1：优先从当前仍在运行的外部浏览器通过浏览器级 CDP 实时拉取（无需关窗）
      const runningList = (activeExternalInstances.get(sessionId) ?? []).filter(
        (x) => x.child.exitCode === null && !x.child.killed
      )
      for (let i = runningList.length - 1; i >= 0; i -= 1) {
        const inst = runningList[i]
        const liveCookies = await fetchCookiesViaBrowserCdp(inst.cdpPort, 3000)
        if (liveCookies && liveCookies.length > 0) {
          inst.lastSnapshot = liveCookies
          inst.lastSnapshotAt = Date.now()
          lastExternalCookieCache.set(sessionId, {
            cookies: liveCookies,
            capturedAt: inst.lastSnapshotAt,
            engineName: inst.engineName
          })
          if (!extracted || countGoogleAuthCookies(liveCookies) > countGoogleAuthCookies(extracted)) {
            extracted = liveCookies
            sourceLabel = `${inst.engineName}（实时同步）`
            sourceKind = 'live_cdp'
          }
          if (countGoogleAuthCookies(liveCookies) > 0) break
        }
      }

      // 策略 2：若无运行中窗口，检查刚关闭前捕获的最新明文快照
      const cached = lastExternalCookieCache.get(sessionId)
      const diskCandidates = listProfileCandidatesForSession(sessionId)
      const newestDiskMtime = diskCandidates[0]?.mtimeMs ?? 0
      const isRecentSnapshot = Boolean(cached && Date.now() - cached.capturedAt <= 5 * 60 * 1000)

      if (
        (!extracted || countGoogleAuthCookies(extracted) === 0) &&
        cached &&
        cached.cookies.length > 0 &&
        (countGoogleAuthCookies(cached.cookies) > 0 || newestDiskMtime <= cached.capturedAt + 2000)
      ) {
        if (!extracted || countGoogleAuthCookies(cached.cookies) >= countGoogleAuthCookies(extracted)) {
          extracted = cached.cookies
          sourceLabel = `${cached.engineName}（退出前快照）`
          sourceKind = isRecentSnapshot ? 'recent_snapshot' : 'disk_offline'
        }
      }

      // 防旧目录误顶掉线锁：若右侧本来已经登录着谷歌，且当前既没有开着的外置窗口，也没有近 5 分钟内刚退出的新鲜快照，
      // 严禁去翻硬盘上陈旧/已被 Google 服务端吊销的历史外置目录覆写右侧活账号！
      if (
        existingWbGoogleAuthCount > 0 &&
        runningList.length === 0 &&
        sourceKind !== 'live_cdp' &&
        sourceKind !== 'recent_snapshot'
      ) {
        return {
          ok: true,
          sessionId,
          importedCount: 0,
          googleCookieCount: 0,
          skippedCount: 0,
          hint: '当前没有运行中或刚关闭的外置登录窗口，已自动保护右侧现有谷歌登录态（避免用历史旧缓存覆盖导致掉线）。如需重登，请先点「🔑 正版Chrome登录」'
        }
      }

      // 策略 3：离线目录扫描（仅在右侧尚未登录或无新鲜快照兜底时，兼容重启软件后的历史登录态恢复）
      if (!extracted || countGoogleAuthCookies(extracted) === 0) {
        if (diskCandidates.length === 0 && !extracted) {
          return {
            ok: false,
            sessionId,
            importedCount: 0,
            googleCookieCount: 0,
            skippedCount: 0,
            error:
              '未找到该账号的外置浏览器 Cookie 记录，请先点击「🔑 正版Chrome登录」或「🧬 C++指纹内核」并完成谷歌登录后再点同步'
          }
        }

        const configuredKernel = (deps.storage.getCached().settings.externalKernelPath || '').trim()
        const allAvailableBins = [
          configuredKernel,
          ...detectCandidateKernelPaths(),
          ...detectGenuineChromePaths()
        ].filter((p) => isExecutableFile(p))

        for (const cand of diskCandidates) {
          const meta = readProfileEngineMeta(cand.profileDir)
          const orderedBins = [
            ...(meta?.binaryPath ? [meta.binaryPath] : []),
            ...(cand.profileDir.endsWith('-chrome')
              ? [...detectGenuineChromePaths(), ...allAvailableBins]
              : allAvailableBins)
          ]

          // 3A：优先用对应内核无头自解密（0 钥匙串弹窗，通杀 macOS v10/v11 与 Windows v20）
          const cdpCookies = await extractCookiesViaHeadlessBrowser(cand.profileDir, orderedBins)
          if (cdpCookies && cdpCookies.length > 0) {
            if (!extracted || countGoogleAuthCookies(cdpCookies) > countGoogleAuthCookies(extracted)) {
              extracted = cdpCookies
              sourceLabel = meta?.engineName ? `${meta.engineName}（离线自解密）` : '外置内核（离线自解密）'
              sourceKind = 'disk_offline'
            }
            if (countGoogleAuthCookies(cdpCookies) > 0) break
          }

          // 3B：兜底使用已修复 64 位时间戳的 SQLite 离线解密
          const sqlCookies = await extractCookiesViaSqliteFallback(cand.cookieDbPath).catch(
            () => [] as NormalizedTransferCookie[]
          )
          if (sqlCookies.length > 0) {
            if (!extracted || countGoogleAuthCookies(sqlCookies) > countGoogleAuthCookies(extracted)) {
              extracted = sqlCookies
              sourceLabel = '外置内核（SQLite 解密）'
              sourceKind = 'disk_offline'
            }
            if (countGoogleAuthCookies(sqlCookies) > 0) break
          }
        }
      }

      if (!extracted || extracted.length === 0) {
        return {
          ok: false,
          sessionId,
          importedCount: 0,
          googleCookieCount: 0,
          skippedCount: 0,
          error:
            '未能在外置浏览器中读取到有效 Cookie（请确认已在弹出的 Chrome 或 C++ 指纹内核里完成登录；也可先保持外置窗口打开状态下再点一次「🔄 同步登录态」）'
        }
      }

      // 回传反向保护锁：若右侧工作台原本已登录 Google，而外置浏览器里没有有效 Google 登录态（0 条核心凭证），
      // 严禁把外置的空/已退出 Google Cookie 覆盖写回工作台导致原账号掉线！
      const extGoogleAuthCount = countGoogleAuthCookies(extracted)
      const protectWorkbenchGoogle = existingWbGoogleAuthCount > 0 && extGoogleAuthCount === 0

      // 防双端并发互踢：拿到有效 Google 登录态后，先优雅关闭仍在运行的外置浏览器（再写入右侧刷新），
      // 避免外置 Chrome 与右侧工作台同时拿着同一份 SID/1PSIDTS/SIDCC 轮换刷新触发 Google 服务端吊销会话！
      let autoClosedExternal = false
      if (extGoogleAuthCount > 0 && runningList.length > 0) {
        autoClosedExternal = true
        await Promise.all(
          runningList.map(async (inst) => {
            inst.syncDispatched = true
            inst.closingAfterWindowClose = true
            if (inst.pollTimer) {
              clearInterval(inst.pollTimer)
              inst.pollTimer = null
            }
            if (inst.child.exitCode !== null || inst.child.killed) return
            await closeExternalBrowserViaCdp(inst.cdpPort, 1800).catch(() => false)
            await new Promise<void>((resolve) => {
              if (inst.child.exitCode !== null || inst.child.killed) {
                resolve()
                return
              }
              let done = false
              const finish = (): void => {
                if (done) return
                done = true
                clearTimeout(termTimer)
                clearTimeout(giveUpTimer)
                resolve()
              }
              inst.child.once('exit', finish)
              const termTimer = setTimeout(() => {
                try {
                  if (inst.child.exitCode === null && !inst.child.killed) inst.child.kill('SIGTERM')
                } catch {
                  // ignore
                }
              }, 900)
              const giveUpTimer = setTimeout(finish, 1600)
            })
          })
        )
      }

      const { importedCount, googleCookieCount, googleAuthCount, skippedCount } =
        await writeCookiesToSessionPartition(sessionId, extracted, {
          skipGoogleDomains: protectWorkbenchGoogle,
          replaceGoogleDomains: extGoogleAuthCount > 0 && !protectWorkbenchGoogle
        })

      if (protectWorkbenchGoogle) {
        return {
          ok: true,
          sessionId,
          importedCount,
          googleCookieCount: 0,
          skippedCount,
          hint:
            importedCount > 0
              ? `外置窗口未登录 Google，已自动保护右侧原有 Google 登录态不被覆盖（仅同步 ${importedCount} 条非 Google 站点 Cookie）`
              : '外置窗口尚未登录 Google，已自动保护右侧原有 Google 登录态（未做覆盖）'
        }
      }

      if (importedCount === 0) {
        return {
          ok: false,
          sessionId,
          importedCount: 0,
          googleCookieCount: 0,
          skippedCount,
          error: 'Cookie 写入工作台分区失败，请重试或改用「🍪 导入Cookie」'
        }
      }

      const closeTip = autoClosedExternal ? '（已自动关闭外置窗口防止双端互踢）' : ''

      return {
        ok: true,
        sessionId,
        importedCount,
        googleCookieCount,
        skippedCount,
        hint:
          googleAuthCount > 0
            ? `同步成功 [${sourceLabel}]：已清理旧残留并写入 ${importedCount} 条 Cookie（含 ${googleAuthCount} 条 Google 核心登录态），正在自动进入免登页面${closeTip}`
            : googleCookieCount > 0
              ? `已同步 ${importedCount} 条 Cookie（含 ${googleCookieCount} 条 Google 站点记录，但未检测到已登录凭证 SID/SAPISID，请确认外置浏览器中已完成密码登录）`
              : `已同步 ${importedCount} 条 Cookie，但尚未检测到 Google 登录态，请确认已在外置浏览器中完成登录`
      }
    } catch (error) {
      return {
        ok: false,
        sessionId,
        importedCount: 0,
        googleCookieCount: 0,
        skippedCount: 0,
        error: `同步登录态异常：${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  /** 支持直接粘贴 JSON Cookie 数组（Cookie-Editor / EditThisCookie / AdsPower 导出）或 Netscape cookies.txt */
  async function importRawCookies(
    payload: ImportRawCookiesPayload
  ): Promise<ImportRawCookiesResult> {
    const sessionId = payload?.sessionId
    const rawText = (payload?.rawText || '').trim()
    if (!sessionId || !rawText) {
      return { ok: false, sessionId: sessionId || '', importedCount: 0, failedCount: 0, error: '粘贴内容为空' }
    }

    const parsedList: Array<{
      name: string
      value: string
      domain: string
      path: string
      secure: boolean
      httpOnly: boolean
      sameSite?: unknown
      expirationDate?: number
    }> = []

    if (rawText.startsWith('[') || rawText.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawText) as unknown
        const arr = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).cookies)
            ? ((parsed as Record<string, unknown>).cookies as unknown[])
            : [parsed]
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const name = typeof rec.name === 'string' ? rec.name.trim() : ''
          const value = typeof rec.value === 'string' ? rec.value : String(rec.value ?? '')
          const domain = typeof rec.domain === 'string' && rec.domain.trim() ? rec.domain.trim() : '.google.com'
          if (!name) continue
          const expRaw = rec.expirationDate ?? rec.expires ?? rec.expiry
          const expNum = typeof expRaw === 'number' && Number.isFinite(expRaw) && expRaw > 0 ? expRaw : undefined
          parsedList.push({
            name,
            value,
            domain,
            path: typeof rec.path === 'string' && rec.path ? rec.path : '/',
            secure: Boolean(rec.secure ?? true),
            httpOnly: Boolean(rec.httpOnly ?? false),
            sameSite: rec.sameSite,
            expirationDate: expNum && expNum > 1e12 ? Math.floor(expNum / 1000) : expNum
          })
        }
      } catch (err) {
        return {
          ok: false,
          sessionId,
          importedCount: 0,
          failedCount: 0,
          error: `JSON 格式解析失败：${err instanceof Error ? err.message : String(err)}`
        }
      }
    } else if (rawText.includes('\t')) {
      // Netscape cookies.txt 格式
      for (const rawLine of rawText.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        const cols = line.split('\t')
        if (cols.length < 7) continue
        const [domain, , path, secureStr, expStr, name, ...restVal] = cols
        const expNum = Number(expStr)
        parsedList.push({
          name: name.trim(),
          value: restVal.join('\t'),
          domain: domain.trim(),
          path: path.trim() || '/',
          secure: secureStr.toUpperCase() === 'TRUE',
          httpOnly: false,
          expirationDate: Number.isFinite(expNum) && expNum > 0 ? expNum : undefined
        })
      }
    } else {
      // Raw Cookie header: SID=...; HSID=...
      const cleaned = rawText.replace(/^cookie:\s*/i, '')
      for (const part of cleaned.split(';')) {
        const eq = part.indexOf('=')
        if (eq <= 0) continue
        const name = part.slice(0, eq).trim()
        const value = part.slice(eq + 1).trim()
        if (!name) continue
        parsedList.push({
          name,
          value,
          domain: '.google.com',
          path: '/',
          secure: true,
          httpOnly: false
        })
      }
    }

    if (parsedList.length === 0) {
      return {
        ok: false,
        sessionId,
        importedCount: 0,
        failedCount: 0,
        error: '未识别到有效 Cookie 条目，支持 Cookie-Editor JSON 数组、Netscape txt 或 Cookie 请求头'
      }
    }

    const cdpParams: CdpCookieParam[] = []
    for (const c of parsedList) {
      const sameSite = mapChromeSameSite(c.sameSite)
      const isHostPrefix = c.name.startsWith('__Host-')
      const secure =
        sameSite === 'no_restriction' || c.name.startsWith('__Secure-') || isHostPrefix
          ? true
          : c.secure
      const cookiePath = isHostPrefix ? '/' : c.path || '/'
      const cleanHost = c.domain.replace(/^\.+/, '')
      if (!cleanHost) continue
      const param: CdpCookieParam = {
        name: c.name,
        value: c.value,
        url: `${secure ? 'https' : 'http'}://${cleanHost}${cookiePath.startsWith('/') ? cookiePath : `/${cookiePath}`}`,
        path: cookiePath,
        secure,
        httpOnly: c.httpOnly
      }
      if (c.domain.startsWith('.') && !isHostPrefix) {
        param.domain = c.domain
      }
      const mappedSameSite = sameSite ? mapElectronSameSiteToCdp(sameSite) : undefined
      if (mappedSameSite) param.sameSite = mappedSameSite
      if (c.expirationDate !== undefined) param.expires = c.expirationDate
      cdpParams.push(param)
    }

    const writeCdpBatch = async (port: number): Promise<number> => {
      const count = await withBrowserCdp(
        port,
        async (send) => {
          let okCnt = 0
          for (let i = 0; i < cdpParams.length; i += 40) {
            const chunk = cdpParams.slice(i, i + 40)
            try {
              await send('Storage.setCookies', { cookies: chunk })
              okCnt += chunk.length
            } catch {
              for (const one of chunk) {
                try {
                  await send('Storage.setCookies', { cookies: [one] })
                  okCnt += 1
                } catch {
                  // skip single bad cookie
                }
              }
            }
          }
          return okCnt
        },
        10_000
      )
      return count ?? 0
    }

    const importedCount = await withSessionProfileLock(sessionId, async () => {
      await preemptHeadlessHolders(sessionId)
      const running = getRunningInstance(sessionId)
      if (running) {
        return writeCdpBatch(running.cdpPort)
      }
      const resolved = resolveKernelBinaryForSession(sessionId, 'auto')
      if (!resolved.binaryPath) {
        return -1
      }
      mkdirSync(resolved.profileDir, { recursive: true })
      const cdpPort = await findFreeLocalPort()
      const child = spawn(
        resolved.binaryPath,
        [
          `--user-data-dir=${resolved.profileDir}`,
          `--remote-debugging-port=${cdpPort}`,
          '--headless=new',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-gpu',
          'about:blank'
        ],
        { detached: false, stdio: 'ignore' }
      )
      try {
        const cnt = await writeCdpBatch(cdpPort)
        await waitAndTerminateHeadlessChild(cdpPort, child)
        return cnt
      } finally {
        await waitAndTerminateHeadlessChild(cdpPort, child)
      }
    })

    if (importedCount === -1) {
      const resolved = resolveKernelBinaryForSession(sessionId, 'auto')
      return {
        ok: false,
        sessionId,
        importedCount: 0,
        failedCount: cdpParams.length,
        error: resolved.error || '未检测到可用真内核浏览器'
      }
    }

    const failedCount = Math.max(0, cdpParams.length - importedCount)
    return {
      ok: importedCount > 0,
      sessionId,
      importedCount,
      failedCount,
      error: importedCount === 0 ? '全部 Cookie 写入失败，请检查域名和格式' : undefined
    }
  }

  async function launchExternal(
    payload: LaunchExternalBrowserPayload
  ): Promise<LaunchExternalBrowserResult> {
    const sessionId = payload?.sessionId
    if (!sessionId) {
      return { ok: false, error: '缺少目标账号 sessionId' }
    }
    return withSessionProfileLock(sessionId, () => launchExternalLocked(sessionId, payload))
  }

  async function launchExternalLocked(
    sessionId: string,
    payload: LaunchExternalBrowserPayload
  ): Promise<LaunchExternalBrowserResult> {
    // 若后台无头采集正占用同一账号的 Profile 目录，先优雅停止无头进程释放 SingletonLock，确保前台打开必弹可见窗口
    await preemptHeadlessHolders(sessionId)
    const mode = payload.mode ?? 'auto'

    // 1. 检查硬熔断：严禁外置内核在开启硬熔断且未绑在线代理时裸奔直连
    const { proxy, killSwitchEnabled } = deps.proxyPool.resolveSessionUpstream(sessionId)
    if (killSwitchEnabled && (!proxy || !proxy.enabled || proxy.status === 'offline')) {
      return {
        ok: false,
        error: '硬熔断保护：该账号尚未绑定在线代理 IP，已阻止启动外置浏览器（请先点击自动匹配或绑定一条代理 IP）'
      }
    }

    // 2. 按账号 kernelMode 或全局默认内核（默认 C++ 指纹内核 FingerprintChromium）解析真内核与独立存档目录
    const resolvedKernel = resolveKernelBinaryForSession(sessionId, mode)
    if (!resolvedKernel.binaryPath) {
      return {
        ok: false,
        needKernelSetup: resolvedKernel.needKernelSetup ?? true,
        error: resolvedKernel.error || '未检测到可用真内核浏览器，请前往「设置」配置路径'
      }
    }

    const { binaryPath, isFpKernel, kernelMode, engineName, profileDir } = resolvedKernel
    mkdirSync(profileDir, { recursive: true })
    writeProfileEngineMeta(profileDir, { binaryPath, engineName, mode })

    const db = deps.storage.getCached()
    const env = getSessionEnv(sessionId)

    // 首次升级零丢失平滑迁移：若该真内核目录尚未迁移且本身为空白新库，而旧版 Electron 分区里留有历史 Cookie，
    // 自动一次性安全迁入（旧内嵌 Electron 已退役，且已禁用 DBSC 硬件锁，不再存在双端并发互踢）
    const legacyMigrationMarker = join(profileDir, '.clouddock-migrated-legacy-v1')
    const hasExistingCookieDb = Boolean(findCookieDbInProfile(profileDir))
    let legacyCookiesToMigrate: Electron.Cookie[] = []
    if (!existsSync(legacyMigrationMarker) && !hasExistingCookieDb) {
      try {
        const targetSes = session.fromPartition(partitionFor(sessionId))
        const allLegacy = await targetSes.cookies.get({})
        if (allLegacy.length > 0) {
          legacyCookiesToMigrate = allLegacy
        } else {
          writeFileSync(legacyMigrationMarker, String(Date.now()), 'utf8')
        }
      } catch {
        legacyCookiesToMigrate = []
      }
    }

    // 启动网址解析优先级（关闭时是什么页面，再次打开就是什么页面；绝不复活已删旧页，也不强制重置回默认页）：
    // 1. 若有显式传入的 payload.urls（例如快捷网址/外部直达）：在已有上次记忆页面基础上追加该网址（无记忆则直接打开该网址）
    // 2. 该真内核 Profile 关闭前真实留着的标签页快照（.clouddock-last-tabs.json）：
    //    - 关窗前留着哪些网页 → 下次原封不动打开哪些网页；
    //    - 关窗前已手动把全部网页关到只剩新标签页（urls: []） → 下次只开干净新标签页，不强塞默认页；
    // 3. 首次打开该账号的新环境（尚无 .clouddock-last-tabs.json）：才使用账号专属 startupUrls 或全局 defaultStartupUrls。
    const metaStartup = db.accountMeta[sessionId]?.startupUrls
    const accountDefaultUrls = Array.isArray(metaStartup)
      ? dedupeRestorableUrls(metaStartup)
      : dedupeRestorableUrls(db.settings.defaultStartupUrls)

    const sanitizedInputUrls = dedupeRestorableUrls(payload.urls)
    const savedTabs = readSavedProfileTabs(profileDir)
    const urls =
      sanitizedInputUrls.length > 0
        ? savedTabs.exists && savedTabs.urls.length > 0
          ? dedupeRestorableUrls([...savedTabs.urls, ...sanitizedInputUrls])
          : sanitizedInputUrls
        : savedTabs.exists
          ? savedTabs.urls
          : accountDefaultUrls

    const wantProxyMode: 'bridged' | 'direct' = proxy || killSwitchEnabled ? 'bridged' : 'direct'

    // 若同一账号此前用另一种内核打开了旧实例（例如从正版 Chrome 切到了 C++ 指纹内核），
    // 先安全关闭不同 profileDir 的旧实例，严格保证单账号同一时间最多仅 1 个真内核运行，杜绝双内核并发互踢！
    const otherProfileInstances = (activeExternalInstances.get(sessionId) ?? []).filter(
      (x) => x.profileDir !== profileDir && x.child.exitCode === null && !x.child.killed
    )
    if (otherProfileInstances.length > 0) {
      await Promise.all(otherProfileInstances.map((other) => terminateExternalInstance(other)))
      broadcastRunningChanged()
    }

    // 若同一账号同一内核的真实浏览器窗口当前仍在运行：
    // - 代理路由一致（或原为 bridged 现切为直连——本地桥已支持直连透明转发）：直接聚焦置顶（若有显式传入 urls 则顺手新开标签）；
    // - 若原为「直连（未带 --proxy-server）」而现在已绑代理/开启熔断：严禁复用以防漏本机 IP，先安全关闭旧进程再带新代理桥重开！
    const liveSameProfile = (activeExternalInstances.get(sessionId) ?? []).find(
      (x) => x.profileDir === profileDir && x.child.exitCode === null && !x.child.killed
    )
    if (liveSameProfile) {
      const proxyUpgradeRequired =
        liveSameProfile.launchedProxyMode === 'direct' && wantProxyMode === 'bridged'
      const mustWaitExit = proxyUpgradeRequired || liveSameProfile.closingAfterWindowClose
      if (!mustWaitExit) {
        liveSameProfile.emptyPagePolls = 0
        liveSameProfile.lastFocusedAt = Date.now()
        lastExplicitFocusAt = liveSameProfile.lastFocusedAt
        broadcastRunningChanged()
        if (splitDockActive) {
          const rightBounds = computeSplitRightBounds()
          if (rightBounds) {
            await setCdpWindowBounds(liveSameProfile.cdpPort, rightBounds).catch(() => false)
          } else {
            await restoreAndFocusCdpWindow(liveSameProfile.cdpPort).catch(() => false)
          }
        } else {
          await restoreAndFocusCdpWindow(liveSameProfile.cdpPort).catch(() => false)
        }
        if (sanitizedInputUrls.length > 0) {
          for (const u of sanitizedInputUrls) {
            await createCdpTab(liveSameProfile.cdpPort, u, { activate: true })
          }
        }
        if (isFpKernel && !existsSync(join(profileDir, DEFAULT_GOOGLE_SEARCH_MARKER))) {
          void ensureDefaultGoogleSearchForFpProfile(liveSameProfile.cdpPort, profileDir)
        }
        void activateAndSyncSplitDockWindow(sessionId, liveSameProfile.child.pid)
        let localProxyPort: number | undefined
        if (wantProxyMode === 'bridged') {
          localProxyPort =
            liveSameProfile.launchedProxyPort ?? (await deps.proxyBridge.ensureLocalPort(sessionId))
        }
        return {
          ok: true,
          pid: liveSameProfile.child.pid,
          cdpPort: liveSameProfile.cdpPort,
          localProxyPort,
          profileDir,
          fingerprintSeedInt: env.fingerprintSeedInt,
          engineName,
          kernelMode,
          autoSyncOnExit: false,
          pushedCookieCount: 0,
          reusedExisting: true
        }
      } else {
        await terminateExternalInstance(liveSameProfile)
      }
    }

    // 分配本地回环 CDP 端口（仅绑定 127.0.0.1，日常浏览 0 附加网页 Runtime，仅在触发 2FA/地址填入或自动化任务时按需使用）
    const cdpPort = await findFreeLocalPort()

    const args: string[] = [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      `--lang=${env.locale}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-crash-restore-bubble',
      '--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials,DeviceBoundSessionsFederatedRegistration,PersistDeviceBoundSessions'
    ]

    // C++ 指纹内核附加完整底层硬件指纹与代理地区时区/语言；正版 Chrome 保持原生纯净
    if (isFpKernel) {
      args.push(
        `--fingerprint=${env.fingerprintSeedInt}`,
        `--fingerprint-platform=${process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'}`,
        '--fingerprint-brand=Chrome',
        `--accept-lang=${env.acceptLanguage.split(',')[0] || env.locale}`,
        `--timezone=${env.timezone}`
      )
    }

    if (env.webrtcBlocked) {
      if (isFpKernel) args.push('--disable-non-proxied-udp')
      args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
    }

    let localProxyPort: number | undefined
    if (proxy || killSwitchEnabled) {
      localProxyPort = await deps.proxyBridge.ensureLocalPort(sessionId)
      args.push(
        `--proxy-server=http://127.0.0.1:${localProxyPort}`,
        '--proxy-bypass-list=<-loopback>',
        '--disable-quic'
      )
      // 默认统一关闭 --host-resolver-rules，彻底消除 C++ 指纹内核与正版 Chrome 顶栏的「不受支持的命令行标记」灰条提示
      // （本机代理桥已走 SOCKS5 RFC 1928 / HTTP CONNECT 远端 DNS 解析，并叠加 --dns-prefetch-disable + 禁 QUIC + 禁 WebRTC UDP 防泄漏；
      //  如需叠加命令行级严格 DNS 拦截，可在设置页手动开启）
      if (db.settings.strictDnsOnGenuineChrome) {
        args.push('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1')
      } else {
        args.push('--dns-prefetch-disable')
      }
    }

    const splitRightBounds = splitDockActive ? computeSplitRightBounds() : null
    if (splitRightBounds) {
      args.push(
        `--window-position=${Math.round(splitRightBounds.left)},${Math.round(splitRightBounds.top)}`,
        `--window-size=${Math.max(520, Math.round(splitRightBounds.width))},${Math.max(420, Math.round(splitRightBounds.height))}`
      )
    }

    // 启动前确保 Chromium Preferences 为正常退出 + 不启用内置崩溃恢复，避免 Chromium 自行复活已手动关掉的历史标签
    ensureCleanChromiumStartupPrefs(profileDir)

    const shouldMigrateLegacy = legacyCookiesToMigrate.length > 0
    if (shouldMigrateLegacy) {
      args.push('about:blank')
    } else if (urls.length > 0) {
      args.push(...urls)
    }

    try {
      const child = spawn(binaryPath, args, {
        detached: false,
        stdio: 'ignore'
      })
      attachMainWindowFocusSync(deps.getMainWindow?.())
      lastExplicitFocusAt = Date.now()
      const launchGen = ++macActivationGen
      if (splitRightBounds) {
        // 既有 Profile 可能在 Default/Preferences 里记住了上次的窗口坐标，贴齐右侧后合并执行单次置顶与隐藏后台窗
        void applySplitBoundsWithRetry(cdpPort, splitRightBounds).finally(() => {
          if (macActivationGen !== launchGen) return
          void activateAndSyncSplitDockWindow(sessionId, child.pid)
        })
      } else {
        activateProcessWindowOnMac(child.pid)
      }

      const launchedAt = Date.now()
      const inst: ActiveExternalInstance = {
        sessionId,
        mode: isFpKernel ? 'external_kernel' : 'google_login',
        kernelMode,
        engineName,
        binaryPath,
        profileDir,
        cdpPort,
        launchedProxyMode: wantProxyMode,
        launchedProxyPort: localProxyPort,
        launchedAt,
        lastFocusedAt: launchedAt,
        child,
        pollTimer: null,
        lastSnapshot: [],
        lastSnapshotAt: 0,
        hasSeenPageTarget: false,
        emptyPagePolls: 0,
        closingAfterWindowClose: false,
        syncDispatched: true,
        initialExpectedUrls: [...urls],
        lastSavedTabsKey: savedTabs.exists ? savedTabs.urls.join('\n') : null
      }

      let pushedCookieCount = 0
      if (shouldMigrateLegacy) {
        const pushed = await pushCookiesAndOpenUrlsViaBrowserCdp({
          port: cdpPort,
          workbenchCookies: legacyCookiesToMigrate,
          urlsToOpen: urls.length > 0 ? urls : ['chrome://newtab'],
          closeInitialBlank: true,
          includeGoogleDomains: true
        })
        if (pushed) {
          pushedCookieCount = pushed.pushedCount
          if (pushed.openedUrls > 0) {
            inst.hasSeenPageTarget = true
          }
          try {
            writeFileSync(legacyMigrationMarker, String(Date.now()), 'utf8')
          } catch {
            // ignore
          }
        }
      }

      if (isFpKernel && !existsSync(join(profileDir, DEFAULT_GOOGLE_SEARCH_MARKER))) {
        void ensureDefaultGoogleSearchForFpProfile(cdpPort, profileDir)
      }

      // 轻量级窗口存活与标签快照同步（仅本地回环 /json/list，0 网页附加、0% CPU 开销）：
      // 1. 每 2 秒静默记录当前真正打开的标签页到 .clouddock-last-tabs.json（仅内容变化时落盘），确保关闭什么页面再开就是什么页面；
      // 2. macOS 点红叉关闭全部浏览器窗口（连续 2 次可见 page 归 0）后自动优雅退出空壳进程并保留关窗前的页面快照。
      let pollInFlight = false
      inst.pollTimer = setInterval(() => {
        if (pollInFlight || inst.closingAfterWindowClose || child.exitCode !== null || child.killed) {
          return
        }
        pollInFlight = true
        void listCdpPageTargets(cdpPort, 1500)
          .then((pages) => {
            if (inst.closingAfterWindowClose) return
            if (pages.length > 0) {
              inst.hasSeenPageTarget = true
              inst.emptyPagePolls = 0
              recordLiveTabsForInstance(inst, pages)
              return
            }
            if (inst.hasSeenPageTarget) {
              inst.emptyPagePolls += 1
              if (inst.emptyPagePolls >= 2) {
                void terminateExternalInstance(inst)
              }
            }
          })
          .finally(() => {
            pollInFlight = false
          })
      }, 1200)
      inst.pollTimer.unref?.()

      const existingList = activeExternalInstances.get(sessionId) ?? []
      activeExternalInstances.set(sessionId, [...existingList, inst])
      broadcastRunningChanged()

      child.once('exit', () => {
        if (inst.pollTimer) {
          clearInterval(inst.pollTimer)
          inst.pollTimer = null
        }
        const curList = (activeExternalInstances.get(sessionId) ?? []).filter((x) => x !== inst)
        if (curList.length > 0) activeExternalInstances.set(sessionId, curList)
        else activeExternalInstances.delete(sessionId)
        const remaining = listRunning()
        broadcastRunningChanged()
        // 单显联动模式下关闭当前右侧窗口时，自动把后台保活的下一个运行中账号窗口显现出来（体验如同关闭标签页自动回退到上一个）
        if (!closingAllInProgress && splitDockActive && isSingleFocusSplitEnabled() && remaining.length > 0) {
          void focusExternal(remaining[0].sessionId).catch(() => false)
        }
      })

      return {
        ok: true,
        pid: child.pid,
        cdpPort,
        localProxyPort,
        profileDir,
        fingerprintSeedInt: env.fingerprintSeedInt,
        engineName,
        kernelMode,
        autoSyncOnExit: false,
        pushedCookieCount
      }
    } catch (error) {
      return {
        ok: false,
        error: `启动 ${engineName} 失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  async function toggleTranslatePage(
    preferredSessionId?: string | null
  ): Promise<ToggleTranslateExternalPageResult> {
    const preferred = preferredSessionId?.trim() || null
    const runningList = preferred ? listRunning() : await syncFrontmostExternal()
    const target =
      (preferred ? runningList.find((x) => x.sessionId === preferred) : null) ??
      runningList[0] ??
      null
    if (!target) {
      return {
        ok: false,
        error: '当前没有运行中的右侧真内核浏览器，请先在左侧点击账号打开网页'
      }
    }

    const useProxyRoute = target.launchedProxyMode === 'bridged'
    if (useProxyRoute) {
      await deps.proxyBridge.applyForSession(target.sessionId).catch(() => undefined)
    }

    const targetSes = useProxyRoute ? session.fromPartition(partitionFor(target.sessionId)) : null
    const fetcher: TranslateHttpFetcher = async (url, init) => {
      const safeInit: RequestInit = {
        ...init,
        credentials: 'omit',
        signal: AbortSignal.timeout(9000)
      }
      if (targetSes) {
        try {
          const resp = await targetSes.fetch(url, safeInit)
          if (resp.ok) {
            const ct = (resp.headers.get('content-type') || '').toLowerCase()
            if (ct.includes('json') || ct.includes('javascript') || !ct.includes('text/html')) {
              return resp
            }
          }
        } catch {
          // 翻译接口为无 Cookie 纯文本请求，代理偶发限流/超时时平滑降级到本机网络保证翻译可用
        }
      }
      const fallbackResp = await net.fetch(url, safeInit)
      if (!fallbackResp.ok) {
        throw new Error(`HTTP ${fallbackResp.status}`)
      }
      const ct = (fallbackResp.headers.get('content-type') || '').toLowerCase()
      if (ct.includes('text/html')) {
        throw new Error(`翻译接口返回验证拦截页 (${fallbackResp.status})`)
      }
      return fallbackResp
    }

    return toggleTranslateCdpBrowser({
      cdpPort: target.cdpPort,
      sessionId: target.sessionId,
      fetcher,
      targetLang: 'zh-CN'
    })
  }

  function registerIpc(): void {
    ipcMain.handle(ANTI_LEAK_CHANNELS.getSessionEnv, (e, sessionId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return getSessionEnv(sessionId)
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.inspectKernel, (e, customPath?: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return inspectKernel(customPath)
    })
    ipcMain.handle(
      ANTI_LEAK_CHANNELS.launchExternal,
      (e, payload: LaunchExternalBrowserPayload) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return launchExternal(payload)
      }
    )
    ipcMain.handle(ANTI_LEAK_CHANNELS.listRunning, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return listRunning()
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.syncFrontmost, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return syncFrontmostExternal()
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.closeExternal, (e, sessionId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return closeExternal(sessionId)
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.closeAllExternal, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return closeAllExternal()
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.focusExternal, (e, sessionId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return focusExternal(sessionId)
    })
    ipcMain.handle(
      ANTI_LEAK_CHANNELS.openUrlInExternal,
      (e, payload: OpenUrlInExternalPayload) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return openUrlInExternal(payload)
      }
    )
    ipcMain.handle(
      ANTI_LEAK_CHANNELS.arrangeWindows,
      (e, mode: ArrangeExternalWindowsMode) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return arrangeWindows(mode)
      }
    )
    ipcMain.handle(
      ANTI_LEAK_CHANNELS.setSplitDock,
      (e, payload: { enabled: boolean; preferredSessionId?: string; persist?: boolean }) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return setSplitDock(
          Boolean(payload?.enabled),
          payload?.preferredSessionId,
          payload?.persist !== false
        )
      }
    )
    ipcMain.handle(ANTI_LEAK_CHANNELS.getSplitDock, (e) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return getSplitDock()
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.snapRightBrowser, (e, sessionId?: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return snapRightBrowser(sessionId)
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.migrateLegacyCookies, (e, sessionId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return migrateLegacyCookies(sessionId)
    })
    ipcMain.handle(ANTI_LEAK_CHANNELS.syncExternalCookies, (e, sessionId: string) => {
      assertMainWindowSender(e.sender, deps.getMainWindow)
      return syncExternalCookies(sessionId)
    })
    ipcMain.handle(
      ANTI_LEAK_CHANNELS.importRawCookies,
      (e, payload: ImportRawCookiesPayload) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return importRawCookies(payload)
      }
    )
    ipcMain.handle(
      ANTI_LEAK_CHANNELS.toggleTranslatePage,
      (e, preferredSessionId?: string | null) => {
        assertMainWindowSender(e.sender, deps.getMainWindow)
        return toggleTranslatePage(preferredSessionId)
      }
    )
  }

  return {
    attachGlobalWebContentsHook,
    getSessionEnv,
    applyForSession,
    applyAllLiveSessions,
    inspectKernel,
    launchExternal,
    listRunning,
    syncFrontmostExternal,
    getRunningInstance,
    closeExternal,
    closeAllExternal,
    focusExternal,
    openUrlInExternal,
    arrangeWindows,
    setSplitDock,
    getSplitDock,
    shouldStartInSplitDock,
    syncInitialSplitDockWindow,
    snapRightBrowser,
    migrateLegacyCookies,
    resolveHeadlessLaunchPlan,
    waitForSessionProfileIdle,
    registerHeadlessProfileHolder,
    cloneProfiles,
    onSessionsDeleted,
    syncExternalCookies,
    importRawCookies,
    toggleTranslatePage,
    registerIpc
  }
}
