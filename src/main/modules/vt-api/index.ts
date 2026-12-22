// 模块 9：Vertex API Key 右键自动化主进程状态机（开发分级 L）
// 核心约束：
// 1. 严格单飞（全局仅允许一项 VT API 任务），重复点击定位并返回同一任务进度；
// 2. 强制校验 IPC 主窗来源，运行器仅调用固定内置步骤与 Google 官方 HTTPS 域白名单；
// 3. 四元组锁定 { sessionId, windowId, tabId, webContentsId }，独立新开任务标签保留原账单页；
// 4. 任何切号/切标签/关标签/登录过期/2FA/无权限/复杂策略/控件改版均立即暂停，继续前重新校验；
// 5. 只读阶段有限重试，写入动作严禁自动重试；创建前抓取基线，超时/断连/取消后先回读防重复建 Key；
// 6. 密钥明文严格停留在 Google 原生页面，IPC/日志/状态/持久化均强制脱敏且不碰密钥正文。

import { BrowserWindow, dialog, ipcMain, session } from 'electron'
import { randomBytes } from 'node:crypto'
import {
  VT_API_CHANNELS,
  VT_API_CONSTRAINT_NAME,
  VT_API_DEFAULT_REGION_MAP,
  VT_API_DEFAULT_TEST_MODEL,
  VT_API_DEFAULT_TEST_REGION,
  VT_API_RECOMMENDED_SA_ROLE,
  VT_API_REQUIRED_PREDICT_PERMISSION,
  VT_API_TARGET_SERVICE,
  type VtApiActionResult,
  type VtApiCallTestRecord,
  type VtApiCredentialRecord,
  type VtApiPauseReason,
  type VtApiPolicyChangeSummary,
  type VtApiRecordManualTestPayload,
  type VtApiSaPermissionCheck,
  type VtApiSaRoleGrantSummary,
  type VtApiStepId,
  type VtApiTaskState,
  type VtApiTaskStatus
} from '../../../shared/modules'
import { SESSION_ID_RE } from '../../../shared/sessions'
import type { ResolvedTheme } from '../../../shared/appearance'
import { partitionFor, type SessionBrowserRegistry } from '../../browser/registry'
import { t } from '../../i18n'
import {
  showVtPolicyConfirmSheet,
  showVtProjectPickerSheet,
  showVtSaRoleConfirmSheet
} from '../../workspacePickerWindow'
import type { CloudDockStorage } from '../storage'
import type { ProxyBridgeService } from '../proxy-bridge'
import type { AntiLeakModule } from '../anti-leak'
import { runVertexApiKeyCarbonTest } from './call-test'
import {
  applyOrgPolicyServiceAppendOnce,
  clickCreateApiKeyOnce,
  clickEnableVertexApiOnce,
  findKeyDetailOnCredentialsPage,
  grantProjectIamRoleOnce,
  inspectApiKeyDetailPage,
  inspectGeminiApiKeysPage,
  inspectOrgPolicyPage,
  inspectProjectIamPage,
  inspectProjectsOnConsole,
  inspectVertexApiLibrary,
  openNativeKeyDetailOnPage,
  openProjectSwitcherReadOnly,
  readEphemeralApiKeyFromPage,
  type ApiKeyRowMetadata
} from './page-ops'
import {
  extractProjectIdFromUrl,
  isOfficialGoogleConsoleUrl,
  isValidProjectId,
  isValidServiceAccountEmail,
  maskApiKeyValue,
  redactSensitiveText,
  sanitizeCredentialRecord,
  VT_OFFICIAL_URLS
} from './redaction'
import { assertMainWindowSender, VtApiSessionGuard } from './session-guard'

const READ_RETRY_LIMIT = 2
const MAX_TIMELINE_ITEMS = 50

