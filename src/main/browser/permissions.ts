// 会话网页摄像头权限 broker：Electron 的站点权限 handler 挂在 Session 上，本模块按
// 「会话 + 安全 origin + video」维护仅本次应用运行有效的授权；操作系统权限仍属于应用
// 身份和物理设备，不伪装为会话级隔离。摄像头只支持纯视频请求；剪贴板仅放行写入
// （clipboard-sanitized-write——网页复制按钮所需，用户手势驱动的主动写入），剪贴板
// 读取与其余权限一律默认拒绝。

import { dialog, systemPreferences } from 'electron'
import type {
  BrowserWindow,
  MediaAccessPermissionRequest,
  MessageBoxOptions,
  Session,
  WebContents
} from 'electron'
import { collectorGate } from './recording/collectorGate'
import { t } from '../i18n'

type CameraDecision = 'allow' | 'deny'

interface DecisionOutcome {
  decision: CameraDecision
  /** 页面/会话在询问期间失效时不缓存，后续合法请求仍应重新询问。 */
  cache: boolean
}

interface SessionBinding {
  sessionId: string
  target: Session
  active: boolean
  decisions: Map<string, CameraDecision>
  pending: Map<string, Promise<boolean>>
}

interface CameraPermissionBroker {
  /** 为会话分区幂等安装权限策略；同一 sessionId/Session 重复调用不会重置运行期决定 */
  install: (sessionId: string, target: Session) => void
  /** 删除会话前封死权限请求并清理决定；不得恢复 Electron 的默认自动批准 handler */
  disposeSession: (sessionId: string) => void
}

interface CameraPermissionBrokerDeps {
  resolveSessionName: (sessionId: string) => Promise<string | null>
  resolveHostWindow: (webContents: WebContents) => BrowserWindow | null
}

/** 仅允许 Web 标准视为安全上下文的 HTTPS 与本机 localhost HTTP。 */
function secureOrigin(value: string): string | null {
  try {
    const parsed = new URL(value)
    if (parsed.username || parsed.password || parsed.origin === 'null') return null
    if (parsed.protocol === 'https:') return parsed.origin
    const loopback =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]'
    return parsed.protocol === 'http:' && loopback ? parsed.origin : null
  } catch {
    return null
  }
}

/** securityOrigin 一旦由 Electron 提供便是权威值；不能在其非法时降级到另一个 URL。 */
function requestOrigin(
  securityOrigin: string | undefined,
  requestingUrl: string | undefined
): string | null {
  if (securityOrigin !== undefined) return secureOrigin(securityOrigin)
  return requestingUrl ? secureOrigin(requestingUrl) : null
}

/** 采集器页 URL 判定（录屏线 A'）：file:// 协议 + 文件名 capturePage 前缀 .html 后缀
 * （dev 指源文件、打包指 out 资源，两者均匹配）；display-media handler 层承担零越权 */
function isRecordingCollectorUrl(url: string): boolean {
  if (!url.startsWith('file://')) return false
  const base = url.slice(url.lastIndexOf('/') + 1)
  return base.startsWith('capturePage') && base.endsWith('.html')
}

type PermissionKind = 'camera' | 'microphone' | 'media_av' | 'clipboard-read' | 'notifications' | 'geolocation'

const AUTO_ALLOW_PERMISSIONS = new Set<string>([
  'clipboard-sanitized-write',
  'clipboard-write',
  'fullscreen',
  'display-capture',
  'pointerLock',
  'keyboardLock',
  'storage-access',
  'top-level-storage-access',
  'window-management',
  'idle-detection',
  'persistent-storage',
  'background-sync',
  'mediaKeySystem',
  'screen-wake-lock',
  'local-fonts',
  'accessibility-events',
  'speaker-selection',
  'fileSystem',
  'local-network-access'
])

function isAutoAllowPermission(permission: string): boolean {
  return AUTO_ALLOW_PERMISSIONS.has(permission)
}

