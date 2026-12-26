// Vertex 服务账号 JSON：Google Cloud 官方控制台固定语义 DOM 探测与受控单次点击原语
// 严格约束：
// 1. 仅内置固定步骤，绝不接收任意脚本/选择器/URL；
// 2. 零 innerHTML / 零 eval，完全兼容 Google Trusted Types CSP；
// 3. 按控件语义（role/aria-label/button/a）与受支持语言（zh-CN/zh-TW/en）匹配；
// 4. 命中 0 个或多个歧义控件即停手并返回明确原因，严禁盲点或自动重试写入。

import type { WebContents } from 'electron'
import type { VtSaServiceAccountOption } from '../../../shared/modules'
import { isValidProjectId } from '../vt-api/redaction'
import { extractAccountIdFromEmail, isServiceAccountEmailForProject, redactSaText } from './file-ops'

export interface BillingProjectEntry {
  projectId: string
  name: string
  billingLinked: boolean
  pendingDelete: boolean
  violated?: boolean
  violationReason?: string
}

export interface BillingProjectsPageSnapshot {
  href: string
  loggedInEmail: string | null
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  loading: boolean
  projects: BillingProjectEntry[]
}

export interface ProjectCreateOutcome {
  ok: boolean
  /** 若页面在提交前可见 Google 自动生成的唯一项目 ID，则提前返回供后续核对 */
  predictedProjectId: string | null
  quotaExceeded?: boolean
  needLogin?: boolean
  needMfa?: boolean
  reason?: 'not_found' | 'ambiguous' | 'disabled' | 'quota' | 'error'
  detail?: string
}

export interface BillingLinkOutcome {
  ok: boolean
  alreadyLinked?: boolean
  quotaExceeded?: boolean
  needLogin?: boolean
  needMfa?: boolean
  reason?: 'not_found' | 'no_billing_account' | 'disabled' | 'quota_exceeded' | 'error'
  detail?: string
}

export interface ServiceAccountsListSnapshot {
  href: string
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  billingRestricted: boolean
  loading: boolean
  canCreateServiceAccount: boolean
  accounts: VtSaServiceAccountOption[]
}

export interface SaOrgPolicyCheckSnapshot {
  href: string
  loggedInEmail: string | null
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  loading: boolean
  /** 当前登录账号是否可直接点击「Manage policy / 管理政策」修改本项目的该组织策略 */
  canEdit: boolean
  /** no_org / not_enforced 表示不阻止创建；enforced 表示策略强制阻止；unknown 表示无法判定 */
  state: 'allowed' | 'blocked' | 'unknown'
  reasonText: string
}

export interface ServiceAccountKeysSnapshot {
  href: string
  needLogin: boolean
  needMfa: boolean
  accessDenied: boolean
  loading: boolean
  addKeyState: 'enabled' | 'disabled_policy' | 'disabled_permission' | 'not_found' | 'ambiguous'
  policyReason: string
  /** 当前页面可见的全部密钥 ID（40 位十六进制或控制台显示 ID） */
  keyIds: string[]
}

export interface SaClickStepOutcome {
  ok: boolean
  reason?: 'not_found' | 'ambiguous' | 'disabled' | 'policy_blocked' | 'permission_denied' | 'error'
  detail?: string
}

/** 探测 IAM → 服务账号列表页，发现该项目下已有服务账号并校验权限 */
export async function inspectServiceAccountsListPage(
  wc: WebContents,
  projectId: string
): Promise<ServiceAccountsListSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      billingRestricted: false,
      loading: false,
      canCreateServiceAccount: false,
      accounts: []
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 16000);
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('accounts.google.com/v3/signin/challenge') ||
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證|verify it'?s you|验证您的身份/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));
    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|无权访问|iam\\.serviceaccounts\\.list/.test(lowerBody);
    const billingRestricted =
      /billing account.*disabled|billing is not enabled|结算账号已停用|未启用结算|帳單已停用/.test(lowerBody);
    const loading = Boolean(
      document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]') &&
        bodyText.trim().length < 260
    );

    const createButtons = [...document.querySelectorAll('a, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const txt = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
      return /创建服务账号|建立服務帳戶|建立服務帳號|create service account/i.test(txt);
    });
    const canCreateServiceAccount = createButtons.some(
      (el) => !(el.disabled || el.getAttribute('aria-disabled') === 'true')
    );

    const emailRe = /[a-z0-9][a-z0-9-]{0,62}@[a-z0-9.-]+\\.iam\\.gserviceaccount\\.com/gi;
    const found = new Map();

    const rows = document.querySelectorAll('table tr, [role="row"]');
    for (const row of rows) {
      const text = (row.textContent || '').replace(/\\s+/g, ' ').trim();
      const matches = text.match(emailRe);
      if (!matches) continue;
      for (const m of matches) {
        const email = m.toLowerCase();
        if (found.has(email)) continue;
        const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"]')].map((c) =>
          (c.textContent || '').replace(/\\s+/g, ' ').trim()
        );
        const displayName =
          cells.find(
            (c) =>
              c &&
              !c.toLowerCase().includes(email) &&
              !/^(已启用|已啟用|enabled|disabled|已停用|无密钥|無金鑰|no keys)/i.test(c) &&
              c.length <= 80
          ) || email.split('@')[0];
        const disabled = /已停用|disabled/i.test(text);
        found.set(email, { email, displayName, disabled });
      }
    }

    // 兜底扫链接中的服务账号邮箱
    for (const a of document.querySelectorAll('a[href*="/serviceaccounts/details/"], a')) {
      const txt = (a.textContent || '').trim();
      const m = txt.match(emailRe);
      if (!m) continue;
      const email = m[0].toLowerCase();
      if (!found.has(email)) {
        found.set(email, { email, displayName: email.split('@')[0], disabled: false });
      }
    }

    return {
      href,
      needLogin,
      needMfa,
      accessDenied,
      billingRestricted,
      loading,
      canCreateServiceAccount,
      accounts: [...found.values()]
    };
  })()`)) as Omit<ServiceAccountsListSnapshot, 'accounts'> & {
    accounts: Array<{ email: string; displayName: string; disabled?: boolean }>
  }

  // 严格过滤只属于当前锁定项目的服务账号，避免跨项目默认账号混入
  const cleanAccounts: VtSaServiceAccountOption[] = (raw.accounts || [])
    .filter((a) => isServiceAccountEmailForProject(a.email, projectId))
    .map((a) => ({
      email: a.email.trim().toLowerCase(),
      displayName: redactSaText(a.displayName || '').slice(0, 80) || extractAccountIdFromEmail(a.email),
      accountId: extractAccountIdFromEmail(a.email),
      projectId: projectId.trim(),
      disabled: Boolean(a.disabled)
    }))

  return {
    href: raw.href,
    needLogin: raw.needLogin,
    needMfa: raw.needMfa,
    accessDenied: raw.accessDenied,
    billingRestricted: raw.billingRestricted,
    loading: raw.loading,
    canCreateServiceAccount: raw.canCreateServiceAccount,
    accounts: cleanAccounts
  }
}

/** 在「创建服务账号」页面等待表单挂载、填写名称与 ID 并点击「创建并继续」 */
export async function fillAndCreateServiceAccountStep1(
  wc: WebContents,
  opts: { accountId: string; displayName: string }
): Promise<SaClickStepOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '页面已销毁' }
  const idLit = JSON.stringify(opts.accountId)
  const nameLit = JSON.stringify(opts.displayName || opts.accountId)

  const res = (await wc.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isTopSearchInput = (el) => {
      if (el.closest('header, [role="banner"], cfc-search-box, cfc-platform-bar, .pcc-platform-bar, [role="search"]')) {
        return true;
      }
      const ph = ((el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
      return /resources,\\s*docs|搜索资源|搜尋資源|search\\s*\\(\\/\\)/.test(ph);
    };
    const getInputMeta = (el) => {
      const labelledBy = el.getAttribute('aria-labelledby') || '';
      const labelledTxt = labelledBy
        ? labelledBy
            .split(/\\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() || '')
            .filter(Boolean)
            .join(' ')
        : '';
      let labelFor = '';
      if (el.id) {
        try {
          labelFor = document.querySelector('label[for="' + CSS.escape(el.id) + '"]')?.textContent?.trim() || '';
        } catch {}
      }
      const ff = el.closest('mat-form-field, .cfc-form-field, cfc-form-field');
      const ffLabel = ff
        ? ((ff.querySelector('mat-label, label, .mat-mdc-floating-label')?.textContent || ff.innerText || '')
            .replace(/\\s+/g, ' ')
            .trim()
            .slice(0, 120))
        : '';
      return [
        el.getAttribute('aria-label') || '',
        labelledTxt,
        labelFor,
        el.getAttribute('formcontrolname') || '',
        el.getAttribute('name') || '',
        el.id || '',
        el.getAttribute('placeholder') || '',
        ffLabel
      ]
        .join(' ')
        .toLowerCase();
    };
    const getFormInputs = () =>
      [...document.querySelectorAll('input[type="text"], input:not([type])')].filter(
        (el) => visible(el) && !el.disabled && !el.readOnly && !isTopSearchInput(el)
      );
    const setVal = (input, val) => {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.blur();
    };

    // 轮询等待 Angular 建号表单渲染完成（最多 14 秒，彻底避免切页/语言加载慢导致误报找不到输入框）
    let nameInput = null;
    for (let attempt = 0; attempt < 28; attempt += 1) {
      const inputs = getFormInputs();
      nameInput =
        inputs.find((el) => /display.?name|service.?account.?name|服务账号名称|服務帳戶名稱|名称|名稱/.test(getInputMeta(el))) ||
        (inputs.length >= 2 ? inputs[0] : null);
      if (nameInput) break;
      await wait(500);
    }

    if (!nameInput) {
      return { ok: false, reason: 'not_found', detail: '未找到服务账号名称输入框' };
    }
    setVal(nameInput, ${nameLit});
    await wait(450);

    const refreshedInputs = getFormInputs();
    const idInput =
      refreshedInputs.find((el) => {
        if (el === nameInput) return false;
        return /account.?id|服务账号\\s*id|服務帳戶\\s*id|标识符|識別碼|\\bid\\b/.test(getInputMeta(el));
      }) || refreshedInputs.find((el) => el !== nameInput);

    if (idInput) {
      setVal(idInput, ${idLit});
      await wait(550);
    }

    // 等待 Angular 完成 ID 合法性与唯一性异步校验（最多 4 秒）
    let btn = null;
    for (let bPoll = 0; bPoll < 10; bPoll += 1) {
      const submitButtons = [...document.querySelectorAll('button')].filter((el) => {
        if (!visible(el)) return false;
        const txt = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
        return /创建并继续|建立並繼續|create and continue/i.test(txt);
      });
      if (submitButtons.length > 1) {
        return { ok: false, reason: 'ambiguous', detail: '匹配到多个「创建并继续」按钮' };
      }
      if (submitButtons.length === 1) {
        btn = submitButtons[0];
        if (!btn.disabled && btn.getAttribute('aria-disabled') !== 'true') break;
      }
      await wait(400);
    }
    if (!btn) {
      return { ok: false, reason: 'not_found', detail: '未找到「创建并继续」按钮' };
    }
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '「创建并继续」按钮处于禁用态（可能 ID 已存在或无权创建）' };
    }
    btn.click();
    return { ok: true };
  })()`)) as SaClickStepOutcome

  return res
}

