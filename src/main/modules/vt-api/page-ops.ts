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
import { hasVertexPredictRole } from './call-test'
import {
  extractProjectIdFromUrl,
  isValidProjectId,
  isValidServiceAccountEmail,
  maskApiKeyValue,
  redactSensitiveText
} from './redaction'

export interface ProjectDiscoverySnapshot {
  href: string
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  currentProjectId: string | null
  projects: VtApiProjectOption[]
  loading: boolean
}

export interface VertexApiLibrarySnapshot {
  href: string
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  billingRestricted: boolean
  state: 'enabled' | 'not_enabled' | 'enabling' | 'ambiguous' | 'unknown'
  enableButtonCount: number
  loading: boolean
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
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  billingRestricted: boolean
  loading: boolean
  createButtonState: 'enabled' | 'disabled_by_policy' | 'disabled_other' | 'ambiguous' | 'not_found'
  policyBlocked: boolean
  policyConstraintFound: boolean
  keys: ApiKeyRowMetadata[]
}

export interface OrgPolicyInspectionSnapshot {
  href: string
  needLogin: boolean
  needMfa: boolean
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

/** 通用只读探测：发现当前页面项目 ID 与当前登录身份有访问权的全部 Google Cloud 项目 */
export async function inspectProjectsOnConsole(wc: WebContents): Promise<ProjectDiscoverySnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      currentProjectId: null,
      projects: [],
      loading: false
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 12000);
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('accounts.google.com/v3/signin/challenge') ||
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證|verify it'?s you|验证您的身份/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') ||
        lowerHref.includes('/servicelogin') ||
        (lowerBody.includes('sign in') && lowerBody.includes('google account') && !lowerHref.includes('console.cloud.google.com')));
    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|无权访问/.test(lowerBody);

    const loading = Boolean(
      document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]') &&
        bodyText.trim().length < 220
    );

    const found = new Map();
    const pidRe = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,30}[a-z0-9]$/;
    const pNumRe = /^\\d{8,16}$/;

    const pushProj = (pid, name, num) => {
      if (!pid || !pidRe.test(pid)) return;
      if (['billing', 'welcome', 'iam-admin', 'agent-platform', 'vertex-ai', 'projectselector2'].includes(pid)) return;
      const prev = found.get(pid);
      if (!prev) {
        found.set(pid, {
          projectId: pid,
          name: (name || pid).trim().slice(0, 100),
          projectNumber: num && pNumRe.test(num) ? num : undefined
        });
      } else if (name && prev.name === pid) {
        prev.name = name.trim().slice(0, 100);
      }
    };

    // 1. 解析资源管理器 / 项目选择表格行（table tr / [role="row"]）
    const rows = document.querySelectorAll('table tr, [role="row"]');
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"]')].map((c) =>
        (c.textContent || '').replace(/\\s+/g, ' ').trim()
      );
      if (cells.length >= 2) {
        let pid = '';
        let name = '';
        let num = '';
        for (const cell of cells) {
          if (!pid && pidRe.test(cell)) {
            pid = cell;
          } else if (!num && pNumRe.test(cell)) {
            num = cell;
          } else if (!name && cell.length > 0 && cell.length < 80 && !/^\\d+$/.test(cell)) {
            name = cell;
          }
        }
        if (pid) pushProj(pid, name || pid, num);
      }
      // 顺带扫行内带 ?project= 的链接
      for (const a of row.querySelectorAll('a[href*="project="]')) {
        try {
          const u = new URL(a.getAttribute('href') || '', location.origin);
          const p = u.searchParams.get('project');
          if (p) pushProj(p, (a.textContent || '').replace(/\\s+/g, ' ').trim() || p, '');
        } catch {}
      }
    }

    // 2. 扫页面所有带 ?project= 参数的控制台链接（作为补充）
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

    // 3. 从当前 URL 抽取 project 参数
    let currentPid = null;
    try {
      const u = new URL(href);
      const p = u.searchParams.get('project');
      if (p && pidRe.test(p)) {
        currentPid = p;
        // 尝试从顶部项目切换按钮拿显示名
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

    return {
      href,
      needLogin,
      needMfa,
      accessDenied,
      currentProjectId: currentPid,
      projects: list.slice(0, 80),
      loading
    };
  })()`)) as ProjectDiscoverySnapshot

  const urlPid = extractProjectIdFromUrl(raw.href)
  const cleanProjects = (raw.projects || []).filter((p) => isValidProjectId(p.projectId))
  return {
    ...raw,
    currentProjectId: raw.currentProjectId && isValidProjectId(raw.currentProjectId) ? raw.currentProjectId : urlPid,
    projects: cleanProjects
  }
}

/** 尝试点击控制台顶部项目选择器以展开当前账号全部可访问项目（只读打开弹窗） */
export async function openProjectSwitcherReadOnly(wc: WebContents): Promise<boolean> {
  if (wc.isDestroyed()) return false
  return (await wc
    .executeJavaScript(`(() => {
      const candidates = [
        ...document.querySelectorAll('cfc-switcher-button button, cfc-switcher-button, button[aria-label*="选择项目"], button[aria-label*="選擇專案"], button[aria-label*="Select a project" i], button[data-test-id*="project-switcher" i]')
      ].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (candidates.length === 0) return false;
      candidates[0].click();
      return true;
    })()`)
    .catch(() => false)) as boolean
}

/** Step 3：检查目标项目的 Vertex AI API (aiplatform.googleapis.com) 启用与资格状态 */
export async function inspectVertexApiLibrary(wc: WebContents): Promise<VertexApiLibrarySnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      billingRestricted: false,
      state: 'unknown',
      enableButtonCount: 0,
      loading: false
    }
  }

  return (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 12000);
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));

    const accessDenied =
      /you do not have sufficient permissions|permission denied|doesn'?t have permission|您没有足够的权限|您沒有足夠的權限|没有访问.*权限|无权访问/.test(lowerBody);
    const billingRestricted =
      /billing must be enabled|enable billing|billing account.*closed|billing account.*suspended|需要启用结算|必须启用结算|结算账号已停用|結算帳戶已停用|帐号已暂停/.test(lowerBody);

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };

    const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const labelOf = (el) =>
      ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
        .replace(/\\s+/g, ' ')
        .trim();

    const enableBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:启用|啟用|enable)$/i.test(txt);
    });
    const manageBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:管理|manage|停用 api|disable api)$/i.test(txt);
    });

    const onApiDetailRoute = /\\/apis\\/api\\/aiplatform\\.googleapis\\.com\\/(?:overview|metrics|quotas|credentials)/i.test(
      lowerHref
    );
    const hasEnabledBadge =
      onApiDetailRoute ||
      /api enabled|api 已启用|api 已啟用|已启用此 api|已啟用此 api/i.test(bodyText) ||
      manageBtns.length > 0;
    const isEnabling = /enabling|正在启用|正在啟用/i.test(bodyText);

    const loading =
      !hasEnabledBadge &&
      enableBtns.length === 0 &&
      !accessDenied &&
      !billingRestricted &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

    let state = 'unknown';
    if (hasEnabledBadge) state = 'enabled';
    else if (isEnabling) state = 'enabling';
    else if (enableBtns.length === 1) state = 'not_enabled';
    else if (enableBtns.length > 1) state = 'ambiguous';

    return {
      href,
      needLogin,
      needMfa,
      accessDenied,
      billingRestricted,
      state,
      enableButtonCount: enableBtns.length,
      loading
    };
  })()`)) as VertexApiLibrarySnapshot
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
    const btns = [...document.querySelectorAll('button, a[role="button"], [role="button"]')]
      .filter(isVisible)
      .filter((el) => {
        const txt = ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
          .replace(/\\s+/g, ' ')
          .trim();
        return /^(?:启用|啟用|enable)$/i.test(txt);
      });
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

