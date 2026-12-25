// 方案 A1（极致纯净 · 零扩展）：右侧真内核浏览器按需整页翻译 / 一键还原原文引擎
// 核心特性：
// 1. 0 浏览器扩展、0 --load-extension、0 常驻 CDP 附着：仅在用户点击主程序「🌐 译」按钮时短连接可见标签页，翻译/还原完成后立刻断开 CDP；
// 2. 100% 兼容 Trusted Types 严格 CSP 站点（GCP Console / Vertex AI / Google AI Studio / Gmail，绝不使用 innerHTML）；
// 3. 递归穿透开放 Shadow DOM 与可见业务子 iframe（如 payments.google.com），精准保护输入框值、Material Icons、金额、项目 ID 与邮箱；
// 4. 智能双态切换：首次点击整页翻成中文；再次点击时若页面无新增大量未翻文本则 100% 无损还原原文，若 SPA 切页产生 ≥ 8 条新英文则增量翻译新内容。

import type { ToggleTranslateExternalPageResult } from '../../../shared/modules'
import { connectVisibleCdpPages, type CdpFrameRunner } from '../cdp-adapter'
import { fetchTranslateBatchWithFetcher, type TranslateHttpFetcher } from './translate-api'

const MAX_STRINGS_PER_PASS = 480

const SKIP_SUBFRAME_HOSTS = [
  'accounts.google.com',
  'accounts.youtube.com',
  'doubleclick.net',
  'googlesyndication.com',
  'googletagmanager.com',
  'adsrvr.org',
  'lpsnmedia.net',
  'liveperson.net',
  'company-target.com',
  'facebook.net',
  'demdex.net',
  'krxd.net'
]

function extractHostname(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.hostname.toLowerCase()
  } catch {
    return ''
  }
}

function shouldSkipSubframeUrl(url: string): boolean {
  if (!url.startsWith('http://') && !url.startsWith('https://')) return true
  const host = extractHostname(url)
  if (!host) return true
  if (SKIP_SUBFRAME_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))) return true
  if (url.includes('/RotateCookiesPage') || url.includes('/p/bscframe')) return true
  return false
}

/**
 * 幂等初始化非枚举页内状态容器（仅在用户主动点翻译时挂载；零悬浮条 DOM 污染、零 MutationObserver 常驻定时器、零 innerHTML）
 */
