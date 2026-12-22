// 浏览器最小快捷键键位表（Chrome 对齐）：主进程 view 的 before-input-event
// 与 renderer shell 的 keydown 两侧共用本表，键位与匹配规则都只在本文件维护，防两端漂移。
// 表本身平台无关：修饰键语义（macOS meta / 其他平台 ctrl）由 matchBrowserShortcut 解释，
// 两侧消费方只做按键事件 → ShortcutInput 的形状适配。
//
// DevTools 键位的两条豁免规则（两侧消费方各自落实）：
// - close-devtools（ESC）：仅在对应 tab 的 DevTools 已开启时生效并吞键，未开启放行；
//   renderer shell 侧另需豁免地址栏编辑态（omnibox 聚焦时 ESC 只还原草稿）。
// - DevTools 自身的 webContents 不挂 ESC 拦截（ESC 留给 DevTools 抽屉），
//   仅拦 F12（DevTools 聚焦时 F12 也可关闭，Chrome 对齐）。
//
// 明确不做（有意省略，防止误以为遗漏）：
// - Ctrl+Tab / Ctrl+Shift+Tab 切换 Tab
// - Ctrl+Shift+T 恢复已关闭 Tab
// - 数字键（Cmd/Ctrl+1~9）切 Tab
//
// find（Cmd/Ctrl+F 页内查找）：网页优先处理，未消费时由应用菜单唤起宿主查找栏；
// shell 聚焦态由 renderer 直接开栏。

export type BrowserShortcutId =
  | 'reload'
  | 'hard-reload'
  | 'go-back'
  | 'go-forward'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'new-tab'
  | 'close-tab'
  | 'focus-address'
  | 'find'
  | 'toggle-devtools'
  | 'close-devtools'

/** 单条键位：key 为 KeyboardEvent.key / before-input-event 的 key（字母小写、功能键原名） */
export interface BrowserShortcut {
  id: BrowserShortcutId
  key: 'r' | 't' | 'w' | 'f' | 'l' | 'F5' | 'F12' | 'Escape'
}

export const BROWSER_SHORTCUTS: readonly BrowserShortcut[] = [
  { id: 'reload', key: 'r' },
  { id: 'reload', key: 'F5' },
  { id: 'new-tab', key: 't' },
  { id: 'close-tab', key: 'w' },
  { id: 'focus-address', key: 'l' },
  { id: 'find', key: 'f' },
  { id: 'toggle-devtools', key: 'F12' },
  { id: 'close-devtools', key: 'Escape' }
]

/** 匹配所需的最小按键形状：Electron Input 与 KeyboardEvent 均可一行适配到此 */
export interface ShortcutInput {
  key: string
  ctrl: boolean
  meta: boolean
  shift: boolean
  alt: boolean
}

/**
 * 键位精确匹配的唯一实现：
 * - Cmd/Ctrl+Shift+R 或 Shift+F5 → 强制刷新（忽略缓存）
 * - Cmd+[ / Cmd+] 或 Alt+ArrowLeft / Alt+ArrowRight → 后退 / 前进
 * - Cmd/Ctrl+(+|=/−/0) → 页面缩放（仅作用于右侧网页，不缩放壳层）
 * - 常规单字母键要求 ctrl||meta 命中且 shift/alt 均未按下，多字符功能键无修饰
 */
export function matchBrowserShortcut(input: ShortcutInput): BrowserShortcutId | null {
  const key = input.key.toLowerCase()
  const primary = input.ctrl || input.meta

  if ((primary && input.shift && !input.alt && key === 'r') || (!primary && input.shift && !input.alt && key === 'f5')) {
    return 'hard-reload'
  }
  if ((input.meta && !input.ctrl && !input.shift && !input.alt && key === '[') || (input.alt && !primary && !input.shift && key === 'arrowleft')) {
    return 'go-back'
  }
  if ((input.meta && !input.ctrl && !input.shift && !input.alt && key === ']') || (input.alt && !primary && !input.shift && key === 'arrowright')) {
    return 'go-forward'
  }
  if (primary && !input.alt) {
    if (key === '+' || key === '=') return 'zoom-in'
    if (key === '-' || key === '_') return 'zoom-out'
    if (!input.shift && key === '0') return 'zoom-reset'
  }

  for (const shortcut of BROWSER_SHORTCUTS) {
    if (shortcut.key.toLowerCase() !== key) continue
    if (shortcut.key.length === 1) {
      if (primary && !input.shift && !input.alt) return shortcut.id
    } else if (!input.ctrl && !input.meta && !input.shift && !input.alt) {
      return shortcut.id
    }
  }
  return null
}

// 退役记录（2026-10-29 用户裁决）：自定义截图快捷键的按键判定 matchConfiguredShortcut
// 已随截图快捷键全链退役删除（消费方 = 主进程 manager 页面聚焦态分支与 renderer
// useBrowserShortcuts shell 聚焦态分支，均同批拆除）。