/** Step 4 & Step 5 只读探测：检查 Gemini 平台 API 密钥页状态并读取非敏感密钥行列表（严禁读取任何 AIza 明文） */
export async function inspectGeminiApiKeysPage(wc: WebContents): Promise<GeminiApiKeysPageSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      billingRestricted: false,
      loading: false,
      createButtonState: 'not_found',
      policyBlocked: false,
      policyConstraintFound: false,
      keys: []
    }
  }

  const constraint = JSON.stringify(VT_API_CONSTRAINT_NAME)
  const raw = (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 18000);
    const lowerBody = bodyText.toLowerCase();
    const constraintName = ${constraint}.toLowerCase();

    const needMfa =
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));

    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|无权访问/.test(lowerBody);
    const billingRestricted =
      /billing must be enabled|enable billing|billing account.*suspended|需要启用结算|必须启用结算|结算账号已停用/.test(lowerBody);

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const labelOf = (el) =>
      ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
        .replace(/\\s+/g, ' ')
        .trim();

    const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const createBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:\\+?\\s*)?(?:创建\\s*api\\s*密钥|建立\\s*api\\s*金鑰|create\\s*api\\s*key)$/i.test(txt);
    });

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
        /gemini\\s*platform|gemini\\s*平台|vertex\\s*ai|aiplatform\\.googleapis\\.com|generative\\s*language/i.test(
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

    const loading =
      createBtns.length === 0 &&
      keys.length === 0 &&
      !policyBlocked &&
      !accessDenied &&
      !billingRestricted &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

    return {
      href,
      needLogin,
      needMfa,
      accessDenied,
      billingRestricted,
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

/** Step 4 只读探测：检查目标项目的组织策略页（判断编辑权、现有 allowedServices 与复杂规则） */
export async function inspectOrgPolicyPage(wc: WebContents): Promise<OrgPolicyInspectionSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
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
  return (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 16000);
    const lowerBody = bodyText.toLowerCase();
    const targetService = ${targetSvc};

    const needMfa =
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const labelOf = (el) =>
      ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
        .replace(/\\s+/g, ' ')
        .trim();

    const buttons = [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);
    const editBtns = buttons.filter((el) => {
      const txt = labelOf(el);
      return /^(?:管理政策|管理策略|编辑政策|编辑策略|管理規則|manage policy|edit policy)$/i.test(txt);
    });

    const missingAdminText =
      /orgpolicy\\.policy\\.set|organization policy administrator|组织政策管理员|組織政策管理員|additional permissions required|需要额外权限|需要額外權限|you don'?t have permission to edit/i.test(
        bodyText
      );

    const enabledEditBtns = editBtns.filter(
      (b) =>
        !b.disabled &&
        b.getAttribute('aria-disabled') !== 'true' &&
        !b.classList.contains('mat-button-disabled')
    );

    const canEdit = enabledEditBtns.length === 1 && !missingAdminText;

    // 检测复杂继承、条件表达式（CEL Condition）或多条冲突规则
    let isComplex = false;
    let complexReason = null;
    if (/condition\\s*:|条件\\s*[:：]|條件\\s*[:：]|cel\\s*expression|conditional rule|条件规则/i.test(bodyText)) {
      isComplex = true;
      complexReason = '检测到条件策略规则（Condition / CEL）';
    } else if (/dry[- ]?run|试运行|試運行/i.test(bodyText) && /merge with parent|与父级合并|與父層合併/i.test(bodyText)) {
      isComplex = true;
      complexReason = '检测到复杂父级合并与试运行策略';
    }

    // 抽取已确认的 allowedServices (*.googleapis.com)
    const svcMatches = bodyText.match(/\\b[a-z0-9-]+\\.googleapis\\.com\\b/gi) || [];
    const existingAllowedServices = [...new Set(svcMatches.map((s) => s.toLowerCase()))];
    const alreadyAllowsTarget = existingAllowedServices.includes(targetService);

    let enforcementState = 'unknown';
    if (/not enforced|未强制执行|未強制執行|inactive|未生效/i.test(bodyText)) {
      enforcementState = 'not_enforced';
    } else if (/enforced|已强制执行|已強制執行|强制执行|強制執行|active/i.test(bodyText)) {
      enforcementState = 'enforced';
    }

    const accessDenied =
      !canEdit &&
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限/.test(lowerBody);

    const loading =
      editBtns.length === 0 &&
      !missingAdminText &&
      !accessDenied &&
      Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

    return {
      href,
      needLogin,
      needMfa,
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
}

/** Step 4 写入原语：用户通过原生策略变更确认 Sheet 后，在项目级组织策略编辑页追加目标服务并提交一次 */
export async function applyOrgPolicyServiceAppendOnce(
  wc: WebContents,
  serviceToAppend: string
): Promise<ClickActionOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  const svcJson = JSON.stringify(serviceToAppend)

  return (await wc.executeJavaScript(`(async () => {
    const targetSvc = ${svcJson};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const labelOf = (el) =>
      ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
        .replace(/\\s+/g, ' ')
        .trim();

    // 1. 若还在详情页，点击唯一「管理政策 / Manage policy」按钮进入编辑页
    const findButtons = () =>
      [...document.querySelectorAll('button, a[role="button"], [role="button"]')].filter(isVisible);

    const editBtns = findButtons().filter((el) =>
      /^(?:管理政策|管理策略|编辑政策|编辑策略|manage policy|edit policy)$/i.test(labelOf(el))
    );
    if (editBtns.length === 1) {
      if (editBtns[0].disabled || editBtns[0].getAttribute('aria-disabled') === 'true') {
        return { ok: false, reason: 'disabled', detail: '策略编辑按钮不可用（权限不足）' };
      }
      editBtns[0].click();
      await sleep(1600);
    }

    // 2. 选择「覆盖父级政策 / Override parent's policy」（仅针对所选项目）
    const radios = [...document.querySelectorAll('input[type="radio"], [role="radio"]')].filter(isVisible);
    const overrideRadio = radios.find((el) => {
      const container = el.closest('label, mat-radio-button, .mdc-form-field, div') || el;
      const txt = labelOf(container);
      return /override parent|覆盖父|覆蓋父|自定义|自訂|customize/i.test(txt);
    });
    if (overrideRadio) {
      const checked =
        overrideRadio.checked === true || overrideRadio.getAttribute('aria-checked') === 'true';
      if (!checked) {
        overrideRadio.click();
        await sleep(800);
      }
    }

    // 3. 确认规则保持「强制执行 / Enforced」，绝不改成关闭强制
    const bodyText = (document.body?.innerText || '').toLowerCase();
    if (/condition\\s*:|条件规则|conditional rule/.test(bodyText)) {
      return { ok: false, reason: 'complex', detail: '编辑页检测到条件规则，已停止自动提交' };
    }

    // 4. 若页面有「添加规则 / Add a rule」或参数「编辑 / Edit」且尚无参数输入框，先点一次打开规则/参数编辑器
    const findAllowedInput = () => {
      const inputs = [...document.querySelectorAll('input[type="text"], input:not([type]), textarea')].filter(isVisible);
      return inputs.filter((el) => {
        const meta = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.getAttribute('name') || '',
          labelOf(el.closest('mat-form-field, .cfc-form-field, label, div') || el)
        ]
          .join(' ')
          .toLowerCase();
        return /allowedservices|allowed\\s*services|service|服务|服務|值|value/i.test(meta);
      });
    };

    let svcInputs = findAllowedInput();
    if (svcInputs.length === 0) {
      const addRuleOrEditBtn = findButtons().find((el) =>
        /^(?:\\+?\\s*)?(?:添加规则|新增規則|add\\s*a\\s*rule|编辑|編輯|edit|添加值|新增值|添加服务|add\\s*value|add\\s*allowed\\s*service)$/i.test(
          labelOf(el)
        )
      );
      if (addRuleOrEditBtn) {
        addRuleOrEditBtn.click();
        await sleep(750);
        // 若展开了参数编辑面板，优先选择「User-defined / 用户定义」并再次点击「编辑 / 添加值」
        const paramEditBtn = findButtons().find((el) =>
          /^(?:编辑|編輯|edit|添加值|新增值|add\\s*value|add\\s*allowed\\s*service)$/i.test(labelOf(el))
        );
        if (paramEditBtn) {
          paramEditBtn.click();
          await sleep(650);
        }
        const userDefRadio = [...document.querySelectorAll('input[type="radio"], [role="radio"]')]
          .filter(isVisible)
          .find((el) => {
            const container = el.closest('label, mat-radio-button, .mdc-form-field, div') || el;
            return /user[- ]?defined|用户定义|使用者自訂|自定义|自訂/i.test(labelOf(container));
          });
        if (userDefRadio) {
          const checked =
            userDefRadio.checked === true || userDefRadio.getAttribute('aria-checked') === 'true';
          if (!checked) {
            userDefRadio.click();
            await sleep(500);
          }
        }
        svcInputs = findAllowedInput();
      }
    }

    if (svcInputs.length === 0) {
      return {
        ok: false,
        reason: 'not_found',
        detail: '未在策略编辑页找到 allowedServices 输入控件，请人工核对'
      };
    }

    // 仅向空输入框或唯一 allowedServices 框追加 aiplatform.googleapis.com（绝不覆盖已有服务）
    const emptyInput = svcInputs.find((el) => !(el.value || '').trim());
    const targetInput = emptyInput || (svcInputs.length === 1 ? svcInputs[0] : null);
    if (!targetInput) {
      return {
        ok: false,
        reason: 'ambiguous',
        detail: '匹配到多个非空策略输入框，为避免覆盖已有 allowedServices 已停手'
      };
    }

    const curVal = (targetInput.value || '').trim();
    const nextVal = curVal
      ? curVal.toLowerCase().includes(targetSvc)
        ? curVal
        : curVal + ',' + targetSvc
      : targetSvc;

    targetInput.focus();
    const proto =
      targetInput.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(targetInput, nextVal);
    else targetInput.value = nextVal;
    targetInput.dispatchEvent(new Event('input', { bubbles: true }));
    targetInput.dispatchEvent(new Event('change', { bubbles: true }));
    targetInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(600);

    // 5. 若有规则卡片内「完成 / Done」按钮先点一次
    const doneBtn = findButtons().find((el) => /^(?:完成|done)$/i.test(labelOf(el)));
    if (doneBtn) {
      doneBtn.click();
      await sleep(500);
    }

    // 6. 单次点击「设置政策 / 保存 / Set policy / Save」提交
    const saveBtns = findButtons().filter((el) =>
      /^(?:设置政策|設定政策|保存|儲存|set policy|save)$/i.test(labelOf(el))
    );
    if (saveBtns.length === 0) {
      return { ok: false, reason: 'not_found', detail: '未找到策略提交按钮（设置政策 / Save）' };
    }
    if (saveBtns.length > 1) {
      return { ok: false, reason: 'ambiguous', detail: '匹配到多个提交按钮，为防误操作已停止' };
    }
    if (saveBtns[0].disabled || saveBtns[0].getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '策略提交按钮处于禁用状态，请人工检查表单校验' };
    }
    saveBtns[0].click();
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
    const labelOf = (el) =>
      ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
        .replace(/\\s+/g, ' ')
        .trim();

    const findCreateBtns = () =>
      [...document.querySelectorAll('button, a[role="button"], [role="button"]')]
        .filter(isVisible)
        .filter((el) =>
          /^(?:\\+?\\s*)?(?:创建\\s*api\\s*密钥|建立\\s*api\\s*金鑰|create\\s*api\\s*key)$/i.test(labelOf(el))
        );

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

    // 若点击后弹出二次确认对话框（含「创建 / Create」提交按钮），单次确认提交
    await sleep(900);
    const dialogs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(isVisible);
    if (dialogs.length === 1) {
      const dialogConfirmBtns = [...dialogs[0].querySelectorAll('button')]
        .filter(isVisible)
        .filter((el) => /^(?:创建|建立|create|确认|confirm)$/i.test(labelOf(el)));
      if (dialogConfirmBtns.length === 1 && !dialogConfirmBtns[0].disabled) {
        dialogConfirmBtns[0].click();
      }
    }
    return { ok: true };
  })()`)) as ClickActionOutcome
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

    // 1. 优先从带「服务账号 / Service account」语义标签的容器、表单字段、描述项或表格行提取
    const saLabelRe = /service\\s*account|服务账号|服務帳戶|服務帳號|bound\\s*service|关联.*服务账号|绑定.*服务账号/i;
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
      /gemini\\s*platform|gemini\\s*平台|vertex\\s*ai|aiplatform\\.googleapis\\.com|generative\\s*language/i.test(
        bodyText
      );
    const restrictionText = isVertexRestricted ? 'Vertex AI API / aiplatform.googleapis.com' : '';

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
        restrictionText: /vertex|gemini|aiplatform/i.test(rowText) ? 'Vertex AI API' : '',
        createdText: '',
        detailHref,
        isVertexRestricted: /vertex|gemini|aiplatform/i.test(rowText),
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
    const labelOf = (el) =>
      ((el.innerText || el.textContent || el.getAttribute('aria-label') || '') + '')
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
            if (/^(?:继承|繼承|inherited|编辑|編輯|edit|查看|檢視|view|分析|analyze)/i.test(p)) continue;
            if (!detectedRoles.includes(p)) detectedRoles.push(p);
          }
        }
      }

      const loading =
        rows.length === 0 &&
        topGrantBtns.length === 0 &&
        !accessDenied &&
        Boolean(document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]'));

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
  })()`)) as Omit<ProjectIamInspectionSnapshot, 'hasPredictRole'>

  const cleanRoles = (raw.detectedRoles || []).map((r) => redactSensitiveText(r).slice(0, 120)).filter(Boolean)
  return {
    ...raw,
    detectedRoles: cleanRoles,
    hasPredictRole: hasVertexPredictRole(cleanRoles)
  }
}

/**
 * Step 6C 写入原语：经用户原生确认后，在当前项目 /iam-admin/iam 页面为绑定服务账号补授 roles/aiplatform.user（仅提交一次）。
 */
export async function grantProjectIamRoleOnce(
  wc: WebContents,
  serviceAccountEmail: string,
  roleId: string = VT_API_RECOMMENDED_SA_ROLE
): Promise<IamGrantOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '标签页已销毁' }
  const emailLit = JSON.stringify(serviceAccountEmail.trim().toLowerCase())
  const roleLit = JSON.stringify(roleId.trim())

  return (await wc.executeJavaScript(`(async () => {
    const targetEmail = ${emailLit};
    const targetRoleId = ${roleLit};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
    const setVal = (input, val) => {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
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
      // 取最内层匹配的面板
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

    // 若弹出下拉联想匹配该服务账号，优先点击确认；否则按 Enter 提交芯片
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

    // 3. 打开「选择角色 / Select a role」下拉并精确选中 roles/aiplatform.user（Vertex AI User）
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
      return { ok: false, reason: 'not_found', detail: '未在授权面板中找到「选择角色」下拉控件' };
    }

    roleTrigger.click();
    await sleep(750);

    // 严格限定在角色选择浮层容器内查找，绝不落回背景 IAM 主表的 <tr> 行（防止误点已带 Vertex AI User 的其他成员）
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
      const exactTitleMatched = [];
      const fallbackMatched = [];
      for (const scope of scopes) {
        const candidates = [
          ...scope.querySelectorAll('mat-option, [role="option"], [role="menuitem"], li, button, tr')
        ];
        for (const el of candidates) {
          if (seen.has(el) || !isVisible(el)) continue;
          // 防护：即使兜底到 drawer，也不允许命中背景主 IAM 表格行
          if (el.tagName === 'TR' && el.closest('table') && !el.closest('.cdk-overlay-container, .cfc-menu-panel, cfc-role-picker, [role="listbox"], [role="menu"]')) {
            continue;
          }
          const titleEl = el.querySelector('.cfc-iam-role-picker-role-title');
          const titleTxt = (
            (titleEl ? titleEl.textContent : (el.innerText || el.textContent || '').split(/\\r?\\n/)[0]) || ''
          )
            .replace(/\\s+/g, ' ')
            .trim();
          if (/^(?:vertex\\s*ai|agent\\s*platform|gemini\\s*platform)\\s*(?:user|用户|使用者)$/i.test(titleTxt)) {
            seen.add(el);
            exactTitleMatched.push(el);
            continue;
          }
          const fullTxt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!fullTxt || fullTxt.length > 320) continue;
          const matchesUser =
            /^(?:vertex\\s*ai|agent\\s*platform|gemini\\s*platform)\\s*(?:user|用户|使用者)(?:\\s|$|[（(,:：])/i.test(titleTxt) ||
            fullTxt.toLowerCase().includes(targetRoleId.toLowerCase());
          const excluded =
            /admin|管理员|管理員|service\\s*agent|服务代理|服務代理|viewer|查看者|檢視者|express|colab|featurestore|workbench|migrator|model\\s*monitoring|custom\\s*code|provisioned|tuning|batch|rag|telemetry|extension|eval|prediction/i.test(
              titleTxt || fullTxt
            );
          if (matchesUser && !excluded) {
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

    let roleOptions = [];
    // 等待筛选输入框实际挂载（Google 角色浮层首次打开常有异步动画与目录拉取）
    let readyFilter = null;
    for (let w = 0; w < 10; w += 1) {
      readyFilter = findRoleFilterInput();
      if (readyFilter) break;
      await sleep(350);
    }

    const queries = [targetRoleId, 'Agent Platform User', 'Vertex AI User', 'Vertex AI 用户'];
    for (const q of queries) {
      const filterInput = findRoleFilterInput() || readyFilter;
      if (filterInput) {
        setVal(filterInput, '');
        await sleep(150);
        setVal(filterInput, q);
        filterInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'r', bubbles: true }));
      }
      // 轮询最多 4.5 秒等待异步搜索结果渲染（首次展开角色目录往往耗时 2~4 秒）
      for (let poll = 0; poll < 10; poll += 1) {
        await sleep(450);
        roleOptions = findRoleOptions();
        if (roleOptions.length > 0) break;
      }
      if (roleOptions.length > 0) break;
      if (await clickViewMoreResultsIfPresent()) {
        roleOptions = findRoleOptions();
        if (roleOptions.length > 0) break;
      }
      // 若左侧分类栏仅显示「Vertex AI」分类，仅在角色浮层内先点分类再找右侧角色
      const pickerScopes = getRolePickerScopes();
      let categoryItem = null;
      for (const scope of pickerScopes) {
        categoryItem = [...scope.querySelectorAll('[role="option"], mat-option, [role="menuitem"], li, button, tr')]
          .filter(isVisible)
          .find((el) => /^(?:vertex\\s*ai|agent\\s*platform)$/i.test((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()));
        if (categoryItem) break;
      }
      if (categoryItem) {
        categoryItem.click();
        await sleep(650);
        roleOptions = findRoleOptions();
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
          '角色选择器中未匹配到 Vertex AI User / Agent Platform User (roles/aiplatform.user)' +
          (seenTitles.length ? ' [当前可见: ' + seenTitles.join(' / ') + ']' : ' [浮层无候选角色]')
      };
    }

    // 优先点最内层可点击元素
    const topRoleOptions = roleOptions.filter((opt) => !roleOptions.some((o) => o !== opt && opt.contains(o)));
    (topRoleOptions[0] || roleOptions[0]).click();
    await sleep(700);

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
        detail: '提交保存 IAM 策略被拒绝（当前账号无权授予 roles/aiplatform.user）'
      };
    }

    return { ok: true };
  })()`)) as IamGrantOutcome
}
