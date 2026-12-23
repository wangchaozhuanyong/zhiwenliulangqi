// 模块 8 子引擎：仿 Chrome 原生体验的网页实时翻译引擎
// 核心能力：
// 1. 100% 兼容 Trusted Types 严格 CSP 站点（GCP Console / Vertex AI / Google AI Studio / Gmail，绝不使用 innerHTML）
// 2. 递归穿透 Shadow DOM + 同步翻译可见子 iframe（如 GCP 结算页内嵌的 payments.google.com 卡片）
// 3. 精准跳过 Material Icons / Google Symbols / .notranslate / 金额币种 / 项目 ID / 邮箱代码，绝不破坏图标与账单数据
// 4. 采用 Chrome 官方批量翻译接口 translate_a/t（POST 1:1 JSON 精确映射，无分隔符错位、无 client=gtx 429 拦截）+ 多节点自动降级
// 5. 持续 MutationObserver 增量监听 + 仿 Chrome 右上角悬浮译文控制条：[ 原文 | 简体中文 ] 瞬切 + [ 始终翻译此网站 ]
// 6. 全局词典 LRU 缓存：跨百个账号复用常见 GCP/AI Studio 界面词条，毫秒级出译文

import { net, type WebContents, type WebFrameMain } from 'electron'

const FALLBACK_DELIM_RE = /\s*[⟪<«]{1,2}\s*CD\s*(\d+)\s*[⟫>»]{1,2}\s*/gi
const MAX_CACHE_ENTRIES = 8000
const FETCH_TIMEOUT_MS = 9000
const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

/** 主进程跨窗口共享翻译缓存（key = `${targetLang}\0${src}`） */
const globalDictCache = new Map<string, string>()

function cacheGet(lang: string, src: string): string | undefined {
  return globalDictCache.get(`${lang}\0${src}`)
}

function cacheSet(lang: string, src: string, dst: string): void {
  if (globalDictCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = globalDictCache.keys().next().value
    if (firstKey !== undefined) globalDictCache.delete(firstKey)
  }
  globalDictCache.set(`${lang}\0${src}`, dst)
}

export interface PageTranslateHostDeps {
  isAutoTranslateHost: (hostname: string) => boolean
  setAutoTranslateHost: (hostname: string, enabled: boolean) => Promise<void>
}

interface ActiveWatchState {
  timer: NodeJS.Timeout
  busy: boolean
  mode: 'translated' | 'original'
  targetLang: string
  hostname: string
}

const activeWatches = new WeakMap<WebContents, ActiveWatchState>()

function extractHostname(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.hostname.toLowerCase()
  } catch {
    return ''
  }
}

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

function shouldSkipSubframeHost(host: string): boolean {
  return SKIP_SUBFRAME_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))
}

/** 获取当前标签页内需要翻译的目标 Frame（主 Frame + 业务可见子 iframe，跳过登录与广告/埋点隐藏 Frame） */
function getTranslatableFrames(wc: WebContents): WebFrameMain[] {
  if (wc.isDestroyed()) return []
  const main = wc.mainFrame
  if (!main) return []
  const frames: WebFrameMain[] = [main]
  try {
    for (const f of main.framesInSubtree) {
      if (f === main || f.isDestroyed()) continue
      const u = f.url || ''
      if (!u.startsWith('http://') && !u.startsWith('https://')) continue
      const host = extractHostname(u)
      if (
        !host ||
        shouldSkipSubframeHost(host) ||
        u.includes('/RotateCookiesPage') ||
        u.includes('/p/bscframe')
      ) {
        continue
      }
      frames.push(f)
    }
  } catch {
    // 忽略瞬态帧遍历异常
  }
  return frames
}

