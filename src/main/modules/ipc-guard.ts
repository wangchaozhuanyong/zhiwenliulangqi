// CloudDock 主进程 IPC 来源统一守卫：确保仅工作台主窗口可调用敏感管理通道（纵深防御）
import type { BrowserWindow, WebContents } from 'electron'

export function assertMainWindowSender(
  sender: WebContents,
  getMainWindow: (() => BrowserWindow | null) | undefined
): void {
  const mainWin = getMainWindow?.() ?? null
  if (!mainWin || mainWin.isDestroyed() || sender.id !== mainWin.webContents.id) {
    throw new Error('安全拦截：该管理操作仅允许由工作台主窗口发起')
  }
}
