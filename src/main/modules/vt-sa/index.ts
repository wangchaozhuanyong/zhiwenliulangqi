// 模块 10：Vertex 服务账号 JSON 创建与下载主进程状态机（开发分级 L）
// 核心约束：
// 1. 独立于现有 Vertex API Key（vt-api）流程，凭证类型显式标识为 type: 'service_account'；
// 2. 复用 vt-api/session-guard.ts 的会话切换、专用任务标签与四元组硬锁，以及 Vertex API 启用预检；
// 3. 策略阶段仅检查 iam.managed.disableServiceAccountKeyCreation 与旧版 iam.disableServiceAccountKeyCreation（只读，不修改组织策略）；
// 4. 先经原生文件选择器确认无覆盖冲突的绝对路径并挂载单次 will-download 监听，再点击一次创建；
// 5. 下载完成后在主进程校验 JSON 五要素并原子 0600 非覆盖提交；私钥正文永不离开本地文件与主进程栈。

import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell } from 'electron'
import { randomBytes } from 'node:crypto'
import { access, constants, readFile } from 'node:fs/promises'
import { dirname, normalize } from 'node:path'
import {
  VT_SA_CHANNELS,
  VT_SA_CONSTRAINT_LEGACY,
  VT_SA_CONSTRAINT_MANAGED,
  VT_SA_CONSUMER_ROLE,
  VT_SA_DEFAULT_ACCOUNT_ID,
  VT_SA_DEFAULT_CALL_REGION,
  VT_SA_DEFAULT_ROLE,
  VT_SA_DEFAULT_TEST_MODELS,
  type VtApiPauseReason,
  type VtSaActionResult,
  type VtSaClearRecordsPayload,
  type VtSaCopyNewApiPayload,
  type VtSaCopyNewApiResult,
  type VtSaCredentialRecord,
  type VtSaOpenConsolePayload,
  type VtSaOpenOutputDirPayload,
  type VtSaPauseReason,
  type VtSaPickerChoice,
  type VtSaPruneMissingResult,
  type VtSaRemoveRecordPayload,
  type VtSaRevealFilePayload,
  type VtSaStartAutoBatchPayload,
  type VtSaStepId,
  type VtSaTaskMode,
  type VtSaTaskState,
  type VtSaTaskStatus,
  type VtSaTestCallPayload
} from '../../../shared/modules'
import { SESSION_ID_RE } from '../../../shared/sessions'
import type { ResolvedTheme } from '../../../shared/appearance'
import type { SessionBrowserRegistry } from '../../browser/registry'
import { partitionFor } from '../../browser/registry'
import { t } from '../../i18n'
import {
  showVtProjectPickerSheet,
  showVtSaPickerSheet
} from '../../workspacePickerWindow'
import { assertMainWindowSender } from '../ipc-guard'
import type { CloudDockStorage } from '../storage'
import type { ProxyBridgeService } from '../proxy-bridge'
import type { AntiLeakModule } from '../anti-leak'
import {
  clickEnableVertexApiOnce,
  ensureGeminiPlatformAllApisEnabledOnce,
  grantOrgPolicyAdminOnce,
  grantProjectIamRoleOnce,
  inspectGeminiApiKeysPage,
  inspectOrganizationIdOnConsole,
  inspectProjectIamPage,
  inspectProjectsOnConsole,
  inspectVertexApiLibrary,
  openProjectSwitcherReadOnly,
  revokeOrgPolicyAdminOnce,
  shutDownProjectOnce
} from '../vt-api/page-ops'
import {
  extractProjectIdFromUrl,
  isValidProjectId,
  VT_OFFICIAL_URLS
} from '../vt-api/redaction'
import { VtApiSessionGuard } from '../vt-api/session-guard'
import { registerCdpTaskDownloadClaim, type ActiveDownloadClaim } from './download-claim'
import {
  buildServiceAccountEmail,
  clearExistingEmailFolderContents,
  commitSaJsonAtomically,
  ensureAutoOutputDir,
  extractAccountIdFromEmail,
  getAutoOutputDirPath,
  isServiceAccountEmailForProject,
  isValidServiceAccountId,
  prepareAutoTargetPath,
  redactSaText,
  resolveExportEmailLabel,
  runMultiModelVertexCallTest,
  safeCleanupTempFile,
  sanitizeVtSaRecord,
  validateDownloadedSaJson,
  VT_SA_OFFICIAL_URLS
} from './file-ops'
import {
  createNewGoogleCloudProjectOnce,
  disableSaKeyOrgPolicyOnce,
  fillAndCreateServiceAccountStep1,
  grantVertexRoleAndFinishSaCreate,
  inspectBillingProjectsPage,
  inspectSaKeyOrgPolicyPage,
  inspectServiceAccountKeysPage,
  inspectServiceAccountsListPage,
  linkProjectBillingOnce,
  triggerCreateJsonKeyOnce
} from './page-ops'

const READ_RETRY_LIMIT = 2
const MAX_TIMELINE_ITEMS = 60
const MAX_RECORDS_PER_SESSION = 24
const DOWNLOAD_WAIT_TIMEOUT_MS = 45_000
const GCP_SA_MAX_KEYS = 10

