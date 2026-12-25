// 通用网页一键填入引擎（供 2FA 验证码抽屉与地址生成器抽屉共用）
// 设计原则：
// 1. 零常驻脚本注入：仅在用户显式点击「填入」时按需在目标 frame 执行一次性探测/校验，不留全局副作用。
// 2. 跨 WebContentsView / 独立弹窗 / 跨源 iframe（如 payments.google.com）/ 开放 Shadow DOM 全面支持。
// 3. 优先使用 Chromium 原生可信输入 wc.insertText()；每次填入均回读真实值校验，未落字时自动降级到
//    execCommand('insertText') 与原生原型 value setter + InputEvent，绝不「静默吞字却假报已填入」。
// 4. OTP 模式在页面未手动点中输入框时（如 Google 2-Step Verification），自动定位并聚焦唯一/最佳验证码框
//    （支持单框 totpPin/one-time-code 与 4–8 格分格 OTP 输入框），重填时自动覆盖过期旧码。
import { BrowserWindow, type WebContents, type WebFrameMain } from 'electron'
import type { FillAddressFieldHint } from '../../shared/modules'
import { connectVisibleCdpPages } from './cdp-adapter'

export type FillMode = 'otp' | 'text'
export type FillFieldHint = FillAddressFieldHint

export interface FillWebContentsResult {
  inserted: boolean
  method?: 'insertText' | 'execCommand' | 'nativeSetter' | 'splitOtp' | 'alreadyFilled'
  reason?: string
}

interface FillFrameAdapter {
  isDestroyed(): boolean
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  insertText?(text: string): Promise<void>
}

interface FillHostAdapter {
  isDestroyed(): boolean
  focus(): void | Promise<void>
  insertText(text: string): Promise<void>
}

interface FrameProbeResult {
  hasFocus: boolean
  activeEditable: boolean
  activeIsSearch: boolean
  activeIsOtpLike: boolean
  activeIsSplitOtpMember: boolean
  activeSplitIndices: number[]
  activeHintScore: number
  activeConflictsWithHint: boolean
  bestScore: number
  bestKind: 'single' | 'otp-split' | null
  bestIndex: number
  splitIndices: number[]
  hintBestScore: number
  hintBestIndex: number
  visibleNonSearchCount: number
  firstNonSearchIndex: number
  visibleNonSearchNonEmailCount: number
  firstNonSearchNonEmailIndex: number
}

interface FocusTargetResult {
  ok: boolean
  beforeValue: string
  alreadyMatched?: boolean
  kind?: 'input' | 'textarea' | 'contenteditable'
}