async function fetchWithSessionFallback(
  wc: WebContents,
  url: string,
  init: RequestInit
): Promise<Response> {
  let sessionErr: unknown = null
  if (!wc.isDestroyed()) {
    try {
      const resp = await wc.session.fetch(url, {
        ...init,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      if (resp.ok) {
        const ct = (resp.headers.get('content-type') || '').toLowerCase()
        if (ct.includes('json') || ct.includes('javascript') || !ct.includes('text/html')) {
          return resp
        }
        sessionErr = new Error(`翻译接口返回非 JSON 响应 (${resp.status})`)
      } else {
        sessionErr = new Error(`HTTP ${resp.status}`)
      }
    } catch (err) {
      sessionErr = err
    }
  }

  try {
    const resp = await net.fetch(url, {
      ...init,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (resp.ok) {
      const ct = (resp.headers.get('content-type') || '').toLowerCase()
      if (ct.includes('json') || ct.includes('javascript') || !ct.includes('text/html')) {
        return resp
      }
      throw new Error(`翻译接口返回验证拦截页 (${resp.status})`)
    }
    throw new Error(`HTTP ${resp.status}`)
  } catch (netErr) {
    throw netErr instanceof Error ? netErr : new Error(String(sessionErr || netErr))
  }
}

/**
 * 方案 A/B（首选）：Chrome 官方扩展批量接口 translate_a/t?client=dict-chrome-ex
 * POST application/x-www-form-urlencoded 传递多个 q 参数，返回与输入 1:1 严格对应的 JSON 数组，
 * 零分隔符错位且不触发 client=gtx 的 Google Sorry 频率拦截。
 */
async function translateChunkViaChromeBatch(
  wc: WebContents,
  host: string,
  items: string[],
  targetLang: string,
  out: Map<string, string>
): Promise<number> {
  const url = `https://${host}/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(targetLang)}`
  const body = new URLSearchParams()
  for (const item of items) {
    body.append('q', item)
  }

  const resp = await fetchWithSessionFallback(wc, url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'User-Agent': CHROME_UA,
      Accept: 'application/json, text/plain, */*'
    },
    body: body.toString()
  })

  const rawText = await resp.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error(`${host} 返回非 JSON 内容`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${host} 返回数据结构异常`)
  }

  // 当 items.length === 1 时，部分版本可能返回 ["译文", "en"] 或 [["译文", "en"]] 或 ["译文"]
  if (
    items.length === 1 &&
    parsed.length >= 1 &&
    typeof parsed[0] === 'string' &&
    (parsed.length === 1 || (parsed.length === 2 && typeof parsed[1] === 'string' && parsed[1].length <= 12))
  ) {
    const translated = parsed[0].trim()
    if (translated) {
      out.set(items[0], translated)
      cacheSet(targetLang, items[0], translated)
      return 1
    }
    return 0
  }

  let matched = 0
  for (let i = 0; i < items.length && i < parsed.length; i += 1) {
    const entry = parsed[i]
    let translated = ''
    if (typeof entry === 'string') {
      translated = entry.trim()
    } else if (Array.isArray(entry) && typeof entry[0] === 'string') {
      translated = entry[0].trim()
    }
    if (translated) {
      out.set(items[i], translated)
      cacheSet(targetLang, items[i], translated)
      matched += 1
    }
  }
  if (matched === 0 && items.length > 0) {
    throw new Error(`${host} 未返回有效译文`)
  }
  return matched
}

/** 方案 C（兜底）：translate_a/single?client=gtx 分隔符批量接口 */
async function translateChunkViaGtxFallback(
  wc: WebContents,
  items: string[],
  targetLang: string,
  out: Map<string, string>
): Promise<number> {
  const payload = items.map((s, idx) => `⟪CD${idx}⟫ ${s}`).join('\n')
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(payload)}`
  const resp = await fetchWithSessionFallback(wc, url, {
    method: 'GET',
    headers: { 'User-Agent': CHROME_UA }
  })

  const rawText = await resp.text()
  let data: unknown
  try {
    data = JSON.parse(rawText)
  } catch {
    throw new Error('gtx 接口返回验证拦截页')
  }
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('gtx 返回结构无效')
  }

  const fullText = (data[0] as unknown[])
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
    .join('')

  const matches = [...fullText.matchAll(FALLBACK_DELIM_RE)]
  if (matches.length === 0) {
    if (items.length === 1 && fullText.trim()) {
      const val = fullText.trim()
      out.set(items[0], val)
      cacheSet(targetLang, items[0], val)
      return 1
    }
    throw new Error('gtx 分隔符匹配失败')
  }

  let matched = 0
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]
    const idx = Number(m[1])
    const start = (m.index ?? 0) + m[0].length
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? fullText.length) : fullText.length
    const translated = fullText.slice(start, end).trim()
    if (Number.isInteger(idx) && idx >= 0 && idx < items.length && translated) {
      out.set(items[idx], translated)
      cacheSet(targetLang, items[idx], translated)
      matched += 1
    }
  }
  return matched
}

