// Vertex API Key 自动化：Google Cloud 官方控制台固定语义 DOM 探测与交互原语
// 严格约束：
// 1. 仅内置固定步骤探针，绝不接收任意脚本/选择器/URL；
// 2. 零 innerHTML / 零 eval，100% 兼容 Google Trusted Types CSP；
// 3. 按控件语义（role/aria-label/button/a）与受支持语言（zh-CN/zh-TW/en）匹配，命中 0 个或多个歧义控件即停手；
// 4. 严禁读取或回传任何完整 API Key 明文（AIza...）。

import type { WebContents } from 'electron'
import type { VtApiProjectOption } from '../../../shared/modules'
import {
  VT_API_CONSTRAINT_NAME,
  VT_API_RECOMMENDED_SA_ROLE,
  VT_API_TARGET_SERVICE
} from '../../../shared/modules'
import { hasServiceUsageConsumerRole, hasVertexPredictRole } from './call-test'
import {
  extractProjectIdFromUrl,
  isValidOrganizationId,
  isValidProjectId,
  isValidServiceAccountEmail,
  isValidUserEmail,
  maskApiKeyValue,
  redactSensitiveText
} from './redaction'

/**
 * 注入到各控制台只读探测脚本内的共享辅助函数（纯字符串、零 innerHTML、零 eval）：
 * 1. 读取右上角当前登录 Google 邮箱与企业域名（优先 window.pantheon_account_chooser_data，兜底顶栏按钮属性）；
 * 2. 精准识别登录过期、身份重新验证/2FA（含子邮箱首次重验）、以及 Google Cloud 服务条款接受页。
 */
const CONSOLE_IDENTITY_AND_AUTH_JS = `
  const readLoggedInIdentity = () => {
    const emailRe = /[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9.-]+\\.[a-z]{2,24}/i;
    const isUserEmail = (s) => {
      if (!s) return false;
      const c = s.trim().toLowerCase();
      return emailRe.test(c) && !c.endsWith('.gserviceaccount.com');
    };
    let loggedInEmail = null;
    let loggedInOrgDomain = null;
    try {
      const rawChooser = window.pantheon_account_chooser_data;
      if (typeof rawChooser === 'string' && rawChooser.trim().startsWith('[')) {
        const parsed = JSON.parse(rawChooser);
        const acct = Array.isArray(parsed) ? parsed[1] : null;
        if (Array.isArray(acct)) {
          for (const candidate of [acct[4], acct[10], ...acct]) {
            if (typeof candidate === 'string' && isUserEmail(candidate)) {
              loggedInEmail = candidate.trim().toLowerCase();
              break;
            }
          }
          for (const item of acct) {
            if (Array.isArray(item) && item[0] === 'p6n.gas' && typeof item[1] === 'string' && item[1].includes('.')) {
              loggedInOrgDomain = item[1].trim().toLowerCase();
              break;
            }
          }
        }
      }
    } catch {}
    if (!loggedInEmail) {
      const topEls = [...document.querySelectorAll('header a, header button, [role="banner"] a, [role="banner"] button, a[aria-label*="Google"], button[aria-label*="Google"], [aria-label*="@"], [title*="@"], img[alt*="@"]')];
      for (const el of topEls) {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { top: 0, width: 0 };
        if (r.top > 110) continue;
        const blob = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('title') || '',
          el.getAttribute('alt') || '',
          el.textContent || ''
        ].join(' ');
        const hits = blob.match(/[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9.-]+\\.[a-z]{2,24}/gi) || [];
        const hit = hits.find((h) => isUserEmail(h));
        if (hit) {
          loggedInEmail = hit.trim().toLowerCase();
          break;
        }
      }
    }
    return { loggedInEmail, loggedInOrgDomain };
  };

  const detectConsoleAuthState = (href, bodyText) => {
    const lowerHref = (href || '').toLowerCase();
    const lowerBody = (bodyText || '').toLowerCase();
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const needMfa =
      lowerHref.includes('accounts.google.com/v3/signin/challenge') ||
      lowerHref.includes('/signin/challenge/') ||
      lowerHref.includes('confirmidentifier') ||
      lowerHref.includes('reauth') ||
      lowerHref.includes('rapt=') ||
      /2-step verification|两步验证|兩步驟驗證|verify it'?s you|验证您的身份|驗證您的身分|重新验证|重新驗證|confirm it'?s you|确认是您本人|confirm your identity|re-enter your password|再次输入您的密码/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') ||
        lowerHref.includes('/servicelogin') ||
        (lowerBody.includes('sign in') && lowerBody.includes('google account') && !lowerHref.includes('console.cloud.google.com')));

    let needTos = false;
    if (!needLogin && !needMfa && lowerHref.includes('console.cloud.google.com')) {
      const hasTosHeading =
        /terms of service|服务条款|服務條款|welcome to google cloud|欢迎使用\\s*google\\s*cloud|歡迎使用\\s*google\\s*cloud/.test(lowerBody);
      if (hasTosHeading) {
        const agreeBtn = [...document.querySelectorAll('button, [role="button"]')].filter(isVis).find((el) => {
          const txt = ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
          return /^(?:同意并继续|同意並繼續|接受并继续|同意条款|agree\\s+and\\s+continue|accept\\s+and\\s+continue|accept\\s+terms)$/i.test(txt);
        });
        const tosCheckbox = [...document.querySelectorAll('mat-checkbox, input[type="checkbox"], [role="checkbox"]')].filter(isVis).find((el) => {
          const container = el.closest('mat-checkbox, label, .mdc-form-field, [role="dialog"], mat-dialog-container, form, div') || el;
          return /terms of service|服务条款|服務條款|google cloud.*条款|google cloud.*terms/i.test((container.innerText || container.textContent || ''));
        });
        if (agreeBtn || tosCheckbox) {
          needTos = true;
        }
      }
    }
    return { needLogin, needMfa, needTos };
  };
`

export interface ProjectHealthHint {
  status: 'active' | 'violated' | 'pending_delete'
  reason?: string
}

export interface ProjectDiscoverySnapshot {
  href: string
  loggedInEmail: string | null
  loggedInOrgDomain: string | null
  needLogin: boolean
  needMfa: boolean
  needTos: boolean
  accessDenied: boolean
  currentProjectId: string | null
  projects: VtApiProjectOption[]
  projectHealthHints: Record<string, ProjectHealthHint>
  tableRowCount?: number
  chargedProjectIds?: string[]
  loading: boolean
}

export interface ProjectShutdownOutcome {
  ok: boolean
  alreadyPendingDelete?: boolean
  reason?: 'not_found' | 'ambiguous' | 'disabled' | 'permission_denied' | 'error'
  detail?: string
}

export interface EnableAllApisOutcome {
  ok: boolean
  state: 'already_all_enabled' | 'enabled_all_now' | 'card_not_present' | 'error'
  enabledCount?: number
  disabledCount?: number
  reason?: 'billing_restricted' | 'permission_denied' | 'timeout' | 'error'
  detail?: string
}

export interface ProjectBillingInspectionSnapshot {
  href: string
  loggedInEmail: string | null
  needLogin: boolean
  needMfa: boolean
  needTos: boolean
  loading: boolean
  status: 'linked' | 'not_linked' | 'suspended' | 'no_view_permission' | 'unknown'
  billingAccountId: string | null
  billingAccountName: string | null
  detail: string
}

export interface VertexApiLibrarySnapshot {
  href: string
  loggedInEmail: string | null
  needLogin: boolean
  needMfa: boolean
  needTos: boolean
  accessDenied: boolean
  billingRestricted: boolean
  missingEnablePermission: boolean
  state: 'enabled' | 'not_enabled' | 'enabling' | 'ambiguous' | 'unknown'
  enableButtonCount: number
  loading: boolean
}

export interface ApisCredentialsPageSnapshot {
  href: string
  loggedInEmail: string | null
  needLogin: boolean
  needMfa: boolean
  needTos: boolean
  accessDenied: boolean
  billingRestricted: boolean
  loading: boolean
  createCredentialsButtonState: 'enabled' | 'disabled_iam' | 'disabled_other' | 'ambiguous' | 'not_found'
  createCredentialsHint: string
  policyBlocked: boolean
  policyConstraintFound: boolean
  keys: ApiKeyRowMetadata[]
  visibleServiceAccounts: string[]
}

export interface CredentialsCreateKeyOutcome {
  ok: boolean
  writeSubmitted: boolean
  submittedDisplayName: string
  outcome:
    | 'submitted_ok'
    | 'policy_blocked'
    | 'iam_missing_api_keys_admin'
    | 'iam_missing_service_usage_viewer'
    | 'iam_missing_sa_viewer'
    | 'iam_missing_sa_binding'
    | 'iam_missing_generic'
    | 'vertex_express_sa_missing'
    | 'api_not_enabled'
    | 'ambiguous'
    | 'dom_changed'
    | 'error'
  detail: string
  dialogSeen?: boolean
}

export interface ApiKeyRowMetadata {
  displayName: string
  resourceId: string | null
  maskedId: string | null
  /** 若列表行已直接展示绑定服务账号邮箱，则作为只读线索保留（权威来源仍为 Key 详情页） */
  serviceAccountEmail?: string | null
  restrictionText: string
  createdText: string
  detailHref: string | null
  isVertexRestricted: boolean
  isSyncing: boolean
}

export interface ApiKeyDetailSnapshot {
  href: string
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  loading: boolean
  displayName: string | null
  resourceId: string | null
  maskedId: string | null
  boundServiceAccount: string | null
  restrictionText: string
  isVertexRestricted: boolean
}

export interface CredentialsKeyLookupResult {
  href: string
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  loading: boolean
  matched: ApiKeyRowMetadata | null
}

export interface ProjectIamInspectionSnapshot {
  href: string
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  loading: boolean
  principalFound: boolean
  detectedRoles: string[]
  hasPredictRole: boolean
  hasServiceUsageConsumerRole: boolean
  canGrantRole: boolean
  grantButtonCount: number
}

export interface IamGrantOutcome {
  ok: boolean
  reason?: 'not_found' | 'ambiguous' | 'disabled' | 'permission_denied' | 'error'
  detail?: string
}

export interface EphemeralKeyReadOutcome {
  ok: boolean
  key: string | null
  maskedId: string | null
}

export interface GeminiApiKeysPageSnapshot {
  href: string
  loggedInEmail: string | null
  needLogin: boolean
  needMfa: boolean
  needTos: boolean
  accessDenied: boolean
  billingRestricted: boolean
  projectViolated: boolean
  violationReason: string
  pendingDelete: boolean
  hasEnableApisCard: boolean
  loading: boolean
  createButtonState: 'enabled' | 'disabled_by_policy' | 'disabled_other' | 'ambiguous' | 'not_found'
  policyBlocked: boolean
  policyConstraintFound: boolean
  keys: ApiKeyRowMetadata[]
}

export interface OrgPolicyInspectionSnapshot {
  href: string
  loggedInEmail: string | null
  needLogin: boolean
  needMfa: boolean
  needTos: boolean
  accessDenied: boolean
  loading: boolean
  canEdit: boolean
  isComplex: boolean
  complexReason: string | null
  enforcementState: 'enforced' | 'not_enforced' | 'unknown'
  existingAllowedServices: string[]
  alreadyAllowsTarget: boolean
  editButtonCount: number
}

export interface ClickActionOutcome {
  ok: boolean
  reason?: 'not_found' | 'ambiguous' | 'disabled' | 'complex' | 'error'
  detail?: string
}

/** 通用只读探测：发现当前右上角登录邮箱、当前页面项目 ID 与当前登录身份有访问权的全部 Google Cloud 项目（严格按完整 projectId 区分同名项目） */
export async function inspectProjectsOnConsole(wc: WebContents): Promise<ProjectDiscoverySnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      loggedInOrgDomain: null,
      needLogin: false,
      needMfa: false,
      needTos: false,
      accessDenied: false,
      currentProjectId: null,
      projects: [],
      projectHealthHints: {},
      tableRowCount: 0,
      chargedProjectIds: [],
      loading: false
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    ${CONSOLE_IDENTITY_AND_AUTH_JS}
    const href = location.href || '';
    const bodyText = (document.body?.innerText || '').slice(0, 14000);
    const lowerBody = bodyText.toLowerCase();
    const { loggedInEmail, loggedInOrgDomain } = readLoggedInIdentity();
    const { needLogin, needMfa, needTos } = detectConsoleAuthState(href, bodyText);

    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|无权访问/.test(lowerBody);

    const hasProgressIndicator = Boolean(
      document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]')
    );
    const isResourceManagerPage = /cloud-resource-manager/i.test(href);
    const explicitNoResources =
      /you don[’']t have any projects|no projects found|no resources found|没有项目|暂无项目|没有资源/i.test(lowerBody);

    const found = new Map();
    const healthHints = {};
    const chargedSet = new Set();
    let tableRowCount = 0;
    const pidRe = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,30}[a-z0-9]$/;
    const pNumRe = /^\\d{8,16}$/;
    const reservedSlugs = new Set([
      'billing', 'welcome', 'iam-admin', 'agent-platform', 'vertex-ai', 'projectselector2', 'cloud-resource-manager'
    ]);

    const recordRowHealth = (pid, rowEl) => {
      if (!pid || !rowEl) return;
      const ariaBlob = [...rowEl.querySelectorAll('[aria-label], [title], [mattooltip], [data-tooltip]')]
        .map((n) => [n.getAttribute('aria-label') || '', n.getAttribute('title') || '', n.getAttribute('mattooltip') || '', n.getAttribute('data-tooltip') || ''].join(' '))
        .join(' ');
      const primaryBlob = ((rowEl.innerText || '') + ' ' + ariaBlob).replace(/\\s+/g, ' ').trim();
      const fallbackBlob = ((rowEl.textContent || '') + ' ' + ariaBlob).replace(/\\s+/g, ' ').trim();
      const checkBlob = primaryBlob && primaryBlob !== fallbackBlob ? primaryBlob + ' | ' + fallbackBlob : primaryBlob || fallbackBlob;
      const extractBlob = primaryBlob || fallbackBlob;
      const pendingDeleteRe =
        /(?:已被?|已)?(?:标记为|標記為|安排|计划|計劃|等待)?待[删刪]除|即将[删刪]除|即將刪除|正在[删刪]除|计划[删刪]除|計劃刪除|pending\\s*delet(?:ion|e)?|scheduled\\s*for\\s*deletion|marked\\s*for\\s*deletion|delete[_\\s-]*requested/i;
      const violatedRe =
        /违反.*(?:政策|条款|服务条款|规定)|違反.*(?:政策|條款|服務條款|規定)|已被?(?:暂停|暫停|停止|挂起|掛起|停用|禁用|禁止|冻结|凍結|封禁|关闭|關閉)|已[发發]出?警告|违[规規]警告|提出申诉|提出申訴|suspended|policy\\s*violation|violat(?:ed|ing|ion)\\s*(?:google|cloud|terms|policy)|terms\\s*of\\s*service\\s*violation|appeal\\s*suspension|\\bwarned\\b|\\bappeal\\b|提交申诉|提交申訴/i;
      if (pendingDeleteRe.test(checkBlob)) {
        const pm =
          extractBlob.match(
            /(?:已被?(?:标记为|標記為|安排)?待[删刪]除|待[删刪]除|等待[删刪]除|pending\\s*deletion|marked\\s*for\\s*deletion|scheduled\\s*for\\s*deletion)[^。；\\n]{0,24}/i
          ) ||
          checkBlob.match(
            /(?:已被?(?:标记为|標記為|安排)?待[删刪]除|待[删刪]除|等待[删刪]除|pending\\s*deletion|marked\\s*for\\s*deletion|scheduled\\s*for\\s*deletion)[^。；\\n]{0,24}/i
          );
        healthHints[pid] = {
          status: 'pending_delete',
          reason: (pm ? pm[0] : '项目处于待删除状态').trim().slice(0, 80)
        };
      } else if (violatedRe.test(checkBlob)) {
        const reasonRe =
          /(?:违反[^。；\\n]{0,40}|違反[^。；\\n]{0,40}|已被?(?:暂停|暫停|停止|挂起|掛起|停用|禁用|禁止|冻结|凍結|封禁|关闭|關閉)[^。；\\n]{0,30}|已[发發]出?警告[^。；\\n]{0,20}|suspended[^.\\n]{0,40}|policy\\s*violation[^.\\n]{0,40}|\\bwarned\\b(?:\\s+appeal)?|\\bappeal\\b)/i;
        const m = extractBlob.match(reasonRe) || checkBlob.match(reasonRe);
        healthHints[pid] = {
          status: 'violated',
          reason: (m ? (/^(?:warned|appeal)/i.test(m[0]) ? '违规警告（Warned / Appeal）' : m[0]) : '项目已暂停或违反政策').trim().slice(0, 80)
        };
      }
    };

    const pushProj = (pid, name, num) => {
      if (!pid || !pidRe.test(pid) || reservedSlugs.has(pid)) return;
      const cleanName = (name || pid).replace(/\\s+/g, ' ').trim().slice(0, 100);
      const prev = found.get(pid);
      if (!prev) {
        found.set(pid, {
          projectId: pid,
          name: cleanName || pid,
          projectNumber: num && pNumRe.test(num) ? num : undefined
        });
      } else if (cleanName && cleanName !== pid && prev.name === pid) {
        prev.name = cleanName;
      }
    };

    // 1. 解析资源管理器 / 项目选择表格行（table tr / [role="row"]），严格使用 innerText 避免 Angular 隐藏读屏节点导致 textContent 重复两遍
    const rows = document.querySelectorAll('table tr, [role="row"]');
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"], [role="rowheader"]')].map((c) =>
        (c.innerText || c.textContent || '').replace(/\\s+/g, ' ').trim()
      );
      if (cells.length >= 2) {
        let pid = '';
        let name = '';
        let num = '';
        for (const cell of cells) {
          if (!pid && pidRe.test(cell) && !reservedSlugs.has(cell)) {
            pid = cell;
          } else if (!num && pNumRe.test(cell)) {
            num = cell;
          } else if (
            !name &&
            cell.length > 0 &&
            cell.length < 80 &&
            !/^\\d+$/.test(cell) &&
            !/^[-—–]+$/.test(cell) &&
            !/^(?:myr|usd|rm|a\\$|\\$)[0-9.,]+$/i.test(cell) &&
            !/^\\d{4}年\\d{1,2}月\\d{1,2}日$/.test(cell) &&
            !/^(?:已被?(?:暂停|暫停|停止|挂起|掛起|停用|禁用|禁止|冻结|凍結|封禁|关闭|關閉|标记|標記)|待[删刪]除|pending\\s*delet|suspended)/i.test(cell)
          ) {
            name = cell;
          }
        }
        if (pid) {
          tableRowCount += 1;
          pushProj(pid, name || pid, num);
          recordRowHealth(pid, row);
          if (
            cells.some((c) =>
              /^(?:myr|usd|rm|aud|eur|gbp|hkd|sgd|twd|jpy|cny|a\\$|au\\$|us\\$|hk\\$|nt\\$|s\\$|c\\$|€|£|¥|\\$)\\s*[0-9][0-9.,]*$/i.test(
                c
              )
            )
          ) {
            chargedSet.add(pid);
          }
        }
      }
      // 顺带扫行内带 ?project= 的链接
      for (const a of row.querySelectorAll('a[href*="project="]')) {
        try {
          const u = new URL(a.getAttribute('href') || '', location.origin);
          const p = u.searchParams.get('project');
          if (p) {
            pushProj(p, (a.textContent || '').replace(/\\s+/g, ' ').trim() || p, '');
            recordRowHealth(p, row);
          }
        } catch {}
      }
    }

    // 2. 扫页面所有带 ?project= 参数的控制台链接及 data-project-id 属性（含项目选择器弹窗）
    for (const a of document.querySelectorAll('a[href*="project="]')) {
      try {
        const u = new URL(a.getAttribute('href') || '', location.origin);
        const p = u.searchParams.get('project');
        if (p) {
          const lbl = (a.textContent || '').replace(/\\s+/g, ' ').trim();
          pushProj(p, lbl && lbl.length < 60 && !lbl.includes('http') ? lbl : p, '');
        }
      } catch {}
    }
    for (const el of document.querySelectorAll('[data-project-id], [data-projectid]')) {
      const p = (el.getAttribute('data-project-id') || el.getAttribute('data-projectid') || '').trim();
      if (p) {
        const lbl = (el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim();
        pushProj(p, lbl && lbl.length < 60 ? lbl : p, '');
      }
    }

    // 3. 从当前 URL 抽取 project 参数
    let currentPid = null;
    try {
      const u = new URL(href);
      const p = u.searchParams.get('project');
      if (p && pidRe.test(p)) {
        currentPid = p;
        const switcher = document.querySelector('cfc-switcher-button, button[aria-label*="项目"], button[aria-label*="project" i]');
        const swText = switcher ? (switcher.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        pushProj(p, swText && swText.length < 60 ? swText : p, '');
      }
    } catch {}

    const list = [...found.values()].map((item) => ({
      ...item,
      isCurrent: Boolean(currentPid && item.projectId === currentPid)
    }));
    list.sort((a, b) => Number(Boolean(b.isCurrent)) - Number(Boolean(a.isCurrent)));

    const loading = Boolean(
      (hasProgressIndicator && bodyText.trim().length < 220) ||
        (isResourceManagerPage &&
          tableRowCount === 0 &&
          (hasProgressIndicator || !explicitNoResources))
    );

    return {
      href,
      loggedInEmail,
      loggedInOrgDomain,
      needLogin,
      needMfa,
      needTos,
      accessDenied,
      currentProjectId: currentPid,
      projects: list.slice(0, 120),
      projectHealthHints: healthHints,
      tableRowCount,
      chargedProjectIds: [...chargedSet],
      loading
    };
  })()`)) as ProjectDiscoverySnapshot

  const urlPid = extractProjectIdFromUrl(raw.href)
  const cleanProjects = (raw.projects || []).filter((p) => isValidProjectId(p.projectId))
  const cleanHints: Record<string, ProjectHealthHint> = {}
  for (const [k, v] of Object.entries(raw.projectHealthHints || {})) {
    if (isValidProjectId(k) && v && (v.status === 'active' || v.status === 'violated' || v.status === 'pending_delete')) {
      cleanHints[k] = {
        status: v.status,
        ...(v.reason ? { reason: redactSensitiveText(v.reason).slice(0, 100) } : {})
      }
    }
  }
  return {
    ...raw,
    loggedInEmail: isValidUserEmail(raw.loggedInEmail) ? raw.loggedInEmail.trim().toLowerCase() : null,
    loggedInOrgDomain:
      typeof raw.loggedInOrgDomain === 'string' && raw.loggedInOrgDomain.includes('.')
        ? raw.loggedInOrgDomain.trim().toLowerCase()
        : null,
    currentProjectId:
      raw.currentProjectId && isValidProjectId(raw.currentProjectId) ? raw.currentProjectId : urlPid,
    projects: cleanProjects,
    projectHealthHints: cleanHints
  }
}

/** Step 3A 只读探测：检查目标项目是否关联企业结算账号（/billing/linkedaccount?project=<pid>） */
export async function inspectProjectBillingLink(
  wc: WebContents
): Promise<ProjectBillingInspectionSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      needLogin: false,
      needMfa: false,
      needTos: false,
      loading: false,
      status: 'unknown',
      billingAccountId: null,
      billingAccountName: null,
      detail: ''
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    ${CONSOLE_IDENTITY_AND_AUTH_JS}
    const href = location.href || '';
    const bodyText = (document.body?.innerText || '').slice(0, 14000);
    const lowerBody = bodyText.toLowerCase();
    const { loggedInEmail } = readLoggedInIdentity();
    const { needLogin, needMfa, needTos } = detectConsoleAuthState(href, bodyText);

    const billingIdMatch = /\\/billing\\/([0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6})/i.exec(href);
    const billingAccountId = billingIdMatch ? billingIdMatch[1].toUpperCase() : null;

    const isSuspended =
      /billing account.*(?:closed|suspended|disabled)|account is closed|delinquent|结算账号已关闭|结算账号已停用|結算帳戶已關閉|結算帳戶已停用|账号已暂停|帐号已暂停|欠费停用/.test(
        lowerBody
      );
    const isNotLinked =
      /this project has no billing account|no billing account|billing is disabled|not linked to a billing account|此项目没有结算账号|此專案沒有結算帳戶|没有关联的结算账号|未关联结算账号|未啟用結算|未启用结算|结算功能已停用/.test(
        lowerBody
      ) ||
      (!billingAccountId &&
        /link a billing account|关联结算账号|連結結算帳戶/.test(lowerBody) &&
        !/管理结算账号|manage billing account|费用摘要|cost overview|您的总费用/.test(lowerBody));

    const noViewPermission =
      !billingAccountId &&
      /you do not have sufficient permissions|permission denied|billing\\.resourceassociations|billing\\.accounts\\.get|您没有足够的权限|您沒有足夠的權限|无权访问|無權存取/.test(
        lowerBody
      );

    const hasLinkedOverview =
      Boolean(billingAccountId) ||
      /管理结算账号|manage billing account|付费账号|paid account|费用摘要|您的总费用|my billing account|我的结算账号/.test(
        lowerBody
      );

    let status = 'unknown';
    let detail = '';
    if (isSuspended) {
      status = 'suspended';
      detail = '结算账号已关闭、停用或欠费受限';
    } else if (isNotLinked) {
      status = 'not_linked';
      detail = '项目尚未关联有效的结算账号';
    } else if (hasLinkedOverview) {
      status = 'linked';
      detail = billingAccountId ? '已关联结算账号 ' + billingAccountId : '已检测到关联结算账号';
    } else if (noViewPermission) {
      status = 'no_view_permission';
      detail = '当前登录账号缺少结算查看权限（常见于最小权限子邮箱）';
    }

    const loading =
      status === 'unknown' &&
      !needLogin &&
      !needMfa &&
      !needTos &&
      Boolean(
        document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]') ||
          bodyText.trim().length < 200
      );

    return {
      href,
      loggedInEmail,
      needLogin,
      needMfa,
      needTos,
      loading,
      status,
      billingAccountId,
      billingAccountName: null,
      detail
    };
  })()`)) as ProjectBillingInspectionSnapshot

  return {
    ...raw,
    loggedInEmail: isValidUserEmail(raw.loggedInEmail) ? raw.loggedInEmail.trim().toLowerCase() : null,
    detail: redactSensitiveText(raw.detail || '')
  }
}

