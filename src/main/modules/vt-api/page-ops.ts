// Vertex API Key 自动化：Google Cloud 官方控制台固定语义 DOM 探测与交互原语
// 严格约束：
// 1. 仅内置固定步骤探针，绝不接收任意脚本/选择器/URL；
// 2. 零 innerHTML / 零 eval，100% 兼容 Google Trusted Types CSP；
// 3. 按控件语义（role/aria-label/button/a）与受支持语言（zh-CN/zh-TW/en）匹配，命中 0 个或多个歧义控件即停手；
// 4. 严禁读取或回传任何完整 API Key 明文（AIza...）。

import type { WebContents } from 'electron'
import type { VtApiProjectOption } from '../../../shared/modules'
import { VT_API_CONSTRAINT_NAME, VT_API_TARGET_SERVICE } from '../../../shared/modules'
import { extractProjectIdFromUrl, isValidProjectId, redactSensitiveText } from './redaction'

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
  restrictionText: string
  createdText: string
  detailHref: string | null
  isVertexRestricted: boolean
  isSyncing: boolean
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
      return /^(?:管理|manage)$/i.test(txt);
    });

    const hasEnabledBadge =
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

    // 脱敏读取表格中的密钥非敏感元数据行（绝不读取任何包含完整 AIza 密钥的输入框或拷贝控件）
    const secretRe = /AIza[0-9A-Za-z_-]{16,}/g;
    const scrub = (s) => (s || '').replace(secretRe, '[REDACTED]').replace(/\\s+/g, ' ').trim();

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

      const maskedMatch = rowText.match(/(?:AIza[•*…]{2,}[A-Za-z0-9_-]{2,6}|[•*]{4,}[A-Za-z0-9_-]{3,6})/);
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