function classifyMediaRequest(details: MediaAccessPermissionRequest): PermissionKind | null {
  const types = Array.isArray(details.mediaTypes) ? details.mediaTypes : []
  const hasVideo = types.includes('video')
  const hasAudio = types.includes('audio')
  if (hasVideo && hasAudio) return 'media_av'
  if (hasVideo) return 'camera'
  if (hasAudio) return 'microphone'
  return null
}

function permissionLabelZh(kind: PermissionKind): string {
  switch (kind) {
    case 'camera':
      return '摄像头'
    case 'microphone':
      return '麦克风'
    case 'media_av':
      return '摄像头与麦克风'
    case 'clipboard-read':
      return '读取剪贴板内容'
    case 'notifications':
      return '桌面通知'
    case 'geolocation':
      return '地理位置（仅在确需时放行，注意防定位关联）'
  }
}

export function createCameraPermissionBroker(
  deps: CameraPermissionBrokerDeps
): CameraPermissionBroker {
  const bindings = new Map<string, SessionBinding>()

  function isCurrent(binding: SessionBinding): boolean {
    return binding.active && bindings.get(binding.sessionId) === binding
  }

  function hostWindow(webContents: WebContents): BrowserWindow | null {
    try {
      const win = deps.resolveHostWindow(webContents)
      return win && !win.isDestroyed() ? win : null
    } catch {
      return null
    }
  }

  async function showMessage(
    webContents: WebContents,
    options: MessageBoxOptions
  ): Promise<Electron.MessageBoxReturnValue> {
    const win = hostWindow(webContents)
    if (win) {
      try {
        return await dialog.showMessageBox(win, options)
      } catch {
        // 对话框创建前宿主窗恰好销毁时退回应用级对话框；授权判据不因定位失败放宽。
      }
    }
    return dialog.showMessageBox(options)
  }

  async function showSystemBlocked(
    webContents: WebContents,
    platform: 'darwin' | 'win32',
    status: string
  ): Promise<void> {
    console.warn(`[permissions] 摄像头被系统阻止（${platform}/${status}）`)
    // 对话框文案构造期经 t 取词（dialogs 命名空间；询问/阻止可能发生在语言切换前后，
    // 报错语言 = 对话框构造时语言）；OS 设置路径文案同为用户可见，一并入字典
    const path =
      platform === 'darwin'
        ? t('dialogs.camera.blockedPathMac')
        : t('dialogs.camera.blockedPathWindows')
    await showMessage(webContents, {
      type: 'warning',
      title: t('dialogs.camera.blockedTitle'),
      message: t('dialogs.camera.blockedMessage', { name: t('common.appName') }),
      detail: t('dialogs.camera.blockedDetail', { status, path }),
      buttons: [t('dialogs.camera.blockedButton')],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
  }

  async function ensureSystemMediaAccess(
    mediaType: 'camera' | 'microphone',
    webContents: WebContents,
    requestAlive: () => boolean
  ): Promise<boolean> {
    if (webContents.isDestroyed() || !requestAlive()) return false
    if (process.platform === 'darwin') {
      const status = systemPreferences.getMediaAccessStatus(mediaType)
      if (status === 'granted') return true
      if (status === 'not-determined') {
        try {
          const granted = await systemPreferences.askForMediaAccess(mediaType)
          if (granted) return true
          if (webContents.isDestroyed() || !requestAlive()) return false
          if (mediaType === 'camera') await showSystemBlocked(webContents, 'darwin', 'denied')
          return false
        } catch (error) {
          console.warn(`[permissions] 请求 macOS ${mediaType} 权限失败:`, error)
          if (webContents.isDestroyed() || !requestAlive()) return false
          if (mediaType === 'camera') await showSystemBlocked(webContents, 'darwin', 'unknown')
          return false
        }
      }
      if (webContents.isDestroyed() || !requestAlive()) return false
      if (mediaType === 'camera') await showSystemBlocked(webContents, 'darwin', status)
      return false
    }

    if (process.platform === 'win32') {
      const status = systemPreferences.getMediaAccessStatus(mediaType)
      if (status === 'denied' || status === 'restricted') {
        if (webContents.isDestroyed() || !requestAlive()) return false
        if (mediaType === 'camera') await showSystemBlocked(webContents, 'win32', status)
        return false
      }
      return true
    }

    return true
  }

  async function decide(
    binding: SessionBinding,
    webContents: WebContents,
    origin: string,
    kind: PermissionKind,
    requestAlive: () => boolean
  ): Promise<DecisionOutcome> {
    let sessionName: string | null = null
    try {
      sessionName = await deps.resolveSessionName(binding.sessionId)
    } catch (error) {
      console.warn(`[permissions] 读取会话 ${binding.sessionId} 名称失败，使用 id 回退:`, error)
    }
    if (!isCurrent(binding) || webContents.isDestroyed() || !requestAlive()) {
      return { decision: 'deny', cache: false }
    }

    const isCameraOnly = kind === 'camera'
    const result = await showMessage(webContents, {
      type: 'question',
      title: isCameraOnly ? t('dialogs.camera.requestTitle') : `站点权限请求 · ${permissionLabelZh(kind)}`,
      message: isCameraOnly
        ? t('dialogs.camera.requestMessage')
        : `网站请求使用「${permissionLabelZh(kind)}」权限`,
      detail: isCameraOnly
        ? t('dialogs.camera.requestDetail', {
            session: sessionName || binding.sessionId,
            origin
          })
        : `当前账号会话：${sessionName || binding.sessionId}\n请求来源：${origin}\n\n授权仅对当前账号会话本次运行生效。`,
      buttons: [t('dialogs.camera.requestDeny'), t('dialogs.camera.requestAllow')],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (!isCurrent(binding) || webContents.isDestroyed() || !requestAlive()) {
      return { decision: 'deny', cache: false }
    }
    if (result.response !== 1) return { decision: 'deny', cache: true }

    if (kind === 'camera' || kind === 'media_av') {
      const camOk = await ensureSystemMediaAccess('camera', webContents, requestAlive)
      if (!camOk || !isCurrent(binding) || webContents.isDestroyed() || !requestAlive()) {
        return { decision: 'deny', cache: false }
      }
    }
    if (kind === 'microphone' || kind === 'media_av') {
      const micOk = await ensureSystemMediaAccess('microphone', webContents, requestAlive)
      if (!micOk || !isCurrent(binding) || webContents.isDestroyed() || !requestAlive()) {
        return { decision: 'deny', cache: false }
      }
    }
    return { decision: 'allow', cache: true }
  }

  function resolveDecision(
    binding: SessionBinding,
    webContents: WebContents,
    origin: string,
    kind: PermissionKind,
    requestAlive: () => boolean
  ): Promise<boolean> {
    const decisionKey = `${origin}::${kind}`
    const cached = binding.decisions.get(decisionKey)
    if (cached) return Promise.resolve(cached === 'allow')

    const existing = binding.pending.get(decisionKey)
    if (existing) return existing

    const pending = decide(binding, webContents, origin, kind, requestAlive)
      .then((outcome) => {
        if (outcome.cache && isCurrent(binding)) {
          binding.decisions.set(decisionKey, outcome.decision)
        }
        return outcome.decision === 'allow' && isCurrent(binding)
      })
      .catch((error) => {
        console.warn(`[permissions] 会话 ${binding.sessionId} 的 ${kind} 授权流程失败:`, error)
        if (isCurrent(binding)) binding.decisions.set(decisionKey, 'deny')
        return false
      })
    binding.pending.set(decisionKey, pending)
    void pending.finally(() => {
      if (binding.pending.get(decisionKey) === pending) binding.pending.delete(decisionKey)
    })
    return pending
  }

  function install(sessionId: string, target: Session): void {
    const existing = bindings.get(sessionId)
    if (existing?.active && existing.target === target) return
    if (existing) existing.active = false

    const binding: SessionBinding = {
      sessionId,
      target,
      active: true,
      decisions: new Map(),
      pending: new Map()
    }
    bindings.set(sessionId, binding)

    target.setPermissionCheckHandler(
      (_webContents, permission, requestingOrigin, details): boolean => {
        // 原生非隐私交互能力放行（复制按钮、全屏、内嵌 iframe Cookie 存储访问、指针/键盘锁、窗口管理）
        if (isAutoAllowPermission(permission as string)) return true
        if (!isCurrent(binding)) return false

        const origin = requestOrigin(
          details.securityOrigin,
          details.requestingUrl ?? requestingOrigin
        )
        if (!origin) return false

        if (permission === 'media') {
          if (details.mediaType === 'video') {
            return (
              binding.decisions.get(`${origin}::camera`) === 'allow' ||
              binding.decisions.get(`${origin}::media_av`) === 'allow'
            )
          }
          if (details.mediaType === 'audio') {
            return (
              binding.decisions.get(`${origin}::microphone`) === 'allow' ||
              binding.decisions.get(`${origin}::media_av`) === 'allow'
            )
          }
          return binding.decisions.get(`${origin}::media_av`) === 'allow'
        }
        if (
          permission === 'clipboard-read' ||
          permission === 'notifications' ||
          permission === 'geolocation'
        ) {
          return binding.decisions.get(`${origin}::${permission}`) === 'allow'
        }
        return false
      }
    )

    target.setPermissionRequestHandler((webContents, permission, callback, rawDetails) => {
      let completed = false
      let requestActive = true
      const finish = (allowed: boolean): void => {
        if (completed) return
        completed = true
        webContents.removeListener('destroyed', abort)
        webContents.removeListener('did-start-navigation', abort)
        callback(allowed)
      }
      const abort = (): void => {
        requestActive = false
        finish(false)
      }

      // 原生非隐私交互权限直接放行（含 storage-access 保障 Google 结算/支付 iframe 正常读写同站登录态）
      if (isAutoAllowPermission(permission as string)) {
        finish(true)
        return
      }
      if (!isCurrent(binding)) {
        finish(false)
        return
      }
      // 录屏采集器放行（录屏线 A'）
      if (
        permission === 'media' &&
        isRecordingCollectorUrl(webContents.getURL()) &&
        collectorGate.webContentsId === webContents.id
      ) {
        finish(true)
        return
      }

      let kind: PermissionKind | null = null
      if (permission === 'media') {
        kind = classifyMediaRequest(rawDetails as MediaAccessPermissionRequest)
      } else if (
        permission === 'clipboard-read' ||
        permission === 'notifications' ||
        permission === 'geolocation'
      ) {
        kind = permission
      }
      if (!kind) {
        finish(false)
        return
      }

      const details = rawDetails as MediaAccessPermissionRequest
      const origin = requestOrigin(details.securityOrigin, details.requestingUrl)
      if (!origin) {
        finish(false)
        return
      }

      webContents.once('destroyed', abort)
      webContents.once('did-start-navigation', abort)
      void resolveDecision(binding, webContents, origin, kind, () => requestActive).then(
        (allowed) => {
          if (!allowed || !isCurrent(binding) || webContents.isDestroyed()) {
            finish(false)
            return
          }
          if (details.isMainFrame && secureOrigin(webContents.getURL()) !== origin) {
            finish(false)
            return
          }
          finish(true)
        }
      )
    })
  }

  function disposeSession(sessionId: string): void {
    const binding = bindings.get(sessionId)
    if (!binding) return
    binding.active = false
    binding.decisions.clear()
    binding.pending.clear()
    bindings.delete(sessionId)
    // 先封死 handler 再由 registry 销毁 webContents/分区，避免销毁窗口期回落到默认自动批准。
    binding.target.setPermissionCheckHandler(() => false)
    binding.target.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })
  }

  return { install, disposeSession }
}
