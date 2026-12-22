// Vertex 服务账号 JSON：单任务独占 will-download 认领器
// 严格约束：
// 1. 仅监听目标账号所在 Electron session；
// 2. 核对发起 WebContents ID、任务上下文与预期 JSON 文件类型，仅认领一次下载；
// 3. 通过 setSavePath 写到用户选定目录下的独立临时文件，严禁落入默认 Downloads 造成泄露或误认领；
// 4. 在 completed / cancelled / interrupted / timeout / dispose 任意退出路径立即解绑监听。

import type { DownloadItem, Event, Session, WebContents } from 'electron'
import { safeCleanupTempFile } from './file-ops'

export type DownloadClaimOutcome =
  | { ok: true; tempPath: string; suggestedFilename: string; receivedBytes: number }
  | { ok: false; kind: 'cancelled' | 'interrupted' | 'timeout' | 'disposed'; detail: string }

export interface ActiveDownloadClaim {
  /** 是否已经捕获到一次属于本任务的合法下载事件 */
  wasClaimed(): boolean
  /** 等待下载结束（含超时与外部 AbortSignal 保护） */
  waitForDone(timeoutMs: number, signal: AbortSignal): Promise<DownloadClaimOutcome>
  /** 立即解绑监听并清理未完成的临时文件 */
  dispose(): void
}

function isExpectedJsonDownload(item: DownloadItem): boolean {
  const filename = (item.getFilename() || '').trim().toLowerCase()
  const mime = (item.getMimeType() || '').trim().toLowerCase()
  const url = (item.getURL() || '').trim().toLowerCase()
  if (filename.endsWith('.json')) return true
  if (mime.includes('json')) return true
  // Google Cloud 控制台下载密钥时偶尔通过 blob: 或 application/octet-stream 派发
  if (
    (url.startsWith('blob:https://console.cloud.google.com') ||
      url.startsWith('https://console.cloud.google.com/') ||
      url.startsWith('data:application/json') ||
      url.startsWith('data:text/json')) &&
    (mime === '' || mime === 'application/octet-stream' || mime.includes('text/plain'))
  ) {
    return true
  }
  return false
}

export function registerSingleTaskDownloadClaim(opts: {
  session: Session
  expectedWebContentsId: number
  tempPath: string
}): ActiveDownloadClaim {
  let claimed = false
  let settled = false
  let activeItem: DownloadItem | null = null
  let resolveDone: ((outcome: DownloadClaimOutcome) => void) | null = null
  let pendingOutcome: DownloadClaimOutcome | null = null

  const detachWillDownload = (): void => {
    try {
      opts.session.removeListener('will-download', onWillDownload)
    } catch {
      // ignore if session already destroyed
    }
  }

  const finish = (outcome: DownloadClaimOutcome): void => {
    if (settled) return
    settled = true
    detachWillDownload()
    if (!outcome.ok) {
      void safeCleanupTempFile(opts.tempPath)
    }
    if (resolveDone) {
      const fn = resolveDone
      resolveDone = null
      fn(outcome)
    } else {
      pendingOutcome = outcome
    }
  }

  const onWillDownload = (_event: Event, item: DownloadItem, webContents: WebContents): void => {
    if (claimed || settled) return
    if (!webContents || webContents.isDestroyed() || webContents.id !== opts.expectedWebContentsId) {
      return
    }
    if (!isExpectedJsonDownload(item)) {
      return
    }

    // 仅认领一次，立即解绑 session 级 will-download，避免拦截任何其他下载
    claimed = true
    activeItem = item
    detachWillDownload()

    const suggestedFilename = item.getFilename() || 'service-account.json'
    item.setSavePath(opts.tempPath)

    item.once('done', (_doneEvent, state) => {
      activeItem = null
      if (state === 'completed') {
        finish({
          ok: true,
          tempPath: opts.tempPath,
          suggestedFilename,
          receivedBytes: item.getReceivedBytes()
        })
      } else if (state === 'cancelled') {
        finish({ ok: false, kind: 'cancelled', detail: '下载已取消' })
      } else {
        finish({ ok: false, kind: 'interrupted', detail: '下载意外中断' })
      }
    })
  }

  opts.session.on('will-download', onWillDownload)

  return {
    wasClaimed: () => claimed,
    waitForDone: (timeoutMs: number, signal: AbortSignal): Promise<DownloadClaimOutcome> => {
      if (pendingOutcome) {
        const res = pendingOutcome
        pendingOutcome = null
        return Promise.resolve(res)
      }
      if (settled) {
        return Promise.resolve({ ok: false, kind: 'disposed', detail: '下载监听器已释放' })
      }
      return new Promise<DownloadClaimOutcome>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer)
          finish({ ok: false, kind: 'disposed', detail: '任务已暂停或停止' })
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          finish({
            ok: false,
            kind: 'timeout',
            detail: claimed ? '等待 Google 私钥 JSON 下载落盘超时' : '提交创建后未收到浏览器下载事件'
          })
        }, timeoutMs)

        resolveDone = (outcome) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          resolve(outcome)
        }

        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    },
    dispose: () => {
      if (activeItem) {
        try {
          if (activeItem.getState() === 'progressing') {
            activeItem.cancel()
          }
        } catch {
          // ignore
        }
        activeItem = null
      }
      finish({ ok: false, kind: 'disposed', detail: '任务已清理下载监听' })
    }
  }
}