async function fetchTranslateBatch(
  wc: WebContents,
  texts: string[],
  targetLang = 'zh-CN'
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (texts.length === 0) return result

  const uniqueTexts = [...new Set(texts)]
  const missing: string[] = []
  for (const t of uniqueTexts) {
    const hit = cacheGet(targetLang, t)
    if (hit !== undefined) {
      result.set(t, hit)
    } else {
      missing.push(t)
    }
  }
  if (missing.length === 0) return result

  const chunks: string[][] = []
  let current: string[] = []
  let currentLen = 0
  for (const t of missing) {
    const pieceLen = t.length + 12
    if (current.length > 0 && (currentLen + pieceLen > 2200 || current.length >= 24)) {
      chunks.push(current)
      current = []
      currentLen = 0
    }
    current.push(t)
    currentLen += pieceLen
  }
  if (current.length > 0) chunks.push(current)

  let succeededChunks = 0
  let lastError = ''

  const translateChunk = async (items: string[]): Promise<void> => {
    const providers: Array<() => Promise<number>> = [
      () => translateChunkViaChromeBatch(wc, 'translate.googleapis.com', items, targetLang, result),
      () => translateChunkViaChromeBatch(wc, 'clients5.google.com', items, targetLang, result),
      () => translateChunkViaGtxFallback(wc, items, targetLang, result)
    ]

    let errMsg = ''
    for (const run of providers) {
      try {
        const count = await run()
        if (count > 0) {
          succeededChunks += 1
          return
        }
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err)
      }
    }
    lastError = errMsg || '翻译服务无响应'
    console.warn('[clouddock:translate] 分片翻译全部节点失败:', lastError)
  }

  const queue = [...chunks]
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift()
      if (next) {
        await translateChunk(next)
      }
    }
  })
  await Promise.all(workers)

  if (chunks.length > 0 && succeededChunks === 0 && result.size === 0) {
    throw new Error(lastError || '翻译服务不可达，请检查网络或代理')
  }
  return result
}

