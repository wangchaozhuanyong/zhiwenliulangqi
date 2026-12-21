import { useEffect } from 'react'
import { App as AntdApp, ConfigProvider, theme } from 'antd'
import { THEME_TOKENS } from '../../shared/themeSystems'
import IndependentWindowFrame from './components/IndependentWindowFrame'
import CloudDockShell from './modules/CloudDockShell'
import {
  useExtensionsPanelWindow
} from './components/browser/useExtensionsPanelWindow'
import { useAppearanceStore } from './stores/appearance'
import { useBrowserStore, windowIdentity } from './stores/browser'
import { useI18nStore } from './stores/i18n'
import { ANTD_LOCALES } from './i18n'
import { applyThemeTokens } from './theme'

// 根组件按窗口身份分流（query 解析见 stores/browser.ts）：独立窗口渲染
// IndependentWindowFrame（无左栏/分隔条），主窗口渲染模块化 CloudDockShell；两形态共用同一
// ConfigProvider/AntdApp 上下文——主题与 antd 弹层行为跨窗口一致
function App(): React.JSX.Element {
  const canOpenExtensions = useBrowserStore((s) => s.activeTabId !== null && !s.htmlFullscreen)
  const extensionsPanel = useExtensionsPanelWindow(canOpenExtensions)
  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme)
  const appearanceInitialized = useAppearanceStore((s) => s.initialized)
  // 界面语言（阶段六 i18n）：语言镜像按选择器订阅，切换即时翻转 antd 组件内置文案
  const language = useI18nStore((s) => s.language)

  // 运行期主题 token 重注（首帧与 OS 翻转归 theme.ts bootstrap）：以 init 真值回填为
  // 门控（审查修复轮中 1）——未初始化期间 store 的亮暗占位初值不得覆盖 bootstrap
  // 首帧；亮暗变化即重注
  useEffect(() => {
    if (!appearanceInitialized) return
    applyThemeTokens(resolvedTheme)
  }, [appearanceInitialized, resolvedTheme])

  return (
    <ConfigProvider
      locale={ANTD_LOCALES[language]}
      theme={{
        algorithm: resolvedTheme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          // 主色取主题配置单源（shared/themeSystems.ts，macOS 系统蓝）
          colorPrimary: THEME_TOKENS[resolvedTheme].accent,
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif'
        }
      }}
    >
      <AntdApp>
        {windowIdentity.mode === 'independent' ? (
          <IndependentWindowFrame extensionsPanel={extensionsPanel} />
        ) : (
          <CloudDockShell />
        )}
      </AntdApp>
    </ConfigProvider>
  )
}

export default App
