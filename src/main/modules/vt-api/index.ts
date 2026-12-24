// 模块 9：Vertex API Key 右键自动化主进程状态机（开发分级 L · 企业账号 & 子邮箱全链路版）
// 核心约束：
// 1. 严格单飞（全局仅允许一项 VT API 任务），重复点击定位并返回同一任务进度；
// 2. 强制校验 IPC 主窗来源，运行器仅调用固定内置步骤与 Google 官方 HTTPS 域白名单；
// 3. 四元组锁定 { sessionId, windowId, tabId, webContentsId }，独立新开任务标签保留原账单页；
// 4. 按完整项目 ID 选项目（适配企业多个同名 My First Project），核对右上角登录邮箱；遇重新验证/服务条款即暂停；
// 5. 严格区分「组织策略拦截 (iam.managed.disableServiceAccountApiKeyCreation)」与「建 Key IAM 权限不足」；
// 6. 走经实测跑通的「API 和服务 → 凭证 → 创建凭据 → API 密钥」，限制 Agent Platform API 并绑定 vertex-express；
// 7. 提交后回读凭证列表核对名称、绑定账号和 API 限制；提交超时先查列表防重；密钥明文严格留在 Google 控制台。

import { BrowserWindow, dialog, ipcMain } from 'electron'
import { randomBytes } from 'node:crypto'
import {
  VT_API_CHANNELS,
  VT_API_CONSTRAINT_NAME,
  VT_API_DEFAULT_REGION_MAP,
  VT_API_DEFAULT_TEST_MODEL,
  VT_API_KEY_CREATE_PROJECT_ROLES,
  VT_API_KEY_CREATE_SA_ROLES,
  VT_API_TARGET_SERVICE,
  type VtApiActionResult,
  type VtApiCredentialRecord,
  type VtApiKeyCreationIamCheck,
  type VtApiPauseReason,
  type VtApiPolicyBlockInfo,
  type VtApiRecordManualTestPayload,
  type VtApiStepId,
  type VtApiTaskState,
  type VtApiTaskStatus
} from '../../../shared/modules'
import { WINDOW_ID_MAIN } from '../../../shared/browser'
import { SESSION_ID_RE } from '../../../shared/sessions'
import type { ResolvedTheme } from '../../../shared/appearance'
import type { SessionBrowserRegistry } from '../../browser/registry'
import { t } from '../../i18n'
import type { CloudDockStorage } from '../storage'
import type { ProxyBridgeService } from '../proxy-bridge'
import type { AntiLeakModule } from '../anti-leak'
import {
  fillAndCreateServiceAccountStep1,
  grantVertexRoleAndFinishSaCreate
} from '../vt-sa/page-ops'
import {
  applyOrgPolicyServiceAppendOnce,
  clickCreateApiKeyOnce,
  clickEnableVertexApiOnce,
  createVertexApiKeyViaCredentialsOnce,
  ensureGeminiPlatformAllApisEnabledOnce,
  grantOrgPolicyAdminOnce,
  inspectApiKeyDetailPage,
  inspectApisCredentialsPage,
  inspectGeminiApiKeysPage,
  inspectOrganizationIdOnConsole,
  inspectOrgPolicyPage,
  inspectProjectBillingLink,
  inspectProjectsOnConsole,
  inspectVertexApiLibrary,
  openProjectSwitcherReadOnly,
  revokeOrgPolicyAdminOnce,
  shutDownProjectOnce,
  type ApiKeyRowMetadata
} from './page-ops'
import {
  expectedVertexExpressSa,
  extractProjectIdFromUrl,
  isOfficialGoogleConsoleUrl,
  isValidProjectId,
  isValidServiceAccountEmail,
  isValidUserEmail,
  redactSensitiveText,
  sanitizeCredentialRecord,
  VT_OFFICIAL_URLS
} from './redaction'
import { assertMainWindowSender, VtApiSessionGuard } from './session-guard'

const READ_RETRY_LIMIT = 2
const MAX_TIMELINE_ITEMS = 60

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
  return [
    row.resourceId || '',
    row.displayName,
    row.serviceAccountEmail || '',
    row.createdText
  ].join('|')
}