const ENSURE_AND_PROBE_JS = `(() => {
  const KEY = '__cdA1Tr';
  if (!window[KEY]) {
    const SKIP_TAGS = new Set([
      'SCRIPT','STYLE','NOSCRIPT','CODE','PRE','KBD','SAMP','TEXTAREA','SVG','MATH',
      'MAT-ICON','CFC-ICON','ACE-ICON','GOOGLE-SYMBOLS','MWC-ICON','MD-ICON'
    ]);
    const ICON_CLASS_RE = /(?:^|\\s)(?:notranslate|material-icons(?:-[a-z]+)?|material-symbols(?:-[a-z]+)?|google-symbols|mat-ligature-font|ace-icon|cfc-icon)(?:\\s|$)/;
    const PURE_NUM_RE = /^[\\s\\d$€£¥₹.,:+\\-−–—%()/@#*_~|•·]+$/;
    const CURRENCY_AMT_RE = /^(?:[A-Z]{1,4}\\s*[$€£¥₹]?\\s*[+\\-−–—]?\\d[\\d,.]*|[+\\-−–—]?\\s*[$€£¥₹]?\\d[\\d,.]*\\s*[A-Z]{2,4})$/;
    const EMAIL_OR_URL_RE = /^(https?:\\/\\/|mailto:|\\S+@\\S+\\.\\S+)$/i;
    const SLUG_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/;
    const HAS_FOREIGN_RE = /[A-Za-z]{2,}|[\\u3040-\\u30ff\\uac00-\\ud7af]/;
    const HAS_CJK_RE = /[\\u4e00-\\u9fff]/;
    const MULTI_EN_WORD_RE = /[A-Za-z]{2,}\\s+[A-Za-z]{2,}/;

    const state = {
      mode: 'original',
      textNodes: new Map(),
      attrTargets: new Map(),
      dict: Object.create(null)
    };

    const shouldTranslate = (raw) => {
      if (!raw) return false;
      const t = raw.trim();
      if (t.length < 2 || t.length > 700) return false;
      if (!HAS_FOREIGN_RE.test(t)) return false;
      if (PURE_NUM_RE.test(t) || CURRENCY_AMT_RE.test(t) || EMAIL_OR_URL_RE.test(t) || SLUG_ID_RE.test(t)) {
        return false;
      }
      if (HAS_CJK_RE.test(t) && !MULTI_EN_WORD_RE.test(t)) {
        return false;
      }
      return true;
    };

    const isInsideSkipped = (el) => {
      let cur = el;
      while (cur) {
        if (cur.nodeType === 1) {
          if (SKIP_TAGS.has(cur.tagName)) return true;
          if (cur.getAttribute) {
            if (
              cur.getAttribute('data-cd-no-translate') === '1' ||
              cur.getAttribute('contenteditable') === 'true' ||
              cur.getAttribute('translate') === 'no'
            ) {
              return true;
            }
          }
          const cls = typeof cur.className === 'string' ? cur.className : '';
          if (cls && ICON_CLASS_RE.test(cls)) return true;
        }
        cur = cur.parentNode || (cur.host || null);
      }
      return false;
    };

    const walkRoot = (root, outSet) => {
      if (!root) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.nodeType === 1) {
          const el = node;
          if (SKIP_TAGS.has(el.tagName)) continue;
          if (el.getAttribute && el.getAttribute('data-cd-no-translate') === '1') continue;

          if (el.shadowRoot) {
            walkRoot(el.shadowRoot, outSet);
          }

          if (!isInsideSkipped(el)) {
            const attrsToCheck = ['placeholder', 'title'];
            if (el.tagName === 'INPUT' && (el.type === 'button' || el.type === 'submit')) {
              attrsToCheck.push('value');
            }
            for (const attr of attrsToCheck) {
              const val = el.getAttribute(attr);
              if (!val) continue;
              let rec = state.attrTargets.get(el);
              if (rec && rec[attr]) {
                const trimmed = rec[attr].orig.trim();
                if (!state.dict[trimmed]) outSet.add(trimmed);
                continue;
              }
              if (shouldTranslate(val)) {
                if (!rec) { rec = {}; state.attrTargets.set(el, rec); }
                rec[attr] = { orig: val, translated: null };
                const trimmed = val.trim();
                if (!state.dict[trimmed]) outSet.add(trimmed);
              }
            }
          }
        } else if (node.nodeType === 3) {
          const parent = node.parentElement || node.parentNode;
          if (!parent || isInsideSkipped(parent)) continue;
          const existing = state.textNodes.get(node);
          if (existing) {
            const curVal = node.nodeValue || '';
            if (state.mode === 'translated' && existing.translated && curVal === existing.translated) {
              continue;
            }
            if (curVal !== existing.orig && curVal !== existing.translated && shouldTranslate(curVal)) {
              existing.orig = curVal;
              existing.translated = null;
            }
            const trimmed = existing.orig.trim();
            if (!state.dict[trimmed]) outSet.add(trimmed);
            continue;
          }
          const raw = node.nodeValue || '';
          if (!shouldTranslate(raw)) continue;
          state.textNodes.set(node, { orig: raw, translated: null });
          const trimmed = raw.trim();
          if (!state.dict[trimmed]) outSet.add(trimmed);
        }
      }
    };

    const pruneDisconnected = () => {
      for (const [node] of state.textNodes.entries()) {
        if (!node || !node.isConnected) state.textNodes.delete(node);
      }
      for (const [el] of state.attrTargets.entries()) {
        if (!el || !el.isConnected) state.attrTargets.delete(el);
      }
    };

    const api = {
      probe() {
        pruneDisconnected();
        const missing = new Set();
        if (document.body) walkRoot(document.body, missing);
        let activeTranslatedCount = 0;
        for (const [node, entry] of state.textNodes.entries()) {
          if (entry.translated && node.nodeValue === entry.translated) {
            activeTranslatedCount += 1;
          }
        }
        return {
          mode: state.mode,
          trackedCount: state.textNodes.size + state.attrTargets.size,
          activeTranslatedCount,
          missing: Array.from(missing),
          title: typeof document.title === 'string' ? document.title : ''
        };
      },
      applyDict(entries) {
        if (entries && typeof entries === 'object') {
          for (const k of Object.keys(entries)) {
            if (typeof entries[k] === 'string' && entries[k]) {
              state.dict[k] = entries[k];
            }
          }
        }
        let count = 0;
        for (const [node, entry] of state.textNodes.entries()) {
          if (!node || !node.isConnected) {
            state.textNodes.delete(node);
            continue;
          }
          const trimmed = entry.orig.trim();
          const tr = state.dict[trimmed];
          if (!tr || tr === trimmed) continue;
          const idx = entry.orig.indexOf(trimmed);
          const nextVal = entry.orig.slice(0, idx) + tr + entry.orig.slice(idx + trimmed.length);
          entry.translated = nextVal;
          if (node.nodeValue !== nextVal) {
            node.nodeValue = nextVal;
          }
          count += 1;
        }
        for (const [el, rec] of state.attrTargets.entries()) {
          if (!el || !el.isConnected) {
            state.attrTargets.delete(el);
            continue;
          }
          for (const attr of Object.keys(rec)) {
            const entry = rec[attr];
            const trimmed = entry.orig.trim();
            const tr = state.dict[trimmed];
            if (!tr || tr === trimmed) continue;
            entry.translated = tr;
            if (el.getAttribute(attr) !== tr) {
              el.setAttribute(attr, tr);
            }
            count += 1;
          }
        }
        state.mode = 'translated';
        return count;
      },
      restoreOriginal() {
        let count = 0;
        for (const [node, entry] of state.textNodes.entries()) {
          if (!node || !node.isConnected) continue;
          if (node.nodeValue !== entry.orig) {
            node.nodeValue = entry.orig;
            count += 1;
          }
        }
        for (const [el, rec] of state.attrTargets.entries()) {
          if (!el || !el.isConnected) continue;
          for (const attr of Object.keys(rec)) {
            if (el.getAttribute(attr) !== rec[attr].orig) {
              el.setAttribute(attr, rec[attr].orig);
              count += 1;
            }
          }
        }
        state.mode = 'original';
        return count;
      }
    };

    Object.defineProperty(window, KEY, {
      value: api,
      configurable: true,
      writable: false,
      enumerable: false
    });
  }
  return window[KEY].probe();
})()`