function isActiveStatus(status: VtApiTaskStatus): boolean {
  return (
    status === 'locking_session' ||
    status === 'selecting_project' ||
    status === 'checking_readiness' ||
    status === 'handling_policy' ||
    status === 'creating_key' ||
    status === 'verifying_readback' ||
    status === 'checking_sa_permission' ||
    status === 'granting_sa_role' ||
    status === 'testing_call'
  )
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function keyFingerprint(row: ApiKeyRowMetadata): string {
  return [row.resourceId || '', row.displayName, row.maskedId || '', row.createdText].join('|')
}

export interface VtApiModule {
  getState(): VtApiTaskState | null
  listRecords(): Promise<Record<string, VtApiCredentialRecord>>
  isSessionLocked(sessionId: string): boolean
  onSessionsDeleted(sessionIds: string[]): void
  registerIpc(): void
  dispose(): void
}

export function createVtApiModule(deps: {
  storage: CloudDockStorage
  registry: SessionBrowserRegistry
  proxyBridge: ProxyBridgeService
  antiLeak: AntiLeakModule
  getMainWindow: () => BrowserWindow | null
  getResolvedTheme: () => ResolvedTheme
}): VtApiModule {
  const guard = new VtApiSessionGuard({
    registry: deps.registry,
    getMainWindow: deps.getMainWindow
  })

  let currentTask: VtApiTaskState | null = null
  let runAbort: AbortController | null = null
  let baselineKeys: ApiKeyRowMetadata[] = []
  /**
   * 仅存于主进程内存闭包的原 Key 字符串，用于 Step 3 原 Key 单测 global / gemini-4-carbon：
   * 绝不写入 currentTask、IPC、日志、时间线或数据库，在完成/停止/收起/销毁时立即清零。
   */
  let ephemeralApiKey: string | null = null
  let keyDetailsVerified = false
  let saRoleJustGranted = false
  let runningLoop = false
  let pendingCancelAfterWrite = false

  function clearEphemeralSecret(): void {
    ephemeralApiKey = null
  }

  function cloneState(s: VtApiTaskState | null): VtApiTaskState | null {
    if (!s) return null
    return {
      ...s,
      saPermissionCheck: s.saPermissionCheck
        ? { ...s.saPermissionCheck, detectedRoles: [...s.saPermissionCheck.detectedRoles] }
        : null,
      credential: s.credential
        ? {
            ...s.credential,
            ...(s.credential.callTest ? { callTest: { ...s.credential.callTest } } : {}),
            ...(s.credential.manualTest ? { manualTest: { ...s.credential.manualTest } } : {})
          }
        : null,
      timeline: s.timeline.map((item) => ({ ...item }))
    }
  }

  function broadcastState(): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(VT_API_CHANNELS.stateChanged, cloneState(currentTask))
    }
  }

  function broadcastRecords(): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(VT_API_CHANNELS.recordsChanged, {
        ...deps.storage.getCached().vtApiRecords
      })
    }
  }

  function pushTimeline(
    step: VtApiStepId,
    level: 'info' | 'warn' | 'ok' | 'err',
    rawMsg: string
  ): void {
    if (!currentTask) return
    const safeMsg = redactSensitiveText(rawMsg)
    currentTask.timeline = [
      ...currentTask.timeline.slice(-(MAX_TIMELINE_ITEMS - 1)),
      { ts: Date.now(), step, level, message: safeMsg }
    ]
    currentTask.updatedAt = Date.now()
  }

  function updateTask(patch: Partial<VtApiTaskState>): void {
    if (!currentTask) return
    const nextPatch = { ...patch }
    if (typeof nextPatch.statusMessage === 'string') {
      nextPatch.statusMessage = redactSensitiveText(nextPatch.statusMessage)
    }
    currentTask = {
      ...currentTask,
      ...nextPatch,
      updatedAt: Date.now()
    }
    broadcastState()
  }

  function pauseTask(
    reason: VtApiPauseReason,
    customDetail?: string,
    opts?: { canRetryCreate?: boolean; canReverify?: boolean }
  ): void {
    if (!currentTask) return
    if (
      currentTask.status === 'paused' ||
      currentTask.status === 'created' ||
      currentTask.status === 'verified_call' ||
      currentTask.status === 'verified_manual' ||
      currentTask.status === 'cancelled'
    ) {
      return
    }
    const baseText = t(`vtApi.pauseReasons.${reason}`)
    const detail = customDetail ? redactSensitiveText(customDetail) : ''
    const statusMessage = detail && !baseText.includes(detail) ? `${baseText}（${detail}）` : baseText

    if (runAbort && !runAbort.signal.aborted) {
      runAbort.abort()
    }
    pushTimeline(currentTask.currentStep, 'warn', statusMessage)
    updateTask({
      status: 'paused',
      pauseReason: reason,
      statusMessage,
      canResume: true,
      canRetryCreate: Boolean(opts?.canRetryCreate),
      canReverify: Boolean(opts?.canReverify)
    })
  }

  async function saveDeliveryRecord(record: VtApiCredentialRecord): Promise<VtApiCredentialRecord> {
    const clean = sanitizeCredentialRecord(record)
    await deps.storage.mutate((db) => {
      db.vtApiRecords[clean.sessionId] = clean
    })
    broadcastRecords()
    return clean
  }

  /** Step 2：项目识别与多项目原生 Sheet 选择 */
  async function runStepSelectProject(signal: AbortSignal): Promise<boolean> {
    if (!currentTask) return false
    updateTask({
      status: 'selecting_project',
      currentStep: 'select_project',
      pauseReason: null,
      statusMessage: t('vtApi.status.selecting_project')
    })

    const binding = guard.getBinding()
    if (!binding) {
      pauseTask('tab_closed')
      return false
    }

    const originPid = extractProjectIdFromUrl(binding.originTabUrl)
    const isOriginBillingOverview =
      /\/billing(?:\/|$|\?)/i.test(binding.originTabUrl) || !originPid

    // 导航到 Resource Manager 核对当前登录身份实际可访问项目列表（带有限只读重试）
    let discovery = null as Awaited<ReturnType<typeof inspectProjectsOnConsole>> | null
    for (let attempt = 0; attempt <= READ_RETRY_LIMIT; attempt += 1) {
      if (signal.aborted) return false
      const nav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.resourceManager(), signal)
      if (!nav.ok) {
        pauseTask(nav.reason, nav.detail)
        return false
      }
      await abortableSleep(1600, signal)
      if (signal.aborted) return false

      const ready = guard.assertReadyForAction({ requireOfficialConsole: true })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail)
        return false
      }

      // 轮询等待项目表格落稳（最多 8 秒）
      const waitStart = Date.now()
      discovery = await inspectProjectsOnConsole(ready.wc)
      while (
        !signal.aborted &&
        !discovery.needLogin &&
        !discovery.needMfa &&
        discovery.projects.length === 0 &&
        Date.now() - waitStart < 8000
      ) {
        await abortableSleep(650, signal)
        const recheck = guard.assertReadyForAction({ requireOfficialConsole: true })
        if (!recheck.ok) {
          pauseTask(recheck.reason, recheck.detail)
          return false
        }
        discovery = await inspectProjectsOnConsole(recheck.wc)
      }

      if (discovery.needMfa) {
        pauseTask('mfa_required')
        return false
      }
      if (discovery.needLogin) {
        pauseTask('login_required')
        return false
      }
      if (discovery.projects.length > 0) break

      // 表格为空时尝试只读展开顶部项目选择器再读一次
      await openProjectSwitcherReadOnly(ready.wc)
      await abortableSleep(1500, signal)
      if (signal.aborted) return false
      discovery = await inspectProjectsOnConsole(ready.wc)
      if (discovery.projects.length > 0) break
    }

    if (!discovery || signal.aborted) return false
    if (discovery.accessDenied && discovery.projects.length === 0) {
      pauseTask('project_access_denied')
      return false
    }

    // 合并原标签页候选项目（仅当原标签确实在官方控制台且有合法 projectId）
    const projectMap = new Map(discovery.projects.map((p) => [p.projectId, { ...p }]))
    if (originPid && isValidProjectId(originPid)) {
      const existing = projectMap.get(originPid)
      if (existing) {
        existing.isCurrent = true
      } else {
        projectMap.set(originPid, { projectId: originPid, name: originPid, isCurrent: true })
      }
    }
    const projects = [...projectMap.values()].sort(
      (a, b) => Number(Boolean(b.isCurrent)) - Number(Boolean(a.isCurrent))
    )

    if (projects.length === 0) {
      pauseTask('dom_changed', '未在 Google Cloud 控制台发现当前账号可访问的项目，请先在右侧创建或选择项目')
      return false
    }

    // 单项目且非账单总览冲突时自动确认；账单总览或多项目时弹原生 Sheet 由用户确认真实项目 ID
    let chosen = projects[0]
    if (projects.length > 1 || isOriginBillingOverview) {
      const mainWin = deps.getMainWindow()
      if (!mainWin || mainWin.isDestroyed()) {
        pauseTask('session_switched', '主窗口不可用')
        return false
      }
      pushTimeline(
        'select_project',
        'info',
        `发现 ${projects.length} 个可访问项目，等待在原生选择窗口确认真实项目 ID`
      )
      const picked = await showVtProjectPickerSheet(
        mainWin,
        { accountName: currentTask.accountName, projects },
        { getResolvedTheme: deps.getResolvedTheme }
      )
      if (picked.status !== 'vt-project-picked') {
        updateTask({
          status: 'cancelled',
          statusMessage: '已取消选择项目，任务已停止',
          canResume: false,
          finishedAt: Date.now()
        })
        guard.release()
        return false
      }
      const match = projects.find((p) => p.projectId === picked.projectId)
      if (!match) {
        pauseTask('dom_changed', '所选项目不在当前可访问列表中')
        return false
      }
      chosen = match
    }

    pushTimeline('select_project', 'ok', `已确认目标项目：${chosen.name} (${chosen.projectId})`)
    updateTask({
      projectId: chosen.projectId,
      projectName: chosen.name,
      statusMessage: `已锁定项目 ${chosen.projectId}`
    })
    return true
  }

  /** Step 3：校验登录态、权限、结算状态与 aiplatform.googleapis.com 启用状态 */
  async function runStepCheckReadiness(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId

    updateTask({
      status: 'checking_readiness',
      currentStep: 'check_readiness',
      pauseReason: null,
      statusMessage: t('vtApi.status.checking_readiness')
    })

    const nav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.vertexApiLibrary(projectId), signal)
    if (!nav.ok) {
      pauseTask(nav.reason, nav.detail)
      return false
    }

    let snap = null as Awaited<ReturnType<typeof inspectVertexApiLibrary>> | null
    const waitStart = Date.now()
    while (!signal.aborted && Date.now() - waitStart < 12_000) {
      await abortableSleep(800, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail)
        return false
      }
      snap = await inspectVertexApiLibrary(ready.wc)
      if (
        snap.needMfa ||
        snap.needLogin ||
        snap.accessDenied ||
        snap.billingRestricted ||
        snap.state !== 'unknown'
      ) {
        break
      }
    }

    if (!snap || signal.aborted) return false
    if (snap.needMfa) {
      pauseTask('mfa_required')
      return false
    }
    if (snap.needLogin) {
      pauseTask('login_required')
      return false
    }
    if (snap.accessDenied) {
      pauseTask('project_access_denied')
      return false
    }
    if (snap.billingRestricted) {
      pauseTask('billing_restricted')
      return false
    }

    if (snap.state === 'enabled') {
      pushTimeline('check_readiness', 'ok', `${VT_API_TARGET_SERVICE} 已启用且项目状态正常`)
      return true
    }

    if (snap.state === 'ambiguous') {
      pauseTask('ambiguous_control', 'Vertex AI API 页面匹配到多个「启用」按钮')
      return false
    }

    if (snap.state === 'not_enabled') {
      const mainWin = deps.getMainWindow()
      if (!mainWin || mainWin.isDestroyed()) {
        pauseTask('session_switched', '主窗口不可用')
        return false
      }
      const { response } = await dialog.showMessageBox(mainWin, {
        type: 'question',
        title: t('vtApi.dialogs.enableApiTitle'),
        message: t('vtApi.dialogs.enableApiMessage', { projectId }),
        detail: t('vtApi.dialogs.enableApiDetail'),
        buttons: [t('vtApi.dialogs.cancel'), t('vtApi.dialogs.enableApiConfirm')],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      if (response !== 1) {
        pauseTask('project_access_denied', `用户未确认启用 ${VT_API_TARGET_SERVICE}`)
        return false
      }

      const preClick = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!preClick.ok) {
        pauseTask(preClick.reason, preClick.detail)
        return false
      }
      const clicked = await clickEnableVertexApiOnce(preClick.wc)
      if (!clicked.ok) {
        pauseTask(clicked.reason === 'ambiguous' ? 'ambiguous_control' : 'dom_changed', clicked.detail)
        return false
      }
      pushTimeline('check_readiness', 'info', `已提交启用 ${VT_API_TARGET_SERVICE}，等待控制台生效…`)

      // 轮询等待启用完成（最多 35 秒，绝不重复点击启用）
      const enableStart = Date.now()
      while (!signal.aborted && Date.now() - enableStart < 35_000) {
        await abortableSleep(1500, signal)
        const check = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!check.ok) {
          pauseTask(check.reason, check.detail)
          return false
        }
        const post = await inspectVertexApiLibrary(check.wc)
        if (post.billingRestricted) {
          pauseTask('billing_restricted')
          return false
        }
        if (post.accessDenied) {
          pauseTask('project_access_denied')
          return false
        }
        if (post.state === 'enabled') {
          pushTimeline('check_readiness', 'ok', `${VT_API_TARGET_SERVICE} 启用已生效`)
          return true
        }
      }

      pauseTask('dom_changed', `等待 ${VT_API_TARGET_SERVICE} 启用生效超时，确认完成后可点「继续」`)
      return false
    }

    if (snap.state === 'enabling') {
      pushTimeline('check_readiness', 'info', `${VT_API_TARGET_SERVICE} 正在启用中，等待生效…`)
      await abortableSleep(5000, signal)
      return runStepCheckReadiness(signal)
    }

    pauseTask('dom_changed', '未能识别 Vertex AI API 页面启用状态')
    return false
  }

  /** Step 4：打开 Gemini API 密钥页并按双分支处理组织策略拦截 */
  async function runStepHandlePolicy(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId

    updateTask({
      status: 'handling_policy',
      currentStep: 'handle_policy',
      pauseReason: null,
      statusMessage: t('vtApi.status.handling_policy')
    })

    const nav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
    if (!nav.ok) {
      pauseTask(nav.reason, nav.detail)
      return false
    }

    let keyPage = null as Awaited<ReturnType<typeof inspectGeminiApiKeysPage>> | null
    const waitStart = Date.now()
    while (!signal.aborted && Date.now() - waitStart < 12_000) {
      await abortableSleep(800, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail)
        return false
      }
      keyPage = await inspectGeminiApiKeysPage(ready.wc)
      if (
        keyPage.needMfa ||
        keyPage.needLogin ||
        keyPage.accessDenied ||
        keyPage.billingRestricted ||
        keyPage.createButtonState !== 'not_found'
      ) {
        break
      }
    }

    if (!keyPage || signal.aborted) return false
    if (keyPage.needMfa) {
      pauseTask('mfa_required')
      return false
    }
    if (keyPage.needLogin) {
      pauseTask('login_required')
      return false
    }
    if (keyPage.accessDenied) {
      pauseTask('project_access_denied')
      return false
    }
    if (keyPage.billingRestricted) {
      pauseTask('billing_restricted')
      return false
    }

    if (keyPage.createButtonState === 'enabled') {
      // 记录创建前基线快照，供 Step 5 回读差集防误认旧 Key
      baselineKeys = keyPage.keys
      pushTimeline(
        'handle_policy',
        'ok',
        `创建 API 密钥按钮可用（当前项目已有 ${baselineKeys.length} 把旧密钥已记录基线）`
      )
      return true
    }

    if (keyPage.createButtonState === 'ambiguous') {
      pauseTask('ambiguous_control', '密钥页匹配到多个「创建 API 密钥」按钮')
      return false
    }

    if (keyPage.createButtonState === 'not_found') {
      pauseTask('dom_changed', '未在 Gemini 平台 API 密钥页找到「创建 API 密钥」按钮')
      return false
    }

    if (keyPage.createButtonState === 'disabled_other' && !keyPage.policyBlocked) {
      pauseTask(
        'project_access_denied',
        '「创建 API 密钥」按钮被禁用（未检测到策略名称，请检查项目 IAM 权限或结算状态）'
      )
      return false
    }

    // 受 iam.managed.disableServiceAccountApiKeyCreation 策略拦截 → 跳转项目组织策略页核查有效策略与编辑权
    pushTimeline(
      'handle_policy',
      'warn',
      `检测到 ${VT_API_CONSTRAINT_NAME} 拦截，正在读取项目 ${projectId} 有效策略…`
    )
    const policyUrl = VT_OFFICIAL_URLS.orgPolicyDisableSaApiKey(projectId)
    const navPolicy = await guard.navigateLockedTab(policyUrl, signal)
    if (!navPolicy.ok) {
      pauseTask(navPolicy.reason, navPolicy.detail)
      return false
    }

    let policySnap = null as Awaited<ReturnType<typeof inspectOrgPolicyPage>> | null
    const pWait = Date.now()
    while (!signal.aborted && Date.now() - pWait < 12_000) {
      await abortableSleep(850, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail)
        return false
      }
      policySnap = await inspectOrgPolicyPage(ready.wc)
      if (!policySnap.loading) break
    }

    if (!policySnap || signal.aborted) return false
    if (policySnap.needMfa) {
      pauseTask('mfa_required')
      return false
    }
    if (policySnap.needLogin) {
      pauseTask('login_required')
      return false
    }

    // 若策略已经允许 aiplatform.googleapis.com，说明控制台尚在同步或刚由管理员改好 → 返回密钥页复检
    if (policySnap.alreadyAllowsTarget) {
      pushTimeline('handle_policy', 'info', '检测到有效策略已包含 aiplatform.googleapis.com，返回密钥页复检…')
      await abortableSleep(2000, signal)
      const navBack = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
      if (!navBack.ok) {
        pauseTask(navBack.reason, navBack.detail)
        return false
      }
      await abortableSleep(1800, signal)
      const checkBack = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!checkBack.ok) {
        pauseTask(checkBack.reason, checkBack.detail)
        return false
      }
      const rekey = await inspectGeminiApiKeysPage(checkBack.wc)
      if (rekey.createButtonState === 'enabled') {
        baselineKeys = rekey.keys
        pushTimeline('handle_policy', 'ok', '策略已生效，「创建 API 密钥」按钮已解锁')
        return true
      }
      pauseTask('policy_admin_required', '有效策略已含目标服务但创建按钮仍受限，请稍候核对后点「继续」')
      return false
    }

    // 分支 2：复杂继承 / 条件规则 → 严禁自动写入，暂停等待管理员处理
    if (policySnap.isComplex) {
      pauseTask('policy_complex', policySnap.complexReason || undefined)
      return false
    }

    // 分支 2：缺少组织策略管理员编辑权限（例如仅有组织管理员身份但缺 Org Policy Admin）→ 暂停等待管理员处理
    if (!policySnap.canEdit) {
      pauseTask('policy_admin_required')
      return false
    }

    // 分支 1：有项目策略编辑权限且规则简单 → 弹出原生变更摘要 Sheet 让用户核对确认
    const existing = policySnap.existingAllowedServices
    const resulting = [...new Set([...existing, VT_API_TARGET_SERVICE])]
    const summary: VtApiPolicyChangeSummary = {
      projectId,
      constraintName: VT_API_CONSTRAINT_NAME,
      enforcement: 'ENFORCED',
      existingAllowedServices: existing,
      serviceToAppend: VT_API_TARGET_SERVICE,
      resultingAllowedServices: resulting,
      pageUrl: policyUrl
    }

    const mainWin = deps.getMainWindow()
    if (!mainWin || mainWin.isDestroyed()) {
      pauseTask('session_switched', '主窗口不可用')
      return false
    }
    const confirmRes = await showVtPolicyConfirmSheet(mainWin, summary, {
      getResolvedTheme: deps.getResolvedTheme
    })
    if (confirmRes.status !== 'vt-policy-confirmed') {
      pauseTask('policy_admin_required', '用户取消了自动提交策略变更，可手工调整后点「继续」')
      return false
    }

    // 用户确认后再校验四元组并单次提交变更
    const preWrite = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!preWrite.ok) {
      pauseTask(preWrite.reason, preWrite.detail)
      return false
    }

    const applied = await applyOrgPolicyServiceAppendOnce(preWrite.wc, VT_API_TARGET_SERVICE)
    if (!applied.ok) {
      if (applied.reason === 'complex') pauseTask('policy_complex', applied.detail)
      else if (applied.reason === 'ambiguous') pauseTask('ambiguous_control', applied.detail)
      else if (applied.reason === 'disabled') pauseTask('policy_admin_required', applied.detail)
      else pauseTask('dom_changed', applied.detail)
      return false
    }

    pushTimeline('handle_policy', 'info', '已提交项目级策略变更，等待控制台确认生效…')

    // 等待控制台确认生效并回到密钥页验证「创建 API 密钥」按钮可用
    const settleStart = Date.now()
    while (!signal.aborted && Date.now() - settleStart < 35_000) {
      await abortableSleep(2500, signal)
      const navBack = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
      if (!navBack.ok) {
        pauseTask(navBack.reason, navBack.detail)
        return false
      }
      await abortableSleep(1600, signal)
      const check = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!check.ok) {
        pauseTask(check.reason, check.detail)
        return false
      }
      const afterKey = await inspectGeminiApiKeysPage(check.wc)
      if (afterKey.createButtonState === 'enabled') {
        baselineKeys = afterKey.keys
        pushTimeline('handle_policy', 'ok', '组织策略变更已生效，创建按钮已解锁')
        return true
      }
    }

    pauseTask('policy_admin_required', '策略已提交但控制台尚未同步完成，请稍后点「继续」重新检查')
    return false
  }

  /** Step 5B：创建后回读校验（超时/断连/取消后均先回读差集，绝不误认旧 Key 或盲目重点） */
  async function runReadbackVerification(signal: AbortSignal, reloadFirst = false): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId

    updateTask({
      status: 'verifying_readback',
      currentStep: 'create_key',
      pauseReason: null,
      statusMessage: t('vtApi.status.verifying_readback')
    })

    if (reloadFirst) {
      const nav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
      if (!nav.ok) {
        pauseTask(nav.reason, nav.detail, { canReverify: true })
        return false
      }
    }

    const baseSet = new Set(baselineKeys.map(keyFingerprint))
    const pollStart = Date.now()
    let latestDiff: ApiKeyRowMetadata[] = []

    while (!signal.aborted && Date.now() - pollStart < 18_000) {
      await abortableSleep(1200, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail, { canReverify: true })
        return false
      }
      // 若控制台创建完成后自动弹出密钥结果框，先在主进程内存短暂抓取原 Key（不落盘、不发 IPC）
      if (!ephemeralApiKey) {
        const grabbed = await readEphemeralApiKeyFromPage(ready.wc, {
          allowClickShowKey: false
        })
        if (grabbed.ok && grabbed.key) {
          ephemeralApiKey = grabbed.key
        }
      }
      const snap = await inspectGeminiApiKeysPage(ready.wc)
      latestDiff = snap.keys.filter((row) => !baseSet.has(keyFingerprint(row)))
      if (latestDiff.length > 0 && !latestDiff[0].isSyncing) {
        break
      }
      if (Date.now() - pollStart > 7000 && latestDiff.length === 0) {
        // 中途刷新一次原项目页面确保拿到最新列表
        const renav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
        if (!renav.ok) {
          pauseTask(renav.reason, renav.detail, { canReverify: true })
          return false
        }
        await abortableSleep(1400, signal)
      }
    }

    if (latestDiff.length === 0) {
      // 回读确认原项目确实没有新增 Key → 允许用户人工点击一次「重试创建」
      if (pendingCancelAfterWrite) {
        clearEphemeralSecret()
        updateTask({
          status: 'cancelled',
          statusMessage: '已停止；经回读原项目确认尚未创建出新密钥',
          canResume: false,
          canRetryCreate: false,
          finishedAt: Date.now()
        })
        guard.release()
        return false
      }
      pauseTask('write_unconfirmed_retryable', undefined, {
        canRetryCreate: true,
        canReverify: true
      })
      return false
    }

    const createdRow = latestDiff[0]
    const detailUrl =
      createdRow.detailHref && isOfficialGoogleConsoleUrl(createdRow.detailHref)
        ? createdRow.detailHref
        : createdRow.resourceId
          ? VT_OFFICIAL_URLS.credentialsKeyDetail(projectId, createdRow.resourceId)
          : VT_OFFICIAL_URLS.geminiApiKeys(projectId)

    const fullyMatched = createdRow.isVertexRestricted && !createdRow.isSyncing
    const verificationStatus: VtApiCredentialRecord['verificationStatus'] = fullyMatched
      ? 'created'
      : 'created_syncing'

    const record = await saveDeliveryRecord({
      sessionId: currentTask.sessionId,
      projectId,
      displayName: createdRow.displayName || 'Vertex API Key',
      resourceId: createdRow.resourceId,
      maskedId: createdRow.maskedId || (ephemeralApiKey ? maskApiKeyValue(ephemeralApiKey) : null),
      boundServiceAccount: createdRow.serviceAccountEmail ?? null,
      restrictionSummary: createdRow.restrictionText || 'Gemini platform API',
      detailUrl,
      createdAt: Date.now(),
      verificationStatus
    })

    if (pendingCancelAfterWrite) {
      clearEphemeralSecret()
      pushTimeline(
        'deliver',
        'warn',
        `已按停止指令收口：项目 ${projectId} 已建出原密钥「${record.displayName}」，未继续执行后续权限核验与单测`
      )
      updateTask({
        status: verificationStatus,
        currentStep: 'deliver',
        pauseReason: null,
        credential: record,
        boundServiceAccount: record.boundServiceAccount ?? null,
        canResume: false,
        canRetryCreate: false,
        canReverify: true,
        statusMessage: `已停止后续动作；原密钥「${record.displayName}」已创建（尚未测通）`,
        finishedAt: Date.now()
      })
      guard.release()
      return false
    }

    pushTimeline(
      'create_key',
      fullyMatched ? 'ok' : 'warn',
      `已创建项目 ${projectId} 密钥「${record.displayName}」，进入绑定服务账号权限核验与单测（后续将沿用此原 Key）`
    )

    updateTask({
      credential: record,
      boundServiceAccount: record.boundServiceAccount ?? null,
      canRetryCreate: false,
      canReverify: false,
      statusMessage: `已创建项目 ${projectId} 原密钥「${record.displayName}」，正在读取密钥详情并核对绑定服务账号权限…`
    })
    return true
  }

  /** 使用当前账号隔离分区代理链路，沿用原 API Key（x-goog-api-key）在 global 单测 gemini-4-carbon */
  async function runSingleCarbonProbe(projectId: string): Promise<VtApiCallTestRecord> {
    if (!currentTask || !ephemeralApiKey) {
      return {
        model: VT_API_DEFAULT_TEST_MODEL,
        region: VT_API_DEFAULT_TEST_REGION,
        httpStatus: 0,
        latencyMs: 0,
        returnedText: false,
        passed: false,
        category: 'permission',
        summary: '未能读取原 API Key，无法发起单测',
        testedAt: Date.now()
      }
    }
    await deps.proxyBridge.applyForSession(currentTask.sessionId).catch(() => undefined)
    const ses = session.fromPartition(partitionFor(currentTask.sessionId))
    const fetcher = (url: string, init?: RequestInit): Promise<Response> => ses.fetch(url, init)
    return runVertexApiKeyCarbonTest({
      apiKey: ephemeralApiKey,
      projectId,
      region: VT_API_DEFAULT_TEST_REGION,
      model: VT_API_DEFAULT_TEST_MODEL,
      fetcher
    })
  }

  /** 从原 Key 详情页读取实际绑定的服务账号（必要时经 /apis/credentials 定位详情页），并按需短暂读取原 Key 供单测 */
  async function ensureKeyDetailsAndBoundSa(
    signal: AbortSignal,
    opts?: { forceReadKeyDetails?: boolean }
  ): Promise<{ ok: true; boundServiceAccount: string; record: VtApiCredentialRecord } | { ok: false }> {
    if (!currentTask?.projectId || !currentTask.credential) return { ok: false }
    const projectId = currentTask.projectId
    let record = currentTask.credential

    // 若已从密钥详情核对过绑定服务账号且内存仍持有原 Key 且不强制重读详情，则直接复用原 Key 元数据
    if (
      !opts?.forceReadKeyDetails &&
      keyDetailsVerified &&
      isValidServiceAccountEmail(currentTask.boundServiceAccount) &&
      ephemeralApiKey
    ) {
      return {
        ok: true,
        boundServiceAccount: currentTask.boundServiceAccount.trim().toLowerCase(),
        record
      }
    }

    let detailUrl = record.detailUrl
    const hasSpecificKeyDetailUrl = /\/(?:credentials\/key|api-keys)\/[^/?#]+/i.test(detailUrl)

    // 1. 若尚未拿到具体 /apis/credentials/key/<uid> 详情地址，则到官方 /apis/credentials 定位同一把原 Key
    if (!hasSpecificKeyDetailUrl) {
      const navCreds = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
      if (!navCreds.ok) {
        pauseTask(navCreds.reason, navCreds.detail, { canReverify: true })
        return { ok: false }
      }
      let lookup = null as Awaited<ReturnType<typeof findKeyDetailOnCredentialsPage>> | null
      const cWait = Date.now()
      while (!signal.aborted && Date.now() - cWait < 12_000) {
        await abortableSleep(900, signal)
        const ready = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!ready.ok) {
          pauseTask(ready.reason, ready.detail, { canReverify: true })
          return { ok: false }
        }
        lookup = await findKeyDetailOnCredentialsPage(ready.wc, {
          displayName: record.displayName,
          resourceId: record.resourceId,
          maskedId: record.maskedId
        })
        if (lookup.needMfa || lookup.needLogin || lookup.accessDenied || lookup.matched || !lookup.loading) {
          break
        }
      }
      if (!lookup || signal.aborted) return { ok: false }
      if (lookup.needMfa) {
        pauseTask('mfa_required', undefined, { canReverify: true })
        return { ok: false }
      }
      if (lookup.needLogin) {
        pauseTask('login_required', undefined, { canReverify: true })
        return { ok: false }
      }
      if (lookup.matched?.detailHref && isOfficialGoogleConsoleUrl(lookup.matched.detailHref)) {
        detailUrl = lookup.matched.detailHref
        record = await saveDeliveryRecord({
          ...record,
          resourceId: record.resourceId || lookup.matched.resourceId,
          maskedId: record.maskedId || lookup.matched.maskedId,
          boundServiceAccount: record.boundServiceAccount || lookup.matched.serviceAccountEmail || null,
          detailUrl
        })
        updateTask({ credential: record })
      }
    }

    // 2. 导航至 Key 详情页并读取实际绑定的服务账号（若 /apis/credentials 未定位到具体链接，回 Studio 页点开详情抽屉）
    const navDetail = await guard.navigateLockedTab(detailUrl, signal)
    if (!navDetail.ok) {
      pauseTask(navDetail.reason, navDetail.detail, { canReverify: true })
      return { ok: false }
    }

    if (!/\/(?:credentials\/key|api-keys)\/[^/?#]+/i.test(detailUrl)) {
      await abortableSleep(1200, signal)
      const readyOpen = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (readyOpen.ok) {
        await openNativeKeyDetailOnPage(readyOpen.wc, record.displayName)
      }
    }

    let detailSnap = null as Awaited<ReturnType<typeof inspectApiKeyDetailPage>> | null
    const dWait = Date.now()
    while (!signal.aborted && Date.now() - dWait < 12_000) {
      await abortableSleep(900, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail, { canReverify: true })
        return { ok: false }
      }
      detailSnap = await inspectApiKeyDetailPage(ready.wc, projectId)
      if (
        detailSnap.needMfa ||
        detailSnap.needLogin ||
        detailSnap.accessDenied ||
        detailSnap.boundServiceAccount ||
        (!detailSnap.loading && Date.now() - dWait >= 2500)
      ) {
        break
      }
    }

    if (!detailSnap || signal.aborted) return { ok: false }
    if (detailSnap.needMfa) {
      pauseTask('mfa_required', undefined, { canReverify: true })
      return { ok: false }
    }
    if (detailSnap.needLogin) {
      pauseTask('login_required', undefined, { canReverify: true })
      return { ok: false }
    }
    if (detailSnap.accessDenied) {
      pauseTask('project_access_denied', '无权查看新建 API Key 详情页', { canReverify: true })
      return { ok: false }
    }

    // 3. 在详情页顺便短暂读取原 Key（仅存主进程内存供 Step 3 单测，绝不外泄）
    if (!ephemeralApiKey) {
      const readyKey = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (readyKey.ok) {
        const readKey = await readEphemeralApiKeyFromPage(readyKey.wc, {
          allowClickShowKey: true,
          targetDisplayName: record.displayName,
          closeDialogAfter: true
        })
        if (readKey.ok && readKey.key) {
          ephemeralApiKey = readKey.key
          if (readKey.maskedId && !record.maskedId) {
            record = await saveDeliveryRecord({ ...record, maskedId: readKey.maskedId })
          }
        }
      }
    }

    const resolvedBoundSa =
      (isValidServiceAccountEmail(detailSnap.boundServiceAccount)
        ? detailSnap.boundServiceAccount.trim().toLowerCase()
        : null) ||
      (isValidServiceAccountEmail(record.boundServiceAccount)
        ? record.boundServiceAccount.trim().toLowerCase()
        : null)

    const updatedUrl =
      detailSnap.href &&
      isOfficialGoogleConsoleUrl(detailSnap.href) &&
      /\/(?:credentials\/key|api-keys)\/[^/?#]+/i.test(detailSnap.href)
        ? detailSnap.href
        : detailUrl

    record = await saveDeliveryRecord({
      ...record,
      displayName: detailSnap.displayName || record.displayName,
      resourceId: detailSnap.resourceId || record.resourceId,
      maskedId: detailSnap.maskedId || record.maskedId,
      boundServiceAccount: resolvedBoundSa,
      restrictionSummary: detailSnap.restrictionText || record.restrictionSummary,
      detailUrl: updatedUrl
    })
    updateTask({
      credential: record,
      boundServiceAccount: resolvedBoundSa
    })

    if (!resolvedBoundSa) {
      pauseTask(
        'sa_binding_not_found',
        `项目 ${projectId} 密钥「${record.displayName}」详情页未检测到绑定的服务账号邮箱`,
        { canReverify: true }
      )
      return { ok: false }
    }

    keyDetailsVerified = true
    pushTimeline(
      'check_sa_permission',
      'ok',
      `已从密钥详情读取实际绑定服务账号：${resolvedBoundSa}`
    )
    return { ok: true, boundServiceAccount: resolvedBoundSa, record }
  }

  /** Step 6（新增步骤 1 & 2）：读取 Key 绑定服务账号、核对 aiplatform.endpoints.predict，缺权限时确认补授 roles/aiplatform.user 或暂停待管理员处理 */
  async function runStepCheckSaPermission(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId || !currentTask.credential) return false
    const projectId = currentTask.projectId

    updateTask({
      status: 'checking_sa_permission',
      currentStep: 'check_sa_permission',
      pauseReason: null,
      statusMessage: t('vtApi.status.checking_sa_permission')
    })

    // 1. 从 Key 详情读取实际绑定的服务账号（并确保内存持有同一把原 Key）
    const keyInfo = await ensureKeyDetailsAndBoundSa(signal, {
      forceReadKeyDetails: !keyDetailsVerified || !isValidServiceAccountEmail(currentTask.boundServiceAccount)
    })
    if (!keyInfo.ok || signal.aborted || !currentTask) return false
    const { boundServiceAccount } = keyInfo
    let record = keyInfo.record

    // 2. 导航至项目 IAM 页，核对绑定服务账号的项目级角色及当前登录账号是否具备授权权限
    const iamUrl = VT_OFFICIAL_URLS.projectIam(projectId)
    const navIam = await guard.navigateLockedTab(iamUrl, signal)
    if (!navIam.ok) {
      pauseTask(navIam.reason, navIam.detail, { canReverify: true })
      return false
    }

    let iamSnap = null as Awaited<ReturnType<typeof inspectProjectIamPage>> | null
    const iWait = Date.now()
    while (!signal.aborted && Date.now() - iWait < 12_000) {
      await abortableSleep(1000, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail, { canReverify: true })
        return false
      }
      iamSnap = await inspectProjectIamPage(ready.wc, boundServiceAccount)
      if (
        iamSnap.needMfa ||
        iamSnap.needLogin ||
        iamSnap.accessDenied ||
        iamSnap.principalFound ||
        (!iamSnap.loading && Date.now() - iWait >= 2800)
      ) {
        break
      }
    }

    if (!iamSnap || signal.aborted || !currentTask) return false
    if (iamSnap.needMfa) {
      pauseTask('mfa_required', undefined, { canReverify: true })
      return false
    }
    if (iamSnap.needLogin) {
      pauseTask('login_required', undefined, { canReverify: true })
      return false
    }

    // 3. 若已拿到原 Key，发起一次 global / gemini-4-carbon 实测探针以精准识别 HTTP 200 或 403 aiplatform.endpoints.predict
    let initialProbe: VtApiCallTestRecord | null = null
    if (ephemeralApiKey) {
      updateTask({
        statusMessage: `正在核对 ${boundServiceAccount} 的 ${VT_API_REQUIRED_PREDICT_PERMISSION} 调用权限…`
      })
      initialProbe = await runSingleCarbonProbe(projectId)
      if (signal.aborted || !currentTask) return false

      record = await saveDeliveryRecord({
        ...record,
        verificationStatus: initialProbe.passed ? 'verified_call' : 'created',
        callTest: initialProbe
      })
      updateTask({ credential: record })

      // 已经直接返回 HTTP 200 且有文本 → 权限齐全且已测通，无需补授，直达交付
      if (initialProbe.passed) {
        const passedCheck: VtApiSaPermissionCheck = {
          projectId,
          serviceAccountEmail: boundServiceAccount,
          requiredPermission: VT_API_REQUIRED_PREDICT_PERMISSION,
          recommendedRole: VT_API_RECOMMENDED_SA_ROLE,
          hasPredictPermission: true,
          canGrantRole: iamSnap.canGrantRole,
          detectedRoles: iamSnap.detectedRoles,
          probeHttpStatus: initialProbe.httpStatus,
          probeSummary: initialProbe.summary,
          checkedAt: Date.now()
        }
        updateTask({ saPermissionCheck: passedCheck })
        pushTimeline(
          'check_sa_permission',
          'ok',
          `绑定服务账号 ${boundServiceAccount} 具备 ${VT_API_REQUIRED_PREDICT_PERMISSION}，原 Key 单测直接通过：${initialProbe.summary}`
        )
        return true
      }
    }

    const probeDeniedPredict = Boolean(initialProbe && initialProbe.category === 'permission_predict')
    const hasPredictInIam = !iamSnap.accessDenied && iamSnap.hasPredictRole

    const permCheck: VtApiSaPermissionCheck = {
      projectId,
      serviceAccountEmail: boundServiceAccount,
      requiredPermission: VT_API_REQUIRED_PREDICT_PERMISSION,
      recommendedRole: VT_API_RECOMMENDED_SA_ROLE,
      hasPredictPermission: hasPredictInIam && !probeDeniedPredict,
      canGrantRole: iamSnap.accessDenied ? false : iamSnap.canGrantRole,
      detectedRoles: iamSnap.detectedRoles,
      probeHttpStatus: initialProbe?.httpStatus ?? null,
      probeSummary: initialProbe?.summary,
      checkedAt: Date.now()
    }
    updateTask({ saPermissionCheck: permCheck })

    // 场景 A：项目 IAM 已显式授予了含 predict 权限的角色（如刚由管理员补好或刚同步）→ 直接进入 Step 3 等待生效并用原 Key 单测
    if (hasPredictInIam) {
      pushTimeline(
        'check_sa_permission',
        'ok',
        probeDeniedPredict
          ? `项目 IAM 已包含 ${iamSnap.detectedRoles.join(' / ')}，当前 403 可能处于生效同步期，进入原 Key 生效等待与单测`
          : `项目 IAM 确认 ${boundServiceAccount} 已具备预测调用角色（${iamSnap.detectedRoles.join(' / ')}），进入原 Key 单测`
      )
      return true
    }

    // 场景 B：缺少 aiplatform.endpoints.predict 权限（IAM 未授含 predict 角色，或实测返回 403 aiplatform.endpoints.predict）
    const missingBanner = `Key 已创建，绑定服务账号缺少 Vertex 调用权限（项目 ID：${projectId} · 服务账号：${boundServiceAccount}${
      initialProbe ? ` · ${initialProbe.summary}` : ''
    }）`
    pushTimeline('check_sa_permission', 'warn', missingBanner)
    updateTask({ statusMessage: missingBanner })

    // 场景 B1：当前登录账号无权在当前项目授权 → 暂停并明确列出项目 ID 与服务账号邮箱，由管理员处理后再继续
    if (iamSnap.accessDenied || !iamSnap.canGrantRole) {
      pauseTask(
        'sa_iam_admin_required',
        `项目 ID：${projectId} · 服务账号：${boundServiceAccount}${
          initialProbe ? ` · ${initialProbe.summary}` : ''
        }`,
        { canReverify: true }
      )
      return false
    }

    // 场景 B2：当前登录账号具备授权权限 → 弹出原生确认 Sheet 列出项目 ID 与服务账号邮箱，经用户确认后补授 roles/aiplatform.user
    const mainWin = deps.getMainWindow()
    if (!mainWin || mainWin.isDestroyed()) {
      pauseTask('session_switched', '主窗口不可用', { canReverify: true })
      return false
    }

    const grantSummary: VtApiSaRoleGrantSummary = {
      projectId,
      serviceAccountEmail: boundServiceAccount,
      requiredPermission: VT_API_REQUIRED_PREDICT_PERMISSION,
      roleToGrant: VT_API_RECOMMENDED_SA_ROLE,
      roleDisplayName: 'Vertex AI User',
      probeHttpStatus: initialProbe?.httpStatus ?? null,
      probeSummary: initialProbe?.summary,
      iamPageUrl: iamUrl
    }

    const confirmRes = await showVtSaRoleConfirmSheet(mainWin, grantSummary, {
      getResolvedTheme: deps.getResolvedTheme
    })
    if (signal.aborted || !currentTask) return false

    if (confirmRes.status !== 'vt-sa-role-confirmed') {
      pauseTask(
        'sa_permission_missing',
        `项目 ID：${projectId} · 服务账号：${boundServiceAccount}（用户未确认自动补授，可手工补授 ${VT_API_RECOMMENDED_SA_ROLE} 后点「继续」）`,
        { canReverify: true }
      )
      return false
    }

    // 用户确认后，在当前项目 IAM 页单次补授 roles/aiplatform.user
    updateTask({
      status: 'granting_sa_role',
      currentStep: 'check_sa_permission',
      statusMessage: `正在项目 ${projectId} 为 ${boundServiceAccount} 补授 ${VT_API_RECOMMENDED_SA_ROLE}…`
    })

    const preGrant = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!preGrant.ok) {
      pauseTask(preGrant.reason, preGrant.detail, { canReverify: true })
      return false
    }

    const granted = await grantProjectIamRoleOnce(
      preGrant.wc,
      boundServiceAccount,
      VT_API_RECOMMENDED_SA_ROLE
    )
    if (!granted.ok) {
      if (granted.reason === 'permission_denied') {
        pauseTask(
          'sa_iam_admin_required',
          `项目 ID：${projectId} · 服务账号：${boundServiceAccount} · ${granted.detail || '当前账号无权授予 IAM 角色'}`,
          { canReverify: true }
        )
        return false
      }
      pauseTask(
        granted.reason === 'ambiguous' ? 'ambiguous_control' : 'dom_changed',
        `项目 ID：${projectId} · 服务账号：${boundServiceAccount} · ${granted.detail || '补授 roles/aiplatform.user 失败，请在右侧手工补授后点「继续」'}`,
        { canReverify: true }
      )
      return false
    }

    saRoleJustGranted = true
    pushTimeline(
      'check_sa_permission',
      'ok',
      `已在项目 ${projectId} 为 ${boundServiceAccount} 提交补授 ${VT_API_RECOMMENDED_SA_ROLE}，等待 IAM 生效并用原 Key 单测`
    )

    // 复检 IAM 表确认角色已写入（不阻断进入 Step 3，但能提前记录角色列表）
    await abortableSleep(2200, signal)
    if (signal.aborted || !currentTask) return false
    const navVerifyIam = await guard.navigateLockedTab(iamUrl, signal)
    if (navVerifyIam.ok) {
      await abortableSleep(1800, signal)
      const postReady = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (postReady.ok) {
        const postIam = await inspectProjectIamPage(postReady.wc, boundServiceAccount)
        updateTask({
          saPermissionCheck: {
            ...permCheck,
            hasPredictPermission: postIam.hasPredictRole,
            detectedRoles: postIam.detectedRoles,
            checkedAt: Date.now()
          }
        })
      }
    }

    return true
  }

  /** Step 7（新增步骤 3）：等权限生效，沿用同一把原 Key 在 global 单测 gemini-4-carbon，仅 HTTP 200 且有文本才标记「已测通」 */
  async function runStepVerifyCallWithOriginalKey(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId || !currentTask.credential) return false
    const projectId = currentTask.projectId
    let record = currentTask.credential

    // 若在 Step 6 探针阶段已确认 HTTP 200 且返回非空文本，直接进入交付
    if (record.verificationStatus === 'verified_call' && record.callTest?.passed) {
      return true
    }

    // 若内存中尚未缓存原 Key，回到同一把原 Key 详情页读取（绝不新建第二把 Key）
    if (!ephemeralApiKey) {
      const keyInfo = await ensureKeyDetailsAndBoundSa(signal, { forceReadKeyDetails: true })
      if (!keyInfo.ok || signal.aborted || !currentTask) return false
      record = keyInfo.record
    }

    if (!ephemeralApiKey) {
      pauseTask(
        'call_test_failed',
        `项目 ${projectId} 原密钥「${record.displayName}」未能从详情页读取到密钥正文用于单测（已沿用原 Key，未重复创建），请在右侧打开详情页后重试`,
        { canReverify: true }
      )
      return false
    }

    updateTask({
      status: 'testing_call',
      currentStep: 'verify_call',
      pauseReason: null,
      statusMessage: t('vtApi.status.testing_call')
    })

    // 刚补授 roles/aiplatform.user 时 Google IAM 传播通常需 10~60 秒，最多轮询 7 轮（约 105 秒）且全程沿用同一把原 Key
    const waitScheduleMs = saRoleJustGranted
      ? [5000, 10_000, 15_000, 15_000, 20_000, 20_000, 20_000]
      : [0, 8000, 15_000, 20_000, 20_000]

    let lastResult: VtApiCallTestRecord | null = null
    let networkRetried = false

    for (let i = 0; i < waitScheduleMs.length; i += 1) {
      const waitMs = waitScheduleMs[i]
      if (waitMs > 0) {
        updateTask({
          statusMessage: `正在等待权限生效（${Math.round(waitMs / 1000)} 秒后第 ${i + 1}/${waitScheduleMs.length} 次使用原 Key 单测 ${VT_API_DEFAULT_TEST_REGION} / ${VT_API_DEFAULT_TEST_MODEL}）…`
        })
        await abortableSleep(waitMs, signal)
      }
      if (signal.aborted || !currentTask) return false

      updateTask({
        statusMessage: `正在使用原 Key 在 ${VT_API_DEFAULT_TEST_REGION} 单测 ${VT_API_DEFAULT_TEST_MODEL}（第 ${i + 1}/${waitScheduleMs.length} 次）…`
      })
      const result = await runSingleCarbonProbe(projectId)
      if (signal.aborted || !currentTask) return false
      lastResult = result

      // 严格：只有返回 HTTP 200 且有非空文本才写入 verified_call（「已测通」）
      const isStrictlyVerified = result.httpStatus === 200 && result.returnedText && result.passed
      record = await saveDeliveryRecord({
        ...record,
        verificationStatus: isStrictlyVerified ? 'verified_call' : 'created',
        callTest: result
      })
      updateTask({ credential: record })

      if (isStrictlyVerified) {
        saRoleJustGranted = false
        if (currentTask.saPermissionCheck) {
          updateTask({
            saPermissionCheck: {
              ...currentTask.saPermissionCheck,
              hasPredictPermission: true,
              probeHttpStatus: 200,
              probeSummary: result.summary,
              checkedAt: Date.now()
            }
          })
        }
        pushTimeline(
          'verify_call',
          'ok',
          `原 Key 单测 ${VT_API_DEFAULT_TEST_REGION} / ${VT_API_DEFAULT_TEST_MODEL} 已测通：${result.summary}`
        )
        return true
      }

      pushTimeline(
        'verify_call',
        'warn',
        `第 ${i + 1}/${waitScheduleMs.length} 次原 Key 单测未通过：${result.summary}`
      )

      // 仅对 403 权限传播延迟持续等待轮询；网络瞬断最多补测 1 次；404/结算/空文本等立即收口不盲等
      if (result.category === 'permission_predict' || result.category === 'permission') {
        continue
      }
      if (result.category === 'network' && !networkRetried) {
        networkRetried = true
        await abortableSleep(3000, signal)
        continue
      }
      break
    }

    if (signal.aborted || !currentTask) return false
    const saLabel = currentTask.boundServiceAccount ? `（服务账号：${currentTask.boundServiceAccount}）` : ''
    const summaryText = lastResult ? lastResult.summary : '未收到有效响应'

    // 若等待结束后依然是 403 预测权限拒绝，明确提示权限仍在生效或仍缺权，且严禁标「已测通」、严禁重复建 Key
    if (lastResult?.category === 'permission_predict') {
      pauseTask(
        'call_test_failed',
        `项目 ${projectId}${saLabel} 使用原 Key 单测 ${VT_API_DEFAULT_TEST_MODEL} 仍返回 ${summaryText}（权限可能仍在传播中或被上层拒绝策略拦截；沿用原 Key，可稍候点「继续」复测）`,
        { canReverify: true }
      )
      return false
    }

    pauseTask(
      'call_test_failed',
      `项目 ${projectId} 使用原 Key 单测 ${VT_API_DEFAULT_TEST_REGION} / ${VT_API_DEFAULT_TEST_MODEL} 未通过：${summaryText}（沿用原 Key，未重复创建）`,
      { canReverify: true }
    )
    return false
  }

  /** Step 8（交付）：回到原 Key 的 Google 原生详情页并展示最终「已测通」状态 */
  async function runStepDeliver(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId || !currentTask.credential) return false
    const projectId = currentTask.projectId
    const record = currentTask.credential

    const navDetail = await guard.navigateLockedTab(record.detailUrl, signal)
    if (navDetail.ok) {
      await abortableSleep(1000, signal)
      const readyForDetail = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (readyForDetail.ok) {
        await openNativeKeyDetailOnPage(readyForDetail.wc, record.displayName)
      }
    }

    const strictlyVerified =
      record.verificationStatus === 'verified_call' &&
      record.callTest?.httpStatus === 200 &&
      record.callTest?.returnedText === true

    const finalStatus: VtApiTaskStatus = strictlyVerified ? 'verified_call' : 'created'
    clearEphemeralSecret()

    pushTimeline(
      'deliver',
      strictlyVerified ? 'ok' : 'warn',
      strictlyVerified
        ? `项目 ${projectId} 原密钥「${record.displayName}」已完成权限校验并通过 ${VT_API_DEFAULT_TEST_REGION} / ${VT_API_DEFAULT_TEST_MODEL} 单测（${record.callTest?.summary ?? 'HTTP 200'}）`
        : `项目 ${projectId} 原密钥「${record.displayName}」已创建（尚未测通）`
    )

    updateTask({
      status: finalStatus,
      currentStep: 'deliver',
      pauseReason: null,
      credential: record,
      canResume: false,
      canRetryCreate: false,
      canReverify: !strictlyVerified,
      statusMessage: strictlyVerified
        ? `已测通！项目 ${projectId} 原密钥「${record.displayName}」通过 ${VT_API_DEFAULT_TEST_REGION} / ${VT_API_DEFAULT_TEST_MODEL}（${record.callTest?.summary ?? 'HTTP 200'}），请在右侧使用 Google 原生按钮复制`
        : `项目 ${projectId} 原密钥「${record.displayName}」已创建但尚未测通，可点「重新核验」用原 Key 复测`,
      finishedAt: strictlyVerified ? Date.now() : null
    })
    return true
  }

  /** Step 5A：单次点击「创建 API 密钥」并立即进入回读 */
  async function runStepCreateAndReadback(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId

    updateTask({
      status: 'creating_key',
      currentStep: 'create_key',
      pauseReason: null,
      canRetryCreate: false,
      statusMessage: t('vtApi.status.creating_key')
    })

    const ready = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!ready.ok) {
      pauseTask(ready.reason, ready.detail)
      return false
    }

    // 写入前再次确认位于官方密钥页并刷新最新基线
    if (!ready.wc.getURL().includes('/api-keys')) {
      const nav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
      if (!nav.ok) {
        pauseTask(nav.reason, nav.detail)
        return false
      }
      await abortableSleep(1200, signal)
    }

    const preSnapCheck = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!preSnapCheck.ok) {
      pauseTask(preSnapCheck.reason, preSnapCheck.detail)
      return false
    }
    const preSnap = await inspectGeminiApiKeysPage(preSnapCheck.wc)
    if (preSnap.createButtonState !== 'enabled') {
      pauseTask(
        preSnap.createButtonState === 'ambiguous' ? 'ambiguous_control' : 'dom_changed',
        '写入前复核发现「创建 API 密钥」按钮不可用'
      )
      return false
    }
    baselineKeys = preSnap.keys

    // 写入单次提交（一旦发出，writeCommitted = true，严禁自动重试）
    updateTask({ writeCommitted: true })
    const clicked = await clickCreateApiKeyOnce(preSnapCheck.wc)
    if (!clicked.ok) {
      updateTask({ writeCommitted: false })
      pauseTask(clicked.reason === 'ambiguous' ? 'ambiguous_control' : 'dom_changed', clicked.detail)
      return false
    }

    pushTimeline('create_key', 'info', '已向 Google 控制台提交一次「创建 API 密钥」点击，进入回读校验…')
    return runReadbackVerification(signal, false)
  }

  async function executePipeline(
    startFromStep: VtApiStepId,
    opts?: { readbackOnlyForCreateStep?: boolean }
  ): Promise<void> {
    if (runningLoop || !currentTask) return
    runningLoop = true
    pendingCancelAfterWrite = false
    runAbort = new AbortController()
    const signal = runAbort.signal

    try {
      const order: VtApiStepId[] = [
        'select_project',
        'check_readiness',
        'handle_policy',
        'create_key',
        'check_sa_permission',
        'verify_call',
        'deliver'
      ]
      const startIdx = Math.max(0, order.indexOf(startFromStep))
      for (let i = startIdx; i < order.length; i += 1) {
        if (signal.aborted || !currentTask) return
        const step = order[i]
        let ok = false
        if (step === 'select_project') ok = await runStepSelectProject(signal)
        else if (step === 'check_readiness') ok = await runStepCheckReadiness(signal)
        else if (step === 'handle_policy') ok = await runStepHandlePolicy(signal)
        else if (step === 'create_key') {
          // 防重红线：若原 Key 已创建（credential 非空），绝不再次点击创建，直接沿用原 Key 进入后续核验
          if (currentTask.credential) {
            ok = true
          } else if (opts?.readbackOnlyForCreateStep) {
            ok = await runReadbackVerification(signal, true)
          } else {
            ok = await runStepCreateAndReadback(signal)
          }
        } else if (step === 'check_sa_permission') ok = await runStepCheckSaPermission(signal)
        else if (step === 'verify_call') ok = await runStepVerifyCallWithOriginalKey(signal)
        else if (step === 'deliver') ok = await runStepDeliver(signal)
        if (!ok) return
      }
    } catch (err) {
      if (currentTask && isActiveStatus(currentTask.status)) {
        const msg = redactSensitiveText(err instanceof Error ? err.message : String(err))
        pushTimeline(currentTask.currentStep, 'err', `执行异常：${msg}`)
        updateTask({
          status: 'failed',
          statusMessage: `执行异常：${msg}`,
          canResume: false,
          finishedAt: Date.now()
        })
      }
    } finally {
      runningLoop = false
      runAbort = null
    }
  }

  async function startTask(sessionId: string): Promise<VtApiActionResult> {
    if (!SESSION_ID_RE.test(sessionId)) {
      return { ok: false, error: '目标会话 ID 非法' }
    }

    // 单飞约束：已有活跃或暂停任务时，不重复新建，返回同一任务并仅聚焦其会话与锁定标签（绝不打断正在加载的页面）
    if (
      currentTask &&
      (isActiveStatus(currentTask.status) || currentTask.status === 'paused')
    ) {
      if (currentTask.sessionId === sessionId && currentTask.lockedTabId) {
        void guard.focusLockedTabOnly(sessionId)
      }
      broadcastState()
      return {
        ok: true,
        alreadyRunning: true,
        state: cloneState(currentTask)
      }
    }

    clearEphemeralSecret()
    keyDetailsVerified = false
    saRoleJustGranted = false
    const taskId = `vt-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`
    currentTask = {
      taskId,
      sessionId,
      accountName: sessionId,
      status: 'locking_session',
      currentStep: 'lock_session',
      lockedTabId: null,
      lockedWindowId: null,
      projectId: null,
      projectName: null,
      boundServiceAccount: null,
      saPermissionCheck: null,
      pauseReason: null,
      statusMessage: t('vtApi.status.locking_session'),
      writeCommitted: false,
      canRetryCreate: false,
      canResume: false,
      canReverify: false,
      credential: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
      timeline: [
        {
          ts: Date.now(),
          step: 'lock_session',
          level: 'info',
          message: '正在切换到目标谷歌账号并新开专用任务标签…'
        }
      ]
    }
    broadcastState()

    // 确保该账号的代理桥与防泄漏策略在激活前就绪
    await deps.proxyBridge.applyForSession(sessionId).catch(() => undefined)
    deps.antiLeak.applyForSession(sessionId)

    const locked = await guard.lockSessionAndOpenTaskTab(
      sessionId,
      VT_OFFICIAL_URLS.resourceManager(),
      (reason, detail) => {
        if (currentTask && isActiveStatus(currentTask.status)) {
          pauseTask(reason, detail)
        }
      }
    )

    if (!locked.ok) {
      pushTimeline('lock_session', 'err', locked.error)
      updateTask({
        accountName: locked.accountName,
        status: 'failed',
        statusMessage: locked.error,
        finishedAt: Date.now()
      })
      return { ok: false, error: locked.error, state: cloneState(currentTask) }
    }

    pushTimeline('lock_session', 'ok', `已锁定会话「${locked.accountName}」及专用任务标签 ${locked.binding.tabId}`)
    updateTask({
      accountName: locked.accountName,
      lockedTabId: locked.binding.tabId,
      lockedWindowId: locked.binding.windowId
    })

    // 异步驱动后续步骤，立即返回任务状态让工作台展示实时进度
    void executePipeline('select_project')
    return { ok: true, state: cloneState(currentTask) }
  }

  async function resumeTask(taskId: string): Promise<VtApiActionResult> {
    if (!currentTask || currentTask.taskId !== taskId) {
      return { ok: false, error: '当前没有可恢复的 VT API 任务' }
    }
    if (currentTask.status !== 'paused') {
      return { ok: true, state: cloneState(currentTask) }
    }

    const fallbackUrl = currentTask.projectId
      ? currentTask.currentStep === 'check_sa_permission'
        ? VT_OFFICIAL_URLS.projectIam(currentTask.projectId)
        : currentTask.currentStep === 'verify_call' || currentTask.currentStep === 'deliver'
          ? (currentTask.credential?.detailUrl ?? VT_OFFICIAL_URLS.geminiApiKeys(currentTask.projectId))
          : currentTask.currentStep === 'handle_policy'
            ? VT_OFFICIAL_URLS.geminiApiKeys(currentTask.projectId)
            : currentTask.currentStep === 'check_readiness'
              ? VT_OFFICIAL_URLS.vertexApiLibrary(currentTask.projectId)
              : VT_OFFICIAL_URLS.geminiApiKeys(currentTask.projectId)
      : VT_OFFICIAL_URLS.resourceManager()

    const relocked = await guard.relockForResume(
      currentTask.sessionId,
      fallbackUrl,
      (reason, detail) => {
        if (currentTask && isActiveStatus(currentTask.status)) {
          pauseTask(reason, detail)
        }
      }
    )
    if (!relocked.ok) {
      pauseTask('session_switched', relocked.error)
      return { ok: false, error: relocked.error, state: cloneState(currentTask) }
    }

    const prevPauseReason = currentTask.pauseReason
    updateTask({
      lockedTabId: relocked.binding.tabId,
      lockedWindowId: relocked.binding.windowId,
      pauseReason: null,
      canResume: false
    })
    pushTimeline(currentTask.currentStep, 'info', '重新校验会话与标签绑定通过，恢复执行…')

    // 若原 Key 已经创建，绝不重回 create_key；始终沿用同一把原 Key 继续权限核验与单测
    if (currentTask.credential) {
      const resumeDirectVerify =
        currentTask.currentStep === 'verify_call' &&
        Boolean(currentTask.saPermissionCheck?.hasPredictPermission) &&
        prevPauseReason !== 'sa_iam_admin_required' &&
        prevPauseReason !== 'sa_permission_missing' &&
        prevPauseReason !== 'sa_binding_not_found'
      void executePipeline(resumeDirectVerify ? 'verify_call' : 'check_sa_permission')
      return { ok: true, state: cloneState(currentTask) }
    }

    // 若已提交过创建写入但尚未拿到 Key 记录，恢复时先回读，确认建出后自动衔接权限核验与单测，绝不直接重点击创建
    if (currentTask.writeCommitted && currentTask.currentStep === 'create_key') {
      void executePipeline('create_key', { readbackOnlyForCreateStep: true })
      return { ok: true, state: cloneState(currentTask) }
    }

    const nextStep: VtApiStepId =
      currentTask.currentStep === 'lock_session'
        ? 'select_project'
        : currentTask.currentStep === 'deliver'
          ? 'check_sa_permission'
          : currentTask.currentStep
    void executePipeline(nextStep)
    return { ok: true, state: cloneState(currentTask) }
  }

  async function retryCreate(taskId: string): Promise<VtApiActionResult> {
    if (!currentTask || currentTask.taskId !== taskId) {
      return { ok: false, error: '当前没有匹配的任务' }
    }
    if (!currentTask.canRetryCreate || !currentTask.projectId || currentTask.credential) {
      return { ok: false, error: '仅在回读确认未建出新密钥后才允许人工重试创建' }
    }
    const relocked = await guard.relockForResume(
      currentTask.sessionId,
      VT_OFFICIAL_URLS.geminiApiKeys(currentTask.projectId),
      (reason, detail) => {
        if (currentTask && isActiveStatus(currentTask.status)) pauseTask(reason, detail)
      }
    )
    if (!relocked.ok) {
      return { ok: false, error: relocked.error, state: cloneState(currentTask) }
    }
    updateTask({
      lockedTabId: relocked.binding.tabId,
      lockedWindowId: relocked.binding.windowId,
      writeCommitted: false,
      canRetryCreate: false
    })
    pushTimeline('create_key', 'info', '用户确认回读无新密钥后发起人工重试创建…')
    void executePipeline('create_key')
    return { ok: true, state: cloneState(currentTask) }
  }

  async function reverifyTask(taskId: string): Promise<VtApiActionResult> {
    if (!currentTask || currentTask.taskId !== taskId || !currentTask.projectId) {
      return { ok: false, error: '当前没有可核验的任务' }
    }
    const targetUrl = currentTask.credential
      ? currentTask.credential.detailUrl
      : VT_OFFICIAL_URLS.geminiApiKeys(currentTask.projectId)
    const relocked = await guard.relockForResume(
      currentTask.sessionId,
      targetUrl,
      (reason, detail) => {
        if (currentTask && isActiveStatus(currentTask.status)) pauseTask(reason, detail)
      }
    )
    if (!relocked.ok) {
      return { ok: false, error: relocked.error, state: cloneState(currentTask) }
    }
    updateTask({
      lockedTabId: relocked.binding.tabId,
      lockedWindowId: relocked.binding.windowId,
      pauseReason: null,
      canResume: false,
      canReverify: false
    })
    // 若原 Key 已存在，沿用原 Key 重新执行权限核验与 Carbon 单测；否则先只读回读列表确认是否已创建
    if (currentTask.credential) {
      pushTimeline('check_sa_permission', 'info', '沿用原 Key 重新核验绑定服务账号权限并单测 Carbon…')
      void executePipeline('check_sa_permission')
    } else {
      void executePipeline('create_key', { readbackOnlyForCreateStep: true })
    }
    return { ok: true, state: cloneState(currentTask) }
  }

  async function cancelTask(taskId: string): Promise<VtApiActionResult> {
    if (!currentTask || currentTask.taskId !== taskId) {
      return { ok: true, state: cloneState(currentTask) }
    }
    // 若写入已提交且正在等待回读：停止只拦截后续新动作，已提交的创建按回读结果报告
    if (
      currentTask.writeCommitted &&
      (currentTask.status === 'creating_key' || currentTask.status === 'verifying_readback')
    ) {
      pendingCancelAfterWrite = true
      pushTimeline(currentTask.currentStep, 'warn', '已收到停止指令：创建点击已提交，将按回读结果如实回报')
      updateTask({ statusMessage: '已停止后续动作，正在回读确认已提交的创建结果…' })
      return { ok: true, state: cloneState(currentTask) }
    }

    if (runAbort && !runAbort.signal.aborted) {
      runAbort.abort()
    }
    clearEphemeralSecret()
    keyDetailsVerified = false
    saRoleJustGranted = false
    guard.release()
    pushTimeline(currentTask.currentStep, 'warn', '用户已手动停止任务')
    updateTask({
      status: 'cancelled',
      pauseReason: null,
      canResume: false,
      canRetryCreate: false,
      canReverify: false,
      statusMessage: t('vtApi.status.cancelled'),
      finishedAt: Date.now()
    })
    return { ok: true, state: cloneState(currentTask) }
  }

  function dismissTask(): VtApiActionResult {
    if (currentTask && isActiveStatus(currentTask.status)) {
      return { ok: false, error: '任务仍在运行中，请先停止后再收起' }
    }
    clearEphemeralSecret()
    keyDetailsVerified = false
    saRoleJustGranted = false
    guard.release()
    currentTask = null
    broadcastState()
    return { ok: true, state: null }
  }

  async function openKeyDetails(sessionId: string): Promise<VtApiActionResult> {
    if (!SESSION_ID_RE.test(sessionId)) {
      return { ok: false, error: '会话 ID 非法' }
    }
    const db = await deps.storage.load()
    const rec =
      (currentTask?.sessionId === sessionId ? currentTask.credential : null) ??
      db.vtApiRecords[sessionId] ??
      null
    if (!rec) {
      return { ok: false, error: '该账号尚无已创建的 Vertex API 密钥记录' }
    }
    const ok = await guard.focusLockedOrOpenUrl(sessionId, rec.detailUrl)
    return ok ? { ok: true, state: cloneState(currentTask) } : { ok: false, error: '无法打开密钥详情页' }
  }

  async function recordManualTest(
    payload: VtApiRecordManualTestPayload
  ): Promise<VtApiActionResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId) || !isValidProjectId(payload.projectId)) {
      return { ok: false, error: '单测记录参数非法' }
    }
    const db = await deps.storage.load()
    const existing =
      (currentTask?.sessionId === payload.sessionId ? currentTask.credential : null) ??
      db.vtApiRecords[payload.sessionId] ??
      null
    if (!existing) {
      return { ok: false, error: '未找到对应的已创建密钥记录' }
    }

    const updated = await saveDeliveryRecord({
      ...existing,
      verificationStatus: payload.passed ? 'verified_manual' : existing.verificationStatus,
      manualTest: {
        model: (payload.model || VT_API_DEFAULT_TEST_MODEL).trim(),
        region: (payload.region || VT_API_DEFAULT_REGION_MAP).trim(),
        passed: Boolean(payload.passed),
        note: payload.note?.trim() || undefined,
        testedAt: Date.now()
      }
    })

    if (currentTask && currentTask.sessionId === payload.sessionId) {
      pushTimeline(
        'deliver',
        payload.passed ? 'ok' : 'warn',
        `人工单测 ${updated.manualTest?.model}（${updated.manualTest?.region}）：${payload.passed ? '已测通' : '未通过'}`
      )
      updateTask({
        credential: updated,
        status: payload.passed ? 'verified_manual' : currentTask.status,
        statusMessage: payload.passed
          ? `项目 ${updated.projectId} 密钥「${updated.displayName}」已通过 ${updated.manualTest?.model} 联通单测`
          : `项目 ${updated.projectId} 人工单测未通过，请核查中转配置与配额`
      })
    }

    return { ok: true, state: cloneState(currentTask) }
  }

  function isSessionLocked(sessionId: string): boolean {
    if (!currentTask || !sessionId) return false
    return (
      currentTask.sessionId === sessionId &&
      (isActiveStatus(currentTask.status) || currentTask.status === 'paused')
    )
  }

  function onSessionsDeleted(sessionIds: string[]): void {
    const idSet = new Set(sessionIds)
    if (currentTask && idSet.has(currentTask.sessionId)) {
      if (runAbort && !runAbort.signal.aborted) runAbort.abort()
      clearEphemeralSecret()
      keyDetailsVerified = false
      saRoleJustGranted = false
      guard.release()
      currentTask = null
      broadcastState()
    }
    void deps.storage
      .mutate((db) => {
        for (const id of sessionIds) delete db.vtApiRecords[id]
      })
      .then(() => broadcastRecords())
  }

  function registerIpc(): void {
    ipcMain.handle(VT_API_CHANNELS.getState, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return cloneState(currentTask)
    })
    ipcMain.handle(VT_API_CHANNELS.listRecords, async (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      const db = await deps.storage.load()
      return { ...db.vtApiRecords }
    })
    ipcMain.handle(VT_API_CHANNELS.start, async (event, sessionId: unknown) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (typeof sessionId !== 'string') return { ok: false, error: '缺少 sessionId' }
      return startTask(sessionId)
    })
    ipcMain.handle(VT_API_CHANNELS.resume, async (event, taskId: unknown) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (typeof taskId !== 'string') return { ok: false, error: '缺少 taskId' }
      return resumeTask(taskId)
    })
    ipcMain.handle(VT_API_CHANNELS.retryCreate, async (event, taskId: unknown) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (typeof taskId !== 'string') return { ok: false, error: '缺少 taskId' }
      return retryCreate(taskId)
    })
    ipcMain.handle(VT_API_CHANNELS.reverify, async (event, taskId: unknown) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (typeof taskId !== 'string') return { ok: false, error: '缺少 taskId' }
      return reverifyTask(taskId)
    })
    ipcMain.handle(VT_API_CHANNELS.cancel, async (event, taskId: unknown) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (typeof taskId !== 'string') return { ok: false, error: '缺少 taskId' }
      return cancelTask(taskId)
    })
    ipcMain.handle(VT_API_CHANNELS.dismiss, (event) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      return dismissTask()
    })
    ipcMain.handle(VT_API_CHANNELS.openKeyDetails, async (event, sessionId: unknown) => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (typeof sessionId !== 'string') return { ok: false, error: '缺少 sessionId' }
      return openKeyDetails(sessionId)
    })
    ipcMain.handle(
      VT_API_CHANNELS.recordManualTest,
      async (event, payload: VtApiRecordManualTestPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return recordManualTest(payload)
      }
    )
  }

  function dispose(): void {
    if (runAbort && !runAbort.signal.aborted) {
      runAbort.abort()
    }
    clearEphemeralSecret()
    saRoleJustGranted = false
    guard.release()
  }

  return {
    getState: () => cloneState(currentTask),
    listRecords: async () => ({ ...(await deps.storage.load()).vtApiRecords }),
    isSessionLocked,
    onSessionsDeleted,
    registerIpc,
    dispose
  }
}