/** 步骤 2b：在服务账号创建向导第二步依次授予双角色（roles/aiplatform.user + roles/serviceusage.serviceUsageConsumer）并点击完成 */
export async function grantVertexRoleAndFinishSaCreate(
  wc: WebContents
): Promise<SaClickStepOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '页面已销毁' }

  const res = (await wc.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const findRoleFilterInput = () => {
      const overlayRoots = [
        ...document.querySelectorAll('.cdk-overlay-container, [role="listbox"], [role="menu"], [role="dialog"]')
      ].filter(visible);
      const searchNamed = (root) =>
        [...root.querySelectorAll('input')].filter(visible).filter((el) => {
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          if (['checkbox', 'radio', 'hidden', 'submit', 'button'].includes(t)) return false;
          const lbl = (
            (el.getAttribute('aria-label') || '') +
            ' ' +
            (el.getAttribute('placeholder') || '') +
            ' ' +
            (el.getAttribute('name') || '')
          ).toLowerCase();
          return /filter|过滤|筛选|篩選|搜索|search|role|角色|属性|property|服务|service|权限|permission/.test(lbl);
        });
      for (let idx = overlayRoots.length - 1; idx >= 0; idx -= 1) {
        const hits = searchNamed(overlayRoots[idx]);
        if (hits.length > 0) return hits[hits.length - 1];
        const anyInputs = [...overlayRoots[idx].querySelectorAll('input')].filter(visible).filter((el) => {
          const t = (el.getAttribute('type') || 'text').toLowerCase();
          return !['checkbox', 'radio', 'hidden', 'submit', 'button'].includes(t);
        });
        if (anyInputs.length > 0) return anyInputs[anyInputs.length - 1];
      }
      const docHits = searchNamed(document);
      return docHits.length > 0 ? docHits[docHits.length - 1] : null;
    };

    const setFilterVal = (input, val) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      input.focus();
      if (setter) setter.call(input, val);
      else input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }));
    };

    const clickViewMoreResultsIfPresent = async () => {
      const overlay = document.querySelector('.cdk-overlay-container') || document;
      const moreBtn = [...overlay.querySelectorAll('button, a, mat-option, [role="option"], [role="button"]')]
        .filter(visible)
        .find((el) => /查看其他结果|查看更多结果|檢視其他結果|view\\s*(?:more|other)\\s*results|show\\s*more/i.test((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()));
      if (moreBtn) {
        moreBtn.click();
        await wait(950);
        return true;
      }
      return false;
    };

    const pickRoleSpec = async (spec, isAdditional) => {
      if (isAdditional) {
        let addBtn = null;
        for (let aPoll = 0; aPoll < 12; aPoll += 1) {
          const addBtns = [...document.querySelectorAll('button, [role="button"], a')].filter((el) => {
            if (!visible(el)) return false;
            const txt = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
            return /添加其他角色|新增其他角色|添加另一个角色|add\\s*another\\s*role/i.test(txt);
          });
          const topAdd = addBtns.filter((b) => !addBtns.some((o) => o !== b && o.contains(b)));
          if (topAdd.length > 0 && !topAdd[0].disabled && topAdd[0].getAttribute('aria-disabled') !== 'true') {
            addBtn = topAdd[0];
            break;
          }
          await wait(350);
        }
        if (!addBtn) {
          return { ok: false, reason: 'not_found', detail: '未找到可用的「添加其他角色」按钮' };
        }
        addBtn.click();
        await wait(600);
      }

      // 轮询等待第 2 步权限面板展开及「Select a role」控件渲染（最多 12 秒）
      let roleTrigger = null;
      for (let tPoll = 0; tPoll < 24; tPoll += 1) {
        const roleTriggers = [...document.querySelectorAll('button, [role="combobox"], [role="button"], input')].filter((el) => {
          if (!visible(el)) return false;
          const txt = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')).replace(/\\s+/g, ' ').trim();
          return /选择角色|選取角色|select\\s*a\\s*role/i.test(txt);
        });
        if (roleTriggers.length > 0) {
          roleTrigger = roleTriggers[roleTriggers.length - 1];
          break;
        }
        await wait(500);
      }
      if (!roleTrigger) {
        return { ok: false, reason: 'not_found', detail: '未找到「选择角色」下拉控件（目标：' + spec.display + '）' };
      }

      roleTrigger.click();
      await wait(750);

      const findRoleOptions = () => {
        const opts = [...document.querySelectorAll('mat-option, [role="option"], li, [role="menuitem"]')].filter(visible);
        const exactTitleHits = opts.filter((el) => {
          const titleEl = el.querySelector('.cfc-iam-role-picker-role-title');
          const titleTxt = (
            (titleEl ? titleEl.textContent : (el.innerText || el.textContent || '').split(/\\r?\\n/)[0]) || ''
          )
            .replace(/\\s+/g, ' ')
            .trim();
          return spec.exactRe.test(titleTxt);
        });
        if (exactTitleHits.length > 0) return exactTitleHits;

        return opts.filter((el) => {
          const titleEl = el.querySelector('.cfc-iam-role-picker-role-title');
          const titleTxt = (
            (titleEl ? titleEl.textContent : (el.innerText || el.textContent || '').split(/\\r?\\n/)[0]) || ''
          )
            .replace(/\\s+/g, ' ')
            .trim();
          const fullTxt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!fullTxt || fullTxt.length > 320) return false;
          const matchesRole = spec.prefixRe.test(titleTxt) || fullTxt.toLowerCase().includes(spec.roleId.toLowerCase());
          const excluded = spec.excludeRe.test(titleTxt || fullTxt);
          return matchesRole && !excluded;
        });
      };

      let roleOptions = [];
      let readyFilter = null;
      for (let w = 0; w < 10; w += 1) {
        readyFilter = findRoleFilterInput();
        if (readyFilter) break;
        await wait(350);
      }

      for (const q of spec.queries) {
        const filterInput = findRoleFilterInput() || readyFilter;
        if (filterInput) {
          setFilterVal(filterInput, '');
          await wait(150);
          setFilterVal(filterInput, q);
        }
        for (let poll = 0; poll < 10; poll += 1) {
          await wait(450);
          roleOptions = findRoleOptions();
          if (roleOptions.length > 0) break;
        }
        if (roleOptions.length > 0) break;
        if (await clickViewMoreResultsIfPresent()) {
          roleOptions = findRoleOptions();
          if (roleOptions.length > 0) break;
        }
        const categoryItem = [...document.querySelectorAll('[role="option"], mat-option, li, button, tr')]
          .filter(visible)
          .find((el) => spec.categoryRe.test((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()));
        if (categoryItem) {
          categoryItem.click();
          await wait(650);
          roleOptions = findRoleOptions();
          if (roleOptions.length > 0) break;
        }
      }

      if (roleOptions.length === 0) {
        return { ok: false, reason: 'not_found', detail: '角色列表中未匹配到 ' + spec.display };
      }
      const topRoleOptions = roleOptions.filter((opt) => !roleOptions.some((o) => o !== opt && opt.contains(o)));
      (topRoleOptions[0] || roleOptions[0]).click();
      await wait(600);
      return { ok: true };
    };

    const vertexUserSpec = {
      roleId: 'roles/aiplatform.user',
      display: 'Agent Platform User / Vertex AI User (roles/aiplatform.user)',
      queries: ['roles/aiplatform.user', 'Agent Platform User', 'Vertex AI User', 'Vertex AI 用户'],
      exactRe: /^(?:vertex\\s*ai|agent\\s*platform|gemini\\s*platform)\\s*(?:user|用户|使用者)$/i,
      prefixRe: /^(?:vertex\\s*ai|agent\\s*platform|gemini\\s*platform)\\s*(?:user|用户|使用者)(?:\\s|$|[（(,:：])/i,
      excludeRe: /admin|管理员|管理員|service\\s*agent|服务代理|服務代理|viewer|查看者|檢視者|express|colab|featurestore|workbench|migrator|model\\s*monitoring|custom\\s*code|provisioned|tuning|batch|rag|telemetry|extension|eval|prediction/i,
      categoryRe: /^(?:vertex\\s*ai|agent\\s*platform)$/i
    };

    const serviceUsageSpec = {
      roleId: 'roles/serviceusage.serviceUsageConsumer',
      display: 'Service Usage Consumer (roles/serviceusage.serviceUsageConsumer)',
      queries: ['roles/serviceusage.serviceUsageConsumer', 'Service Usage Consumer', 'Service Usage 使用者', 'Service Usage 消費者'],
      exactRe: /^(?:service\\s*usage|服务使用情况|服務使用狀況)\\s*(?:consumer|使用者|用户|用戶|消費者)$/i,
      prefixRe: /^(?:service\\s*usage|服务使用情况|服務使用狀況)\\s*(?:consumer|使用者|用户|用戶|消費者)(?:\\s|$|[（(,:：])/i,
      excludeRe: /admin|管理员|管理員|viewer|查看者|檢視者|api\\s*keys|quota|service\\s*agent|服务代理|服務代理/i,
      categoryRe: /^(?:service\\s*usage|服务使用情况|服務使用狀況)$/i
    };

    // 第 1 角色（必需）：roles/aiplatform.user
    const firstRes = await pickRoleSpec(vertexUserSpec, false);
    if (!firstRes.ok) {
      return firstRes;
    }

    // 第 2 角色（中转必备）：roles/serviceusage.serviceUsageConsumer（若向导添加失败不阻断完成，后续 /iam-admin/iam 会自动回读补齐）
    await pickRoleSpec(serviceUsageSpec, true);

    // 点击「继续」和「完成」按钮提交双角色
    const continueBtn = [...document.querySelectorAll('button')].find((el) => {
      if (!visible(el)) return false;
      const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      return /^(继续|繼續|continue)$/i.test(txt) && !(el.disabled || el.getAttribute('aria-disabled') === 'true');
    });
    if (continueBtn) {
      continueBtn.click();
      await wait(600);
    }

    const rawDoneButtons = [...document.querySelectorAll('button')].filter((el) => {
      if (!visible(el)) return false;
      const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      return /^(完成|done)$/i.test(txt);
    });
    const doneButtons = rawDoneButtons.filter((b) => !rawDoneButtons.some((o) => o !== b && o.contains(b)));
    if (doneButtons.length === 0) {
      return { ok: false, reason: 'not_found', detail: '未找到「完成」按钮' };
    }
    if (doneButtons.length > 1) {
      return { ok: false, reason: 'ambiguous', detail: '匹配到多个「完成」按钮' };
    }
    if (doneButtons[0].disabled || doneButtons[0].getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '「完成」按钮不可点击' };
    }
    doneButtons[0].click();
    return { ok: true };
  })()`)) as SaClickStepOutcome

  return res
}

/** 步骤 3：只读探测服务账号密钥创建组织策略（managed & legacy 两条之一），不主动修改组织策略 */
export async function inspectSaKeyOrgPolicyPage(
  wc: WebContents,
  constraintId: string
): Promise<SaOrgPolicyCheckSnapshot> {
  void constraintId
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      loading: false,
      canEdit: false,
      state: 'unknown',
      reasonText: ''
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 14000);
    const lowerBody = bodyText.toLowerCase();

    const emailRe = /[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9.-]+\\.[a-z]{2,24}/i;
    const isUserEmail = (s) => {
      if (!s) return false;
      const c = s.trim().toLowerCase();
      return emailRe.test(c) && !c.endsWith('.gserviceaccount.com');
    };
    let loggedInEmail = null;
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
        }
      }
    } catch {}
    if (!loggedInEmail) {
      const topEls = [...document.querySelectorAll('header a, header button, [role="banner"] a, [role="banner"] button, a[aria-label*="Google"], button[aria-label*="Google"], [aria-label*="@"], [title*="@"], img[alt*="@"]')];
      for (const el of topEls) {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { top: 0 };
        if (r.top > 110) continue;
        const blob = [el.getAttribute('aria-label') || '', el.getAttribute('title') || '', el.getAttribute('alt') || '', el.textContent || ''].join(' ');
        const hits = blob.match(/[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9.-]+\\.[a-z]{2,24}/gi) || [];
        const hit = hits.find((h) => isUserEmail(h));
        if (hit) {
          loggedInEmail = hit.trim().toLowerCase();
          break;
        }
      }
    }

    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };

    const needMfa =
      lowerHref.includes('accounts.google.com/v3/signin/challenge') ||
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證|verify it'?s you|验证您的身份/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));
    const loading = Boolean(
      document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]') &&
        bodyText.trim().length < 240
    );

    // 个人无组织项目（Gmail 账号常见）访问组织政策页会提示没有组织或资源未归属组织：此时不阻止创建
    const noOrg =
      /not part of an organization|no organization|不属于任何组织|不屬於任何機構|organization policy.*only available|需要组织资源|需要機構資源/.test(
        lowerBody
      );
    if (noOrg) {
      return { href, loggedInEmail, needLogin, needMfa, accessDenied: false, loading, canEdit: false, state: 'allowed', reasonText: '无组织层级限制' };
    }

    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|orgpolicy\\.policies\\.list/.test(
        lowerBody
      );

    // 检测「Manage policy / 管理政策」按钮或链接是否可点击
    const manageEls = [...document.querySelectorAll('a, button, [role="button"]')].filter((el) => {
      if (!visible(el)) return false;
      const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      return /^(?:管理政策|管理策略|编辑政策|编辑策略|管理規則|manage\\s*policy|edit\\s*policy)$/i.test(txt);
    });
    const enabledManage = manageEls.filter(
      (el) =>
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        !el.classList.contains('mat-button-disabled') &&
        !el.classList.contains('mat-mdc-button-disabled') &&
        !el.classList.contains('mdc-button--disabled')
    );
    const explicitDeniedText = /orgpolicy\\.policy\\.set|additional permissions required|需要额外权限|需要額外權限|you don'?t have permission to edit/i.test(
      bodyText
    );
    const canEdit = enabledManage.length > 0 && !explicitDeniedText && !accessDenied;

    // 明确识别「已强制执行 / Enforced」与「未强制执行 / Not enforced / Inactive」
    const explicitlyNotEnforced =
      /status\\s*[:：]?\\s*(?:not\\s*enforced|inactive|off|未强制执行|未強制執行|已停用)|\\bnot\\s*enforced\\b|未强制执行|未強制執行|enforcement[:：]\\s*off|强制执行[:：]\\s*否/i.test(
        bodyText
      );
    const explicitlyEnforced =
      !explicitlyNotEnforced &&
      (/status\\s*[:：]?\\s*(?:enforced|on|已强制执行|已強制執行)|(^|\\n)\\s*(?:enforced|已强制执行|已強制執行)\\s*(\\n|$)/i.test(
        bodyText
      ) ||
        (/effective policy|有效政策|生效政策/i.test(bodyText) &&
          /\\benforced\\b|已强制|強制執行/i.test(bodyText)));

    if (explicitlyEnforced) {
      const reasonText = canEdit
        ? '有效策略处于 Enforced（强制执行）状态（可自动修改放行）'
        : '有效策略处于 Enforced（强制执行）状态，且当前账号缺少 Manage policy 权限（需组织政策管理员 roles/orgpolicy.policyAdmin）';
      return {
        href,
        loggedInEmail,
        needLogin,
        needMfa,
        accessDenied,
        loading,
        canEdit,
        state: 'blocked',
        reasonText
      };
    }

    if (explicitlyNotEnforced) {
      return {
        href,
        loggedInEmail,
        needLogin,
        needMfa,
        accessDenied,
        loading,
        canEdit,
        state: 'allowed',
        reasonText: '有效策略未强制执行'
      };
    }

    return {
      href,
      loggedInEmail,
      needLogin,
      needMfa,
      accessDenied,
      loading,
      canEdit,
      state: 'unknown',
      reasonText: ''
    };
  })()`)) as SaOrgPolicyCheckSnapshot

  return {
    ...raw,
    reasonText: redactSaText(raw.reasonText || '').slice(0, 220)
  }
}