/** 注入页内运行时（幂等，零 innerHTML，100% 兼容 Trusted Types 严格 CSP 站点） */
async function ensureFrameTranslatorRuntime(
  frame: WebFrameMain,
  opts: { hostname: string; autoAlways: boolean; showWidget: boolean; dismissed?: boolean }
): Promise<void> {
  if (frame.isDestroyed()) return
  const initJson = JSON.stringify(opts)
  await frame.executeJavaScript(`(() => {
    const cfg = ${initJson};
    if (!window.__cdTr) {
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

      const clearChildren = (el) => {
        if (typeof el.replaceChildren === 'function') {
          el.replaceChildren();
        } else {
          while (el.firstChild) el.removeChild(el.firstChild);
        }
      };

      const state = {
        mode: 'original',
        dirty: false,
        cmdQueue: [],
        hostname: cfg.hostname,
        autoAlways: cfg.autoAlways,
        showWidget: Boolean(cfg.showWidget),
        textNodes: new Map(),      // TextNode -> { orig, translated }
        attrTargets: new Map(),    // Element -> { placeholder?, title?, value? }
        dict: Object.create(null), // trimmedOrig -> translated
        observedRoots: new WeakSet(),
        minimized: false,
        dismissed: Boolean(cfg.dismissed),
        autoHideTimer: null,
        hoveringWidget: false,
        statusText: ''
      };

      const shouldTranslate = (raw) => {
        if (!raw) return false;
        const t = raw.trim();
        if (t.length < 2 || t.length > 700) return false;
        if (!HAS_FOREIGN_RE.test(t)) return false;
        if (PURE_NUM_RE.test(t) || CURRENCY_AMT_RE.test(t) || EMAIL_OR_URL_RE.test(t) || SLUG_ID_RE.test(t)) {
          return false;
        }
        // 已是中文且仅含零星英文缩写（如 "获取 API 密钥"、"GCP 结算"）的句子跳过，避免无意义重译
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

      const observeRoot = (root) => {
        if (!root || state.observedRoots.has(root)) return;
        state.observedRoots.add(root);
        try {
          const mo = new MutationObserver((mutations) => {
            if (state.mode !== 'translated') return;
            for (const m of mutations) {
              if (m.type === 'childList' && m.addedNodes.length > 0) {
                state.dirty = true;
                return;
              }
              if (m.type === 'characterData' && m.target && !state.textNodes.has(m.target)) {
                state.dirty = true;
                return;
              }
            }
          });
          mo.observe(root, { childList: true, subtree: true, characterData: true });
        } catch {}
      };

      const walkRoot = (root, outSet) => {
        if (!root) return;
        observeRoot(root);
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (node.nodeType === 1) {
            const el = node;
            if (SKIP_TAGS.has(el.tagName)) continue;
            if (el.getAttribute && el.getAttribute('data-cd-no-translate') === '1') continue;

            // 递归穿透开放 Shadow DOM（GCP Console / Google AI Studio 核心依赖 Lit ShadowRoot）
            if (el.shadowRoot) {
              walkRoot(el.shadowRoot, outSet);
            }

            // 收集 placeholder / title / 按钮 value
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
              // 节点文本被前端框架动态更新过，重新记录新原文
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

      const applyTranslated = () => {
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
        return count;
      };

      const applyOriginal = () => {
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
        return count;
      };

      const clearAutoHide = () => {
        if (state.autoHideTimer) {
          clearTimeout(state.autoHideTimer);
          state.autoHideTimer = null;
        }
      };

      const scheduleAutoHide = (ms = 5000) => {
        clearAutoHide();
        if (state.dismissed || state.minimized || state.hoveringWidget) return;
        state.autoHideTimer = setTimeout(() => {
          state.autoHideTimer = null;
          if (state.hoveringWidget || state.minimized) return;
          state.dismissed = true;
          const b = document.getElementById('__cd_chrome_translate_bar');
          if (b) b.remove();
        }, ms);
      };

      const renderWidget = () => {
        if (!state.showWidget || state.dismissed) {
          clearAutoHide();
          const existing = document.getElementById('__cd_chrome_translate_bar');
          if (existing) existing.remove();
          return;
        }
        const rootParent = document.documentElement || document.body;
        if (!rootParent) return;
        let box = document.getElementById('__cd_chrome_translate_bar');
        if (!box) {
          box = document.createElement('div');
          box.id = '__cd_chrome_translate_bar';
          box.setAttribute('data-cd-no-translate', '1');
          box.addEventListener('mouseenter', () => {
            state.hoveringWidget = true;
            clearAutoHide();
          });
          box.addEventListener('mouseleave', () => {
            state.hoveringWidget = false;
            if (!state.dismissed && !state.minimized && state.statusText.startsWith('✅')) {
              scheduleAutoHide(3500);
            }
          });
          rootParent.appendChild(box);
        }
        clearChildren(box);

        if (state.minimized) {
          box.style.cssText = [
            'position:fixed', 'top:12px', 'right:16px', 'z-index:2147483647',
            'background:rgba(24,28,38,0.92)', 'color:#e6edf7',
            'border:1px solid rgba(99,149,255,0.45)', 'border-radius:999px',
            'padding:5px 10px', 'cursor:pointer', 'display:flex', 'align-items:center', 'gap:5px',
            'font:500 12px/1 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
            'box-shadow:0 6px 20px rgba(0,0,0,0.3)', 'backdrop-filter:blur(10px)'
          ].join(';');
          const sp = document.createElement('span');
          sp.textContent = state.mode === 'translated' ? '🌐 中文（实时翻译中）' : '🌐 翻译';
          box.appendChild(sp);
          box.onclick = () => { state.minimized = false; renderWidget(); };
          return;
        }

        box.onclick = null;
        box.style.cssText = [
          'position:fixed', 'top:12px', 'right:16px', 'z-index:2147483647',
          'background:rgba(24,28,38,0.95)', 'color:#f3f6fb',
          'border:1px solid rgba(99,149,255,0.42)', 'border-radius:12px',
          'padding:10px 12px', 'width:304px',
          'box-shadow:0 12px 32px rgba(0,0,0,0.36)',
          'backdrop-filter:blur(12px)', '-webkit-backdrop-filter:blur(12px)',
          'font:400 12.5px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
          'user-select:none', 'text-align:left'
        ].join(';');

        // 顶部标题栏
        const head = document.createElement('div');
        head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;';
        const title = document.createElement('div');
        title.style.cssText = 'display:flex;align-items:center;gap:6px;font-weight:600;font-size:12.5px;color:#f3f6fb;';
        title.textContent = '🌐 网页翻译';
        const headBtns = document.createElement('div');
        headBtns.style.cssText = 'display:flex;align-items:center;gap:6px;';
        const minBtn = document.createElement('button');
        minBtn.type = 'button';
        minBtn.textContent = '—';
        minBtn.title = '收起为小浮标（保持实时翻译）';
        minBtn.style.cssText = 'border:none;background:transparent;color:#9aa4b2;font-size:12px;cursor:pointer;padding:0 3px;';
        minBtn.onclick = () => { state.minimized = true; renderWidget(); };
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '×';
        closeBtn.title = '关闭提示条';
        closeBtn.style.cssText = 'border:none;background:transparent;color:#9aa4b2;font-size:16px;cursor:pointer;padding:0 2px;line-height:1;';
        closeBtn.onclick = () => {
          state.dismissed = true;
          state.hoveringWidget = false;
          clearAutoHide();
          box.remove();
        };
        headBtns.append(minBtn, closeBtn);
        head.append(title, headBtns);

        // 仿 Chrome 双标签瞬切：[ 原文 | 简体中文 ]
        const tabs = document.createElement('div');
        tabs.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:3px;border-radius:8px;background:rgba(255,255,255,0.06);margin-bottom:8px;';

        const makeTab = (label, active, onClick) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.style.cssText = [
            'border:none', 'border-radius:6px', 'padding:5px 8px', 'font-size:12px', 'cursor:pointer',
            active ? 'background:#3b82f6;color:#fff;font-weight:600;' : 'background:transparent;color:#b8c2d1;font-weight:500;'
          ].join(';');
          b.onclick = onClick;
          return b;
        };

        const origTab = makeTab('原文', state.mode === 'original', () => {
          state.mode = 'original';
          applyOriginal();
          state.statusText = '已切换回原文';
          state.cmdQueue.push({ type: 'set-mode', mode: 'original' });
          renderWidget();
        });
        const zhTab = makeTab('简体中文', state.mode === 'translated', () => {
          state.mode = 'translated';
          applyTranslated();
          state.dirty = true;
          state.statusText = '正在同步实时译文...';
          state.cmdQueue.push({ type: 'set-mode', mode: 'translated' });
          renderWidget();
        });
        tabs.append(origTab, zhTab);

        // 底部：始终翻译此网站勾选框 + 状态提示
        const foot = document.createElement('div');
        foot.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:#9aa4b2;';
        if (state.hostname) {
          const lbl = document.createElement('label');
          lbl.style.cssText = 'display:flex;align-items:center;gap:5px;cursor:pointer;color:#cbd5e1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = Boolean(state.autoAlways);
          chk.onchange = () => {
            state.autoAlways = chk.checked;
            state.cmdQueue.push({ type: 'set-always', host: state.hostname, enabled: chk.checked });
          };
          const txt = document.createElement('span');
          txt.textContent = '始终翻译 ' + state.hostname;
          txt.title = '下次打开或刷新该站点时自动翻译为简体中文';
          lbl.append(chk, txt);
          foot.appendChild(lbl);
        }

        const statusLine = document.createElement('div');
        const isErr = state.statusText.startsWith('⚠');
        statusLine.style.cssText = 'font-size:11px;margin-top:6px;word-break:break-word;color:' + (isErr ? '#fca5a5' : '#93c5fd') + ';';
        statusLine.textContent = state.statusText || (state.mode === 'translated' ? '实时动态翻译已开启（滚动/点菜单自动译）' : '已显示原文');

        box.append(head, tabs, foot, statusLine);
      };

      window.__cdTr = {
        state,
        scanMissing() {
          const missing = new Set();
          walkRoot(document.body || document.documentElement, missing);
          state.dirty = false;
          return Array.from(missing);
        },
        ingestDict(entries) {
          for (const k of Object.keys(entries)) {
            state.dict[k] = entries[k];
          }
          if (state.mode === 'translated') {
            return applyTranslated();
          }
          return 0;
        },
        applyNow() {
          return state.mode === 'translated' ? applyTranslated() : applyOriginal();
        },
        setMode(mode, statusText, openWidget) {
          state.mode = mode;
          if (statusText !== undefined) state.statusText = statusText;
          if (openWidget === true) {
            state.dismissed = false;
            state.minimized = false;
          } else if (openWidget === false) {
            state.dismissed = true;
          }
          const cnt = mode === 'translated' ? applyTranslated() : applyOriginal();
          renderWidget();
          if (openWidget === true && state.statusText && (state.statusText.startsWith('✅') || state.statusText.startsWith('已'))) {
            scheduleAutoHide(5000);
          }
          return cnt;
        },
        setStatus(text, autoHideAfterMs) {
          state.statusText = text;
          // 用户已点击关闭或静默自动翻译时，后台增量翻译绝不重新弹出浮窗打扰操作
          if (state.dismissed) return;
          renderWidget();
          if (typeof autoHideAfterMs === 'number' && autoHideAfterMs > 0) {
            scheduleAutoHide(autoHideAfterMs);
          }
        },
        setAlways(hostname, enabled) {
          state.hostname = hostname;
          state.autoAlways = enabled;
          if (!state.dismissed && document.getElementById('__cd_chrome_translate_bar')) {
            renderWidget();
          }
        },
        pollStatus() {
          const cmds = state.cmdQueue.splice(0, state.cmdQueue.length);
          return { dirty: state.dirty, mode: state.mode, hidden: Boolean(document.hidden), cmds };
        },
        removeWidget() {
          state.dismissed = true;
          clearAutoHide();
          const b = document.getElementById('__cd_chrome_translate_bar');
          if (b) b.remove();
        }
      };
    } else {
      window.__cdTr.state.hostname = cfg.hostname;
      window.__cdTr.state.autoAlways = cfg.autoAlways;
      window.__cdTr.state.showWidget = Boolean(cfg.showWidget);
      if (cfg.dismissed === true) {
        window.__cdTr.state.dismissed = true;
      }
    }
  })();`)
}