interface ReadValueResult {
  ok: boolean
  value: string
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeOtp(val: string): string {
  return val.replace(/[\s\-_·]+/g, '').trim()
}

function normalizeAlnum(val: string): string {
  return val.replace(/[\s\-()+_.]+/g, '').toLowerCase()
}

function didSingleInsertSucceed(
  mode: FillMode,
  beforeValue: string,
  afterValue: string,
  expected: string
): boolean {
  if (mode === 'otp') {
    const normExp = normalizeOtp(expected)
    const normAfter = normalizeOtp(afterValue)
    if (!normExp) return false
    return normAfter === normExp || normAfter.includes(normExp)
  }
  if (afterValue === beforeValue) return false
  if (afterValue.includes(expected)) return true
  const normExp = normalizeAlnum(expected)
  if (normExp.length >= 3 && normalizeAlnum(afterValue).includes(normExp)) {
    return true
  }
  return afterValue.length > beforeValue.length
}

/**
 * 共享 DOM 工具片断（注入到一次性 IIFE 内部，不污染 window / DOM）
 * - deepActiveElement: 穿透开放 Shadow DOM 获取真正焦点元素
 * - isTextEditable: 判断元素是否为可见、可用、非只读的文本可编辑控件
 * - collectVisibleEditables: 按文档序收集页面与开放 Shadow DOM 中所有可见可编辑元素
 */
const DOM_HELPERS_SNIPPET = `
  const NON_TEXT_INPUT_TYPES = new Set([
    'hidden', 'checkbox', 'radio', 'submit', 'button', 'reset', 'file', 'image', 'range', 'color'
  ]);

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    let style;
    try {
      style = window.getComputedStyle(el);
    } catch {
      return false;
    }
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 4 && rect.height > 4;
  };

  const isTextEditable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
    if (el.getAttribute && el.getAttribute('aria-readonly') === 'true') return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return isVisible(el);
    if (tag === 'INPUT') {
      const t = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
      if (NON_TEXT_INPUT_TYPES.has(t)) return false;
      return isVisible(el);
    }
    if (el.isContentEditable) return isVisible(el);
    return false;
  };

  const deepActiveElement = (root) => {
    let cur = root && root.activeElement ? root.activeElement : null;
    let depth = 0;
    while (cur && cur.shadowRoot && cur.shadowRoot.activeElement && depth < 12) {
      cur = cur.shadowRoot.activeElement;
      depth += 1;
    }
    return cur;
  };

  const collectVisibleEditables = (root) => {
    const out = [];
    const seen = new Set();
    const walk = (node) => {
      if (!node) return;
      let children;
      try {
        children = node.querySelectorAll('input, textarea, [contenteditable]');
      } catch {
        children = [];
      }
      for (const el of children) {
        if (!seen.has(el) && isTextEditable(el)) {
          seen.add(el);
          out.push(el);
        }
      }
      let all;
      try {
        all = node.querySelectorAll('*');
      } catch {
        all = [];
      }
      for (const el of all) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return out;
  };

  const getLabelText = (el) => {
    const parts = [];
    const pushAttr = (name) => {
      const v = el.getAttribute && el.getAttribute(name);
      if (v) parts.push(v);
    };
    pushAttr('aria-label');
    pushAttr('placeholder');
    pushAttr('title');
    pushAttr('name');
    pushAttr('id');
    pushAttr('autocomplete');
    pushAttr('data-testid');
    pushAttr('data-name');
    pushAttr('data-field-id');
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      for (const id of labelledBy.split(/\\s+/)) {
        const ref = id ? document.getElementById(id) : null;
        if (ref && ref.textContent) parts.push(ref.textContent);
      }
    }
    const describedBy = el.getAttribute && el.getAttribute('aria-describedby');
    if (describedBy) {
      for (const id of describedBy.split(/\\s+/)) {
        const ref = id ? document.getElementById(id) : null;
        if (ref && ref.textContent && ref.textContent.trim().length <= 80) parts.push(ref.textContent);
      }
    }
    if (el.id) {
      try {
        const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(el.id) : el.id.replace(/["\\\\]/g, '');
        const lbl = document.querySelector('label[for="' + esc + '"]');
        if (lbl && lbl.textContent) parts.push(lbl.textContent);
      } catch {}
    }
    const parentLabel = el.closest ? el.closest('label') : null;
    if (parentLabel && parentLabel.textContent) parts.push(parentLabel.textContent);
    // 兼容 Google Payments (b3-input) / Google Material (VfPpkd / mdc-text-field / mat-form-field) 浮动标签
    const fieldWrap = el.closest
      ? el.closest('.mdc-text-field, .VfPpkd-fmcmS-yrriRe, .b3-input, .b3id-widget, mat-form-field, [data-field-id]')
      : null;
    if (fieldWrap) {
      try {
        const labelNodes = fieldWrap.querySelectorAll(
          'label, .mdc-floating-label, .VfPpkd-NLUYnc-V67aGc, .b3-input-label, .b3id-field-label, mat-label, [data-label]'
        );
        for (const ln of labelNodes) {
          const txt = (ln.textContent || '').trim();
          if (txt && txt.length <= 64) parts.push(txt);
        }
      } catch {}
    }
    return parts.join(' ').replace(/\\s+/g, ' ').trim();
  };

  const scoreFieldHintCandidate = (el, hint) => {
    if (!hint) return -100;
    const ac = String((el.getAttribute && el.getAttribute('autocomplete')) || '').trim().toLowerCase();
    const idName = (String(el.id || '') + ' ' + String(el.name || '') + ' ' + String((el.getAttribute && el.getAttribute('data-name')) || '')).toLowerCase();
    const meta = getLabelText(el).toLowerCase();
    if (isSearchInput(el, meta)) return -120;

    let score = 0;
    if (hint === 'postal') {
      if (ac.includes('postal-code')) score += 140;
      if (/(postal|postcode|zip|zipcode|zip_code|postal_code)/i.test(idName)) score += 110;
      if (/(postal\\s*code|post\\s*code|zip\\s*code|\\bzip\\b|邮编|邮政编码|郵遞區號|郵便番号|우편번호)/i.test(meta)) score += 100;
      if (/(street|address.?line|city|locality|state|province|phone|tel|email|card|cvv|expir)/i.test(idName) && score < 80) score -= 80;
    } else if (hint === 'street') {
      if (ac.includes('address-line1') || ac.includes('street-address')) score += 140;
      if (/(address.?line.?1|address1|street|addr1|route)/i.test(idName)) score += 110;
      if (/(street\\s*address|address\\s*line\\s*1|address\\s*1|街道|详细地址|地址\\s*1|地址第\\s*1\\s*行|住址)/i.test(meta)) score += 95;
      if (/(postal|zip|city|state|province|phone|email|line.?2|address2|apt|suite|building)/i.test(idName)) score -= 70;
    } else if (hint === 'city') {
      if (ac.includes('address-level2')) score += 140;
      if (/(\\bcity\\b|locality|town|suburb)/i.test(idName)) score += 110;
      if (/(\\bcity\\b|\\btown\\b|locality|城市|所在城市|市\\/区|市区)/i.test(meta)) score += 95;
      if (/(postal|zip|street|state|province|phone|email)/i.test(idName)) score -= 70;
    } else if (hint === 'state') {
      if (ac.includes('address-level1')) score += 140;
      if (/(administrative.?area|\\bstate\\b|province|region|prefecture)/i.test(idName)) score += 110;
      if (/(\\bstate\\b|province|region|州|省|省份|直辖市)/i.test(meta)) score += 95;
      if (/(postal|zip|street|city|phone|email|country)/i.test(idName)) score -= 70;
    } else if (hint === 'phone') {
      const t = String((el.getAttribute && el.getAttribute('type')) || el.type || '').toLowerCase();
      if (t === 'tel' || ac.includes('tel')) score += 130;
      if (/(phone|mobile|tel|contact.?number)/i.test(idName)) score += 105;
      if (/(phone|mobile|telephone|电话|手机号|联系电话)/i.test(meta)) score += 95;
    } else if (hint === 'email') {
      const t = String((el.getAttribute && el.getAttribute('type')) || el.type || '').toLowerCase();
      if (t === 'email' || ac.includes('email')) score += 130;
      if (/(email|e-mail)/i.test(idName)) score += 105;
      if (/(email|e-mail|邮箱|电子邮件)/i.test(meta)) score += 95;
    } else if (hint === 'fullName') {
      if (ac === 'name' || ac === 'cc-name') score += 135;
      if (/(full.?name|recipient|cardholder|contact.?name|^name$)/i.test(idName)) score += 100;
      if (/(full\\s*name|legal\\s*name|recipient|cardholder|姓名|收件人|持卡人|联系人)/i.test(meta)) score += 95;
      if (/(company|org|business|user|project|postal|zip|street|city|state|phone|email)/i.test(idName)) score -= 70;
    } else if (hint === 'firstName') {
      if (ac.includes('given-name')) score += 140;
      if (/(first.?name|given.?name|fname)/i.test(idName)) score += 110;
      if (/(first\\s*name|given\\s*name|名字)/i.test(meta)) score += 95;
    } else if (hint === 'lastName') {
      if (ac.includes('family-name')) score += 140;
      if (/(last.?name|family.?name|surname|lname)/i.test(idName)) score += 110;
      if (/(last\\s*name|family\\s*name|surname|姓氏)/i.test(meta)) score += 95;
    }
    return score;
  };

  const isSearchInput = (el, metaText) => {
    const t = String(el.getAttribute && el.getAttribute('type') || el.type || '').toLowerCase();
    const role = String(el.getAttribute && el.getAttribute('role') || '').toLowerCase();
    if (t === 'search' || role === 'searchbox') return true;
    return /\\b(search|query|filter|keyword)\\b|搜索|查找|筛选/i.test(metaText);
  };

  const isEmailOrAccountInput = (el, metaText) => {
    const t = String(el.getAttribute && el.getAttribute('type') || el.type || '').toLowerCase();
    const ac = String(el.getAttribute && el.getAttribute('autocomplete') || '').toLowerCase();
    if (t === 'email') return true;
    if (ac === 'email' || ac === 'username' || ac === 'current-password' || ac === 'new-password') return true;
    if (/^(identifier|email|username|login|passwd|password)$/i.test(String(el.name || el.id || ''))) return true;
    if (/\\b(email|username)\\b|邮箱|用户名/i.test(metaText) && !/(otp|totp|2fa|mfa|code|pin|验证|动态码)/i.test(metaText)) {
      return true;
    }
    return false;
  };

  const scoreOtpCandidate = (el) => {
    if (el.tagName !== 'INPUT') return -100;
    const t = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
    const id = String(el.id || '').trim();
    const name = String(el.name || '').trim();
    const ac = String(el.getAttribute('autocomplete') || '').trim().toLowerCase();
    const inputMode = String(el.getAttribute('inputmode') || '').trim().toLowerCase();
    const metaText = getLabelText(el);

    if (isSearchInput(el, metaText)) return -120;

    let score = 0;
    if (/^(totpPin|totp|otp|otpCode|mfaCode|verificationCode|authCode|passcode|twoFactorCode|pin)$/i.test(id) ||
        /^(totpPin|totp|otp|otpCode|mfaCode|verificationCode|authCode|passcode|twoFactorCode|pin)$/i.test(name)) {
      score += 130;
    }
    if (ac === 'one-time-code') {
      score += 120;
    }
    if (/(totp|otp|2fa|mfa|pin|verify|verification|auth.?code|passcode|security.?code|one.?time|two.?factor)/i.test(id + ' ' + name + ' ' + String(el.getAttribute('data-testid') || ''))) {
      score += 90;
    }
    if (/(enter\\s*(?:the\\s*)?code|verification\\s*code|authenticator|one[\\s-]*time|2[\\s-]*step|security\\s*code|6[\\s-]*digit|8[\\s-]*digit|passcode|totp|otp|mfa|2fa|验证码|动态码|安全码|口令|输入代码|输入验证码|两步验证|双重验证|身份验证)/i.test(metaText)) {
      score += 85;
    }
    if (inputMode === 'numeric' || t === 'tel' || t === 'number') {
      score += 25;
    }
    if (el.maxLength >= 4 && el.maxLength <= 10) {
      score += 20;
    }
    if (isEmailOrAccountInput(el, metaText)) {
      score -= 100;
    }
    if (t === 'password' && score < 80) {
      score -= 70;
    }
    return score;
  };

  const findSplitOtpIndices = (editables, targetLen) => {
    if (targetLen < 4 || targetLen > 8) return [];
    const singleCharIndices = [];
    for (let i = 0; i < editables.length; i += 1) {
      const el = editables[i];
      if (el.tagName !== 'INPUT') continue;
      const t = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
      if (!['', 'text', 'tel', 'number', 'password'].includes(t)) continue;
      const ml = Number(el.getAttribute('maxlength') || el.maxLength || -1);
      const rect = el.getBoundingClientRect();
      const meta = getLabelText(el);
      const looksSingleBox =
        ml === 1 ||
        el.size === 1 ||
        /(digit\\s*\\d|char\\s*\\d|第\\s*\\d\\s*位)/i.test(meta) ||
        (rect.width >= 20 && rect.width <= 76 && (String(el.getAttribute('inputmode') || '').toLowerCase() === 'numeric' || t === 'tel' || /(otp|code|pin|验证)/i.test(meta)));
      if (looksSingleBox) {
        singleCharIndices.push(i);
      }
    }
    // 找连续长度为 targetLen 且大致在同一水平行上的分格组
    for (let start = 0; start + targetLen <= singleCharIndices.length; start += 1) {
      const slice = singleCharIndices.slice(start, start + targetLen);
      const firstRect = editables[slice[0]].getBoundingClientRect();
      let aligned = true;
      for (let k = 1; k < slice.length; k += 1) {
        const r = editables[slice[k]].getBoundingClientRect();
        if (Math.abs(r.top - firstRect.top) > 28) {
          aligned = false;
          break;
        }
      }
      if (aligned) return slice;
    }
    return [];
  };

  const readEditableValue = (el) => {
    if (!el) return '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      return typeof el.value === 'string' ? el.value : '';
    }
    return typeof el.textContent === 'string' ? el.textContent : '';
  };

  const scrollAndFocus = (el) => {
    try {
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    } catch {}
    try { window.focus(); } catch {}
    try { el.focus({ preventScroll: true }); } catch {
      try { el.focus(); } catch {}
    }
  };
`

async function probeFrame(
  frame: FillFrameAdapter,
  mode: FillMode,
  cleanText: string,
  fieldHint?: FillFieldHint
): Promise<FrameProbeResult | null> {
  if (frame.isDestroyed()) return null
  const script = `(() => {
    try {
      ${DOM_HELPERS_SNIPPET}
      const mode = ${JSON.stringify(mode)};
      const fieldHint = ${JSON.stringify(fieldHint ?? null)};
      const targetLen = ${JSON.stringify(normalizeOtp(cleanText).length)};
      const hasFocus = Boolean(document.hasFocus && document.hasFocus());
      const activeEl = deepActiveElement(document);
      const activeEditable = isTextEditable(activeEl);
      const activeMeta = activeEditable ? getLabelText(activeEl) : '';
      const activeIsSearch = activeEditable ? isSearchInput(activeEl, activeMeta) : false;
      const activeScore = activeEditable && activeEl.tagName === 'INPUT' ? scoreOtpCandidate(activeEl) : -1;
      const activeIsOtpLike = activeScore >= 40;
      const activeHintScore = activeEditable && fieldHint ? scoreFieldHintCandidate(activeEl, fieldHint) : -1;
      let activeConflictsWithHint = false;
      if (activeEditable && fieldHint && activeHintScore < 40) {
        const otherHints = ['postal', 'street', 'city', 'state', 'phone', 'email', 'fullName', 'firstName', 'lastName']
          .filter((h) => h !== fieldHint);
        for (const oh of otherHints) {
          if (scoreFieldHintCandidate(activeEl, oh) >= 85) {
            activeConflictsWithHint = true;
            break;
          }
        }
      }

      const editables = collectVisibleEditables(document);
      let visibleNonSearchCount = 0;
      let firstNonSearchIndex = -1;
      let visibleNonSearchNonEmailCount = 0;
      let firstNonSearchNonEmailIndex = -1;
      let hintBestScore = -999;
      let hintBestIndex = -1;

      for (let i = 0; i < editables.length; i += 1) {
        const el = editables[i];
        const meta = getLabelText(el);
        if (isSearchInput(el, meta)) continue;
        visibleNonSearchCount += 1;
        if (firstNonSearchIndex === -1) firstNonSearchIndex = i;
        if (el.tagName === 'INPUT' && !isEmailOrAccountInput(el, meta)) {
          visibleNonSearchNonEmailCount += 1;
          if (firstNonSearchNonEmailIndex === -1) firstNonSearchNonEmailIndex = i;
        }
        if (fieldHint) {
          const hs = scoreFieldHintCandidate(el, fieldHint);
          if (hs > hintBestScore) {
            hintBestScore = hs;
            hintBestIndex = i;
          }
        }
      }

      let bestScore = -999;
      let bestKind = null;
      let bestIndex = -1;
      let splitIndices = [];
      let activeIsSplitOtpMember = false;
      let activeSplitIndices = [];

      if (mode === 'otp') {
        splitIndices = findSplitOtpIndices(editables, targetLen);
        if (splitIndices.length === targetLen) {
          bestScore = 220;
          bestKind = 'otp-split';
          bestIndex = splitIndices[0];
          if (activeEditable) {
            const actIdx = editables.indexOf(activeEl);
            if (actIdx !== -1 && splitIndices.includes(actIdx)) {
              activeIsSplitOtpMember = true;
              activeSplitIndices = splitIndices;
            }
          }
        }
        for (let i = 0; i < editables.length; i += 1) {
          const s = scoreOtpCandidate(editables[i]);
          if (s > bestScore) {
            bestScore = s;
            bestKind = 'single';
            bestIndex = i;
          }
        }
      }

      return {
        hasFocus,
        activeEditable,
        activeIsSearch,
        activeIsOtpLike,
        activeIsSplitOtpMember,
        activeSplitIndices,
        activeHintScore,
        activeConflictsWithHint,
        bestScore,
        bestKind,
        bestIndex,
        splitIndices,
        hintBestScore,
        hintBestIndex,
        visibleNonSearchCount,
        firstNonSearchIndex,
        visibleNonSearchNonEmailCount,
        firstNonSearchNonEmailIndex
      };
    } catch {
      return null;
    }
  })()`

  try {
    const res = await frame.executeJavaScript(script, true)
    return res && typeof res === 'object' ? (res as FrameProbeResult) : null
  } catch {
    return null
  }
}

async function focusSingleTarget(
  frame: FillFrameAdapter,
  useActive: boolean,
  candidateIndex: number,
  mode: FillMode,
  cleanText: string,
  replaceExisting = false
): Promise<FocusTargetResult> {
  if (frame.isDestroyed()) return { ok: false, beforeValue: '' }
  const script = `(() => {
    try {
      ${DOM_HELPERS_SNIPPET}
      const useActive = ${JSON.stringify(useActive)};
      const candidateIndex = ${JSON.stringify(candidateIndex)};
      const mode = ${JSON.stringify(mode)};
      const expected = ${JSON.stringify(cleanText)};
      const replaceExisting = ${JSON.stringify(replaceExisting)};

      let el = null;
      if (useActive) {
        const active = deepActiveElement(document);
        if (isTextEditable(active)) el = active;
      }
      if (!el && candidateIndex >= 0) {
        const editables = collectVisibleEditables(document);
        if (candidateIndex < editables.length) el = editables[candidateIndex];
      }
      if (!el) return { ok: false, beforeValue: '' };

      scrollAndFocus(el);
      const beforeValue = readEditableValue(el);
      const norm = (s) => String(s || '').replace(/[\\s\\-_·]+/g, '').trim();
      if (
        (mode === 'otp' && norm(beforeValue) === norm(expected) && norm(expected).length > 0) ||
        (replaceExisting && beforeValue.trim() === expected.trim() && expected.trim().length > 0)
      ) {
        return {
          ok: true,
          beforeValue,
          alreadyMatched: true,
          kind: el.tagName === 'INPUT' ? 'input' : el.tagName === 'TEXTAREA' ? 'textarea' : 'contenteditable'
        };
      }
      // OTP 或地址语义字段重填时若框内已有旧值（如受 maxlength 限制的邮编），先全选覆盖，防止超出长度被吞
      const shouldSelectAll =
        (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
        beforeValue.length > 0 &&
        ((mode === 'otp' && beforeValue.length <= 16) || replaceExisting);
      if (shouldSelectAll) {
        try { el.select(); } catch {}
        try {
          if (typeof el.setSelectionRange === 'function') {
            el.setSelectionRange(0, beforeValue.length);
          }
        } catch {}
      }
      return {
        ok: true,
        beforeValue,
        alreadyMatched: false,
        kind: el.tagName === 'INPUT' ? 'input' : el.tagName === 'TEXTAREA' ? 'textarea' : 'contenteditable'
      };
    } catch {
      return { ok: false, beforeValue: '' };
    }
  })()`

  try {
    const res = await frame.executeJavaScript(script, true)
    return res && typeof res === 'object' ? (res as FocusTargetResult) : { ok: false, beforeValue: '' }
  } catch {
    return { ok: false, beforeValue: '' }
  }
}

async function readSingleTargetValue(
  frame: FillFrameAdapter,
  useActive: boolean,
  candidateIndex: number
): Promise<ReadValueResult> {
  if (frame.isDestroyed()) return { ok: false, value: '' }
  const script = `(() => {
    try {
      ${DOM_HELPERS_SNIPPET}
      const useActive = ${JSON.stringify(useActive)};
      const candidateIndex = ${JSON.stringify(candidateIndex)};
      let el = null;
      if (useActive) {
        const active = deepActiveElement(document);
        if (isTextEditable(active)) el = active;
      }
      if (!el && candidateIndex >= 0) {
        const editables = collectVisibleEditables(document);
        if (candidateIndex < editables.length) el = editables[candidateIndex];
      }
      if (!el) return { ok: false, value: '' };
      return { ok: true, value: readEditableValue(el) };
    } catch {
      return { ok: false, value: '' };
    }
  })()`

  try {
    const res = await frame.executeJavaScript(script, true)
    return res && typeof res === 'object' ? (res as ReadValueResult) : { ok: false, value: '' }
  } catch {
    return { ok: false, value: '' }
  }
}

async function fallbackInsertSingleInFrame(
  frame: FillFrameAdapter,
  useActive: boolean,
  candidateIndex: number,
  mode: FillMode,
  cleanText: string,
  strategy: 'execCommand' | 'nativeSetter',
  replaceExisting = false
): Promise<ReadValueResult> {
  if (frame.isDestroyed()) return { ok: false, value: '' }
  const script = `(() => {
    try {
      ${DOM_HELPERS_SNIPPET}
      const useActive = ${JSON.stringify(useActive)};
      const candidateIndex = ${JSON.stringify(candidateIndex)};
      const mode = ${JSON.stringify(mode)};
      const text = ${JSON.stringify(cleanText)};
      const strategy = ${JSON.stringify(strategy)};
      const replaceExisting = ${JSON.stringify(replaceExisting)};

      let el = null;
      if (useActive) {
        const active = deepActiveElement(document);
        if (isTextEditable(active)) el = active;
      }
      if (!el && candidateIndex >= 0) {
        const editables = collectVisibleEditables(document);
        if (candidateIndex < editables.length) el = editables[candidateIndex];
      }
      if (!el) return { ok: false, value: '' };

      scrollAndFocus(el);

      if (strategy === 'execCommand') {
        const shouldSelAll =
          (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
          el.value.length > 0 &&
          ((mode === 'otp' && el.value.length <= 16) || replaceExisting);
        if (shouldSelAll) {
          try { el.select(); } catch {}
          try { document.execCommand('selectAll', false); } catch {}
        }
        try {
          document.execCommand('insertText', false, text);
        } catch {}
        return { ok: true, value: readEditableValue(el) };
      }

      // nativeSetter 兜底：兼容 React / Angular / Google Wiz 受控组件
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const cur = typeof el.value === 'string' ? el.value : '';
        let nextVal = text;
        let caretEnd = text.length;
        if (!replaceExisting && (mode !== 'otp' || cur.length > 16)) {
          const sStart = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
          const sEnd = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
          nextVal = cur.slice(0, sStart) + text + cur.slice(sEnd);
          caretEnd = sStart + text.length;
        }
        try {
          el.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            composed: true,
            data: text,
            inputType: 'insertText'
          }));
        } catch {}
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && typeof desc.set === 'function') {
          desc.set.call(el, nextVal);
        } else {
          el.value = nextVal;
        }
        try {
          if (typeof el.setSelectionRange === 'function') {
            el.setSelectionRange(caretEnd, caretEnd);
          }
        } catch {}
        try {
          el.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            composed: true,
            data: text,
            inputType: 'insertText'
          }));
        } catch {
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: readEditableValue(el) };
      }

      if (el.isContentEditable) {
        try {
          document.execCommand('insertText', false, text);
        } catch {
          el.textContent = (el.textContent || '') + text;
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        }
        return { ok: true, value: readEditableValue(el) };
      }

      return { ok: false, value: '' };
    } catch {
      return { ok: false, value: '' };
    }
  })()`

  try {
    const res = await frame.executeJavaScript(script, true)
    return res && typeof res === 'object' ? (res as ReadValueResult) : { ok: false, value: '' }
  } catch {
    return { ok: false, value: '' }
  }
}

async function fillSplitOtpBoxes(
  host: FillHostAdapter,
  frame: FillFrameAdapter,
  splitIndices: number[],
  code: string
): Promise<boolean> {
  const digits = normalizeOtp(code)
  if (!digits || splitIndices.length !== digits.length || frame.isDestroyed()) return false

  const readCombined = async (): Promise<string> => {
    if (frame.isDestroyed()) return ''
    try {
      const val = await frame.executeJavaScript(
        `(() => {
          try {
            ${DOM_HELPERS_SNIPPET}
            const indices = ${JSON.stringify(splitIndices)};
            const editables = collectVisibleEditables(document);
            return indices.map((i) => (editables[i] ? readEditableValue(editables[i]) : '')).join('');
          } catch { return ''; }
        })()`,
        true
      )
      return normalizeOtp(typeof val === 'string' ? val : '')
    } catch {
      return ''
    }
  }

  const focusBox = async (idx: number): Promise<boolean> => {
    if (frame.isDestroyed()) return false
    try {
      const ok = await frame.executeJavaScript(
        `(() => {
          try {
            ${DOM_HELPERS_SNIPPET}
            const editables = collectVisibleEditables(document);
            const el = editables[${JSON.stringify(idx)}];
            if (!el) return false;
            scrollAndFocus(el);
            try { el.select(); } catch {}
            return true;
          } catch { return false; }
        })()`,
        true
      )
      return Boolean(ok)
    } catch {
      return false
    }
  }

  // 策略 1：聚焦第 1 格并整体 insertText（多数现代 React/Vue OTP 组件会自动分发到全部 6 格）
  if (await focusBox(splitIndices[0])) {
    await host.focus()
    await delay(30)
    if (!host.isDestroyed()) {
      try {
        await host.insertText(digits)
      } catch {
        // 继续尝试逐格写入
      }
      await delay(35)
      if ((await readCombined()) === digits) return true
    }
  }

  // 策略 2：逐格聚焦 + 单字符 insertText
  for (let i = 0; i < digits.length; i += 1) {
    if (host.isDestroyed() || frame.isDestroyed()) return false
    await focusBox(splitIndices[i])
    await host.focus()
    await delay(15)
    try {
      await host.insertText(digits[i])
    } catch {
      // 忽略单格失败，随后统一校验并兜底
    }
    await delay(15)
  }
  if ((await readCombined()) === digits) return true

  // 策略 3：同帧原生原型 value setter 逐格填充 + 派发 input/change
  if (frame.isDestroyed()) return false
  try {
    await frame.executeJavaScript(
      `(() => {
        try {
          ${DOM_HELPERS_SNIPPET}
          const indices = ${JSON.stringify(splitIndices)};
          const chars = ${JSON.stringify(digits.split(''))};
          const editables = collectVisibleEditables(document);
          const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
          for (let i = 0; i < indices.length; i += 1) {
            const el = editables[indices[i]];
            if (!el) continue;
            scrollAndFocus(el);
            if (desc && typeof desc.set === 'function') desc.set.call(el, chars[i]);
            else el.value = chars[i];
            try {
              el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: chars[i], inputType: 'insertText' }));
            } catch {
              el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            }
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return true;
        } catch { return false; }
      })()`,
      true
    )
  } catch {
    return false
  }
  if (!host.isDestroyed()) await host.focus()
  return (await readCombined()) === digits
}

async function fillWithAdapter(
  host: FillHostAdapter,
  frames: FillFrameAdapter[],
  cleanText: string,
  mode: FillMode,
  fieldHint?: FillFieldHint
): Promise<FillWebContentsResult> {
  const probes: Array<{ frame: FillFrameAdapter; probe: FrameProbeResult }> = []
  for (const frame of frames) {
    const p = await probeFrame(frame, mode, cleanText, fieldHint)
    if (p) probes.push({ frame, probe: p })
  }

  if (probes.length === 0) {
    return { inserted: false, reason: 'no-frames' }
  }

  // 统计全页非搜索可见输入总数，供极简单框页兜底使用
  let totalNonSearch = 0
  let soleNonSearch: { frame: FillFrameAdapter; index: number } | null = null
  let totalNonSearchNonEmail = 0
  let soleNonSearchNonEmail: { frame: FillFrameAdapter; index: number } | null = null
  let bestHintMatch: { frame: FillFrameAdapter; index: number; score: number } | null = null
  for (const item of probes) {
    totalNonSearch += item.probe.visibleNonSearchCount
    if (item.probe.visibleNonSearchCount === 1 && item.probe.firstNonSearchIndex >= 0) {
      soleNonSearch = { frame: item.frame, index: item.probe.firstNonSearchIndex }
    }
    totalNonSearchNonEmail += item.probe.visibleNonSearchNonEmailCount
    if (
      item.probe.visibleNonSearchNonEmailCount === 1 &&
      item.probe.firstNonSearchNonEmailIndex >= 0
    ) {
      soleNonSearchNonEmail = { frame: item.frame, index: item.probe.firstNonSearchNonEmailIndex }
    }
    if (
      fieldHint &&
      item.probe.hintBestIndex >= 0 &&
      item.probe.hintBestScore >= 70 &&
      (!bestHintMatch || item.probe.hintBestScore > bestHintMatch.score)
    ) {
      bestHintMatch = {
        frame: item.frame,
        index: item.probe.hintBestIndex,
        score: item.probe.hintBestScore
      }
    }
  }

  // 选出唯一目标（frame + 填入策略）
  type ChosenTarget =
    | { kind: 'otp-split'; frame: FillFrameAdapter; splitIndices: number[] }
    | {
        kind: 'single'
        frame: FillFrameAdapter
        useActive: boolean
        candidateIndex: number
        replaceExisting: boolean
      }

  let chosen: ChosenTarget | null = null

  if (mode === 'otp') {
    const focusedActive = probes.find((x) => x.probe.hasFocus && x.probe.activeEditable && !x.probe.activeIsSearch)
    if (focusedActive) {
      if (focusedActive.probe.activeIsSplitOtpMember && focusedActive.probe.activeSplitIndices.length >= 4) {
        chosen = {
          kind: 'otp-split',
          frame: focusedActive.frame,
          splitIndices: focusedActive.probe.activeSplitIndices
        }
      } else {
        chosen = {
          kind: 'single',
          frame: focusedActive.frame,
          useActive: true,
          candidateIndex: -1,
          replaceExisting: false
        }
      }
    }

    if (!chosen) {
      let bestItem: { frame: FillFrameAdapter; probe: FrameProbeResult } | null = null
      for (const item of probes) {
        if (item.probe.bestKind && item.probe.bestScore >= 40) {
          if (!bestItem || item.probe.bestScore > bestItem.probe.bestScore) {
            bestItem = item
          }
        }
      }
      if (bestItem) {
        if (bestItem.probe.bestKind === 'otp-split' && bestItem.probe.splitIndices.length >= 4) {
          chosen = {
            kind: 'otp-split',
            frame: bestItem.frame,
            splitIndices: bestItem.probe.splitIndices
          }
        } else if (bestItem.probe.bestIndex >= 0) {
          chosen = {
            kind: 'single',
            frame: bestItem.frame,
            useActive: false,
            candidateIndex: bestItem.probe.bestIndex,
            replaceExisting: false
          }
        }
      }
    }

    if (!chosen) {
      const anyActive = probes.find((x) => x.probe.activeEditable && !x.probe.activeIsSearch)
      if (anyActive) {
        if (anyActive.probe.activeIsSplitOtpMember && anyActive.probe.activeSplitIndices.length >= 4) {
          chosen = {
            kind: 'otp-split',
            frame: anyActive.frame,
            splitIndices: anyActive.probe.activeSplitIndices
          }
        } else {
          chosen = {
            kind: 'single',
            frame: anyActive.frame,
            useActive: true,
            candidateIndex: -1,
            replaceExisting: false
          }
        }
      }
    }

    if (!chosen && totalNonSearchNonEmail === 1 && soleNonSearchNonEmail) {
      chosen = {
        kind: 'single',
        frame: soleNonSearchNonEmail.frame,
        useActive: false,
        candidateIndex: soleNonSearchNonEmail.index,
        replaceExisting: false
      }
    }
  } else {
    const focusedActive = probes.find((x) => x.probe.hasFocus && x.probe.activeEditable)
    const anyActive = focusedActive ?? probes.find((x) => x.probe.activeEditable)
    const shouldJumpToSemanticHint =
      Boolean(bestHintMatch) &&
      (!anyActive || anyActive.probe.activeIsSearch || anyActive.probe.activeConflictsWithHint)

    if (shouldJumpToSemanticHint && bestHintMatch) {
      chosen = {
        kind: 'single',
        frame: bestHintMatch.frame,
        useActive: false,
        candidateIndex: bestHintMatch.index,
        replaceExisting: true
      }
    } else if (anyActive) {
      chosen = {
        kind: 'single',
        frame: anyActive.frame,
        useActive: true,
        candidateIndex: -1,
        replaceExisting: Boolean(fieldHint && anyActive.probe.activeHintScore >= 40)
      }
    } else if (bestHintMatch) {
      chosen = {
        kind: 'single',
        frame: bestHintMatch.frame,
        useActive: false,
        candidateIndex: bestHintMatch.index,
        replaceExisting: true
      }
    } else if (totalNonSearch === 1 && soleNonSearch) {
      chosen = {
        kind: 'single',
        frame: soleNonSearch.frame,
        useActive: false,
        candidateIndex: soleNonSearch.index,
        replaceExisting: Boolean(fieldHint)
      }
    }
  }

  if (!chosen) {
    return { inserted: false, reason: 'no-target' }
  }

  // Step 3A: 分格 OTP 专用填充
  if (chosen.kind === 'otp-split') {
    const ok = await fillSplitOtpBoxes(host, chosen.frame, chosen.splitIndices, cleanText)
    return ok ? { inserted: true, method: 'splitOtp' } : { inserted: false, reason: 'split-failed' }
  }

  // Step 3B: 单框聚焦 + 原生 insertText + 回读验证 + 自动兜底
  const focused = await focusSingleTarget(
    chosen.frame,
    chosen.useActive,
    chosen.candidateIndex,
    mode,
    cleanText,
    chosen.replaceExisting
  )
  if (!focused.ok) {
    return { inserted: false, reason: 'target-lost' }
  }
  if (focused.alreadyMatched) {
    if (!host.isDestroyed()) await host.focus()
    return { inserted: true, method: 'alreadyFilled' }
  }

  if (host.isDestroyed() || chosen.frame.isDestroyed()) {
    return { inserted: false, reason: 'destroyed' }
  }

  // 尝试 1：Chromium 原生可信输入 insertText（OOPIF 跨源帧优先直发子帧 sessionId，完全等价于用户键入）
  await host.focus()
  await delay(45)
  if (!host.isDestroyed() && !chosen.frame.isDestroyed()) {
    try {
      if (chosen.frame.insertText) {
        await chosen.frame.insertText(cleanText)
      } else {
        await host.insertText(cleanText)
      }
    } catch {
      // 交由下方校验与兜底接管
    }
    await delay(35)
    const after1 = await readSingleTargetValue(chosen.frame, chosen.useActive, chosen.candidateIndex)
    if (after1.ok && didSingleInsertSucceed(mode, focused.beforeValue, after1.value, cleanText)) {
      return { inserted: true, method: 'insertText' }
    }
  }

  // 尝试 2：同帧 document.execCommand('insertText')（兼容跨源 OOPIF 焦点未完全切换）
  if (!chosen.frame.isDestroyed()) {
    const after2 = await fallbackInsertSingleInFrame(
      chosen.frame,
      chosen.useActive,
      chosen.candidateIndex,
      mode,
      cleanText,
      'execCommand',
      chosen.replaceExisting
    )
    if (after2.ok && didSingleInsertSucceed(mode, focused.beforeValue, after2.value, cleanText)) {
      if (!host.isDestroyed()) await host.focus()
      return { inserted: true, method: 'execCommand' }
    }
  }

  // 尝试 3：原生原型 value setter + beforeinput/input/change（兜底受控表单）
  if (!chosen.frame.isDestroyed()) {
    const after3 = await fallbackInsertSingleInFrame(
      chosen.frame,
      chosen.useActive,
      chosen.candidateIndex,
      mode,
      cleanText,
      'nativeSetter',
      chosen.replaceExisting
    )
    if (after3.ok && didSingleInsertSucceed(mode, focused.beforeValue, after3.value, cleanText)) {
      if (!host.isDestroyed()) await host.focus()
      return { inserted: true, method: 'nativeSetter' }
    }
  }

  return { inserted: false, reason: 'verify-failed' }
}

/** 面向真内核浏览器（C++ 指纹内核 / 正版 Chrome）的按需 CDP 跨 iframe / 多弹窗一键填入（填完立即断开零残留） */
export async function fillIntoCdpBrowser(
  cdpPort: number,
  text: string,
  mode: FillMode,
  focusBrowserWindow?: () => Promise<void> | void,
  fieldHint?: FillFieldHint
): Promise<FillWebContentsResult> {
  const cleanText = typeof text === 'string' ? text : ''
  if (!cleanText || !cdpPort) {
    return { inserted: false, reason: 'invalid-target' }
  }

  const pages = await connectVisibleCdpPages(cdpPort, 4000)
  if (pages.length === 0) {
    return { inserted: false, reason: 'cdp-unreachable' }
  }

  try {
    let lastResult: FillWebContentsResult = { inserted: false, reason: 'no-target' }
    for (const page of pages) {
      if (page.isClosed()) continue
      const frames = await page.listFrameRunners()
      if (frames.length === 0) continue

      const host: FillHostAdapter = {
        isDestroyed: () => page.isClosed(),
        focus: async () => {
          await page.bringToFront().catch(() => undefined)
          if (focusBrowserWindow) {
            await Promise.resolve(focusBrowserWindow()).catch(() => undefined)
          }
        },
        insertText: (val) => page.insertText(val)
      }
      const res = await fillWithAdapter(host, frames, cleanText, mode, fieldHint)
      if (res.inserted) {
        await page.bringToFront().catch(() => undefined)
        if (focusBrowserWindow) {
          await Promise.resolve(focusBrowserWindow()).catch(() => undefined)
        }
        return res
      }
      lastResult = res
    }
    return lastResult
  } finally {
    for (const page of pages) {
      page.close()
    }
  }
}

export async function fillIntoWebContents(
  wc: WebContents | null,
  mainWin: BrowserWindow | null,
  text: string,
  mode: FillMode,
  fieldHint?: FillFieldHint
): Promise<FillWebContentsResult> {
  const cleanText = typeof text === 'string' ? text : ''
  if (!cleanText || !wc || wc.isDestroyed()) {
    return { inserted: false, reason: 'invalid-target' }
  }

  try {
    const targetWin = BrowserWindow.fromWebContents(wc)
    const isPopupWin = Boolean(targetWin && !targetWin.isDestroyed() && targetWin !== mainWin)
    if (isPopupWin && targetWin) {
      if (targetWin.isMinimized()) targetWin.restore()
      targetWin.focus()
    } else if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore()
      if (!mainWin.isFocused()) mainWin.focus()
    }
    wc.focus()
    await delay(50)
    if (wc.isDestroyed()) return { inserted: false, reason: 'destroyed' }
  } catch {
    return { inserted: false, reason: 'focus-failed' }
  }

  const frames: WebFrameMain[] = []
  try {
    const mainFrame = wc.mainFrame
    if (mainFrame && !mainFrame.isDestroyed()) {
      for (const f of mainFrame.framesInSubtree) {
        if (f && !f.isDestroyed()) frames.push(f)
      }
    }
  } catch {
    // ignore
  }

  const host: FillHostAdapter = {
    isDestroyed: () => wc.isDestroyed(),
    focus: () => {
      if (!wc.isDestroyed()) wc.focus()
    },
    insertText: (val) => wc.insertText(val)
  }
  return await fillWithAdapter(host, frames, cleanText, mode, fieldHint)
}