/** 尝试点击控制台顶部项目选择器并切到「全部 / All」标签以展开当前账号全部可访问项目（只读打开弹窗） */
export async function openProjectSwitcherReadOnly(wc: WebContents): Promise<boolean> {
  if (wc.isDestroyed()) return false
  return (await wc
    .executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const candidates = [
        ...document.querySelectorAll('cfc-switcher-button button, cfc-switcher-button, button[aria-label*="选择项目"], button[aria-label*="選擇專案"], button[aria-label*="Select a project" i], button[data-test-id*="project-switcher" i]')
      ].filter(isVis);
      if (candidates.length === 0) return false;
      candidates[0].click();
      await sleep(950);
      // 弹窗默认可能停在「最近 / Recent」，切到「全部 / All」展示完整项目清单
      const dialogEl = [...document.querySelectorAll('mat-dialog-container, cfc-project-selector-dialog, [role="dialog"]')].find(isVis);
      if (dialogEl) {
        const tabs = [...dialogEl.querySelectorAll('[role="tab"], button.mat-mdc-tab, .mdc-tab')].filter(isVis);
        const allTab = tabs.find((tab) => /^(?:全部|所有|all)$/i.test((tab.innerText || tab.textContent || '').replace(/\\s+/g, ' ').trim()));
        if (allTab && allTab.getAttribute('aria-selected') !== 'true') {
          allTab.click();
          await sleep(800);
        }
      }
      return true;
    })()`)
    .catch(() => false)) as boolean
}

/** Step 3B：检查目标项目的 Vertex AI API (aiplatform.googleapis.com) 启用与资格状态 */
export async function inspectVertexApiLibrary(wc: WebContents): Promise<VertexApiLibrarySnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      needLogin: false,
      needMfa: false,
      needTos: false,
      accessDenied: false,
      billingRestricted: false,
      missingEnablePermission: false,
      state: 'unknown',
      enableButtonCount: 0,
      loading: false
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    ${CONSOLE_IDENTITY_AND_AUTH_JS}
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 12000);
    const lowerBody = bodyText.toLowerCase();
    const { loggedInEmail } = readLoggedInIdentity();
    const { needLogin, needMfa, needTos } = detectConsoleAuthState(href, bodyText);

    const accessDenied =
      /you do not have sufficient permissions|insufficient permissions|permission denied|doesn'?t have permission|您没有足够的权限|您沒有足夠的權限|没有访问.*权限|无权访问/.test(lowerBody);
    const billingRestricted =
      /billing must be enabled|enable billing|billing account.*closed|billing account.*suspended|需要启用结算|必须启用结算|结算账号已停用|結算帳戶已停用|帐号已暂停/.test(lowerBody);

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };

    const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();

    const rawEnableBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:启用|啟用|enable)$/i.test(txt);
    });
    const enableBtns = rawEnableBtns.filter((b) => !rawEnableBtns.some((o) => o !== b && o.contains(b)));
    // 注意：Google 2026 在 API 未启用时也会并排显示「Try this API / 试用此 API」，绝不能把 Try this API 当作已启用！
    const manageBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:管理|manage|停用\\s*api|disable\\s*api)$/i.test(txt);
    });

    const onApiDetailRoute = /\\/apis\\/api\\/aiplatform\\.googleapis\\.com\\/(?:overview|metrics|quotas|credentials)/i.test(
      lowerHref
    );
    const hasEnabledBadge =
      onApiDetailRoute ||
      /api enabled|api 已启用|api 已啟用|已启用此 api|已啟用此 api/i.test(bodyText) ||
      manageBtns.length > 0;
    const isEnabling = /enabling|正在启用|正在啟用/i.test(bodyText);

    const enableDisabled =
      enableBtns.length === 1 &&
      Boolean(
        enableBtns[0].disabled ||
          enableBtns[0].getAttribute('aria-disabled') === 'true' ||
          enableBtns[0].classList.contains('mat-button-disabled') ||
          enableBtns[0].classList.contains('mdc-button--disabled')
      );
    const missingEnablePermission =
      !hasEnabledBadge &&
      (enableDisabled || /serviceusage\\.services\\.enable|需要.*启用.*权限|do not have permission to enable/i.test(bodyText));

    const loading =
      !hasEnabledBadge &&
      enableBtns.length === 0 &&
      !accessDenied &&
      !billingRestricted &&
      !needLogin &&
      !needMfa &&
      !needTos &&
      (Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]')) ||
        bodyText.trim().length < 240);

    let state = 'unknown';
    if (isEnabling) state = 'enabling';
    else if (enableBtns.length === 1 && !onApiDetailRoute && manageBtns.length === 0) state = 'not_enabled';
    else if (enableBtns.length > 1 && !onApiDetailRoute && manageBtns.length === 0) state = 'ambiguous';
    else if (hasEnabledBadge) state = 'enabled';

    return {
      href,
      loggedInEmail,
      needLogin,
      needMfa,
      needTos,
      accessDenied,
      billingRestricted,
      missingEnablePermission,
      state,
      enableButtonCount: enableBtns.length,
      loading
    };
  })()`)) as VertexApiLibrarySnapshot

  return {
    ...raw,
    loggedInEmail: isValidUserEmail(raw.loggedInEmail) ? raw.loggedInEmail.trim().toLowerCase() : null
  }
}

/** Step 3 写入原语：用户原生确认后，在 aiplatform.googleapis.com 详情页点击一次「启用」 */
export async function clickEnableVertexApiOnce(wc: WebContents): Promise<ClickActionOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  return (await wc.executeJavaScript(`(() => {
    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const rawBtns = [...document.querySelectorAll('button, a[role="button"], [role="button"]')]
      .filter(isVisible)
      .filter((el) => {
        const txt = ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
          .replace(/\\s+/g, ' ')
          .trim();
        return /^(?:启用|啟用|enable)$/i.test(txt);
      });
    const btns = rawBtns.filter((b) => !rawBtns.some((o) => o !== b && o.contains(b)));
    if (btns.length === 0) return { ok: false, reason: 'not_found', detail: '未找到「启用」按钮' };
    if (btns.length > 1) return { ok: false, reason: 'ambiguous', detail: '匹配到多个「启用」按钮' };
    const target = btns[0];
    if (target.disabled || target.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '「启用」按钮当前为禁用态' };
    }
    target.click();
    return { ok: true };
  })()`)) as ClickActionOutcome
}

/** Step 4 & Step 5 只读探测：检查 Gemini 平台 API 密钥页状态、项目违规/暂停横幅、启用 API 卡片并读取非敏感密钥行列表（严禁读取任何 AIza 明文） */
export async function inspectGeminiApiKeysPage(wc: WebContents): Promise<GeminiApiKeysPageSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      needLogin: false,
      needMfa: false,
      needTos: false,
      accessDenied: false,
      billingRestricted: false,
      projectViolated: false,
      violationReason: '',
      pendingDelete: false,
      hasEnableApisCard: false,
      loading: false,
      createButtonState: 'not_found',
      policyBlocked: false,
      policyConstraintFound: false,
      keys: []
    }
  }

  const constraint = JSON.stringify(VT_API_CONSTRAINT_NAME)
  const raw = (await wc.executeJavaScript(`(() => {
    ${CONSOLE_IDENTITY_AND_AUTH_JS}
    const href = location.href || '';
    const bodyText = (document.body?.innerText || '').slice(0, 18000);
    const lowerBody = bodyText.toLowerCase();
    const constraintName = ${constraint}.toLowerCase();
    const { loggedInEmail } = readLoggedInIdentity();
    const { needLogin, needMfa, needTos } = detectConsoleAuthState(href, bodyText);

    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|无权访问/.test(lowerBody);
    const billingRestricted =
      /billing must be enabled|enable billing|billing account.*suspended|需要启用结算|必须启用结算|结算账号已停用/.test(lowerBody);

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };

    // 检测顶部红/橙色项目违规/暂停横幅与待删除状态（严格排除正常组织策略说明文字）
    const alertBanners = [
      ...document.querySelectorAll(
        '[role="alert"], cfc-notification-bar, .cfc-notification-bar, cfc-callout, .cfc-message-bar, [class*="suspension"], [class*="violation"]'
      )
    ]
      .filter(isVisible)
      .map((el) => (el.innerText || '').replace(/\\s+/g, ' ').trim())
      .filter(Boolean);
    const bannerBlob = alertBanners.join(' | ');
    const violationRe =
      /(?:此项目|该项目|项目|專案|project)\\s*(?:已被?(?:暂停|暫停|停止|挂起|掛起|停用|禁用|禁止|冻结|凍結|封禁)|is\\s*suspended|has\\s*been\\s*suspended|was\\s*suspended)|suspended\\s+due\\s+to|违反了?\\s*(?:google\\s*cloud\\s*)?(?:服务条款|政策|使用条款|计划政策)|違反了?\\s*(?:google\\s*cloud\\s*)?(?:服務條款|政策)|violat(?:ed|ing|ion)\\s+(?:our\\s+|the\\s+|google\\s*cloud\\s*)?(?:terms\\s*of\\s*service|acceptable\\s*use|polic)|提交申诉|提交申訴|请求复审|appeal\\s+(?:this\\s+)?(?:decision|suspension)/i;
    const pendingDeleteRe =
      /(?:此项目|该项目|项目|專案|project)\\s*(?:计划于|已安排|已被?(?:标记为|標記為)?待[删刪]除|等待[删刪]除|is\\s*scheduled\\s*to\\s*be\\s*deleted|is\\s*pending\\s*deletion|marked\\s*for\\s*deletion)|恢复此项目|恢復此專案|restore\\s*this\\s*project/i;

    const pendingDelete = pendingDeleteRe.test(bannerBlob) || pendingDeleteRe.test(bodyText);
    const bannerViolMatch = bannerBlob.match(violationRe);
    const bodyViolMatch = !bannerViolMatch ? bodyText.match(violationRe) : null;
    const projectViolated = Boolean(bannerViolMatch || bodyViolMatch);
    const violationReason = bannerViolMatch
      ? bannerBlob.slice(0, 140)
      : bodyViolMatch
        ? bodyViolMatch[0].slice(0, 120)
        : '';
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();

    const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const rawCreateBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:\\+?\\s*)?(?:创建\\s*api\\s*密钥|建立\\s*api\\s*金鑰|create\\s*api\\s*key)$/i.test(txt);
    });
    const createBtns = rawCreateBtns.filter((b) => !rawCreateBtns.some((o) => o !== b && o.contains(b)));

    const policyConstraintFound =
      lowerBody.includes(constraintName) ||
      lowerBody.includes('disableserviceaccountapikeycreation') ||
      lowerBody.includes('disableapikeycreation');

    const policyBlocked =
      policyConstraintFound ||
      /organization policy|组织政策|組織政策|restricted by.*policy|受.*策略.*限制/.test(lowerBody);

    let createButtonState = 'not_found';
    if (createBtns.length > 1) {
      createButtonState = 'ambiguous';
    } else if (createBtns.length === 1) {
      const btn = createBtns[0];
      const disabled = Boolean(
        btn.disabled ||
          btn.getAttribute('aria-disabled') === 'true' ||
          btn.classList.contains('mat-button-disabled') ||
          btn.classList.contains('mdc-button--disabled')
      );
      if (!disabled) {
        createButtonState = 'enabled';
      } else {
        createButtonState = policyBlocked ? 'disabled_by_policy' : 'disabled_other';
      }
    }

    // 脱敏读取表格中的密钥非敏感元数据行（绝不读取任何包含完整 AIza / AQ. 密钥的输入框或拷贝控件）
    const secretRe = /\\b(?:AIza[0-9A-Za-z_-]{16,}|AQ\\.[0-9A-Za-z._-]{20,})\\b/g;
    const scrub = (s) => (s || '').replace(secretRe, '[REDACTED]').replace(/\\s+/g, ' ').trim();
    const saEmailRe = /[a-z0-9][a-z0-9._-]{0,62}@[a-z0-9.-]+\\.(?:iam\\.)?gserviceaccount\\.com/i;

    const keys = [];
    const tableRows = [...document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"]')];
    for (const row of tableRows) {
      const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"]')].map((c) =>
        scrub(c.textContent || '')
      );
      const rowText = scrub(row.textContent || '');
      if (!rowText || cells.length === 0) continue;
      // 跳过空态提示行
      if (/no api keys|暂无|沒有.*金鑰|没有.*密钥|no rows to display/i.test(rowText)) continue;

      let detailHref = null;
      let resourceId = null;
      const link = row.querySelector('a[href*="/credentials/key/"], a[href*="/api-keys/"]');
      if (link) {
        try {
          const u = new URL(link.getAttribute('href') || '', location.origin);
          detailHref = u.href;
          const m = /\\/(?:credentials\\/key|api-keys)\\/([A-Za-z0-9._-]+)/.exec(u.pathname);
          if (m) resourceId = m[1];
        } catch {}
      }

      const displayName =
        (link ? scrub(link.textContent || '') : '') ||
        cells.find((c) => c.length > 0 && !/^\\d{4}[-/年]/.test(c)) ||
        'API Key';

      const maskedMatch = rowText.match(
        /(?:(?:AIza|AQ\\.)[A-Za-z0-9._-]{0,6}[•*…]{2,}[A-Za-z0-9_-]{2,6}|[•*]{4,}[A-Za-z0-9_-]{3,6})/
      );
      const saMatch = rowText.match(saEmailRe);
      const createdCell =
        cells.find((c) => /\\d{4}[-/年]\\d{1,2}|\\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\\b|刚刚|刚才|just now|ago|前/i.test(c)) ||
        '';
      const restrictionCell =
        cells.find((c) => /gemini|vertex|aiplatform|api|限制|restrict|unrestricted|无限制/i.test(c)) || '';

      const isVertexRestricted =
        /agent\\s*platform\\s*api|gemini\\s*platform|gemini\\s*平台|vertex\\s*ai|aiplatform\\.googleapis\\.com|generative\\s*language/i.test(
          restrictionCell + ' ' + rowText
        );
      const isSyncing = /creating|pending|syncing|正在创建|创建中|同步中|建立中/i.test(rowText);

      keys.push({
        displayName: displayName.slice(0, 120),
        resourceId,
        maskedId: maskedMatch ? maskedMatch[0] : null,
        serviceAccountEmail: saMatch ? saMatch[0].toLowerCase() : null,
        restrictionText: restrictionCell.slice(0, 160),
        createdText: createdCell.slice(0, 80),
        detailHref,
        isVertexRestricted,
        isSyncing
      });
    }

    const hasEnableApisCard =
      buttons.some(
        (el) =>
          !el.closest('nav, header, [role="navigation"]') &&
          /^(?:启用\\s*apis?|啟用\\s*apis?|启动\\s*apis?|enable\\s*apis?)$/i.test(labelOf(el))
      ) ||
      /enable all google cloud apis required for agent development|只需单击一下即可启用代理开发所需的所有/i.test(
        lowerBody
      );

    const loading =
      createBtns.length === 0 &&
      keys.length === 0 &&
      !hasEnableApisCard &&
      !projectViolated &&
      !pendingDelete &&
      !policyBlocked &&
      !accessDenied &&
      !billingRestricted &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

    return {
      href,
      loggedInEmail,
      needLogin,
      needMfa,
      needTos,
      accessDenied,
      billingRestricted,
      projectViolated,
      violationReason,
      pendingDelete,
      hasEnableApisCard,
      loading,
      createButtonState,
      policyBlocked,
      policyConstraintFound,
      keys
    };
  })()`)) as GeminiApiKeysPageSnapshot

  // 主进程侧二次强制脱敏清洗
  return {
    ...raw,
    loggedInEmail: isValidUserEmail(raw.loggedInEmail) ? raw.loggedInEmail.trim().toLowerCase() : null,
    violationReason: redactSensitiveText(raw.violationReason || '').slice(0, 140),
    keys: (raw.keys || []).map((k) => ({
      ...k,
      displayName: redactSensitiveText(k.displayName),
      resourceId: k.resourceId ? redactSensitiveText(k.resourceId) : null,
      maskedId: k.maskedId ? redactSensitiveText(k.maskedId) : null,
      serviceAccountEmail: isValidServiceAccountEmail(k.serviceAccountEmail)
        ? k.serviceAccountEmail.trim().toLowerCase()
        : null,
      restrictionText: redactSensitiveText(k.restrictionText),
      createdText: redactSensitiveText(k.createdText)
    }))
  }
}

/** Step 4 只读探测：检查目标项目的组织策略页（精确区分已配置有效策略与内置限制条件描述，防误判条件规则） */
export async function inspectOrgPolicyPage(wc: WebContents): Promise<OrgPolicyInspectionSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      needLogin: false,
      needMfa: false,
      needTos: false,
      accessDenied: false,
      loading: false,
      canEdit: false,
      isComplex: false,
      complexReason: null,
      enforcementState: 'unknown',
      existingAllowedServices: [],
      alreadyAllowsTarget: false,
      editButtonCount: 0
    }
  }

  const targetSvc = JSON.stringify(VT_API_TARGET_SERVICE)
  const raw = (await wc.executeJavaScript(`(() => {
    ${CONSOLE_IDENTITY_AND_AUTH_JS}
    const href = location.href || '';
    const bodyText = (document.body?.innerText || '').slice(0, 18000);
    const lowerBody = bodyText.toLowerCase();
    const targetService = ${targetSvc};
    const { loggedInEmail } = readLoggedInIdentity();
    const { needLogin, needMfa, needTos } = detectConsoleAuthState(href, bodyText);

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();

    const buttons = [...document.querySelectorAll('button, a, [role="button"]')].filter(isVisible);
    const rawEditBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:管理政策|管理策略|编辑政策|编辑策略|管理規則|manage policy|edit policy)$/i.test(txt);
    });
    const editBtns = rawEditBtns.filter((b) => !rawEditBtns.some((o) => o !== b && o.contains(b)));

    const explicitDeniedText =
      /orgpolicy\\.policy\\.set|additional permissions required|需要额外权限|需要額外權限|you don'?t have permission to edit|没有足够的权限修改/i.test(
        bodyText
      );

    const enabledEditBtns = editBtns.filter(
      (b) =>
        !b.disabled &&
        b.getAttribute('aria-disabled') !== 'true' &&
        !b.classList.contains('mat-button-disabled') &&
        !b.classList.contains('mdc-button--disabled')
    );

    const canEdit = enabledEditBtns.length >= 1 && !explicitDeniedText;

    // 关键：严格在「限制条件详情 / Constraint details」之前截取有效/已配置策略正文，
    // 避免把内置托管限制条件的 CEL 说明（条件 !(size(resource.targets)...)）和顶部「试运行」标签误判为复杂规则！
    const detailsSplitRe = /限制条件详情|限制條件詳情|constraint\\s*details/i;
    const detailsIdx = bodyText.search(detailsSplitRe);
    const policyMainText = detailsIdx > 0 ? bodyText.slice(0, detailsIdx) : bodyText;
    const detailsText = detailsIdx > 0 ? bodyText.slice(detailsIdx) : '';

    // 抽取已配置的 allowedServices（排除约束资源类型 iam.googleapis.com）
    const extractServices = (txt) => {
      const hits = txt.match(/\\b[a-z0-9-]+\\.googleapis\\.com\\b/gi) || [];
      return [...new Set(hits.map((s) => s.toLowerCase()).filter((s) => s !== 'iam.googleapis.com'))];
    };

    const configuredAllowedServices = extractServices(policyMainText);
    const defaultSplitRe = /默认参数|預設參數|default\\s*parameters/i;
    const defIdx = detailsText.search(defaultSplitRe);
    const defaultAllowedServices = defIdx >= 0 ? extractServices(detailsText.slice(defIdx)) : [];
    const existingAllowedServices =
      configuredAllowedServices.length > 0 ? configuredAllowedServices : defaultAllowedServices;

    let enforcementState = 'unknown';
    if (/not enforced|未强制执行|未強制執行|未实施|未實施|inactive/i.test(policyMainText)) {
      enforcementState = 'not_enforced';
    } else if (/enforced|已强制执行|已強制執行|强制执行|強制執行|已实施|已實施|active/i.test(policyMainText)) {
      enforcementState = 'enforced';
    }

    const allPageServices = extractServices(bodyText);
    const alreadyAllowsTarget =
      enforcementState === 'not_enforced' ||
      configuredAllowedServices.includes(targetService) ||
      allPageServices.includes(targetService);

    // 仅检测已配置规则中的真实复杂条件（Rule 2 / 非空条件表达式 / 父级合并）
    let isComplex = false;
    let complexReason = null;
    if (/\\brule\\s*2\\b|规则\\s*2|規則\\s*2/i.test(policyMainText)) {
      isComplex = true;
      complexReason = '检测到多条策略规则（Rule 2+），为避免覆盖已停止自动写入';
    } else if (/merge with parent|与父级合并|與父層合併/i.test(policyMainText)) {
      isComplex = true;
      complexReason = '检测到与父级合并的复杂策略继承';
    } else {
      const condMatch = policyMainText.match(/(?:^|\\n)\\s*(?:condition|条件|條件)\\s*[:：]?\\s*([^\\n]{2,120})/i);
      if (
        condMatch &&
        !/^(?:[-—–]+|none|无|無|此政策未设置条件|no condition)$/i.test(condMatch[1].trim()) &&
        !/限制条件|constraint/i.test(condMatch[1])
      ) {
        isComplex = true;
        complexReason = '检测到已配置的条件规则：' + condMatch[1].trim().slice(0, 60);
      }
    }

    const accessDenied =
      !canEdit &&
      (/you do not have sufficient permissions|permission denied|orgpolicy\\.policies\\.|orgpolicy\\.policy\\.get|您没有足够的权限|您沒有足夠的權限|无权查看|无权访问/.test(
        lowerBody
      ) ||
        (editBtns.length === 0 &&
          configuredAllowedServices.length === 0 &&
          enforcementState === 'unknown' &&
          /权限|permission|forbidden/i.test(bodyText)));

    const loading =
      !needLogin &&
      !needMfa &&
      !needTos &&
      editBtns.length === 0 &&
      !explicitDeniedText &&
      !accessDenied &&
      enforcementState === 'unknown' &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

    return {
      href,
      loggedInEmail,
      needLogin,
      needMfa,
      needTos,
      accessDenied,
      loading,
      canEdit,
      isComplex,
      complexReason,
      enforcementState,
      existingAllowedServices,
      alreadyAllowsTarget,
      editButtonCount: editBtns.length
    };
  })()`)) as OrgPolicyInspectionSnapshot

  return {
    ...raw,
    loggedInEmail: isValidUserEmail(raw.loggedInEmail) ? raw.loggedInEmail.trim().toLowerCase() : null
  }
}

/**
 * 2026 企业实测跑通入口只读探测：检查「API 和服务 → 凭证」（/apis/credentials?project=<pid>）
 * - 核对「创建凭证 / Create credentials」按钮状态与 IAM 提示；
 * - 读取 API 密钥列表全部行（名称、resourceId、Bound account、创建日期、限制、detailHref）；
 * - 顺带读取页面下方「服务账号」列表，快速判断 Service Account Viewer 权限与 vertex-express 存在性。
 */