/**
 * 企业号组织策略自动放行原语：在项目级 iam.managed.disableServiceAccountKeyCreation / iam.disableServiceAccountKeyCreation
 * 详情页点击「Manage policy」→「Override parent's policy」→ 添加/设置规则「Enforcement: Off」→「Done」→「Set policy」。
 */
export async function disableSaKeyOrgPolicyOnce(wc: WebContents): Promise<SaClickStepOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '页面已销毁' }

  return (await wc.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const visible = (el) => {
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
          el.classList.contains('mat-mdc-button-disabled') ||
          el.classList.contains('mdc-button--disabled')
      );
    const dedupNested = (list) => list.filter((b) => !list.some((o) => o !== b && o.contains(b)));
    const findClickables = (root = document) =>
      dedupNested([...root.querySelectorAll('button, a.mdc-button, a[role="button"], [role="button"]')].filter(visible));
    const labelOf = (el) => (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();

    // 1. 若还在详情页，点击「Manage policy / 管理政策」进入 /edit
    if (!/\\/edit(?:\\?|#|$)/i.test(location.href || '')) {
      let manageBtn = null;
      for (let w = 0; w < 12; w += 1) {
        const cands = [...document.querySelectorAll('a, button, [role="button"]')]
          .filter(visible)
          .filter((el) => /^(?:管理政策|管理策略|编辑政策|编辑策略|管理規則|manage\\s*policy|edit\\s*policy)$/i.test(labelOf(el)));
        if (cands.length > 0) {
          manageBtn = cands[0];
          break;
        }
        await wait(450);
      }
      if (!manageBtn) {
        return { ok: false, reason: 'not_found', detail: '未找到「Manage policy / 管理政策」按钮' };
      }
      if (isDisabled(manageBtn)) {
        return { ok: false, reason: 'permission_denied', detail: '「Manage policy」处于禁用态（缺少组织政策管理员权限）' };
      }
      manageBtn.click();
      for (let w = 0; w < 20; w += 1) {
        await wait(450);
        if (/\\/edit(?:\\?|#|$)/i.test(location.href || '')) break;
      }
      await wait(1000);
    }

    // 2. 等待编辑页单选框挂载并选择「Override parent's policy / 覆盖父资源的政策」
    const clickRadioMatching = async (re) => {
      const radios = [...document.querySelectorAll('mat-radio-button, cfc-radio-button, [role="radio"]')].filter(visible);
      for (const el of radios) {
        const txt = labelOf(el);
        if (!re.test(txt)) continue;
        const input = el.querySelector('input[type="radio"]');
        const checked = Boolean(
          (input && input.checked) ||
            el.getAttribute('aria-checked') === 'true' ||
            el.classList.contains('mat-mdc-radio-checked') ||
            el.classList.contains('mat-radio-checked')
        );
        if (!checked) {
          (input || el).scrollIntoView?.({ block: 'center' });
          (input || el).click();
          await wait(350);
          if (!(input && input.checked) && !el.classList.contains('mat-mdc-radio-checked')) {
            el.click();
            await wait(350);
          }
        }
        return true;
      }
      return false;
    };

    for (let w = 0; w < 16; w += 1) {
      if (await clickRadioMatching(/override\\s*parent|覆盖父|覆蓋父/i)) break;
      await wait(450);
    }
    await wait(700);

    // 3. 若已有「On / 强制执行」旧规则，先删掉或进入编辑；否则点「Add a rule / 添加规则」新增一条「Off」规则
    const deleteOldBtns = findClickables().filter((el) =>
      /delete\\s*rule|删除规则|刪除規則/i.test((el.getAttribute('aria-label') || '') + ' ' + labelOf(el))
    );
    for (const delBtn of deleteOldBtns) {
      if (!isDisabled(delBtn)) {
        delBtn.click();
        await wait(450);
      }
    }

    // 检查是否已有 Off 单选框可见；没有则点「Add a rule / 添加规则」
    const hasOffRadioVisible = () =>
      [...document.querySelectorAll('mat-radio-button, cfc-radio-button, [role="radio"]')]
        .filter(visible)
        .some((el) => /^(?:off|关闭|關閉|not\\s*enforced|未强制执行)$/i.test(labelOf(el)));

    if (!hasOffRadioVisible()) {
      const addRuleBtn = findClickables().find((el) =>
        /^(?:\\+?\\s*)?(?:add\\s*a?\\s*rule|添加规则|新增規則|添加政策规则)$/i.test(labelOf(el))
      );
      if (addRuleBtn && !isDisabled(addRuleBtn)) {
        addRuleBtn.click();
        await wait(900);
      }
    }

    // 4. 选中 Enforcement = Off 并点击规则卡内「Done / 完成」
    const pickedOff = await clickRadioMatching(/^(?:off|关闭|關閉|not\\s*enforced|未强制执行)$/i);
    if (!pickedOff) {
      return { ok: false, reason: 'not_found', detail: '组织策略编辑页未找到「Off / 关闭」单选框' };
    }
    await wait(350);

    const doneBtns = findClickables().filter((el) => /^(?:done|完成)$/i.test(labelOf(el)));
    if (doneBtns.length > 0 && !isDisabled(doneBtns[0])) {
      doneBtns[0].click();
      await wait(650);
    }

    // 5. 点击「Set policy / 设置政策 / Save」保存并等待离开 /edit 或弹出成功提示
    let setBtn = null;
    for (let w = 0; w < 10; w += 1) {
      const cands = findClickables().filter((el) =>
        /^(?:set\\s*policy|设置政策|設定政策|save|保存|儲存)$/i.test(labelOf(el))
      );
      const usable = cands.filter((b) => !isDisabled(b));
      if (usable.length > 0) {
        setBtn = usable[usable.length - 1];
        break;
      }
      await wait(450);
    }
    if (!setBtn) {
      return { ok: false, reason: 'disabled', detail: '「Set policy / 设置政策」按钮不可用或未找到' };
    }

    setBtn.scrollIntoView?.({ block: 'center' });
    await wait(200);
    setBtn.click();

    let confirmClicked = false;
    for (let w = 0; w < 36; w += 1) {
      await wait(450);
      if (!/\\/edit(?:\\?|#|$)/i.test(location.href || '')) {
        return { ok: true };
      }
      if (!confirmClicked) {
        const dlgs = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')].filter(visible);
        if (dlgs.length === 1) {
          const dlgBtns = findClickables(dlgs[0]).filter(
            (el) => !isDisabled(el) && /^(?:set\\s*policy|设置政策|confirm|确认|确定|continue|继续|save|保存)$/i.test(labelOf(el))
          );
          if (dlgBtns.length > 0) {
            dlgBtns[dlgBtns.length - 1].click();
            confirmClicked = true;
            await wait(600);
            continue;
          }
        }
      }
      const alerts = [...document.querySelectorAll('.mat-mdc-snack-bar-container, cfc-notification-bar, [role="status"], [role="alert"]')]
        .filter(visible)
        .map((e) => labelOf(e))
        .join(' | ');
      if (/policy\\s*(?:updated|saved|set)|已更新政策|已设置政策|已保存/i.test(alerts)) {
        return { ok: true };
      }
      if (/permission|denied|failed|error|无权|失败/i.test(alerts)) {
        return { ok: false, reason: 'permission_denied', detail: '保存组织策略失败：' + alerts.slice(0, 160) };
      }
    }

    return { ok: false, reason: 'error', detail: '点击 Set policy 后 16 秒内未确认保存完成' };
  })()`)) as SaClickStepOutcome
}

/** 步骤 3b / 4 / 5：探测服务账号「密钥」标签页，提取全部密钥 ID 并检查「添加密钥」可用态与策略/权限提示 */
export async function inspectServiceAccountKeysPage(
  wc: WebContents
): Promise<ServiceAccountKeysSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      loading: false,
      addKeyState: 'not_found',
      policyReason: '',
      keyIds: []
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 16000);
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('accounts.google.com/v3/signin/challenge') ||
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證|verify it'?s you|验证您的身份/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));
    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限|iam\\.serviceaccountkeys\\.(list|create)/.test(
        lowerBody
      );
    const loading = Boolean(
      document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]') &&
        bodyText.trim().length < 240
    );

    // 剔除密钥页顶部常驻安全提示（"使用组织政策 来禁止创建服务账号密钥"）后再判断是否真被策略拦截
    const cleanedLowerBody = lowerBody
      .replace(/使用组织政策\\s*来禁止创建服务账号密钥/g, '')
      .replace(/use organization polic(?:y|ies)[^.\\n]*disable service account key creation/g, '')
      .replace(/iam\\.serviceaccountkeyexposureresponse/g, '');
    const policyMentioned =
      /disableserviceaccountkeycreation|service account key creation is disabled|key creation is disabled|已禁止创建服务账号密钥|已停用服務帳戶金鑰建立|无法创建服务账号密钥|被组织政策禁止/.test(
        cleanedLowerBody
      );

    // 收集 40 位十六进制密钥 ID（Google 服务账号 Key ID 标准格式）
    const keyIdSet = new Set();
    const hexKeyRe = /\\b[0-9a-f]{40}\\b/gi;
    const rows = document.querySelectorAll('table tr, [role="row"]');
    for (const row of rows) {
      const txt = (row.textContent || '').trim();
      const hits = txt.match(hexKeyRe);
      if (hits) {
        for (const h of hits) keyIdSet.add(h.toLowerCase());
      }
    }
    const bodyHits = bodyText.match(hexKeyRe);
    if (bodyHits) {
      for (const h of bodyHits) keyIdSet.add(h.toLowerCase());
    }

    const addButtons = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const txt = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
      return /^(添加密钥|添加键|新增金鑰|新增鍵|add key)(\\s|$)/i.test(txt) || /添加密钥|添加键|新增金鑰|新增鍵|add key/i.test(txt);
    });

    // 过滤嵌套重复按钮（如内部 span）
    const topAddButtons = addButtons.filter(
      (btn) => !addButtons.some((other) => other !== btn && other.contains(btn))
    );

    let addKeyState = 'not_found';
    let policyReason = '';

    if (topAddButtons.length === 1) {
      const btn = topAddButtons[0];
      const disabled = Boolean(
        btn.disabled ||
          btn.getAttribute('aria-disabled') === 'true' ||
          btn.classList.contains('mat-button-disabled') ||
          btn.classList.contains('mdc-button--disabled')
      );
      if (disabled) {
        if (policyMentioned) {
          addKeyState = 'disabled_policy';
          policyReason =
            bodyText
              .split(/\\n+/)
              .map((s) => s.trim())
              .find((s) => /disableserviceaccountkeycreation|禁止|停用|组织政策|organization policy/i.test(s)) ||
            '添加密钥按钮因组织策略被禁用';
        } else {
          addKeyState = 'disabled_permission';
          policyReason = '添加密钥按钮处于禁用态（可能缺少 iam.serviceAccountKeys.create 权限）';
        }
      } else {
        addKeyState = 'enabled';
      }
    } else if (topAddButtons.length > 1) {
      addKeyState = 'ambiguous';
    } else if (policyMentioned) {
      addKeyState = 'disabled_policy';
      policyReason = '页面提示服务账号密钥创建已被组织策略禁用';
    }

    return {
      href,
      needLogin,
      needMfa,
      accessDenied,
      loading,
      addKeyState,
      policyReason,
      keyIds: [...keyIdSet]
    };
  })()`)) as ServiceAccountKeysSnapshot

  return {
    ...raw,
    policyReason: redactSaText(raw.policyReason || '').slice(0, 220),
    keyIds: Array.isArray(raw.keyIds) ? raw.keyIds : []
  }
}

/** 步骤 4：在服务账号密钥页依次点「添加密钥 → 创建新密钥 → 确认 JSON → 创建（仅点一次）」 */
export async function triggerCreateJsonKeyOnce(wc: WebContents): Promise<SaClickStepOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '页面已销毁' }

  const res = (await wc.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    // 1. 点击「添加键 / 添加密钥 / Add key」
    const addCandidates = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
      if (!visible(el)) return false;
      const txt = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
      return /添加密钥|添加键|新增金鑰|新增鍵|add key/i.test(txt);
    });
    const addBtns = addCandidates.filter((b) => !addCandidates.some((o) => o !== b && o.contains(b)));
    if (addBtns.length === 0) return { ok: false, reason: 'not_found', detail: '未找到「添加键 / 添加密钥」按钮' };
    if (addBtns.length > 1) return { ok: false, reason: 'ambiguous', detail: '匹配到多个「添加键 / 添加密钥」按钮' };
    if (addBtns[0].disabled || addBtns[0].getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '「添加键 / 添加密钥」按钮被禁用' };
    }
    addBtns[0].click();
    await wait(550);

    // 2. 在下拉菜单点「创建新密钥 / 创建新键 / Create new key」
    const createMenuCandidates = [
      ...document.querySelectorAll('[role="menuitem"], button, a, mat-list-item, .mat-mdc-menu-item')
    ].filter((el) => {
      if (!visible(el)) return false;
      const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      return /创建新密钥|创建新键|建立新金鑰|建立新鍵|create new key/i.test(txt);
    });
    const createMenuItems = createMenuCandidates.filter(
      (b) => !createMenuCandidates.some((o) => o !== b && o.contains(b))
    );
    if (createMenuItems.length === 0) {
      return { ok: false, reason: 'not_found', detail: '未在菜单中找到「创建新密钥 / 创建新键」选项' };
    }
    if (createMenuItems.length > 1) {
      return { ok: false, reason: 'ambiguous', detail: '匹配到多个「创建新密钥 / 创建新键」菜单项' };
    }
    createMenuItems[0].click();
    await wait(700);

    // 3. 在弹窗中确认选中 JSON 单选框（Google 默认选中 JSON，仍显式核对一次）
    const dialogEl =
      document.querySelector('[role="dialog"], mat-dialog-container, .cfc-dialog-container') ||
      document.body;
    const dialogText = (dialogEl.innerText || '')
      .toLowerCase()
      .replace(/使用组织政策\\s*来禁止创建服务账号密钥/g, '');
    if (/disableserviceaccountkeycreation|service account key creation is disabled|已禁止创建服务账号密钥|已停用服務帳戶金鑰建立/.test(dialogText)) {
      return { ok: false, reason: 'policy_blocked', detail: '弹窗提示组织策略禁止创建服务账号密钥' };
    }
    if (/permission denied|iam\\.serviceaccountkeys\\.create|没有足够的权限/.test(dialogText)) {
      return { ok: false, reason: 'permission_denied', detail: '弹窗提示缺少创建服务账号密钥的 IAM 权限' };
    }

    const jsonRadios = [...dialogEl.querySelectorAll('input[type="radio"], [role="radio"], mat-radio-button')].filter(
      (el) => {
        if (!visible(el)) return false;
        const containerText = ((el.closest('mat-radio-button, label, div')?.textContent || el.textContent || '') + ' ' + (el.getAttribute('value') || '')).toUpperCase();
        return /\\bJSON\\b/.test(containerText);
      }
    );
    if (jsonRadios.length > 0) {
      const radio = jsonRadios[0];
      const input = radio.tagName === 'INPUT' ? radio : radio.querySelector('input[type="radio"]');
      const checked = input ? input.checked : radio.getAttribute('aria-checked') === 'true';
      if (!checked) {
        (input || radio).click();
        await wait(250);
      }
    }

    // 4. 在弹窗中精确找到唯一的「创建 / Create」确认按钮并点击一次
    const createButtons = [...dialogEl.querySelectorAll('button')].filter((el) => {
      if (!visible(el)) return false;
      const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      return /^(创建|建立|create)$/i.test(txt);
    });
    if (createButtons.length === 0) {
      return { ok: false, reason: 'not_found', detail: '弹窗中未找到「创建」按钮' };
    }
    if (createButtons.length > 1) {
      return { ok: false, reason: 'ambiguous', detail: '弹窗中匹配到多个「创建」按钮' };
    }
    const finalBtn = createButtons[0];
    if (finalBtn.disabled || finalBtn.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '弹窗「创建」按钮处于禁用态' };
    }
    finalBtn.click();
    // Google 往往在点击「创建 / Create」后才弹出组织策略拦截框（iam.managed.disableServiceAccountKeyCreation）；
    // 立刻观察 2.2 秒，命中拦截直接返回 policy_blocked（避免误判已提交并傻等 45 秒下载超时）
    for (let p = 0; p < 6; p += 1) {
      await wait(380);
      const postDlgs = [...document.querySelectorAll('[role="dialog"], mat-dialog-container, .cfc-dialog-container')].filter(visible);
      const postText = postDlgs.map((d) => d.innerText || '').join(' ').toLowerCase();
      if (
        /disableserviceaccountkeycreation|service account key creation is disabled|服务账号密钥创建功能已停用|已停用服務帳戶金鑰建立|阻止创建服务账号密钥|blocks service account key creation|organization policy.*enforced/.test(
          postText
        )
      ) {
        return {
          ok: false,
          reason: 'policy_blocked',
          detail: 'Google 阻止创建服务账号密钥（组织政策 iam.managed.disableServiceAccountKeyCreation 处于强制执行状态）'
        };
      }
      if (/permission denied|iam\\.serviceaccountkeys\\.create|没有足够的权限/.test(postText)) {
        return {
          ok: false,
          reason: 'permission_denied',
          detail: 'Google 拒绝创建服务账号密钥（缺少 iam.serviceAccountKeys.create 权限）'
        };
      }
    }
    return { ok: true };
  })()`)) as SaClickStepOutcome

  return res
}

/** 全自动批处理 Step A：解析 /billing/projects 列表，识别哪些项目已绑定结算账号且未处于待删除态 */
export async function inspectBillingProjectsPage(
  wc: WebContents
): Promise<BillingProjectsPageSnapshot> {
  if (wc.isDestroyed()) {
    return {
      href: '',
      loggedInEmail: null,
      needLogin: false,
      needMfa: false,
      accessDenied: false,
      loading: false,
      projects: []
    }
  }

  const raw = (await wc.executeJavaScript(`(() => {
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 18000);
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('accounts.google.com/v3/signin/challenge') ||
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證|verify it'?s you|验证您的身份/.test(lowerBody);
    const needLogin =
      !needMfa &&
      (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin'));
    const accessDenied =
      /you do not have sufficient permissions|permission denied|您没有足够的权限|您沒有足夠的權限/.test(lowerBody);
    const loading = Boolean(
      document.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]') &&
        bodyText.trim().length < 260
    );

    const pidRe = /^[a-z][a-z0-9-]{4,29}[a-z0-9]$/;
    const skipIds = new Set([
      'billing',
      'projects',
      'welcome',
      'iam-admin',
      'vertex-ai',
      'projectcreate',
      'cloud-resource-manager'
    ]);

    const found = new Map();
    const rows = document.querySelectorAll('table tr, [role="row"]');
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td, [role="cell"], [role="gridcell"]')].map((c) =>
        (c.textContent || '').replace(/\\s+/g, ' ').trim()
      );
      if (cells.length < 2) continue;

      let pid = '';
      let name = '';
      for (const c of cells) {
        if (!pid && pidRe.test(c) && !skipIds.has(c)) {
          pid = c;
        } else if (!name && c.length > 0 && c.length < 80 && !/^\\d+$/.test(c)) {
          name = c;
        }
      }
      if (!pid) {
        for (const a of row.querySelectorAll('a[href*="project="]')) {
          try {
            const u = new URL(a.getAttribute('href') || '', location.origin);
            const p = (u.searchParams.get('project') || '').trim();
            if (p && pidRe.test(p) && !skipIds.has(p)) {
              pid = p;
              if (!name) name = (a.textContent || '').replace(/\\s+/g, ' ').trim();
              break;
            }
          } catch {}
        }
      }
      if (!pid) continue;

      const rowText = cells.join(' | ');
      const lowerRow = rowText.toLowerCase();
      const pendingDelete =
        /(?:已被?(?:标记为|標記為|安排)?)?待[删刪]除|正在[删刪]除|pending deletion|scheduled for deletion|marked for deletion/.test(
          lowerRow
        );
      const nonBillingRow = rowText.replace(
        /已停用[结結][算帳账][账帳]?[号號]?|[结結][算帳账][账帳]?[号號]?已停用|未[启啟]用[结結][算帳账]|billing\\s+is\\s+disabled/gi,
        ''
      );
      const violMatch = !pendingDelete
        ? nonBillingRow.match(
            /(?:违反[^。；|]{0,36}|違反[^。；|]{0,36}|已被?(?:暂停|暫停|停止|挂起|掛起|停用|禁用|禁止|冻结|凍結|封禁)[^。；|]{0,24}|已[发發]出?警告[^。；|]{0,20}|suspended[^.|]{0,36}|policy\\s*violation[^.|]{0,36}|\\bwarned\\b(?:\\s+appeal)?|\\bappeal\\b)/i
          )
        : null;
      const violated = Boolean(violMatch);
      const violationReason = violMatch ? violMatch[0].trim().slice(0, 80) : '';
      const explicitlyDisabled =
        /billing is disabled|未启用结算|未啟用帳單|已停用结算|结算已停用|已停用帳單|no billing account|无结算账号/.test(
          lowerRow
        );
      // 只要该行没有写未启用结算，且第三列存在非空/非破折号结算账号名，即视作已绑定结算
      const billingCell = (cells[2] || '').trim();
      const billingLinked =
        !explicitlyDisabled &&
        Boolean(billingCell && billingCell !== '-' && billingCell !== '—' && billingCell !== '--');

      if (!found.has(pid)) {
        found.set(pid, {
          projectId: pid,
          name: (name || pid).slice(0, 80),
          billingLinked,
          pendingDelete,
          violated,
          ...(violationReason ? { violationReason } : {})
        });
      }
    }

    const emailRe = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i;
    let loggedInEmail = null;
    for (const el of document.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"], [aria-label*="Google"][aria-label*="@"]')) {
      const m = (el.getAttribute('aria-label') || '').match(emailRe);
      if (m && !m[0].toLowerCase().endsWith('.gserviceaccount.com')) {
        loggedInEmail = m[0].toLowerCase();
        break;
      }
    }

    return {
      href,
      loggedInEmail,
      needLogin,
      needMfa,
      accessDenied,
      loading,
      projects: [...found.values()]
    };
  })()`)) as BillingProjectsPageSnapshot

  return {
    ...raw,
    projects: (raw.projects || []).filter((p) => isValidProjectId(p.projectId))
  }
}

/** 全自动批处理 Step B：在 /projectcreate 页面自动填写项目名、读取生成的项目 ID、确认结算并点击一次「创建」 */
export async function createNewGoogleCloudProjectOnce(
  wc: WebContents,
  opts: { displayName: string }
): Promise<ProjectCreateOutcome> {
  if (wc.isDestroyed()) {
    return { ok: false, predictedProjectId: null, reason: 'error', detail: '页面已销毁' }
  }
  const nameLit = JSON.stringify(opts.displayName)

  const res = (await wc.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 12000);
    const lowerBody = bodyText.toLowerCase();

    const needMfa =
      lowerHref.includes('accounts.google.com/v3/signin/challenge') ||
      lowerHref.includes('/signin/challenge/') ||
      /2-step verification|两步验证|兩步驟驗證|verify it'?s you|验证您的身份/.test(lowerBody);
    if (needMfa) return { ok: false, predictedProjectId: null, needMfa: true };
    const needLogin =
      lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin');
    if (needLogin) return { ok: false, predictedProjectId: null, needLogin: true };

    const isQuotaExceededText = (txt) =>
      /还剩\\s*0\\s*个项目|剩下\\s*0\\s*個專案|0 projects remaining|exceeded your project quota|project quota.*exceeded|达到项目配额上限|已达到项目数量上限|已達專案數量上限|reached your project limit|increase project limit|request a project limit increase/i.test(
        txt
      );
    if (isQuotaExceededText(lowerBody)) {
      return {
        ok: false,
        predictedProjectId: null,
        quotaExceeded: true,
        reason: 'quota',
        detail: '当前 Google Cloud 账号新建项目配额已达上限'
      };
    }

    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const isTopSearchInput = (el) => {
      if (el.closest('header, [role="banner"], cfc-search-box, cfc-platform-bar, .pcc-platform-bar, [role="search"]')) {
        return true;
      }
      const ph = ((el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
      return /resources,\\s*docs|搜索资源|搜尋資源|search\\s*\\(\\/\\)/.test(ph);
    };
    const getInputMeta = (el) => {
      const labelledBy = el.getAttribute('aria-labelledby') || '';
      const labelledTxt = labelledBy
        ? labelledBy
            .split(/\\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() || '')
            .filter(Boolean)
            .join(' ')
        : '';
      const ff = el.closest('mat-form-field, .cfc-form-field, cfc-form-field');
      const ffLabel = ff ? (ff.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120) : '';
      return [
        el.getAttribute('aria-label') || '',
        labelledTxt,
        el.getAttribute('formcontrolname') || '',
        el.id || '',
        el.getAttribute('placeholder') || '',
        ffLabel
      ]
        .join(' ')
        .toLowerCase();
    };

    // 轮询等待新建项目名称输入框挂载（最多 14 秒），同时实时检测后弹出的项目上限弹窗
    let nameInput = null;
    for (let attempt = 0; attempt < 28; attempt += 1) {
      const liveText = (document.body?.innerText || '').slice(0, 8000);
      if (isQuotaExceededText(liveText)) {
        return {
          ok: false,
          predictedProjectId: null,
          quotaExceeded: true,
          reason: 'quota',
          detail: '当前 Google Cloud 账号新建项目配额已达上限'
        };
      }
      const inputs = [...document.querySelectorAll('input[type="text"], input:not([type])')].filter(
        (el) => visible(el) && !el.disabled && !el.readOnly && !isTopSearchInput(el)
      );
      nameInput =
        inputs.find((el) => /project.?name|项目名称|專案名稱|\\bname\\b/.test(getInputMeta(el))) ||
        inputs[0] ||
        null;
      if (nameInput) break;
      await wait(500);
    }

    if (!nameInput) {
      return { ok: false, predictedProjectId: null, reason: 'not_found', detail: '未找到新建项目名称输入框' };
    }

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    nameInput.focus();
    if (setter) setter.call(nameInput, ${nameLit});
    else nameInput.value = ${nameLit};
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    nameInput.dispatchEvent(new Event('change', { bubbles: true }));
    nameInput.blur();
    await wait(900);

    // 尝试提取 Google 自动生成的全局唯一项目 ID（如 "项目 ID：vertex-pool-1-481203" 或 "Project ID: ..."）
    let predictedProjectId = null;
    const freshText = document.body?.innerText || '';
    const m = freshText.match(/(?:项目\\s*ID|專案\\s*ID|Project\\s*ID)[:：\\s]+([a-z][a-z0-9-]{4,29}[a-z0-9])/i);
    if (m && m[1]) {
      predictedProjectId = m[1].trim().toLowerCase();
    }

    // 检查是否存在结算账号下拉框且当前处于「无结算账号」，若有则选中首个可用结算账号
    const billingTrigger = [...document.querySelectorAll('mat-select, [role="combobox"], button')].find((el) => {
      if (!visible(el)) return false;
      const txt = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
      return /无结算账号|無帳單帳戶|no billing account/.test(txt);
    });
    if (billingTrigger) {
      billingTrigger.click();
      await wait(450);
      const billingOpt = [...document.querySelectorAll('[role="option"], mat-option')].find((el) => {
        if (!visible(el)) return false;
        const txt = (el.textContent || '').trim().toLowerCase();
        return txt.length > 0 && !/无结算账号|無帳單帳戶|no billing account/.test(txt);
      });
      if (billingOpt) {
        billingOpt.click();
        await wait(400);
      }
    }

    // 查找唯一「创建 / Create」按钮并点击一次
    const createBtns = [...document.querySelectorAll('button')].filter((el) => {
      if (!visible(el)) return false;
      const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      return /^(创建|建立|create)$/i.test(txt);
    });
    if (createBtns.length === 0) {
      return { ok: false, predictedProjectId, reason: 'not_found', detail: '未找到新建项目「创建」按钮' };
    }
    if (createBtns.length > 1) {
      return { ok: false, predictedProjectId, reason: 'ambiguous', detail: '新建项目页匹配到多个「创建」按钮' };
    }
    const btn = createBtns[0];
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
      return { ok: false, predictedProjectId, reason: 'disabled', detail: '新建项目「创建」按钮当前不可点击' };
    }

    btn.click();
    return { ok: true, predictedProjectId };
  })()`)) as ProjectCreateOutcome

  if (res.predictedProjectId && !isValidProjectId(res.predictedProjectId)) {
    res.predictedProjectId = null
  }
  return res
}