function buildKeyDisplayName(loggedInEmail: string | null): string {
  const local = (loggedInEmail || 'vertex')
    .split('@')[0]
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, 18) || 'vertex'
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  return `Vertex API - ${local}-${stamp}`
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
  let submittedKeyDisplayName: string | null = null
  let runningLoop = false
  let pendingCancelAfterWrite = false
  let orgPolicyUpdatedAt: number | null = null

  const isOrgPolicyRecentlyUpdated = (): boolean =>
    Boolean(orgPolicyUpdatedAt && Date.now() - orgPolicyUpdatedAt < 180_000)

  function cloneState(s: VtApiTaskState | null): VtApiTaskState | null {
    if (!s) return null
    return {
      ...s,
      policyBlockInfo: s.policyBlockInfo
        ? {
            ...s.policyBlockInfo,
            existingAllowedServices: [...s.policyBlockInfo.existingAllowedServices]
          }
        : null,
      keyCreationIamCheck: s.keyCreationIamCheck
        ? {
            ...s.keyCreationIamCheck,
            requiredProjectRoles: [...s.keyCreationIamCheck.requiredProjectRoles],
            requiredSaRoles: [...s.keyCreationIamCheck.requiredSaRoles]
          }
        : null,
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

  function recordObservedEmail(email: string | null | undefined): void {
    if (!currentTask || !isValidUserEmail(email)) return
    const clean = email.trim().toLowerCase()
    if (currentTask.loggedInEmail !== clean) {
      updateTask({ loggedInEmail: clean })
    }
  }

  function buildKeyCreateIamCheck(projectId: string, diagnostic: string): VtApiKeyCreationIamCheck {
    return {
      projectId,
      loggedInEmail: currentTask?.loggedInEmail ?? null,
      targetServiceAccount: expectedVertexExpressSa(projectId),
      requiredProjectRoles: [...VT_API_KEY_CREATE_PROJECT_ROLES],
      requiredSaRoles: [...VT_API_KEY_CREATE_SA_ROLES],
      diagnostic: redactSensitiveText(diagnostic).slice(0, 260),
      checkedAt: Date.now()
    }
  }

  function buildPolicyBlockInfo(
    projectId: string,
    diagnostic: string,
    existingAllowedServices: string[] = []
  ): VtApiPolicyBlockInfo {
    return {
      projectId,
      constraintName: VT_API_CONSTRAINT_NAME,
      loggedInEmail: currentTask?.loggedInEmail ?? null,
      existingAllowedServices: [...existingAllowedServices],
      serviceToAppend: VT_API_TARGET_SERVICE,
      diagnostic: redactSensitiveText(diagnostic).slice(0, 260),
      policyUrl: VT_OFFICIAL_URLS.orgPolicyDisableSaApiKey(projectId),
      checkedAt: Date.now()
    }
  }

  function pauseTask(
    reason: VtApiPauseReason,
    customDetail?: string,
    opts?: {
      canRetryCreate?: boolean
      canReverify?: boolean
      policyBlockInfo?: VtApiPolicyBlockInfo | null
      keyCreationIamCheck?: VtApiKeyCreationIamCheck | null
    }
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
      canReverify: Boolean(opts?.canReverify),
      ...(opts?.policyBlockInfo !== undefined ? { policyBlockInfo: opts.policyBlockInfo } : {}),
      ...(opts?.keyCreationIamCheck !== undefined
        ? { keyCreationIamCheck: opts.keyCreationIamCheck }
        : {})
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

  /** Step 2：核对右上角登录邮箱，按完整项目 ID 识别并选择目标项目（兼容企业多个同名 My First Project、首登重验与服务条款） */
  async function runStepSelectProject(signal: AbortSignal): Promise<boolean> {
    if (!currentTask) return false
    updateTask({
      status: 'selecting_project',
      currentStep: 'select_project',
      pauseReason: null,
      policyBlockInfo: null,
      keyCreationIamCheck: null,
      statusMessage: t('vtApi.status.selecting_project')
    })

    const binding = guard.getBinding()
    if (!binding) {
      pauseTask('tab_closed')
      return false
    }

    const originPid = extractProjectIdFromUrl(binding.originTabUrl)

    // 同步汇总本账号会话已打开的所有 Google Cloud 控制台标签中的 ?project= 线索（解决个人 Gmail 号无组织时 /cloud-resource-manager 表格为空导致找不到当前已开项目的痛点）
    const openTabProjects = new Map<string, { projectId: string; name: string }>()
    const sessionSnap = deps.registry.getSessionSnapshot(currentTask.sessionId, WINDOW_ID_MAIN)
    if (sessionSnap) {
      for (const tabItem of sessionSnap.tabs) {
        const pid = extractProjectIdFromUrl(tabItem.url)
        if (!pid || openTabProjects.has(pid)) continue
        const cleanTitle = (tabItem.title || '')
          .replace(/\s*[–—-]\s*Google Cloud.*$/i, '')
          .replace(/^(?:API\s*密钥|Gemini\s*平台|信息中心|结算|IAM\s*和管理|Dashboard|Billing)\s*[–—-]\s*/i, '')
          .trim()
        openTabProjects.set(pid, {
          projectId: pid,
          name: cleanTitle && cleanTitle.length <= 60 ? cleanTitle : pid
        })
      }
    }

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

      const waitStart = Date.now()
      discovery = await inspectProjectsOnConsole(ready.wc)
      recordObservedEmail(discovery.loggedInEmail)
      while (
        !signal.aborted &&
        !discovery.needLogin &&
        !discovery.needMfa &&
        !discovery.needTos &&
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
        recordObservedEmail(discovery.loggedInEmail)
      }

      if (discovery.needMfa) {
        pauseTask('mfa_required', '请完成身份重新验证后点「继续」')
        return false
      }
      if (discovery.needLogin) {
        pauseTask('login_required')
        return false
      }
      if (discovery.needTos) {
        pauseTask('tos_acceptance_required', '请先在右侧同意 Google Cloud 服务条款后点「继续」')
        return false
      }
      if (discovery.projects.length > 0) break

      // 表格为空时尝试只读展开顶部项目选择器并切到「全部」标签（常见于无组织个人号与仅授权单项目的企业子邮箱）
      await openProjectSwitcherReadOnly(ready.wc)
      await abortableSleep(1800, signal)
      if (signal.aborted) return false
      discovery = await inspectProjectsOnConsole(ready.wc)
      recordObservedEmail(discovery.loggedInEmail)
      if (discovery.needTos) {
        pauseTask('tos_acceptance_required')
        return false
      }
      if (discovery.projects.length > 0 || openTabProjects.size > 0 || originPid) break
    }

    if (!discovery || signal.aborted) return false
    if (discovery.accessDenied && discovery.projects.length === 0 && !originPid && openTabProjects.size === 0) {
      pauseTask('project_access_denied')
      return false
    }

    const emailLabel = currentTask.loggedInEmail || discovery.loggedInEmail || null
    if (emailLabel) {
      pushTimeline('select_project', 'ok', `已核对右上角 Google 登录邮箱：${emailLabel}`)
    }

    // 严格按完整 projectId 合并候选项目（保留所有同名 My First Project，并兜底合并本会话已打开控制台标签中的项目）
    const projectMap = new Map(discovery.projects.map((p) => [p.projectId, { ...p }]))
    for (const tabProj of openTabProjects.values()) {
      if (!projectMap.has(tabProj.projectId)) {
        projectMap.set(tabProj.projectId, {
          projectId: tabProj.projectId,
          name: tabProj.name,
          isCurrent: tabProj.projectId === originPid
        })
      }
    }
    if (originPid && isValidProjectId(originPid)) {
      const existing = projectMap.get(originPid)
      if (existing) {
        existing.isCurrent = true
      } else {
        const fromTab = openTabProjects.get(originPid)
        projectMap.set(originPid, {
          projectId: originPid,
          name: fromTab?.name || originPid,
          isCurrent: true
        })
      }
    }
    const projects = [...projectMap.values()].sort(
      (a, b) => Number(Boolean(b.isCurrent)) - Number(Boolean(a.isCurrent))
    )

    if (projects.length === 0) {
      pauseTask(
        'dom_changed',
        '未在 Google Cloud 控制台发现当前账号可访问的项目，请先在右侧打开目标项目页后点「继续」'
      )
      return false
    }

    // 自动排查项目违规/暂停/待删除状态（先用资源管理器行状态，再对前 8 个候选项目逐一进控制台检查顶部红条、结算状态与现有 Key 数）
    const violatedMap = new Map<string, { projectId: string; name: string; reason: string }>()
    const pendingDeleteIds = new Set<string>()
    const billingRestrictedIds = new Set<string>()
    const keyCountByProject = new Map<string, number>()

    for (const p of projects) {
      const hint = discovery.projectHealthHints[p.projectId]
      if (hint?.status === 'pending_delete') {
        pendingDeleteIds.add(p.projectId)
      } else if (hint?.status === 'violated') {
        violatedMap.set(p.projectId, {
          projectId: p.projectId,
          name: p.name,
          reason: hint.reason || '项目已暂停或违反政策'
        })
      }
    }

    const candidatesToProbe = projects
      .filter((p) => !pendingDeleteIds.has(p.projectId) && !violatedMap.has(p.projectId))
      .slice(0, 8)

    if (candidatesToProbe.length > 0) {
      pushTimeline(
        'select_project',
        'info',
        `发现 ${projects.length} 个项目，正在自动巡检其中 ${candidatesToProbe.length} 个项目的政策违规、结算与已有密钥状态…`
      )
      for (let idx = 0; idx < candidatesToProbe.length; idx += 1) {
        if (signal.aborted) return false
        const cand = candidatesToProbe[idx]
        updateTask({
          statusMessage: `正在自动体检项目（${idx + 1}/${candidatesToProbe.length}）：${cand.projectId}…`
        })
        const navProbe = await guard.navigateLockedTab(
          VT_OFFICIAL_URLS.geminiApiKeys(cand.projectId),
          signal
        )
        if (!navProbe.ok) {
          pauseTask(navProbe.reason, navProbe.detail)
          return false
        }
        let gSnap = null as Awaited<ReturnType<typeof inspectGeminiApiKeysPage>> | null
        const pStart = Date.now()
        while (!signal.aborted && Date.now() - pStart < 7500) {
          await abortableSleep(700, signal)
          const pReady = guard.assertReadyForAction({
            requireOfficialConsole: true,
            expectedProjectId: cand.projectId
          })
          if (!pReady.ok) {
            pauseTask(pReady.reason, pReady.detail)
            return false
          }
          gSnap = await inspectGeminiApiKeysPage(pReady.wc)
          recordObservedEmail(gSnap.loggedInEmail)
          if (
            gSnap.needMfa ||
            gSnap.needLogin ||
            gSnap.needTos ||
            gSnap.projectViolated ||
            gSnap.pendingDelete ||
            gSnap.billingRestricted ||
            gSnap.accessDenied ||
            gSnap.hasEnableApisCard ||
            gSnap.createButtonState !== 'not_found' ||
            gSnap.keys.length > 0
          ) {
            break
          }
        }
        if (!gSnap || signal.aborted) return false
        if (gSnap.needMfa) {
          pauseTask('mfa_required')
          return false
        }
        if (gSnap.needLogin) {
          pauseTask('login_required')
          return false
        }
        if (gSnap.needTos) {
          pauseTask('tos_acceptance_required')
          return false
        }
        if (gSnap.pendingDelete) {
          pendingDeleteIds.add(cand.projectId)
          pushTimeline('select_project', 'warn', `跳过待删除项目：${cand.projectId}`)
          continue
        }
        if (gSnap.projectViolated) {
          violatedMap.set(cand.projectId, {
            projectId: cand.projectId,
            name: cand.name,
            reason: gSnap.violationReason || '控制台顶部提示项目已暂停或违反服务条款/政策'
          })
          pushTimeline(
            'select_project',
            'warn',
            `检出违规/暂停项目：${cand.name} (${cand.projectId}) — ${gSnap.violationReason || '违反政策'}`
          )
          continue
        }
        if (gSnap.billingRestricted) {
          billingRestrictedIds.add(cand.projectId)
        }
        keyCountByProject.set(cand.projectId, gSnap.keys.length)
      }
    }

    // 检测到违反政策/已暂停的项目时，弹 1 次原生确认清单，用户确认后由脚本全自动逐个输 ID 关闭删除
    const violatedList = [...violatedMap.values()]
    if (violatedList.length > 0) {
      const mainWin = deps.getMainWindow()
      if (!mainWin || mainWin.isDestroyed()) {
        pauseTask('session_switched', '主窗口不可用')
        return false
      }
      const listDetail = violatedList
        .map((v, i) => `${i + 1}. ${v.name}（${v.projectId}）\n   原因：${v.reason}`)
        .join('\n')
      const confirmRes = await dialog.showMessageBox(mainWin, {
        type: 'warning',
        title: '检测到违反政策的 Google Cloud 项目',
        message: `自动巡检发现 ${violatedList.length} 个违反政策 / 已暂停的项目，是否由脚本自动逐个关闭删除？`,
        detail: `${listDetail}\n\n确认后脚本将自动打开对应项目的设置页，填入项目 ID 执行关闭删除，随后自动选择健康项目继续创建 Vertex API 密钥。`,
        buttons: ['自动删除以上违规项目并继续', '跳过删除，直接用健康项目', '取消任务'],
        defaultId: 0,
        cancelId: 2,
        noLink: true
      })

      if (confirmRes.response === 2) {
        updateTask({
          status: 'cancelled',
          statusMessage: '已取消处理违规项目，任务已停止',
          canResume: false,
          finishedAt: Date.now()
        })
        guard.release()
        return false
      }

      if (confirmRes.response === 0) {
        for (let i = 0; i < violatedList.length; i += 1) {
          if (signal.aborted) return false
          const vp = violatedList[i]
          pushTimeline(
            'select_project',
            'info',
            `正在自动关闭删除违规项目（${i + 1}/${violatedList.length}）：${vp.projectId}…`
          )
          updateTask({
            statusMessage: `正在自动删除违规项目（${i + 1}/${violatedList.length}）：${vp.projectId}…`
          })
          const navSet = await guard.navigateLockedTab(
            VT_OFFICIAL_URLS.projectSettings(vp.projectId),
            signal
          )
          if (!navSet.ok) {
            pushTimeline('select_project', 'warn', `打开违规项目 ${vp.projectId} 设置页失败，跳过继续`)
            continue
          }
          await abortableSleep(1500, signal)
          const delReady = guard.assertReadyForAction({
            requireOfficialConsole: true,
            expectedProjectId: vp.projectId
          })
          if (!delReady.ok) {
            pauseTask(delReady.reason, delReady.detail)
            return false
          }
          const delRes = await shutDownProjectOnce(delReady.wc, vp.projectId)
          if (delRes.ok) {
            pendingDeleteIds.add(vp.projectId)
            pushTimeline(
              'select_project',
              'ok',
              delRes.detail || `已自动关闭删除违规项目 ${vp.projectId}`
            )
          } else {
            pushTimeline(
              'select_project',
              'warn',
              `违规项目 ${vp.projectId} 自动删除未完成（${delRes.detail || delRes.reason}），已过滤跳过`
            )
          }
        }
      } else {
        pushTimeline('select_project', 'info', `已跳过删除 ${violatedList.length} 个违规项目，自动过滤并选择健康项目`)
      }
    }

    // 免弹窗自动选择最佳健康项目：
    // 1. 排除违规与待删除项目，优先过滤结算受限项目；
    // 2. 若当前已打开的项目（originPid）健康，优先直接锁定它；
    // 3. 否则优先挑选第一个健康且尚未创建过 Vertex API Key 的项目；再退选第一个健康项目。
    const nonViolated = projects.filter(
      (p) => !violatedMap.has(p.projectId) && !pendingDeleteIds.has(p.projectId)
    )
    const healthyBilling = nonViolated.filter((p) => !billingRestrictedIds.has(p.projectId))
    const pool = healthyBilling.length > 0 ? healthyBilling : nonViolated

    if (pool.length === 0) {
      pauseTask(
        'project_access_denied',
        `当前账号下没有可用的健康项目（已检出 ${violatedList.length} 个违规项目、${pendingDeleteIds.size} 个待删除项目），请新建健康项目并关联结算后点「继续」`
      )
      return false
    }

    const originHealthy = originPid ? pool.find((p) => p.projectId === originPid) : undefined
    const freshNoKey = pool.find((p) => keyCountByProject.get(p.projectId) === 0)
    const chosen = originHealthy || freshNoKey || pool[0]
    const pickReason = originHealthy
      ? '当前已打开的健康项目'
      : freshNoKey
        ? '首个健康且尚未建 Key 的项目'
        : '首个健康项目'

    const expectedSa = expectedVertexExpressSa(chosen.projectId)
    pushTimeline(
      'select_project',
      'ok',
      `已自动锁定项目：${chosen.projectId}（${pickReason} · 显示名：${chosen.name}${emailLabel ? ` · 登录邮箱：${emailLabel}` : ''}）`
    )
    updateTask({
      projectId: chosen.projectId,
      projectName: chosen.name,
      expectedServiceAccount: expectedSa,
      statusMessage: `已自动锁定健康项目 ${chosen.projectId}`
    })
    return true
  }

  /** Step 3：核查项目结算账号，并在「Gemini 平台 → API 密钥」必检「启用 API → 全部启用」（老号复检、新号一键全启用） */
  async function runStepCheckReadiness(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId

    updateTask({
      status: 'checking_readiness',
      currentStep: 'check_readiness',
      pauseReason: null,
      statusMessage: t('vtApi.status.checking_readiness')
    })

    // 3A. 检查项目结算账号关联状态（/billing/linkedaccount?project=<pid>）
    const navBill = await guard.navigateLockedTab(VT_OFFICIAL_URLS.billingLinkedAccount(projectId), signal)
    if (!navBill.ok) {
      pauseTask(navBill.reason, navBill.detail)
      return false
    }

    let billSnap = null as Awaited<ReturnType<typeof inspectProjectBillingLink>> | null
    const billStart = Date.now()
    while (!signal.aborted && Date.now() - billStart < 10_000) {
      await abortableSleep(750, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail)
        return false
      }
      billSnap = await inspectProjectBillingLink(ready.wc)
      recordObservedEmail(billSnap.loggedInEmail)
      if (
        billSnap.needMfa ||
        billSnap.needLogin ||
        billSnap.needTos ||
        billSnap.status !== 'unknown'
      ) {
        break
      }
    }

    if (!billSnap || signal.aborted) return false
    if (billSnap.needMfa) {
      pauseTask('mfa_required')
      return false
    }
    if (billSnap.needLogin) {
      pauseTask('login_required')
      return false
    }
    if (billSnap.needTos) {
      pauseTask('tos_acceptance_required')
      return false
    }
    if (billSnap.status === 'not_linked' || billSnap.status === 'suspended') {
      pauseTask('billing_restricted', `项目 ${projectId}：${billSnap.detail}`)
      return false
    }
    if (billSnap.status === 'linked') {
      updateTask({ billingAccountId: billSnap.billingAccountId })
      pushTimeline(
        'check_readiness',
        'ok',
        `项目 ${projectId} 已关联结算账号${billSnap.billingAccountId ? `（${billSnap.billingAccountId}）` : ''}`
      )
    } else {
      pushTimeline(
        'check_readiness',
        'info',
        `当前登录账号（${currentTask.loggedInEmail || '子账号'}）无结算页查看权限，继续进入 Gemini 平台检查全部 API 启用状态`
      )
    }

    // 3B. 无论新号老号，都进入「Gemini 平台 → API 密钥」打开「启用 API」清单：有未启用则一键全部启用，已全启用则直接通过
    const navGemApis = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
    if (!navGemApis.ok) {
      pauseTask(navGemApis.reason, navGemApis.detail)
      return false
    }

    let gemReadySnap = null as Awaited<ReturnType<typeof inspectGeminiApiKeysPage>> | null
    const gWait = Date.now()
    while (!signal.aborted && Date.now() - gWait < 9500) {
      await abortableSleep(750, signal)
      const gChk = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!gChk.ok) {
        pauseTask(gChk.reason, gChk.detail)
        return false
      }
      gemReadySnap = await inspectGeminiApiKeysPage(gChk.wc)
      recordObservedEmail(gemReadySnap.loggedInEmail)
      if (
        gemReadySnap.needMfa ||
        gemReadySnap.needLogin ||
        gemReadySnap.needTos ||
        gemReadySnap.billingRestricted ||
        gemReadySnap.accessDenied ||
        gemReadySnap.hasEnableApisCard ||
        gemReadySnap.createButtonState !== 'not_found'
      ) {
        break
      }
    }

    if (!gemReadySnap || signal.aborted) return false
    if (gemReadySnap.needMfa) {
      pauseTask('mfa_required')
      return false
    }
    if (gemReadySnap.needLogin) {
      pauseTask('login_required')
      return false
    }
    if (gemReadySnap.needTos) {
      pauseTask('tos_acceptance_required')
      return false
    }
    if (gemReadySnap.billingRestricted) {
      pauseTask('billing_restricted', `项目 ${projectId} 提示需要启用或恢复结算账号`)
      return false
    }

    if (!gemReadySnap.accessDenied) {
      const apiCheckReady = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!apiCheckReady.ok) {
        pauseTask(apiCheckReady.reason, apiCheckReady.detail)
        return false
      }
      updateTask({ statusMessage: '正在「Gemini 平台 → 启用 API」检查并启用全部所需 API…' })
      const enableAllRes = await ensureGeminiPlatformAllApisEnabledOnce(apiCheckReady.wc)
      if (enableAllRes.ok && enableAllRes.state === 'already_all_enabled') {
        pushTimeline(
          'check_readiness',
          'ok',
          enableAllRes.detail || 'Gemini 平台所需全部 API 均已启用（含 Vertex AI API）'
        )
        return true
      }
      if (enableAllRes.ok && enableAllRes.state === 'enabled_all_now') {
        pushTimeline(
          'check_readiness',
          'ok',
          enableAllRes.detail || '已一键全部启用 Gemini 平台所需 API（含 Vertex AI API）'
        )
        return true
      }
      if (!enableAllRes.ok) {
        if (enableAllRes.reason === 'billing_restricted') {
          pauseTask('billing_restricted', enableAllRes.detail)
          return false
        }
        if (enableAllRes.reason === 'permission_denied') {
          pauseTask('project_access_denied', enableAllRes.detail)
          return false
        }
        pauseTask('dom_changed', enableAllRes.detail)
        return false
      }
      // card_not_present：页面未展示「启用 API」卡片，继续兜底核验 aiplatform.googleapis.com
      pushTimeline(
        'check_readiness',
        'info',
        `Gemini 平台页未展示「启用 API」卡片，转往 API 库核验 ${VT_API_TARGET_SERVICE} 启用状态…`
      )
    }

    // 3C（兜底）. 当「启用 API」卡片不存在或子邮箱无权访问 Gemini 平台页时，检查 aiplatform.googleapis.com 启用状态
    const navApi = await guard.navigateLockedTab(VT_OFFICIAL_URLS.vertexApiLibrary(projectId), signal)
    if (!navApi.ok) {
      pauseTask(navApi.reason, navApi.detail)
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
      recordObservedEmail(snap.loggedInEmail)
      if (
        snap.needMfa ||
        snap.needLogin ||
        snap.needTos ||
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
    if (snap.needTos) {
      pauseTask('tos_acceptance_required')
      return false
    }
    if (snap.billingRestricted) {
      pauseTask('billing_restricted', `项目 ${projectId} 提示需要启用或恢复结算账号`)
      return false
    }
    if (snap.accessDenied) {
      pauseTask('project_access_denied', `项目 ${projectId} 无权查看 ${VT_API_TARGET_SERVICE} 状态`)
      return false
    }

    if (snap.state === 'enabled') {
      pushTimeline('check_readiness', 'ok', `${VT_API_TARGET_SERVICE} 已启用且结算状态正常`)
      return true
    }

    if (snap.state === 'ambiguous') {
      pauseTask('ambiguous_control', 'Vertex AI API 页面匹配到多个「启用」按钮')
      return false
    }

    if (snap.state === 'not_enabled') {
      if (snap.missingEnablePermission) {
        pauseTask(
          'project_access_denied',
          `项目 ${projectId} 尚未启用 ${VT_API_TARGET_SERVICE}，当前账号（${currentTask.loggedInEmail || '子账号'}）缺少启用 API 权限（serviceusage.services.enable），请管理员启用后点「继续」`
        )
        return false
      }

      pushTimeline(
        'check_readiness',
        'info',
        `检测到 ${VT_API_TARGET_SERVICE} 未启用，正在自动单独启用（仅启用此 1 项）…`
      )
      updateTask({ statusMessage: `正在自动启用 ${VT_API_TARGET_SERVICE}…` })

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
        pauseTask(
          clicked.reason === 'ambiguous'
            ? 'ambiguous_control'
            : clicked.reason === 'disabled'
              ? 'project_access_denied'
              : 'dom_changed',
          clicked.detail
        )
        return false
      }
      pushTimeline('check_readiness', 'info', `已提交启用 ${VT_API_TARGET_SERVICE}，等待控制台生效…`)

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

  /**
   * Step 4A 内部协同器：全自动处理项目级组织策略 iam.managed.disableServiceAccountApiKeyCreation。
   * - 若当前已登录账号拥有编辑权：直接保留强制执行并保留已有 allowedServices 追加 aiplatform.googleapis.com；
   * - 若当前已登录账号为企业组织管理员但尚未获得临时 roles/orgpolicy.policyAdmin：
   *   自动定位组织 ID → 前往组织 IAM 临时授予自身「组织政策管理员」→ 等待生效并完成项目策略编辑 → finally 中自动撤回该临时角色；
   * - 若当前账号无组织管理员权限（例如子邮箱）：立即安全返回策略页并暂停交由授权管理员处理。
   */
  async function autoResolveOrgPolicyForProject(
    projectId: string,
    initialSnap: Awaited<ReturnType<typeof inspectOrgPolicyPage>> | null,
    signal: AbortSignal
  ): Promise<'resolved' | 'paused'> {
    if (!currentTask) return 'paused'
    const policyUrl = VT_OFFICIAL_URLS.orgPolicyDisableSaApiKey(projectId)
    let policySnap = initialSnap
    let tempOrgGrant: { orgId: string; email: string } | null = null

    const waitAndInspectPolicy = async (
      navigateFirst: boolean,
      maxWaitMs = 11_000
    ): Promise<Awaited<ReturnType<typeof inspectOrgPolicyPage>> | null> => {
      if (navigateFirst) {
        const nav = await guard.navigateLockedTab(policyUrl, signal)
        if (!nav.ok) {
          pauseTask(nav.reason, nav.detail)
          return null
        }
      }
      let snap: Awaited<ReturnType<typeof inspectOrgPolicyPage>> | null = null
      const started = Date.now()
      while (!signal.aborted && Date.now() - started < maxWaitMs) {
        await abortableSleep(850, signal)
        const ready = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!ready.ok) {
          pauseTask(ready.reason, ready.detail)
          return null
        }
        snap = await inspectOrgPolicyPage(ready.wc)
        recordObservedEmail(snap.loggedInEmail)
        if (snap.needMfa || snap.needLogin || snap.needTos || snap.accessDenied || !snap.loading) {
          break
        }
      }
      return snap
    }

    const discoverOrganizationId = async (orgDomain: string | null): Promise<string | null> => {
      // 1. 先检查当前页是否已有 organizationId 线索（零导航成本）
      const curReady = guard.assertReadyForAction({ requireOfficialConsole: true })
      if (curReady.ok) {
        const here = await inspectOrganizationIdOnConsole(curReady.wc, orgDomain)
        if (here.organizationId) return here.organizationId
      }

      // 2. 导航至 /cloud-resource-manager 读取组织行 ID（不传 expectedProjectId）
      const navRm = await guard.navigateLockedTab(VT_OFFICIAL_URLS.resourceManager(), signal)
      if (!navRm.ok) return null
      const rmStart = Date.now()
      while (!signal.aborted && Date.now() - rmStart < 8500) {
        await abortableSleep(750, signal)
        const rmReady = guard.assertReadyForAction({ requireOfficialConsole: true })
        if (!rmReady.ok) return null
        const found = await inspectOrganizationIdOnConsole(rmReady.wc, orgDomain)
        if (found.organizationId) return found.organizationId
      }

      // 3. 兜底只读展开项目选择器再扫一次组织节点
      const switchReady = guard.assertReadyForAction({ requireOfficialConsole: true })
      if (switchReady.ok) {
        await openProjectSwitcherReadOnly(switchReady.wc)
        await abortableSleep(1400, signal)
        const afterSwitch = guard.assertReadyForAction({ requireOfficialConsole: true })
        if (afterSwitch.ok) {
          const found = await inspectOrganizationIdOnConsole(afterSwitch.wc, orgDomain)
          if (found.organizationId) return found.organizationId
        }
      }
      return null
    }

    type PendingPause = {
      reason: VtApiPauseReason
      detail?: string
      opts?: { policyBlockInfo?: VtApiPolicyBlockInfo | null }
      returnToPolicyPage?: boolean
    }
    let pendingPause: PendingPause | null = null
    let resolvedOk = false

    try {
      if (!policySnap) {
        policySnap = await waitAndInspectPolicy(true)
        if (!policySnap || signal.aborted) return 'paused'
      }

      if (policySnap.needMfa) {
        pendingPause = { reason: 'mfa_required' }
        return 'paused'
      }
      if (policySnap.needLogin) {
        pendingPause = { reason: 'login_required' }
        return 'paused'
      }
      if (policySnap.needTos) {
        pendingPause = { reason: 'tos_acceptance_required' }
        return 'paused'
      }
      if (policySnap.alreadyAllowsTarget) {
        pushTimeline(
          'handle_policy',
          'ok',
          `组织策略 ${VT_API_CONSTRAINT_NAME} 已允许 ${VT_API_TARGET_SERVICE}（当前 allowedServices：${
            policySnap.existingAllowedServices.join(', ') || '未强制限制'
          }）`
        )
        resolvedOk = true
        return 'resolved'
      }

      const makeBlockInfo = (snap: Awaited<ReturnType<typeof inspectOrgPolicyPage>> | null): VtApiPolicyBlockInfo =>
        buildPolicyBlockInfo(
          projectId,
          `项目 ${projectId} 强制执行 ${VT_API_CONSTRAINT_NAME}，当前 allowedServices（${
            snap?.existingAllowedServices.join(', ') || '默认'
          }）未包含 ${VT_API_TARGET_SERVICE}`,
          snap?.existingAllowedServices || []
        )

      if (policySnap.isComplex) {
        pendingPause = {
          reason: 'policy_complex',
          detail: policySnap.complexReason || makeBlockInfo(policySnap).diagnostic,
          opts: { policyBlockInfo: makeBlockInfo(policySnap) }
        }
        return 'paused'
      }

      // 若「管理政策」禁用或当前身份暂缺组织政策管理员权限：尝试使用当前已登录组织管理员身份走官方组织 IAM 临时授权
      if (!policySnap.canEdit) {
        const loggedEmail = currentTask.loggedInEmail
        const isEnterpriseUser = Boolean(
          loggedEmail && !/@(?:gmail|googlemail)\.com$/i.test(loggedEmail)
        )

        if (isEnterpriseUser && loggedEmail) {
          const orgDomain = loggedEmail.split('@')[1]?.toLowerCase() || null
          pushTimeline(
            'handle_policy',
            'info',
            `项目 ${projectId}「管理政策」当前受限，尝试以当前登录账号 ${loggedEmail} 核查组织管理员临时授权…`
          )
          updateTask({
            statusMessage: `正在识别企业组织 ${orgDomain || ''} 并自动临时授予组织政策管理员…`
          })

          const orgId = await discoverOrganizationId(orgDomain)
          if (signal.aborted) return 'paused'

          if (orgId) {
            pushTimeline(
              'handle_policy',
              'info',
              `已识别所属企业组织 ${orgDomain || ''}（ID: ${orgId}），前往组织 IAM 检查授权…`
            )
            const navOrgIam = await guard.navigateLockedTab(VT_OFFICIAL_URLS.orgIam(orgId), signal)
            if (navOrgIam.ok) {
              await abortableSleep(2200, signal)
              const iamReady = guard.assertReadyForAction({ requireOfficialConsole: true })
              if (iamReady.ok) {
                const granted = await grantOrgPolicyAdminOnce(iamReady.wc, loggedEmail)
                if (granted.ok) {
                  tempOrgGrant = { orgId, email: loggedEmail }
                  pushTimeline(
                    'handle_policy',
                    'ok',
                    `已临时授予 ${loggedEmail} 组织政策管理员（roles/orgpolicy.policyAdmin），等待 Google IAM 生效…`
                  )
                  updateTask({
                    statusMessage: `临时组织政策管理员已授予，正在等待生效并自动放行 ${VT_API_TARGET_SERVICE}…`
                  })

                  // 返回项目策略页轮询等待 IAM 生效（最多 ~55 秒，定期刷新页面）
                  const propStart = Date.now()
                  let reloadedCount = 0
                  while (!signal.aborted && Date.now() - propStart < 55_000) {
                    const refreshed = await waitAndInspectPolicy(true, 9500)
                    if (!refreshed || signal.aborted) return 'paused'
                    policySnap = refreshed
                    if (policySnap.alreadyAllowsTarget) {
                      pushTimeline('handle_policy', 'ok', `组织策略已允许 ${VT_API_TARGET_SERVICE}`)
                      resolvedOk = true
                      return 'resolved'
                    }
                    if (policySnap.canEdit) {
                      pushTimeline('handle_policy', 'ok', '临时组织政策管理员权限已生效，立即自动修改项目策略…')
                      break
                    }
                    reloadedCount += 1
                    updateTask({
                      statusMessage: `等待组织政策管理员权限生效中（第 ${reloadedCount} 次刷新）…`
                    })
                    await abortableSleep(4500, signal)
                  }
                } else if (granted.reason === 'permission_denied') {
                  pushTimeline(
                    'handle_policy',
                    'warn',
                    `账号 ${loggedEmail} 无组织级 IAM 授权权（非组织管理员），返回策略页等待授权管理员处理`
                  )
                  await guard.navigateLockedTab(policyUrl, signal)
                } else {
                  pushTimeline(
                    'handle_policy',
                    'warn',
                    `组织 IAM 自动临时授权未完成（${granted.detail || granted.reason}），返回策略页`
                  )
                  await guard.navigateLockedTab(policyUrl, signal)
                }
              }
            }
          } else {
            pushTimeline(
              'handle_policy',
              'warn',
              `未能在控制台识别所属企业组织 ID，返回项目策略页暂停`
            )
            await guard.navigateLockedTab(policyUrl, signal)
          }
        }

        if (!policySnap || (!policySnap.canEdit && !policySnap.alreadyAllowsTarget)) {
          const blockInfo = makeBlockInfo(policySnap)
          pendingPause = {
            reason: 'policy_admin_required',
            detail: `项目 ${projectId} · 策略 ${VT_API_CONSTRAINT_NAME} · 需保留强制执行并在 allowedServices 保留现有项后加入 ${VT_API_TARGET_SERVICE}`,
            opts: { policyBlockInfo: blockInfo },
            returnToPolicyPage: true
          }
          return 'paused'
        }
      }

      // 已具备项目策略编辑权：全自动保留强制执行并保留已有 allowedServices 追加 aiplatform.googleapis.com（免弹窗）
      const existing = policySnap.existingAllowedServices
      const desiredServices = [
        ...new Set([
          ...(existing.length > 0 ? existing : ['generativelanguage.googleapis.com']),
          VT_API_TARGET_SERVICE
        ])
      ]
      const blockInfo = makeBlockInfo(policySnap)

      pushTimeline(
        'handle_policy',
        'info',
        `正在自动更新项目 ${projectId} 组织策略（保持强制执行，allowedServices = ${desiredServices.join(', ')}）…`
      )
      updateTask({
        statusMessage: `正在自动修改项目 ${projectId} 组织策略，追加 ${VT_API_TARGET_SERVICE}…`
      })

      const preWrite = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!preWrite.ok) {
        pendingPause = { reason: preWrite.reason, detail: preWrite.detail }
        return 'paused'
      }

      const applied = await applyOrgPolicyServiceAppendOnce(preWrite.wc, desiredServices)
      if (!applied.ok) {
        if (applied.reason === 'complex') {
          pendingPause = {
            reason: 'policy_complex',
            detail: applied.detail,
            opts: { policyBlockInfo: blockInfo },
            returnToPolicyPage: true
          }
        } else if (applied.reason === 'ambiguous') {
          pendingPause = { reason: 'ambiguous_control', detail: applied.detail, returnToPolicyPage: true }
        } else if (applied.reason === 'disabled') {
          pendingPause = {
            reason: 'policy_admin_required',
            detail: applied.detail,
            opts: { policyBlockInfo: blockInfo },
            returnToPolicyPage: true
          }
        } else {
          pendingPause = { reason: 'dom_changed', detail: applied.detail, returnToPolicyPage: true }
        }
        return 'paused'
      }

      pushTimeline('handle_policy', 'info', `已提交项目 ${projectId} 组织策略变更，等待生效…`)
      const settleStart = Date.now()
      let settledOk = false
      let settlePoll = 0
      while (!signal.aborted && Date.now() - settleStart < 35_000) {
        await abortableSleep(settlePoll === 0 ? 1500 : 2800, signal)
        const postPol = await waitAndInspectPolicy(settlePoll > 0, 9000)
        settlePoll += 1
        if (!postPol || signal.aborted) return 'paused'
        if (postPol.alreadyAllowsTarget) {
          settledOk = true
          break
        }
      }

      if (!settledOk) {
        pendingPause = {
          reason: 'policy_admin_required',
          detail: '策略已提交但控制台尚未同步完成，请稍候点「继续」复检',
          opts: { policyBlockInfo: blockInfo },
          returnToPolicyPage: true
        }
        return 'paused'
      }

      orgPolicyUpdatedAt = Date.now()
      pushTimeline(
        'handle_policy',
        'ok',
        `项目 ${projectId} 组织策略变更已生效（allowedServices 已放行 ${VT_API_TARGET_SERVICE}）`
      )
      resolvedOk = true
      return 'resolved'
    } finally {
      // 无论策略编辑成功或准备暂停，只要前面临时授予过 roles/orgpolicy.policyAdmin 且未被用户强行中止，
      // 立即在 pauseTask 之前自动撤回该临时角色（绝不动其他角色）
      if (tempOrgGrant && !signal.aborted) {
        const { orgId, email } = tempOrgGrant
        tempOrgGrant = null
        try {
          pushTimeline('handle_policy', 'info', `正在自动撤回 ${email} 的临时组织政策管理员权限…`)
          updateTask({ statusMessage: `正在自动撤回临时组织政策管理员权限…` })
          const navRevoke = await guard.navigateLockedTab(VT_OFFICIAL_URLS.orgIam(orgId), signal)
          if (navRevoke.ok) {
            await abortableSleep(2400, signal)
            const revReady = guard.assertReadyForAction({ requireOfficialConsole: true })
            if (revReady.ok) {
              const rev = await revokeOrgPolicyAdminOnce(revReady.wc, email)
              if (rev.ok) {
                pushTimeline(
                  'handle_policy',
                  'ok',
                  rev.detail || `已自动撤回 ${email} 的临时组织政策管理员（roles/orgpolicy.policyAdmin）`
                )
              } else {
                pushTimeline(
                  'handle_policy',
                  'warn',
                  `临时组织政策管理员自动撤回未确认（${rev.detail || rev.reason}），后续可在组织 IAM 手动核查`
                )
              }
            }
          }
          if (!resolvedOk && pendingPause?.returnToPolicyPage && !signal.aborted) {
            await guard.navigateLockedTab(policyUrl, signal)
          }
        } catch {
          pushTimeline(
            'handle_policy',
            'warn',
            `自动撤回临时组织政策管理员时出现异常，建议完成后在组织 IAM 核查 ${email} 的角色`
          )
        }
      }
      if (!resolvedOk && pendingPause) {
        pauseTask(pendingPause.reason, pendingPause.detail, pendingPause.opts)
      }
    }
  }

  /** Step 4：严格区分「组织策略拦截」与「建 Key IAM 权限不足」，并预检跑通入口 /apis/credentials */
  async function runStepHandlePolicy(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId
    const expectedSa = expectedVertexExpressSa(projectId)

    updateTask({
      status: 'handling_policy',
      currentStep: 'handle_policy',
      pauseReason: null,
      policyBlockInfo: null,
      keyCreationIamCheck: null,
      expectedServiceAccount: expectedSa,
      statusMessage: t('vtApi.status.handling_policy')
    })

    let triedOrgAutoResolve = false

    // 4A. 检查目标项目组织策略 iam.managed.disableServiceAccountApiKeyCreation（个人 @gmail.com 账号无组织，跳过此页省去 11 秒等待）
    const isPersonalGmail = Boolean(
      currentTask.loggedInEmail &&
        /@(?:gmail|googlemail)\.com$/i.test(currentTask.loggedInEmail)
    )
    if (isPersonalGmail) {
      pushTimeline(
        'handle_policy',
        'info',
        `个人账号（${currentTask.loggedInEmail}）无企业组织策略限制，跳过组织策略页直接检查凭证入口`
      )
    } else {
      const policyUrl = VT_OFFICIAL_URLS.orgPolicyDisableSaApiKey(projectId)
      const navPolicy = await guard.navigateLockedTab(policyUrl, signal)
      if (!navPolicy.ok) {
        pauseTask(navPolicy.reason, navPolicy.detail)
        return false
      }

      let policySnap = null as Awaited<ReturnType<typeof inspectOrgPolicyPage>> | null
      const pWait = Date.now()
      while (!signal.aborted && Date.now() - pWait < 11_000) {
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
        recordObservedEmail(policySnap.loggedInEmail)
        if (
          policySnap.needMfa ||
          policySnap.needLogin ||
          policySnap.needTos ||
          policySnap.accessDenied ||
          !policySnap.loading
        ) {
          break
        }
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
      if (policySnap.needTos) {
        pauseTask('tos_acceptance_required')
        return false
      }

      if (!policySnap.accessDenied && policySnap.enforcementState !== 'unknown') {
        triedOrgAutoResolve = true
        const outcome = await autoResolveOrgPolicyForProject(projectId, policySnap, signal)
        if (outcome !== 'resolved') return false
      } else {
        pushTimeline(
          'handle_policy',
          'info',
          `当前登录账号（${currentTask.loggedInEmail || '子账号'}）无组织策略页查看权限，转往「API 和服务 → 凭证」实测建 Key 权限与策略状态`
        )
      }
    }

    // 4B. 导航到实测跑通的入口「API 和服务 → 凭证」（/apis/credentials?project=<pid>）核对建 Key 权限并采集基线
    let credSnap = null as Awaited<ReturnType<typeof inspectApisCredentialsPage>> | null
    let credPropWaits = 0
    for (let credPass = 0; credPass < 7; credPass += 1) {
      const navCreds = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
      if (!navCreds.ok) {
        pauseTask(navCreds.reason, navCreds.detail)
        return false
      }

      credSnap = null
      const cWait = Date.now()
      while (!signal.aborted && Date.now() - cWait < 12_000) {
        await abortableSleep(850, signal)
        const ready = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (!ready.ok) {
          pauseTask(ready.reason, ready.detail)
          return false
        }
        credSnap = await inspectApisCredentialsPage(ready.wc)
        recordObservedEmail(credSnap.loggedInEmail)
        if (
          credSnap.needMfa ||
          credSnap.needLogin ||
          credSnap.needTos ||
          credSnap.accessDenied ||
          credSnap.billingRestricted ||
          credSnap.createCredentialsButtonState !== 'not_found'
        ) {
          break
        }
      }

      if (!credSnap || signal.aborted) return false
      if (credSnap.needMfa) {
        pauseTask('mfa_required')
        return false
      }
      if (credSnap.needLogin) {
        pauseTask('login_required')
        return false
      }
      if (credSnap.needTos) {
        pauseTask('tos_acceptance_required')
        return false
      }
      if (credSnap.billingRestricted) {
        pauseTask('billing_restricted')
        return false
      }

      // 区分 1：页面明确报告组织策略不允许使用 API 密钥 → 若尚未走过自动放行先尝试一次；若刚刚放行完则等待 Google 后台传播（最多 5×15s）
      if (credSnap.policyBlocked) {
        if (!isPersonalGmail && !triedOrgAutoResolve && credPass === 0) {
          triedOrgAutoResolve = true
          const outcome = await autoResolveOrgPolicyForProject(projectId, null, signal)
          if (outcome === 'resolved') continue
          return false
        }
        if (isOrgPolicyRecentlyUpdated() && credPropWaits < 5) {
          credPropWaits += 1
          pushTimeline(
            'handle_policy',
            'info',
            `组织策略刚生效，等待凭证页同步最新策略缓存（15 秒后刷新，第 ${credPropWaits}/5 次）…`
          )
          updateTask({
            statusMessage: `等待 Google 组织策略同步到凭证服务（第 ${credPropWaits}/5 次刷新）…`
          })
          await abortableSleep(15_000, signal)
          if (signal.aborted) return false
          continue
        }
        const blockInfo = buildPolicyBlockInfo(
          projectId,
          `凭证页检测到组织策略 ${VT_API_CONSTRAINT_NAME} 限制 API 密钥创建`
        )
        pauseTask(
          'policy_admin_required',
          `项目 ${projectId} · 策略 ${VT_API_CONSTRAINT_NAME} 拦截 API 密钥创建`,
          { policyBlockInfo: blockInfo }
        )
        return false
      }
      break
    }

    if (!credSnap || signal.aborted) return false

    // 区分 2：非组织策略拦截，而是当前账号缺少建 Key 所需的 IAM 权限（典型如子邮箱仅有 Agent Platform User）
    if (
      credSnap.accessDenied ||
      credSnap.createCredentialsButtonState === 'disabled_iam' ||
      credSnap.createCredentialsButtonState === 'disabled_other'
    ) {
      const diag =
        credSnap.createCredentialsHint ||
        '凭证页「创建凭证」按钮不可用或无权访问凭证列表（请补齐 API Keys Admin / Service Usage Viewer / Service Account Viewer 及 vertex-express 绑定权限）'
      const iamCheck = buildKeyCreateIamCheck(projectId, diag)
      pauseTask('key_create_iam_required', diag, { keyCreationIamCheck: iamCheck })
      return false
    }

    if (credSnap.createCredentialsButtonState === 'ambiguous') {
      pauseTask('ambiguous_control', '凭证页匹配到多个「创建凭证」按钮')
      return false
    }
    if (credSnap.createCredentialsButtonState === 'not_found') {
      pauseTask('dom_changed', '未在「API 和服务 → 凭证」页找到「创建凭证」按钮')
      return false
    }

    baselineKeys = credSnap.keys
    const saHint =
      credSnap.visibleServiceAccounts.length > 0
        ? credSnap.visibleServiceAccounts.includes(expectedSa)
          ? `已见目标服务账号 ${expectedSa}`
          : `当前凭证页可见 ${credSnap.visibleServiceAccounts.length} 个服务账号`
        : '将在创建抽屉中核对服务账号列表'

    pushTimeline(
      'handle_policy',
      'ok',
      `凭证页建 Key 入口就绪（已记录 ${baselineKeys.length} 把旧密钥基线；${saHint}）`
    )
    return true
  }

  /** Step 5B：提交后回到 /apis/credentials 凭证列表回读核对名称、绑定账号（vertex-express）与 API 限制（Agent Platform API） */
  async function runReadbackVerification(signal: AbortSignal, reloadFirst = true): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId
    const expectedSa = expectedVertexExpressSa(projectId)

    updateTask({
      status: 'verifying_readback',
      currentStep: 'create_key',
      pauseReason: null,
      statusMessage: t('vtApi.status.verifying_readback')
    })

    if (reloadFirst) {
      const nav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
      if (!nav.ok) {
        pauseTask(nav.reason, nav.detail, { canReverify: true })
        return false
      }
    }

    const baseResourceIds = new Set(
      baselineKeys.map((k) => k.resourceId).filter((id): id is string => Boolean(id))
    )
    const baseFingerprints = new Set(baselineKeys.map(keyFingerprint))
    const pollStart = Date.now()
    let matchedRow: ApiKeyRowMetadata | null = null

    while (!signal.aborted && Date.now() - pollStart < 20_000) {
      await abortableSleep(1200, signal)
      const ready = guard.assertReadyForAction({
        requireOfficialConsole: true,
        expectedProjectId: projectId
      })
      if (!ready.ok) {
        pauseTask(ready.reason, ready.detail, { canReverify: true })
        return false
      }

      const snap = await inspectApisCredentialsPage(ready.wc)
      recordObservedEmail(snap.loggedInEmail)
      if (snap.needMfa) {
        pauseTask('mfa_required', undefined, { canReverify: true })
        return false
      }
      if (snap.needLogin) {
        pauseTask('login_required', undefined, { canReverify: true })
        return false
      }

      const diffRows = snap.keys.filter((row) => {
        if (row.resourceId && baseResourceIds.has(row.resourceId)) return false
        return !baseFingerprints.has(keyFingerprint(row))
      })

      if (diffRows.length > 0) {
        matchedRow =
          (submittedKeyDisplayName
            ? diffRows.find(
                (r) => r.displayName.toLowerCase() === submittedKeyDisplayName!.toLowerCase()
              )
            : null) ?? diffRows[0]
        if (!matchedRow.isSyncing) break
      }

      if (Date.now() - pollStart > 7500 && !matchedRow) {
        const renav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
        if (!renav.ok) {
          pauseTask(renav.reason, renav.detail, { canReverify: true })
          return false
        }
        await abortableSleep(1400, signal)
      }
    }

    if (!matchedRow) {
      // 超时先查列表且确认未新建出密钥 → 禁止自动补点，允许用户手动「重试创建」
      if (pendingCancelAfterWrite) {
        updateTask({
          status: 'cancelled',
          statusMessage: '已停止；经回读凭证列表确认尚未创建出新密钥',
          canResume: false,
          canRetryCreate: false,
          finishedAt: Date.now()
        })
        guard.release()
        return false
      }
      pauseTask('write_unconfirmed_retryable', `已回读项目 ${projectId} 凭证列表，未发现新增密钥`, {
        canRetryCreate: true,
        canReverify: true
      })
      return false
    }

    let boundSa = isValidServiceAccountEmail(matchedRow.serviceAccountEmail)
      ? matchedRow.serviceAccountEmail.trim().toLowerCase()
      : null
    let isVertexRestricted = matchedRow.isVertexRestricted
    let restrictionSummary = matchedRow.restrictionText || (isVertexRestricted ? 'Agent Platform API' : '')
    let displayName = matchedRow.displayName || submittedKeyDisplayName || 'Vertex API Key'
    let resourceId = matchedRow.resourceId
    let detailUrl =
      matchedRow.detailHref && isOfficialGoogleConsoleUrl(matchedRow.detailHref)
        ? matchedRow.detailHref
        : resourceId
          ? VT_OFFICIAL_URLS.credentialsKeyDetail(projectId, resourceId)
          : VT_OFFICIAL_URLS.apisCredentials(projectId)

    // 若凭证列表未完整呈现绑定账号或 API 限制，仅只读打开 Key 详情页复核（绝不点「显示密钥」、绝不读明文）
    if ((!boundSa || !isVertexRestricted) && /\/credentials\/key\/[^/?#]+/i.test(detailUrl)) {
      const navDet = await guard.navigateLockedTab(detailUrl, signal)
      if (navDet.ok) {
        await abortableSleep(1600, signal)
        const readyDet = guard.assertReadyForAction({
          requireOfficialConsole: true,
          expectedProjectId: projectId
        })
        if (readyDet.ok) {
          const detSnap = await inspectApiKeyDetailPage(readyDet.wc, projectId)
          if (detSnap.boundServiceAccount) boundSa = detSnap.boundServiceAccount
          if (detSnap.isVertexRestricted) isVertexRestricted = true
          if (detSnap.restrictionText) restrictionSummary = detSnap.restrictionText
          if (detSnap.displayName) displayName = detSnap.displayName
          if (detSnap.resourceId) resourceId = detSnap.resourceId
          if (detSnap.href && isOfficialGoogleConsoleUrl(detSnap.href)) detailUrl = detSnap.href
        }
      }
    }

    const saMatches = boundSa === expectedSa
    const verifiedInList = Boolean(
      !matchedRow.isSyncing && isVertexRestricted && saMatches
    )
    const verificationStatus: VtApiCredentialRecord['verificationStatus'] = verifiedInList
      ? 'created'
      : 'created_syncing'

    const record = await saveDeliveryRecord({
      sessionId: currentTask.sessionId,
      projectId,
      displayName,
      resourceId,
      maskedId: matchedRow.maskedId,
      boundServiceAccount: boundSa,
      loggedInEmail: currentTask.loggedInEmail,
      verifiedInCredentialsList: verifiedInList,
      restrictionSummary: restrictionSummary || 'Agent Platform API',
      detailUrl,
      createdAt: Date.now(),
      verificationStatus
    })

    if (pendingCancelAfterWrite) {
      pushTimeline(
        'deliver',
        'warn',
        `已按停止指令收口：项目 ${projectId} 凭证列表已确认密钥「${record.displayName}」（绑定：${record.boundServiceAccount || '未知'} · 限制：${record.restrictionSummary}）`
      )
      updateTask({
        status: verificationStatus,
        currentStep: 'deliver',
        pauseReason: null,
        credential: record,
        boundServiceAccount: record.boundServiceAccount ?? null,
        canResume: false,
        canRetryCreate: false,
        canReverify: !verifiedInList,
        statusMessage: `已停止后续动作；项目 ${projectId} 密钥「${record.displayName}」已在凭证列表查到`,
        finishedAt: Date.now()
      })
      guard.release()
      return false
    }

    if (!verifiedInList) {
      const warnParts: string[] = []
      if (!saMatches) warnParts.push(`绑定账号=${boundSa || '未读到'}（预期 ${expectedSa}）`)
      if (!isVertexRestricted) warnParts.push(`API 限制=${restrictionSummary || '未确认'}`)
      if (matchedRow.isSyncing) warnParts.push('控制台同步中')
      pushTimeline(
        'create_key',
        'warn',
        `凭证列表已找到密钥「${record.displayName}」，但部分字段待复核：${warnParts.join('；')}`
      )
    } else {
      pushTimeline(
        'create_key',
        'ok',
        `凭证列表核对通过：项目 ${projectId} · 密钥「${record.displayName}」· 绑定 ${record.boundServiceAccount} · 限制 ${record.restrictionSummary}`
      )
    }

    updateTask({
      credential: record,
      boundServiceAccount: record.boundServiceAccount ?? null,
      canRetryCreate: false,
      canReverify: !verifiedInList,
      statusMessage: verifiedInList
        ? `凭证列表核对通过：${record.displayName}（绑定 ${record.boundServiceAccount} · ${record.restrictionSummary}）`
        : `密钥「${record.displayName}」已创建，部分字段仍在同步，可点「重新核验」`
    })
    return true
  }

  /** Step 5A：走「API 和服务 → 凭证 → 创建凭据 → API 密钥」，选 Agent Platform API 并绑定 vertex-express，单次提交后回读凭证列表 */
  async function runStepCreateAndReadback(
    signal: AbortSignal,
    policyPropRetry = 0
  ): Promise<boolean> {
    if (!currentTask?.projectId) return false
    const projectId = currentTask.projectId
    const expectedSa = expectedVertexExpressSa(projectId)

    updateTask({
      status: 'creating_key',
      currentStep: 'create_key',
      pauseReason: null,
      policyBlockInfo: null,
      keyCreationIamCheck: null,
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

    // 写入前确认停留在官方 /apis/credentials?project=<pid> 并刷新最新基线
    if (!ready.wc.getURL().includes('/apis/credentials')) {
      const nav = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
      if (!nav.ok) {
        pauseTask(nav.reason, nav.detail)
        return false
      }
      await abortableSleep(1400, signal)
    }

    const preSnapCheck = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!preSnapCheck.ok) {
      pauseTask(preSnapCheck.reason, preSnapCheck.detail)
      return false
    }

    const preSnap = await inspectApisCredentialsPage(preSnapCheck.wc)
    recordObservedEmail(preSnap.loggedInEmail)
    if (preSnap.needMfa) {
      pauseTask('mfa_required')
      return false
    }
    if (preSnap.needLogin) {
      pauseTask('login_required')
      return false
    }
    if (preSnap.needTos) {
      pauseTask('tos_acceptance_required')
      return false
    }
    if (preSnap.policyBlocked) {
      if (isOrgPolicyRecentlyUpdated() && policyPropRetry < 5) {
        const nextAttempt = policyPropRetry + 1
        pushTimeline(
          'create_key',
          'info',
          `组织策略刚生效，凭证页仍在同步最新缓存，15 秒后自动复试（第 ${nextAttempt}/5 次）…`
        )
        updateTask({
          statusMessage: `等待 Google 组织策略同步到凭证服务（第 ${nextAttempt}/5 次自动复试）…`
        })
        await abortableSleep(15_000, signal)
        if (signal.aborted) return false
        await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
        return runStepCreateAndReadback(signal, nextAttempt)
      }
      const blockInfo = buildPolicyBlockInfo(
        projectId,
        `凭证页检测到组织策略 ${VT_API_CONSTRAINT_NAME} 限制 API 密钥创建`
      )
      pauseTask('policy_admin_required', blockInfo.diagnostic, { policyBlockInfo: blockInfo })
      return false
    }
    if (preSnap.createCredentialsButtonState !== 'enabled') {
      if (preSnap.createCredentialsButtonState === 'disabled_iam' || preSnap.createCredentialsButtonState === 'disabled_other') {
        const diag = preSnap.createCredentialsHint || '凭证页「创建凭证」按钮不可用'
        pauseTask('key_create_iam_required', diag, {
          keyCreationIamCheck: buildKeyCreateIamCheck(projectId, diag)
        })
        return false
      }
      pauseTask(
        preSnap.createCredentialsButtonState === 'ambiguous' ? 'ambiguous_control' : 'dom_changed',
        '写入前复核发现凭证页「创建凭证」按钮不可用'
      )
      return false
    }
    baselineKeys = preSnap.keys

    // 5A-优先入口：先尝试在「Gemini 平台 → API 密钥」直接点击「+ 创建 API 密钥」（自带 vertex-express 与 Agent Platform API 绑定）
    if (policyPropRetry === 0) {
      pushTimeline(
        'create_key',
        'info',
        '优先前往「Gemini 平台 → API 密钥」检查并一键创建 Vertex API 密钥…'
      )
      const navGemPrimary = await guard.navigateLockedTab(
        VT_OFFICIAL_URLS.geminiApiKeys(projectId),
        signal
      )
      if (navGemPrimary.ok) {
        let gemPrimarySnap = null as Awaited<ReturnType<typeof inspectGeminiApiKeysPage>> | null
        const maxPrimaryRounds = isOrgPolicyRecentlyUpdated() ? 4 : 1
        for (let r = 0; r < maxPrimaryRounds && !signal.aborted; r += 1) {
          if (r > 0) {
            pushTimeline(
              'create_key',
              'info',
              `组织策略刚放行，等待「Gemini 平台 → 创建 API 密钥」按钮解锁（15 秒后刷新，第 ${r}/${maxPrimaryRounds - 1} 次）…`
            )
            updateTask({
              statusMessage: `等待 Google 组织策略同步解锁「创建 API 密钥」（第 ${r}/${maxPrimaryRounds - 1} 次刷新）…`
            })
            await abortableSleep(15_000, signal)
            if (signal.aborted) return false
            const reNav = await guard.navigateLockedTab(
              VT_OFFICIAL_URLS.geminiApiKeys(projectId),
              signal
            )
            if (!reNav.ok) break
          }
          const gStart = Date.now()
          while (!signal.aborted && Date.now() - gStart < 10_000) {
            await abortableSleep(800, signal)
            const gReady = guard.assertReadyForAction({
              requireOfficialConsole: true,
              expectedProjectId: projectId
            })
            if (!gReady.ok) {
              pauseTask(gReady.reason, gReady.detail)
              return false
            }
            gemPrimarySnap = await inspectGeminiApiKeysPage(gReady.wc)
            recordObservedEmail(gemPrimarySnap.loggedInEmail)
            if (
              gemPrimarySnap.needMfa ||
              gemPrimarySnap.needLogin ||
              gemPrimarySnap.needTos ||
              gemPrimarySnap.accessDenied ||
              gemPrimarySnap.billingRestricted ||
              gemPrimarySnap.createButtonState !== 'not_found'
            ) {
              break
            }
          }
          if (gemPrimarySnap && gemPrimarySnap.createButtonState === 'enabled') break
          if (
            !gemPrimarySnap ||
            gemPrimarySnap.needMfa ||
            gemPrimarySnap.needLogin ||
            gemPrimarySnap.needTos ||
            gemPrimarySnap.accessDenied ||
            gemPrimarySnap.billingRestricted
          ) {
            break
          }
        }

        if (signal.aborted) return false
        if (gemPrimarySnap?.needMfa) {
          pauseTask('mfa_required')
          return false
        }
        if (gemPrimarySnap?.needLogin) {
          pauseTask('login_required')
          return false
        }
        if (gemPrimarySnap?.needTos) {
          pauseTask('tos_acceptance_required')
          return false
        }
        if (gemPrimarySnap?.billingRestricted) {
          pauseTask('billing_restricted')
          return false
        }

        if (gemPrimarySnap && gemPrimarySnap.createButtonState === 'enabled') {
          const clickReady = guard.assertReadyForAction({
            requireOfficialConsole: true,
            expectedProjectId: projectId
          })
          if (!clickReady.ok) {
            pauseTask(clickReady.reason, clickReady.detail)
            return false
          }
          submittedKeyDisplayName = null
          updateTask({ writeCommitted: true })
          const gemClick = await clickCreateApiKeyOnce(clickReady.wc)
          if (gemClick.ok) {
            pushTimeline(
              'create_key',
              'ok',
              '已在「Gemini 平台 → API 密钥」一键提交创建，正在前往凭证列表核对并跳转复制页…'
            )
            await abortableSleep(2500, signal)
            return runReadbackVerification(signal, true)
          }
          updateTask({ writeCommitted: false })
        }

        pushTimeline(
          'create_key',
          'info',
          `Gemini 平台「创建 API 密钥」当前不可用（${gemPrimarySnap?.createButtonState || '未知'}），自动切换至「API 和服务 → 凭证」兜底创建…`
        )
      }

      // 切回 /apis/credentials 走兜底创建
      const navBack = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
      if (!navBack.ok) {
        pauseTask(navBack.reason, navBack.detail)
        return false
      }
      await abortableSleep(1400, signal)
    }

    const credWriteCheck = guard.assertReadyForAction({
      requireOfficialConsole: true,
      expectedProjectId: projectId
    })
    if (!credWriteCheck.ok) {
      pauseTask(credWriteCheck.reason, credWriteCheck.detail)
      return false
    }

    const displayName = buildKeyDisplayName(currentTask.loggedInEmail)
    submittedKeyDisplayName = displayName

    pushTimeline(
      'create_key',
      'info',
      `正在凭证页创建「${displayName}」（限制：Agent Platform API · 绑定：${expectedSa}）…`
    )

    const created = await createVertexApiKeyViaCredentialsOnce(credWriteCheck.wc, {
      projectId,
      targetServiceAccount: expectedSa,
      displayName
    })

    if (created.writeSubmitted) {
      updateTask({ writeCommitted: true })
    }

    if (!created.ok) {
      // 若提交点击已发出但控制台明确报错拦截：先核对凭证列表确认未产生脏 Key，再释放 writeCommitted 允许补权后继续
      if (created.writeSubmitted) {
        const navVerify = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
        if (navVerify.ok) {
          await abortableSleep(1200, signal)
          const chk = guard.assertReadyForAction({
            requireOfficialConsole: true,
            expectedProjectId: projectId
          })
          if (chk.ok) {
            const afterErr = await inspectApisCredentialsPage(chk.wc)
            const baseIds = new Set(baselineKeys.map((k) => k.resourceId).filter(Boolean))
            const unexpectedlyCreated = afterErr.keys.some(
              (k) => (k.resourceId && !baseIds.has(k.resourceId)) || k.displayName === displayName
            )
            if (!unexpectedlyCreated) {
              updateTask({ writeCommitted: false })
            }
          }
        }
      }

      if (created.outcome === 'policy_blocked') {
        if (isOrgPolicyRecentlyUpdated() && !currentTask.writeCommitted && policyPropRetry < 5) {
          const nextAttempt = policyPropRetry + 1
          pushTimeline(
            'create_key',
            'info',
            `组织策略刚生效，Google API 密钥服务仍在后台同步缓存，15 秒后自动复试（第 ${nextAttempt}/5 次）…`
          )
          updateTask({
            statusMessage: `等待 Google 组织策略同步到 API 密钥服务（第 ${nextAttempt}/5 次自动复试）…`
          })
          await abortableSleep(15_000, signal)
          if (signal.aborted) return false
          await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
          return runStepCreateAndReadback(signal, nextAttempt)
        }
        const blockInfo = buildPolicyBlockInfo(projectId, created.detail)
        pauseTask(
          'policy_admin_required',
          `项目 ${projectId} · 策略 ${VT_API_CONSTRAINT_NAME} · ${created.detail}`,
          { policyBlockInfo: blockInfo }
        )
        return false
      }
      if (
        created.outcome === 'iam_missing_api_keys_admin' ||
        created.outcome === 'iam_missing_service_usage_viewer' ||
        created.outcome === 'iam_missing_sa_viewer' ||
        created.outcome === 'iam_missing_sa_binding' ||
        created.outcome === 'iam_missing_generic'
      ) {
        const roleHintMap: Record<string, string> = {
          iam_missing_api_keys_admin: '缺少项目级 API Keys Admin (roles/serviceusage.apiKeysAdmin)',
          iam_missing_service_usage_viewer:
            '缺少项目级 Service Usage Viewer (roles/serviceusage.serviceUsageViewer)',
          iam_missing_sa_viewer:
            '缺少项目级 Service Account Viewer (roles/iam.serviceAccountViewer)',
          iam_missing_sa_binding: `缺少目标服务账号 ${expectedSa} 上的 Service Account API Key Binding Admin (roles/iam.serviceAccountApiKeyBindingAdmin)`,
          iam_missing_generic: '缺少建 Key 所需的项目级或服务账号绑定 IAM 权限'
        }
        const diag = `${roleHintMap[created.outcome]}（${created.detail}）`
        const iamCheck = buildKeyCreateIamCheck(projectId, diag)
        pauseTask('key_create_iam_required', diag, { keyCreationIamCheck: iamCheck })
        return false
      }
      if (created.outcome === 'vertex_express_sa_missing') {
        // Fallback A：新建项目尚未初始化 vertex-express 时，先尝试「Gemini 平台 → API 密钥」一键自动初始化并创建
        pushTimeline(
          'create_key',
          'info',
          `项目尚未初始化 ${expectedSa}，先尝试通过「Gemini 平台 → API 密钥」自动初始化并创建…`
        )
        const navGem = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
        let gemPolicyBlocked = false
        if (navGem.ok) {
          let gemSnap = null as Awaited<ReturnType<typeof inspectGeminiApiKeysPage>> | null
          const maxGemRounds = isOrgPolicyRecentlyUpdated() ? 4 : 1
          for (let gemRound = 0; gemRound < maxGemRounds && !signal.aborted; gemRound += 1) {
            if (gemRound > 0) {
              pushTimeline(
                'create_key',
                'info',
                `组织策略刚放行，等待 Gemini 平台按钮解锁中（15 秒后刷新，第 ${gemRound}/${maxGemRounds - 1} 次）…`
              )
              updateTask({
                statusMessage: `等待 Google 组织策略同步解锁「创建 API 密钥」（第 ${gemRound}/${maxGemRounds - 1} 次刷新）…`
              })
              await abortableSleep(15_000, signal)
              if (signal.aborted) return false
              const reNavGem = await guard.navigateLockedTab(VT_OFFICIAL_URLS.geminiApiKeys(projectId), signal)
              if (!reNavGem.ok) break
            }
            const gStart = Date.now()
            while (!signal.aborted && Date.now() - gStart < 10_000) {
              await abortableSleep(850, signal)
              const gReady = guard.assertReadyForAction({
                requireOfficialConsole: true,
                expectedProjectId: projectId
              })
              if (!gReady.ok) {
                pauseTask(gReady.reason, gReady.detail)
                return false
              }
              gemSnap = await inspectGeminiApiKeysPage(gReady.wc)
              if (
                gemSnap.needMfa ||
                gemSnap.needLogin ||
                gemSnap.accessDenied ||
                gemSnap.billingRestricted ||
                gemSnap.createButtonState !== 'not_found'
              ) {
                break
              }
            }
            if (gemSnap && gemSnap.createButtonState === 'enabled') break
            if (!gemSnap || gemSnap.needMfa || gemSnap.needLogin || gemSnap.accessDenied || gemSnap.billingRestricted) {
              break
            }
          }
          if (gemSnap && gemSnap.createButtonState === 'enabled') {
            const clickReady = guard.assertReadyForAction({
              requireOfficialConsole: true,
              expectedProjectId: projectId
            })
            if (!clickReady.ok) {
              pauseTask(clickReady.reason, clickReady.detail)
              return false
            }
            submittedKeyDisplayName = null
            updateTask({ writeCommitted: true })
            const gemClick = await clickCreateApiKeyOnce(clickReady.wc)
            if (gemClick.ok) {
              pushTimeline(
                'create_key',
                'info',
                '已在 Gemini 平台提交创建 API 密钥（自动初始化 vertex-express），正在回到凭证列表核对…'
              )
              await abortableSleep(2200, signal)
              return runReadbackVerification(signal, true)
            }
            updateTask({ writeCommitted: false })
          } else if (gemSnap?.policyBlocked) {
            gemPolicyBlocked = true
          }
        }

        // Fallback B：若 Gemini 平台按钮仍不可用（包括旧页面灰态或缓存提示），直接前往 IAM 服务账号页自动创建 vertex-express（授 roles/aiplatform.user），
        // 再回到已跑通的「API 和服务 → 凭证」绑定 vertex-express 完成全自动建 Key！
        let fallbackFailDetail: string | null = null
        if (!signal.aborted) {
          pushTimeline(
            'create_key',
            'info',
            `Gemini 平台入口未就绪，自动前往「IAM → 创建服务账号」初始化 ${expectedSa}（授予 Vertex AI User）…`
          )
          updateTask({ statusMessage: `正在自动创建服务账号 ${expectedSa} 并授予调用权限…` })
          const navSaCreate = await guard.navigateLockedTab(
            VT_OFFICIAL_URLS.serviceAccountCreate(projectId),
            signal
          )
          if (navSaCreate.ok) {
            await abortableSleep(2400, signal)
            const saStep1Ready = guard.assertReadyForAction({
              requireOfficialConsole: true,
              expectedProjectId: projectId
            })
            if (saStep1Ready.ok) {
              const step1Res = await fillAndCreateServiceAccountStep1(saStep1Ready.wc, {
                accountId: 'vertex-express',
                displayName: 'Vertex Express'
              })
              if (step1Res.ok) {
                await abortableSleep(2600, signal)
                const saStep2Ready = guard.assertReadyForAction({
                  requireOfficialConsole: true,
                  expectedProjectId: projectId
                })
                if (saStep2Ready.ok) {
                  const roleRes = await grantVertexRoleAndFinishSaCreate(saStep2Ready.wc)
                  pushTimeline(
                    'create_key',
                    roleRes.ok ? 'ok' : 'warn',
                    roleRes.ok
                      ? `已自动创建 ${expectedSa} 并授予 roles/aiplatform.user，返回凭证页继续创建 API 密钥…`
                      : `已创建 ${expectedSa}（角色授出提示：${roleRes.detail || roleRes.reason}），继续返回凭证页创建 API 密钥…`
                  )
                }
                await abortableSleep(2800, signal)

                const navBackCreds = await guard.navigateLockedTab(
                  VT_OFFICIAL_URLS.apisCredentials(projectId),
                  signal
                )
                if (navBackCreds.ok) {
                  await abortableSleep(1800, signal)
                  const retryReady = guard.assertReadyForAction({
                    requireOfficialConsole: true,
                    expectedProjectId: projectId
                  })
                  if (retryReady.ok) {
                    const retryCreated = await createVertexApiKeyViaCredentialsOnce(retryReady.wc, {
                      projectId,
                      targetServiceAccount: expectedSa,
                      displayName
                    })
                    if (retryCreated.writeSubmitted) {
                      updateTask({ writeCommitted: true })
                    }
                    if (retryCreated.ok) {
                      pushTimeline(
                        'create_key',
                        'info',
                        `${retryCreated.detail}，正在回到凭证列表核对名称、绑定账号与 API 限制…`
                      )
                      return runReadbackVerification(signal, true)
                    }
                    if (retryCreated.outcome === 'policy_blocked') {
                      if (retryCreated.writeSubmitted) {
                        const navV2 = await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
                        if (navV2.ok) {
                          await abortableSleep(1200, signal)
                          const chk2 = guard.assertReadyForAction({
                            requireOfficialConsole: true,
                            expectedProjectId: projectId
                          })
                          if (chk2.ok) {
                            const after2 = await inspectApisCredentialsPage(chk2.wc)
                            const baseIds2 = new Set(baselineKeys.map((k) => k.resourceId).filter(Boolean))
                            const created2 = after2.keys.some(
                              (k) => (k.resourceId && !baseIds2.has(k.resourceId)) || k.displayName === displayName
                            )
                            if (!created2) updateTask({ writeCommitted: false })
                          }
                        }
                      }
                      if (isOrgPolicyRecentlyUpdated() && !currentTask.writeCommitted && policyPropRetry < 5) {
                        const nextAttempt = policyPropRetry + 1
                        pushTimeline(
                          'create_key',
                          'info',
                          `已创建 ${expectedSa}，等待组织策略同步到 API 密钥服务（15 秒后自动复试，第 ${nextAttempt}/5 次）…`
                        )
                        updateTask({
                          statusMessage: `等待 Google 组织策略同步到 API 密钥服务（第 ${nextAttempt}/5 次自动复试）…`
                        })
                        await abortableSleep(15_000, signal)
                        if (signal.aborted) return false
                        await guard.navigateLockedTab(VT_OFFICIAL_URLS.apisCredentials(projectId), signal)
                        return runStepCreateAndReadback(signal, nextAttempt)
                      }
                      const blockInfo = buildPolicyBlockInfo(projectId, retryCreated.detail)
                      pauseTask('policy_admin_required', blockInfo.diagnostic, { policyBlockInfo: blockInfo })
                      return false
                    }
                    fallbackFailDetail = retryCreated.detail || null
                  }
                }
              } else {
                fallbackFailDetail = step1Res.detail || null
              }
            }
          }
        }

        if (gemPolicyBlocked && !fallbackFailDetail) {
          const blockInfo = buildPolicyBlockInfo(
            projectId,
            `Gemini 平台页面提示组织策略 ${VT_API_CONSTRAINT_NAME} 拦截 API 密钥创建`
          )
          pauseTask('policy_admin_required', blockInfo.diagnostic, { policyBlockInfo: blockInfo })
          return false
        }
        pauseTask('vertex_express_sa_missing', fallbackFailDetail || created.detail)
        return false
      }
      if (created.outcome === 'api_not_enabled') {
        pauseTask('project_access_denied', created.detail)
        return false
      }
      if (created.outcome === 'ambiguous') {
        pauseTask('ambiguous_control', created.detail)
        return false
      }
      pauseTask('dom_changed', created.detail)
      return false
    }

    pushTimeline('create_key', 'info', `${created.detail}，正在回到凭证列表核对名称、绑定账号与 API 限制…`)
    return runReadbackVerification(signal, true)
  }

  /** Step 6（交付）：在右侧打开该新密钥的 Google 原生详情页（密钥值严格留在 Google 控制台，由用户用官方按钮复制） */
  async function runStepDeliver(signal: AbortSignal): Promise<boolean> {
    if (!currentTask?.projectId || !currentTask.credential) return false
    const projectId = currentTask.projectId
    const record = currentTask.credential

    // 打开 Google 原生密钥详情页（绝不点击「显示密钥」偷读明文；用户直接用 Google 官方按钮查看/复制）
    await guard.navigateLockedTab(record.detailUrl, signal)

    const isVerified = record.verificationStatus === 'created' && record.verifiedInCredentialsList !== false
    const finalStatus: VtApiTaskStatus = isVerified ? 'created' : 'created_syncing'

    pushTimeline(
      'deliver',
      isVerified ? 'ok' : 'warn',
      isVerified
        ? `交付完成：项目 ${projectId} · 密钥「${record.displayName}」· 绑定 ${record.boundServiceAccount || expectedVertexExpressSa(projectId)} · 限制 ${record.restrictionSummary}（密钥值留在 Google 控制台）`
        : `项目 ${projectId} 密钥「${record.displayName}」已创建（部分字段同步中，密钥值留在 Google 控制台）`
    )

    updateTask({
      status: finalStatus,
      currentStep: 'deliver',
      pauseReason: null,
      policyBlockInfo: null,
      keyCreationIamCheck: null,
      credential: record,
      canResume: false,
      canRetryCreate: false,
      canReverify: !isVerified,
      statusMessage: isVerified
        ? `已创建并通过凭证列表核对！项目 ${projectId} 密钥「${record.displayName}」（绑定 ${record.boundServiceAccount || expectedVertexExpressSa(projectId)} · ${record.restrictionSummary}），请在右侧 Google 控制台点击「显示密钥」复制`
        : `项目 ${projectId} 密钥「${record.displayName}」已创建，部分字段仍在同步，可点「重新核验」`,
      finishedAt: Date.now()
    })
    return true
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
        'deliver'
      ]
      const normalizedStart: VtApiStepId =
        startFromStep === 'check_sa_permission' || startFromStep === 'verify_call'
          ? 'deliver'
          : startFromStep
      const startIdx = Math.max(0, order.indexOf(normalizedStart))
      for (let i = startIdx; i < order.length; i += 1) {
        if (signal.aborted || !currentTask) return
        const step = order[i]
        let ok = false
        if (step === 'select_project') ok = await runStepSelectProject(signal)
        else if (step === 'check_readiness') ok = await runStepCheckReadiness(signal)
        else if (step === 'handle_policy') ok = await runStepHandlePolicy(signal)
        else if (step === 'create_key') {
          // 防重红线：若新密钥已在凭证列表核对落盘（credential 非空），绝不再次创建
          if (currentTask.credential) {
            ok = true
          } else if (opts?.readbackOnlyForCreateStep) {
            ok = await runReadbackVerification(signal, true)
          } else {
            ok = await runStepCreateAndReadback(signal)
          }
        } else if (step === 'deliver') ok = await runStepDeliver(signal)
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

    // 单飞约束：已有活跃或暂停任务时，不重复新建，返回同一任务并聚焦锁定标签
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

    baselineKeys = []
    submittedKeyDisplayName = null
    orgPolicyUpdatedAt = null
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
      loggedInEmail: null,
      billingAccountId: null,
      expectedServiceAccount: null,
      boundServiceAccount: null,
      policyBlockInfo: null,
      keyCreationIamCheck: null,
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

    pushTimeline(
      'lock_session',
      'ok',
      `已锁定会话「${locked.accountName}」及专用任务标签 ${locked.binding.tabId}`
    )
    updateTask({
      accountName: locked.accountName,
      lockedTabId: locked.binding.tabId,
      lockedWindowId: locked.binding.windowId
    })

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
      ? currentTask.currentStep === 'deliver'
        ? (currentTask.credential?.detailUrl ?? VT_OFFICIAL_URLS.apisCredentials(currentTask.projectId))
        : currentTask.currentStep === 'handle_policy' || currentTask.currentStep === 'create_key'
          ? VT_OFFICIAL_URLS.apisCredentials(currentTask.projectId)
          : currentTask.currentStep === 'check_readiness'
            ? VT_OFFICIAL_URLS.vertexApiLibrary(currentTask.projectId)
            : VT_OFFICIAL_URLS.apisCredentials(currentTask.projectId)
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

    // 若新密钥已经创建并落盘，绝不重复创建，直接交付
    if (currentTask.credential) {
      void executePipeline('deliver')
      return { ok: true, state: cloneState(currentTask) }
    }

    // 若已提交过创建写入但尚未拿到凭证记录，恢复时先回读凭证列表防重
    if (currentTask.writeCommitted && currentTask.currentStep === 'create_key') {
      void executePipeline('create_key', { readbackOnlyForCreateStep: true })
      return { ok: true, state: cloneState(currentTask) }
    }

    // 若因组织策略拦截或建 Key IAM 缺权暂停，恢复时从 handle_policy 重新核验最新策略与权限
    if (
      prevPauseReason === 'policy_admin_required' ||
      prevPauseReason === 'policy_complex' ||
      prevPauseReason === 'key_create_iam_required' ||
      prevPauseReason === 'vertex_express_sa_missing'
    ) {
      void executePipeline('handle_policy')
      return { ok: true, state: cloneState(currentTask) }
    }

    const nextStep: VtApiStepId =
      currentTask.currentStep === 'lock_session' ? 'select_project' : currentTask.currentStep
    void executePipeline(nextStep)
    return { ok: true, state: cloneState(currentTask) }
  }

  async function retryCreate(taskId: string): Promise<VtApiActionResult> {
    if (!currentTask || currentTask.taskId !== taskId) {
      return { ok: false, error: '当前没有匹配的任务' }
    }
    if (!currentTask.canRetryCreate || !currentTask.projectId || currentTask.credential) {
      return { ok: false, error: '仅在回读凭证列表确认未建出新密钥后才允许人工重试创建' }
    }
    const relocked = await guard.relockForResume(
      currentTask.sessionId,
      VT_OFFICIAL_URLS.apisCredentials(currentTask.projectId),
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
    pushTimeline('create_key', 'info', '用户确认凭证列表无新密钥后发起人工重试创建…')
    void executePipeline('create_key')
    return { ok: true, state: cloneState(currentTask) }
  }

  async function reverifyTask(taskId: string): Promise<VtApiActionResult> {
    if (!currentTask || currentTask.taskId !== taskId || !currentTask.projectId) {
      return { ok: false, error: '当前没有可核验的任务' }
    }
    const relocked = await guard.relockForResume(
      currentTask.sessionId,
      VT_OFFICIAL_URLS.apisCredentials(currentTask.projectId),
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
      canReverify: false,
      credential: null
    })
    pushTimeline('create_key', 'info', '正在只读回读凭证列表重新核对名称、绑定账号与 API 限制…')
    void executePipeline('create_key', { readbackOnlyForCreateStep: true })
    return { ok: true, state: cloneState(currentTask) }
  }

  async function cancelTask(taskId: string): Promise<VtApiActionResult> {
    if (!currentTask || currentTask.taskId !== taskId) {
      return { ok: true, state: cloneState(currentTask) }
    }
    if (
      currentTask.writeCommitted &&
      (currentTask.status === 'creating_key' || currentTask.status === 'verifying_readback')
    ) {
      pendingCancelAfterWrite = true
      pushTimeline(currentTask.currentStep, 'warn', '已收到停止指令：创建提交已发出，将按凭证列表回读结果如实回报')
      updateTask({ statusMessage: '已停止后续动作，正在回读凭证列表确认创建结果…' })
      return { ok: true, state: cloneState(currentTask) }
    }

    if (runAbort && !runAbort.signal.aborted) {
      runAbort.abort()
    }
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
    ipcMain.handle(VT_API_CHANNELS.removeRecord, async (event, sessionId: unknown): Promise<VtApiActionResult> => {
      assertMainWindowSender(event.sender, deps.getMainWindow)
      if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
        return { ok: false, error: '目标会话 ID 格式非法' }
      }
      const changed = await deps.storage.mutate((draft) => {
        if (!draft.vtApiRecords[sessionId]) return false
        delete draft.vtApiRecords[sessionId]
        return true
      })
      if (changed) broadcastRecords()
      return { ok: true }
    })
  }

  function dispose(): void {
    if (runAbort && !runAbort.signal.aborted) {
      runAbort.abort()
    }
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