export async function inspectApisCredentialsPage(
  wc: WebContents
): Promise<ApisCredentialsPageSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      needLogin: false,
      needMfa: false,
      needTos: false,
      accessDenied: false,
      billingRestricted: false,
      loading: false,
      createCredentialsButtonState: 'not_found',
      createCredentialsHint: '',
      policyBlocked: false,
      policyConstraintFound: false,
      keys: [],
      visibleServiceAccounts: []
    }
  }

  const constraint = JSON.stringify(VT_API_CONSTRAINT_NAME)
  const raw = (await wc.executeJavaScript(`(() => {
    ${CONSOLE_IDENTITY_AND_AUTH_JS}
    const href = location.href || '';
    const bodyText = (document.body?.innerText || '').slice(0, 22000);
    const lowerBody = bodyText.toLowerCase();
    const constraintName = ${constraint}.toLowerCase();
    const { loggedInEmail } = readLoggedInIdentity();
    const { needLogin, needMfa, needTos } = detectConsoleAuthState(href, bodyText);

    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|无权访问/.test(lowerBody);
    const billingRestricted =
      /billing must be enabled|enable billing|billing account.*suspended|需要启用结算|必须启用结算|结算账号已停用/.test(lowerBody);

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();

    const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const createCredBtns = buttons.filter((el) => {
      const combined = labelOf(el) + ' ' + (el.getAttribute('aria-label') || '');
      return /(?:^|\\s)(?:\\+?\\s*)?(?:创建凭[证据]|建立憑證|create\\s*credentials)(?:\\s|$)/i.test(combined);
    });
    const topCreateBtns = createCredBtns.filter((b) => !createCredBtns.some((o) => o !== b && o.contains(b)));

    const policyConstraintFound =
      lowerBody.includes(constraintName) ||
      lowerBody.includes('disableserviceaccountapikeycreation') ||
      lowerBody.includes('disableapikeycreation');
    const policyBlocked =
      policyConstraintFound ||
      /组织政策不允许使用\\s*api\\s*密钥|組織政策不允許使用\\s*api\\s*金鑰|organization policy does not allow api keys/i.test(
        bodyText
      );

    let createCredentialsButtonState = 'not_found';
    let createCredentialsHint = '';
    if (topCreateBtns.length > 1) {
      createCredentialsButtonState = 'ambiguous';
    } else if (topCreateBtns.length === 1) {
      const btn = topCreateBtns[0];
      const disabled = Boolean(
        btn.disabled ||
          btn.getAttribute('aria-disabled') === 'true' ||
          btn.classList.contains('mat-button-disabled') ||
          btn.classList.contains('mdc-button--disabled')
      );
      const iamCheck = btn.getAttribute('cfciamcheck') || '';
      const iamTooltip = btn.getAttribute('cfciamnopermissiontooltip') || btn.getAttribute('title') || '';
      if (!disabled) {
        createCredentialsButtonState = 'enabled';
      } else if (iamCheck || iamTooltip || /权限|permission/i.test(iamTooltip)) {
        createCredentialsButtonState = 'disabled_iam';
        createCredentialsHint = (iamTooltip || iamCheck).trim();
      } else {
        createCredentialsButtonState = 'disabled_other';
        createCredentialsHint = iamTooltip.trim();
      }
    }

    const secretRe = /\\b(?:AIza[0-9A-Za-z_-]{16,}|AQ\\.[0-9A-Za-z._-]{20,})\\b/g;
    const scrub = (s) => (s || '').replace(secretRe, '[REDACTED]').replace(/\\s+/g, ' ').trim();
    const saEmailRe = /[a-z0-9][a-z0-9._-]{0,62}@[a-z0-9.-]+\\.(?:iam\\.)?gserviceaccount\\.com/i;

    const keys = [];
    const visibleServiceAccounts = [];
    const tables = [...document.querySelectorAll('table')];
    for (const table of tables) {
      const rows = [...table.querySelectorAll('tbody tr, tr')];
      for (const row of rows) {
        const keyLink = row.querySelector('a[href*="/apis/credentials/key/"], a[href*="/credentials/key/"]');
        if (keyLink) {
          const cells = [...row.querySelectorAll('td')].map((c) => scrub(c.innerText || c.textContent || ''));
          const rowText = scrub(row.innerText || row.textContent || '');
          let detailHref = null;
          let resourceId = null;
          try {
            const u = new URL(keyLink.getAttribute('href') || '', location.origin);
            detailHref = u.href;
            const m = /\\/credentials\\/key\\/([A-Za-z0-9._-]+)/.exec(u.pathname);
            if (m) resourceId = m[1];
          } catch {}

          const displayName = scrub(keyLink.innerText || keyLink.textContent || '') || 'API Key';
          const saMatch = rowText.match(saEmailRe);
          const createdCell =
            cells.find((c) => /\\d{4}[-/年]\\d{1,2}|\\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\\b|刚刚|just now|ago|前/i.test(c)) ||
            '';
          const restrictionCell =
            cells.find(
              (c) =>
                c !== displayName &&
                !/gserviceaccount\\.com/i.test(c) &&
                !/^(?:显示密钥|顯示金鑰|show key)$/i.test(c) &&
                /agent\\s*platform\\s*api|vertex\\s*ai\\s*api|aiplatform\\.googleapis\\.com|gemini\\s*platform|gemini\\s*平台/i.test(
                  c
                )
            ) ||
            cells.find(
              (c) =>
                c !== displayName &&
                !/gserviceaccount\\.com/i.test(c) &&
                !/^(?:显示密钥|顯示金鑰|show key)$/i.test(c) &&
                /限制|restrict|无|none/i.test(c)
            ) ||
            '';
          const isVertexRestricted =
            /agent\\s*platform\\s*api|vertex\\s*ai\\s*api|aiplatform\\.googleapis\\.com|gemini\\s*platform/i.test(
              restrictionCell
            );
          const isSyncing = /creating|pending|syncing|正在创建|创建中|同步中/i.test(rowText);

          keys.push({
            displayName: displayName.slice(0, 120),
            resourceId,
            maskedId: null,
            serviceAccountEmail: saMatch ? saMatch[0].toLowerCase() : null,
            restrictionText: restrictionCell.slice(0, 160),
            createdText: createdCell.slice(0, 80),
            detailHref,
            isVertexRestricted,
            isSyncing
          });
        } else {
          // 服务账号表行线索（用于只读观察 Service Account Viewer 是否可见 vertex-express）
          const rowText = scrub(row.textContent || '');
          const saMatch = rowText.match(saEmailRe);
          if (saMatch) {
            const sa = saMatch[0].toLowerCase();
            if (!visibleServiceAccounts.includes(sa)) visibleServiceAccounts.push(sa);
          }
        }
      }
    }

    const loading =
      !needLogin &&
      !needMfa &&
      !needTos &&
      topCreateBtns.length === 0 &&
      keys.length === 0 &&
      !accessDenied &&
      !billingRestricted &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

    return {
      href,
      loggedInEmail,
      needLogin,
      needMfa,
      needTos,
      accessDenied,
      billingRestricted,
      loading,
      createCredentialsButtonState,
      createCredentialsHint,
      policyBlocked,
      policyConstraintFound,
      keys,
      visibleServiceAccounts
    };
  })()`)) as ApisCredentialsPageSnapshot

  return {
    ...raw,
    loggedInEmail: isValidUserEmail(raw.loggedInEmail) ? raw.loggedInEmail.trim().toLowerCase() : null,
    createCredentialsHint: redactSensitiveText(raw.createCredentialsHint || ''),
    keys: (raw.keys || []).map((k) => ({
      ...k,
      displayName: redactSensitiveText(k.displayName),
      resourceId: k.resourceId ? redactSensitiveText(k.resourceId) : null,
      maskedId: k.maskedId ? redactSensitiveText(k.maskedId) : null,
      serviceAccountEmail: isValidServiceAccountEmail(k.serviceAccountEmail)
        ? k.serviceAccountEmail.trim().toLowerCase()
        : null,
      restrictionText: redactSensitiveText(k.restrictionText),
      createdText: redactSensitiveText(k.createdText)
    })),
    visibleServiceAccounts: (raw.visibleServiceAccounts || [])
      .filter((s) => isValidServiceAccountEmail(s))
      .map((s) => s.trim().toLowerCase())
  }
}

/**
 * 2026 经企业账号与子邮箱实测跑通的创建入口：
 * 「API 和服务 → 凭证 → 创建凭据 → API 密钥」
 * 1. 填写唯一名称（displayName）；
 * 2. 在「选择 API 限制」中勾选 Agent Platform API（aiplatform.googleapis.com）并点「确定」；
 * 3. 在动态展开的「服务账号 *」中点「选择服务账号」→ 选中目标项目的 vertex-express 服务账号单选框 → 点「选择」；
 * 4. 核对表单就绪后仅提交一次「创建」，严禁读取或回传任何 API Key 明文正文；
 * 5. 遇组织策略拦截或任一建 Key IAM 角色缺失时精准分类并返回，自动收起未提交抽屉。
 */
export async function createVertexApiKeyViaCredentialsOnce(
  wc: WebContents,
  opts: {
    projectId: string
    targetServiceAccount: string
    displayName: string
  }
): Promise<CredentialsCreateKeyOutcome> {
  if (wc.isDestroyed()) {
    return {
      ok: false,
      writeSubmitted: false,
      submittedDisplayName: opts.displayName,
      outcome: 'error',
      detail: '任务标签页已销毁'
    }
  }

  const nameLit = JSON.stringify(opts.displayName.trim().slice(0, 60) || 'Vertex API Key')
  const saLit = JSON.stringify(opts.targetServiceAccount.trim().toLowerCase())

  const raw = (await wc.executeJavaScript(`(async () => {
    const targetName = ${nameLit};
    const targetSa = ${saLit};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isDisabled = (el) =>
      Boolean(
        !el ||
          el.disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('mat-button-disabled') ||
          el.classList.contains('mdc-button--disabled') ||
          el.classList.contains('mdc-list-item--disabled')
      );
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();
    const setInputVal = (input, val) => {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const closeOpenDrawersCleanly = async () => {
      for (let i = 0; i < 2; i += 1) {
        const cancelBtn = [...document.querySelectorAll('.cdk-overlay-container button, cfc-panel button')]
          .filter(isVis)
          .reverse()
          .find((b) => /^(?:取消|cancel|关闭|close)$/i.test(labelOf(b)));
        if (cancelBtn && !isDisabled(cancelBtn)) {
          cancelBtn.click();
          await sleep(400);
        } else {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(300);
        }
      }
    };
    const classifyErrorText = (text) => {
      const t = (text || '').toLowerCase();
      // 严禁把表单自带的静态说明「受组织政策约束 / subject to organization policies」误判为报错！
      if (
        t.includes('disableserviceaccountapikeycreation') ||
        /组织政策不允许|組織政策不允許|违反.*组织政策|違反.*組織政策|organization policy does not allow|violates.*organization policy|blocked by.*organization policy|block service account api key bindings|allowedservices/.test(
          t
        )
      ) {
        return 'policy_blocked';
      }
      if (
        /bindapikey|serviceaccountapikeybinding|iam\\.serviceaccounts\\.bind|service account.*binding|绑定.*服务账号.*权限|无法绑定服务账号/.test(t)
      ) {
        return 'iam_missing_sa_binding';
      }
      if (/iam\\.serviceaccounts\\.list|查看.*服务账号|list service accounts/.test(t)) {
        return 'iam_missing_sa_viewer';
      }
      if (/serviceusage\\.services\\.list|list.*services|服务使用/.test(t)) {
        return 'iam_missing_service_usage_viewer';
      }
      if (/apikeys\\.keys\\.create|api\\s*keys\\s*admin|创建.*api\\s*密钥.*权限/.test(t)) {
        return 'iam_missing_api_keys_admin';
      }
      if (/permission_denied|permission denied|does not have permission|没有足够的权限|您无权|無權/.test(t)) {
        return 'iam_missing_generic';
      }
      return null;
    };

    // 1. 点击顶部「创建凭证 / Create credentials」
    const createCredBtns = [...document.querySelectorAll('button, a[role="button"], [role="button"]')]
      .filter(isVis)
      .filter((el) => /(?:^|\\s)(?:\\+?\\s*)?(?:创建凭[证据]|建立憑證|create\\s*credentials)(?:\\s|$)/i.test(labelOf(el) + ' ' + (el.getAttribute('aria-label') || '')));
    const topCredBtns = createCredBtns.filter((b) => !createCredBtns.some((o) => o !== b && o.contains(b)));
    if (topCredBtns.length === 0) {
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'dom_changed', detail: '凭证页未找到「创建凭证 / Create credentials」按钮' };
    }
    if (topCredBtns.length > 1) {
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'ambiguous', detail: '凭证页匹配到多个「创建凭证」按钮' };
    }
    if (isDisabled(topCredBtns[0])) {
      const tip = topCredBtns[0].getAttribute('cfciamnopermissiontooltip') || topCredBtns[0].getAttribute('cfciamcheck') || '「创建凭证」按钮被禁用（可能缺少 API Keys Admin）';
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'iam_missing_api_keys_admin', detail: tip };
    }

    topCredBtns[0].click();
    await sleep(950);

    // 2. 在下拉菜单中选择「API 密钥 / API key」
    const menuItems = [...document.querySelectorAll('a.mat-mdc-menu-item, button.mat-mdc-menu-item, [role="menuitem"]')]
      .filter(isVis)
      .filter((el) => /^api\\s*(?:密钥|金鑰|key)(?:\\s|\\.|·|$)/i.test(labelOf(el)));
    if (menuItems.length === 0) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'dom_changed', detail: '「创建凭证」菜单中未找到「API 密钥」入口' };
    }
    const apiKeyItem = menuItems[0];
    if (isDisabled(apiKeyItem)) {
      const tip = (apiKeyItem.getAttribute('cfciamnopermissiontooltip') || apiKeyItem.getAttribute('title') || labelOf(apiKeyItem)).trim();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const cls = classifyErrorText(tip) || 'iam_missing_api_keys_admin';
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: cls, detail: tip || '「API 密钥」菜单项不可点击' };
    }

    apiKeyItem.click();

    // 等待「创建 API 密钥」侧滑表单挂载（最多 5.5 秒）
    let nameInput = null;
    let apiSelect = null;
    for (let w = 0; w < 14; w += 1) {
      await sleep(400);
      nameInput = [...document.querySelectorAll('input[name="displayName"]')].find(isVis) || null;
      apiSelect = [...document.querySelectorAll('cfc-select')].filter(isVis).find((s) =>
        /api/i.test((s.getAttribute('aria-label') || '') + ' ' + labelOf(s))
      ) || null;
      if (nameInput && apiSelect) break;
    }
    if (!nameInput || !apiSelect) {
      const pageErr = classifyErrorText((document.body?.innerText || '').slice(0, 8000));
      if (pageErr) {
        return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: pageErr, detail: '点击「API 密钥」后受权限或组织策略拦截' };
      }
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'dom_changed', detail: '未检测到「创建 API 密钥」表单（缺少名称输入框或 API 限制选择器）' };
    }

    // 3. 填写唯一名称（Google 2026 表单必填项）
    setInputVal(nameInput, targetName);
    await sleep(450);

    // 4. 打开「选择 API 限制」并选中 Agent Platform API（aiplatform.googleapis.com）
    const apiTrigger = apiSelect.querySelector('[role="combobox"], button, .cfc-select-trigger') || apiSelect;
    if (isDisabled(apiSelect) || isDisabled(apiTrigger)) {
      await closeOpenDrawersCleanly();
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'iam_missing_service_usage_viewer', detail: '「选择 API 限制」控件不可用（请核对 Service Usage Viewer 权限）' };
    }
    apiTrigger.click();

    // 等待选项浮层加载（最多 4.5 秒）
    let allOptions = [];
    for (let w = 0; w < 11; w += 1) {
      await sleep(400);
      allOptions = [...document.querySelectorAll('.cdk-overlay-container mat-option, .cdk-overlay-container cfc-option, .cdk-overlay-container [role="option"]')].filter(isVis);
      if (allOptions.length > 0) break;
    }

    const overlayTextBefore = (document.querySelector('.cdk-overlay-container')?.innerText || '').slice(0, 4000);
    if (allOptions.length === 0) {
      const errCls = classifyErrorText(overlayTextBefore) || 'iam_missing_service_usage_viewer';
      await closeOpenDrawersCleanly();
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: errCls, detail: '「选择 API 限制」未能加载已启用 API 列表（通常缺少 Service Usage Viewer 权限）' };
    }

    const findAgentApiOption = () => {
      const opts = [...document.querySelectorAll('.cdk-overlay-container mat-option, .cdk-overlay-container cfc-option, .cdk-overlay-container [role="option"]')].filter(isVis);
      return (
        opts.find((el) => /^agent\\s*platform\\s*api$/i.test(labelOf(el))) ||
        opts.find((el) => /^vertex\\s*ai\\s*api$/i.test(labelOf(el))) ||
        opts.find((el) => /agent\\s*platform\\s*api|aiplatform\\.googleapis\\.com/i.test(labelOf(el))) ||
        null
      );
    };

    let agentOpt = findAgentApiOption();
    if (!agentOpt) {
      const filterInput = [...document.querySelectorAll('.cdk-overlay-container input')].filter(isVis).find((i) => {
        const meta = ((i.getAttribute('placeholder') || '') + ' ' + (i.getAttribute('aria-label') || '')).toLowerCase();
        return /过滤|篩選|filter|search/.test(meta);
      });
      if (filterInput) {
        setInputVal(filterInput, 'Agent Platform API');
        await sleep(800);
        agentOpt = findAgentApiOption();
        if (!agentOpt) {
          setInputVal(filterInput, 'Vertex AI API');
          await sleep(800);
          agentOpt = findAgentApiOption();
        }
      }
    }

    if (!agentOpt) {
      await closeOpenDrawersCleanly();
      return {
        ok: false,
        writeSubmitted: false,
        submittedDisplayName: targetName,
        outcome: 'api_not_enabled',
        detail: '已启用 API 列表中未找到 Agent Platform API（aiplatform.googleapis.com），请确认项目已启用该 API 且当前账号具备 Service Usage Viewer'
      };
    }

    if (isDisabled(agentOpt)) {
      const optTip = (agentOpt.getAttribute('title') || agentOpt.getAttribute('cfciamnopermissiontooltip') || '').trim();
      await closeOpenDrawersCleanly();
      const cls = classifyErrorText(optTip + ' ' + overlayTextBefore) || 'policy_blocked';
      return {
        ok: false,
        writeSubmitted: false,
        submittedDisplayName: targetName,
        outcome: cls,
        detail: optTip || 'Agent Platform API 选项处于禁用态（可能受组织策略或权限限制）'
      };
    }

    agentOpt.click();
    await sleep(600);

    // 点击 API 限制浮层里的「确定 / OK」
    const okBtn = [...document.querySelectorAll('.cdk-overlay-container button')]
      .filter(isVis)
      .find((b) => /^(?:确定|確定|ok|apply|应用)$/i.test(labelOf(b)));
    if (!okBtn || isDisabled(okBtn)) {
      await closeOpenDrawersCleanly();
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'dom_changed', detail: '选择 Agent Platform API 后未找到可用的「确定 / OK」按钮' };
    }
    okBtn.click();

    // 5. 等待动态展开的「服务账号 *」（apis-service-account-selector）
    let saSelector = null;
    let chooseSaBtn = null;
    for (let w = 0; w < 12; w += 1) {
      await sleep(350);
      saSelector = document.querySelector('apis-service-account-selector');
      if (saSelector && isVis(saSelector)) {
        chooseSaBtn = [...saSelector.querySelectorAll('button, [role="button"]')]
          .filter(isVis)
          .find((b) => /选择服务账号|選取服務帳戶|select\\s*(?:a\\s*)?service\\s*account|更改|change/i.test(labelOf(b))) || null;
        if (chooseSaBtn) break;
      }
    }

    if (!saSelector || !chooseSaBtn) {
      await closeOpenDrawersCleanly();
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'dom_changed', detail: '选择 Agent Platform API 后未出现「选择服务账号」控件' };
    }

    // 检查按钮是否因缺少 iam.serviceAccounts.list（Service Account Viewer）被禁用
    if (isDisabled(chooseSaBtn)) {
      const tip =
        chooseSaBtn.getAttribute('cfciamnopermissiontooltip') ||
        chooseSaBtn.getAttribute('cfciamcheck') ||
        '「选择服务账号」按钮已禁用（缺少 iam.serviceAccounts.list / Service Account Viewer）';
      await closeOpenDrawersCleanly();
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'iam_missing_sa_viewer', detail: tip };
    }

    chooseSaBtn.click();

    // 等待嵌套服务账号选择器表格加载目标 vertex-express 行（最多 5 秒）
    let targetSaRow = null;
    let saPickerRows = [];
    for (let w = 0; w < 12; w += 1) {
      await sleep(420);
      saPickerRows = [...document.querySelectorAll('.cdk-overlay-container tr[role="row"], .cdk-overlay-container tr')].filter(isVis);
      targetSaRow = saPickerRows.find((tr) => (tr.innerText || '').toLowerCase().includes(targetSa)) || null;
      if (targetSaRow) break;
    }

    if (!targetSaRow) {
      const pickerText = (document.querySelector('.cdk-overlay-container')?.innerText || '').slice(0, 4000);
      const errCls = classifyErrorText(pickerText);
      await closeOpenDrawersCleanly();
      if (errCls) {
        return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: errCls, detail: '无法列出项目服务账号（请检查 Service Account Viewer 权限）' };
      }
      return {
        ok: false,
        writeSubmitted: false,
        submittedDisplayName: targetName,
        outcome: 'vertex_express_sa_missing',
        detail: '服务账号选择器中未找到目标服务账号 ' + targetSa
      };
    }

    // 选中目标 vertex-express 行的单选框并点击「选择 / Select」
    const rowRadio =
      targetSaRow.querySelector('input[type="radio"]') ||
      targetSaRow.querySelector('mat-radio-button, [role="radio"], .mdc-radio');
    if (rowRadio && isDisabled(rowRadio)) {
      await closeOpenDrawersCleanly();
      return {
        ok: false,
        writeSubmitted: false,
        submittedDisplayName: targetName,
        outcome: 'iam_missing_sa_binding',
        detail: '目标服务账号 ' + targetSa + ' 不可选（请核对该服务账号上的 Service Account API Key Binding Admin 权限）'
      };
    }
    if (rowRadio) rowRadio.click();
    else (targetSaRow.querySelector('td') || targetSaRow).click();

    let selectConfirmBtn = null;
    for (let w = 0; w < 6; w += 1) {
      await sleep(300);
      const btns = [...document.querySelectorAll('.cdk-overlay-container button')]
        .filter(isVis)
        .filter((b) => /^(?:选择|選取|select)$/i.test(labelOf(b)));
      selectConfirmBtn = btns[btns.length - 1] || null;
      if (selectConfirmBtn && !isDisabled(selectConfirmBtn)) break;
    }
    if (!selectConfirmBtn || isDisabled(selectConfirmBtn)) {
      await closeOpenDrawersCleanly();
      return {
        ok: false,
        writeSubmitted: false,
        submittedDisplayName: targetName,
        outcome: 'iam_missing_sa_binding',
        detail: '选中 ' + targetSa + ' 后「选择」按钮未变为可用（请检查该服务账号绑定权限）'
      };
    }
    selectConfirmBtn.click();
    await sleep(1000);

    // 核对服务账号确实已绑定到表单
    const saCompText = (document.querySelector('apis-service-account-selector')?.innerText || '').toLowerCase();
    if (!saCompText.includes(targetSa)) {
      await closeOpenDrawersCleanly();
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'dom_changed', detail: '确认服务账号后表单未显示已绑定 ' + targetSa };
    }

    // 6. 定位唯一的「创建 / Create」提交按钮（严格检查表单就绪后再点一次）
    const drawerRoot =
      saSelector.closest('.cdk-overlay-pane, cfc-panel, mat-drawer, form') || document.body;
    const submitBtns = [...drawerRoot.querySelectorAll('button')]
      .filter(isVis)
      .filter((b) => /^(?:创建|建立|create)$/i.test(labelOf(b)));
    const topSubmitBtns = submitBtns.filter((b) => !submitBtns.some((o) => o !== b && o.contains(b)));
    if (topSubmitBtns.length === 0) {
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'dom_changed', detail: '「创建 API 密钥」表单中未找到「创建 / Create」提交按钮' };
    }
    if (topSubmitBtns.length > 1) {
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: 'ambiguous', detail: '表单中匹配到多个「创建」按钮' };
    }
    const submitBtn = topSubmitBtns[0];
    if (isDisabled(submitBtn)) {
      const drawerErrText = (drawerRoot.innerText || '').slice(0, 3000);
      const cls = classifyErrorText(drawerErrText) || 'iam_missing_sa_binding';
      await closeOpenDrawersCleanly();
      return { ok: false, writeSubmitted: false, submittedDisplayName: targetName, outcome: cls, detail: '「创建」按钮不可点击（请核对组织策略或服务账号绑定权限）' };
    }

    // 7. 严格单次点击「创建」（此后 writeSubmitted = true，严禁自动重复点击）
    submitBtn.click();

    // 等待 Google 返回创建结果（最多 15 秒）：严禁读取弹窗内的 API Key 明文正文
    let dialogSeen = false;
    for (let poll = 0; poll < 30; poll += 1) {
      await sleep(500);

      // 优先检测「API 密钥已创建 / API key created」结果弹窗（绝不读明文，只识标题）
      const dialogs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVis);
      const createdDlg = dialogs.find((d) =>
        /api\\s*密钥已创建|api\\s*金鑰已建立|api\\s*key\\s*created|已创建\\s*api\\s*密钥/i.test(d.innerText || '')
      );
      if (createdDlg) {
        dialogSeen = true;
        const closeBtn = [...createdDlg.querySelectorAll('button')]
          .filter(isVis)
          .find((b) => /^(?:关闭|關閉|close|完成|done|ok)$/i.test(labelOf(b)));
        if (closeBtn && !isDisabled(closeBtn)) {
          closeBtn.click();
          await sleep(600);
        }
        return {
          ok: true,
          writeSubmitted: true,
          submittedDisplayName: targetName,
          outcome: 'submitted_ok',
          detail: 'Google 控制台已返回「API 密钥已创建」确认',
          dialogSeen
        };
      }

      // 仅检测真正的错误告警元素（alert / snackbar / mat-error / error callout / 错误弹窗），绝不误扫静态说明文字
      const errorEls = [
        ...document.querySelectorAll(
          '[role="alert"], .cfc-error-message, mat-error, .mat-mdc-form-field-error, .mat-mdc-snack-bar-container, cfc-callout[type="error"], cfc-callout.cfc-callout-error, cfc-notification-bar'
        ),
        ...dialogs.filter(
          (d) =>
            !/api\\s*密钥已创建|api\\s*key\\s*created|选择服务账号|select.*service\\s*account/i.test(
              d.innerText || ''
            ) &&
            /error|failed|denied|不允许|不允許|失败|失敗|无法|無法|权限|權限|policy|政策/i.test(
              d.innerText || ''
            )
        )
      ].filter(isVis);
      const errBlob = errorEls
        .map((e) => (e.innerText || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' | ');

      if (errBlob) {
        const errOutcome = classifyErrorText(errBlob);
        if (errOutcome) {
          return {
            ok: false,
            writeSubmitted: true,
            submittedDisplayName: targetName,
            outcome: errOutcome,
            detail: errBlob.slice(0, 220)
          };
        }
      }

      // 若创建抽屉已自动关闭且未见报错 → 已提交完成，交由凭证列表回读核对
      const stillOpen = Boolean(document.querySelector('apis-service-account-selector') && isVis(document.querySelector('apis-service-account-selector')));
      if (!stillOpen && poll >= 3) {
        return {
          ok: true,
          writeSubmitted: true,
          submittedDisplayName: targetName,
          outcome: 'submitted_ok',
          detail: '创建表单已关闭，正在凭证列表核对新密钥',
          dialogSeen: false
        };
      }
    }

    // 超时未见弹窗或报错：由调用方先回读凭证列表防重，严禁自动重试创建
    return {
      ok: true,
      writeSubmitted: true,
      submittedDisplayName: targetName,
      outcome: 'submitted_ok',
      detail: '提交已发出但等待创建弹窗超时，先回读凭证列表核对避免重复创建',
      dialogSeen: false
    };
  })()`)) as CredentialsCreateKeyOutcome

  return {
    ...raw,
    submittedDisplayName: redactSensitiveText(raw.submittedDisplayName || opts.displayName),
    detail: redactSensitiveText(raw.detail || '')
  }
}