function isActiveStatus(status: VtSaTaskStatus): boolean {
  return (
    status === 'locking_session' ||
    status === 'selecting_project' ||
    status === 'creating_project' ||
    status === 'linking_billing' ||
    status === 'checking_readiness' ||
    status === 'selecting_service_account' ||
    status === 'creating_service_account' ||
    status === 'checking_policy' ||
    status === 'awaiting_save_path' ||
    status === 'creating_key' ||
    status === 'downloading_key' ||
    status === 'verifying_file' ||
    status === 'testing_calls'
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

export interface VtSaModule {
  getState(): VtSaTaskState | null
  listRecords(): Promise<Record<string, VtSaCredentialRecord[]>>
  pruneMissingFiles(sessionId?: string): Promise<VtSaPruneMissingResult>
  isSessionLocked(sessionId: string): boolean
  hasActiveTask(): boolean
  onSessionsDeleted(sessionIds: string[]): void
  registerIpc(): void
  dispose(): void
}

export function createVtSaModule(deps: {
  storage: CloudDockStorage
  registry: SessionBrowserRegistry
  proxyBridge: ProxyBridgeService
  antiLeak: AntiLeakModule
  getMainWindow: () => BrowserWindow | null
  getResolvedTheme: () => ResolvedTheme
  isOtherAutomationBusy?: () => boolean
}): VtSaModule {
  const guard = new VtApiSessionGuard({
    registry: deps.registry,
    antiLeak: deps.antiLeak,
    getMainWindow: deps.getMainWindow
  })

  let currentTask: VtSaTaskState | null = null
  let runAbort: AbortController | null = null
  let activeClaim: ActiveDownloadClaim | null = null
  let activeTempPath: string | null = null
  let baselineKeyIds: string[] = []
  let pendingCreateSaChoice: { accountId: string; displayName: string } | null = null
  let fullKeySaEmails = new Set<string>()
  let newlyCreatedSaEmails = new Set<string>()
  let confirmedBillingProjects = new Set<string>()
  let policyUnlockRetryCounts = new Map<string, number>()
  let skippedUnusableProjects = new Set<string>()
  let batchKnownProjectIds = new Set<string>()
  let spareExistingProjects: string[] = []
  let projectCreateQuotaExhausted = false
  let observedConsoleEmail: string | null = null
  let outputDirResetDone = false
  let autoBatchTestCallsEnabled = true
  let runningLoop = false
  let pendingCancelAfterWrite = false
  let activeManualTestAbort: AbortController | null = null

  function getAutoExportBaseDir(): string {
    return process.platform === 'darwin' ? app.getPath('home') : app.getPath('desktop')
  }

  function recordObservedConsoleEmail(email: string | null | undefined): void {
    if (!email || typeof email !== 'string') return
    const clean = email.trim().toLowerCase()
    if (!clean || !clean.includes('@') || clean.endsWith('.gserviceaccount.com')) return
    observedConsoleEmail = clean
    if (currentTask && !outputDirResetDone) {
      const nextOutDir = getAutoOutputDirPath(
        getAutoExportBaseDir(),
        resolveCurrentExportEmailLabel(currentTask.sessionId, currentTask.accountName),
        currentTask.sessionId
      )
      if (currentTask.outputDir !== nextOutDir) {
        updateTask({ outputDir: nextOutDir })
      }
    }
  }

  function resolveCurrentExportEmailLabel(sessionId: string, accountName: string): string {
    const metaEmail = deps.storage.getCached().accountMeta[sessionId]?.email
    return resolveExportEmailLabel({
      observedEmail: observedConsoleEmail,
      metaEmail,
      accountName,
      sessionId
    })
  }

  async function pruneRemovedPathsFromRecords(sessionId: string, removedPaths: string[]): Promise<void> {
    if (removedPaths.length === 0) return
    const removedSet = new Set(removedPaths.map((p) => normalize(p)))
    let changed = false
    await deps.storage.mutate((db) => {
      const existing = Array.isArray(db.vtSaRecords[sessionId]) ? db.vtSaRecords[sessionId] : []
      const kept = existing.filter((item) => !removedSet.has(normalize(item.filePath)))
      if (kept.length !== existing.length) {
        changed = true
        if (kept.length === 0) delete db.vtSaRecords[sessionId]
        else db.vtSaRecords[sessionId] = kept
      }
    })
    if (changed) broadcastRecords()
  }

  function cloneCallTest(
    ct: VtSaCredentialRecord['callTest']
  ): VtSaCredentialRecord['callTest'] {
    if (!ct) return undefined
    return {
      ...ct,
      ...(ct.modelResults ? { modelResults: ct.modelResults.map((m) => ({ ...m })) } : {})
    }
  }

  function cloneState(s: VtSaTaskState | null): VtSaTaskState | null {
    if (!s) return null
    return {
      ...s,
      plannedProjectIds: [...s.plannedProjectIds],
      deliveredCredentials: s.deliveredCredentials.map((c) => ({
        ...c,
        ...(c.callTest ? { callTest: cloneCallTest(c.callTest) } : {})
      })),
      policyBlock: s.policyBlock ? { ...s.policyBlock } : null,
      credential: s.credential
        ? {
            ...s.credential,
            ...(s.credential.callTest ? { callTest: cloneCallTest(s.credential.callTest) } : {})
          }
        : null,
      timeline: s.timeline.map((item) => ({ ...item }))
    }
  }

  function broadcastState(): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(VT_SA_CHANNELS.stateChanged, cloneState(currentTask))
    }
  }

  function broadcastRecords(): void {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      const src = deps.storage.getCached().vtSaRecords
      const copy: Record<string, VtSaCredentialRecord[]> = {}
      for (const [k, list] of Object.entries(src)) {
        copy[k] = list.map((r) => ({ ...r }))
      }
      win.webContents.send(VT_SA_CHANNELS.recordsChanged, copy)
    }
  }

  function pushTimeline(
    step: VtSaStepId,
    level: 'info' | 'warn' | 'ok' | 'err',
    rawMsg: string
  ): void {
    if (!currentTask) return
    const safeMsg = redactSaText(rawMsg)
    currentTask.timeline = [
      ...currentTask.timeline.slice(-(MAX_TIMELINE_ITEMS - 1)),
      { ts: Date.now(), step, level, message: safeMsg }
    ]
    currentTask.updatedAt = Date.now()
  }

  function updateTask(patch: Partial<VtSaTaskState>): void {
    if (!currentTask) return
    const nextPatch = { ...patch }
    if (typeof nextPatch.statusMessage === 'string') {
      nextPatch.statusMessage = redactSaText(nextPatch.statusMessage)
    }
    currentTask = {
      ...currentTask,
      ...nextPatch,
      updatedAt: Date.now()
    }
    broadcastState()
  }

  function disposeDownloadClaim(): void {
    if (activeClaim) {
      activeClaim.dispose()
      activeClaim = null
    }
    if (activeTempPath) {
      void safeCleanupTempFile(activeTempPath)
      activeTempPath = null
    }
  }

  function pauseTask(
    reason: VtSaPauseReason,
    customDetail?: string,
    opts?: { canResume?: boolean; canRecheckReadback?: boolean }
  ): void {
    if (!currentTask) return
    if (
      currentTask.status === 'paused' ||
      currentTask.status === 'downloaded' ||
      currentTask.status === 'verified_call' ||
      currentTask.status === 'key_created_file_missing' ||
      currentTask.status === 'cancelled'
    ) {
      return
    }
    const baseText = t(`vtSa.pauseReasons.${reason}`)
    const detail = customDetail ? redactSaText(customDetail) : ''
    const statusMessage = detail && !baseText.includes(detail) ? `${baseText}（${detail}）` : baseText

    if (runAbort && !runAbort.signal.aborted) {
      runAbort.abort()
    }
    pushTimeline(currentTask.currentStep, 'warn', statusMessage)
    updateTask({
      status: 'paused',
      pauseReason: reason,
      statusMessage,
      canResume: opts?.canResume ?? true,
      canRecheckReadback: Boolean(opts?.canRecheckReadback)
    })
  }

  async function saveDeliveryRecord(record: VtSaCredentialRecord): Promise<VtSaCredentialRecord> {
    const clean = sanitizeVtSaRecord(record)
    await deps.storage.mutate((db) => {
      const existing = Array.isArray(db.vtSaRecords[clean.sessionId])
        ? db.vtSaRecords[clean.sessionId]
        : []
      const filtered = existing.filter((item) => item.filePath !== clean.filePath)
      db.vtSaRecords[clean.sessionId] = [clean, ...filtered].slice(0, MAX_RECORDS_PER_SESSION)
    })
    broadcastRecords()
    return clean
  }

  function mapGuardReason(reason: VtApiPauseReason): VtSaPauseReason {
    switch (reason) {
      case 'session_switched':
      case 'tab_switched':
      case 'tab_closed':
      case 'unexpected_domain':
      case 'login_required':
      case 'mfa_required':
      case 'project_access_denied':
      case 'billing_restricted':
      case 'dom_changed':
      case 'ambiguous_control':
        return reason
      default:
        return 'dom_changed'
    }
  }

  /** 检出已暂停 / 警告 / 停用 / 违规等无法使用的项目时，自动（全自动模式）或经确认后逐个打开设置页关闭删除 */
  async function handleViolatedProjectsCleanup(
    violatedList: Array<{ projectId: string; name: string; reason: string }>,
    signal: AbortSignal,
    opts?: { autoConfirm?: boolean }
  ): Promise<{ ok: boolean; deletedIds: Set<string> }> {
    const deletedIds = new Set<string>()
    if (violatedList.length === 0) return { ok: true, deletedIds }

    let shouldDelete = Boolean(opts?.autoConfirm)
    if (!shouldDelete) {
      const mainWin = deps.getMainWindow()
      if (!mainWin || mainWin.isDestroyed()) {
        pauseTask('tab_closed', '主窗口不可用')
        return { ok: false, deletedIds }
      }
      const listDetail = violatedList
        .map((v, i) => `${i + 1}. ${v.name}（${v.projectId}）\n   状态：${v.reason}`)
        .join('\n')
      const confirmRes = await dialog.showMessageBox(mainWin, {
        type: 'warning',
        title: '检测到已暂停 / 警告 / 异常的 Google Cloud 项目',
        message: `自动巡检发现 ${violatedList.length} 个已暂停 / 违规警告项目（无法正常使用），是否由脚本自动关闭删除？`,
        detail: `${listDetail}\n\n说明：已处于「待删除」状态的项目无需再删，脚本已自动跳过。确认后脚本将自动打开上述异常项目设置页并填入项目 ID 执行关闭删除（Google 提供 30 天可恢复期），随后自动从健康项目继续生成 Vertex 服务账号 JSON。`,
        buttons: ['自动删除以上异常项目并继续', '跳过删除，仅使用健康项目', '取消任务'],
        defaultId: 0,
        cancelId: 2,
        noLink: true
      })

      if (signal.aborted || !currentTask) return { ok: false, deletedIds }
      if (confirmRes.response === 2) {
        cancelCurrentTask('用户取消处理异常 Google Cloud 项目')
        return { ok: false, deletedIds }
      }
      shouldDelete = confirmRes.response === 0
    }

    if (shouldDelete) {
      for (let i = 0; i < violatedList.length; i += 1) {
        if (signal.aborted || !currentTask) return { ok: false, deletedIds }
        const vp = violatedList[i]
        pushTimeline(
          'lock_target',
          'warn',
          `检测到违规/警告项目（${i + 1}/${violatedList.length}）：${vp.projectId}（${vp.reason}），正在自动关闭删除…`
        )
        updateTask({
          statusMessage: `正在优先自动关闭删除违规项目（${i + 1}/${violatedList.length}）：${vp.projectId}…`
        })
        const navSet = await guard.navigateLockedTab(
          VT_SA_OFFICIAL_URLS.projectSettings(vp.projectId),
          signal
        )
        if (!navSet.ok) {
          pushTimeline('lock_target', 'warn', `打开违规项目 ${vp.projectId} 设置页失败，跳过继续`)
          continue
        }
        await abortableSleep(1800, signal)
        if (signal.aborted || !currentTask) return { ok: false, deletedIds }
        const delReady = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: vp.projectId
        })
        if (!delReady.ok) {
          pauseTask(mapGuardReason(delReady.reason), delReady.detail)
          return { ok: false, deletedIds }
        }
        const delRes = await shutDownProjectOnce(delReady.wc, vp.projectId)
        if (delRes.ok) {
          deletedIds.add(vp.projectId)
          pushTimeline(
            'lock_target',
            'ok',
            delRes.detail || `已自动关闭删除违规项目 ${vp.projectId}`
          )
        } else {
          pushTimeline(
            'lock_target',
            'warn',
            `违规项目 ${vp.projectId} 自动删除未完成（${delRes.detail || delRes.reason}），已过滤跳过`
          )
        }
      }
    } else {
      pushTimeline(
        'lock_target',
        'info',
        `已跳过删除 ${violatedList.length} 个异常项目，自动过滤并仅保留健康项目`
      )
    }

    return { ok: true, deletedIds }
  }

  /** Step 1b：项目识别、自动过滤异常/待删除项目、可选清理异常项目及原生项目选择 Sheet */
  async function runStepSelectProject(signal: AbortSignal): Promise<boolean> {
    if (!currentTask) return false
    updateTask({
      status: 'selecting_project',
      currentStep: 'lock_target',
      pauseReason: null,
      statusMessage: t('vtSa.status.selecting_project')
    })

    const binding = guard.getBinding()
    if (!binding) {
      pauseTask('tab_closed')
      return false
    }

    const originPid = extractProjectIdFromUrl(binding.originTabUrl)
    const isOriginBillingOverview =
      /\/billing(?:\/|$|\?)/i.test(binding.originTabUrl) || !originPid

    let discovery = null as Awaited<ReturnType<typeof inspectProjectsOnConsole>> | null
    for (let attempt = 0; attempt <= READ_RETRY_LIMIT; attempt += 1) {
      if (signal.aborted) return false
      const nav = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.resourceManager(), signal)
      if (!nav.ok) {
        pauseTask(mapGuardReason(nav.reason), nav.detail)
        return false
      }
      await abortableSleep(1600, signal)
      if (signal.aborted) return false

      const ready = guard.assertReadyForAction({ requireOfficialConsole: true })
      if (!ready.ok) {
        pauseTask(mapGuardReason(ready.reason), ready.detail)
        return false
      }

      discovery = await inspectProjectsOnConsole(ready.wc)
      recordObservedConsoleEmail(discovery.loggedInEmail)
      if (discovery.needMfa) {
        pauseTask('mfa_required')
        return false
      }
      if (discovery.needLogin) {
        pauseTask('login_required')
        return false
      }
      if (discovery.projects.length === 0) {
        const opened = await openProjectSwitcherReadOnly(ready.wc)
        if (opened) {
          await abortableSleep(1400, signal)
          if (signal.aborted) return false
          const readyAfter = guard.assertReadyForAction({ requireOfficialConsole: true })
          if (readyAfter.ok) {
            discovery = await inspectProjectsOnConsole(readyAfter.wc)
            recordObservedConsoleEmail(discovery.loggedInEmail)
          }
        }
      }
      if (!discovery.loading && discovery.projects.length > 0) break
      if (attempt < READ_RETRY_LIMIT) {
        pushTimeline('lock_target', 'info', `项目列表仍在加载，只读重试（${attempt + 1}/${READ_RETRY_LIMIT}）`)
        await abortableSleep(1500, signal)
      }
    }

    if (signal.aborted || !currentTask || !discovery) return false
    if (discovery.accessDenied && discovery.projects.length === 0) {
      pauseTask('project_access_denied')
      return false
    }

    const projects = discovery.projects.map((p) => ({ ...p }))
    if (originPid && isValidProjectId(originPid)) {
      const hit = projects.find((p) => p.projectId === originPid)
      if (hit) {
        hit.isCurrent = true
      } else if (!isOriginBillingOverview && projects.length === 0) {
        projects.unshift({ projectId: originPid, name: originPid, isCurrent: true })
      }
    }

    if (projects.length === 0) {
      pauseTask('dom_changed', '未在 Google 控制台识别到当前登录身份有权限访问的项目')
      return false
    }

    // 按控制台「状态」列识别待删除与已暂停/停用/违规项目
    const pendingDeleteMap = new Map<string, string>()
    const violatedMap = new Map<string, { projectId: string; name: string; reason: string }>()
    for (const p of projects) {
      const hint = discovery.projectHealthHints[p.projectId]
      if (hint?.status === 'pending_delete') {
        const reason = hint.reason || '项目处于待删除状态'
        pendingDeleteMap.set(p.projectId, reason)
        pushTimeline('lock_target', 'warn', `已自动跳过待删除项目：${p.projectId}（${reason}）`)
      } else if (hint?.status === 'violated') {
        const reason = hint.reason || '项目已暂停/停用或违反政策'
        violatedMap.set(p.projectId, { projectId: p.projectId, name: p.name, reason })
        pushTimeline('lock_target', 'warn', `检出异常项目：${p.name}（${p.projectId}）— ${reason}`)
      }
    }

    if (violatedMap.size > 0) {
      const cleanup = await handleViolatedProjectsCleanup([...violatedMap.values()], signal)
      if (!cleanup.ok || signal.aborted || !currentTask) return false
      for (const delId of cleanup.deletedIds) {
        pendingDeleteMap.set(delId, '已提交关闭删除（待删除）')
        violatedMap.delete(delId)
      }
    }

    const healthyProjects = projects
      .filter((p) => !pendingDeleteMap.has(p.projectId) && !violatedMap.has(p.projectId))
      .map((p) => ({ ...p, healthStatus: 'active' as const }))
      .sort((a, b) => Number(Boolean(b.isCurrent)) - Number(Boolean(a.isCurrent)))

    const excludedProjects = projects
      .filter((p) => pendingDeleteMap.has(p.projectId) || violatedMap.has(p.projectId))
      .map((p) => {
        const pendingReason = pendingDeleteMap.get(p.projectId)
        if (pendingReason) {
          return {
            ...p,
            isCurrent: false,
            healthStatus: 'pending_delete' as const,
            healthReason: pendingReason
          }
        }
        const viol = violatedMap.get(p.projectId)
        return {
          ...p,
          isCurrent: false,
          healthStatus: 'violated' as const,
          healthReason: viol?.reason || '项目已暂停或不可用'
        }
      })

    if (healthyProjects.length === 0) {
      pauseTask(
        'project_access_denied',
        `当前账号下没有可用的健康项目（已过滤 ${violatedMap.size} 个异常/暂停项目、${pendingDeleteMap.size} 个待删除项目），请新建健康项目并关联结算后点「继续」`
      )
      return false
    }

    let chosenProject = healthyProjects.find((p) => p.projectId === originPid) ?? healthyProjects[0]

    // 仅剩 1 个健康项目时免弹窗直接锁定；存在多个健康项目时再弹原生选择框（异常/待删除项置灰禁选并标明原因）
    if (healthyProjects.length > 1) {
      const mainWin = deps.getMainWindow()
      if (!mainWin || mainWin.isDestroyed()) {
        pauseTask('tab_closed', '主窗口不可用')
        return false
      }
      pushTimeline(
        'lock_target',
        'info',
        excludedProjects.length > 0
          ? `发现 ${healthyProjects.length} 个健康项目（已自动排除 ${excludedProjects.length} 个异常/待删除项目），等待确认目标项目`
          : `发现 ${healthyProjects.length} 个健康可访问项目，等待原生窗口确认目标项目`
      )
      const picked = await showVtProjectPickerSheet(
        mainWin,
        {
          purpose: 'vt-sa',
          accountName: currentTask.accountName,
          loggedInEmail: discovery.loggedInEmail,
          projects: [...healthyProjects, ...excludedProjects]
        },
        { getResolvedTheme: deps.getResolvedTheme }
      )
      if (signal.aborted || !currentTask) return false
      if (picked.status !== 'vt-project-picked') {
        cancelCurrentTask('用户取消选择 Google Cloud 项目')
        return false
      }
      const matched = healthyProjects.find((p) => p.projectId === picked.projectId)
      if (!matched) {
        pauseTask('project_access_denied', '所选项目不可用或不在当前登录身份的健康项目列表中')
        return false
      }
      chosenProject = matched
    } else if (excludedProjects.length > 0) {
      pushTimeline(
        'lock_target',
        'ok',
        `已自动过滤 ${excludedProjects.length} 个异常/待删除项目，仅剩 1 个健康项目，免弹窗锁定：${chosenProject.projectId}（${chosenProject.name}）`
      )
    }

    pushTimeline('lock_target', 'ok', `已锁定真实项目：${chosenProject.projectId}（${chosenProject.name}）`)
    updateTask({
      projectId: chosenProject.projectId,
      projectName: chosenProject.name
    })
    return true
  }

  /** 全自动批处理 Step 1：扫描现有结算项目，不足目标数（默认 3）时自动创建新项目补齐 */
  async function runStepDiscoverAndProvisionBatchProjects(signal: AbortSignal): Promise<boolean> {
    if (!currentTask) return false
    const targetCount = currentTask.targetCount

    // 若恢复时已齐备目标数量项目，直接复用不再新建
    if (currentTask.plannedProjectIds.length >= targetCount) {
      return true
    }

    updateTask({
      status: 'selecting_project',
      currentStep: 'lock_target',
      pauseReason: null,
      statusMessage: `正在扫描现有 Google Cloud 项目（目标 ${targetCount} 个项目）…`
    })

    const fetchActiveProjects = async (): Promise<
      | {
          ok: true
          projects: Array<{ projectId: string; name: string; billingLinked: boolean }>
          violated: Array<{ projectId: string; name: string; reason: string }>
          pendingDeleteIds: Set<string>
        }
      | { ok: false }
    > => {
      const pendingDeleteIds = new Set<string>()
      const violatedMap = new Map<string, { projectId: string; name: string; reason: string }>()
      const mergedMap = new Map<string, { projectId: string; name: string; billingLinked: boolean }>()

      const sortBatchProjects = (
        list: Array<{ projectId: string; name: string; billingLinked: boolean }>
      ): void => {
        list.sort((a, b) => {
          const billingDiff = Number(b.billingLinked) - Number(a.billingLinked)
          if (billingDiff !== 0) return billingDiff
          // 优先排独立 GCP 项目，将 AI Studio 自动生成的 gen-lang-client-* 排在后面
          const aIsGenLang = a.projectId.startsWith('gen-lang-client-') ? 1 : 0
          const bIsGenLang = b.projectId.startsWith('gen-lang-client-') ? 1 : 0
          return aIsGenLang - bIsGenLang
        })
      }

      // 1. 始终先巡检 /cloud-resource-manager（只有资源管理器页完整展示 Warned / Appeal / Suspended / Pending deletion 违规状态！）
      let rmSnap = null as Awaited<ReturnType<typeof inspectProjectsOnConsole>> | null
      const navRm = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.resourceManager(), signal)
      if (!navRm.ok) {
        pauseTask(mapGuardReason(navRm.reason), navRm.detail)
        return { ok: false }
      }
      await abortableSleep(2000, signal)
      if (signal.aborted) return { ok: false }

      for (let rmAttempt = 0; rmAttempt < 7; rmAttempt += 1) {
        if (signal.aborted) return { ok: false }
        const readyRm = guard.assertReadyForAction({ requireOfficialConsole: true })
        if (!readyRm.ok) {
          pauseTask(mapGuardReason(readyRm.reason), readyRm.detail)
          return { ok: false }
        }
        rmSnap = await inspectProjectsOnConsole(readyRm.wc)
        recordObservedConsoleEmail(rmSnap.loggedInEmail)
        if (rmSnap.needMfa) {
          pauseTask('mfa_required')
          return { ok: false }
        }
        if (rmSnap.needLogin) {
          pauseTask('login_required')
          return { ok: false }
        }
        if (
          !rmSnap.loading &&
          ((rmSnap.tableRowCount ?? 0) > 0 || (rmAttempt >= 3 && rmSnap.projects.length > 0))
        ) {
          break
        }
        if (rmAttempt < 6) await abortableSleep(1400, signal)
      }

      if (rmSnap && rmSnap.projects.length === 0) {
        const readySw = guard.assertReadyForAction({ requireOfficialConsole: true })
        if (readySw.ok) {
          const opened = await openProjectSwitcherReadOnly(readySw.wc)
          if (opened) {
            await abortableSleep(1400, signal)
            const r2 = guard.assertReadyForAction({ requireOfficialConsole: true })
            if (r2.ok) {
              rmSnap = await inspectProjectsOnConsole(r2.wc)
              recordObservedConsoleEmail(rmSnap.loggedInEmail)
            }
          }
        }
      }

      const rmChargedIds = new Set(rmSnap?.chargedProjectIds ?? [])
      for (const p of rmSnap?.projects ?? []) {
        const hint = rmSnap?.projectHealthHints[p.projectId]
        if (hint?.status === 'pending_delete') {
          pendingDeleteIds.add(p.projectId)
          continue
        }
        if (hint?.status === 'violated') {
          violatedMap.set(p.projectId, {
            projectId: p.projectId,
            name: p.name,
            reason: hint.reason || '项目存在违规警告或已暂停'
          })
          continue
        }
        mergedMap.set(p.projectId, {
          projectId: p.projectId,
          name: p.name,
          billingLinked: rmChargedIds.has(p.projectId)
        })
      }

      // 2. 再读 /billing/projects 补全结算关联标记（若资源管理器已判定违规/待删，绝不回加到健康列表）
      const navBilling = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.billingProjects(), signal)
      if (navBilling.ok) {
        await abortableSleep(1900, signal)
        if (!signal.aborted) {
          let billingSnap = null as Awaited<ReturnType<typeof inspectBillingProjectsPage>> | null
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (signal.aborted) return { ok: false }
            const ready = guard.assertReadyForAction({ requireOfficialConsole: true })
            if (!ready.ok) break
            billingSnap = await inspectBillingProjectsPage(ready.wc)
            recordObservedConsoleEmail(billingSnap.loggedInEmail)
            if (billingSnap.needMfa) {
              pauseTask('mfa_required')
              return { ok: false }
            }
            if (billingSnap.needLogin) {
              pauseTask('login_required')
              return { ok: false }
            }
            if (!billingSnap.loading && billingSnap.projects.length > 0) break
            if (attempt < 2) await abortableSleep(1300, signal)
          }

          for (const p of billingSnap?.projects ?? []) {
            if (p.pendingDelete || pendingDeleteIds.has(p.projectId)) {
              pendingDeleteIds.add(p.projectId)
              mergedMap.delete(p.projectId)
              continue
            }
            if (p.violated || violatedMap.has(p.projectId)) {
              if (!violatedMap.has(p.projectId)) {
                violatedMap.set(p.projectId, {
                  projectId: p.projectId,
                  name: p.name,
                  reason: p.violationReason || '项目已暂停/停用或违反政策'
                })
              }
              mergedMap.delete(p.projectId)
              continue
            }
            const prev = mergedMap.get(p.projectId)
            mergedMap.set(p.projectId, {
              projectId: p.projectId,
              name: prev?.name || p.name,
              billingLinked: Boolean(prev?.billingLinked || p.billingLinked)
            })
          }
        }
      }

      const mergedList = [...mergedMap.values()]
      sortBatchProjects(mergedList)
      return {
        ok: true,
        projects: mergedList,
        violated: [...violatedMap.values()],
        pendingDeleteIds
      }
    }

    const initial = await fetchActiveProjects()
    if (!initial.ok || signal.aborted || !currentTask) return false

    if (initial.pendingDeleteIds.size > 0) {
      pushTimeline(
        'lock_target',
        'warn',
        `已自动跳过 ${initial.pendingDeleteIds.size} 个待删除项目（${[...initial.pendingDeleteIds].join(', ')}）`
      )
    }
    if (initial.violated.length > 0) {
      // 优先全自动关闭删除所有违规 / 警告（Warned/Appeal）/ 暂停项目，绝不弹窗阻塞，清理完毕再使用健康项目继续
      const cleanup = await handleViolatedProjectsCleanup(initial.violated, signal, { autoConfirm: true })
      if (!cleanup.ok || signal.aborted || !currentTask) return false
      for (const vp of initial.violated) {
        skippedUnusableProjects.add(vp.projectId)
      }
    }

    const existingOwnedIds = new Set(
      (deps.storage.getCached().vtSaRecords[currentTask.sessionId] ?? [])
        .map((r) => r.projectId)
        .filter((pid): pid is string => Boolean(pid))
    )

    const sortBatchProjectsWithOwnership = (
      list: Array<{ projectId: string; name: string; billingLinked: boolean }>
    ): void => {
      list.sort((a, b) => {
        const billingDiff = Number(b.billingLinked) - Number(a.billingLinked)
        if (billingDiff !== 0) return billingDiff
        // 已在本账号历史成功交付过的项目优先，避免企业组织下排在前面的子号无权项目导致白跑跳过
        const ownedDiff = Number(existingOwnedIds.has(b.projectId)) - Number(existingOwnedIds.has(a.projectId))
        if (ownedDiff !== 0) return ownedDiff
        const aIsGenLang = a.projectId.startsWith('gen-lang-client-') ? 1 : 0
        const bIsGenLang = b.projectId.startsWith('gen-lang-client-') ? 1 : 0
        return aIsGenLang - bIsGenLang
      })
    }
    sortBatchProjectsWithOwnership(initial.projects)

    const planned = [...currentTask.plannedProjectIds]
    const seen = new Set(planned)
    const spareSeen = new Set(spareExistingProjects)
    const knownAll = new Set([
      ...batchKnownProjectIds,
      ...skippedUnusableProjects,
      ...initial.projects.map((p) => p.projectId),
      ...initial.violated.map((v) => v.projectId),
      ...initial.pendingDeleteIds
    ])
    for (const pid of knownAll) batchKnownProjectIds.add(pid)

    for (const p of initial.projects) {
      if (p.billingLinked) confirmedBillingProjects.add(p.projectId)
      if (skippedUnusableProjects.has(p.projectId)) continue
      if (planned.length < targetCount) {
        if (!seen.has(p.projectId)) {
          planned.push(p.projectId)
          seen.add(p.projectId)
        }
      } else if (!seen.has(p.projectId) && !spareSeen.has(p.projectId)) {
        // 保留其余已发现项目作为备选队列：一旦遇到企业子号无权项目被跳过，优先从现有项目补位，避免配额已满时误停
        spareExistingProjects.push(p.projectId)
        spareSeen.add(p.projectId)
      }
    }

    if (planned.length > 0) {
      updateTask({ plannedProjectIds: [...planned] })
      pushTimeline(
        'lock_target',
        'ok',
        spareExistingProjects.length > 0
          ? `已发现 ${planned.length + spareExistingProjects.length} 个现有项目（优先锁定 ${planned.join(', ')}，备选 ${spareExistingProjects.length} 个）`
          : `已发现 ${planned.length} 个现有项目（${planned.join(', ')}）`
      )
    }

    // 若不足目标数量（如现有 1 个，需要 3 个），自动创建缺失项目
    while (planned.length < targetCount) {
      if (signal.aborted || !currentTask) return false
      const nextNum = planned.length + 1
      const displayName = `vertex-pool-${nextNum}`
      updateTask({
        status: 'creating_project',
        currentIndex: nextNum,
        statusMessage: `现有项目不足 ${targetCount} 个，正在自动创建第 ${nextNum}/${targetCount} 个项目（${displayName}）…`
      })

      const navCreate = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.projectCreate(), signal)
      if (!navCreate.ok) {
        pauseTask(mapGuardReason(navCreate.reason), navCreate.detail)
        return false
      }
      await abortableSleep(2200, signal)
      if (signal.aborted) return false

      const readyCreate = guard.assertReadyForAction({ requireOfficialConsole: true })
      if (!readyCreate.ok) {
        pauseTask(mapGuardReason(readyCreate.reason), readyCreate.detail)
        return false
      }

      const created = await createNewGoogleCloudProjectOnce(readyCreate.wc, { displayName })
      if (created.needMfa) {
        pauseTask('mfa_required')
        return false
      }
      if (created.needLogin) {
        pauseTask('login_required')
        return false
      }
      if (!created.ok) {
        if (created.quotaExceeded) {
          projectCreateQuotaExhausted = true
          if (planned.length > 0) {
            pushTimeline(
              'lock_target',
              'warn',
              `新建项目配额已达上限，将先为已就绪的 ${planned.length} 个项目自动生成 JSON`
            )
            updateTask({ targetCount: planned.length, plannedProjectIds: [...planned] })
            break
          }
          pauseTask('project_access_denied', created.detail || '当前账号新建项目配额不足')
          return false
        }
        pauseTask(created.reason === 'ambiguous' ? 'ambiguous_control' : 'dom_changed', created.detail)
        return false
      }

      pushTimeline(
        'lock_target',
        'info',
        `已提交创建新项目「${displayName}」${created.predictedProjectId ? `（预计 ID: ${created.predictedProjectId}）` : ''}，等待 Google 初始化…`
      )

      // 轮询等待新项目初始化完成（Google Cloud 建项目通常耗时 8~30 秒）
      let discoveredNewId: string | null = null
      await abortableSleep(5500, signal)
      for (let poll = 0; poll < 10; poll += 1) {
        if (signal.aborted) return false
        const rPoll = guard.assertReadyForAction({ requireOfficialConsole: true })
        if (!rPoll.ok) {
          pauseTask(mapGuardReason(rPoll.reason), rPoll.detail)
          return false
        }
        // 线索 1：控制台已自动跳转到新项目 ?project=...
        const urlPid = extractProjectIdFromUrl(rPoll.wc.getURL())
        if (urlPid && !knownAll.has(urlPid)) {
          discoveredNewId = urlPid
          break
        }
        // 线索 2：每轮回读 /billing/projects 或 /cloud-resource-manager 找新增 ID
        const polled = await fetchActiveProjects()
        if (!polled.ok) return false
        if (
          created.predictedProjectId &&
          polled.projects.some((p) => p.projectId === created.predictedProjectId)
        ) {
          discoveredNewId = created.predictedProjectId
          break
        }
        const diff = polled.projects.find((p) => !knownAll.has(p.projectId))
        if (diff) {
          discoveredNewId = diff.projectId
          break
        }
        await abortableSleep(3800, signal)
      }

      if (!discoveredNewId) {
        if (created.predictedProjectId) {
          discoveredNewId = created.predictedProjectId
        } else {
          pauseTask(
            'dom_changed',
            `新项目「${displayName}」创建较慢，尚未在项目列表检测到新项目 ID，请稍等片刻后点「继续」`
          )
          return false
        }
      }

      knownAll.add(discoveredNewId)
      batchKnownProjectIds.add(discoveredNewId)
      if (!seen.has(discoveredNewId)) {
        planned.push(discoveredNewId)
        seen.add(discoveredNewId)
      }
      updateTask({ plannedProjectIds: [...planned] })
      pushTimeline('lock_target', 'ok', `新项目已就绪（${planned.length}/${targetCount}）：${discoveredNewId}`)
    }

    if (planned.length === 0) {
      pauseTask('dom_changed', '未能识别或创建任何可用的 Google Cloud 项目')
      return false
    }

    pushTimeline('lock_target', 'ok', `全自动批处理已锁定 ${planned.length} 个项目：${planned.join(' / ')}`)
    return true
  }

  /** 批处理补位原语：当某个组织子号项目无权限被跳过时，按需新建 1 个归属当前账号的新项目补齐目标数 */
  async function tryProvisionOneReplacementProject(
    signal: AbortSignal
  ): Promise<{ ok: true; projectId: string } | { ok: false; quotaExceeded?: boolean; paused?: boolean }> {
    if (!currentTask || projectCreateQuotaExhausted) return { ok: false, quotaExceeded: true }
    const nextNum = Math.max(1, currentTask.plannedProjectIds.length + skippedUnusableProjects.size + 1)
    const displayName = `vertex-pool-${nextNum}`
    updateTask({
      status: 'creating_project',
      statusMessage: `正在自动创建归属当前账号的新项目（${displayName}）以补齐目标数量…`
    })

    const navCreate = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.projectCreate(), signal)
    if (!navCreate.ok) {
      pauseTask(mapGuardReason(navCreate.reason), navCreate.detail)
      return { ok: false, paused: true }
    }
    await abortableSleep(2200, signal)
    if (signal.aborted) return { ok: false }

    const readyCreate = guard.assertReadyForAction({ requireOfficialConsole: true })
    if (!readyCreate.ok) {
      pauseTask(mapGuardReason(readyCreate.reason), readyCreate.detail)
      return { ok: false, paused: true }
    }

    const created = await createNewGoogleCloudProjectOnce(readyCreate.wc, { displayName })
    if (created.needMfa) {
      pauseTask('mfa_required')
      return { ok: false, paused: true }
    }
    if (created.needLogin) {
      pauseTask('login_required')
      return { ok: false, paused: true }
    }
    if (!created.ok) {
      if (created.quotaExceeded) {
        projectCreateQuotaExhausted = true
        pushTimeline('lock_target', 'warn', '新建项目配额已达上限，不再补建新项目，仅继续处理已有可用项目')
        return { ok: false, quotaExceeded: true }
      }
      return { ok: false }
    }

    pushTimeline(
      'lock_target',
      'info',
      `已提交补建新项目「${displayName}」${created.predictedProjectId ? `（预计 ID: ${created.predictedProjectId}）` : ''}，等待初始化…`
    )
    await abortableSleep(5500, signal)
    let discoveredNewId: string | null = null
    for (let poll = 0; poll < 8; poll += 1) {
      if (signal.aborted) return { ok: false }
      const rPoll = guard.assertReadyForAction({ requireOfficialConsole: true })
      if (!rPoll.ok) break
      const urlPid = extractProjectIdFromUrl(rPoll.wc.getURL())
      if (urlPid && !batchKnownProjectIds.has(urlPid)) {
        discoveredNewId = urlPid
        break
      }
      if (poll >= 2 && created.predictedProjectId) {
        discoveredNewId = created.predictedProjectId
        break
      }
      await abortableSleep(3500, signal)
    }
    if (!discoveredNewId) discoveredNewId = created.predictedProjectId
    if (!discoveredNewId) return { ok: false }
    batchKnownProjectIds.add(discoveredNewId)
    pushTimeline('lock_target', 'ok', `补建新项目已就绪：${discoveredNewId}`)
    return { ok: true, projectId: discoveredNewId }
  }

  /** Step 2a：直达 Agent Platform / Gemini 平台一键全启所需 API（仅在提示结算受限时按需补绑结算；无该卡片时再回退单启 aiplatform.googleapis.com） */
  async function runStepCheckVertexApi(signal: AbortSignal): Promise<'ok' | 'skip_project' | 'stopped'> {
    if (!currentTask || !currentTask.projectId) return 'stopped'
    const projectId = currentTask.projectId
    const isAuto = currentTask.mode === 'auto_batch'
    updateTask({
      status: 'checking_readiness',
      currentStep: 'precheck_sa',
      pauseReason: null,
      statusMessage: isAuto
        ? `[${currentTask.currentIndex}/${currentTask.targetCount}] 正在进入 Gemini 平台一键启用项目 ${projectId} 全部 API…`
        : '正在进入 Gemini 平台一键启用项目全部 API…'
    })

    let triedAutoLinkBilling = false

    const tryAutoLinkProjectBilling = async (): Promise<boolean> => {
      if (triedAutoLinkBilling || signal.aborted) return false
      triedAutoLinkBilling = true
      updateTask({
        status: 'linking_billing',
        statusMessage: isAuto
          ? `[${currentTask!.currentIndex}/${currentTask!.targetCount}] 项目 ${projectId} 需要结算，正在自动关联结算账号…`
          : `项目 ${projectId} 需要结算，正在自动关联结算账号…`
      })
      const navLink = await guard.navigateLockedTab(
        VT_SA_OFFICIAL_URLS.billingLinkedAccount(projectId),
        signal
      )
      if (!navLink.ok) return false
      await abortableSleep(2000, signal)
      for (let bTry = 0; bTry < 4; bTry += 1) {
        if (signal.aborted) return false
        const rLink = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!rLink.ok) break
        const linked = await linkProjectBillingOnce(rLink.wc)
        if (linked.needMfa) {
          pauseTask('mfa_required')
          return false
        }
        if (linked.needLogin) {
          pauseTask('login_required')
          return false
        }
        if (linked.ok) {
          confirmedBillingProjects.add(projectId)
          pushTimeline(
            'precheck_sa',
            'ok',
            linked.alreadyLinked
              ? `已确认项目 ${projectId} 已关联结算账号`
              : `已自动为项目 ${projectId} 关联活跃结算账号`
          )
          await abortableSleep(linked.alreadyLinked ? 600 : 2200, signal)
          return true
        }
        if (linked.reason === 'not_found' && bTry < 3) {
          await abortableSleep(1500, signal)
          continue
        }
        break
      }
      return false
    }

    // 优先直达 https://console.cloud.google.com/agent-platform/api-keys?hl=en&project=<pid> 一键启用全部平台 API
    for (let billingRound = 0; billingRound < 2; billingRound += 1) {
      const navGem = await guard.navigateLockedTab(
        VT_SA_OFFICIAL_URLS.agentPlatformApiKeys(projectId),
        signal
      )
      if (!navGem.ok) {
        pauseTask(mapGuardReason(navGem.reason), navGem.detail)
        return 'stopped'
      }

      let gemSnap = null as Awaited<ReturnType<typeof inspectGeminiApiKeysPage>> | null
      const waitStart = Date.now()
      while (!signal.aborted && Date.now() - waitStart < 10_500) {
        await abortableSleep(800, signal)
        const rGem = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!rGem.ok) {
          pauseTask(mapGuardReason(rGem.reason), rGem.detail)
          return 'stopped'
        }
        gemSnap = await inspectGeminiApiKeysPage(rGem.wc)
        recordObservedConsoleEmail(gemSnap.loggedInEmail)
        if (
          gemSnap.needMfa ||
          gemSnap.needLogin ||
          gemSnap.accessDenied ||
          gemSnap.billingRestricted ||
          gemSnap.projectViolated ||
          gemSnap.pendingDelete ||
          gemSnap.hasEnableApisCard ||
          gemSnap.createButtonState !== 'not_found'
        ) {
          break
        }
      }

      if (signal.aborted || !currentTask || !gemSnap) return 'stopped'
      if (gemSnap.needMfa) {
        pauseTask('mfa_required')
        return 'stopped'
      }
      if (gemSnap.needLogin) {
        pauseTask('login_required')
        return 'stopped'
      }
      if (gemSnap.projectViolated || gemSnap.pendingDelete) {
        if (isAuto) {
          skippedUnusableProjects.add(projectId)
          pushTimeline(
            'precheck_sa',
            'warn',
            `项目 ${projectId} 处于违规/待删除状态（${gemSnap.violationReason || '不可用'}），自动跳过`
          )
          return 'skip_project'
        }
        pauseTask('project_access_denied', gemSnap.violationReason || `项目 ${projectId} 不可用`)
        return 'stopped'
      }
      if (gemSnap.accessDenied) {
        if (isAuto) {
          skippedUnusableProjects.add(projectId)
          pushTimeline(
            'precheck_sa',
            'warn',
            `项目 ${projectId} 当前账号无操作权限（可能为企业组织下其他子号项目），自动跳过`
          )
          return 'skip_project'
        }
        pauseTask('project_access_denied')
        return 'stopped'
      }
      if (gemSnap.billingRestricted) {
        if (isAuto && (await tryAutoLinkProjectBilling())) {
          continue
        }
        if (isAuto) {
          skippedUnusableProjects.add(projectId)
          pushTimeline('precheck_sa', 'warn', `项目 ${projectId} 无法关联有效结算账号，自动跳过`)
          return 'skip_project'
        }
        pauseTask('billing_restricted', `项目 ${projectId} 未关联结算账号或结算受限`)
        return 'stopped'
      }

      const readyEnable = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!readyEnable.ok) {
        pauseTask(mapGuardReason(readyEnable.reason), readyEnable.detail)
        return 'stopped'
      }

      updateTask({
        statusMessage: isAuto
          ? `[${currentTask.currentIndex}/${currentTask.targetCount}] 正在 Gemini 平台一键检查并启用项目 ${projectId} 全部 API…`
          : `正在 Gemini 平台一键检查并启用项目 ${projectId} 全部 API…`
      })
      const enableAllRes = await ensureGeminiPlatformAllApisEnabledOnce(readyEnable.wc)
      if (signal.aborted || !currentTask) return 'stopped'

      if (enableAllRes.ok && (enableAllRes.state === 'already_all_enabled' || enableAllRes.state === 'enabled_all_now')) {
        pushTimeline(
          'precheck_sa',
          'ok',
          enableAllRes.detail || `已确认项目 ${projectId} 在 Gemini 平台启用全部所需 API`
        )
        return 'ok'
      }

      if (!enableAllRes.ok && enableAllRes.reason === 'billing_restricted') {
        if (isAuto && (await tryAutoLinkProjectBilling())) {
          continue
        }
        if (isAuto) {
          skippedUnusableProjects.add(projectId)
          pushTimeline('precheck_sa', 'warn', `项目 ${projectId} 一键启用 API 需要结算且无法自动关联，自动跳过`)
          return 'skip_project'
        }
        pauseTask('billing_restricted', enableAllRes.detail || `项目 ${projectId} 启用 API 需关联结算账号`)
        return 'stopped'
      }

      if (!enableAllRes.ok && enableAllRes.reason === 'permission_denied') {
        if (isAuto) {
          skippedUnusableProjects.add(projectId)
          pushTimeline('precheck_sa', 'warn', `项目 ${projectId} 缺少启用 API 权限，自动跳过`)
          return 'skip_project'
        }
        pauseTask('project_access_denied', enableAllRes.detail)
        return 'stopped'
      }

      if (!enableAllRes.ok && enableAllRes.reason === 'timeout') {
        pushTimeline('precheck_sa', 'warn', enableAllRes.detail || '一键启用全部 API 等待较久，继续进入后续步骤')
        return 'ok'
      }

      // 仅当页面确实没有「启用 API」卡片（card_not_present）时，回退检查单独的 Vertex AI API 库页
      break
    }

    let apiSnap = null as Awaited<ReturnType<typeof inspectVertexApiLibrary>> | null

    const inspectApiLoop = async (): Promise<'ok' | 'skip_project' | 'stopped'> => {
      const nav = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.vertexApiLibrary(projectId), signal)
      if (!nav.ok) {
        pauseTask(mapGuardReason(nav.reason), nav.detail)
        return 'stopped'
      }
      await abortableSleep(2000, signal)
      if (signal.aborted) return 'stopped'

      for (let attempt = 0; attempt < 7; attempt += 1) {
        if (signal.aborted) return 'stopped'
        const ready = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!ready.ok) {
          pauseTask(mapGuardReason(ready.reason), ready.detail)
          return 'stopped'
        }

        apiSnap = await inspectVertexApiLibrary(ready.wc)
        if (apiSnap.needMfa) {
          pauseTask('mfa_required')
          return 'stopped'
        }
        if (apiSnap.needLogin) {
          pauseTask('login_required')
          return 'stopped'
        }
        if (apiSnap.accessDenied) {
          if (isAuto) {
            skippedUnusableProjects.add(projectId)
            pushTimeline(
              'precheck_sa',
              'warn',
              `项目 ${projectId} 当前账号无操作权限（可能为企业组织下其他子号项目），自动跳过`
            )
            return 'skip_project'
          }
          pauseTask('project_access_denied')
          return 'stopped'
        }
        if (apiSnap.billingRestricted) {
          if (isAuto && (await tryAutoLinkProjectBilling())) {
            return inspectApiLoop()
          }
          if (isAuto) {
            skippedUnusableProjects.add(projectId)
            pushTimeline(
              'precheck_sa',
              'warn',
              `项目 ${projectId} 无法关联有效结算账号，自动跳过`
            )
            return 'skip_project'
          }
          pauseTask('billing_restricted', `项目 ${projectId} 未关联结算账号或结算受限`)
          return 'stopped'
        }
        if (!apiSnap.loading && apiSnap.state !== 'unknown') break
        if (attempt < 6) {
          await abortableSleep(1300, signal)
        }
      }
      return 'ok'
    }

    const inspectStatus = await inspectApiLoop()
    if (inspectStatus !== 'ok' || signal.aborted || !currentTask || !apiSnap) {
      return inspectStatus === 'skip_project' ? 'skip_project' : 'stopped'
    }
    if (apiSnap.state === 'ambiguous') {
      pauseTask('ambiguous_control', 'Vertex AI API 页面匹配到多个启用按钮')
      return 'stopped'
    }
    if (apiSnap.state === 'unknown') {
      if (isAuto && !confirmedBillingProjects.has(projectId)) {
        skippedUnusableProjects.add(projectId)
        pushTimeline(
          'precheck_sa',
          'warn',
          `项目 ${projectId} 既未绑定结算又无法读取 Vertex API 状态（可能无完整权限），自动跳过`
        )
        return 'skip_project'
      }
      pauseTask('dom_changed', '无法确认 Vertex AI API 启用状态')
      return 'stopped'
    }

    if (apiSnap.state === 'not_enabled' || apiSnap.state === 'enabling') {
      if (apiSnap.state === 'not_enabled') {
        if (!isAuto) {
          const mainWin = deps.getMainWindow()
          if (!mainWin || mainWin.isDestroyed()) {
            pauseTask('tab_closed')
            return 'stopped'
          }
          const confirmRes = await dialog.showMessageBox(mainWin, {
            type: 'question',
            title: t('vtSa.dialogs.enableApiTitle'),
            message: t('vtSa.dialogs.enableApiMessage', { projectId }),
            detail: t('vtSa.dialogs.enableApiDetail'),
            buttons: [t('vtSa.dialogs.cancel'), t('vtSa.dialogs.enableApiConfirm')],
            defaultId: 1,
            cancelId: 0
          })
          if (signal.aborted || !currentTask) return 'stopped'
          if (confirmRes.response !== 1) {
            cancelCurrentTask('用户取消启用 Vertex AI API')
            return 'stopped'
          }
        } else {
          updateTask({
            statusMessage: `[${currentTask.currentIndex}/${currentTask.targetCount}] 正在为项目 ${projectId} 自动启用 Vertex AI API…`
          })
        }

        const readyClick = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!readyClick.ok) {
          pauseTask(mapGuardReason(readyClick.reason), readyClick.detail)
          return 'stopped'
        }
        const clicked = await clickEnableVertexApiOnce(readyClick.wc)
        if (!clicked.ok) {
          pauseTask(clicked.reason === 'ambiguous' ? 'ambiguous_control' : 'dom_changed', clicked.detail)
          return 'stopped'
        }
        pushTimeline('precheck_sa', 'info', `已点击启用 ${projectId} 的 aiplatform.googleapis.com，等待生效`)
      } else {
        pushTimeline('precheck_sa', 'info', `${projectId} 的 aiplatform.googleapis.com 正在启用中，等待生效`)
      }

      let enabled = false
      for (let i = 0; i < 22; i += 1) {
        await abortableSleep(2600, signal)
        if (signal.aborted) return 'stopped'
        const rCheck = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!rCheck.ok) {
          pauseTask(mapGuardReason(rCheck.reason), rCheck.detail)
          return 'stopped'
        }
        const s = await inspectVertexApiLibrary(rCheck.wc)
        if (s.billingRestricted) {
          if (isAuto && !triedAutoLinkBilling) {
            triedAutoLinkBilling = true
            const navLink = await guard.navigateLockedTab(
              VT_SA_OFFICIAL_URLS.billingLinkedAccount(projectId),
              signal
            )
            if (navLink.ok) {
              await abortableSleep(1800, signal)
              const rLink = guard.assertReadyForAction({
                requireOfficialConsole: true,
                expectedProjectId: projectId
              })
              if (rLink.ok) {
                const linked = await linkProjectBillingOnce(rLink.wc)
                if (linked.ok) {
                  pushTimeline('precheck_sa', 'ok', `已自动为项目 ${projectId} 关联结算，重新启用 Vertex AI API`)
                  return runStepCheckVertexApi(signal)
                }
              }
            }
          }
          if (isAuto) {
            skippedUnusableProjects.add(projectId)
            pushTimeline('precheck_sa', 'warn', `项目 ${projectId} 启用 Vertex API 需结算且无法自动关联，自动跳过`)
            return 'skip_project'
          }
          pauseTask('billing_restricted', `项目 ${projectId} 启用 Vertex AI API 需关联结算账号`)
          return 'stopped'
        }
        if (s.accessDenied) {
          if (isAuto) {
            skippedUnusableProjects.add(projectId)
            pushTimeline('precheck_sa', 'warn', `项目 ${projectId} 无权限启用 Vertex AI API，自动跳过`)
            return 'skip_project'
          }
          pauseTask('project_access_denied')
          return 'stopped'
        }
        if (s.state === 'enabled') {
          enabled = true
          break
        }
      }
      if (!enabled) {
        if (isAuto) {
          skippedUnusableProjects.add(projectId)
          pushTimeline('precheck_sa', 'warn', `项目 ${projectId} 启用 aiplatform.googleapis.com 超时或受结算限制，自动跳过`)
          return 'skip_project'
        }
        pauseTask('billing_restricted', '启用 aiplatform.googleapis.com 超时或需先完成结算绑定，请处理后点继续')
        return 'stopped'
      }
    }

    pushTimeline('precheck_sa', 'ok', `已确认项目 ${projectId} 已启用 aiplatform.googleapis.com`)
    return 'ok'
  }

  /** 统一双角色 IAM 核验与补授：强制以 &hl=en 打开 /iam-admin/iam，确保同时具备 roles/aiplatform.user（Agent Platform User）与 roles/serviceusage.serviceUsageConsumer（Service Usage Consumer） */
  async function ensureServiceAccountVertexRole(
    projectId: string,
    saEmail: string,
    signal: AbortSignal
  ): Promise<boolean> {
    if (!currentTask) return false
    const iamUrl = VT_SA_OFFICIAL_URLS.projectIamEn(projectId)
    const nav = await guard.navigateLockedTab(iamUrl, signal)
    if (!nav.ok) {
      pauseTask(mapGuardReason(nav.reason), nav.detail)
      return false
    }
    await abortableSleep(2400, signal)
    if (signal.aborted) return false

    let iamSnap = null as Awaited<ReturnType<typeof inspectProjectIamPage>> | null
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (signal.aborted) return false
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(mapGuardReason(ready.reason), ready.detail)
        return false
      }
      iamSnap = await inspectProjectIamPage(ready.wc, saEmail)
      if (iamSnap.needMfa) {
        pauseTask('mfa_required')
        return false
      }
      if (iamSnap.needLogin) {
        pauseTask('login_required')
        return false
      }
      if ((iamSnap.hasPredictRole && iamSnap.hasServiceUsageConsumerRole) || iamSnap.accessDenied) break
      if (!iamSnap.loading && (iamSnap.principalFound || (iamSnap.canGrantRole && attempt >= 3))) break
      if (attempt < 7) await abortableSleep(1200, signal)
    }

    if (signal.aborted || !currentTask || !iamSnap) return false
    const missingRoles: string[] = []
    if (!iamSnap.hasPredictRole) missingRoles.push(VT_SA_DEFAULT_ROLE)
    if (!iamSnap.hasServiceUsageConsumerRole) missingRoles.push(VT_SA_CONSUMER_ROLE)

    if (missingRoles.length === 0) {
      pushTimeline(
        'precheck_sa',
        'ok',
        `已核验 ${saEmail} 同时具备双角色（Agent Platform User + Service Usage Consumer）`
      )
      return true
    }

    const missingLabel = missingRoles.join(' + ')
    if (iamSnap.accessDenied || !iamSnap.canGrantRole) {
      pauseTask(
        'iam_insufficient',
        `服务账号 ${saEmail} 缺少 ${missingLabel} 且当前身份无项目 IAM 授权权限`
      )
      return false
    }

    const readyGrant = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!readyGrant.ok) {
      pauseTask(mapGuardReason(readyGrant.reason), readyGrant.detail)
      return false
    }

    const granted = await grantProjectIamRoleOnce(
      readyGrant.wc,
      saEmail,
      missingRoles[0],
      missingRoles.slice(1)
    )
    if (!granted.ok) {
      pauseTask(
        granted.reason === 'permission_denied'
          ? 'iam_insufficient'
          : granted.reason === 'ambiguous'
            ? 'ambiguous_control'
            : 'dom_changed',
        granted.detail || `自动为 ${saEmail} 授予 ${missingLabel} 失败`
      )
      return false
    }

    await abortableSleep(2200, signal)
    if (signal.aborted) return false
    const readyRecheck = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (readyRecheck.ok) {
      const recheck = await inspectProjectIamPage(readyRecheck.wc, saEmail)
      if (recheck.hasPredictRole && recheck.hasServiceUsageConsumerRole) {
        pushTimeline('precheck_sa', 'ok', `已自动为 ${saEmail} 补授 ${missingLabel} 并回读确认双角色齐备`)
        return true
      }
    }

    pushTimeline('precheck_sa', 'ok', `已提交为 ${saEmail} 授予 ${missingLabel}`)
    return true
  }

  /** Step 2b：进入 IAM 和管理 → 服务账号，选择/新建专用服务账号并校验项目归属 */
  async function runStepPrecheckServiceAccount(signal: AbortSignal): Promise<boolean> {
    if (!currentTask || !currentTask.projectId) return false
    const projectId = currentTask.projectId
    updateTask({
      status: 'selecting_service_account',
      currentStep: 'precheck_sa',
      pauseReason: null,
      statusMessage: t('vtSa.status.selecting_service_account')
    })

    const nav = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.serviceAccountsList(projectId), signal)
    if (!nav.ok) {
      pauseTask(mapGuardReason(nav.reason), nav.detail)
      return false
    }
    await abortableSleep(1800, signal)
    if (signal.aborted) return false

    let listSnap = null as Awaited<ReturnType<typeof inspectServiceAccountsListPage>> | null
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (signal.aborted) return false
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(mapGuardReason(ready.reason), ready.detail)
        return false
      }

      listSnap = await inspectServiceAccountsListPage(ready.wc, projectId)
      if (listSnap.needMfa) {
        pauseTask('mfa_required')
        return false
      }
      if (listSnap.needLogin) {
        pauseTask('login_required')
        return false
      }
      if (listSnap.accessDenied) {
        pauseTask('iam_insufficient', '当前身份无权查看该项目服务账号列表')
        return false
      }
      if (listSnap.billingRestricted) {
        pauseTask('billing_restricted')
        return false
      }
      // Google SPA 左菜单自带文案，需等列表行或「创建服务账号」按钮真实渲染出来再退出轮询
      if (listSnap.accounts.length > 0) break
      if (!listSnap.loading && listSnap.canCreateServiceAccount && attempt >= 1) break
      if (attempt < 7) await abortableSleep(1200, signal)
    }

    if (signal.aborted || !currentTask || !listSnap) return false

    // 若之前恢复任务时已选定过合法服务账号邮箱且仍存在于该项目，则直接校验后复用
    if (
      currentTask.serviceAccountEmail &&
      isServiceAccountEmailForProject(currentTask.serviceAccountEmail, projectId)
    ) {
      const stillExists = listSnap.accounts.find(
        (a) => a.email === currentTask!.serviceAccountEmail
      )
      if (stillExists) {
        pushTimeline('precheck_sa', 'ok', `已复核目标服务账号：${stillExists.email}`)
        updateTask({
          serviceAccountEmail: stillExists.email,
          serviceAccountName: stillExists.displayName
        })
        return true
      }
      // 若处于创建后恢复但尚未完成创建，允许继续走新建分支
      if (!pendingCreateSaChoice) {
        updateTask({ serviceAccountEmail: null, serviceAccountName: null })
      }
    }

    let choice: VtSaPickerChoice | null = null
    if (pendingCreateSaChoice) {
      choice = {
        mode: 'create',
        accountId: pendingCreateSaChoice.accountId,
        displayName: pendingCreateSaChoice.displayName
      }
    } else if (currentTask.mode === 'auto_batch') {
      // 全自动批处理模式：零弹窗！优先复用尚未满 10 把密钥的 vertex-sa*，否则自动新建 vertex-sa 并授予 roles/aiplatform.user
      const reusableVertexSa = listSnap.accounts.find(
        (a) =>
          !a.disabled &&
          !fullKeySaEmails.has(a.email) &&
          /^vertex-sa(?:-\d+)?$/.test(a.accountId)
      )
      if (reusableVertexSa) {
        choice = { mode: 'existing', email: reusableVertexSa.email }
      } else {
        let nextId = VT_SA_DEFAULT_ACCOUNT_ID
        const existingIds = new Set(listSnap.accounts.map((a) => a.accountId))
        for (let i = 2; i <= 30 && existingIds.has(nextId); i += 1) {
          nextId = `${VT_SA_DEFAULT_ACCOUNT_ID}-${i}`
        }
        choice = { mode: 'create', accountId: nextId, displayName: nextId }
      }
    } else {
      const mainWin = deps.getMainWindow()
      if (!mainWin || mainWin.isDestroyed()) {
        pauseTask('tab_closed', '主窗口不可用')
        return false
      }

      // 挑选未占用的默认建议 ID（vertex-sa, vertex-sa-2 ...）
      let defaultId = VT_SA_DEFAULT_ACCOUNT_ID
      const existingIds = new Set(listSnap.accounts.map((a) => a.accountId))
      for (let i = 2; i <= 20 && existingIds.has(defaultId); i += 1) {
        defaultId = `${VT_SA_DEFAULT_ACCOUNT_ID}-${i}`
      }

      const picked = await showVtSaPickerSheet(
        mainWin,
        {
          accountName: currentTask.accountName,
          projectId,
          defaultNewAccountId: defaultId,
          defaultRole: VT_SA_DEFAULT_ROLE,
          existingAccounts: listSnap.accounts
        },
        { getResolvedTheme: deps.getResolvedTheme }
      )
      if (signal.aborted || !currentTask) return false
      if (picked.status !== 'vt-sa-picked') {
        cancelCurrentTask('用户取消选择或新建服务账号')
        return false
      }
      choice = picked.choice
    }

    if (choice.mode === 'existing') {
      if (!isServiceAccountEmailForProject(choice.email, projectId)) {
        pauseTask('sa_email_mismatch', `服务账号 ${choice.email} 不属于项目 ${projectId}`)
        return false
      }
      const matched = listSnap.accounts.find((a) => a.email === choice!.email.trim().toLowerCase())
      if (!matched) {
        pauseTask('sa_email_mismatch', '所选服务账号未在当前项目列表中找到')
        return false
      }
      if (matched.disabled) {
        pauseTask('iam_insufficient', `服务账号 ${matched.email} 处于停用状态，请先启用或改选其他服务账号`)
        return false
      }
      pendingCreateSaChoice = null
      pushTimeline('precheck_sa', 'ok', `已确认目标服务账号：${matched.email}`)
      updateTask({
        serviceAccountEmail: matched.email,
        serviceAccountName: matched.displayName
      })
      // 单项目与全自动模式统一强制核验 IAM 角色，杜绝选到已有未授权服务账号（如 vertex-express）导出 403 废 JSON
      const roleReady = await ensureServiceAccountVertexRole(projectId, matched.email, signal)
      if (!roleReady) return false
      return true
    }

    // 分支：新建专用服务账号 + 授予项目级 roles/aiplatform.user（已由原生 Sheet 明示并确认）
    if (!isValidServiceAccountId(choice.accountId)) {
      pauseTask('sa_email_mismatch', '新建服务账号 ID 不符合 Google Cloud 命名规则')
      return false
    }
    const targetEmail = buildServiceAccountEmail(choice.accountId, projectId)
    const displayName = (choice.displayName || choice.accountId).trim().slice(0, 80)

    if (!listSnap.canCreateServiceAccount) {
      pauseTask(
        'iam_insufficient',
        `当前身份无法在项目 ${projectId} 创建服务账号（请由管理员创建 ${targetEmail} 并授予 ${VT_SA_DEFAULT_ROLE} 后点继续）`
      )
      return false
    }

    pendingCreateSaChoice = { accountId: choice.accountId, displayName }
    updateTask({
      status: 'creating_service_account',
      serviceAccountEmail: targetEmail,
      serviceAccountName: displayName,
      statusMessage: t('vtSa.status.creating_service_account')
    })

    const navCreate = await guard.navigateLockedTab(
      VT_SA_OFFICIAL_URLS.serviceAccountCreate(projectId),
      signal
    )
    if (!navCreate.ok) {
      pauseTask(mapGuardReason(navCreate.reason), navCreate.detail)
      return false
    }
    await abortableSleep(2000, signal)
    if (signal.aborted) return false

    const readyCreate = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!readyCreate.ok) {
      pauseTask(mapGuardReason(readyCreate.reason), readyCreate.detail)
      return false
    }

    const step1 = await fillAndCreateServiceAccountStep1(readyCreate.wc, {
      accountId: choice.accountId,
      displayName
    })
    if (!step1.ok) {
      pauseTask(
        step1.reason === 'ambiguous'
          ? 'ambiguous_control'
          : step1.reason === 'disabled'
            ? 'iam_insufficient'
            : 'dom_changed',
        step1.detail
      )
      return false
    }

    pushTimeline(
      'precheck_sa',
      'info',
      `已提交创建服务账号 ${targetEmail}，等待授予双角色（${VT_SA_DEFAULT_ROLE} + ${VT_SA_CONSUMER_ROLE}）`
    )
    await abortableSleep(2600, signal)
    if (signal.aborted) return false

    const readyRole = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!readyRole.ok) {
      pauseTask(mapGuardReason(readyRole.reason), readyRole.detail)
      return false
    }

    const step2 = await grantVertexRoleAndFinishSaCreate(readyRole.wc)
    if (!step2.ok) {
      // 第 1 步「创建并继续」已提交建号；直接转去 /iam-admin/iam 统一核验并补授双角色
      pushTimeline(
        'precheck_sa',
        'warn',
        `建号向导第二步未能直接选定全部角色（${step2.detail || '控件变化'}），将自动跳转 IAM 页为 ${targetEmail} 补授双角色`
      )
    }

    // 省掉多余的回跳服务账号列表页：建号向导完成后直接进 /iam-admin/iam 核验并补授双角色
    await abortableSleep(2200, signal)
    if (signal.aborted) return false

    const roleReady = await ensureServiceAccountVertexRole(projectId, targetEmail, signal)
    if (!roleReady) return false

    pendingCreateSaChoice = null
    newlyCreatedSaEmails.add(targetEmail)
    pushTimeline(
      'precheck_sa',
      'ok',
      `服务账号已创建并绑定双角色（${VT_SA_DEFAULT_ROLE} + ${VT_SA_CONSUMER_ROLE}）：${targetEmail}`
    )
    updateTask({
      serviceAccountEmail: targetEmail,
      serviceAccountName: displayName
    })
    return true
  }

  /**
   * 检查并自动放行项目级组织策略（优先旧版 iam.disableServiceAccountKeyCreation，再查新版 iam.managed.*）：
   * - 无组织项目自动返回 allowed（零开销）；
   * - 如遇 Enforced 且暂缺编辑权：不再硬编码排除 gmail 或依赖窗口命名，直接用控制台抓取的真实邮箱尝试识别组织 ID → 临时授予 roles/orgpolicy.policyAdmin → 覆盖当前项目设为 Off → 撤回临时权限；
   * - 若无权自解且全自动模式仍有备用项目，返回 skipProject 以便自动切换到其他可用项目。
   */
  async function ensureOrgPoliciesAllowed(
    projectId: string,
    signal: AbortSignal
  ): Promise<{ ok: boolean; modifiedAny: boolean; skipProject?: boolean }> {
    if (!currentTask) return { ok: false, modifiedAny: false }
    const isAuto = currentTask.mode === 'auto_batch'
    const policiesToCheck = [
      {
        id: VT_SA_CONSTRAINT_LEGACY,
        url: VT_SA_OFFICIAL_URLS.orgPolicyLegacyDisableSaKey(projectId)
      },
      {
        id: VT_SA_CONSTRAINT_MANAGED,
        url: VT_SA_OFFICIAL_URLS.orgPolicyManagedDisableSaKey(projectId)
      }
    ]
    let modifiedAny = false
    let tempOrgGrant: { orgId: string; email: string } | null = null

    const resolveAccountEmail = (): string | null => {
      const metaEmail = deps.storage.getCached().accountMeta[currentTask!.sessionId]?.email
      for (const raw of [observedConsoleEmail, metaEmail, currentTask!.accountName]) {
        const m = (raw || '').match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i)
        if (m && !m[0].toLowerCase().endsWith('.gserviceaccount.com')) {
          return m[0].toLowerCase()
        }
      }
      return null
    }

    const inspectPolicyWithRetry = async (
      polUrl: string,
      polId: string
    ): Promise<Awaited<ReturnType<typeof inspectSaKeyOrgPolicyPage>> | null> => {
      const nav = await guard.navigateLockedTab(polUrl, signal)
      if (!nav.ok) {
        pauseTask(mapGuardReason(nav.reason), nav.detail)
        return null
      }
      await abortableSleep(1800, signal)
      if (signal.aborted) return null
      let snap: Awaited<ReturnType<typeof inspectSaKeyOrgPolicyPage>> | null = null
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (signal.aborted) return null
        const ready = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!ready.ok) {
          pauseTask(mapGuardReason(ready.reason), ready.detail)
          return null
        }
        snap = await inspectSaKeyOrgPolicyPage(ready.wc, polId)
        recordObservedConsoleEmail(snap.loggedInEmail)
        if (snap.needMfa) {
          pauseTask('mfa_required')
          return null
        }
        if (snap.needLogin) {
          pauseTask('login_required')
          return null
        }
        if (!snap.loading && snap.state !== 'unknown') break
        if (attempt < 5) await abortableSleep(1100, signal)
      }
      return snap
    }

    try {
      for (const pol of policiesToCheck) {
        if (signal.aborted) return { ok: false, modifiedAny }
        let snap = await inspectPolicyWithRetry(pol.url, pol.id)
        if (!snap || signal.aborted) return { ok: false, modifiedAny }

        if (snap.state === 'allowed' && snap.reasonText.includes('无组织')) {
          pushTimeline('check_policy', 'ok', '个人项目无组织政策限制，直接进入密钥创建')
          return { ok: true, modifiedAny }
        }
        if (snap.state !== 'blocked') {
          continue
        }

        pushTimeline(
          'check_policy',
          'warn',
          `检测到组织策略 ${pol.id} 处于强制执行状态，正在自动在当前项目 ${projectId} 解除限制…`
        )
        updateTask({
          statusMessage: `检测到组织策略拦截（${pol.id}），正在自动解除项目 ${projectId} 限制…`
        })

        // 若当前账号缺少 Manage policy 权限，直接按控制台真实邮箱尝试识别组织 ID 并临时授予 roles/orgpolicy.policyAdmin
        let autoGrantFailDetail = ''
        if (!snap.canEdit) {
          const loginEmail = resolveAccountEmail()
          const emailDomain = loginEmail?.split('@')[1]?.toLowerCase() || null
          const orgDomain = emailDomain && !/^(?:gmail|googlemail)\.com$/i.test(emailDomain) ? emailDomain : null
          if (loginEmail) {
            const readyOrg = guard.assertReadyForAction({ requireOfficialConsole: true })
            let orgId: string | null = null
            if (readyOrg.ok) {
              const disc = await inspectOrganizationIdOnConsole(readyOrg.wc, orgDomain)
              orgId = disc.organizationId
            }
            if (!orgId) {
              const navRm = await guard.navigateLockedTab(VT_SA_OFFICIAL_URLS.resourceManager(), signal)
              if (navRm.ok) {
                await abortableSleep(2200, signal)
                const rRm = guard.assertReadyForAction({ requireOfficialConsole: true })
                if (rRm.ok) {
                  const disc2 = await inspectOrganizationIdOnConsole(rRm.wc, orgDomain)
                  orgId = disc2.organizationId
                }
              }
            }
            if (orgId && !signal.aborted) {
              const navOrgIam = await guard.navigateLockedTab(VT_OFFICIAL_URLS.orgIam(orgId), signal)
              if (navOrgIam.ok) {
                await abortableSleep(2200, signal)
                const rIam = guard.assertReadyForAction({ requireOfficialConsole: true })
                if (rIam.ok) {
                  const granted = await grantOrgPolicyAdminOnce(rIam.wc, loginEmail)
                  if (granted.ok) {
                    tempOrgGrant = { orgId, email: loginEmail }
                    pushTimeline('check_policy', 'ok', `已临时授予 ${loginEmail} 组织政策管理员，等待生效…`)
                    const propStart = Date.now()
                    while (!signal.aborted && Date.now() - propStart < 50_000) {
                      snap = await inspectPolicyWithRetry(pol.url, pol.id)
                      if (!snap || signal.aborted) return { ok: false, modifiedAny }
                      if (snap.state === 'allowed' || snap.canEdit) break
                      await abortableSleep(4500, signal)
                    }
                  } else {
                    autoGrantFailDetail = granted.detail || `账号 ${loginEmail} 无权授予组织政策管理员`
                  }
                }
              }
            } else {
              autoGrantFailDetail = `未识别到可管理的组织节点（当前登录：${loginEmail}）`
            }
          } else {
            autoGrantFailDetail = '未能识别当前登录邮箱，无法自动定位组织 IAM 授权'
          }
        }

        if (snap.state === 'allowed') continue

        if (!snap.canEdit) {
          // 若处于全自动模式且同账号下还有其他未尝试的备用项目（例如 Default Gemini Project），自动跳过此受限项目去尝试备用项目
          const hasUntriedSpare =
            isAuto && spareExistingProjects.some((pid) => !skippedUnusableProjects.has(pid) && pid !== projectId)
          if (hasUntriedSpare) {
            skippedUnusableProjects.add(projectId)
            pushTimeline(
              'check_policy',
              'warn',
              `项目 ${projectId} 受组织策略 ${pol.id} 锁死且无法自解（${autoGrantFailDetail || '缺少组织政策管理员权限'}），自动切换至本号其他可用项目`
            )
            return { ok: false, modifiedAny, skipProject: true }
          }
          const blockInfo = {
            projectId,
            constraintId: pol.id,
            reason: autoGrantFailDetail || snap.reasonText || '组织策略强制禁止创建服务账号密钥，且当前账号无组织政策编辑权限',
            pageUrl: pol.url
          }
          updateTask({ policyBlock: blockInfo })
          pauseTask('policy_blocked', `项目 ${projectId} · 策略 ${pol.id} · ${blockInfo.reason}`)
          return { ok: false, modifiedAny }
        }

        const readyEdit = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!readyEdit.ok) {
          pauseTask(mapGuardReason(readyEdit.reason), readyEdit.detail)
          return { ok: false, modifiedAny }
        }

        const unlocked = await disableSaKeyOrgPolicyOnce(readyEdit.wc)
        if (!unlocked.ok) {
          const blockInfo = {
            projectId,
            constraintId: pol.id,
            reason: unlocked.detail || '自动放行组织策略失败',
            pageUrl: pol.url
          }
          updateTask({ policyBlock: blockInfo })
          pauseTask('policy_blocked', `项目 ${projectId} · 策略 ${pol.id} · ${blockInfo.reason}`)
          return { ok: false, modifiedAny }
        }

        modifiedAny = true
        pushTimeline('check_policy', 'ok', `已自动在项目 ${projectId} 将组织策略 ${pol.id} 设为 Not enforced（关闭强制）`)
        await abortableSleep(2500, signal)
      }
      return { ok: true, modifiedAny }
    } finally {
      if (tempOrgGrant && !signal.aborted) {
        const { orgId, email } = tempOrgGrant
        tempOrgGrant = null
        try {
          const navRev = await guard.navigateLockedTab(VT_OFFICIAL_URLS.orgIam(orgId), signal)
          if (navRev.ok) {
            await abortableSleep(2200, signal)
            const rRev = guard.assertReadyForAction({ requireOfficialConsole: true })
            if (rRev.ok) {
              await revokeOrgPolicyAdminOnce(rRev.wc, email)
              pushTimeline('check_policy', 'ok', `已自动撤回 ${email} 的临时组织政策管理员权限`)
            }
          }
        } catch {
          // 撤回异常不阻断主流程
        }
      }
    }
  }

  /** Step 3：检查服务账号密钥创建策略（legacy & managed）与目标服务账号密钥页权限 */
  async function runStepCheckPolicyAndKeysReady(signal: AbortSignal): Promise<'ready' | 'retry_new_sa' | 'skip_project' | 'stopped'> {
    if (!currentTask || !currentTask.projectId || !currentTask.serviceAccountEmail) return 'stopped'
    const projectId = currentTask.projectId
    const saEmail = currentTask.serviceAccountEmail
    const isAuto = currentTask.mode === 'auto_batch'

    updateTask({
      status: 'checking_policy',
      currentStep: 'check_policy',
      policyBlock: null,
      pauseReason: null,
      statusMessage: isAuto
        ? `[${currentTask.currentIndex}/${currentTask.targetCount}] 正在检查 ${projectId} 密钥页权限与策略…`
        : t('vtSa.status.checking_policy')
    })

    // 企业号（非 gmail.com）提前检查并自动放行组织策略；个人 Gmail 号直奔密钥页（零额外开销，若撞拦再兜底处理）
    const metaEmailHint = deps.storage.getCached().accountMeta[currentTask.sessionId]?.email
    const emailBlob = `${observedConsoleEmail || ''} ${metaEmailHint || ''} ${currentTask.accountName || ''}`
    const emailMatch = emailBlob.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i)
    const likelyEnterpriseAccount = Boolean(
      emailMatch && !/@(?:gmail|googlemail)\.com$/i.test(emailMatch[0])
    )
    if (!isAuto || likelyEnterpriseAccount) {
      const polRes = await ensureOrgPoliciesAllowed(projectId, signal)
      if (polRes.skipProject) return 'skip_project'
      if (!polRes.ok) return 'stopped'
      if (polRes.modifiedAny) {
        updateTask({
          statusMessage: `项目 ${projectId} 组织策略已放行，等待 Google 策略全球同步（22 秒）…`
        })
        await abortableSleep(22_000, signal)
        if (signal.aborted) return 'stopped'
      }
    }

    const keysUrl = VT_SA_OFFICIAL_URLS.serviceAccountKeys(projectId, saEmail)
    const navKeys = await guard.navigateLockedTab(keysUrl, signal)
    if (!navKeys.ok) {
      pauseTask(mapGuardReason(navKeys.reason), navKeys.detail)
      return 'stopped'
    }
    await abortableSleep(1800, signal)
    if (signal.aborted) return 'stopped'

    let keysSnap = null as Awaited<ReturnType<typeof inspectServiceAccountKeysPage>> | null
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (signal.aborted) return 'stopped'
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(mapGuardReason(ready.reason), ready.detail)
        return 'stopped'
      }

      keysSnap = await inspectServiceAccountKeysPage(ready.wc)
      if (keysSnap.needMfa) {
        pauseTask('mfa_required')
        return 'stopped'
      }
      if (keysSnap.needLogin) {
        pauseTask('login_required')
        return 'stopped'
      }
      if (!keysSnap.loading && keysSnap.addKeyState !== 'not_found') break
      if (attempt < 7) await abortableSleep(1200, signal)
    }

    if (signal.aborted || !currentTask || !keysSnap) return 'stopped'
    updateTask({ consoleKeysUrl: keysUrl })

    // 自动模式发现该服务账号已达 Google 10 把密钥硬上限 → 自动换建新后缀服务账号（如 vertex-sa-2）
    if (isAuto && keysSnap.keyIds.length >= GCP_SA_MAX_KEYS) {
      fullKeySaEmails.add(saEmail)
      pushTimeline(
        'check_policy',
        'warn',
        `${saEmail} 已有 ${keysSnap.keyIds.length} 把密钥（达 Google 10 把上限），将自动新建新服务账号`
      )
      updateTask({ serviceAccountEmail: null, serviceAccountName: null })
      return 'retry_new_sa'
    }

    if (keysSnap.addKeyState === 'disabled_policy') {
      if (isAuto && !likelyEnterpriseAccount) {
        const polRes = await ensureOrgPoliciesAllowed(projectId, signal)
        if (polRes.skipProject) return 'skip_project'
        if (!polRes.ok) return 'stopped'
        if (polRes.modifiedAny) {
          await abortableSleep(10_000, signal)
          return runStepCheckPolicyAndKeysReady(signal)
        }
      }
      const blockInfo = {
        projectId,
        constraintId: VT_SA_CONSTRAINT_LEGACY,
        reason: keysSnap.policyReason || '服务账号密钥创建已被组织策略禁用',
        pageUrl: keysUrl
      }
      updateTask({ policyBlock: blockInfo })
      pauseTask('policy_blocked', `项目 ${projectId} · ${blockInfo.reason}`)
      return 'stopped'
    }

    if (keysSnap.accessDenied || keysSnap.addKeyState === 'disabled_permission') {
      pauseTask(
        'iam_insufficient',
        keysSnap.policyReason || '缺少目标服务账号上的 iam.serviceAccountKeys.create 权限'
      )
      return 'stopped'
    }

    if (keysSnap.addKeyState === 'ambiguous') {
      pauseTask('ambiguous_control', '服务账号密钥页匹配到多个「添加密钥」按钮')
      return 'stopped'
    }

    if (keysSnap.addKeyState !== 'enabled') {
      pauseTask('dom_changed', '未在服务账号密钥页找到可用的「添加密钥」入口')
      return 'stopped'
    }

    baselineKeyIds = [...keysSnap.keyIds]
    pushTimeline(
      'check_policy',
      'ok',
      `策略与密钥权限预检通过（当前已有 ${baselineKeyIds.length} 条密钥记录）`
    )
    return 'ready'
  }

  /** Step 4 & 5：先选绝对路径并准备单次下载监听，再点击一次创建 JSON 密钥并严格校验交付 */
  async function runStepPrepareDownloadCreateAndVerify(
    signal: AbortSignal
  ): Promise<'ok' | 'skip_project' | 'stopped'> {
    if (!currentTask || !currentTask.projectId || !currentTask.serviceAccountEmail) return 'stopped'
    const projectId = currentTask.projectId
    const saEmail = currentTask.serviceAccountEmail
    const saId = extractAccountIdFromEmail(saEmail)
    const keysUrl =
      currentTask.consoleKeysUrl || VT_SA_OFFICIAL_URLS.serviceAccountKeys(projectId, saEmail)

    // 4a. 单项目与全自动批量模式统一零弹窗自动导出（macOS 落盘 ~/Vertex-JSON/<邮箱>/ 避开桌面 TCC 弹窗；Windows 落盘桌面 Vertex-JSON/<邮箱>/）
    const isAuto = currentTask.mode === 'auto_batch'
    const exportBaseDir = getAutoExportBaseDir()
    const exportEmailLabel = resolveCurrentExportEmailLabel(
      currentTask.sessionId,
      currentTask.accountName
    )
    const outDir =
      outputDirResetDone && currentTask.outputDir
        ? currentTask.outputDir
        : await ensureAutoOutputDir(exportBaseDir, exportEmailLabel, currentTask.sessionId)
    if (currentTask.outputDir !== outDir) {
      updateTask({ outputDir: outDir })
    }

    const targetPrep = await prepareAutoTargetPath(outDir, {
      indexOneBased: isAuto && currentTask.targetCount > 1 ? currentTask.currentIndex : undefined,
      projectId,
      saId,
      allowOverwrite: true
    })
    if (!targetPrep.ok) {
      pauseTask('file_validation_failed', targetPrep.error)
      return 'stopped'
    }

    updateTask({
      targetFilePath: targetPrep.finalPath,
      targetFileName: targetPrep.fileName
    })
    pushTimeline(
      'prepare_and_create',
      'info',
      `已自动定位导出路径：Vertex-JSON/${exportEmailLabel}/${targetPrep.fileName}`
    )

    // 4b. 发起写入前再强校验一次锁定的标签页与官方控制台域
    const readyBeforeWrite = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!readyBeforeWrite.ok) {
      pauseTask(mapGuardReason(readyBeforeWrite.reason), readyBeforeWrite.detail)
      return 'stopped'
    }

    // 再拍一次最终基线（保证创建前后 diff 精确）
    const freshBefore = await inspectServiceAccountKeysPage(readyBeforeWrite.wc)
    if (freshBefore.keyIds.length > 0 || baselineKeyIds.length === 0) {
      baselineKeyIds = [...freshBefore.keyIds]
    }

    // 4c. 先经真内核 CDP 接管单次静默下载到独立暂存目录（绝不落入系统 Downloads）
    disposeDownloadClaim()
    activeTempPath = targetPrep.tempPath
    activeClaim = await registerCdpTaskDownloadClaim({
      cdpPort: readyBeforeWrite.binding.cdpPort,
      tempPath: targetPrep.tempPath
    })

    // 4d. 提交创建：仅点击一次「添加密钥 → 创建新密钥 → JSON → 创建」
    updateTask({
      status: 'creating_key',
      currentStep: 'prepare_and_create',
      statusMessage: t('vtSa.status.creating_key')
    })

    const clickRes = await triggerCreateJsonKeyOnce(readyBeforeWrite.wc)
    if (!clickRes.ok) {
      disposeDownloadClaim()
      if (clickRes.reason === 'policy_blocked') {
        // Google 明确拒绝建密（零密钥写入）：企业组织策略刚设为 Not enforced 后全球传播常需 60~90 秒，支持最多 3 轮渐进重试
        const retryCount = policyUnlockRetryCounts.get(projectId) ?? 0
        const waitPlanMs = [22_000, 28_000, 35_000]
        if (retryCount < waitPlanMs.length) {
          policyUnlockRetryCounts.set(projectId, retryCount + 1)
          if (retryCount === 0) {
            pushTimeline(
              'check_policy',
              'warn',
              `提交创建密钥时触发组织策略拦截，正在自动检查并放行项目 ${projectId} 的组织策略…`
            )
            const polRes = await ensureOrgPoliciesAllowed(projectId, signal)
            if (polRes.skipProject) return 'skip_project'
            if (!polRes.ok || signal.aborted) return 'stopped'
          }
          const waitSec = Math.round(waitPlanMs[retryCount] / 1000)
          pushTimeline(
            'check_policy',
            'info',
            `Google 企业组织策略正在全球同步生效中（第 ${retryCount + 1}/${waitPlanMs.length} 次等待 ${waitSec} 秒后重试创建密钥）`
          )
          updateTask({
            statusMessage: `项目 ${projectId} 组织策略正在同步生效（第 ${retryCount + 1}/${waitPlanMs.length} 次等待 ${waitSec} 秒）…`
          })
          await abortableSleep(waitPlanMs[retryCount], signal)
          if (signal.aborted) return 'stopped'
          const navBack = await guard.navigateLockedTab(keysUrl, signal)
          if (!navBack.ok) {
            pauseTask(mapGuardReason(navBack.reason), navBack.detail)
            return 'stopped'
          }
          await abortableSleep(2200, signal)
          if (signal.aborted) return 'stopped'
          return runStepPrepareDownloadCreateAndVerify(signal)
        }
        updateTask({
          policyBlock: {
            projectId,
            constraintId: VT_SA_CONSTRAINT_LEGACY,
            reason: clickRes.detail || '组织策略禁止创建服务账号密钥',
            pageUrl: keysUrl
          }
        })
        pauseTask('policy_blocked', clickRes.detail)
        return 'stopped'
      }
      if (clickRes.reason === 'permission_denied') {
        pauseTask('iam_insufficient', clickRes.detail)
        return 'stopped'
      }
      pauseTask(clickRes.reason === 'ambiguous' ? 'ambiguous_control' : 'dom_changed', clickRes.detail)
      return 'stopped'
    }

    // 一旦最终「创建」已点击：永久置位 writeCommitted，严禁自动重试或重复补点
    updateTask({
      writeCommitted: true,
      status: 'downloading_key',
      statusMessage: t('vtSa.status.downloading_key')
    })
    pushTimeline('prepare_and_create', 'info', '已提交一次 JSON 密钥创建，正在等待浏览器下载落盘')

    // 5a. 等待对应下载真正完成
    const downloadOutcome = await activeClaim.waitForDone(DOWNLOAD_WAIT_TIMEOUT_MS, signal)
    const wasClaimed = activeClaim.wasClaimed()
    activeClaim = null

    if (pendingCancelAfterWrite) {
      pendingCancelAfterWrite = false
      pushTimeline('verify_and_deliver', 'warn', '创建提交后收到停止指令：将按实际下载与回读结果收口')
    }

    // 尝试回读控制台最新密钥列表（核对是否已新增密钥 ID）
    let newConsoleKeyIds: string[] = []
    const readyAfter = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (readyAfter.ok) {
      await abortableSleep(1200, new AbortController().signal)
      const afterSnap = await inspectServiceAccountKeysPage(readyAfter.wc).catch(() => null)
      if (afterSnap) {
        const baseSet = new Set(baselineKeyIds)
        newConsoleKeyIds = afterSnap.keyIds.filter((id) => !baseSet.has(id))
      }
    }

    if (!downloadOutcome.ok) {
      await safeCleanupTempFile(activeTempPath)
      activeTempPath = null

      if (newConsoleKeyIds.length > 0 || (wasClaimed && (downloadOutcome.kind === 'cancelled' || downloadOutcome.kind === 'interrupted'))) {
        // Google 已确认创建密钥，但下载取消/中断：绝不自动补建！
        const createdId = newConsoleKeyIds[0] ?? null
        const msg = createdId
          ? `${t('vtSa.status.key_created_file_missing')}（控制台新密钥 ID：${createdId}）。请人工处置该密钥后再显式发起新任务。`
          : `${t('vtSa.status.key_created_file_missing')}（${downloadOutcome.detail}）。请到控制台核查并处置后再显式发起新任务。`
        pushTimeline('verify_and_deliver', 'err', msg)
        updateTask({
          status: 'key_created_file_missing',
          currentStep: 'verify_and_deliver',
          unreceivedKeyId: createdId,
          pauseReason: 'download_missing_after_create',
          statusMessage: msg,
          canResume: false,
          canRecheckReadback: true,
          finishedAt: Date.now()
        })
        guard.release()
        return 'stopped'
      }

      // 超时或结果不明确：保留「待回查」，禁止自动补点
      const msg = `${t('vtSa.status.pending_readback')}（${downloadOutcome.detail}）：未收到文件且结果尚不明确，已禁止自动补点，请点「回查密钥」或人工核对控制台。`
      pushTimeline('verify_and_deliver', 'warn', msg)
      updateTask({
        status: 'pending_readback',
        currentStep: 'verify_and_deliver',
        pauseReason: 'write_unconfirmed_readback',
        statusMessage: msg,
        canResume: false,
        canRecheckReadback: true
      })
      return 'stopped'
    }

    // 5b. 下载状态为 completed：主进程核验 JSON 五要素 + 控制台新建密钥 ID 对齐
    updateTask({
      status: 'verifying_file',
      currentStep: 'verify_and_deliver',
      statusMessage: t('vtSa.status.verifying_file')
    })

    const consoleKeyIdToMatch = newConsoleKeyIds.length === 1 ? newConsoleKeyIds[0] : null
    const verified = await validateDownloadedSaJson(downloadOutcome.tempPath, {
      projectId,
      serviceAccountEmail: saEmail,
      consoleKeyId: consoleKeyIdToMatch
    })

    if (!verified.ok) {
      await safeCleanupTempFile(downloadOutcome.tempPath)
      activeTempPath = null
      const msg = `下载文件校验失败，未交付：${verified.error}`
      pushTimeline('verify_and_deliver', 'err', msg)
      updateTask({
        status: 'failed',
        currentStep: 'verify_and_deliver',
        pauseReason: 'file_validation_failed',
        statusMessage: msg,
        canResume: false,
        canRecheckReadback: true,
        finishedAt: Date.now()
      })
      guard.release()
      return 'stopped'
    }

    // 5c. 若 Vertex-JSON/<邮箱> 文件夹存在旧文件，本次首个文件核验通过后先清理旧文件实现覆盖保留最新，再原子 0600 写入
    if (!outputDirResetDone) {
      const cleaned = await clearExistingEmailFolderContents(
        exportBaseDir,
        outDir,
        downloadOutcome.tempPath
      )
      outputDirResetDone = true
      if (cleaned.removedPaths.length > 0) {
        await pruneRemovedPathsFromRecords(currentTask.sessionId, cleaned.removedPaths)
        pushTimeline(
          'verify_and_deliver',
          'info',
          `检测到重复邮箱文件夹，已覆盖清理旧文件（${cleaned.removedPaths.length} 项）并保留本次最新 JSON`
        )
      }
    }

    const committed = await commitSaJsonAtomically(downloadOutcome.tempPath, targetPrep.finalPath, {
      allowOverwrite: true
    })
    activeTempPath = null
    if (!committed.ok) {
      const msg = `文件核验通过但原子写入最终路径失败：${committed.error}`
      pushTimeline('verify_and_deliver', 'err', msg)
      updateTask({
        status: 'failed',
        currentStep: 'verify_and_deliver',
        pauseReason: 'file_validation_failed',
        statusMessage: msg,
        canResume: false,
        canRecheckReadback: false,
        finishedAt: Date.now()
      })
      guard.release()
      return 'stopped'
    }

    // 5d. 确认真实文件已落盘：保存脱敏交付记录并展示「已下载」
    const record = await saveDeliveryRecord({
      type: 'service_account',
      sessionId: currentTask.sessionId,
      projectId: verified.projectId,
      serviceAccountEmail: verified.clientEmail,
      serviceAccountName: currentTask.serviceAccountName || verified.clientEmail,
      keyId: verified.keyId,
      fileName: targetPrep.fileName,
      filePath: targetPrep.finalPath,
      consoleKeysUrl: keysUrl,
      createdAt: Date.now(),
      deliveryStatus: 'downloaded'
    })

    pushTimeline(
      'verify_and_deliver',
      'ok',
      `[${currentTask.currentIndex}/${currentTask.targetCount}] 已通过 JSON 校验并安全写入（0600）：${record.fileName}（keyId: ${record.keyId?.slice(0, 12) ?? '-'}…）`
    )
    const nextDelivered = [...currentTask.deliveredCredentials, record]
    if (currentTask.mode === 'auto_batch' || autoBatchTestCallsEnabled) {
      // 保留交付记录供后续批处理或 5 模型自动测通收口
      updateTask({
        deliveredCredentials: nextDelivered,
        credential: record,
        writeCommitted: false,
        pauseReason: null,
        canResume: false,
        canRecheckReadback: false,
        statusMessage:
          currentTask.mode === 'auto_batch'
            ? `已完成 ${nextDelivered.length}/${currentTask.targetCount} 份 JSON：${record.fileName}`
            : `已导出至 Vertex-JSON/${exportEmailLabel}/${record.fileName}，准备自动测通 5 个模型（Gemini 4 + 3.8 Flash）…`
      })
      return 'ok'
    }

    updateTask({
      status: 'downloaded',
      currentStep: 'verify_and_deliver',
      deliveredCredentials: nextDelivered,
      pauseReason: null,
      credential: record,
      canResume: false,
      canRecheckReadback: false,
      statusMessage: `已自动导出至 Vertex-JSON/${exportEmailLabel}/${record.fileName}（项目 ${record.projectId} · ${record.serviceAccountEmail}）`,
      finishedAt: Date.now()
    })
    guard.release()
    return 'ok'
  }

  /** 交付后最终步（单项目与批量通用）：按 New-API 协议逐一实测全部 4 个 Gemini 4 模型（carbon / argon / neon / hydrogen） */
  async function runDeliveredCallTests(signal: AbortSignal): Promise<void> {
    if (!currentTask) return
    const list = [...currentTask.deliveredCredentials]
    if (list.length === 0) return

    updateTask({
      status: 'testing_calls',
      currentStep: 'verify_call',
      currentIndex: list.length,
      targetCount: list.length,
      statusMessage: `已交付 ${list.length} 份 JSON，正在按 New-API 协议实测 5 个模型（carbon / argon / neon / hydrogen / 3.8-flash）…`
    })

    await Promise.race([
      deps.proxyBridge.applyForSession(currentTask.sessionId).catch(() => undefined),
      abortableSleep(4000, signal)
    ])
    const ses = session.fromPartition(partitionFor(currentTask.sessionId))
    const fetcher = (url: string, init?: RequestInit): Promise<Response> => ses.fetch(url, init)

    const updatedList: VtSaCredentialRecord[] = []
    let passedCount = 0

    for (let i = 0; i < list.length; i += 1) {
      if (signal.aborted || !currentTask) return
      const rec = list[i]
      const onProgress = (mIdx: number, mTotal: number, modelName: string): void => {
        if (!currentTask || signal.aborted) return
        updateTask({
          statusMessage: `正在并发测通第 ${i + 1}/${list.length} 份 JSON（${rec.projectId} · ${VT_SA_DEFAULT_CALL_REGION} · 已返回 ${mIdx + 1}/${mTotal}：${modelName}）…`
        })
      }

      let callResult = await runMultiModelVertexCallTest({
        filePath: rec.filePath,
        expectedProjectId: rec.projectId,
        expectedEmail: rec.serviceAccountEmail,
        region: VT_SA_DEFAULT_CALL_REGION,
        models: VT_SA_DEFAULT_TEST_MODELS,
        fetcher,
        onProgress,
        signal,
        tokenTimeoutMs: 12_000,
        modelTimeoutMs: 18_000
      })

      // 新建服务账号刚授予双角色时 Google IAM 同步常需 30~60 秒；若首轮命中 aiplatform.endpoints.predict / serviceusage 权限拒绝（非风控拒单），自动退避复测最多 2 轮
      const iamRetryDelaysMs = [20_000, 30_000]
      for (let iamRetry = 0; iamRetry < iamRetryDelaysMs.length; iamRetry += 1) {
        if (callResult.passed || signal.aborted) break
        const detailsBlob = (callResult.modelResults || []).map((m) => m.summary).join(' ') + ' ' + callResult.summary
        const isPolicyTermsRejection = /terms of use and policies|政策\/风控拦截/i.test(detailsBlob)
        const isApiDisabledError = /has not been used in project|is disabled/i.test(detailsBlob)
        const isIamPropagationDenied =
          callResult.category === 'permission' &&
          !isPolicyTermsRejection &&
          !isApiDisabledError &&
          (newlyCreatedSaEmails.has(rec.serviceAccountEmail) ||
            /aiplatform\.endpoints\.predict|serviceusage\.services\.use/i.test(detailsBlob))
        if (!isIamPropagationDenied) break
        const waitSec = Math.round(iamRetryDelaysMs[iamRetry] / 1000)
        pushTimeline(
          'verify_call',
          'info',
          `${rec.projectId} 刚授予 IAM 角色等待 Google 同步生效（第 ${iamRetry + 1}/${iamRetryDelaysMs.length} 次，${waitSec} 秒后复测 5 模型）`
        )
        updateTask({
          statusMessage: `${rec.projectId} IAM 角色同步中（等待 ${waitSec} 秒后自动复测 5 模型）…`
        })
        await abortableSleep(iamRetryDelaysMs[iamRetry], signal)
        if (signal.aborted) break
        callResult = await runMultiModelVertexCallTest({
          filePath: rec.filePath,
          expectedProjectId: rec.projectId,
          expectedEmail: rec.serviceAccountEmail,
          region: VT_SA_DEFAULT_CALL_REGION,
          models: VT_SA_DEFAULT_TEST_MODELS,
          fetcher,
          onProgress,
          signal,
          tokenTimeoutMs: 12_000,
          modelTimeoutMs: 18_000
        })
      }

      // 若默认 eu 区域遇到节点 429 或区域结算 403（非条款封禁），自动补测 global 一次并保留通过模型更多的区域结果
      if (!callResult.passed && !signal.aborted) {
        const detailsBlob = (callResult.modelResults || []).map((m) => m.summary).join(' ') + ' ' + callResult.summary
        const isPolicyTermsRejection = /terms of use and policies|政策\/风控拦截/i.test(detailsBlob)
        const shouldTryFallbackRegion =
          !isPolicyTermsRejection &&
          (callResult.category === 'rate_limit' || callResult.category === 'billing')
        const fallbackRegion = VT_SA_DEFAULT_CALL_REGION === 'eu' ? 'global' : 'eu'
        if (shouldTryFallbackRegion) {
          pushTimeline(
            'verify_call',
            'info',
            `${rec.projectId} 在 ${callResult.region} 遇到节点波动，自动补测备用区域 ${fallbackRegion}…`
          )
          const fallbackRes = await runMultiModelVertexCallTest({
            filePath: rec.filePath,
            expectedProjectId: rec.projectId,
            expectedEmail: rec.serviceAccountEmail,
            region: fallbackRegion,
            models: VT_SA_DEFAULT_TEST_MODELS,
            fetcher,
            signal,
            tokenTimeoutMs: 12_000,
            modelTimeoutMs: 18_000,
            onProgress: (mIdx, mTotal, modelName) => {
              if (!currentTask || signal.aborted) return
              updateTask({
                statusMessage: `正在并发补测第 ${i + 1}/${list.length} 份 JSON（${rec.projectId} · ${fallbackRegion} · 已返回 ${mIdx + 1}/${mTotal}：${modelName}）…`
              })
            }
          })
          const curPassed = (callResult.modelResults || []).filter((m) => m.passed).length
          const fbPassed = (fallbackRes.modelResults || []).filter((m) => m.passed).length
          if (fallbackRes.passed || fbPassed > curPassed) {
            callResult = fallbackRes
          }
        }
      }

      const saved = await saveDeliveryRecord({
        ...rec,
        deliveryStatus: callResult.passed ? 'verified_call' : rec.deliveryStatus,
        callTest: callResult
      })
      if (callResult.passed) passedCount += 1
      updatedList.push(saved)
      pushTimeline(
        'verify_call',
        callResult.passed ? 'ok' : 'warn',
        `[${i + 1}/${list.length}] ${rec.projectId}（${callResult.region}）：${callResult.summary}`
      )
    }

    if (!currentTask) return
    const allPassed = passedCount === updatedList.length
    const rateLimitedCount = updatedList.filter((r) => r.callTest?.category === 'rate_limit').length
    const bestRegion = updatedList.find((r) => r.callTest?.passed)?.callTest?.region || VT_SA_DEFAULT_CALL_REGION
    const statusMessage = allPassed
      ? `全部完成！${updatedList.length}/${updatedList.length} 份 JSON 的 5 个模型（Gemini 4 + 3.8 Flash）均已在 ${bestRegion} 测通（New-API 地区建议填 ${bestRegion}，已存入 ${currentTask.outputDir ?? '桌面'}）`
      : rateLimitedCount > 0
        ? `已生成 ${updatedList.length} 份 JSON（${passedCount} 份 5 模型全通，${rateLimitedCount} 份遇到节点 429 限流；可点「🧪 测通」切换 eu / global / us 节点复测）`
        : `已生成 ${updatedList.length} 份 JSON（${passedCount}/${updatedList.length} 份 5 模型全通，其余可点「🧪 测通」查看逐模型结果）`
    updateTask({
      status: allPassed ? 'verified_call' : 'downloaded',
      currentStep: 'verify_call',
      deliveredCredentials: updatedList,
      credential: updatedList[updatedList.length - 1] ?? currentTask.credential,
      statusMessage,
      finishedAt: Date.now()
    })
  }

  async function runSingleProjectPipeline(signal: AbortSignal): Promise<'ok' | 'skip_project' | 'stopped'> {
    if (!currentTask) return 'stopped'
    if (!currentTask.projectId) {
      const okProj = await runStepSelectProject(signal)
      if (!okProj || signal.aborted || !currentTask) return 'stopped'
    }

    for (let saRetry = 0; saRetry < 3; saRetry += 1) {
      if (!currentTask.serviceAccountEmail || pendingCreateSaChoice) {
        const apiStatus = await runStepCheckVertexApi(signal)
        if (apiStatus !== 'ok' || signal.aborted || !currentTask) {
          return apiStatus === 'skip_project' ? 'skip_project' : 'stopped'
        }

        const okSa = await runStepPrecheckServiceAccount(signal)
        if (!okSa || signal.aborted || !currentTask) return 'stopped'
      } else if (currentTask.currentStep === 'precheck_sa') {
        const apiStatus = await runStepCheckVertexApi(signal)
        if (apiStatus !== 'ok' || signal.aborted || !currentTask) {
          return apiStatus === 'skip_project' ? 'skip_project' : 'stopped'
        }
        const okSa = await runStepPrecheckServiceAccount(signal)
        if (!okSa || signal.aborted || !currentTask) return 'stopped'
      }

      if (!currentTask.writeCommitted) {
        const policyOutcome = await runStepCheckPolicyAndKeysReady(signal)
        if (policyOutcome === 'skip_project') return 'skip_project'
        if (policyOutcome === 'stopped' || signal.aborted || !currentTask) return 'stopped'
        if (policyOutcome === 'retry_new_sa') continue

        return await runStepPrepareDownloadCreateAndVerify(signal)
      }
      break
    }
    return 'stopped'
  }

  async function runPipelineFromCurrentState(): Promise<void> {
    if (runningLoop || !currentTask) return
    runningLoop = true
    runAbort = new AbortController()
    const { signal } = runAbort

    try {
      if (currentTask.mode === 'single') {
        const singleRes = await runSingleProjectPipeline(signal)
        if (singleRes !== 'ok' || signal.aborted || !currentTask) return
        guard.release()
        if (autoBatchTestCallsEnabled) {
          await runDeliveredCallTests(signal)
        }
        return
      }

      // 全自动多项目批处理流水线（默认 1 或 3 个项目 -> 独立 JSON -> 自动测通；遇组织内无权/不可用子号项目自动跳过并补建）
      const okBatchProjects = await runStepDiscoverAndProvisionBatchProjects(signal)
      if (!okBatchProjects || signal.aborted || !currentTask) return

      while (currentTask && currentTask.deliveredCredentials.length < currentTask.targetCount) {
        if (signal.aborted) return
        const idx = currentTask.deliveredCredentials.length
        const nextPid = currentTask.plannedProjectIds[idx]
        if (!nextPid) break

        // 若不是中途暂停恢复同一项目，则切换到下一个项目并重置单项目临时上下文
        if (currentTask.projectId !== nextPid) {
          baselineKeyIds = []
          pendingCreateSaChoice = null
          updateTask({
            currentIndex: idx + 1,
            projectId: nextPid,
            projectName: nextPid,
            serviceAccountEmail: null,
            serviceAccountName: null,
            targetFilePath: null,
            targetFileName: null,
            consoleKeysUrl: null,
            writeCommitted: false,
            currentStep: 'precheck_sa'
          })
        } else {
          updateTask({ currentIndex: idx + 1 })
        }

        const oneRes = await runSingleProjectPipeline(signal)
        if (signal.aborted || !currentTask) return
        if (oneRes === 'skip_project') {
          const remaining = currentTask.plannedProjectIds.filter((p) => p !== nextPid)
          updateTask({
            plannedProjectIds: remaining,
            projectId: null,
            projectName: null,
            serviceAccountEmail: null,
            serviceAccountName: null
          })
          if (remaining.length < currentTask.targetCount) {
            let replacedFromSpare = false
            while (spareExistingProjects.length > 0) {
              const sparePid = spareExistingProjects.shift()!
              if (skippedUnusableProjects.has(sparePid) || remaining.includes(sparePid)) continue
              const appended = [...currentTask.plannedProjectIds, sparePid]
              updateTask({ plannedProjectIds: appended })
              pushTimeline('lock_target', 'info', `已自动切换至下一个已有项目补位：${sparePid}`)
              replacedFromSpare = true
              break
            }
            if (!replacedFromSpare && !projectCreateQuotaExhausted) {
              const prov = await tryProvisionOneReplacementProject(signal)
              if ((!prov.ok && prov.paused) || signal.aborted || !currentTask) return
              if (prov.ok) {
                const appended = [...currentTask.plannedProjectIds, prov.projectId]
                updateTask({ plannedProjectIds: appended })
              }
            }
          }
          if (currentTask.plannedProjectIds.length < currentTask.targetCount) {
            if (currentTask.plannedProjectIds.length > 0) {
              const nextTarget = currentTask.plannedProjectIds.length
              updateTask({
                targetCount: nextTarget,
                currentIndex: Math.min(currentTask.currentIndex, nextTarget)
              })
            } else {
              pauseTask(
                'project_access_denied',
                '当前账号下未找到拥有完整权限的可用项目，且无法继续新建项目，请确认账号权限或项目配额'
              )
              return
            }
          }
          continue
        }
        if (oneRes !== 'ok') return

        // 若在写入后用户曾点过停止，已收口当前项目后即停止，不再开下一个项目
        if (pendingCancelAfterWrite) {
          pendingCancelAfterWrite = false
          guard.release()
          updateTask({
            status: 'downloaded',
            statusMessage: `已按停止指令收口，共完成 ${currentTask.deliveredCredentials.length}/${currentTask.targetCount} 份 JSON`,
            finishedAt: Date.now()
          })
          return
        }
      }

      if (!currentTask || signal.aborted) return
      // 全部 JSON 已落盘并完成校验，释放右侧浏览器任务锁
      guard.release()

      if (autoBatchTestCallsEnabled) {
        await runDeliveredCallTests(signal)
      } else {
        updateTask({
          status: 'downloaded',
          currentStep: 'verify_and_deliver',
          statusMessage: `全部完成！已全自动生成 ${currentTask.deliveredCredentials.length} 份 Vertex JSON（已存入 ${currentTask.outputDir ?? '桌面'}）`,
          finishedAt: Date.now()
        })
      }
    } catch (err) {
      if (!signal.aborted && currentTask && isActiveStatus(currentTask.status)) {
        const msg = redactSaText(err instanceof Error ? err.message : String(err))
        pushTimeline(currentTask.currentStep, 'err', `运行异常：${msg}`)
        updateTask({
          status: 'failed',
          statusMessage: `执行异常：${msg}`,
          canResume: false,
          finishedAt: Date.now()
        })
        disposeDownloadClaim()
        guard.release()
      }
    } finally {
      runningLoop = false
    }
  }

  function cancelCurrentTask(reasonText = '用户已停止服务账号 JSON 任务'): void {
    if (!currentTask) return
    if (currentTask.writeCommitted && isActiveStatus(currentTask.status)) {
      // 写入已提交：不中断回读，仅记录停止意愿
      pendingCancelAfterWrite = true
      pushTimeline(currentTask.currentStep, 'warn', '已收到停止指令：创建已提交，将等待本次下载/回读收口后结束')
      broadcastState()
      return
    }
    if (runAbort && !runAbort.signal.aborted) {
      runAbort.abort()
    }
    disposeDownloadClaim()
    guard.release()
    pendingCreateSaChoice = null
    pushTimeline(currentTask.currentStep, 'warn', reasonText)
    updateTask({
      status: 'cancelled',
      pauseReason: null,
      statusMessage: reasonText,
      canResume: false,
      canRecheckReadback: false,
      finishedAt: Date.now()
    })
  }

  async function startTaskInternal(opts: {
    sessionId: string
    mode: VtSaTaskMode
    targetCount: number
    autoTestCall: boolean
  }): Promise<VtSaActionResult> {
    const { sessionId, mode, targetCount, autoTestCall } = opts
    if (!SESSION_ID_RE.test(sessionId)) {
      return { ok: false, error: '目标会话 ID 格式非法' }
    }

    // 同一账号或全局已有在途任务：回到在途任务，绝不重复点创建
    if (
      currentTask &&
      (isActiveStatus(currentTask.status) ||
        currentTask.status === 'paused' ||
        currentTask.status === 'pending_readback')
    ) {
      broadcastState()
      return {
        ok: true,
        alreadyRunning: true,
        state: cloneState(currentTask)
      }
    }

    if (deps.isOtherAutomationBusy?.()) {
      return {
        ok: false,
        error: '当前工作台正有「执行 VT API」任务在运行，请先完成或停止后再启动服务账号 JSON 任务'
      }
    }

    // 确认代理桥和防泄漏已对目标会话挂载
    await deps.proxyBridge.applyForSession(sessionId).catch(() => undefined)
    deps.antiLeak.applyForSession(sessionId)

    const taskId = `vtsa-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    baselineKeyIds = []
    pendingCreateSaChoice = null
    fullKeySaEmails = new Set()
    newlyCreatedSaEmails = new Set()
    confirmedBillingProjects = new Set()
    policyUnlockRetryCounts = new Map()
    skippedUnusableProjects = new Set()
    batchKnownProjectIds = new Set()
    spareExistingProjects = []
    projectCreateQuotaExhausted = false
    observedConsoleEmail = null
    outputDirResetDone = false
    autoBatchTestCallsEnabled = autoTestCall
    pendingCancelAfterWrite = false
    disposeDownloadClaim()

    currentTask = {
      taskId,
      sessionId,
      accountName: sessionId,
      mode,
      targetCount,
      currentIndex: 1,
      plannedProjectIds: [],
      outputDir: null,
      deliveredCredentials: [],
      status: 'locking_session',
      currentStep: 'lock_target',
      lockedTabId: null,
      lockedWindowId: null,
      projectId: null,
      projectName: null,
      serviceAccountEmail: null,
      serviceAccountName: null,
      targetFilePath: null,
      targetFileName: null,
      policyBlock: null,
      unreceivedKeyId: null,
      consoleKeysUrl: null,
      pauseReason: null,
      statusMessage:
        mode === 'auto_batch'
          ? `正在启动全自动生成（目标 ${targetCount} 份 Vertex JSON），锁定账号会话…`
          : t('vtSa.status.locking_session'),
      writeCommitted: false,
      canResume: false,
      canRecheckReadback: false,
      credential: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
      timeline: []
    }
    pushTimeline(
      'lock_target',
      'info',
      mode === 'auto_batch'
        ? `启动全自动生成 ${targetCount} 份 Vertex JSON：锁定目标账号并在右侧新开专用标签`
        : '开始锁定目标账号会话并在右侧开启专用任务标签'
    )
    broadcastState()

    const initialUrl =
      mode === 'auto_batch' ? VT_SA_OFFICIAL_URLS.billingProjects() : VT_OFFICIAL_URLS.resourceManager()

    const locked = await guard.lockSessionAndOpenTaskTab(
      sessionId,
      initialUrl,
      (reason, detail) => {
        if (currentTask && isActiveStatus(currentTask.status)) {
          pauseTask(mapGuardReason(reason), detail)
        }
      }
    )

    if (!locked.ok) {
      pushTimeline('lock_target', 'err', locked.error)
      updateTask({
        accountName: locked.accountName,
        status: 'failed',
        statusMessage: locked.error,
        finishedAt: Date.now()
      })
      return { ok: false, error: locked.error, state: cloneState(currentTask) }
    }

    const initialExportEmailLabel = resolveCurrentExportEmailLabel(sessionId, locked.accountName)
    const outputDir = getAutoOutputDirPath(getAutoExportBaseDir(), initialExportEmailLabel, sessionId)

    updateTask({
      accountName: locked.accountName,
      outputDir,
      lockedTabId: locked.binding.tabId,
      lockedWindowId: locked.binding.windowId
    })
    pushTimeline(
      'lock_target',
      'ok',
      `已锁定账号「${locked.accountName}」，JSON 将自动导出至 ${process.platform === 'darwin' ? '~/Vertex-JSON/' : '桌面 Vertex-JSON/'}${initialExportEmailLabel}/（重复则覆盖保留最新）`
    )

    void runPipelineFromCurrentState()
    return { ok: true, state: cloneState(currentTask) }
  }

  /** 一键全自动生成 1 份 Vertex JSON（零弹窗、零手动选择，自动选/建项目、绑结算、启 API、授双角色、落盘并测 4 模型） */
  async function startTask(sessionId: string): Promise<VtSaActionResult> {
    return startTaskInternal({
      sessionId,
      mode: 'auto_batch',
      targetCount: 1,
      autoTestCall: true
    })
  }

  async function startAutoBatchTask(payload: VtSaStartAutoBatchPayload): Promise<VtSaActionResult> {
    if (!payload || typeof payload.sessionId !== 'string') {
      return { ok: false, error: '缺少目标会话 ID' }
    }
    const rawCount = typeof payload.count === 'number' && Number.isFinite(payload.count) ? Math.round(payload.count) : 3
    const count = Math.max(1, Math.min(5, rawCount))
    return startTaskInternal({
      sessionId: payload.sessionId,
      mode: 'auto_batch',
      targetCount: count,
      autoTestCall: payload.autoTestCall !== false
    })
  }

  async function resumeTask(taskId: string): Promise<VtSaActionResult> {
    if (!currentTask || currentTask.taskId !== taskId) {
      return { ok: false, error: '当前没有可恢复的服务账号 JSON 任务' }
    }
    if (currentTask.status !== 'paused' || !currentTask.canResume) {
      return { ok: false, error: '当前任务状态不支持直接继续' }
    }
    if (currentTask.writeCommitted) {
      return { ok: false, error: '密钥创建已提交，不允许直接重复执行创建，请点击「回查密钥」' }
    }

    const fallbackUrl =
      currentTask.projectId && currentTask.serviceAccountEmail
        ? VT_SA_OFFICIAL_URLS.serviceAccountKeys(
            currentTask.projectId,
            currentTask.serviceAccountEmail
          )
        : currentTask.projectId
          ? VT_SA_OFFICIAL_URLS.serviceAccountsList(currentTask.projectId)
          : VT_SA_OFFICIAL_URLS.resourceManager()

    const relocked = await guard.relockForResume(
      currentTask.sessionId,
      fallbackUrl,
      (reason, detail) => {
        if (currentTask && isActiveStatus(currentTask.status)) {
          pauseTask(mapGuardReason(reason), detail)
        }
      }
    )
    if (!relocked.ok) {
      return { ok: false, error: relocked.error, state: cloneState(currentTask) }
    }

    updateTask({
      lockedTabId: relocked.binding.tabId,
      lockedWindowId: relocked.binding.windowId,
      pauseReason: null,
      policyBlock: null,
      canResume: false,
      statusMessage: '已重新核对目标会话、项目与服务账号，继续执行…'
    })
    pushTimeline(currentTask.currentStep, 'info', '用户点击继续：已重验会话锁并重启预检')

    void runPipelineFromCurrentState()
    return { ok: true, state: cloneState(currentTask) }
  }

  async function recheckReadback(taskId: string): Promise<VtSaActionResult> {
    if (!currentTask || currentTask.taskId !== taskId || !currentTask.projectId || !currentTask.serviceAccountEmail) {
      return { ok: false, error: '当前任务缺少项目或服务账号上下文，无法回查' }
    }
    const keysUrl = VT_SA_OFFICIAL_URLS.serviceAccountKeys(
      currentTask.projectId,
      currentTask.serviceAccountEmail
    )
    const relocked = await guard.relockForResume(currentTask.sessionId, keysUrl, () => undefined)
    if (!relocked.ok) {
      return { ok: false, error: relocked.error }
    }
    const nav = await guard.navigateLockedTab(keysUrl, new AbortController().signal)
    if (!nav.ok) {
      return { ok: false, error: nav.detail || '打开密钥页失败' }
    }
    await abortableSleep(1800, new AbortController().signal)
    const ready = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: currentTask.projectId
    })
    if (!ready.ok) {
      return { ok: false, error: ready.detail }
    }
    const snap = await inspectServiceAccountKeysPage(ready.wc)
    const baseSet = new Set(baselineKeyIds)
    const diffIds = snap.keyIds.filter((id) => !baseSet.has(id))

    if (diffIds.length > 0) {
      const msg = `回查确认控制台已存在新建密钥 ID：${diffIds[0]}（本地未收到文件）。Google 不允许重新下载已有私钥，请先人工处置该条凭证后再显式发起新任务。`
      pushTimeline('verify_and_deliver', 'warn', msg)
      updateTask({
        status: 'key_created_file_missing',
        unreceivedKeyId: diffIds[0],
        statusMessage: msg,
        canResume: false,
        canRecheckReadback: true,
        finishedAt: Date.now()
      })
    } else {
      const msg = `回查控制台共看到 ${snap.keyIds.length} 条密钥，暂未检测到比基线新增的密钥 ID。请人工核对右侧页面确认后再决定是否发起新任务。`
      pushTimeline('verify_and_deliver', 'info', msg)
      updateTask({
        status: 'pending_readback',
        statusMessage: msg,
        canRecheckReadback: true
      })
    }
    guard.release()
    return { ok: true, state: cloneState(currentTask) }
  }

  async function revealInFinder(payload: VtSaRevealFilePayload): Promise<VtSaActionResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId) || typeof payload.filePath !== 'string') {
      return { ok: false, error: '文件路径参数非法' }
    }
    const db = await deps.storage.load()
    const list = db.vtSaRecords[payload.sessionId] ?? []
    const matched = list.find((r) => r.filePath === payload.filePath)
    if (!matched) {
      return { ok: false, error: '仅允许定位本工作台已校验交付的服务账号 JSON 文件' }
    }
    try {
      await access(matched.filePath, constants.F_OK)
    } catch {
      return { ok: false, error: `本地文件不存在（可能已被移动或删除）：${matched.fileName}` }
    }
    shell.showItemInFolder(matched.filePath)
    return { ok: true, record: { ...matched } }
  }

  async function openOutputDir(payload: VtSaOpenOutputDirPayload): Promise<VtSaActionResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId) || typeof payload.dirPath !== 'string') {
      return { ok: false, error: '文件夹路径参数非法' }
    }
    const cleanDir = normalize(payload.dirPath)
    const db = await deps.storage.load()
    const list = db.vtSaRecords[payload.sessionId] ?? []
    const allowedDirs = new Set(list.map((r) => normalize(dirname(r.filePath))))
    if (currentTask?.sessionId === payload.sessionId && currentTask.outputDir) {
      allowedDirs.add(normalize(currentTask.outputDir))
    }
    if (!allowedDirs.has(cleanDir)) {
      return { ok: false, error: '仅允许打开本工作台已交付的服务账号 JSON 输出目录' }
    }
    try {
      await access(cleanDir, constants.F_OK)
    } catch {
      return { ok: false, error: '输出文件夹不存在' }
    }
    const err = await shell.openPath(cleanDir)
    if (err) return { ok: false, error: err }
    return { ok: true }
  }

  async function openKeysConsole(payload: VtSaOpenConsolePayload): Promise<VtSaActionResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId)) {
      return { ok: false, error: '目标会话 ID 格式非法' }
    }
    let targetUrl: string | null = null
    if (payload.projectId && isValidProjectId(payload.projectId)) {
      targetUrl = payload.serviceAccountEmail
        ? VT_SA_OFFICIAL_URLS.serviceAccountKeys(payload.projectId, payload.serviceAccountEmail)
        : VT_SA_OFFICIAL_URLS.serviceAccountsList(payload.projectId)
    } else if (currentTask?.sessionId === payload.sessionId && currentTask.consoleKeysUrl) {
      targetUrl = currentTask.consoleKeysUrl
    } else {
      const db = await deps.storage.load()
      const latest = db.vtSaRecords[payload.sessionId]?.[0]
      targetUrl = latest?.consoleKeysUrl ?? null
    }
    if (!targetUrl) {
      return { ok: false, error: '尚无该账号的服务账号控制台记录' }
    }
    const ok = await guard.focusLockedOrOpenUrl(payload.sessionId, targetUrl)
    if (!ok) {
      return { ok: false, error: '无法打开目标账号的服务账号密钥控制台页面' }
    }
    return { ok: true }
  }

  function cancelManualTestCall(): VtSaActionResult {
    if (activeManualTestAbort && !activeManualTestAbort.signal.aborted) {
      activeManualTestAbort.abort()
    }
    activeManualTestAbort = null
    return { ok: true }
  }

  async function runTestCall(payload: VtSaTestCallPayload): Promise<VtSaActionResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId) || typeof payload.filePath !== 'string') {
      return { ok: false, error: '调用验证参数非法' }
    }
    const db = await deps.storage.load()
    const list = db.vtSaRecords[payload.sessionId] ?? []
    const targetRec = list.find((r) => r.filePath === payload.filePath)
    if (!targetRec) {
      return { ok: false, error: '未找到对应的已交付服务账号 JSON 记录' }
    }

    if (activeManualTestAbort && !activeManualTestAbort.signal.aborted) {
      activeManualTestAbort.abort()
    }
    const manualAbort = new AbortController()
    activeManualTestAbort = manualAbort

    try {
      // 通过该账号所属隔离分区的 session.fetch 发起调用，严格沿用该账号代理配置；加 4s 超时防止代理引擎锁阻塞
      await Promise.race([
        deps.proxyBridge.applyForSession(payload.sessionId).catch(() => undefined),
        abortableSleep(4000, manualAbort.signal)
      ])
      if (manualAbort.signal.aborted) {
        return { ok: false, error: '已取消测通' }
      }
      const ses = session.fromPartition(partitionFor(payload.sessionId))
      const fetcher = (url: string, init?: RequestInit): Promise<Response> =>
        ses.fetch(url, init)

      const requestedModels =
        Array.isArray(payload.models) && payload.models.length > 0
          ? payload.models.map((m) => String(m || '').trim()).filter(Boolean)
          : payload.model && payload.model.trim()
            ? [payload.model.trim()]
            : [...VT_SA_DEFAULT_TEST_MODELS]

      const callResult = await runMultiModelVertexCallTest({
        filePath: targetRec.filePath,
        expectedProjectId: targetRec.projectId,
        expectedEmail: targetRec.serviceAccountEmail,
        region: payload.region || VT_SA_DEFAULT_CALL_REGION,
        models: requestedModels,
        fetcher,
        signal: manualAbort.signal,
        tokenTimeoutMs: 12_000,
        modelTimeoutMs: 18_000,
        jwtRetryDelaysMs: [3000]
      })

      if (manualAbort.signal.aborted) {
        return { ok: false, error: '已取消测通' }
      }

      const updatedRec = await saveDeliveryRecord({
        ...targetRec,
        deliveryStatus: callResult.passed ? 'verified_call' : targetRec.deliveryStatus,
        callTest: callResult
      })

      if (currentTask) {
        const idx = currentTask.deliveredCredentials.findIndex((c) => c.filePath === updatedRec.filePath)
        const isActiveCred = currentTask.credential?.filePath === updatedRec.filePath
        if (idx >= 0 || isActiveCred) {
          const nextDelivered =
            idx >= 0
              ? currentTask.deliveredCredentials.map((c, i) => (i === idx ? updatedRec : c))
              : currentTask.deliveredCredentials
          pushTimeline(
            'verify_call',
            callResult.passed ? 'ok' : 'warn',
            `测通（${callResult.region}/${callResult.model}）：${callResult.summary}`
          )
          updateTask({
            status:
              isActiveCred && callResult.passed
                ? 'verified_call'
                : currentTask.status,
            currentStep: 'verify_call',
            deliveredCredentials: nextDelivered,
            credential: isActiveCred ? updatedRec : currentTask.credential,
            statusMessage: callResult.passed
              ? `已测通（${callResult.region} · ${callResult.model}）：${callResult.summary}`
              : `调用未全通过（分类：${callResult.category}）：${callResult.summary}`
          })
        }
      }

      return {
        ok: true,
        record: updatedRec,
        state: cloneState(currentTask)
      }
    } finally {
      if (activeManualTestAbort === manualAbort) {
        activeManualTestAbort = null
      }
    }
  }

  /**
   * 仅在主进程内读取本地 SA JSON 并压缩写入系统剪贴板（严禁通过 IPC 返回私钥正文）：
   * - single_compact：单行压缩 JSON（适配 New-API 单渠道以及多 Key 追加，避免换行拆裂）
   * - batch_array：本号全部有效 JSON 打包为 New-API 批量/多 Key 数组 [{...},{...}]
   */
  async function copyForNewApi(payload: VtSaCopyNewApiPayload): Promise<VtSaCopyNewApiResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId)) {
      return { ok: false, error: '目标会话 ID 格式非法' }
    }
    const db = await deps.storage.load()
    const list = db.vtSaRecords[payload.sessionId] ?? []
    if (list.length === 0) {
      return { ok: false, error: '该账号尚无已交付的服务账号 JSON 记录' }
    }

    const targets =
      payload.mode === 'batch_array'
        ? list
        : list.filter((r) => r.filePath === payload.filePath)
    if (targets.length === 0) {
      return { ok: false, error: '未找到对应的已交付服务账号 JSON 记录' }
    }

    const parsedObjs: Record<string, unknown>[] = []
    for (const rec of targets) {
      try {
        const raw = await readFile(rec.filePath, 'utf8')
        const obj = JSON.parse(raw) as Record<string, unknown>
        if (
          obj &&
          typeof obj === 'object' &&
          !Array.isArray(obj) &&
          obj.type === 'service_account' &&
          typeof obj.project_id === 'string' &&
          typeof obj.client_email === 'string' &&
          typeof obj.private_key === 'string'
        ) {
          parsedObjs.push(obj)
        }
      } catch {
        // 单个文件已被移走时跳过
      }
    }

    if (parsedObjs.length === 0) {
      return { ok: false, error: '本地 JSON 文件不存在或已损坏，请先点「同步已删文件」' }
    }

    const serialized =
      payload.mode === 'batch_array'
        ? JSON.stringify(parsedObjs)
        : JSON.stringify(parsedObjs[0])
    clipboard.writeText(serialized)
    return { ok: true, count: parsedObjs.length }
  }

  /** 自动扫描本地 JSON 文件是否仍在磁盘上；凡已被用户在 Finder/资源管理器删掉的自动移出历史列表 */
  async function pruneMissingFiles(sessionId?: string): Promise<VtSaPruneMissingResult> {
    if (sessionId !== undefined && !SESSION_ID_RE.test(sessionId)) {
      return { ok: false, removedCount: 0, remainingCount: 0, error: '目标会话 ID 格式非法' }
    }
    const db = await deps.storage.load()
    const targetSessionIds = sessionId ? [sessionId] : Object.keys(db.vtSaRecords)
    const missingBySession = new Map<string, Set<string>>()
    let remainingCount = 0

    const desktopVertexPrefix =
      process.platform === 'darwin'
        ? `${normalize(app.getPath('desktop'))}/Vertex-JSON/`
        : ''
    const homeVertexPrefix =
      process.platform === 'darwin'
        ? `${normalize(app.getPath('home'))}/Vertex-JSON/`
        : ''
    const migratedPaths = new Map<string, string>()

    for (const sid of targetSessionIds) {
      const list = db.vtSaRecords[sid]
      if (!Array.isArray(list) || list.length === 0) continue
      for (const rec of list) {
        let checkPath = rec.filePath
        // macOS 旧记录若指向 ~/Desktop/Vertex-JSON/，优先检查 ~/Vertex-JSON/ 避免触发系统桌面隐私弹窗
        if (desktopVertexPrefix && normalize(rec.filePath).startsWith(desktopVertexPrefix)) {
          const candidateHomePath = `${homeVertexPrefix}${normalize(rec.filePath).slice(desktopVertexPrefix.length)}`
          try {
            await access(candidateHomePath, constants.F_OK)
            migratedPaths.set(rec.filePath, candidateHomePath)
            checkPath = candidateHomePath
            remainingCount += 1
            continue
          } catch {
            // 若主目录尚未迁移则跳过对 Desktop 的自动探测，交由用户显式操作处理，避免每次启动弹权限框
            remainingCount += 1
            continue
          }
        }
        try {
          await access(checkPath, constants.F_OK)
          remainingCount += 1
        } catch {
          let set = missingBySession.get(sid)
          if (!set) {
            set = new Set<string>()
            missingBySession.set(sid, set)
          }
          set.add(rec.filePath)
        }
      }
    }

    if (missingBySession.size === 0 && migratedPaths.size === 0) {
      return { ok: true, removedCount: 0, remainingCount }
    }

    let removedCount = 0
    await deps.storage.mutate((draft) => {
      for (const sid of targetSessionIds) {
        const list = draft.vtSaRecords[sid]
        if (!Array.isArray(list)) continue
        const missingPaths = missingBySession.get(sid)
        const kept = list
          .filter((r) => !missingPaths?.has(r.filePath))
          .map((r) => {
            const nextPath = migratedPaths.get(r.filePath)
            return nextPath ? { ...r, filePath: nextPath } : r
          })
        removedCount += list.length - kept.length
        if (kept.length === 0) {
          delete draft.vtSaRecords[sid]
        } else {
          draft.vtSaRecords[sid] = kept
        }
      }
    })
    if (removedCount > 0 || migratedPaths.size > 0) {
      broadcastRecords()
    }
    return { ok: true, removedCount, remainingCount }
  }

  async function removeRecord(payload: VtSaRemoveRecordPayload): Promise<VtSaActionResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId) || typeof payload.filePath !== 'string') {
      return { ok: false, error: '移除参数非法' }
    }
    const db = await deps.storage.load()
    const list = db.vtSaRecords[payload.sessionId] ?? []
    const matched = list.find((r) => r.filePath === payload.filePath)
    if (!matched) {
      return { ok: false, error: '未找到对应的服务账号 JSON 记录' }
    }
    if (payload.trashLocalFile) {
      try {
        await access(matched.filePath, constants.F_OK)
        await shell.trashItem(matched.filePath)
      } catch {
        // 文件已不存在时仍继续清理记录
      }
    }
    await deps.storage.mutate((draft) => {
      const cur = draft.vtSaRecords[payload.sessionId]
      if (!Array.isArray(cur)) return
      const next = cur.filter((r) => r.filePath !== matched.filePath)
      if (next.length === 0) delete draft.vtSaRecords[payload.sessionId]
      else draft.vtSaRecords[payload.sessionId] = next
    })
    broadcastRecords()
    return { ok: true }
  }

  async function clearRecords(payload: VtSaClearRecordsPayload): Promise<VtSaActionResult> {
    if (!payload || !SESSION_ID_RE.test(payload.sessionId)) {
      return { ok: false, error: '目标会话 ID 格式非法' }
    }
    const changed = await deps.storage.mutate((draft) => {
      if (!draft.vtSaRecords[payload.sessionId]) return false
      delete draft.vtSaRecords[payload.sessionId]
      return true
    })
    if (changed) broadcastRecords()
    return { ok: true }
  }

  return {
    getState: () => cloneState(currentTask),
    listRecords: async () => {
      const db = await deps.storage.load()
      const copy: Record<string, VtSaCredentialRecord[]> = {}
      for (const [k, list] of Object.entries(db.vtSaRecords)) {
        copy[k] = list.map((r) => ({ ...r }))
      }
      return copy
    },
    pruneMissingFiles,
    isSessionLocked: (sessionId: string) =>
      Boolean(
        currentTask &&
          currentTask.sessionId === sessionId &&
          (isActiveStatus(currentTask.status) || currentTask.status === 'paused')
      ),
    hasActiveTask: () =>
      Boolean(currentTask && (isActiveStatus(currentTask.status) || currentTask.status === 'paused')),
    onSessionsDeleted: (sessionIds: string[]) => {
      if (currentTask && sessionIds.includes(currentTask.sessionId)) {
        cancelCurrentTask('目标账号会话已被删除，任务已自动停止')
      }
      void deps.storage
        .mutate((db) => {
          let changed = false
          for (const sid of sessionIds) {
            if (db.vtSaRecords[sid]) {
              delete db.vtSaRecords[sid]
              changed = true
            }
          }
          return changed
        })
        .then((changed) => {
          if (changed) broadcastRecords()
        })
    },
    registerIpc: () => {
      ipcMain.handle(VT_SA_CHANNELS.getState, (event) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return cloneState(currentTask)
      })
      ipcMain.handle(VT_SA_CHANNELS.listRecords, async (event) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        const db = await deps.storage.load()
        const copy: Record<string, VtSaCredentialRecord[]> = {}
        for (const [k, list] of Object.entries(db.vtSaRecords)) {
          copy[k] = list.map((r) => ({ ...r }))
        }
        return copy
      })
      ipcMain.handle(VT_SA_CHANNELS.start, async (event, sessionId: string) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return startTask(sessionId)
      })
      ipcMain.handle(VT_SA_CHANNELS.startAutoBatch, async (event, payload: VtSaStartAutoBatchPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return startAutoBatchTask(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.resume, async (event, taskId: string) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return resumeTask(taskId)
      })
      ipcMain.handle(VT_SA_CHANNELS.recheckReadback, async (event, taskId: string) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return recheckReadback(taskId)
      })
      ipcMain.handle(VT_SA_CHANNELS.cancel, (event, taskId: string): VtSaActionResult => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        if (!currentTask || (taskId && currentTask.taskId !== taskId)) {
          return { ok: false, error: '当前没有匹配的活动任务' }
        }
        cancelCurrentTask('用户手动停止服务账号 JSON 任务')
        return { ok: true, state: cloneState(currentTask) }
      })
      ipcMain.handle(VT_SA_CHANNELS.dismiss, (event): VtSaActionResult => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        if (currentTask && isActiveStatus(currentTask.status)) {
          return { ok: false, error: '任务正在运行中，请先停止再收起' }
        }
        disposeDownloadClaim()
        guard.release()
        pendingCreateSaChoice = null
        currentTask = null
        broadcastState()
        return { ok: true, state: null }
      })
      ipcMain.handle(VT_SA_CHANNELS.revealInFinder, async (event, payload: VtSaRevealFilePayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return revealInFinder(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.openOutputDir, async (event, payload: VtSaOpenOutputDirPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return openOutputDir(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.openKeysConsole, async (event, payload: VtSaOpenConsolePayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return openKeysConsole(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.testCall, async (event, payload: VtSaTestCallPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return runTestCall(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.cancelTestCall, (event): VtSaActionResult => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return cancelManualTestCall()
      })
      ipcMain.handle(VT_SA_CHANNELS.copyForNewApi, async (event, payload: VtSaCopyNewApiPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return copyForNewApi(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.removeRecord, async (event, payload: VtSaRemoveRecordPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return removeRecord(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.clearRecords, async (event, payload: VtSaClearRecordsPayload) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        return clearRecords(payload)
      })
      ipcMain.handle(VT_SA_CHANNELS.pruneMissing, async (event, sessionId?: unknown) => {
        assertMainWindowSender(event.sender, deps.getMainWindow)
        if (sessionId !== undefined && typeof sessionId !== 'string') {
          return { ok: false, removedCount: 0, remainingCount: 0, error: '目标会话 ID 格式非法' }
        }
        return pruneMissingFiles(sessionId)
      })
    },
    dispose: () => {
      if (runAbort && !runAbort.signal.aborted) {
        runAbort.abort()
      }
      if (activeManualTestAbort && !activeManualTestAbort.signal.aborted) {
        activeManualTestAbort.abort()
      }
      activeManualTestAbort = null
      disposeDownloadClaim()
      guard.release()
    }
  }
}