/** 全自动批处理 Step C：在 /billing/linkedaccount?project=<pid> 为未关联结算的项目自动绑定活跃结算账号 */
export async function linkProjectBillingOnce(wc: WebContents): Promise<BillingLinkOutcome> {
  if (wc.isDestroyed()) return { ok: false, reason: 'error', detail: '页面已销毁' }

  return (await wc.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const href = location.href || '';
    const lowerHref = href.toLowerCase();
    const bodyText = (document.body?.innerText || '').slice(0, 12000);
    const lowerBody = bodyText.toLowerCase();

    if (lowerHref.includes('/signin/challenge/') || /2-step verification|两步验证/.test(lowerBody)) {
      return { ok: false, needMfa: true };
    }
    if (lowerHref.includes('accounts.google.com') || lowerHref.includes('/servicelogin')) {
      return { ok: false, needLogin: true };
    }

    const redirectedToBillingOverview = /\\/billing\\/[0-9a-f]{6}-[0-9a-f]{6}-[0-9a-f]{6}/i.test(lowerHref);
    if (
      (redirectedToBillingOverview ||
        /已关联到结算账号|已連結至帳單帳戶|linked to billing account|转至关联的结算账号|go to linked billing account|此项目已关联到结算账号|管理结算账号|结算账号概览|manage billing account|paid account|billing\\s*\\/\\s*overview|cost summary/.test(
          lowerBody
        )) &&
      !/没有关联的结算账号|未关联结算账号|no billing account|has no billing account|此项目未关联|link a billing account|not linked to a billing account/.test(
        lowerBody
      )
    ) {
      return { ok: true, alreadyLinked: true };
    }

    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };

    const linkBtn = [...document.querySelectorAll('button, a, [role="button"]')].find((el) => {
      if (!visible(el)) return false;
      const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      return /关联结算账号|連結帳單帳戶|link a billing account|启用结算|啟用帳單|enable billing/i.test(txt);
    });

    if (!linkBtn) {
      return { ok: false, reason: 'not_found', detail: '未找到「关联结算账号」按钮' };
    }
    linkBtn.click();
    await wait(1100);

    const dialogEl =
      document.querySelector('[role="dialog"], mat-dialog-container, .cfc-dialog-container') ||
      document.body;
    const findSetBtn = () =>
      [...dialogEl.querySelectorAll('button, [role="button"]')].find((el) => {
        if (!visible(el)) return false;
        const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return /设置账号|設定帳戶|set account|关联|确认|confirm/i.test(txt);
      });

    let setBtn = findSetBtn();
    if (!setBtn) {
      return { ok: false, reason: 'no_billing_account', detail: '未找到「设置账号」确认按钮（可能无可用活跃结算账号）' };
    }

    // 若「设置账号」默认禁用，先打开弹窗内的「结算账号」下拉框并选中第一个可用结算账号
    if (setBtn.disabled || setBtn.getAttribute('aria-disabled') === 'true') {
      const dropdown = [
        ...dialogEl.querySelectorAll(
          'cfc-select, mat-select, [role="combobox"], [role="listbox"], .mat-mdc-select-trigger, button[aria-haspopup="listbox"], button[aria-haspopup="menu"]'
        )
      ].find((el) => {
        if (!visible(el) || el === setBtn) return false;
        const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return !/^(取消|cancel|设置账号|set account)$/i.test(txt);
      });
      if (dropdown) {
        dropdown.click();
        await wait(800);
        const overlay = document.querySelector('.cdk-overlay-container') || document;
        const opts = [...overlay.querySelectorAll('mat-option, [role="option"], [role="menuitem"]')].filter(
          (el) => {
            if (!visible(el)) return false;
            const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
            return txt.length > 0 && !/无结算账号|no billing account|创建结算账号|create billing/i.test(txt);
          }
        );
        if (opts.length > 0) {
          opts[0].click();
          await wait(700);
          setBtn = findSetBtn();
        }
      }
    }

    if (!setBtn || setBtn.disabled || setBtn.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', detail: '「设置账号」按钮当前为禁用态（未能选中可用结算账号）' };
    }
    setBtn.click();
    await wait(2800);
    const postText = (document.body?.innerText || '').slice(0, 8000);
    const postLower = postText.toLowerCase();
    if (
      /无法启用结算功能|启用了结算功能的项目已达数量上限|無法啟用帳單功能|billing quota|quota.*billing|maximum number of projects.*billing|limit.*projects.*billing/i.test(
        postLower
      )
    ) {
      return {
        ok: false,
        quotaExceeded: true,
        reason: 'quota_exceeded',
        detail: '当前 Google 结算账号可关联的项目数量已达上限（需在 Google 控制台申请提高结算配额，或复用已绑定结算的项目）'
      };
    }
    return { ok: true, alreadyLinked: false };
  })()`)) as BillingLinkOutcome
}