/** Step 4 写入原语：在项目级组织策略编辑页保留已有 allowedServices 并追加目标服务（兼容 2026 托管限制条件列表参数 UI） */
export async function applyOrgPolicyServiceAppendOnce(
  wc: WebContents,
  servicesToEnsure: string[] | string
): Promise<ClickActionOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  const normalizedList = [
    ...new Set(
      (Array.isArray(servicesToEnsure) ? servicesToEnsure : [servicesToEnsure])
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^[a-z0-9-]+\.googleapis\.com$/.test(s))
    )
  ]
  if (normalizedList.length === 0) {
    return { ok: false, reason: 'error', detail: '缺少有效的 allowedServices 服务名' }
  }
  const listJson = JSON.stringify(normalizedList)

  return (await wc.executeJavaScript(`(async () => {
    const desiredServices = ${listJson};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isDisabled = (el) =>
      Boolean(
        !el ||
          el.disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('mat-button-disabled') ||
          el.classList.contains('mdc-button--disabled')
      );
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();
    const dedupNested = (list) => list.filter((b) => !list.some((o) => o !== b && o.contains(b)));
    const findButtons = (root = document) =>
      dedupNested([...root.querySelectorAll('button, a[role="button"], a.mdc-button, [role="button"]')].filter(isVisible));
    const setInputVal = (input, val) => {
      const proto =
        input.tagName === 'TEXTAREA'
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    // 1. 若还在详情页，点击「管理政策 / Manage policy」进入编辑页
    if (!/\\/edit(?:\\?|#|$)/i.test(location.href || '')) {
      const editBtns = findButtons().filter((el) =>
        /^(?:管理政策|管理策略|编辑政策|编辑策略|管理規則|manage policy|edit policy)$/i.test(labelOf(el))
      );
      if (editBtns.length >= 1) {
        if (isDisabled(editBtns[0])) {
          return { ok: false, reason: 'disabled', detail: '「管理政策」按钮不可用（缺少组织政策管理员权限）' };
        }
        editBtns[0].click();
        for (let w = 0; w < 14; w += 1) {
          await sleep(400);
          if (/\\/edit(?:\\?|#|$)/i.test(location.href || '')) break;
        }
        await sleep(900);
      }
    }

    // 等待编辑表单单选框挂载
    for (let w = 0; w < 10; w += 1) {
      const radiosNow = [...document.querySelectorAll('input[type="radio"], [role="radio"], mat-radio-button')].filter(isVisible);
      if (radiosNow.length > 0) break;
      await sleep(350);
    }

    // 2. 选择「覆盖父资源的政策 / Override parent's policy」（仅作用于当前所选项目）
    const clickRadioMatching = async (re, excludeRe = null, root = document) => {
      const radios = [...root.querySelectorAll('mat-radio-button, cfc-radio-button, [role="radio"], input[type="radio"]')].filter(isVisible);
      for (const el of radios) {
        const container = el.closest('mat-radio-button, cfc-radio-button, label, .mdc-form-field') || el.parentElement || el;
        const txt = labelOf(container);
        if (!re.test(txt)) continue;
        if (excludeRe && excludeRe.test(txt)) continue;
        const input = el.tagName === 'INPUT' ? el : container.querySelector('input[type="radio"]');
        const isCheckedNow = () =>
          Boolean(
            (input && input.checked === true) ||
              el.getAttribute('aria-checked') === 'true' ||
              container.getAttribute('aria-checked') === 'true' ||
              container.classList.contains('mat-mdc-radio-checked') ||
              container.classList.contains('mat-radio-checked')
          );
        if (!isCheckedNow()) {
          (input || el).scrollIntoView?.({ block: 'center' });
          (input || el).click();
          await sleep(300);
          if (!isCheckedNow()) {
            const lbl = container.querySelector('label') || container;
            lbl.click();
            await sleep(300);
          }
          await sleep(450);
        }
        return true;
      }
      return false;
    };

    await clickRadioMatching(/override\\s*parent|覆盖父|覆蓋父/i);

    // 等待切换「覆盖父资源的政策」后规则区域（添加规则 / 编辑规则 / 规则表单）挂载完成
    const findRuleAddBtn = () =>
      findButtons().find((el) =>
        /^(?:\\+?\\s*)?(?:添加规则|新增規則|添加政策规则|新增政策規則|add\\s*a?\\s*rule)$/i.test(labelOf(el))
      );

    const findParamInputs = (root = document) => {
      const inputs = [...root.querySelectorAll('input[type="text"], input[type="url"], input:not([type]), textarea')].filter(isVisible);
      return inputs.filter((el) => {
        if (el.closest('cfc-search-bar, [role="search"], header, nav, [role="navigation"]')) return false;
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (['search', 'checkbox', 'radio', 'hidden'].includes(t)) return false;
        const meta = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.getAttribute('name') || '',
          labelOf(el.closest('mat-form-field, .cfc-form-field, cfc-form-field, label, div') || el)
        ]
          .join(' ')
          .toLowerCase();
        if (/搜索|search|过滤|filter|条件|condition|title|标题|描述|description/.test(meta) && !/allowed|service|服务|值|value|项|item|参数|param/.test(meta)) {
          return false;
        }
        return (
          root !== document ||
          /allowedservices|allowed\\s*services|service|服务|服務|值|value|项|item|参数|param|googleapis/.test(meta) ||
          Boolean(el.closest('mat-form-field, cfc-form-field, .cfc-form-field, mat-expansion-panel, [class*="param"], [class*="rule"], form'))
        );
      });
    };

    const findAddParamBtn = (root = document) =>
      findButtons(root).find((el) =>
        !el.closest('nav, [role="navigation"], header') &&
        /^(?:\\+?\\s*)?(?:添加参数|新增參數|添加新参数|add\\s*a?\\s*parameter|add\\s*parameters?)$/i.test(labelOf(el))
      );

    const findAddItemBtn = (root = document) =>
      findButtons(root).find((el) => {
        if (el.closest('nav, [role="navigation"], header')) return false;
        const lbl = labelOf(el);
        if (/规则|規則|rule|条件|條件|condition|参数|參數|parameter/i.test(lbl)) return false;
        return /^(?:\\+?\\s*)?(?:添加(?:一个?|新)?(?:值|项|条目|政策值|服务)|新增(?:一個?|新)?(?:值|項目|項|條目|政策值|服務)|新(?:政策)?值|add\\s*(?:a\\s*)?(?:new\\s*)?(?:item|value|policy\\s*value|allowed\\s*service)|new\\s*(?:policy\\s*)?value|新增|添加|add)$/i.test(
          lbl
        );
      });

    // 定位规则卡「参数」表格中的 allowedServices 行及其最右侧 ✏️ 编辑图标按钮（兼容无 aria-label 的纯 SVG 图标按钮）
    const findAllowedServicesRow = () =>
      [...document.querySelectorAll('tr, [role="row"]')]
        .filter(isVisible)
        .find((tr) => !tr.querySelector('th, [role="columnheader"]') && /allowedservices/i.test(tr.innerText || '')) || null;

    const findAllowedServicesPencil = () => {
      const row = findAllowedServicesRow();
      if (!row) return null;
      const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"]')].filter(isVisible);
      const firstCell = cells[0] || null;
      const lastCell = cells.length >= 2 ? cells[cells.length - 1] : null;
      const isInfoEl = (el) => {
        const m = [
          metaLabelOf(el),
          el.getAttribute('data-tooltip') || '',
          el.getAttribute('mattooltip') || ''
        ]
          .join(' ')
          .toLowerCase();
        return /参数说明|说明|說明|help|info|帮助|幫助/.test(m);
      };
      if (lastCell) {
        const inLast = dedupNested(
          [...lastCell.querySelectorAll('button, a, [role="button"], [tabindex="0"], mat-icon, ace-icon, cfc-icon')].filter(isVisible)
        ).filter((el) => !isInfoEl(el));
        const btnInLast = inLast.find((el) => el.matches('button, a, [role="button"]'));
        if (btnInLast) return btnInLast;
        if (inLast.length > 0) return inLast[0];
      }
      const rowBtns = dedupNested(
        [...row.querySelectorAll('button, a, [role="button"]')].filter(isVisible)
      ).filter((el) => !isInfoEl(el) && !(firstCell && firstCell.contains(el)));
      if (rowBtns.length > 0) return rowBtns[rowBtns.length - 1];
      const editIcon = [...row.querySelectorAll('mat-icon, ace-icon, cfc-icon, svg')]
        .filter(isVisible)
        .find((ic) => !(firstCell && firstCell.contains(ic)) && !isInfoEl(ic));
      return editIcon ? editIcon.closest('button, a, [role="button"]') || editIcon : null;
    };

    // 检测点击 ✏️ 后弹出的完整参数编辑侧滑抽屉 / 弹窗（严格排除主页面「政策来源」与「新建规则」面板，不截取到内层 <form>）
    const findParamEditorOverlay = () => {
      const cands = [
        ...document.querySelectorAll(
          'mat-dialog-container, [role="dialog"], .cdk-overlay-pane cfc-panel, .cdk-overlay-pane, cfc-panel, mat-drawer'
        )
      ].filter((el) => {
        if (!isVisible(el)) return false;
        if (el.matches('[role="tooltip"], [role="menu"], [role="listbox"], .mat-mdc-tooltip-panel')) return false;
        if (el.querySelector('[role="tooltip"]') && !el.querySelector('input, textarea, mat-radio-button, cfc-radio-button')) return false;
        const txt = (el.innerText || '').trim();
        if (!txt || txt.length < 4) return false;
        if (/政策来源|policy\\s*source|继承父资源的政策|override\\s*parent|新建规则|new\\s*rule|添加条件|add\\s*condition|添加规则|add\\s*a?\\s*rule/i.test(txt)) {
          return false;
        }
        const hasControls = Boolean(
          el.querySelector('input, textarea, mat-radio-button, cfc-radio-button, [role="radio"], button')
        );
        if (!hasControls) return false;
        const inOverlay = Boolean(el.closest('.cdk-overlay-container, mat-dialog-container, [role="dialog"]'));
        if (inOverlay) {
          return /allowedservices|修改参数值|编辑参数|edit\\s*parameter|用户指定的值|用户定义|自定义|自訂|custom|默认|預設|default|添加一个值/i.test(txt);
        }
        return /修改参数值|编辑参数|edit\\s*parameter|用户指定的值|user[- ]?specified|添加一个值/i.test(txt);
      });
      const leaves = cands.filter((c) => !cands.some((o) => o !== c && c.contains(o)));
      return leaves[leaves.length - 1] || null;
    };

    // 严格只检查真实可见的规则表单控件，绝不扫描页面顶部说明文字里的 "allowedServices"！
    const hasRuleEditorOpen = () => {
      const hasEnforceRadio = [...document.querySelectorAll('mat-radio-button, cfc-radio-button, [role="radio"], input[type="radio"]')]
        .filter(isVisible)
        .some((el) => {
          const txt = labelOf(el.closest('mat-radio-button, cfc-radio-button, label, .mdc-form-field') || el.parentElement || el);
          return /^(?:开|开启|開啟|关|关闭|關閉|on|off|enforce|enforced|not\\s*enforced|强制执行|強制執行|未强制执行|未強制執行|实施|實施|未实施|未實施|启用|啟用|停用)(?:\\s*[（(].*[）)])?$/i.test(
            txt
          );
        });
      const hasSwitch = [...document.querySelectorAll('mat-slide-toggle, [role="switch"]')].some(isVisible);
      const hasCustomModeRadio = [...document.querySelectorAll('mat-radio-button, cfc-radio-button, [role="radio"], input[type="radio"]')]
        .filter(isVisible)
        .some((el) => {
          const txt = labelOf(el.closest('mat-radio-button, cfc-radio-button, label, .mdc-form-field') || el.parentElement || el);
          if (/parent|父|inherit|继承|繼承|google\\s*管理|google[- ]?managed/i.test(txt)) return false;
          return /user[- ]?defined|用户定义|使用者自訂|覆盖默认|覆蓋預設|override\\s*default|自定义|自訂|custom|allowedservices/i.test(txt);
        });
      return hasEnforceRadio || hasSwitch || hasCustomModeRadio || findParamInputs().length > 0 || Boolean(findAddParamBtn()) || Boolean(findAddItemBtn());
    };

    for (let w = 0; w < 8; w += 1) {
      if (hasRuleEditorOpen() || findRuleAddBtn()) break;
      await sleep(350);
    }

    // 3. 确保存在并展开规则编辑器：若已有折叠规则先点「编辑规则」，否则必须点击「添加规则 / Add a rule」
    if (!hasRuleEditorOpen()) {
      const editRuleBtn = findButtons().find((el) =>
        !el.closest('nav, [role="navigation"], header') &&
        /编辑规则|編輯規則|edit\\s*rule/i.test(metaLabelOf(el))
      );
      if (editRuleBtn && !isDisabled(editRuleBtn)) {
        editRuleBtn.scrollIntoView?.({ block: 'center' });
        editRuleBtn.click();
        for (let w = 0; w < 6; w += 1) {
          await sleep(350);
          if (hasRuleEditorOpen()) break;
        }
      }
    }

    if (!hasRuleEditorOpen()) {
      const addRuleBtn = findRuleAddBtn();
      if (addRuleBtn && !isDisabled(addRuleBtn)) {
        addRuleBtn.scrollIntoView?.({ block: 'center' });
        addRuleBtn.click();
        for (let w = 0; w < 10; w += 1) {
          await sleep(350);
          if (hasRuleEditorOpen()) break;
        }
      }
    }

    // 确保规则强制执行开关为「开 / 强制执行 / On / Enforced」
    await clickRadioMatching(
      /^(?:开|开启|開啟|on|enforce|enforced|强制执行|強制執行|实施|實施|启用|啟用)(?:\\s*[（(].*[）)])?$/i,
      /未强制|未強制|not\\s*enforced|未实施|未實施|停用|禁用|关|關|off/i
    );
    const enforceSwitches = [...document.querySelectorAll('mat-slide-toggle, [role="switch"]')].filter(isVisible);
    for (const sw of enforceSwitches) {
      const txt = metaLabelOf(sw.closest('mat-slide-toggle, label, div') || sw);
      if (/强制|強制|enforce|实施|實施/i.test(txt)) {
        const inp = sw.querySelector('input[type="checkbox"], button[role="switch"]') || sw;
        const isOn = Boolean(
          (inp && inp.checked === true) ||
            inp.getAttribute?.('aria-checked') === 'true' ||
            sw.getAttribute('aria-checked') === 'true' ||
            sw.classList.contains('mat-mdc-slide-toggle-checked')
        );
        if (!isOn) {
          inp.click();
          await sleep(550);
        }
      }
    }

    // 若参数区（参数 / Parameters / allowedServices）处于折叠面板状态，先展开
    const collapsedParamHeaders = [
      ...document.querySelectorAll('mat-expansion-panel-header[aria-expanded="false"], [role="button"][aria-expanded="false"], button[aria-expanded="false"]')
    ].filter((el) => !el.closest('nav, [role="navigation"], header') && isVisible(el) && /allowedservices|参数|參數|parameters?|规则|規則|rule/i.test(metaLabelOf(el)));
    for (const hdr of collapsedParamHeaders) {
      hdr.scrollIntoView?.({ block: 'center' });
      hdr.click();
      await sleep(550);
    }

    // 4. 打开「参数 → allowedServices」行最右侧 ✏️ 编辑器（或兼容旧版添加参数/自定义控件）
    let pencilClicked = false;
    let pencilInfo = 'none';
    const pencilBtn = findAllowedServicesPencil();
    if (pencilBtn && !isDisabled(pencilBtn)) {
      pencilInfo = pencilBtn.tagName.toLowerCase() + ':' + (labelOf(pencilBtn) || pencilBtn.getAttribute('aria-label') || pencilBtn.className || 'icon').toString().slice(0, 28);
      pencilBtn.scrollIntoView?.({ block: 'center' });
      await sleep(200);
      pencilBtn.click();
      pencilClicked = true;
      for (let w = 0; w < 10; w += 1) {
        await sleep(350);
        if (findParamEditorOverlay() || findParamInputs().length > 0) break;
      }
    }

    let editorRoot = findParamEditorOverlay() || document;
    const customModeRe = /user[- ]?defined|用户定义|使用者自訂|覆盖默认|覆蓋預設|override\\s*default|自定义|自訂|指定值|指定自定义|custom|specify/i;
    const customModeExcludeRe = /parent|父|inherit|继承|繼承|google\\s*管理|google[- ]?managed/i;

    for (let step = 0; step < 4; step += 1) {
      editorRoot = findParamEditorOverlay() || editorRoot;
      if (findParamInputs(editorRoot).length > 0) break;

      const addParamBtn = findAddParamBtn(editorRoot);
      if (addParamBtn && !isDisabled(addParamBtn)) {
        addParamBtn.scrollIntoView?.({ block: 'center' });
        addParamBtn.click();
        await sleep(650);
        const paramOpt = [...document.querySelectorAll('.cdk-overlay-container [role="option"], .cdk-overlay-container mat-option, .cdk-overlay-container [role="menuitem"]')]
          .filter(isVisible)
          .find((el) => /allowedservices/i.test(labelOf(el)));
        if (paramOpt) {
          paramOpt.click();
          await sleep(600);
        }
      }

      // 兼容参数编辑器内的「值类型（默认 / 自定义）」下拉框或「选择参数」下拉框
      const editorSelects = [...editorRoot.querySelectorAll('cfc-select, mat-select, [role="combobox"], button')]
        .filter((el) => !el.closest('nav, [role="navigation"], header') && isVisible(el));
      const paramDropdown = editorSelects.find((el) =>
        /^(?:选择参数|選取參數|select\\s*a?\\s*parameter|参数名称|parameter\\s*name)$/i.test(labelOf(el))
      );
      if (paramDropdown && !isDisabled(paramDropdown)) {
        paramDropdown.scrollIntoView?.({ block: 'center' });
        paramDropdown.click();
        await sleep(650);
        const paramOpt = [...document.querySelectorAll('.cdk-overlay-container [role="option"], .cdk-overlay-container mat-option, .cdk-overlay-container [role="menuitem"]')]
          .filter(isVisible)
          .find((el) => /allowedservices/i.test(labelOf(el)));
        if (paramOpt) {
          paramOpt.click();
          await sleep(600);
        } else {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
      }

      const valueTypeDropdown = editorSelects.find((el) =>
        /^(?:默认|預設|default|使用默认值|use\\s*default|值类型|值類型|value\\s*type)$/i.test(labelOf(el)) ||
        (/值类型|value\\s*type/i.test(metaLabelOf(el)) && /默认|default/i.test(labelOf(el)))
      );
      if (valueTypeDropdown && !isDisabled(valueTypeDropdown)) {
        valueTypeDropdown.scrollIntoView?.({ block: 'center' });
        valueTypeDropdown.click();
        await sleep(600);
        const customOpt = [...document.querySelectorAll('.cdk-overlay-container [role="option"], .cdk-overlay-container mat-option, .cdk-overlay-container [role="menuitem"]')]
          .filter(isVisible)
          .find((el) => customModeRe.test(labelOf(el)) && !customModeExcludeRe.test(labelOf(el)));
        if (customOpt) {
          customOpt.click();
          await sleep(650);
        } else {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
      }

      await clickRadioMatching(customModeRe, customModeExcludeRe, editorRoot);

      const customCheckboxes = [...editorRoot.querySelectorAll('mat-checkbox, input[type="checkbox"], [role="checkbox"], mat-slide-toggle, [role="switch"]')].filter(isVisible);
      for (const cb of customCheckboxes) {
        const ctn = cb.closest('mat-checkbox, mat-slide-toggle, label, .mdc-form-field, div') || cb;
        const txt = labelOf(ctn);
        if (/override\\s*default|覆盖默认|覆蓋預設|自定义|自訂|custom|allowedservices/i.test(txt)) {
          const inp = cb.tagName === 'INPUT' ? cb : ctn.querySelector('input[type="checkbox"], button[role="switch"]');
          const checked = Boolean(
            (inp && inp.checked === true) ||
              inp?.getAttribute?.('aria-checked') === 'true' ||
              cb.getAttribute('aria-checked') === 'true' ||
              cb.classList.contains('mat-mdc-slide-toggle-checked')
          );
          if (!checked) {
            (inp || cb).click();
            await sleep(600);
          }
        }
      }

      editorRoot = findParamEditorOverlay() || editorRoot;
      if (findParamInputs(editorRoot).length > 0) break;

      if (!pencilClicked) {
        const p2 = findAllowedServicesPencil();
        if (p2 && !isDisabled(p2)) {
          p2.scrollIntoView?.({ block: 'center' });
          p2.click();
          pencilClicked = true;
          await sleep(800);
          editorRoot = findParamEditorOverlay() || editorRoot;
          await clickRadioMatching(customModeRe, customModeExcludeRe, editorRoot);
        }
      }

      if (findParamInputs(editorRoot).length > 0) break;

      const paramEditBtn = findButtons(editorRoot).find((el) => {
        if (el.closest('nav, [role="navigation"], header')) return false;
        const lbl = labelOf(el);
        if (/条件|條件|condition|政策|policy/i.test(lbl)) return false;
        return /^(?:\\+?\\s*)?(?:编辑参数|編輯參數|配置参数|设置参数|edit\\s*parameters?|configure\\s*parameters?|set\\s*parameters?|编辑|編輯|edit)$/i.test(
          lbl
        );
      });
      if (paramEditBtn && !isDisabled(paramEditBtn)) {
        paramEditBtn.scrollIntoView?.({ block: 'center' });
        paramEditBtn.click();
        await sleep(750);
        editorRoot = findParamEditorOverlay() || editorRoot;
        await clickRadioMatching(customModeRe, customModeExcludeRe, editorRoot);
      }

      if (findParamInputs(editorRoot).length > 0) break;

      const addItemInit = findAddItemBtn(editorRoot);
      if (addItemInit && !isDisabled(addItemInit)) {
        addItemInit.scrollIntoView?.({ block: 'center' });
        addItemInit.click();
        await sleep(600);
      }
      if (findParamInputs(editorRoot).length > 0) break;
      await sleep(300);
    }

    // 读取表单内当前已有的服务值（兼容独立多输入框 + chip 芯片列表 + textarea）
    const readPresentServices = () => {
      const scope = findParamEditorOverlay() || editorRoot;
      const set = new Set();
      for (const inp of findParamInputs(scope)) {
        const hits = (inp.value || '').match(/[a-z0-9-]+\\.googleapis\\.com/gi) || [];
        for (const h of hits) set.add(h.toLowerCase());
      }
      const chips = [...scope.querySelectorAll('mat-chip, mat-chip-row, cfc-chip, .mdc-evolution-chip, [class*="chip"]')].filter(isVisible);
      for (const ch of chips) {
        const hits = (ch.textContent || '').match(/[a-z0-9-]+\\.googleapis\\.com/gi) || [];
        for (const h of hits) set.add(h.toLowerCase());
      }
      return set;
    };

    // 逐项填入缺失的 allowedServices（每条服务独占一个输入框或芯片；若为多行/JSON textarea 则按原格式追加）
    for (const svc of desiredServices) {
      editorRoot = findParamEditorOverlay() || editorRoot;
      if (readPresentServices().has(svc)) continue;

      let inputs = findParamInputs(editorRoot);
      let emptyInput = inputs.find((el) => el.tagName !== 'TEXTAREA' && !(el.value || '').trim());
      if (!emptyInput) {
        const addBtn = findAddItemBtn(editorRoot);
        if (addBtn && !isDisabled(addBtn)) {
          addBtn.scrollIntoView?.({ block: 'center' });
          addBtn.click();
          await sleep(550);
          inputs = findParamInputs(editorRoot);
          emptyInput = inputs.find((el) => el.tagName !== 'TEXTAREA' && !(el.value || '').trim());
        }
      }

      if (emptyInput) {
        setInputVal(emptyInput, svc);
        const isChipInput = Boolean(
          emptyInput.closest('mat-chip-grid, mat-chip-list, cfc-chip-input, [class*="chip"]') ||
            emptyInput.getAttribute('role') === 'combobox'
        );
        if (isChipInput) {
          emptyInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          emptyInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        }
        emptyInput.blur();
        await sleep(450);
        continue;
      }

      const textarea = inputs.find((el) => el.tagName === 'TEXTAREA');
      if (textarea) {
        const cur = (textarea.value || '').trim();
        let nextVal = svc;
        if (cur.startsWith('[')) {
          try {
            const arr = JSON.parse(cur);
            if (Array.isArray(arr)) {
              if (!arr.includes(svc)) arr.push(svc);
              nextVal = JSON.stringify(arr, null, 2);
            }
          } catch {
            nextVal = cur ? cur + '\\n' + svc : svc;
          }
        } else {
          nextVal = cur ? cur + '\\n' + svc : svc;
        }
        setInputVal(textarea, nextVal);
        textarea.blur();
        await sleep(450);
        continue;
      }

      const diagScope = findParamEditorOverlay() || editorRoot;
      const diagPath = (location.pathname || '').replace(/^.*orgpolicies\\//, '');
      const diagRadios = [...diagScope.querySelectorAll('mat-radio-button, cfc-radio-button, [role="radio"], input[type="radio"]')]
        .filter(isVisible)
        .map((el) => labelOf(el.closest('mat-radio-button, cfc-radio-button, label, .mdc-form-field') || el.parentElement || el).slice(0, 24))
        .filter(Boolean)
        .slice(0, 10);
      const diagSelects = [...diagScope.querySelectorAll('cfc-select, mat-select, [role="combobox"]')]
        .filter(isVisible)
        .map((el) => labelOf(el).slice(0, 24))
        .filter(Boolean)
        .slice(0, 6);
      const diagBtns = findButtons(diagScope)
        .filter((el) => !el.closest('nav, header, [role="navigation"], cfc-left-nav'))
        .map((el) => labelOf(el).slice(0, 20))
        .filter((t) => Boolean(t) && !/帮助|排序依据|结算/.test(t))
        .slice(0, 18);
      const diagInputs = [...diagScope.querySelectorAll('input, textarea')]
        .filter((el) => isVisible(el) && !el.closest('cfc-search-bar, [role="search"], header'))
        .map((el) => (el.getAttribute('type') || el.tagName.toLowerCase()) + ':' + ((el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').slice(0, 20)))
        .slice(0, 8);
      return {
        ok: false,
        reason: 'not_found',
        detail:
          '未在策略编辑页找到可写入 ' + svc + ' 的 allowedServices 输入框' +
          ' [页=' + diagPath.slice(0, 48) +
          ' | 铅笔=' + (pencilClicked ? '已点(' + pencilInfo + ')' : '未找到') +
          ' | 弹窗=' + (findParamEditorOverlay() ? '有' : '无') +
          ' | 单选=' + diagRadios.join('/') +
          ' | 下拉=' + diagSelects.join('/') +
          ' | 按钮=' + diagBtns.join('/') +
          ' | 输入=' + diagInputs.join('/') + ']'
      };
    }

    const presentAfter = readPresentServices();
    const missingAfter = desiredServices.filter((s) => !presentAfter.has(s));
    if (missingAfter.length > 0) {
      return {
        ok: false,
        reason: 'not_found',
        detail: 'allowedServices 写入后未能核实服务项：' + missingAfter.join(', ')
      };
    }

    // 5A. 若参数编辑在独立抽屉/弹窗内，点击抽屉底部的「保存 / 应用 / 确定 / 完成」并严格等待抽屉关闭且表格已写入目标服务
    const findOverlaySaveBtns = () => {
      const ov = findParamEditorOverlay();
      const pool = [];
      if (ov) pool.push(...findButtons(ov));
      const cdk = document.querySelector('.cdk-overlay-container');
      if (cdk) pool.push(...findButtons(cdk));
      // 也兼容直接挂在页面右侧的 cfc-panel / mat-drawer 脚部按钮（仅排除主表单底部「设置政策」）
      for (const p of document.querySelectorAll('cfc-panel, mat-drawer')) {
        if (!isVisible(p)) continue;
        if (/政策来源|policy\\s*source|继承父资源的政策/i.test(p.innerText || '')) continue;
        pool.push(...findButtons(p));
      }
      return dedupNested(pool).filter((el) =>
        /^(?:保存|儲存|应用|套用|确定|確定|完成|更新|save|apply|ok|done|update)$/i.test(labelOf(el))
      );
    };

    const openOverlay = findParamEditorOverlay();
    if (openOverlay) {
      let usableConfirm = findOverlaySaveBtns().filter((b) => !isDisabled(b));
      for (let w = 0; w < 6 && usableConfirm.length === 0; w += 1) {
        await sleep(350);
        usableConfirm = findOverlaySaveBtns().filter((b) => !isDisabled(b));
      }
      if (usableConfirm.length === 0) {
        const ovBtns = findButtons(openOverlay).map((b) => labelOf(b) + (isDisabled(b) ? '(禁用)' : '')).filter(Boolean).slice(0, 10);
        return {
          ok: false,
          reason: 'disabled',
          detail: '参数编辑抽屉中未找到可用的「保存」按钮 [阶段=抽屉保存 | 按钮=' + ovBtns.join('/') + ']'
        };
      }
      const btn = usableConfirm[usableConfirm.length - 1];
      btn.scrollIntoView?.({ block: 'center' });
      btn.click();
      for (let w = 0; w < 12; w += 1) {
        await sleep(350);
        if (!findParamEditorOverlay()) break;
      }
      if (findParamEditorOverlay()) {
        const errEl = [...document.querySelectorAll('mat-error, .mat-mdc-form-field-error, [role="alert"]')].filter(isVisible);
        const errTxt = errEl.map((e) => (e.innerText || '').trim()).filter(Boolean).join(' | ').slice(0, 120);
        return {
          ok: false,
          reason: 'not_found',
          detail: '点击参数抽屉「保存」后抽屉未关闭 [阶段=抽屉保存' + (errTxt ? ' | 错误=' + errTxt : '') + ']'
        };
      }
    }

    // 核对规则卡参数表 allowedServices 行已经包含全部目标服务（确保参数保存确实生效到规则卡片）
    const rowAfterParamSave = findAllowedServicesRow();
    if (rowAfterParamSave) {
      const rowLower = (rowAfterParamSave.innerText || '').toLowerCase();
      const missingInRow = desiredServices.filter((s) => !rowLower.includes(s));
      if (missingInRow.length > 0) {
        return {
          ok: false,
          reason: 'not_found',
          detail: '参数抽屉关闭后，规则参数表 allowedServices 行未显示 ' + missingInRow.join(', ') + ' [阶段=核对参数行]'
        };
      }
    }

    // 5B. 点击规则卡片底部的「完成 / Done」收起并提交该条规则
    const findRuleDoneBtn = () =>
      findButtons().find((el) =>
        !el.closest('nav, [role="navigation"], header') &&
        /^(?:完成|done|应用|套用|apply|确定|確定|ok)$/i.test(labelOf(el))
      );
    for (let c = 0; c < 3; c += 1) {
      const doneBtn = findRuleDoneBtn();
      if (!doneBtn) break;
      if (isDisabled(doneBtn)) {
        await sleep(450);
        continue;
      }
      doneBtn.scrollIntoView?.({ block: 'center' });
      doneBtn.click();
      await sleep(750);
    }

    // 6. 点击页面底部「设置政策 / Set policy」提交一次（绝不在存在「设置政策」时误点其它「保存」按钮）
    const findExplicitSetPolicyBtns = () =>
      findButtons().filter((el) => /^(?:设置政策|設定政策|set\\s*policy)$/i.test(labelOf(el)));
    const findFallbackSaveBtns = () =>
      findButtons().filter((el) => /^(?:保存|儲存|save)$/i.test(labelOf(el)));
    const getPolicySubmitBtns = () => {
      const explicit = findExplicitSetPolicyBtns();
      return explicit.length > 0 ? explicit : findFallbackSaveBtns();
    };

    let saveBtns = getPolicySubmitBtns();
    let usableSaves = saveBtns.filter((b) => !isDisabled(b));
    for (let w = 0; w < 8 && usableSaves.length === 0; w += 1) {
      await sleep(450);
      saveBtns = getPolicySubmitBtns();
      usableSaves = saveBtns.filter((b) => !isDisabled(b));
    }
    if (saveBtns.length === 0) {
      return { ok: false, reason: 'not_found', detail: '未找到策略提交按钮（设置政策 / Set policy） [阶段=提交政策]' };
    }
    if (usableSaves.length === 0) {
      const remDone = findRuleDoneBtn();
      const errTxt = [...document.querySelectorAll('mat-error, .mat-mdc-form-field-error, [role="alert"]')]
        .filter(isVisible)
        .map((e) => (e.innerText || '').trim())
        .filter(Boolean)
        .join(' | ')
        .slice(0, 120);
      return {
        ok: false,
        reason: 'disabled',
        detail:
          '「设置政策」按钮仍处于禁用状态 [阶段=提交政策 | 仍有完成按钮=' +
          (remDone ? '是' : '否') +
          (errTxt ? ' | 错误=' + errTxt : '') +
          ']'
      };
    }

    const finalSave = usableSaves[usableSaves.length - 1];
    finalSave.scrollIntoView?.({ block: 'center' });
    await sleep(200);
    finalSave.click();

    // 等待 Google Cloud 实际完成策略 RPC 提交并离开 /edit（最多 15 秒）；期间自动单次确认二次弹窗，并捕获报错提示
    let confirmDlgClicked = false;
    let leftEditPage = false;
    let savedToastSeen = false;
    for (let w = 0; w < 36; w += 1) {
      await sleep(420);
      if (!/\\/edit(?:\\?|#|$)/i.test(location.href || '')) {
        leftEditPage = true;
        break;
      }

      // 若弹出二次确认弹窗（如「确认设置政策」），仅单次确认
      if (!confirmDlgClicked) {
        const confirmDlgs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVisible);
        if (confirmDlgs.length === 1) {
          const dlgBtns = findButtons(confirmDlgs[0]).filter((el) =>
            /^(?:设置政策|設定政策|确认|確認|确定|確定|继续|繼續|保存|儲存|set\\s*policy|confirm|continue|ok|save)$/i.test(
              labelOf(el)
            )
          );
          const usableDlgBtns = dlgBtns.filter((b) => !isDisabled(b));
          if (usableDlgBtns.length >= 1) {
            usableDlgBtns[usableDlgBtns.length - 1].click();
            confirmDlgClicked = true;
            await sleep(600);
            continue;
          }
        }
      }

      const snackbars = [...document.querySelectorAll('.mat-mdc-snack-bar-container, cfc-notification-bar, [role="status"], [role="alert"]')]
        .filter(isVisible)
        .map((e) => (e.innerText || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      const snackText = snackbars.join(' | ');
      if (/已更新政策|已设置政策|已保存|policy\\s*(?:updated|saved|set)/i.test(snackText)) {
        savedToastSeen = true;
        break;
      }
      if (/失败|失敗|无法|無法|错误|錯誤|无权|無權|permission|denied|failed|error|invalid/i.test(snackText)) {
        return {
          ok: false,
          reason: 'error',
          detail: '提交「设置政策」后 Google 返回报错：' + snackText.slice(0, 180)
        };
      }
    }

    if (!leftEditPage && !savedToastSeen) {
      const dlgInfo = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')]
        .filter(isVisible)
        .map((d) => (d.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80))
        .join(' ; ');
      const curBtns = findButtons()
        .filter((el) => !el.closest('nav, header, [role="navigation"], cfc-left-nav'))
        .map((el) => labelOf(el) + (isDisabled(el) ? '(禁用)' : ''))
        .filter((t) => Boolean(t) && !/帮助|排序依据|结算/.test(t))
        .slice(0, 14);
      return {
        ok: false,
        reason: 'not_found',
        detail:
          '已点击「设置政策」但 15 秒内未离开编辑页 [阶段=等待提交生效' +
          (dlgInfo ? ' | 弹窗=' + dlgInfo : '') +
          ' | 按钮=' + curBtns.join('/') + ']'
      };
    }

    return { ok: true };
  })()`)) as ClickActionOutcome
}