interface FrameProbeSnapshot {
  mode: 'original' | 'translated'
  trackedCount: number
  activeTranslatedCount: number
  missing: string[]
  title: string
}

export async function toggleTranslateCdpBrowser(opts: {
  cdpPort: number
  sessionId: string
  fetcher: TranslateHttpFetcher
  targetLang?: string
}): Promise<ToggleTranslateExternalPageResult> {
  const targetLang = opts.targetLang ?? 'zh-CN'
  const pages = await connectVisibleCdpPages(opts.cdpPort, 4500)
  if (pages.length === 0) {
    return {
      ok: false,
      sessionId: opts.sessionId,
      error: '未检测到右侧浏览器的可见标签页，请确认浏览器窗口已打开'
    }
  }

  try {
    let targetPage = pages[0]
    let targetUrl = ''
    for (const p of pages) {
      try {
        const u = await p.getURL()
        if (u.startsWith('http://') || u.startsWith('https://')) {
          targetPage = p
          targetUrl = u
          break
        }
        if (!targetUrl) targetUrl = u
      } catch {
        // ignore transient tab read error
      }
    }

    if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
      return {
        ok: false,
        sessionId: opts.sessionId,
        error: '当前页面为浏览器内置页或空白页，请先打开外文网页后再点翻译'
      }
    }

    const hostname = extractHostname(targetUrl)
    const allRunners = await targetPage.listFrameRunners()
    const eligibleFrames: CdpFrameRunner[] = allRunners.filter(
      (f) => !f.isDestroyed() && (f.isTop || !shouldSkipSubframeUrl(f.url))
    )
    if (eligibleFrames.length === 0) {
      return {
        ok: false,
        sessionId: opts.sessionId,
        error: '当前网页尚未加载完成，请稍后再试'
      }
    }

    // 1. 探测各 Frame 当前翻译态与待翻译外文片段
    let topProbe: FrameProbeSnapshot | null = null
    const allMissing = new Set<string>()
    let totalTracked = 0
    let totalActiveTranslated = 0

    for (const frame of eligibleFrames) {
      try {
        const snap = (await frame.executeJavaScript<FrameProbeSnapshot>(
          ENSURE_AND_PROBE_JS,
          false
        )) as FrameProbeSnapshot | null
        if (!snap || typeof snap !== 'object') continue
        if (frame.isTop) topProbe = snap
        totalTracked += Number(snap.trackedCount || 0)
        totalActiveTranslated += Number(snap.activeTranslatedCount || 0)
        if (Array.isArray(snap.missing)) {
          for (const item of snap.missing) {
            if (typeof item === 'string' && item && allMissing.size < MAX_STRINGS_PER_PASS) {
              allMissing.add(item)
            }
          }
        }
      } catch {
        // 忽略个别不可访问的沙盒 iframe
      }
    }

    const pageTitle = (topProbe?.title || '').trim()
    const isCurrentlyTranslated = topProbe?.mode === 'translated' && totalActiveTranslated > 0

    // 2. 智能双态切换：
    //    若当前已是译文态，且新出现的未译外文 < 8 条，则本次点击视为「恢复原文」；
    //    若 SPA 切页带来了 >= 8 条新英文，则直接增量翻译新内容，避免必须点两次。
    if (isCurrentlyTranslated && allMissing.size < 8) {
      let restoredCount = 0
      for (const frame of eligibleFrames) {
        try {
          const n = await frame.executeJavaScript<number>(
            'window.__cdA1Tr ? window.__cdA1Tr.restoreOriginal() : 0',
            false
          )
          restoredCount += Number(n || 0)
        } catch {
          // ignore
        }
      }
      return {
        ok: true,
        mode: 'original',
        restoredCount,
        pageTitle,
        hostname,
        sessionId: opts.sessionId
      }
    }

    // 3. 批量调用共享翻译引擎（命中跨号 LRU 词典缓存的部分 0ms 返回）
    const toTranslate = [...allMissing]
    let dictObj: Record<string, string> = {}
    if (toTranslate.length > 0) {
      const dict = await fetchTranslateBatchWithFetcher(opts.fetcher, toTranslate, targetLang)
      dictObj = Object.fromEntries(dict.entries())
    } else if (totalTracked === 0) {
      return {
        ok: true,
        mode: 'original',
        translatedCount: 0,
        pageTitle,
        hostname,
        sessionId: opts.sessionId
      }
    }

    // 4. 一次性写入译文（零 innerHTML），完成后在 finally 中即刻断开 CDP 连接
    const payloadJson = JSON.stringify(dictObj)
    let translatedCount = 0
    for (const frame of eligibleFrames) {
      try {
        const n = await frame.executeJavaScript<number>(
          `window.__cdA1Tr ? window.__cdA1Tr.applyDict(${payloadJson}) : 0`,
          false
        )
        translatedCount += Number(n || 0)
      } catch {
        // ignore
      }
    }

    return {
      ok: true,
      mode: 'translated',
      translatedCount,
      pageTitle,
      hostname,
      sessionId: opts.sessionId
    }
  } catch (error) {
    return {
      ok: false,
      sessionId: opts.sessionId,
      error: `翻译失败：${error instanceof Error ? error.message : String(error)}`
    }
  } finally {
    for (const p of pages) {
      p.close()
    }
  }
}