async function runDeltaTranslate(
  wc: WebContents,
  opts: { targetLang: string; hostname: string; autoAlways: boolean }
): Promise<number> {
  if (wc.isDestroyed()) return 0
  const frames = getTranslatableFrames(wc)
  if (frames.length === 0) return 0

  const allMissing = new Set<string>()
  const readyFrames: WebFrameMain[] = []

  for (const frame of frames) {
    if (frame.isDestroyed()) continue
    const isMain = frame === wc.mainFrame
    try {
      await ensureFrameTranslatorRuntime(frame, {
        hostname: opts.hostname,
        autoAlways: opts.autoAlways,
        showWidget: isMain
      })
      if (!isMain) {
        await frame.executeJavaScript(`window.__cdTr && (window.__cdTr.state.mode = 'translated')`)
      }
      const frameMissing = (await frame.executeJavaScript(
        'window.__cdTr ? window.__cdTr.scanMissing() : []'
      )) as string[]
      if (Array.isArray(frameMissing)) {
        for (const item of frameMissing) allMissing.add(item)
      }
      readyFrames.push(frame)
    } catch (err) {
      if (isMain) throw err
      // 忽略跨域沙箱/瞬态销毁子 iframe
    }
  }

  let totalApplied = 0
  const missingList = [...allMissing]
  if (missingList.length > 0) {
    const dict = await fetchTranslateBatch(wc, missingList, opts.targetLang)
    const obj: Record<string, string> = {}
    for (const [k, v] of dict.entries()) obj[k] = v
    const dictJson = JSON.stringify(obj)
    if (Object.keys(obj).length > 0 && !wc.isDestroyed()) {
      for (const frame of readyFrames) {
        if (frame.isDestroyed()) continue
        try {
          const cnt = (await frame.executeJavaScript(
            `window.__cdTr ? window.__cdTr.ingestDict(${dictJson}) : 0`
          )) as number
          if (typeof cnt === 'number') totalApplied += cnt
        } catch {
          // ignore detached subframe
        }
      }
      return totalApplied
    }
  }

  if (wc.isDestroyed()) return 0
  for (const frame of readyFrames) {
    if (frame.isDestroyed()) continue
    try {
      const cnt = (await frame.executeJavaScript(
        `window.__cdTr && window.__cdTr.state.mode === 'translated' ? window.__cdTr.applyNow() : 0`
      )) as number
      if (typeof cnt === 'number') totalApplied += cnt
    } catch {
      // ignore detached subframe
    }
  }
  return totalApplied
}