/** Step 5 写入原语：在项目的官方 API 密钥页单次点击「创建 API 密钥」（严格点击一次，绝不自动重试） */
export async function clickCreateApiKeyOnce(wc: WebContents): Promise<ClickActionOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }

  return (await wc.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();

    const findCreateBtns = () => {
      const raw = [...document.querySelectorAll('button, a[role="button"], [role="button"]')]
        .filter(isVisible)
        .filter((el) =>
          /^(?:\\+?\\s*)?(?:创建\\s*api\\s*密钥|建立\\s*api\\s*金鑰|create\\s*api\\s*key)$/i.test(labelOf(el))
        );
      return raw.filter((b) => !raw.some((o) => o !== b && o.contains(b)));
    };

    const btns = findCreateBtns();
    if (btns.length === 0) {
      return { ok: false, reason: 'not_found', detail: '未找到「创建 API 密钥」按钮' };
    }
    if (btns.length > 1) {
      return { ok: false, reason: 'ambiguous', detail: '页面匹配到多个「创建 API 密钥」按钮' };
    }
    const target = btns[0];
    if (target.disabled || target.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '「创建 API 密钥」按钮当前不可点击' };
    }
    target.click();

    // 若点击后弹出二次确认对话框（含「创建 / Create」提交按钮），单次确认提交；若直接弹出「API 密钥已创建」则等待稳定后返回
    for (let w = 0; w < 10; w += 1) {
      await sleep(450);
      const dialogs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVisible);
      if (dialogs.length === 1) {
        const dlgText = dialogs[0].innerText || '';
        if (/api\\s*密钥已创建|api\\s*金鑰已建立|api\\s*key\\s*created/i.test(dlgText)) {
          break;
        }
        const dialogConfirmBtns = [...dialogs[0].querySelectorAll('button')]
          .filter(isVisible)
          .filter((el) => /^(?:创建|建立|create|确认|confirm)$/i.test(labelOf(el)));
        if (dialogConfirmBtns.length === 1 && !dialogConfirmBtns[0].disabled) {
          dialogConfirmBtns[0].click();
          await sleep(1200);
          break;
        }
      }
    }
    return { ok: true };
  })()`)) as ClickActionOutcome
}

/**
 * Step 2 清理原语：在用户确认后，前往项目设置页（/iam-admin/settings?project=<pid>）输入完整项目 ID 关闭删除该违规项目
 * 严格防护：
 * 1. 绝不误点顶部结算横幅的「关闭」按钮；
 * 2. 必须弹出确认弹窗且弹窗正文中明确包含目标 projectId，才填入 projectId 并单次点击关闭确认。
 */
export async function shutDownProjectOnce(
  wc: WebContents,
  projectId: string
): Promise<ProjectShutdownOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  if (!isValidProjectId(projectId)) return { ok: false, reason: 'error', detail: '项目 ID 非法' }
  const pidLit = JSON.stringify(projectId.trim())

  return (await wc.executeJavaScript(`(async () => {
    const targetPid = ${pidLit};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isDisabled = (el) =>
      Boolean(
        !el ||
          el.disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('mat-button-disabled') ||
          el.classList.contains('mdc-button--disabled')
      );
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const setInputVal = (input, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    // 等待项目设置页主体渲染
    for (let w = 0; w < 12; w += 1) {
      const txt = document.body?.innerText || '';
      if (txt.includes(targetPid) || /项目设置|專案設定|project\\s*settings|待删除|pending\\s*deletion/i.test(txt)) break;
      await sleep(400);
    }

    const bodyText = (document.body?.innerText || '').slice(0, 14000);
    if (/(?:已被?(?:标记为|標記為|安排)?)?待[删刪]除|计划于|pending\\s*deletion|scheduled\\s*to\\s*be\\s*deleted|marked\\s*for\\s*deletion|恢复此项目|恢復此專案|restore\\s*this\\s*project/i.test(bodyText)) {
      return { ok: true, alreadyPendingDelete: true, detail: '项目 ' + targetPid + ' 已处于待删除状态' };
    }
    if (/you do not have sufficient permissions|insufficient permissions|permission denied|您没有足够的权限|无权访问/i.test(bodyText)) {
      return { ok: false, reason: 'permission_denied', detail: '当前账号无权关闭删除项目 ' + targetPid };
    }

    // 定位页面工具栏的「关闭 / Shut down」按钮（严禁误点顶部结算通知横幅里的「关闭」）
    const allBtns = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const dedupBtns = allBtns.filter((b) => !allBtns.some((o) => o !== b && o.contains(b)));
    const isInBanner = (el) => {
      if (el.closest('cfc-notification-bar, .cfc-notification-bar, [role="alert"], .cfc-message-bar, cfc-callout, header, nav, [role="navigation"]')) {
        return true;
      }
      const pText = (el.parentElement?.parentElement?.innerText || '').slice(0, 260);
      return /结算账号|产生费用|learn\\s*more|查看费用|billing\\s*account/i.test(pText);
    };
    const shutdownBtns = dedupBtns.filter((el) => {
      if (isInBanner(el)) return false;
      return /^(?:关闭|關閉|关闭项目|關閉專案|停用|删除项目|刪除專案|shut\\s*down|delete\\s*project)$/i.test(labelOf(el));
    });

    if (shutdownBtns.length === 0) {
      return { ok: false, reason: 'not_found', detail: '项目 ' + targetPid + ' 设置页未找到「关闭 / Shut down」按钮' };
    }
    const targetBtn =
      shutdownBtns.find((el) => Boolean(el.closest('cfc-action-bar, .cfc-action-bar, [class*="action-bar"], [class*="toolbar"]'))) ||
      shutdownBtns[0];
    if (isDisabled(targetBtn)) {
      return { ok: false, reason: 'disabled', detail: '项目 ' + targetPid + ' 的「关闭」按钮不可点击（可能缺少项目 Owner 权限）' };
    }

    targetBtn.scrollIntoView?.({ block: 'center' });
    targetBtn.click();

    // 等待二次确认弹窗并严格校验弹窗中包含目标 targetPid
    let dlg = null;
    for (let w = 0; w < 12; w += 1) {
      await sleep(350);
      const dlgs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVisible);
      dlg = dlgs.find((d) => (d.innerText || '').includes(targetPid)) || null;
      if (dlg) break;
    }
    if (!dlg) {
      return { ok: false, reason: 'not_found', detail: '点击「关闭」后未弹出包含项目 ID ' + targetPid + ' 的删除确认弹窗' };
    }

    const input = [...dlg.querySelectorAll('input[type="text"], input:not([type])')].filter(isVisible)[0];
    if (!input) {
      return { ok: false, reason: 'not_found', detail: '删除确认弹窗中未找到项目 ID 输入框' };
    }
    setInputVal(input, targetPid);
    await sleep(450);

    // 确认按钮解锁后单次点击关闭/删除
    let confirmBtn = null;
    for (let w = 0; w < 8; w += 1) {
      const cBtns = [...dlg.querySelectorAll('button')]
        .filter(isVisible)
        .filter((b) => /^(?:关闭|關閉|停用|删除|刪除|确认关闭|仍然关闭|强制关闭|shut\\s*down(?:\\s*anyway|\\s*project)?|delete(?:\\s*project)?|confirm)$/i.test(labelOf(b)));
      confirmBtn = cBtns.find((b) => !isDisabled(b)) || null;
      if (confirmBtn) break;
      await sleep(300);
    }
    if (!confirmBtn) {
      return { ok: false, reason: 'disabled', detail: '填入项目 ID ' + targetPid + ' 后确认关闭按钮仍不可点击' };
    }
    confirmBtn.click();

    // 等待弹窗关闭或出现待删除提示（最多 10 秒）
    for (let w = 0; w < 22; w += 1) {
      await sleep(450);
      const openDlgs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVisible);
      if (openDlgs.length === 0) return { ok: true, detail: '已提交关闭删除异常项目 ' + targetPid };
      const errTxt = [...openDlgs[0].querySelectorAll('mat-error, [role="alert"], .cfc-error-message')]
        .filter(isVisible)
        .map((e) => (e.innerText || '').trim())
        .filter(Boolean)
        .join(' | ');
      if (errTxt) {
        return { ok: false, reason: 'error', detail: '删除项目 ' + targetPid + ' 失败：' + errTxt.slice(0, 140) };
      }
    }
    return { ok: true, detail: '已提交关闭删除违规项目 ' + targetPid };
  })()`)) as ProjectShutdownOutcome
}

/**
 * Step 3B 原语：在「Gemini 平台 → API 密钥」页面打开「启用 API」弹窗，检查所有平台 API 状态：
 * - 若老号全部已启用（未启用数 = 0 或按钮禁用）：点「取消」关闭弹窗直接通过；
 * - 若新号存在任意未启用 API：点击弹窗右下角「启用」一键全部启用，并轮询等待全部启用完成。
 */
export async function ensureGeminiPlatformAllApisEnabledOnce(
  wc: WebContents
): Promise<EnableAllApisOutcome> {
  if (wc.isDestroyed()) return { ok: false, state: 'error', reason: 'error', detail: '标签页已销毁' }

  return (await wc.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isDisabled = (el) =>
      Boolean(
        !el ||
          el.disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('mat-button-disabled') ||
          el.classList.contains('mdc-button--disabled')
      );
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const findButtons = (root = document) => {
      const list = [...root.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
      return list.filter((b) => !list.some((o) => o !== b && o.contains(b)));
    };

    // 1. 查找下方卡片里的「启用 API / Enable APIs」入口按钮（兼容英文/中文/浏览器翻译与整卡可点两种布局）
    let cardBtn = null;
    for (let w = 0; w < 12; w += 1) {
      cardBtn =
        findButtons().find(
          (el) =>
            !el.closest('nav, header, [role="navigation"]') &&
            /^(?:启用\\s*apis?|啟用\\s*apis?|启动\\s*apis?|enable\\s*apis?)$/i.test(labelOf(el))
        ) || null;
      if (!cardBtn) {
        cardBtn =
          [...document.querySelectorAll('mat-card, a, [role="button"], [tabindex="0"], section, div')]
            .filter((el) => isVisible(el) && !el.closest('nav, header, [role="navigation"]'))
            .find((el) => {
              const r = el.getBoundingClientRect();
              if (r.width > 520 || r.height > 260) return false;
              const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
              return (
                /(?:enable\\s*apis?|启用\\s*apis?|啟用\\s*apis?|启动\\s*apis?)/i.test(txt) &&
                /(?:agent\\s*development|all\\s*google\\s*cloud\\s*api|代理开发|所有\\s*google\\s*cloud\\s*api)/i.test(txt)
              );
            }) || null;
      }
      if (cardBtn) break;
      await sleep(400);
    }
    if (!cardBtn) {
      return { ok: true, state: 'card_not_present', detail: '当前页未展示「启用 API」卡片，将回退核对 Vertex AI API 状态' };
    }
    if (isDisabled(cardBtn)) {
      return { ok: true, state: 'already_all_enabled', enabledCount: 0, disabledCount: 0, detail: '「启用 API」卡片入口已就绪' };
    }

    cardBtn.scrollIntoView?.({ block: 'center' });
    await sleep(200);
    cardBtn.click();

    // 2. 等待「启用 API」弹窗挂载并加载各 API 状态；若全部已启用，点击后弹窗会闪跳消失或直接不弹出
    const findApiDialog = () =>
      [...document.querySelectorAll('mat-dialog-container, [role="dialog"], .cfc-dialog-container')]
        .filter(isVisible)
        .find((d) => /启用\\s*api|啟用\\s*api|启动\\s*api|enable\\s*api/i.test(d.innerText || '')) || null;

    const findModalEnableBtn = (modal) =>
      findButtons(modal).find((b) =>
        /^(?:启用|啟用|启动|全部启用|全部啟用|全部启动|enable|enable\\s*all)$/i.test(labelOf(b))
      ) || null;

    const countApiStatuses = (dlg) => {
      const txt = dlg.innerText || '';
      const disabledHits = txt.match(/未启用|未啟用|未启动|not\\s*enabled|\\bdisabled\\b/gi) || [];
      const inProgressTextHits = txt.match(/in\\s*progress|enabling|进行中|正在启用|正在啟用|正在启动|启用中|啟用中/gi) || [];
      const spinnerCount = [...dlg.querySelectorAll('mat-spinner, [role="progressbar"], .mat-mdc-progress-spinner')].filter(isVisible).length;
      const scrubbed = txt.replace(/not\\s*enabled|未启用|未啟用|未启动/gi, '');
      const enabledHits = scrubbed.match(/已启用|已啟用|已启动|\\benabled\\b/gi) || [];
      return {
        disabledCount: disabledHits.length,
        inProgressCount: Math.max(inProgressTextHits.length, spinnerCount),
        enabledCount: enabledHits.length
      };
    };

    const checkDialogError = (dlgText) => {
      if (/billing\\s*must\\s*be\\s*enabled|enable\\s*billing|link\\s*a\\s*billing\\s*account|需要启用结算|必须启用结算|关联结算账号|结算账号已停用/i.test(dlgText)) {
        return { reason: 'billing_restricted', detail: '一键启用全部 API 提示需要启用或关联结算账号' };
      }
      if (/permission\\s*denied|does\\s*not\\s*have\\s*permission|you\\s*do\\s*not\\s*have\\s*sufficient\\s*permissions|没有足够的权限|无权/i.test(dlgText)) {
        return { reason: 'permission_denied', detail: '当前账号缺少启用项目 API 的权限' };
      }
      return null;
    };

    let dlg = null;
    let sawDialog = false;
    let counts = { disabledCount: 0, inProgressCount: 0, enabledCount: 0 };
    for (let w = 0; w < 18; w += 1) {
      await sleep(220);
      const cur = findApiDialog();
      if (cur) {
        sawDialog = true;
        dlg = cur;
        counts = countApiStatuses(cur);
        const btn = findModalEnableBtn(cur);
        if ((btn && !isDisabled(btn)) || counts.disabledCount > 0 || counts.inProgressCount > 0) {
          break;
        }
        if (counts.enabledCount > 0 && w >= 6) {
          break;
        }
      } else if (sawDialog) {
        // 弹窗刚闪现即自动消失：Google 判定全部 API 已启用（闪跳关闭）
        return {
          ok: true,
          state: 'already_all_enabled',
          enabledCount: counts.enabledCount,
          disabledCount: 0,
          detail: '点击「启用 API」后弹窗闪跳关闭，确认全部 API 均已启用'
        };
      }
    }

    if (!dlg) {
      // 点击了可用的「启用 API」按钮但未停留弹窗：说明全部 API 已启用（闪跳速度快于轮询）
      const pageErr = checkDialogError((document.body?.innerText || '').slice(0, 6000));
      if (pageErr) {
        return { ok: false, state: 'error', reason: pageErr.reason, detail: pageErr.detail };
      }
      return {
        ok: true,
        state: 'already_all_enabled',
        enabledCount: 0,
        disabledCount: 0,
        detail: '点击「启用 API」后未出现待启用清单弹窗，视为全部 API 已启用'
      };
    }

    const closeModal = async (modal) => {
      const closeBtn = findButtons(modal).find((b) =>
        /^(?:取消|关闭|關閉|完成|cancel|close|done)$/i.test(labelOf(b))
      );
      if (closeBtn && !isDisabled(closeBtn)) {
        closeBtn.click();
        await sleep(450);
      } else {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(350);
      }
    };

    const initErr = checkDialogError(dlg.innerText || '');
    if (initErr) {
      await closeModal(dlg);
      return { ok: false, state: 'error', reason: initErr.reason, detail: initErr.detail };
    }

    const modalEnableBtn = findModalEnableBtn(dlg);
    let clickedEnable = false;

    if (modalEnableBtn && !isDisabled(modalEnableBtn)) {
      // 3A. 存在未启用项且右下角「启用 / Enable」按钮可点：直接点击一键全部启用
      modalEnableBtn.scrollIntoView?.({ block: 'center' });
      modalEnableBtn.click();
      clickedEnable = true;
    } else if (counts.inProgressCount > 0) {
      // 3B. 已处于「In progress / 进行中」批量启用状态：继续等待全部完成，绝不提前关闭弹窗
      clickedEnable = true;
    } else {
      // 3C. 既无待启用项也无进行中项，且启用按钮置灰：全部 API 均已启用，关闭弹窗直接放行
      await closeModal(dlg);
      return {
        ok: true,
        state: 'already_all_enabled',
        enabledCount: counts.enabledCount,
        disabledCount: 0,
        detail: 'Gemini 平台清单内全部 ' + (counts.enabledCount || '') + ' 项 API 均已启用'
      };
    }

    // 4. 轮询等待全部 API 启用完成（必须等 inProgressCount 归零或弹窗自动关闭，最多 85 秒）
    const initialDisabled = counts.disabledCount;
    let retriedClick = false;
    for (let w = 0; w < 70; w += 1) {
      await sleep(1200);
      const curDlg = findApiDialog();
      if (!curDlg) {
        return {
          ok: true,
          state: 'enabled_all_now',
          enabledCount: counts.enabledCount + initialDisabled,
          disabledCount: 0,
          detail: '已一键全部启用 Gemini / Agent Platform 所需全部 API'
        };
      }
      const dlgErr = checkDialogError(curDlg.innerText || '');
      if (dlgErr) {
        await closeModal(curDlg);
        return { ok: false, state: 'error', reason: dlgErr.reason, detail: dlgErr.detail };
      }
      const nowCounts = countApiStatuses(curDlg);
      const nowEnableBtn = findModalEnableBtn(curDlg);
      if (
        clickedEnable &&
        !retriedClick &&
        w >= 2 &&
        nowCounts.inProgressCount === 0 &&
        nowCounts.disabledCount > 0 &&
        nowEnableBtn &&
        !isDisabled(nowEnableBtn)
      ) {
        retriedClick = true;
        nowEnableBtn.click();
        continue;
      }
      if (
        nowCounts.disabledCount === 0 &&
        nowCounts.inProgressCount === 0 &&
        nowCounts.enabledCount > 0 &&
        (!nowEnableBtn || isDisabled(nowEnableBtn))
      ) {
        await closeModal(curDlg);
        return {
          ok: true,
          state: 'enabled_all_now',
          enabledCount: nowCounts.enabledCount,
          disabledCount: 0,
          detail: '已一键全部启用 Gemini / Agent Platform 全部 ' + nowCounts.enabledCount + ' 项 API'
        };
      }
    }

    const stillDlg = findApiDialog();
    if (stillDlg) await closeModal(stillDlg);
    return {
      ok: false,
      state: 'error',
      reason: 'timeout',
      detail: '等待一键全部启用 API 超时（85 秒），请稍候点「继续」复检'
    };
  })()`)) as EnableAllApisOutcome
}

