// Vertex 服务账号 JSON：单任务独占下载认领器（支持真内核 CDP Browser.setDownloadBehavior 静默暂存与遗留 Electron will-download）
// 严格约束：
// 1. 仅接管当前任务的一次 JSON 私钥下载，落盘到用户选定目录下的独立私有暂存子目录（0700），绝不落入系统默认 Downloads；
// 2. 通过 CDP Browser.downloadWillBegin/downloadProgress + 暂存目录原子轮询双通道确认落盘完整，再原子移入 tempPath；
// 3. 在 completed / cancelled / interrupted / timeout / dispose 任意退出路径立即恢复浏览器默认下载行为并清理暂存目录。

import type { DownloadItem, Event, Session, WebContents } from 'electron'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { connectCdpBrowser } from '../cdp-adapter'
import { safeCleanupTempFile } from './file-ops'

export type DownloadClaimOutcome =
  | { ok: true; tempPath: string; suggestedFilename: string; receivedBytes: number }
  | { ok: false; kind: 'cancelled' | 'interrupted' | 'timeout' | 'disposed'; detail: string }

export interface ActiveDownloadClaim {
  /** 是否已经捕获到一次属于本任务的合法下载事件 */
  wasClaimed(): boolean
  /** 等待下载结束（含超时与外部 AbortSignal 保护） */
  waitForDone(timeoutMs: number, signal: AbortSignal): Promise<DownloadClaimOutcome>
  /** 立即解绑监听、恢复默认下载路径并清理未完成的暂存文件 */
  dispose(): void
}

function isExpectedJsonDownload(item: DownloadItem): boolean {
  const filename = (item.getFilename() || '').trim().toLowerCase()
  const mime = (item.getMimeType() || '').trim().toLowerCase()
  const url = (item.getURL() || '').trim().toLowerCase()
  if (filename.endsWith('.json')) return true
  if (mime.includes('json')) return true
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

/** 面向真内核浏览器（C++ 指纹内核 / 正版 Chrome）的 CDP 独占下载认领器 */
export async function registerCdpTaskDownloadClaim(opts: {
  cdpPort: number
  tempPath: string
}): Promise<ActiveDownloadClaim> {
  const stagingDir = join(
    dirname(opts.tempPath),
    `.clouddock-dl-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  )
  await mkdir(stagingDir, { recursive: true, mode: 0o700 })

  const browser = await connectCdpBrowser(opts.cdpPort, 4000)
  if (browser) {
    await browser
      .send(
        'Browser.setDownloadBehavior',
        {
          behavior: 'allow',
          downloadPath: stagingDir,
          eventsEnabled: true
        },
        4000
      )
      .catch(() => undefined)
  }

  let claimed = false
  let settled = false
  let trackedGuid: string | null = null
  let suggestedFilename = 'service-account.json'
  let resolveDone: ((outcome: DownloadClaimOutcome) => void) | null = null
  let pendingOutcome: DownloadClaimOutcome | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null

  const cleanupResources = async (removeTemp: boolean): Promise<void> => {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (browser && !browser.isClosed()) {
      await browser
        .send('Browser.setDownloadBehavior', { behavior: 'default' }, 2000)
        .catch(() => undefined)
      browser.close()
    }
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    if (removeTemp) {
      await safeCleanupTempFile(opts.tempPath)
    }
  }

  const finish = (outcome: DownloadClaimOutcome): void => {
    if (settled) return
    settled = true
    void cleanupResources(!outcome.ok)
    if (resolveDone) {
      const fn = resolveDone
      resolveDone = null
      fn(outcome)
    } else {
      pendingOutcome = outcome
    }
  }

  const promoteDownloadedFile = async (filePath: string, nameHint: string): Promise<boolean> => {
    if (settled) return false
    try {
      const st = await stat(filePath)
      if (!st.isFile() || st.size < 40) return false
      try {
        await rename(filePath, opts.tempPath)
      } catch {
        await copyFile(filePath, opts.tempPath)
      }
      claimed = true
      finish({
        ok: true,
        tempPath: opts.tempPath,
        suggestedFilename: nameHint || suggestedFilename,
        receivedBytes: st.size
      })
      return true
    } catch {
      return false
    }
  }

  const scanStagingDir = async (): Promise<void> => {
    if (settled) return
    try {
      const entries = await readdir(stagingDir)
      for (const name of entries) {
        const lower = name.toLowerCase()
        if (lower.endsWith('.crdownload') || lower.endsWith('.tmp') || lower.endsWith('.part')) {
          claimed = true
          continue
        }
        if (lower.endsWith('.json')) {
          const full = join(stagingDir, name)
          const ok = await promoteDownloadedFile(full, name)
          if (ok) return
        }
      }
    } catch {
      // ignore transient staging dir read error
    }
  }

  if (browser) {
    browser.onEvent('Browser.downloadWillBegin', (params) => {
      if (settled) return
      const guid = typeof params.guid === 'string' ? params.guid : ''
      const fname = typeof params.suggestedFilename === 'string' ? params.suggestedFilename : ''
      const url = typeof params.url === 'string' ? params.url : ''
      const lowerName = fname.toLowerCase()
      const lowerUrl = url.toLowerCase()
      const looksJson =
        lowerName.endsWith('.json') ||
        lowerUrl.startsWith('blob:https://console.cloud.google.com') ||
        lowerUrl.startsWith('https://console.cloud.google.com/') ||
        lowerUrl.startsWith('data:application/json') ||
        lowerUrl.startsWith('data:text/json')
      if (!looksJson) return
      claimed = true
      if (guid) trackedGuid = guid
      if (fname) suggestedFilename = fname
    })

    browser.onEvent('Browser.downloadProgress', (params) => {
      if (settled) return
      const guid = typeof params.guid === 'string' ? params.guid : ''
      if (trackedGuid && guid && guid !== trackedGuid) return
      const dlState = typeof params.state === 'string' ? params.state : ''
      if (dlState === 'completed') {
        claimed = true
        void scanStagingDir()
      } else if (dlState === 'canceled') {
        finish({ ok: false, kind: 'cancelled', detail: '浏览器下载已取消' })
      }
    })
  }

  pollTimer = setInterval(() => {
    void scanStagingDir()
  }, 350)
  pollTimer.unref?.()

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
      finish({ ok: false, kind: 'disposed', detail: '任务已清理下载监听' })
    }
  }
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