async function syncSubframesMode(wc: WebContents, mode: 'translated' | 'original'): Promise<void> {
  const frames = getTranslatableFrames(wc)
  for (const frame of frames) {
    if (frame === wc.mainFrame || frame.isDestroyed()) continue
    await frame
      .executeJavaScript(`window.__cdTr && window.__cdTr.setMode(${JSON.stringify(mode)})`)
      .catch(() => undefined)
  }
}

export function stopPageTranslateWatch(wc: WebContents): void {
  const existing = activeWatches.get(wc)
  if (!existing) return
  clearInterval(existing.timer)
  activeWatches.delete(wc)
}

export function isPageCurrentlyTranslated(wc: WebContents): boolean {
  return activeWatches.get(wc)?.mode === 'translated'
}

/** 整页实时翻译成简体中文（穿透 Shadow DOM 与子 iframe + 持续监听动态 DOM 变更 + 仿 Chrome 控制条） */
export async function translatePageToChinese(
  wc: WebContents,
  deps: PageTranslateHostDeps,
  opts: { targetLang?: string; silentAuto?: boolean } = {}
): Promise<boolean> {
  if (wc.isDestroyed()) return false
  const targetLang = opts.targetLang ?? 'zh-CN'
  const hostname = extractHostname(wc.getURL())
  const autoAlways = hostname ? deps.isAutoTranslateHost(hostname) : false

  try {
    const isSilentAuto = Boolean(opts.silentAuto)
    await ensureFrameTranslatorRuntime(wc.mainFrame, {
      hostname,
      autoAlways,
      showWidget: true,
      dismissed: isSilentAuto
    })
    await wc.mainFrame.executeJavaScript(
      `window.__cdTr && window.__cdTr.setMode('translated', '正在扫描并实时翻译当前网页（含组件与输入框提示）...', ${isSilentAuto ? 'false' : 'true'})`
    )

    const count = await runDeltaTranslate(wc, { targetLang, hostname, autoAlways })
    if (wc.isDestroyed()) return false
    await wc.mainFrame.executeJavaScript(
      `window.__cdTr && window.__cdTr.setStatus(${JSON.stringify(
        count > 0
          ? `✅ 已翻译 ${count} 处 · 滚动/点击新内容将自动翻译`
          : '✅ 实时翻译已就绪 · 出现外文将自动翻译'
      )}, ${isSilentAuto ? '0' : '5000'})`
    )

    // 启动轻量增量轮询（850ms），仅当页内 MutationObserver 标记 dirty 或用户操作了悬浮条才工作
    stopPageTranslateWatch(wc)
    const watch: ActiveWatchState = {
      busy: false,
      mode: 'translated',
      targetLang,
      hostname,
      timer: setInterval(() => {
        if (wc.isDestroyed()) {
          stopPageTranslateWatch(wc)
          return
        }
        if (watch.busy) return
        watch.busy = true
        void (async () => {
          try {
            const polled = (await wc.mainFrame.executeJavaScript(
              'window.__cdTr ? window.__cdTr.pollStatus() : null'
            )) as {
              dirty: boolean
              mode: 'translated' | 'original'
              hidden?: boolean
              cmds: Array<
                | { type: 'set-mode'; mode: 'translated' | 'original' }
                | { type: 'set-always'; host: string; enabled: boolean }
              >
            } | null

            if (!polled) {
              stopPageTranslateWatch(wc)
              return
            }

            for (const cmd of polled.cmds) {
              if (cmd.type === 'set-mode') {
                watch.mode = cmd.mode
                await syncSubframesMode(wc, cmd.mode)
              } else if (cmd.type === 'set-always' && cmd.host) {
                await deps.setAutoTranslateHost(cmd.host, cmd.enabled)
              }
            }

            // 后台非可见标签暂停增量 DOM 扫描，避免多开 Azure/GCP 标签时每 850ms 空耗 CPU
            if (polled.hidden) return

            let anyDirty = polled.dirty
            if (!anyDirty && polled.mode === 'translated') {
              for (const frame of getTranslatableFrames(wc)) {
                if (frame === wc.mainFrame || frame.isDestroyed()) continue
                const subDirty = (await frame
                  .executeJavaScript(
                    'window.__cdTr ? Boolean(window.__cdTr.state.dirty) : (window.innerWidth >= 20 && window.innerHeight >= 20 && Boolean(document.body && (document.body.textContent || "").trim().length > 1))'
                  )
                  .catch(() => false)) as boolean
                if (subDirty) {
                  anyDirty = true
                  break
                }
              }
            }

            if (polled.mode === 'translated' && anyDirty) {
              const total = await runDeltaTranslate(wc, {
                targetLang: watch.targetLang,
                hostname: watch.hostname,
                autoAlways: watch.hostname ? deps.isAutoTranslateHost(watch.hostname) : false
              })
              if (!wc.isDestroyed() && total > 0) {
                await wc.mainFrame
                  .executeJavaScript(
                    `window.__cdTr && window.__cdTr.setStatus(${JSON.stringify(
                      `✅ 已翻译 ${total} 处 · 滚动/点击新内容将自动翻译`
                    )})`
                  )
                  .catch(() => undefined)
              }
            }
          } catch {
            // 页面导航瞬态忽略
          } finally {
            watch.busy = false
          }
        })()
      }, 850)
    }
    activeWatches.set(wc, watch)
    return true
  } catch (err) {
    console.warn('[clouddock:translate] 整页翻译失败:', err)
    const existing = activeWatches.get(wc)
    if (existing) existing.mode = 'original'
    if (!wc.isDestroyed()) {
      await wc.mainFrame
        .executeJavaScript(
          `window.__cdTr && window.__cdTr.setMode('original', ${JSON.stringify(
            `⚠ 翻译失败：${err instanceof Error ? err.message : String(err)}`
          )})`
        )
        .catch(() => undefined)
    }
    return false
  }
}