/** Step 6 交付原语：在右侧 Google 原生密钥页打开该新密钥的原生详情/复制弹窗（绝不读取密钥明文） */
export async function openNativeKeyDetailOnPage(
  wc: WebContents,
  displayName: string
): Promise<boolean> {
  if (wc.isDestroyed()) return false
  const nameJson = JSON.stringify(displayName)
  return (await wc
    .executeJavaScript(`(() => {
      const targetName = ${nameJson};
      // 如果创建完成后原生密钥结果弹窗已在屏幕上展示（含 Google 原生复制按钮），直接保留它即可
      const openDialog = document.querySelector('mat-dialog-container, [role="dialog"]');
      if (openDialog && openDialog.getBoundingClientRect().width > 120) {
        return true;
      }
      // 否则在表格里点击目标密钥行内的名称链接或「显示密钥 / Show key」按钮
      const rows = [...document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"]')];
      for (const row of rows) {
        const txt = (row.textContent || '').replace(/\\s+/g, ' ');
        if (targetName && !txt.includes(targetName)) continue;
        const showBtn = [...row.querySelectorAll('button, a')].find((el) =>
          /显示密钥|顯示金鑰|show key|view key/i.test(
            (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim()
          )
        );
        if (showBtn) {
          showBtn.click();
          return true;
        }
        const link = row.querySelector('a[href*="/credentials/key/"], a[href*="/api-keys/"]');
        if (link) {
          link.click();
          return true;
        }
      }
      return false;
    })()`)
    .catch(() => false)) as boolean
}

/** Step 6A 只读探测：从 Google Cloud Key 详情页（/apis/credentials/key/<uid> 或详情面板）读取实际绑定的服务账号与非敏感元数据 */
export async function inspectApiKeyDetailPage(
  wc: WebContents,
  expectedProjectId: string
): Promise<ApiKeyDetailSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      loading: false,
      displayName: null,
      resourceId: null,
      maskedId: null,
      boundServiceAccount: null,
      restrictionText: '',
      isVertexRestricted: false
    }
  }

  const pidLit = JSON.stringify(expectedProjectId.trim().toLowerCase())
  const raw = (await wc.executeJavaScript(`(() => {
    const expectedPid = ${pidLit};
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const secretRe = /\\b(?:AIza[0-9A-Za-z_-]{16,}|AQ\\.[0-9A-Za-z._-]{20,})\\b/g;
    const scrub = (s) => (s || '').replace(secretRe, '[REDACTED]').replace(/\\s+/g, ' ').trim();
    const rawBody = (document.body?.innerText || '').slice(0, 20000);
    const bodyText = scrub(rawBody);
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));
    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|无权访问/.test(
        lowerBody
      );

    const saEmailRe = /[a-z0-9][a-z0-9._-]{0,62}@[a-z0-9.-]+\\.(?:iam\\.)?gserviceaccount\\.com/gi;
    const labeledCandidates = [];
    const linkCandidates = [];
    const generalCandidates = [];

    const addCandidate = (bucket, rawEmail) => {
      if (!rawEmail) return;
      const email = rawEmail.trim().toLowerCase();
      if (!bucket.includes(email)) bucket.push(email);
    };

    // 1. 优先从带「服务账号 / 已绑定的账号 / Bound account」语义标签的容器、表单字段、描述项或表格行提取
    const saLabelRe = /service\\s*account|服务账号|服務帳戶|服務帳號|bound\\s*(?:service|account)|已绑定的账号|已綁定的帳號|关联.*服务账号|绑定.*服务账号/i;
    const sections = document.querySelectorAll(
      'tr, [role="row"], dl, mat-form-field, .cfc-form-field, section, cfc-panel, [role="dialog"], mat-dialog-container, div'
    );
    for (const el of sections) {
      const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (txt.length === 0 || txt.length > 600) continue;
      if (!saLabelRe.test(txt)) continue;
      const hits = txt.match(saEmailRe);
      if (hits) {
        for (const h of hits) addCandidate(labeledCandidates, h);
      }
      for (const inp of el.querySelectorAll('input, textarea')) {
        const val = (inp.value || '').trim();
        const ihits = val.match(saEmailRe);
        if (ihits) {
          for (const h of ihits) addCandidate(labeledCandidates, h);
        }
      }
    }

    // 2. 扫描指向服务账号详情页的链接
    for (const a of document.querySelectorAll('a[href*="/serviceaccounts/details/"], a[href*="gserviceaccount.com"]')) {
      const combined = decodeURIComponent((a.getAttribute('href') || '') + ' ' + (a.textContent || ''));
      const hits = combined.match(saEmailRe);
      if (hits) {
        for (const h of hits) addCandidate(linkCandidates, h);
      }
    }

    // 3. 兜底扫描详情页所有表单值与文本中的服务账号邮箱
    for (const inp of document.querySelectorAll('input, textarea')) {
      const val = (inp.value || '').trim();
      const hits = val.match(saEmailRe);
      if (hits) {
        for (const h of hits) addCandidate(generalCandidates, h);
      }
    }
    const bodyHits = rawBody.match(saEmailRe);
    if (bodyHits) {
      for (const h of bodyHits) addCandidate(generalCandidates, h);
    }

    const pickBestSa = (list) => {
      if (list.length === 0) return null;
      if (list.length === 1) return list[0];
      const sameProjExpress = list.find((e) => e === 'vertex-express@' + expectedPid + '.iam.gserviceaccount.com');
      if (sameProjExpress) return sameProjExpress;
      const sameProj = list.find((e) => e.endsWith('@' + expectedPid + '.iam.gserviceaccount.com'));
      if (sameProj) return sameProj;
      return list[0];
    };

    const boundServiceAccount =
      pickBestSa(labeledCandidates) ||
      pickBestSa(linkCandidates) ||
      pickBestSa(generalCandidates);

    let resourceId = null;
    try {
      const u = new URL(href);
      const m = /\\/(?:credentials\\/key|api-keys)\\/([A-Za-z0-9._-]+)/.exec(u.pathname);
      if (m) resourceId = m[1];
    } catch {}
    if (!resourceId) {
      const uidMatch = bodyText.match(/(?:key\\s*id|密钥\\s*id|金鑰\\s*id)[:：\\s]+([0-9a-f-]{16,64})/i);
      if (uidMatch) resourceId = uidMatch[1];
    }

    let displayName = null;
    const nameInput = [...document.querySelectorAll('input[type="text"], input:not([type])')].find((el) => {
      const meta = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('name') || '') + ' ' + (el.id || '')).toLowerCase();
      return /display.?name|key.?name|名称|名稱|^name$/.test(meta) && (el.value || '').trim().length > 0;
    });
    if (nameInput) displayName = scrub(nameInput.value || '').slice(0, 120);

    const maskedMatch = bodyText.match(
      /(?:(?:AIza|AQ\\.)[A-Za-z0-9._-]{0,6}[•*…]{2,}[A-Za-z0-9_-]{2,6}|[•*]{4,}[A-Za-z0-9_-]{3,6})/
    );
    const isVertexRestricted =
      /agent\\s*platform\\s*api|gemini\\s*platform|gemini\\s*平台|vertex\\s*ai|aiplatform\\.googleapis\\.com|generative\\s*language/i.test(
        bodyText
      );
    const restrictionText = /agent\\s*platform\\s*api/i.test(bodyText)
      ? 'Agent Platform API'
      : isVertexRestricted
        ? 'Vertex AI API / aiplatform.googleapis.com'
        : '';

    const loading =
      !boundServiceAccount &&
      !accessDenied &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]')) &&
      bodyText.length < 600;

    return {
      href,
      needLogin,
      needMfa,
      accessDenied,
      loading,
      displayName,
      resourceId,
      maskedId: maskedMatch ? maskedMatch[0] : null,
      boundServiceAccount,
      restrictionText,
      isVertexRestricted
    };
  })()`)) as ApiKeyDetailSnapshot

  return {
    ...raw,
    displayName: raw.displayName ? redactSensitiveText(raw.displayName) : null,
    resourceId: raw.resourceId ? redactSensitiveText(raw.resourceId) : null,
    maskedId: raw.maskedId ? redactSensitiveText(raw.maskedId) : null,
    boundServiceAccount: isValidServiceAccountEmail(raw.boundServiceAccount)
      ? raw.boundServiceAccount.trim().toLowerCase()
      : null,
    restrictionText: redactSensitiveText(raw.restrictionText || '')
  }
}

/** Step 6A 辅助：在 /apis/credentials 列表中按资源 ID / 名称 / 脱敏标识定位原 Key 的详情页链接 */
export async function findKeyDetailOnCredentialsPage(
  wc: WebContents,
  opts: { displayName?: string | null; resourceId?: string | null; maskedId?: string | null }
): Promise<CredentialsKeyLookupResult> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      loading: false,
      matched: null
    }
  }

  const nameLit = JSON.stringify((opts.displayName || '').trim())
  const ridLit = JSON.stringify((opts.resourceId || '').trim())
  const maskLit = JSON.stringify((opts.maskedId || '').trim())

  const raw = (await wc.executeJavaScript(`(() => {
    const targetName = ${nameLit};
    const targetRid = ${ridLit};
    const targetMask = ${maskLit};
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const secretRe = /\\b(?:AIza[0-9A-Za-z_-]{16,}|AQ\\.[0-9A-Za-z._-]{20,})\\b/g;
    const scrub = (s) => (s || '').replace(secretRe, '[REDACTED]').replace(/\\s+/g, ' ').trim();
    const bodyText = scrub((document.body?.innerText || '').slice(0, 18000));
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));
    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限/.test(
        lowerBody
      );

    const saEmailRe = /[a-z0-9][a-z0-9._-]{0,62}@[a-z0-9.-]+\\.(?:iam\\.)?gserviceaccount\\.com/i;
    const rows = [...document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"]')];
    const parsed = [];
    for (const row of rows) {
      const link = row.querySelector('a[href*="/credentials/key/"]');
      if (!link) continue;
      let detailHref = null;
      let resourceId = null;
      try {
        const u = new URL(link.getAttribute('href') || '', location.origin);
        detailHref = u.href;
        const m = /\\/credentials\\/key\\/([A-Za-z0-9._-]+)/.exec(u.pathname);
        if (m) resourceId = m[1];
      } catch {}
      const rowText = scrub(row.textContent || '');
      const displayName = scrub(link.textContent || '') || 'API Key';
      const maskedMatch = rowText.match(
        /(?:(?:AIza|AQ\\.)[A-Za-z0-9._-]{0,6}[•*…]{2,}[A-Za-z0-9_-]{2,6}|[•*]{4,}[A-Za-z0-9_-]{3,6})/
      );
      const saMatch = rowText.match(saEmailRe);
      parsed.push({
        displayName: displayName.slice(0, 120),
        resourceId,
        maskedId: maskedMatch ? maskedMatch[0] : null,
        serviceAccountEmail: saMatch ? saMatch[0].toLowerCase() : null,
        restrictionText: /agent\\s*platform\\s*api/i.test(rowText)
          ? 'Agent Platform API'
          : /vertex|gemini|aiplatform/i.test(rowText)
            ? 'Vertex AI API'
            : '',
        createdText: '',
        detailHref,
        isVertexRestricted: /agent\\s*platform\\s*api|vertex|gemini|aiplatform/i.test(rowText),
        isSyncing: false
      });
    }

    let matched = null;
    if (targetRid) {
      matched = parsed.find((k) => k.resourceId === targetRid) || null;
    }
    if (!matched && targetMask) {
      const tail = targetMask.slice(-4);
      matched =
        parsed.find((k) => k.maskedId && (k.maskedId === targetMask || k.maskedId.endsWith(tail))) ||
        null;
    }
    if (!matched && targetName) {
      matched =
        parsed.find((k) => k.displayName.toLowerCase() === targetName.toLowerCase()) ||
        parsed.find((k) => k.displayName.toLowerCase().includes(targetName.toLowerCase())) ||
        null;
    }
    if (!matched && parsed.length === 1) {
      matched = parsed[0];
    }

    const loading =
      parsed.length === 0 &&
      !accessDenied &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

    return {
      href,
      needLogin,
      needMfa,
      accessDenied,
      loading,
      matched
    };
  })()`)) as CredentialsKeyLookupResult

  return {
    ...raw,
    matched: raw.matched
      ? {
          ...raw.matched,
          displayName: redactSensitiveText(raw.matched.displayName),
          resourceId: raw.matched.resourceId ? redactSensitiveText(raw.matched.resourceId) : null,
          maskedId: raw.matched.maskedId ? redactSensitiveText(raw.matched.maskedId) : null,
          serviceAccountEmail: isValidServiceAccountEmail(raw.matched.serviceAccountEmail)
            ? raw.matched.serviceAccountEmail.trim().toLowerCase()
            : null,
          restrictionText: redactSensitiveText(raw.matched.restrictionText)
        }
      : null
  }
}

/**
 * 在主进程内存内短暂读取已创建原 Key 的原始字符串（仅用于 Step 3 原 Key 单测 gemini-4-carbon，
 * 绝不写入状态、IPC、日志或磁盘，也不污染系统剪贴板）。
 * 支持 AIza... 与 AQ.... 两种 Google Cloud Vertex API Key 格式。
 */
export async function readEphemeralApiKeyFromPage(
  wc: WebContents,
  opts: { allowClickShowKey: boolean; targetDisplayName?: string | null; closeDialogAfter?: boolean }
): Promise<EphemeralKeyReadOutcome> {
  if (wc.isDestroyed()) return { ok: false, key: null, maskedId: null }

  const allowClick = Boolean(opts.allowClickShowKey)
  const closeAfter = opts.closeDialogAfter !== false
  const targetNameLit = JSON.stringify((opts.targetDisplayName || '').trim())

  const rawKey = (await wc
    .executeJavaScript(`(async () => {
      const allowClick = ${allowClick};
      const closeAfter = ${closeAfter};
      const targetName = ${targetNameLit};
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const keyRe = /\\b(AQ\\.[0-9A-Za-z._-]{20,}|AIza[0-9A-Za-z_-]{20,})\\b/;
      const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const labelOf = (el) =>
        ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
          .replace(/\\s+/g, ' ')
          .trim();

      const extractFromRoot = (root) => {
        if (!root) return null;
        for (const inp of root.querySelectorAll('input, textarea')) {
          const val = (inp.value || '').trim();
          const m = val.match(keyRe);
          if (m) return m[1];
        }
        for (const codeEl of root.querySelectorAll('code, pre, [data-clipboard-text]')) {
          const cand = (codeEl.getAttribute('data-clipboard-text') || codeEl.textContent || '').trim();
          const m = cand.match(keyRe);
          if (m) return m[1];
        }
        const txt = (root.innerText || root.textContent || '').slice(0, 12000);
        const m = txt.match(keyRe);
        return m ? m[1] : null;
      };

      // 1. 若屏幕上已有打开的「API 密钥已创建 / 显示密钥」弹窗，直接读取其中的原 Key
      const dialogs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVisible);
      for (const dlg of dialogs) {
        const hit = extractFromRoot(dlg);
        if (hit) return hit;
      }

      // 2. 在当前详情页自身控件（input/code）直接查找
      const onDetailPage = /\\/(?:credentials\\/key|api-keys)\\//i.test(location.pathname);
      if (onDetailPage) {
        const directHit = extractFromRoot(document.body);
        if (directHit) return directHit;
      }

      if (!allowClick) return null;

      // 3. 定位唯一的「显示密钥 / Show key」按钮（详情页直找；列表页限定在匹配 targetName 的行内）
      let scope = document;
      if (!onDetailPage && targetName) {
        const rows = [...document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"]')];
        const row = rows.find((r) => (r.textContent || '').includes(targetName));
        if (row) scope = row;
      }

      const showBtns = [...scope.querySelectorAll('button, a[role="button"], [role="button"]')]
        .filter(isVisible)
        .filter((el) => {
          const txt = labelOf(el);
          return /^(?:显示密钥|顯示金鑰|show\\s*key|view\\s*key|reveal\\s*key)$/i.test(txt) ||
            /显示密钥|顯示金鑰|show\\s*key/i.test(txt);
        });
      const topShowBtns = showBtns.filter((b) => !showBtns.some((o) => o !== b && o.contains(b)));
      if (topShowBtns.length !== 1) return null;

      topShowBtns[0].click();
      let foundKey = null;
      for (let i = 0; i < 8; i += 1) {
        await sleep(350);
        const freshDialogs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVisible);
        for (const dlg of freshDialogs) {
          const hit = extractFromRoot(dlg);
          if (hit) {
            foundKey = hit;
            if (closeAfter) {
              const closeBtn = [...dlg.querySelectorAll('button')]
                .filter(isVisible)
                .find((el) => /^(?:关闭|關閉|close|完成|done|ok)$/i.test(labelOf(el)));
              if (closeBtn) closeBtn.click();
            }
            break;
          }
        }
        if (foundKey) break;
      }
      return foundKey;
    })()`)
    .catch(() => null)) as string | null

  if (!rawKey || typeof rawKey !== 'string') {
    return { ok: false, key: null, maskedId: null }
  }
  const clean = rawKey.trim()
  return {
    ok: true,
    key: clean,
    maskedId: maskApiKeyValue(clean)
  }
}

/** Step 6B 只读探测：检查目标项目 IAM 页中指定服务账号的角色列表，以及当前账号是否具备授予 IAM 角色权限 */
export async function inspectProjectIamPage(
  wc: WebContents,
  serviceAccountEmail: string
): Promise<ProjectIamInspectionSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      loading: false,
      principalFound: false,
      detectedRoles: [],
      hasPredictRole: false,
      hasServiceUsageConsumerRole: false,
      canGrantRole: false,
      grantButtonCount: 0
    }
  }

  const emailLit = JSON.stringify(serviceAccountEmail.trim().toLowerCase())
  const raw = (await wc.executeJavaScript(`(async () => {
    const targetEmail = ${emailLit};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();

    const scanPage = () => {
      const bodyText = (document.body?.innerText || '').slice(0, 24000);
      const lowerBody = bodyText.toLowerCase();
      const needMfa =
        lowerHref.includes('/signin/challenge/') ||
        /2-step verification|两步验证|兩步驟驗證/.test(lowerBody);
      const needLogin =
        !needMfa &&
        (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));
      const accessDenied =
        /you do not have sufficient permissions|permission denied|resourcemanager\\.projects\\.getiampolicy|您没有足够的权限|您沒有足夠的權限|无权查看/.test(
          lowerBody
        );

      const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
      const grantBtns = buttons.filter((el) => {
        const txt = labelOf(el);
        return /^(?:\\+?\\s*)?(?:授予访问权限|授予存取權|grant\\s*access)$/i.test(txt);
      });
      const topGrantBtns = grantBtns.filter((b) => !grantBtns.some((o) => o !== b && o.contains(b)));

      const missingSetIamText =
        /resourcemanager\\.projects\\.setiampolicy|do not have permission to edit iam|您没有修改\\s*iam|您沒有編輯\\s*iam|需要.*setiampolicy/i.test(
          bodyText
        );
      const enabledGrantBtns = topGrantBtns.filter(
        (b) =>
          !b.disabled &&
          b.getAttribute('aria-disabled') !== 'true' &&
          !b.classList.contains('mat-button-disabled') &&
          !b.classList.contains('mdc-button--disabled')
      );
      const canGrantRole = enabledGrantBtns.length >= 1 && !missingSetIamText && !accessDenied;

      const rows = [...document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"], [role="row"]')];
      const detectedRoles = [];
      let principalFound = false;

      for (const row of rows) {
        const rowText = (row.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!rowText.toLowerCase().includes(targetEmail)) continue;
        principalFound = true;
        const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"]')];
        for (const cell of cells) {
          const cellText = (cell.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!cellText || cellText.toLowerCase().includes(targetEmail)) continue;
          // 跳过纯操作列/继承列/空值
          if (/^(?:编辑|編輯|edit|移除|remove|-|—|–)$/i.test(cellText)) continue;
          // 拆出单元格内各个子项（多个角色芯片/换行）
          const parts = (cell.innerText || cellText)
            .split(/\\n+/)
            .map((p) => p.replace(/\\s+/g, ' ').trim())
            .filter((p) => p.length > 0 && p.length < 120);
          for (const p of parts) {
            if (/^(?:继承|繼承|inherited|编辑|編輯|edit(?:\\s|$)|查看|檢視|view(?:\\s|$)|分析|analyze)/i.test(p)) continue;
            if (!detectedRoles.includes(p)) detectedRoles.push(p);
          }
        }
      }

      // 必须已切到 /iam-admin/iam 路由且 IAM 表至少渲染出 1 条真实主账号行（含 @ 邮箱）；否则说明页面/数据表仍在异步加载
      const onIamRoute = /\\/iam-admin\\/iam(?:\\/|\\?|$)/i.test(lowerHref);
      const hasDataRows = rows.some((r) => /@[a-z0-9.-]+\\.[a-z]{2,}/i.test(r.textContent || ''));
      const loading =
        !accessDenied &&
        !needLogin &&
        !needMfa &&
        (!onIamRoute ||
          !hasDataRows ||
          (rows.length === 0 &&
            topGrantBtns.length === 0 &&
            Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'))));

      return {
        href,
        needLogin,
        needMfa,
        accessDenied,
        loading,
        principalFound,
        detectedRoles,
        canGrantRole,
        grantButtonCount: topGrantBtns.length
      };
    };

    let snap = scanPage();
    if (snap.needLogin || snap.needMfa || snap.accessDenied || snap.loading) {
      return snap;
    }

    // 若首页未直接看到该服务账号，若是 Google 托管服务账号先只读勾选「包含 Google 提供的角色授予」
    if (!snap.principalFound && /@(?:gcp-sa-|cloudservices|developer)\\./i.test(targetEmail)) {
      const checkboxes = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"], mat-checkbox')].filter(isVisible);
      const googleGrantsCb = checkboxes.find((el) => {
        const container = el.closest('mat-checkbox, label, .mdc-form-field, div') || el;
        return /include google-provided role grants|包含\\s*google\\s*提供的角色|納入\\s*google\\s*提供的角色/i.test(
          labelOf(container)
        );
      });
      if (googleGrantsCb) {
        const input = googleGrantsCb.tagName === 'INPUT' ? googleGrantsCb : googleGrantsCb.querySelector('input[type="checkbox"]');
        const checked = input ? input.checked : googleGrantsCb.getAttribute('aria-checked') === 'true';
        if (!checked) {
          (input || googleGrantsCb).click();
          await sleep(1100);
          snap = scanPage();
        }
      }
    }

    // 若仍未在当前页看到该服务账号，尝试利用表格顶部过滤框（只读筛选）定位被分页隐藏的主账号
    if (!snap.principalFound) {
      const filterInput = [...document.querySelectorAll('input')].filter(isVisible).find((el) => {
        const meta = (
          (el.getAttribute('aria-label') || '') +
          ' ' +
          (el.getAttribute('placeholder') || '') +
          ' ' +
          (el.getAttribute('name') || '')
        ).toLowerCase();
        return /filter|过滤|篩選|筛选|搜索主账号|search/.test(meta) && !/全局|global|console|产品|resources/.test(meta);
      });
      if (filterInput) {
        const prevVal = filterInput.value || '';
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        filterInput.focus();
        if (setter) setter.call(filterInput, targetEmail);
        else filterInput.value = targetEmail;
        filterInput.dispatchEvent(new Event('input', { bubbles: true }));
        filterInput.dispatchEvent(new Event('change', { bubbles: true }));
        filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        filterInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        await sleep(1000);
        snap = scanPage();
        // 清理过滤框恢复完整视图
        if (!snap.principalFound && prevVal !== targetEmail) {
          if (setter) setter.call(filterInput, prevVal);
          else filterInput.value = prevVal;
          filterInput.dispatchEvent(new Event('input', { bubbles: true }));
          filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        }
      }
    }

    return snap;
  })()`)) as Omit<ProjectIamInspectionSnapshot, 'hasPredictRole' | 'hasServiceUsageConsumerRole'>

  const cleanRoles = (raw.detectedRoles || []).map((r) => redactSensitiveText(r).slice(0, 120)).filter(Boolean)
  return {
    ...raw,
    detectedRoles: cleanRoles,
    hasPredictRole: hasVertexPredictRole(cleanRoles),
    hasServiceUsageConsumerRole: hasServiceUsageConsumerRole(cleanRoles)
  }
}

/**
 * Step 6C 写入原语：经用户原生确认或全自动授权流程，在当前项目 /iam-admin/iam 页面为服务账号一次性补授
 * 1 个或多个项目级角色（支持 roles/aiplatform.user 与 roles/serviceusage.serviceUsageConsumer，仅提交保存一次）。
 */
export async function grantProjectIamRoleOnce(
  wc: WebContents,
  serviceAccountEmail: string,
  roleId: string = VT_API_RECOMMENDED_SA_ROLE,
  extraRoleIds: readonly string[] = []
): Promise<IamGrantOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  const roleList: string[] = []
  for (const r of [roleId, ...extraRoleIds]) {
    const clean = (r || '').trim()
    if (clean && !roleList.includes(clean)) roleList.push(clean)
  }
  if (roleList.length === 0) roleList.push(VT_API_RECOMMENDED_SA_ROLE)
  const emailLit = JSON.stringify(serviceAccountEmail.trim().toLowerCase())
  const rolesLit = JSON.stringify(roleList)

  return (await wc.executeJavaScript(`(async () => {
    const targetEmail = ${emailLit};
    const targetRoleIds = ${rolesLit};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const setVal = (input, val) => {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const getRoleMatcher = (rid) => {
      const lower = (rid || '').toLowerCase();
      if (lower === 'roles/serviceusage.serviceusageconsumer') {
        return {
          roleId: rid,
          display: 'Service Usage Consumer (roles/serviceusage.serviceUsageConsumer)',
          queries: [
            'roles/serviceusage.serviceUsageConsumer',
            'Service Usage Consumer',
            'Service Usage 使用者',
            'Service Usage 消費者'
          ],
          exactRe: /^(?:service\\s*usage|服务使用情况|服務使用狀況)\\s*(?:consumer|使用者|用户|用戶|消費者)$/i,
          prefixRe: /^(?:service\\s*usage|服务使用情况|服務使用狀況)\\s*(?:consumer|使用者|用户|用戶|消費者)(?:\\s|$|[（(,:：])/i,
          excludeRe: /admin|管理员|管理員|viewer|查看者|檢視者|api\\s*keys|quota|service\\s*agent|服务代理|服務代理/i,
          categoryRe: /^(?:service\\s*usage|服务使用情况|服務使用狀況)$/i
        };
      }
      return {
        roleId: rid,
        display: 'Agent Platform User / Vertex AI User (roles/aiplatform.user)',
        queries: [rid, 'Agent Platform User', 'Vertex AI User', 'Vertex AI 用户'],
        exactRe: /^(?:vertex\\s*ai|agent\\s*platform|gemini\\s*platform)\\s*(?:user|用户|使用者)$/i,
        prefixRe: /^(?:vertex\\s*ai|agent\\s*platform|gemini\\s*platform)\\s*(?:user|用户|使用者)(?:\\s|$|[（(,:：])/i,
        excludeRe: /admin|管理员|管理員|service\\s*agent|服务代理|服務代理|viewer|查看者|檢視者|express|colab|featurestore|workbench|migrator|model\\s*monitoring|custom\\s*code|provisioned|tuning|batch|rag|telemetry|extension|eval|prediction/i,
        categoryRe: /^(?:vertex\\s*ai|agent\\s*platform)$/i
      };
    };

    // 1. 点击唯一「授予访问权限 / Grant access」按钮打开侧滑授权抽屉
    const allButtons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const grantBtns = allButtons.filter((el) =>
      /^(?:\\+?\\s*)?(?:授予访问权限|授予存取權|grant\\s*access)$/i.test(labelOf(el))
    );
    const topGrantBtns = grantBtns.filter((b) => !grantBtns.some((o) => o !== b && o.contains(b)));
    if (topGrantBtns.length === 0) {
      return { ok: false, reason: 'permission_denied', detail: '未找到可用的「授予访问权限」按钮（当前身份可能无项目 IAM 授权权限）' };
    }
    if (topGrantBtns.length > 1) {
      return { ok: false, reason: 'ambiguous', detail: '页面匹配到多个「授予访问权限」按钮' };
    }
    const grantBtn = topGrantBtns[0];
    if (
      grantBtn.disabled ||
      grantBtn.getAttribute('aria-disabled') === 'true' ||
      grantBtn.classList.contains('mat-button-disabled') ||
      grantBtn.classList.contains('mdc-button--disabled')
    ) {
      return { ok: false, reason: 'permission_denied', detail: '「授予访问权限」按钮处于禁用态（当前账号无权修改项目 IAM）' };
    }

    grantBtn.click();
    await sleep(1100);

    // 定位授权抽屉容器
    const findDrawer = () => {
      const panels = [
        ...document.querySelectorAll(
          'cfc-side-panel, cfc-panel, mat-sidenav, [role="dialog"], mat-dialog-container, form'
        )
      ].filter((el) => {
        if (!isVisible(el)) return false;
        const txt = (el.innerText || '').toLowerCase();
        return /new\\s*principals?|新的主账号|新的主體|assign\\s*roles?|分配角色|指派角色|select\\s*a\\s*role|选择角色|選取角色/.test(
          txt
        );
      });
      if (panels.length === 0) return document.body;
      return panels.find((p) => !panels.some((o) => o !== p && p.contains(o))) || panels[panels.length - 1];
    };

    const drawer = findDrawer();
    const drawerLower = (drawer.innerText || '').toLowerCase();
    if (/resourcemanager\\.projects\\.setiampolicy|permission denied|没有足够的权限/.test(drawerLower)) {
      return { ok: false, reason: 'permission_denied', detail: '当前登录账号缺少 resourcemanager.projects.setIamPolicy 授权权限' };
    }

    // 2. 在「新的主账号 / New principals」输入绑定服务账号邮箱并提交为芯片
    const inputs = [...drawer.querySelectorAll('input[type="text"], input:not([type]), textarea')].filter(isVisible);
    const principalInput =
      inputs.find((el) => {
        const meta = (
          (el.getAttribute('aria-label') || '') +
          ' ' +
          (el.getAttribute('placeholder') || '') +
          ' ' +
          (el.getAttribute('name') || '') +
          ' ' +
          labelOf(el.closest('mat-form-field, .cfc-form-field, label, div') || el)
        ).toLowerCase();
        return /new\\s*principals?|principals?|新的主账号|主账号|新的主體|主體|成员|成員/.test(meta);
      }) || inputs[0];

    if (!principalInput) {
      return { ok: false, reason: 'not_found', detail: '未在授权面板中找到「新的主账号」输入框' };
    }

    setVal(principalInput, targetEmail);
    await sleep(600);

    const acOption = [...document.querySelectorAll('[role="option"], mat-option')]
      .filter(isVisible)
      .find((el) => (el.textContent || '').toLowerCase().includes(targetEmail));
    if (acOption) {
      acOption.click();
      await sleep(450);
    } else {
      principalInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      principalInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      principalInput.blur();
      await sleep(500);
    }

    const getRolePickerScopes = () => {
      const overlayScopes = [
        ...document.querySelectorAll(
          '.cdk-overlay-pane, .cdk-overlay-container, [role="listbox"], [role="menu"], .cfc-menu-panel, mat-menu-panel, cfc-role-picker, cfc-select-menu'
        )
      ].filter((el) => isVisible(el) && !el.contains(drawer));
      if (overlayScopes.length > 0) return overlayScopes;
      return drawer !== document.body ? [drawer] : [];
    };

    const findRoleOptions = (matcher) => {
      const scopes = getRolePickerScopes();
      if (scopes.length === 0) return [];
      const seen = new Set();
      const exactTitleMatched = [];
      const fallbackMatched = [];
      for (const scope of scopes) {
        const candidates = [
          ...scope.querySelectorAll('mat-option, [role="option"], [role="menuitem"], li, button, tr')
        ];
        for (const el of candidates) {
          if (seen.has(el) || !isVisible(el)) continue;
          if (el.tagName === 'TR' && el.closest('table') && !el.closest('.cdk-overlay-container, .cfc-menu-panel, cfc-role-picker, [role="listbox"], [role="menu"]')) {
            continue;
          }
          const titleEl = el.querySelector('.cfc-iam-role-picker-role-title');
          const titleTxt = (
            (titleEl ? titleEl.textContent : (el.innerText || el.textContent || '').split(/\\r?\\n/)[0]) || ''
          )
            .replace(/\\s+/g, ' ')
            .trim();
          if (matcher.exactRe.test(titleTxt)) {
            seen.add(el);
            exactTitleMatched.push(el);
            continue;
          }
          const fullTxt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!fullTxt || fullTxt.length > 320) continue;
          const matchesRole =
            matcher.prefixRe.test(titleTxt) ||
            fullTxt.toLowerCase().includes(matcher.roleId.toLowerCase());
          const excluded = matcher.excludeRe.test(titleTxt || fullTxt);
          if (matchesRole && !excluded) {
            seen.add(el);
            fallbackMatched.push(el);
          }
        }
      }
      return exactTitleMatched.length > 0 ? exactTitleMatched : fallbackMatched;
    };

    const findRoleFilterInput = () => {
      const overlayRoots = [
        ...document.querySelectorAll('.cdk-overlay-pane, .cdk-overlay-container, [role="listbox"], [role="menu"], [role="dialog"]')
      ].filter(isVisible);
      const searchIn = (root) =>
        [...root.querySelectorAll('input')].filter(isVisible).filter((el) => {
          if (el === principalInput) return false;
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          if (['checkbox', 'radio', 'hidden', 'submit', 'button'].includes(t)) return false;
          const meta = (
            (el.getAttribute('aria-label') || '') +
            ' ' +
            (el.getAttribute('placeholder') || '') +
            ' ' +
            (el.getAttribute('name') || '')
          ).toLowerCase();
          return /filter|过滤|筛选|篩選|搜索|search|role|角色|服务|service|权限|permission/.test(meta);
        });
      for (let idx = overlayRoots.length - 1; idx >= 0; idx -= 1) {
        const hits = searchIn(overlayRoots[idx]);
        if (hits.length > 0) return hits[hits.length - 1];
        const anyInputs = [...overlayRoots[idx].querySelectorAll('input')].filter(isVisible).filter((el) => {
          if (el === principalInput) return false;
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          return !['checkbox', 'radio', 'hidden', 'submit', 'button'].includes(t);
        });
        if (anyInputs.length > 0) return anyInputs[anyInputs.length - 1];
      }
      const drawerHits = searchIn(drawer);
      if (drawerHits.length > 0) return drawerHits[drawerHits.length - 1];
      return null;
    };

    const clickViewMoreResultsIfPresent = async () => {
      const pickerScopes = getRolePickerScopes();
      for (const scope of pickerScopes) {
        const moreBtn = [...scope.querySelectorAll('button, a, mat-option, [role="option"], [role="button"]')]
          .filter(isVisible)
          .find((el) => /查看其他结果|查看更多结果|檢視其他結果|view\\s*(?:more|other)\\s*results|show\\s*more/i.test(labelOf(el)));
        if (moreBtn) {
          moreBtn.click();
          await sleep(950);
          return true;
        }
      }
      return false;
    };

    const pickOneRoleInDrawer = async (rid, isAdditional) => {
      const curDrawer = findDrawer();
      if (isAdditional) {
        const addRoleBtns = [...curDrawer.querySelectorAll('button, [role="button"], a')]
          .filter(isVisible)
          .filter((el) => /添加其他角色|新增其他角色|添加另一个角色|add\\s*another\\s*role/i.test(labelOf(el)));
        const topAddBtns = addRoleBtns.filter((b) => !addRoleBtns.some((o) => o !== b && o.contains(b)));
        if (topAddBtns.length === 0) {
          return { ok: false, reason: 'not_found', detail: '授权面板中未找到「添加其他角色」按钮' };
        }
        topAddBtns[0].click();
        await sleep(600);
      }

      const freshDrawerNow = findDrawer();
      const roleTriggers = [...freshDrawerNow.querySelectorAll('button, [role="combobox"], [role="button"], input')]
        .filter(isVisible)
        .filter((el) => {
          const txt = (
            (el.innerText || el.textContent || '') +
            ' ' +
            (el.getAttribute('aria-label') || '') +
            ' ' +
            (el.getAttribute('placeholder') || '')
          )
            .replace(/\\s+/g, ' ')
            .trim();
          return /选择角色|選取角色|select\\s*a\\s*role/i.test(txt);
        });
      const roleTrigger = roleTriggers[roleTriggers.length - 1];
      if (!roleTrigger) {
        return { ok: false, reason: 'not_found', detail: '未在授权面板中找到「选择角色」下拉控件' };
      }

      roleTrigger.click();
      await sleep(750);

      const matcher = getRoleMatcher(rid);
      let roleOptions = [];
      let readyFilter = null;
      for (let w = 0; w < 10; w += 1) {
        readyFilter = findRoleFilterInput();
        if (readyFilter) break;
        await sleep(350);
      }

      for (const q of matcher.queries) {
        const filterInput = findRoleFilterInput() || readyFilter;
        if (filterInput) {
          setVal(filterInput, '');
          await sleep(150);
          setVal(filterInput, q);
          filterInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'r', bubbles: true }));
        }
        for (let poll = 0; poll < 10; poll += 1) {
          await sleep(450);
          roleOptions = findRoleOptions(matcher);
          if (roleOptions.length > 0) break;
        }
        if (roleOptions.length > 0) break;
        if (await clickViewMoreResultsIfPresent()) {
          roleOptions = findRoleOptions(matcher);
          if (roleOptions.length > 0) break;
        }
        const pickerScopes = getRolePickerScopes();
        let categoryItem = null;
        for (const scope of pickerScopes) {
          categoryItem = [...scope.querySelectorAll('[role="option"], mat-option, [role="menuitem"], li, button, tr')]
            .filter(isVisible)
            .find((el) => matcher.categoryRe.test((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()));
          if (categoryItem) break;
        }
        if (categoryItem) {
          categoryItem.click();
          await sleep(650);
          roleOptions = findRoleOptions(matcher);
          if (roleOptions.length > 0) break;
        }
      }

      if (roleOptions.length === 0) {
        const seenTitles = [...document.querySelectorAll('.cdk-overlay-container .cfc-iam-role-picker-role-title')]
          .filter(isVisible)
          .map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 5);
        return {
          ok: false,
          reason: 'not_found',
          detail:
            '角色选择器中未匹配到 ' +
            matcher.display +
            (seenTitles.length ? ' [当前可见: ' + seenTitles.join(' / ') + ']' : ' [浮层无候选角色]')
        };
      }

      const topRoleOptions = roleOptions.filter((opt) => !roleOptions.some((o) => o !== opt && opt.contains(o)));
      (topRoleOptions[0] || roleOptions[0]).click();
      await sleep(700);
      return { ok: true };
    };

    // 3. 依次在授权面板选中全部目标角色（如 roles/aiplatform.user + roles/serviceusage.serviceUsageConsumer）
    for (let rIdx = 0; rIdx < targetRoleIds.length; rIdx += 1) {
      const pickedRes = await pickOneRoleInDrawer(targetRoleIds[rIdx], rIdx > 0);
      if (!pickedRes.ok) {
        return pickedRes;
      }
    }

    // 4. 在授权面板（含外层 cfc-side-panel / .cdk-overlay-pane 底部按钮栏）内点击唯一的「保存 / Save」提交一次
    const freshDrawer = findDrawer();
    const saveScopes = [
      freshDrawer,
      freshDrawer.closest('.cdk-overlay-pane, cfc-side-panel, cfc-panel, mat-sidenav, [role="dialog"], mat-dialog-container'),
      document.querySelector('.cdk-overlay-container')
    ].filter(Boolean);
    let topSaveBtns = [];
    for (const scope of saveScopes) {
      const saveBtns = [...scope.querySelectorAll('button, [role="button"]')]
        .filter(isVisible)
        .filter((el) => /^(?:保存|儲存|save)$/i.test(labelOf(el)));
      topSaveBtns = saveBtns.filter((b) => !saveBtns.some((o) => o !== b && o.contains(b)));
      if (topSaveBtns.length > 0) break;
    }

    if (topSaveBtns.length === 0) {
      return { ok: false, reason: 'not_found', detail: '未在授权面板中找到「保存 / Save」按钮' };
    }
    if (topSaveBtns.length > 1) {
      return { ok: false, reason: 'ambiguous', detail: '授权面板匹配到多个「保存」按钮' };
    }
    const saveBtn = topSaveBtns[0];
    if (
      saveBtn.disabled ||
      saveBtn.getAttribute('aria-disabled') === 'true' ||
      saveBtn.classList.contains('mat-button-disabled') ||
      saveBtn.classList.contains('mdc-button--disabled')
    ) {
      return { ok: false, reason: 'disabled', detail: '授权面板「保存」按钮不可点击（请核对服务账号或角色选择）' };
    }

    saveBtn.click();
    await sleep(2000);

    // 检查提交后是否弹出无权授权错误提示
    const postText = (document.body?.innerText || '').slice(0, 12000).toLowerCase();
    if (/resourcemanager\\.projects\\.setiampolicy|permission denied|policy update failed|没有足够的权限/.test(postText)) {
      return {
        ok: false,
        reason: 'permission_denied',
        detail: '提交保存 IAM 策略被拒绝（当前账号无权授予 ' + targetRoleIds.join(' + ') + '）'
      };
    }

    return { ok: true };
  })()`)) as IamGrantOutcome
}

export interface OrgDiscoverySnapshot {
  organizationId: string | null
  organizationDomain: string | null
  source: string
}

/**
 * Step 4A 辅助探测：从当前 Google Cloud 控制台页或 /cloud-resource-manager 识别当前企业所属的 6~16 位数字组织 ID。
 * 优先按邮箱域名（如 flashcastsdn.net）精确匹配，绝不把项目编号或文件夹 ID 误当组织 ID。
 */