/** 还原当前页被翻译的文本（瞬切回原文，不刷新页面） */
export async function restorePageOriginalText(wc: WebContents): Promise<void> {
  if (wc.isDestroyed()) return
  const watch = activeWatches.get(wc)
  if (watch) watch.mode = 'original'
  await wc.mainFrame
    .executeJavaScript(
      `(() => {
        if (window.__cdTr) {
          window.__cdTr.setMode('original', '已还原网页原文', true);
        }
      })();`
    )
    .catch(() => undefined)
  await syncSubframesMode(wc, 'original')
}

/** 一键切换当前页翻译/原文状态（供工具栏按钮调用） */
export async function togglePageTranslation(
  wc: WebContents,
  deps: PageTranslateHostDeps
): Promise<'translated' | 'original'> {
  if (isPageCurrentlyTranslated(wc)) {
    await restorePageOriginalText(wc)
    return 'original'
  }
  const ok = await translatePageToChinese(wc, deps)
  return ok ? 'translated' : 'original'
}

/** 翻译选中的文本并在页面悬浮卡片中显示译文（带一键复制，100% 兼容 Trusted Types） */
export async function translateSelectionToChinese(
  wc: WebContents,
  selectionText: string
): Promise<void> {
  const clean = selectionText.trim().slice(0, 1500)
  if (!clean || wc.isDestroyed()) return

  let translated = ''
  let errText = ''
  try {
    const dict = await fetchTranslateBatch(wc, [clean], 'zh-CN')
    translated = dict.get(clean) || ''
    if (!translated) errText = '未返回有效译文'
  } catch (err) {
    errText = err instanceof Error ? err.message : String(err)
    console.warn('[clouddock:translate] 划词翻译失败:', err)
  }

  if (wc.isDestroyed()) return
  const payload = JSON.stringify({ translated, errText })
  await wc.mainFrame
    .executeJavaScript(`(() => {
      const data = ${payload};
      const old = document.getElementById('__cd_selection_translate_card');
      if (old) old.remove();
      const box = document.createElement('div');
      box.id = '__cd_selection_translate_card';
      box.setAttribute('data-cd-no-translate', '1');
      box.style.cssText = [
        'position:fixed', 'bottom:18px', 'right:18px', 'z-index:2147483647',
        'background:rgba(20,24,33,0.96)', 'color:#f3f6fb',
        'border:1px solid rgba(99,149,255,0.45)', 'border-radius:12px',
        'padding:12px 14px', 'max-width:440px', 'min-width:240px',
        'box-shadow:0 12px 32px rgba(0,0,0,0.38)',
        'font:400 13px/1.55 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
        'user-select:text', 'text-align:left'
      ].join(';');

      const head = document.createElement('div');
      head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:8px;';
      const title = document.createElement('strong');
      title.textContent = data.errText ? '⚠ 划词翻译失败' : '🌐 选中文字译文（简体中文）';
      title.style.cssText = 'font-size:12px;color:' + (data.errText ? '#fca5a5' : '#93c5fd') + ';';
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;align-items:center;';
      if (data.translated) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.textContent = '复制译文';
        copyBtn.style.cssText = 'border:1px solid rgba(147,197,253,0.45);background:rgba(59,130,246,0.2);color:#93c5fd;border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer;';
        copyBtn.onclick = () => {
          navigator.clipboard?.writeText(data.translated).catch(() => {});
          copyBtn.textContent = '已复制 ✓';
        };
        actions.append(copyBtn);
      }
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'border:none;background:transparent;color:#9aa4b2;font-size:16px;cursor:pointer;line-height:1;';
      closeBtn.onclick = () => box.remove();
      actions.append(closeBtn);
      head.append(title, actions);

      const body = document.createElement('div');
      body.textContent = data.errText || data.translated;
      body.style.cssText = 'white-space:pre-wrap;word-break:break-word;max-height:260px;overflow:auto;';

      box.append(head, body);
      (document.documentElement || document.body).appendChild(box);
    })();`)
    .catch(() => undefined)
}