export async function inspectOrganizationIdOnConsole(
  wc: WebContents,
  preferredDomain?: string | null
): Promise<OrgDiscoverySnapshot> {
  if (wc.isDestroyed()) {
    return { organizationId: null, organizationDomain: null, source: 'destroyed' }
  }
  const domainLit = JSON.stringify((preferredDomain || '').trim().toLowerCase())

  const raw = (await wc.executeJavaScript(`(async () => {
    const preferredDomain = ${domainLit};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isOrgId = (v) => typeof v === 'string' && /^\\d{6,16}$/.test(v.trim());

    const scanOnce = () => {
      // 1. 当前 URL 参数
      try {
        const u = new URL(location.href || '');
        const q = u.searchParams.get('organizationId')?.trim() || '';
        if (isOrgId(q)) return { organizationId: q, organizationDomain: preferredDomain || null, source: 'url' };
      } catch {}

      // 2. 页面内带 organizationId= 或 organizations/<id> 的显式链接/属性
      const attrEls = [
        ...document.querySelectorAll('a[href*="organizationId="], [data-organization-id], [data-org-id], [data-resource-id*="organizations/"], [href*="organizations/"]')
      ];
      for (const el of attrEls) {
        const vals = [
          el.getAttribute('data-organization-id') || '',
          el.getAttribute('data-org-id') || '',
          el.getAttribute('data-resource-id') || '',
          el.getAttribute('href') || ''
        ];
        for (const v of vals) {
          if (isOrgId(v)) {
            return { organizationId: v.trim(), organizationDomain: preferredDomain || null, source: 'attr' };
          }
          const m = /(?:organizationId=|organizations\\/)(\\d{6,16})\\b/i.exec(v);
          if (m && isOrgId(m[1])) {
            return { organizationId: m[1], organizationDomain: preferredDomain || null, source: 'href' };
          }
        }
      }

      // 3. 在资源管理树/项目选择器表格行中按企业域名精确匹配组织行（ID 列为纯 6~16 位数字）
      const rows = [...document.querySelectorAll('table tr, [role="row"]')].filter(isVisible);
      const extractRowOrgId = (row) => {
        const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"]')].map((c) =>
          (c.textContent || '').replace(/\\s+/g, ' ').trim()
        );
        for (const cell of cells) {
          if (isOrgId(cell)) return cell;
          const m = /organizations\\/(\\d{6,16})\\b/i.exec(cell);
          if (m && isOrgId(m[1])) return m[1];
        }
        const rowHtml = row.getAttribute('data-id') || row.getAttribute('data-resource-id') || '';
        const hm = /organizations\\/(\\d{6,16})\\b/i.exec(rowHtml);
        if (hm && isOrgId(hm[1])) return hm[1];
        return null;
      };

      if (preferredDomain) {
        for (const row of rows) {
          const txt = (row.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!txt.includes(preferredDomain)) continue;
          const id = extractRowOrgId(row);
          if (id) return { organizationId: id, organizationDomain: preferredDomain, source: 'table_domain' };
          // 兜底：若组织行用 div/span 渲染非 td 单元格，直接在包含组织域名的行内提取 8~16 位纯数字组织 ID
          const digitMatch = txt.match(/\\b(\\d{8,16})\\b/);
          if (digitMatch && isOrgId(digitMatch[1])) {
            return { organizationId: digitMatch[1], organizationDomain: preferredDomain, source: 'table_domain_text' };
          }
        }
      }

      for (const row of rows) {
        const txt = (row.textContent || '').replace(/\\s+/g, ' ').trim();
        const iconHint = [...row.querySelectorAll('mat-icon, svg, [aria-label]')]
          .map((el) => ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase())
          .join(' ');
        const isOrgRow =
          /domain|corporate_fare|business|organization|组织|組織/.test(iconHint) ||
          /(?:^|\\s)(?:组织|組織|organization)(?:\\s|$)/i.test(txt);
        if (!isOrgRow) continue;
        const id = extractRowOrgId(row);
        if (id) return { organizationId: id, organizationDomain: preferredDomain || null, source: 'table_org_row' };
      }

      return null;
    };

    const first = scanOnce();
    if (first) return first;

    // 4. 若在 /cloud-resource-manager 页面顶部存在组织下拉且当前未选中目标域，尝试切换到目标域后再扫一次
    if (preferredDomain && /cloud-resource-manager/i.test(location.href || '')) {
      const orgDrop = [...document.querySelectorAll('button, [role="combobox"], cfc-select')]
        .filter(isVisible)
        .find((el) => {
          const txt = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
          return /无组织|無組織|no\\s*organization|选择组织|select\\s*an?\\s*organization/.test(txt);
        });
      if (orgDrop) {
        orgDrop.click();
        await sleep(750);
        const opt = [...document.querySelectorAll('.cdk-overlay-container [role="option"], .cdk-overlay-container mat-option, .cdk-overlay-container [role="menuitem"]')]
          .filter(isVisible)
          .find((el) => (el.textContent || '').toLowerCase().includes(preferredDomain));
        if (opt) {
          opt.click();
          await sleep(1600);
          const second = scanOnce();
          if (second) return second;
        } else {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
      }
    }

    return { organizationId: null, organizationDomain: preferredDomain || null, source: 'not_found' };
  })()`)) as OrgDiscoverySnapshot

  return {
    organizationId: isValidOrganizationId(raw?.organizationId) ? raw.organizationId.trim() : null,
    organizationDomain: raw?.organizationDomain ? redactSensitiveText(raw.organizationDomain).slice(0, 120) : null,
    source: raw?.source || 'unknown'
  }
}

/**
 * Step 4A 组织管理员授权原语：在 /iam-admin/iam?organizationId=<orgId> 页面为当前已登录组织管理员
 * 临时授予 roles/orgpolicy.policyAdmin（组织政策管理员）。仅使用官方「授予访问权限」UI；
 * 若当前账号不是组织管理员（按钮禁用或缺失），立即返回 permission_denied 绝不强行绕过。
 */
export async function grantOrgPolicyAdminOnce(
  wc: WebContents,
  targetEmail: string
): Promise<IamGrantOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  const emailLit = JSON.stringify(targetEmail.trim().toLowerCase())

  return (await wc.executeJavaScript(`(async () => {
    const targetEmail = ${emailLit};
    const targetRoleId = 'roles/orgpolicy.policyAdmin';
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isDisabled = (el) =>
      Boolean(
        !el ||
          el.disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('mat-button-disabled') ||
          el.classList.contains('mdc-button--disabled')
      );
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();
    const setVal = (input, val) => {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    // 0. 等待组织 IAM 工具栏与表格挂载完成（冷启动或代理较慢时 Angular 渲染可能耗时 4~10 秒）
    let topGrantBtns = [];
    for (let wait = 0; wait < 22; wait += 1) {
      const pageLowerNow = (document.body?.innerText || '').slice(0, 12000).toLowerCase();
      if (/resourcemanager\\.organizations\\.setiampolicy|permission denied|您没有足够的权限|没有足够的权限/.test(pageLowerNow)) {
        return { ok: false, reason: 'permission_denied', detail: '当前账号无组织级 IAM 修改权限' };
      }
      const allButtonsNow = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
      const grantBtnsNow = allButtonsNow.filter((el) =>
        /^(?:\\+?\\s*)?(?:授予访问权限|授予存取權|grant\\s*access)$/i.test(labelOf(el))
      );
      topGrantBtns = grantBtnsNow.filter((b) => !grantBtnsNow.some((o) => o !== b && o.contains(b)));
      if (topGrantBtns.length > 0) break;
      const hasSpinner = Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));
      const hasTableRows = document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"]').length > 0;
      if (!hasSpinner && hasTableRows && wait >= 4) break;
      await sleep(500);
    }

    // 1. 校验唯一可用的「授予访问权限 / Grant access」按钮
    if (topGrantBtns.length === 0) {
      return { ok: false, reason: 'permission_denied', detail: '组织 IAM 页未找到可用的「授予访问权限」按钮（当前身份非组织管理员）' };
    }
    if (isDisabled(topGrantBtns[0])) {
      return { ok: false, reason: 'permission_denied', detail: '组织 IAM「授予访问权限」按钮处于禁用态（当前身份无权修改组织 IAM）' };
    }

    topGrantBtns[0].click();
    await sleep(1100);

    const findDrawer = () => {
      const panels = [
        ...document.querySelectorAll(
          'cfc-side-panel, cfc-panel, mat-sidenav, [role="dialog"], mat-dialog-container, form'
        )
      ].filter((el) => {
        if (!isVisible(el)) return false;
        const txt = (el.innerText || '').toLowerCase();
        return /new\\s*principals?|新的主账号|新的主體|assign\\s*roles?|分配角色|指派角色|select\\s*a\\s*role|选择角色|選取角色/.test(
          txt
        );
      });
      if (panels.length === 0) return document.body;
      return panels.find((p) => !panels.some((o) => o !== p && p.contains(o))) || panels[panels.length - 1];
    };

    const drawer = findDrawer();
    const drawerLower = (drawer.innerText || '').toLowerCase();
    if (/resourcemanager\\.organizations\\.setiampolicy|permission denied|没有足够的权限/.test(drawerLower)) {
      return { ok: false, reason: 'permission_denied', detail: '当前账号缺少组织级 IAM setIamPolicy 权限' };
    }

    // 2. 在「新的主账号 / New principals」填入当前组织管理员邮箱
    const inputs = [...drawer.querySelectorAll('input[type="text"], input:not([type]), textarea')].filter(isVisible);
    const principalInput =
      inputs.find((el) => {
        const meta = (
          (el.getAttribute('aria-label') || '') +
          ' ' +
          (el.getAttribute('placeholder') || '') +
          ' ' +
          (el.getAttribute('name') || '') +
          ' ' +
          labelOf(el.closest('mat-form-field, .cfc-form-field, label, div') || el)
        ).toLowerCase();
        return /new\\s*principals?|principals?|新的主账号|主账号|新的主體|主體|成员|成員/.test(meta);
      }) || inputs[0];

    if (!principalInput) {
      return { ok: false, reason: 'not_found', detail: '组织授权抽屉未找到「新的主账号」输入框' };
    }

    setVal(principalInput, targetEmail);
    await sleep(600);

    const acOption = [...document.querySelectorAll('[role="option"], mat-option')]
      .filter(isVisible)
      .find((el) => (el.textContent || '').toLowerCase().includes(targetEmail));
    if (acOption) {
      acOption.click();
      await sleep(450);
    } else {
      principalInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      principalInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      principalInput.blur();
      await sleep(500);
    }

    // 3. 打开「选择角色 / Select a role」并精确选中「组织政策管理员 / Organization Policy Administrator」
    const roleTrigger = [...drawer.querySelectorAll('button, [role="combobox"], [role="button"], input')]
      .filter(isVisible)
      .find((el) => {
        const txt = (
          (el.innerText || el.textContent || '') +
          ' ' +
          (el.getAttribute('aria-label') || '') +
          ' ' +
          (el.getAttribute('placeholder') || '')
        )
          .replace(/\\s+/g, ' ')
          .trim();
        return /选择角色|選取角色|select\\s*a\\s*role/i.test(txt);
      });

    if (!roleTrigger) {
      return { ok: false, reason: 'not_found', detail: '组织授权抽屉未找到「选择角色」控件' };
    }

    roleTrigger.click();
    await sleep(750);

    const getRolePickerScopes = () => {
      const overlayScopes = [
        ...document.querySelectorAll(
          '.cdk-overlay-pane, .cdk-overlay-container, [role="listbox"], [role="menu"], .cfc-menu-panel, mat-menu-panel, cfc-role-picker, cfc-select-menu'
        )
      ].filter((el) => isVisible(el) && !el.contains(drawer));
      if (overlayScopes.length > 0) return overlayScopes;
      return drawer !== document.body ? [drawer] : [];
    };

    const findRoleOptions = () => {
      const scopes = getRolePickerScopes();
      if (scopes.length === 0) return [];
      const seen = new Set();
      const exactMatched = [];
      const fallbackMatched = [];
      for (const scope of scopes) {
        const candidates = [...scope.querySelectorAll('mat-option, [role="option"], [role="menuitem"], li, button, tr')];
        for (const el of candidates) {
          if (seen.has(el) || !isVisible(el)) continue;
          if (el.tagName === 'TR' && el.closest('table') && !el.closest('.cdk-overlay-container, .cfc-menu-panel, cfc-role-picker, [role="listbox"], [role="menu"]')) {
            continue;
          }
          const titleEl = el.querySelector('.cfc-iam-role-picker-role-title');
          const titleTxt = (
            (titleEl ? titleEl.textContent : (el.innerText || el.textContent || '').split(/\\r?\\n/)[0]) || ''
          )
            .replace(/\\s+/g, ' ')
            .trim();
          if (/^(?:organization\\s*policy\\s*administrator|组织政策管理员|組織政策管理員)$/i.test(titleTxt)) {
            seen.add(el);
            exactMatched.push(el);
            continue;
          }
          const fullTxt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!fullTxt || fullTxt.length > 320) continue;
          const matchesAdmin =
            /^(?:organization\\s*policy\\s*administrator|组织政策管理员|組織政策管理員)(?:\\s|$|[（(,:：])/i.test(titleTxt) ||
            fullTxt.toLowerCase().includes(targetRoleId.toLowerCase());
          const excluded =
            /viewer|查看者|檢視者|troubleshooter|问题排查|問題排解|custom|自定义|自訂|tag|标签|標籤/i.test(
              titleTxt || fullTxt
            );
          if (matchesAdmin && !excluded) {
            seen.add(el);
            fallbackMatched.push(el);
          }
        }
      }
      return exactMatched.length > 0 ? exactMatched : fallbackMatched;
    };

    const findRoleFilterInput = () => {
      const overlayRoots = [
        ...document.querySelectorAll('.cdk-overlay-pane, .cdk-overlay-container, [role="listbox"], [role="menu"], [role="dialog"]')
      ].filter(isVisible);
      const searchIn = (root) =>
        [...root.querySelectorAll('input')].filter(isVisible).filter((el) => {
          if (el === principalInput) return false;
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          if (['checkbox', 'radio', 'hidden', 'submit', 'button'].includes(t)) return false;
          const meta = (
            (el.getAttribute('aria-label') || '') +
            ' ' +
            (el.getAttribute('placeholder') || '') +
            ' ' +
            (el.getAttribute('name') || '')
          ).toLowerCase();
          return /filter|过滤|筛选|篩選|搜索|search|role|角色|服务|service|权限|permission/.test(meta);
        });
      for (let idx = overlayRoots.length - 1; idx >= 0; idx -= 1) {
        const hits = searchIn(overlayRoots[idx]);
        if (hits.length > 0) return hits[hits.length - 1];
        const anyInputs = [...overlayRoots[idx].querySelectorAll('input')].filter(isVisible).filter((el) => {
          if (el === principalInput) return false;
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          return !['checkbox', 'radio', 'hidden', 'submit', 'button'].includes(t);
        });
        if (anyInputs.length > 0) return anyInputs[anyInputs.length - 1];
      }
      const drawerHits = searchIn(drawer);
      return drawerHits.length > 0 ? drawerHits[drawerHits.length - 1] : null;
    };

    let readyFilter = null;
    for (let w = 0; w < 10; w += 1) {
      readyFilter = findRoleFilterInput();
      if (readyFilter) break;
      await sleep(350);
    }

    let roleOptions = [];
    const queries = [targetRoleId, 'Organization Policy Administrator', '组织政策管理员', '組織政策管理員'];
    for (const q of queries) {
      const filterInput = findRoleFilterInput() || readyFilter;
      if (filterInput) {
        setVal(filterInput, '');
        await sleep(150);
        setVal(filterInput, q);
        filterInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'r', bubbles: true }));
      }
      for (let poll = 0; poll < 10; poll += 1) {
        await sleep(450);
        roleOptions = findRoleOptions();
        if (roleOptions.length > 0) break;
      }
      if (roleOptions.length > 0) break;

      // 若出现「查看其他结果 / View more results」先点展开再查
      const scopes = getRolePickerScopes();
      for (const scope of scopes) {
        const moreBtn = [...scope.querySelectorAll('button, a, mat-option, [role="option"], [role="button"]')]
          .filter(isVisible)
          .find((el) => /查看其他结果|查看更多结果|檢視其他結果|view\\s*(?:more|other)\\s*results|show\\s*more/i.test(labelOf(el)));
        if (moreBtn) {
          moreBtn.click();
          await sleep(900);
          roleOptions = findRoleOptions();
          break;
        }
      }
      if (roleOptions.length > 0) break;
    }

    if (roleOptions.length === 0) {
      return {
        ok: false,
        reason: 'not_found',
        detail: '组织角色选择器中未匹配到「组织政策管理员 / Organization Policy Administrator (roles/orgpolicy.policyAdmin)」'
      };
    }

    const topRoleOptions = roleOptions.filter((opt) => !roleOptions.some((o) => o !== opt && opt.contains(o)));
    (topRoleOptions[0] || roleOptions[0]).click();
    await sleep(700);

    // 4. 在授权抽屉点击唯一的「保存 / Save」提交一次
    const freshDrawer = findDrawer();
    const saveScopes = [
      freshDrawer,
      freshDrawer.closest('.cdk-overlay-pane, cfc-side-panel, cfc-panel, mat-sidenav, [role="dialog"], mat-dialog-container'),
      document.querySelector('.cdk-overlay-container')
    ].filter(Boolean);
    let topSaveBtns = [];
    for (const scope of saveScopes) {
      const saveBtns = [...scope.querySelectorAll('button, [role="button"]')]
        .filter(isVisible)
        .filter((el) => /^(?:保存|儲存|save)$/i.test(labelOf(el)));
      topSaveBtns = saveBtns.filter((b) => !saveBtns.some((o) => o !== b && o.contains(b)));
      if (topSaveBtns.length > 0) break;
    }

    if (topSaveBtns.length === 0) {
      return { ok: false, reason: 'not_found', detail: '组织授权抽屉未找到「保存 / Save」按钮' };
    }
    const saveBtn = topSaveBtns[0];
    if (isDisabled(saveBtn)) {
      return { ok: false, reason: 'disabled', detail: '组织授权抽屉「保存」按钮不可点击' };
    }

    saveBtn.click();
    await sleep(2200);

    const postText = (document.body?.innerText || '').slice(0, 12000).toLowerCase();
    if (/resourcemanager\\.organizations\\.setiampolicy|permission denied|policy update failed|没有足够的权限/.test(postText)) {
      return { ok: false, reason: 'permission_denied', detail: '提交保存组织 IAM 策略被拒绝' };
    }

    return { ok: true };
  })()`)) as IamGrantOutcome
}

/**
 * Step 4A 清理原语：在 /iam-admin/iam?organizationId=<orgId> 页面仅撤回 targetEmail 的
 * 「组织政策管理员 / Organization Policy Administrator (roles/orgpolicy.policyAdmin)」角色，
 * 严格不动其他任何组织角色（例如绝不触碰 Organization Administrator / 组织管理员）。
 */
export async function revokeOrgPolicyAdminOnce(
  wc: WebContents,
  targetEmail: string
): Promise<IamGrantOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  const emailLit = JSON.stringify(targetEmail.trim().toLowerCase())

  return (await wc.executeJavaScript(`(async () => {
    const targetEmail = ${emailLit};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isDisabled = (el) =>
      Boolean(
        !el ||
          el.disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('mat-button-disabled') ||
          el.classList.contains('mdc-button--disabled')
      );
    const textWithoutIcons = (el) => {
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const v = (node.nodeValue || '').trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType !== 1) return;
        if (
          node.matches &&
          node.matches('mat-icon, .material-icons, .google-material-icons, .google-symbols, .material-symbols-outlined, svg')
        ) {
          return;
        }
        for (const child of node.childNodes) walk(child);
      };
      walk(el);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const labelOf = (el) => {
      const clean = textWithoutIcons(el);
      const rawText = ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
      const aria = ((el.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim();
      const title = ((el.getAttribute('title') || '') + '').replace(/\\s+/g, ' ').trim();
      if (clean) return clean;
      if (aria || title) return aria || title;
      return rawText;
    };
    const metaLabelOf = (el) =>
      [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
        .join(' ')
        .replace(/\\s+/g, ' ')
        .trim();
    const setVal = (input, val) => {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const findPrincipalRow = () => {
      const rows = [...document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"], [role="row"]')].filter(isVisible);
      return rows.find((row) => (row.textContent || '').toLowerCase().includes(targetEmail)) || null;
    };

    // 等待组织 IAM 主表加载完成（最多 10 秒），避免冷渲染未结束就误判未定位到账号
    let row = null;
    for (let wait = 0; wait < 20; wait += 1) {
      row = findPrincipalRow();
      if (row) break;
      const hasAnyRows = document.querySelectorAll('table tbody tr, [role="rowgroup"] [role="row"]').length > 0;
      const hasSpinner = Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));
      if (hasAnyRows && !hasSpinner && wait >= 3) break;
      await sleep(500);
    }

    // 确保处于「按主账号查看 / View by principals」视图
    if (!row) {
      const byPrincipalTab = [...document.querySelectorAll('button, [role="tab"], a')]
        .filter(isVisible)
        .find((el) => /按主账号查看|依主體檢視|view\\s*by\\s*principals/i.test(labelOf(el)));
      if (byPrincipalTab) {
        byPrincipalTab.click();
        await sleep(900);
        row = findPrincipalRow();
      }
    }

    // 若表格分页较多未直接出现，用表头过滤框定位目标邮箱
    if (!row) {
      const filterInput = [...document.querySelectorAll('input')].filter(isVisible).find((el) => {
        if (el.closest('cfc-search-bar, [role="search"], header')) return false;
        const meta = (
          (el.getAttribute('aria-label') || '') +
          ' ' +
          (el.getAttribute('placeholder') || '') +
          ' ' +
          (el.getAttribute('name') || '')
        ).toLowerCase();
        return /filter|过滤|篩選|筛选|搜索|search/.test(meta);
      });
      if (filterInput) {
        setVal(filterInput, targetEmail);
        filterInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        filterInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        await sleep(1200);
        row = findPrincipalRow();
      }
    }

    if (!row) {
      return { ok: false, reason: 'not_found', detail: '组织 IAM 表格中未定位到账号 ' + targetEmail };
    }

    // 点击该主账号行内的「编辑主账号 / Edit principal」铅笔按钮
    const rowButtons = [...row.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const editBtn =
      rowButtons.find((b) => {
        const meta = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + labelOf(b)).toLowerCase();
        return /编辑|編輯|edit/.test(meta);
      }) ||
      rowButtons.find((b) =>
        [...b.querySelectorAll('mat-icon, svg')].some((ic) => /edit|create|pencil/i.test((ic.textContent || '') + ' ' + (ic.getAttribute('data-icon-name') || '')))
      );

    if (!editBtn || isDisabled(editBtn)) {
      return { ok: false, reason: 'permission_denied', detail: '未能点击该账号的「编辑主账号」按钮' };
    }

    editBtn.scrollIntoView?.({ block: 'center' });
    editBtn.click();
    await sleep(1200);

    // 定位打开的「编辑权限 / Edit access」侧滑抽屉
    const panels = [
      ...document.querySelectorAll('cfc-side-panel, cfc-panel, mat-sidenav, [role="dialog"], mat-dialog-container, form')
    ].filter((el) => {
      if (!isVisible(el)) return false;
      const txt = (el.innerText || '').toLowerCase();
      return txt.includes(targetEmail) || /编辑权限|編輯存取權|edit\\s*access|分配角色|assign\\s*roles/.test(txt);
    });
    const drawer =
      panels.find((p) => !panels.some((o) => o !== p && p.contains(o))) ||
      panels[panels.length - 1] ||
      document.body;

    // 找出抽屉里所有单个角色的删除垃圾桶按钮
    const isDeleteRoleBtn = (btn) => {
      const aria = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('title') || '') + ' ' + labelOf(btn)).toLowerCase();
      if (/删除角色|移除角色|刪除角色|delete\\s*role|remove\\s*role/.test(aria)) return true;
      const iconText = [...btn.querySelectorAll('mat-icon, svg')]
        .map((ic) => ((ic.textContent || '') + ' ' + (ic.getAttribute('data-icon-name') || '')).toLowerCase())
        .join(' ');
      return /delete|trash|remove_circle/.test(iconText) && !/删除主账号|delete\\s*principal|移除主账号/.test(aria);
    };

    const allDelBtns = [...drawer.querySelectorAll('button, [role="button"]')].filter((b) => isVisible(b) && isDeleteRoleBtn(b));
    const topDelBtns = allDelBtns.filter((b) => !allDelBtns.some((o) => o !== b && o.contains(b)));

    const matchesPolicyAdminRole = (txt) => {
      const clean = (txt || '').replace(/\\s+/g, ' ').trim();
      const hasPolicyAdmin =
        /组织政策管理员|組織政策管理員|organization\\s*policy\\s*administrator|roles\\/orgpolicy\\.policyadmin/i.test(clean);
      const hasOtherDangerous =
        /\\borganization\\s+administrator\\b|组织管理员|組織管理員|billing\\s*account|结算账号|所有者|\\bowner\\b/i.test(clean);
      return hasPolicyAdmin && !hasOtherDangerous;
    };

    // 对每个删除按钮向上寻找仅包裹该单条角色的最近容器（绝不跨多条角色）
    let removedCount = 0;
    for (const delBtn of topDelBtns) {
      let node = delBtn.parentElement;
      let singleRoleContainer = null;
      for (let depth = 0; depth < 6 && node && node !== drawer; depth += 1) {
        const innerDels = topDelBtns.filter((d) => node.contains(d));
        if (innerDels.length > 1) break;
        const txt = (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim();
        if (txt.length >= 4 && txt.length <= 260) {
          singleRoleContainer = node;
          if (/组织政策管理员|組織政策管理員|organization\\s*policy\\s*administrator|roles\\/orgpolicy\\.policyadmin/i.test(txt)) {
            break;
          }
        }
        node = node.parentElement;
      }

      if (singleRoleContainer && matchesPolicyAdminRole(singleRoleContainer.innerText || singleRoleContainer.textContent || '')) {
        delBtn.scrollIntoView?.({ block: 'center' });
        delBtn.click();
        removedCount += 1;
        await sleep(500);
      }
    }

    if (removedCount === 0) {
      // 已不存在该角色，取消关闭抽屉即可
      const cancelBtn = [...drawer.querySelectorAll('button, [role="button"]')]
        .filter(isVisible)
        .find((b) => /^(?:取消|cancel|关闭|close)$/i.test(labelOf(b)));
      if (cancelBtn) cancelBtn.click();
      return { ok: true, detail: '账号当前已无组织政策管理员角色，无需撤回' };
    }

    // 点击「保存 / Save」提交撤回
    const saveScopes = [
      drawer,
      drawer.closest('.cdk-overlay-pane, cfc-side-panel, cfc-panel, mat-sidenav, [role="dialog"], mat-dialog-container'),
      document.querySelector('.cdk-overlay-container')
    ].filter(Boolean);
    let topSaveBtns = [];
    for (const scope of saveScopes) {
      const saveBtns = [...scope.querySelectorAll('button, [role="button"]')]
        .filter(isVisible)
        .filter((el) => /^(?:保存|儲存|save)$/i.test(labelOf(el)));
      topSaveBtns = saveBtns.filter((b) => !saveBtns.some((o) => o !== b && o.contains(b)));
      if (topSaveBtns.length > 0) break;
    }

    if (topSaveBtns.length === 0 || isDisabled(topSaveBtns[0])) {
      return { ok: false, reason: 'not_found', detail: '撤回角色后未找到可用的「保存」按钮' };
    }

    topSaveBtns[0].click();
    await sleep(2000);
    return { ok: true, detail: '已撤回临时组织政策管理员角色（保留其他所有原有角色）' };
  })()`)) as IamGrantOutcome
}
